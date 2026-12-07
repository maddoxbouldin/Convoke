const fs = require('node:fs');
const path = require('node:path');

const FILE_VERSION = 1;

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
  }

  async function writeCheckpoints() {
    try {
      while (queuedCheckpoint) {
        const state = queuedCheckpoint;
        queuedCheckpoint = undefined;
        const startedAt = commitRevision;
        await fs.promises.writeFile(checkpointFile, JSON.stringify(state), { encoding: 'utf8', flush: true });
        // A committed edit or final turn must win over a checkpoint still flushing to disk.
        if (startedAt === commitRevision) fs.renameSync(checkpointFile, stateFile);
        else await fs.promises.rm(checkpointFile, { force: true });
      }
    } catch (error) {
      await fs.promises.rm(checkpointFile, { force: true }).catch(() => {});
      throw error;
    } finally {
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
