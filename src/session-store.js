const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const path = require('node:path');
const { createSessionEncoder, decodeChat } = require('./session-format');
const { beginSave, existing, fixedArrays, storeChat, storedApart, restoreChat, restoreChatSync, removeUnused } = require('./session-activity');
const { holdBack, storedForm } = require('./session-deferred');

// The in-memory shape. STORED_VERSION is the smaller layout used on disk.
const FILE_VERSION = 1;
const STORED_VERSION = 3;
// Version 2 is version 3 with all activity inside the session file.
const PACKED_VERSIONS = [2, 3];
const CHECKPOINT_CHUNK_LENGTH = 512 * 1024;
// V8 cannot hold a string much beyond 512 MB, but a saved chat can be larger.
const NATIVE_PARSE_LENGTH = 256 * 1024 * 1024;

// Loaded, completed activity makes up most of a large workspace. Retain the
// chunk boundaries with the immutable arrays, without caching their JSON.
const archivedActivity = new WeakMap();
const encoder = createSessionEncoder(entries => archivedActivity.has(entries),
  entries => { archivedActivity.set(entries, checkpointSnapshot(entries, false, true)); });

function finish(steps) {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

function storedState(state, directory, used) {
  // The version goes first so a saved file can be recognized from its start.
  const { version, ...rest } = state;
  const files = existing(directory);
  beginSave();
  return { version: STORED_VERSION, ...rest,
    conversations: state.conversations.map(chat =>
      encoder.encodeChat(finish(storeChat(directory, chat, used, files, storedForm)))) };
}

// Writes activity not yet stored apart a piece at a time, without stalling.
async function storeActivity(state, directory) {
  const used = new Set();
  const files = existing(directory);
  for (const chat of state.conversations) {
    const steps = storeChat(directory, chat, used, files, storedForm);
    while (!steps.next().done) await new Promise(setImmediate);
  }
}

// Workspace updates mutate objects and arrays in place. Copy the containers in
// one turn, sharing immutable strings (including command output and attachments).
function checkpointSnapshot(state, clone = true, freeze = false) {
  const split = new WeakSet();
  let length = 0;
  function copy(value, key) {
    if (typeof value?.toJSON === 'function') value = value.toJSON(String(key));
    if (value === null || typeof value !== 'object') {
      length += typeof value === 'string' ? value.length + 2 : 8;
      return typeof value === 'function' ? undefined : value;
    }
    if (value instanceof Number || value instanceof Boolean || value instanceof String) return copy(value.valueOf(), key);
    const archived = Array.isArray(value) && (archivedActivity.get(value) ?? fixedArrays.get(value));
    if (archived) {
      length += archived.length;
      return value;
    }
    const start = length;
    let record;
    if (Array.isArray(value)) {
      if (clone) record = value.map((entry, index) => copy(entry, index));
      else {
        record = value;
        value.forEach(copy);
      }
      length += record.length;
    } else {
      record = clone ? { ...value } : value;
      for (const field of Object.keys(record)) {
        length += field.length + 4;
        const entry = record[field];
        if (entry != null && (typeof entry === 'object' || typeof entry === 'function')) {
          const child = copy(entry, field);
          if (clone) record[field] = child;
        }
        else length += typeof entry === 'string' ? entry.length + 2 : 8;
      }
    }
    // Most subtrees fit in a single native stringify call.
    if (length - start >= CHECKPOINT_CHUNK_LENGTH) split.add(record);
    if (freeze) Object.freeze(record);
    return record;
  }
  return { state: copy(state, ''), split, length };
}

function* jsonParts(value, split) {
  if (Array.isArray(value)) split = archivedActivity.get(value)?.split ?? split;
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

function parseSessionState(contents, stateFile, onVersion) {
  let state;
  try {
    state = JSON.parse(contents);
  } catch (error) {
    throw new Error('Convoke could not read its session file at ' + stateFile + '.', { cause: error });
  }
  if (![FILE_VERSION, ...PACKED_VERSIONS].includes(state?.version) || !Array.isArray(state.projects) ||
      !Array.isArray(state.conversations)) {
    throw new Error('Convoke cannot open this version of the session file at ' + stateFile + '.');
  }
  onVersion?.(state.version);
  if (PACKED_VERSIONS.includes(state.version)) {
    try {
      for (const chat of state.conversations) {
        if (!chat) continue;
        const remember = restoreChatSync(path.dirname(stateFile), chat);
        decodeChat(chat);
        remember();
      }
    }
    catch (error) { throw new Error('Convoke could not read its session file at ' + stateFile + '.', { cause: error }); }
    state.version = FILE_VERSION;
  }
  return state;
}

// In memory, record() shares each event with its per-agent timeline. JSON
// cannot encode those references, and a fork also repeats its source strings.
// Rebuild only exact matches. The temporary string pool dies after loading.
function restoreHistory(chat, strings, reuseActivity) {
  function pool(record) {
    for (const key of Object.keys(record)) {
      const value = record[key];
      if (typeof value === 'string' && value.length >= 64) {
        const match = strings.get(value);
        if (match !== undefined) record[key] = match;
        else strings.set(value, value);
      } else if (value && typeof value === 'object') pool(value);
    }
  }
  for (const lane of [chat, ...(chat.agentChats ?? [])]) {
    for (const run of lane.runs ?? []) {
      if (!run.events?.length || !run.agents?.length) continue;
      const byAgent = new Map(run.agents.map(agent => [agent.id, { agent, index: 0 }]));
      for (const event of run.events) {
        const cursor = byAgent.get(event.agentId);
        if (cursor && isDeepStrictEqual(cursor.agent.events?.[cursor.index], event)) {
          cursor.agent.events[cursor.index++] = event;
        }
      }
    }
  }
  pool(chat);
  if (!reuseActivity) return;
  for (const lane of [chat, ...(chat.agentChats ?? [])]) {
    for (const run of lane.runs ?? []) {
      // Large turns are stored apart and never re-encoded with the session file.
      if (!run.finishedAt || run.status === 'running' || storedApart(run)) continue;
      // Cross-chat receipts can still change after a restart. Keep those
      // timelines mutable, including the agent's shared copy of each receipt.
      for (const entries of [run.events, run.approvals, ...(run.agents ?? []).map(agent => agent.events)]) {
        if (!entries?.length || entries.some(item => item.type === 'convoke_chat_message')) continue;
        archivedActivity.set(entries, checkpointSnapshot(entries, false, true));
      }
    }
  }
}

// JSON.parse for text held in several pieces, for documents that do not fit in
// one string. Only individual strings and numbers are ever joined. Repeated
// long strings are shared, and consumed pieces are released as parsing advances.
function parseLargeJson(pieces, strings = new Map()) {
  let index = 0, chunk = pieces[0] ?? '', at = 0;
  const fail = () => { throw new SyntaxError('Invalid JSON'); };
  function peek() {
    while (at >= chunk.length) {
      pieces[index++] = '';
      if (index >= pieces.length) return '';
      chunk = pieces[index];
      at = 0;
    }
    return chunk[at];
  }
  function next() {
    let c = peek();
    while (c === ' ' || c === '\n' || c === '\r' || c === '\t') { at++; c = peek(); }
    return c;
  }
  function expect(c) {
    if (next() !== c) fail();
    at++;
  }
  function string() {
    if (next() !== '"') fail();
    let from = at++, backslashes = 0, raw = '';
    for (;;) {
      const quote = chunk.indexOf('"', at);
      const end = quote < 0 ? chunk.length : quote;
      let run = 0;
      while (end - run > at && chunk[end - run - 1] === '\\') run++;
      // A run covering the whole segment continues one from the previous piece.
      backslashes = run === end - at ? backslashes + run : run;
      if (quote >= 0) {
        at = quote + 1;
        if (backslashes % 2 === 0) break;
        backslashes = 0;
      } else {
        raw += chunk.slice(from);
        at = chunk.length;
        if (!peek()) fail();
        from = 0;
      }
    }
    const value = JSON.parse(raw + chunk.slice(from, at));
    if (value.length < 64) return value;
    const match = strings.get(value);
    if (match !== undefined) return match;
    strings.set(value, value);
    return value;
  }
  function value(depth) {
    const c = next();
    if (c === '"') return string();
    if (c !== '{' && c !== '[') {
      let raw = '';
      for (let d = c; /[-+.0-9a-zA-Z]/.test(d); d = peek()) { raw += d; at++; }
      return JSON.parse(raw);
    }
    if (depth > 1000) fail();
    at++;
    const array = c === '[', close = array ? ']' : '}';
    const result = array ? [] : {};
    if (next() === close) { at++; return result; }
    for (;;) {
      if (array) result.push(value(depth + 1));
      else {
        const key = string();
        expect(':');
        const entry = value(depth + 1);
        // As in JSON.parse, this key is data and never a prototype.
        if (key === '__proto__') Object.defineProperty(result, key, { value: entry, writable: true, enumerable: true, configurable: true });
        else result[key] = entry;
      }
      if (next() !== ',') break;
      at++;
    }
    expect(close);
    return result;
  }
  const result = value(0);
  if (next()) fail();
  return result;
}

// Consume a workspace one conversation at a time. Leave a null for each
// extracted object so JSON.parse still checks commas, brackets and metadata.
// The decoder handles split UTF-8 sequences, including inside escaped strings.
async function readSession(stateFile, reuseActivity, input, onVersion, deferActivity = false) {
  const strings = new Map();
  const files = deferActivity ? existing(path.dirname(stateFile)) : null;
  const chats = [];
  let metadata = '', entry = [], entryLength = 0, depth = 0, quoted = false, escaped = false;
  let inChats = false, inEntry = false, found = false;
  input ??= fs.createReadStream(stateFile, { encoding: 'utf8', highWaterMark: CHECKPOINT_CHUNK_LENGTH });
  try {
    for await (const chunk of input) {
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const c = chunk[i];
        if (quoted) {
          if (escaped) escaped = false;
          else if (c === '\\') escaped = true;
          else if (c === '"') quoted = false;
        } else if (c === '"') quoted = true;
        else if (c === '[' || c === '{') {
          if (depth === 1 && c === '[' && !found) {
            metadata += chunk.slice(start, i);
            start = i;
            if (/"conversations"\s*:\s*$/.test(metadata)) inChats = found = true;
          } else if (inChats && depth === 2 && c === '{') {
            metadata += chunk.slice(start, i) + 'null';
            start = i;
            inEntry = true;
          }
          depth++;
        } else if (c === ']' || c === '}') {
          depth--;
          if (inEntry && depth === 2) {
            entry.push(chunk.slice(start, i + 1));
            entryLength += i + 1 - start;
            const chat = entryLength > NATIVE_PARSE_LENGTH ? parseLargeJson(entry, strings) : JSON.parse(entry.join(''));
            // Finished turns stay on disk until something reads them.
            const held = files ? await holdBack(path.dirname(stateFile), chat, files) : [];
            const remember = await restoreChat(path.dirname(stateFile), chat, strings);
            decodeChat(chat);
            restoreHistory(chat, strings, reuseActivity);
            remember();
            // Encode finished activity now rather than during the first save.
            if (reuseActivity) {
              const small = lane => ({ ...lane, runs: lane.runs?.filter(run => !storedApart(run)) });
              encoder.encodeChat({ ...small(chat), ...(chat.agentChats && { agentChats: chat.agentChats.map(small) }) });
            }
            for (const attach of held) attach();
            chats.push(chat);
            start = i + 1;
            entry = [];
            entryLength = 0;
            inEntry = false;
          }
          if (depth === 1) inChats = false;
        }
      }
      if (inEntry) {
        entry.push(chunk.slice(start));
        entryLength += chunk.length - start;
      } else metadata += chunk.slice(start);
    }
    if (inEntry) throw new SyntaxError('Incomplete conversation');
    const state = parseSessionState(metadata, stateFile, onVersion);
    if (found) {
      if (chats.length !== state.conversations.length || state.conversations.some(item => item !== null)) {
        throw new SyntaxError('Invalid conversation list');
      }
      state.conversations = chats;
    }
    return state;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error('Convoke could not read its session file at ' + stateFile + '.', { cause: error });
  }
}

// Persist desktop turn starts and new queue entries independently of the much larger chat history.
// A snapshot only supersedes entries durable before it started. Its sequence
// prevents replay after a crash between snapshot promotion and journal cleanup.
function createQueueJournal(filename) {
  let sequence = 0;
  let entries = [];
  let writing = Promise.resolve();

  function enqueue(task) {
    const result = writing.then(task);
    writing = result.catch(() => {});
    return result;
  }

  async function write(rows) {
    const tmp = filename + '.pending';
    await fs.promises.writeFile(tmp, JSON.stringify(rows), { mode: 0o600, flush: true });
    await fs.promises.rename(tmp, filename);
  }

  async function appendTurn(chat, lane, message, run, fresh) {
    // Keep only the newly appended records and the metadata needed to
    // reconstruct an interrupted first turn. Never clone a lane's history.
    const { id, projectId, title, createdAt, updatedAt, settings } = chat;
    const turn = { run, title, updatedAt, settings };
    if (fresh) turn.created = { id, projectId, title, createdAt, updatedAt, settings, pinned: false,
      ...(chat.nativeSessions && { nativeSessions: {} }) };
    return append(chat, lane, message, turn);
  }

  function append(chat, lane, entry, turn) {
    const agent = lane === chat ? null : { id: lane.id, title: lane.title, label: lane.label,
      provider: lane.provider, model: lane.model, instructions: lane.instructions,
      ...(lane.nativeWorkerId && { nativeWorkerId: lane.nativeWorkerId }) };
    if (agent && turn) {
      if (lane.reasoningMode) agent.reasoningMode = lane.reasoningMode;
      if (lane.serviceTier) agent.serviceTier = lane.serviceTier;
    }
    const row = structuredClone({ chatId: chat.id, agent, entry, turn });
    return enqueue(async () => {
      row.seq = sequence + 1;
      const next = entries.concat(row);
      await write(next);
      entries = next;
      sequence = row.seq;
    });
  }

  function restore(state, rows) {
    sequence = state.queueSequence ?? 0;
    entries = rows.filter(row => row.seq > sequence);
    for (const { chatId, agent, entry, turn, seq } of entries) {
      sequence = Math.max(sequence, seq);
      let chat = state.conversations.find(item => item.id === chatId);
      if (!chat && turn?.created) {
        chat = { ...turn.created, messages: [], runs: [] };
        state.conversations.unshift(chat);
        state.activeConversationId ??= chat.id;
      }
      if (!chat) continue;
      let lane = chat;
      if (agent) {
        lane = (chat.agentChats ??= []).find(item => item.id === agent.id);
        if (!lane) {
          lane = { ...agent, runs: [], messages: [] };
          chat.agentChats.push(lane);
        }
      }
      if (lane.messages.some(item => item.id === entry.id) ||
          lane.queuedMessages?.some(item => item.id === entry.id)) continue;
      if (turn) {
        // Recovery marks a running turn interrupted. Never replay a prompt
        // automatically, even if the process stopped before dispatch.
        if (lane.runs.some(item => item.id === turn.run.id)) continue;
        if (agent) Object.assign(lane, agent);
        lane.messages.push(entry);
        lane.runs.push(turn.run);
        chat.settings = turn.settings;
        chat.title = turn.title;
        chat.updatedAt = turn.updatedAt;
        delete chat.sidebarUpdatedAt;
      } else (lane.queuedMessages ??= []).push(entry);
    }
    return state;
  }

  function compact(through) {
    if (!entries.length || entries[0].seq > through) return;
    enqueue(async () => {
      const remaining = entries.filter(row => row.seq > through);
      if (remaining.length === entries.length) return;
      if (remaining.length) await write(remaining);
      else await fs.promises.rm(filename, { force: true });
      entries = remaining;
    }).catch(error => console.warn('Queue cleanup failed', error));
  }

  return { append, appendTurn, compact, snapshot: state => sequence ? { ...state, queueSequence: sequence } : state,
    load: async state => {
      const json = await fs.promises.readFile(filename, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '[]';
      });
      return restore(state, JSON.parse(json));
    },
    read: state => restore(state, fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename, 'utf8')) : []),
  };
}

function createSessionStore(dataDir, { journalQueues = false } = {}) {
  const journal = createQueueJournal(path.join(dataDir, "sessions.queue.json"));
  const stateFile = path.join(dataDir, 'sessions.json');
  const checkpointFile = stateFile + '.checkpoint';
  let commitRevision = 0;
  let queuedCheckpoint;
  let checkpointWrite;
  let checkpointAbort;
  let format;
  // Pieces the session file on disk refers to; unknown until this run saves it.
  let savedPieces;

  // Activity of deleted chats goes once the file no longer refers to it.
  function committed(used) {
    try {
      const dropped = savedPieces && [...savedPieces].filter(name => !used.has(name));
      if (!savedPieces || dropped.length) removeUnused(dataDir, used, dropped);
      savedPieces = used;
    } catch (error) { console.warn('Could not remove unused activity files', error); }
  }
  fs.mkdirSync(dataDir, { recursive: true });

  // An earlier layout must be copied aside before anything replaces it, because
  // older releases cannot read this one. Returns where to put the copy.
  function backupTarget() {
    let source;
    try { source = fs.openSync(stateFile, 'r'); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    let info, version;
    try {
      const header = Buffer.alloc(64);
      const length = fs.readSync(source, header, 0, header.length, 0);
      version = /^\s*\{\s*"version"\s*:\s*(\d+)\s*[,}]/.exec(header.toString('utf8', 0, length))?.[1] ?? '1';
      if (version === String(STORED_VERSION)) return null;
      info = fs.fstatSync(source);
    } finally { fs.closeSync(source); }
    // An earlier backup is never overwritten.
    const backupFile = path.join(dataDir, 'sessions.v' + version + '-backup.json');
    const earlier = fs.statSync(backupFile, { throwIfNoEntry: false });
    if (!earlier) return backupFile;
    if (earlier.size === info.size && Math.abs(earlier.mtimeMs - info.mtimeMs) < 1) return null;
    return path.join(dataDir, 'sessions.v' + version + '-backup-' + Date.now() + '.json');
  }

  function flushFile(filename) {
    const fd = fs.openSync(filename, 'r+');
    try { fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
  }

  const pendingBackup = path.join(dataDir, 'sessions.backup.pending');

  // After a failed copy this run keeps writing version 1.
  function backupFailed(error) {
    fs.rmSync(pendingBackup, { force: true });
    console.warn('Could not back up the session file; keeping the previous format', error);
    format = FILE_VERSION;
  }

  function prepareFormatSync() {
    if (format) return format;
    try {
      const target = backupTarget();
      if (target) {
        fs.copyFileSync(stateFile, pendingBackup);
        flushFile(pendingBackup);
        fs.renameSync(pendingBackup, target);
      }
      format = STORED_VERSION;
    } catch (error) { backupFailed(error); }
    return format;
  }

  // The same, without blocking startup. Nothing saves until loading resolves.
  async function prepareFormat() {
    if (format) return;
    try {
      const target = backupTarget();
      if (target) {
        await fs.promises.copyFile(stateFile, pendingBackup);
        flushFile(pendingBackup);
        await fs.promises.rename(pendingBackup, target);
      }
      format = STORED_VERSION;
    } catch (error) { backupFailed(error); }
  }

  const fileState = (state, used) => prepareFormatSync() === STORED_VERSION ? storedState(state, dataDir, used) : state;

  function emptyState() {
    return { version: FILE_VERSION, projects: [], conversations: [], activeConversationId: null };
  }

  function load() {
    try {
      return journal.read(parseSessionState(fs.readFileSync(stateFile, 'utf8'), stateFile));
    } catch (error) {
      if (error.code === 'ENOENT') return journal.read(emptyState());
      throw error;
    }
  }

  async function loadAsync({ reuseActivity = false, deferActivity = false } = {}) {
    let state;
    let version;
    try {
      state = await readSession(stateFile, reuseActivity, undefined, found => { version = found; }, deferActivity);
    } catch (error) {
      if (error.code === 'ENOENT') return journal.load(emptyState());
      throw error;
    }
    await prepareFormat();
    // Converting a large history here keeps the first save from stalling.
    if (format === STORED_VERSION && version !== STORED_VERSION) await storeActivity(state, dataDir);
    return journal.load(state);
  }

  function save(state) {
    state = journal.snapshot(state);
    const pendingFile = stateFile + '.pending';
    const used = new Set();
    const stored = fileState(state, used);
    // The synchronous path cannot be mutated mid-write. Use the same
    // bounded encoder without retaining another tree or a workspace-sized string.
    const fd = fs.openSync(pendingFile, 'w');
    try {
      for (const chunk of checkpointChunks(checkpointSnapshot(stored, false))) {
        fs.writeFileSync(fd, chunk, 'utf8');
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(pendingFile, stateFile);
    journal.compact(state.queueSequence ?? 0);
    commitRevision += 1;
    queuedCheckpoint = undefined;
    checkpointAbort?.abort();
    committed(used);
  }

  async function writeCheckpoints() {
    try {
      while (queuedCheckpoint) {
        const state = journal.snapshot(queuedCheckpoint);
        queuedCheckpoint = undefined;
        const startedAt = commitRevision;
        checkpointAbort = new AbortController();
        const { signal } = checkpointAbort;
        const used = new Set();
        try {
          const snapshot = checkpointSnapshot(fileState(state, used));
          await fs.promises.writeFile(checkpointFile, checkpointChunks(snapshot), { encoding: 'utf8', flush: true, signal });
        } catch (error) {
          if (!signal.aborted || error.name !== 'AbortError') throw error;
        }
        // Keep the revision check and promotion together so a synchronous save cannot slip between them.
        if (startedAt === commitRevision) {
          fs.renameSync(checkpointFile, stateFile);
          journal.compact(state.queueSequence ?? 0);
          committed(used);
        }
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

  // Writes changed activity a piece at a time, so the save that follows is short.
  const prepare = async state => {
    if (prepareFormatSync() === STORED_VERSION) await storeActivity(state, dataDir);
  };

  return { load, loadAsync, save, saveCheckpoint, prepare, ...(journalQueues && { appendQueue: journal.append, appendTurn: journal.appendTurn }) };
}

module.exports = { createSessionStore, parseSessionState, parseLargeJson, readSession };
