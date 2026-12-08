const fs = require('node:fs');
const path = require('node:path');

const FILE_VERSION = 1;
const CHECKPOINT_CHUNK_LENGTH = 512 * 1024;

// Workspace updates mutate objects and arrays in place. Copy the containers in
// one turn, sharing immutable strings (including command output and attachments).
function checkpointSnapshot(state) {
  const split = new WeakSet();
  let length = 0;
  function copy(value, key) {
    if (typeof value?.toJSON === 'function') value = value.toJSON(String(key));
    if (value === null || typeof value !== 'object') {
      length += typeof value === 'string' ? value.length + 2 : 8;
      return typeof value === 'function' ? undefined : value;
    }
    if (value instanceof Number || value instanceof Boolean || value instanceof String) return copy(value.valueOf(), key);
    const start = length;
    let record;
    if (Array.isArray(value)) {
      record = value.map((entry, index) => copy(entry, index));
      length += record.length;
    } else {
      record = { ...value };
      for (const field of Object.keys(record)) {
        length += field.length + 4;
        const entry = record[field];
        if (entry != null && (typeof entry === 'object' || typeof entry === 'function')) record[field] = copy(entry, field);
        else length += typeof entry === 'string' ? entry.length + 2 : 8;
      }
    }
    // Most subtrees fit in a single native stringify call.
    if (length - start >= CHECKPOINT_CHUNK_LENGTH) split.add(record);
    return record;
  }
  return { state: copy(state, ''), split };
}

function* jsonParts(value, split) {
  if (typeof value === 'string' && value.length > CHECKPOINT_CHUNK_LENGTH) {
    yield '"';
    for (let start = 0; start < value.length;) {
      let end = Math.min(start + CHECKPOINT_CHUNK_LENGTH, value.length);
      const last = value.charCodeAt(end - 1);
      if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--;
      yield JSON.stringify(value.slice(start, end)).slice(1, -1);
      start = end;
    }
    yield '"';
  } else if (!split.has(value)) {
    yield JSON.stringify(value) ?? 'null';
  } else if (Array.isArray(value)) {
    yield '[';
    for (let i = 0; i < value.length; i++) {
      if (i > 0) yield ',';
      yield* jsonParts(value[i], split);
    }
    yield ']';
  } else {
    yield '{';
    let separator = '';
    for (const key of Object.keys(value)) {
      const entry = value[key];
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
      yield separator;
      yield* jsonParts(key, split);
      yield ':';
      yield* jsonParts(entry, split);
      separator = ',';
    }
    yield '}';
  }
}

function* checkpointChunks({ state, split }) {
  let chunk = '';
  for (const part of jsonParts(state, split)) {
    chunk += part;
    if (chunk.length >= CHECKPOINT_CHUNK_LENGTH) {
      yield chunk;
      chunk = '';
    }
  }
  if (chunk) yield chunk;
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
          const snapshot = checkpointSnapshot(state);
          await fs.promises.writeFile(checkpointFile, checkpointChunks(snapshot), { encoding: 'utf8', flush: true, signal });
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
