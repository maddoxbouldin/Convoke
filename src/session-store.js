const fs = require('node:fs');
const path = require('node:path');

const FILE_VERSION = 1;
const CHECKPOINT_CHUNK_LENGTH = 512 * 1024;

function* checkpointChunks(json) {
  let start = 0;
  while (start < json.length) {
    let end = Math.min(start + CHECKPOINT_CHUNK_LENGTH, json.length);
    // Each chunk is encoded as UTF-8 independently, so keep surrogate pairs together.
    const last = json.charCodeAt(end - 1);
    if (end < json.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    yield json.slice(start, end);
    start = end;
  }
}

function parseSessionState(contents, stateFile) {
  let state;
  try {
    state = JSON.parse(contents);
  } catch (error) {
    throw new Error('Convoke could not read its session file at ' + stateFile + '.', { cause: error });
  }
  if (state?.version !== FILE_VERSION || !Array.isArray(state.projects) || !Array.isArray(state.conversations)) {
    throw new Error('Convoke cannot open this version of the session file at ' + stateFile + '.');
  }
  return state;
}

function createSessionStore(dataDir) {
  const stateFile = path.join(dataDir, 'sessions.json');
  const checkpointFile = stateFile + '.checkpoint';
  let commitRevision = 0;
  let queuedCheckpoint;
  let checkpointWrite;
  let checkpointAbort;
  fs.mkdirSync(dataDir, { recursive: true });

  function emptyState() {
    return { version: FILE_VERSION, projects: [], conversations: [], activeConversationId: null };
  }

  function load() {
    try {
      return parseSessionState(fs.readFileSync(stateFile, 'utf8'), stateFile);
    } catch (error) {
      if (error.code === 'ENOENT') return emptyState();
      throw error;
    }
  }

  async function loadAsync() {
    try {
      return parseSessionState(await fs.promises.readFile(stateFile, 'utf8'), stateFile);
    } catch (error) {
      if (error.code === 'ENOENT') return emptyState();
      throw error;
    }
  }

  function save(state) {
    const pendingFile = stateFile + '.pending';
    fs.writeFileSync(pendingFile, JSON.stringify(state), { encoding: 'utf8', flush: true });
    fs.renameSync(pendingFile, stateFile);
    commitRevision += 1;
    queuedCheckpoint = undefined;
    checkpointAbort?.abort();
  }

  async function writeCheckpoints() {
    try {
      while (queuedCheckpoint) {
        const state = queuedCheckpoint;
        queuedCheckpoint = undefined;
        const startedAt = commitRevision;
        checkpointAbort = new AbortController();
        const { signal } = checkpointAbort;
        try {
          // Preserve the snapshot across writes and avoid a synchronous UTF-8 conversion of the entire library.
          const json = JSON.stringify(state);
          await fs.promises.writeFile(checkpointFile, checkpointChunks(json), { encoding: 'utf8', flush: true, signal });
        } catch (error) {
          if (!signal.aborted || error.name !== 'AbortError') throw error;
        }
        // Keep the revision check and promotion together so a synchronous save cannot slip between them.
        if (startedAt === commitRevision) fs.renameSync(checkpointFile, stateFile);
        else await fs.promises.rm(checkpointFile, { force: true });
      }
    } catch (error) {
      await fs.promises.rm(checkpointFile, { force: true }).catch(() => {});
      throw error;
    } finally {
      checkpointAbort = undefined;
      checkpointWrite = undefined;
      queuedCheckpoint = undefined;
    }
  }

  function saveCheckpoint(state) {
    queuedCheckpoint = state;
    checkpointWrite ??= Promise.resolve().then(writeCheckpoints);
    return checkpointWrite;
  }

  return { load, loadAsync, save, saveCheckpoint };
}

module.exports = { createSessionStore, parseSessionState };
