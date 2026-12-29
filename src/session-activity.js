'use strict';

// A turn's recorded activity is most of a long chat. Rewriting it on every save
// stalls the app for seconds, so it is stored in pieces that are written once:
//   run.events / run.approvals   {$activity: [name, ...], tail: [...]}
//   run.agents[].events          positions in run.events
// Each piece is a file in the Activity folder, named for its own contents. Only
// the file layout changes; loading rebuilds the arrays before anything reads them.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createSessionEncoder, decodeChat } = require('./session-format');

const ACTIVITY_FOLDER = 'Activity';
const PIECE = { events: 2000, approvals: 500 };
const SMALLEST_STORED_APART = 200;
// Characters of text, so large command output cannot make one enormous file.
const PIECE_TEXT = 4 * 1024 * 1024;
const FLAG = 'convokeStoredRefs';
const pieceName = /^[a-f0-9]{40}$/;

// Remembers which entries each written piece holds, so it is not written again.
const written = new WeakMap();
const positions = new WeakMap();
const encoder = createSessionEncoder(() => false, () => {});

const pieceFile = (directory, name) => path.join(directory, ACTIVITY_FOLDER, name + '.json');

// Every top-level value of every entry. Entries are edited in place (delivery
// status, streamed text), and comparing the values finds any such change.
function capture(list, start, end) {
  const values = [];
  for (let i = start; i < end; i++) {
    const entry = list[i];
    values.push(entry);
    for (const key in entry) values.push(entry[key]);
  }
  return values;
}

function unchanged(values, list, start, end) {
  let at = 0;
  for (let i = start; i < end; i++) {
    const entry = list[i];
    if (values[at++] !== entry) return false;
    for (const key in entry) if (values[at++] !== entry[key]) return false;
  }
  return at === values.length;
}

function writePiece(directory, field, entries) {
  const run = encoder.encodeChat({ runs: [{ [field]: entries }] }).runs[0];
  const json = JSON.stringify({ [field]: run[field] });
  const name = createHash('sha256').update(json).digest('hex').slice(0, 40);
  const file = pieceFile(directory, name);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const pending = file + '.' + process.pid + '.tmp';
    const fd = fs.openSync(pending, 'w', 0o600);
    try {
      fs.writeFileSync(fd, json, 'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(pending, file);
  }
  return name;
}

function cacheFor(directory, list) {
  let cache = written.get(list);
  if (cache?.directory !== directory) written.set(list, cache = { directory, pieces: new Map() });
  return cache.pieces;
}

function textLength(value) {
  if (typeof value === 'string') return value.length;
  if (!value || typeof value !== 'object') return 0;
  let length = 0;
  for (const key in value) length += textLength(value[key]);
  return length;
}

// Where the piece starting here ends, and whether it has reached its full size.
function pieceEnd(list, field, start, limit) {
  let end = start, text = 0;
  while (end < limit && end - start < PIECE[field] && text < PIECE_TEXT) text += textLength(list[end++]);
  return { end, full: end - start === PIECE[field] || text >= PIECE_TEXT };
}

// Yields after each piece it writes, so a first conversion can give up the thread.
function existing(directory) {
  try { return new Set(fs.readdirSync(path.join(directory, ACTIVITY_FOLDER))); }
  catch (error) {
    if (error.code === 'ENOENT') return new Set();
    throw error;
  }
}

function* storeList(directory, run, field, used, files) {
  const list = run[field];
  const finished = Boolean(run.finishedAt && run.status !== 'running');
  // A running turn keeps its newest entries inline, where they are still changing.
  const limit = finished ? list.length : list.length - PIECE[field];
  const pieces = cacheFor(directory, list);
  const names = [];
  let start = 0;
  while (start < limit) {
    let piece = pieces.get(start);
    if (!piece || piece.end > limit || !(piece.full || finished && piece.end === list.length) ||
        !unchanged(piece.values, list, start, piece.end) || !files.has(piece.name + '.json')) {
      const { end, full } = pieceEnd(list, field, start, limit);
      if (!full && !finished) break;
      piece = { end, full, values: capture(list, start, end), name: writePiece(directory, field, list.slice(start, end)) };
      files.add(piece.name + '.json');
      pieces.set(start, piece);
      yield;
    }
    names.push(piece.name);
    used.add(piece.name);
    start = piece.end;
  }
  return start ? { $activity: names, tail: list.slice(start) } : list;
}

function storedApart(run) {
  const events = Array.isArray(run?.events) ? run.events.length : 0;
  const approvals = Array.isArray(run?.approvals) ? run.approvals.length : 0;
  if (events + approvals < SMALLEST_STORED_APART) return false;
  return Boolean(run.finishedAt && run.status !== 'running') || events >= 2 * PIECE.events;
}

// An agent's timeline repeats entries of run.events; store their positions.
function agentPositions(events, own) {
  const cached = positions.get(own);
  if (cached && cached.events === events && cached.length === events.length && cached.result.length === own.length &&
      cached.result.every((at, i) => typeof at === 'number' ? events[at] === own[i] : cached.own[i] === own[i])) {
    return cached.result;
  }
  const index = new Map(events.map((item, position) => [item, position]));
  const result = own.map(entry => {
    const at = index.get(entry);
    if (at !== undefined) return at;
    return entry === null || typeof entry !== 'object' || Object.hasOwn(entry, '$lit') ? { $lit: entry } : entry;
  });
  positions.set(own, { events, length: events.length, own: own.slice(), result });
  return result;
}

function* storeRun(directory, run, used, files) {
  if (!storedApart(run)) return run;
  const result = { ...run };
  if (Array.isArray(run.events)) {
    result.events = yield* storeList(directory, run, 'events', used, files);
  }
  if (Array.isArray(run.approvals)) result.approvals = yield* storeList(directory, run, 'approvals', used, files);
  if (result.events === run.events && result.approvals === run.approvals) return run;
  if (Array.isArray(run.agents) && Array.isArray(run.events)) {
    result.agents = run.agents.map(agent => !Array.isArray(agent?.events) || !agent.events.length ? agent
      : { ...agent, events: agentPositions(run.events, agent.events) });
    // Positions must be rebuilt into objects even when the events stayed inline.
    result.storedPositions = true;
  }
  return result;
}

// Returns the chat as written to the session file, adding the pieces it uses.
function* storeChat(directory, chat, used, files) {
  let changed = false;
  function* lane(value) {
    if (!Array.isArray(value?.runs)) return value;
    const runs = [];
    let replaced = false;
    for (const run of value.runs) {
      const stored = yield* storeRun(directory, run, used, files);
      replaced ||= stored !== run;
      runs.push(stored);
    }
    if (!replaced) return value;
    changed = true;
    return { ...value, runs };
  }
  let result = yield* lane(chat);
  if (Array.isArray(chat?.agentChats)) {
    const agentChats = [];
    for (const item of chat.agentChats) agentChats.push(yield* lane(item));
    if (agentChats.some((item, i) => item !== chat.agentChats[i])) result = { ...result, agentChats };
  }
  return changed ? { ...result, [FLAG]: 1 } : result;
}

const lanes = chat => [chat, ...(chat?.agentChats ?? [])];

function storedLists(chat) {
  const found = [];
  for (const lane of lanes(chat)) {
    for (const run of lane?.runs ?? []) {
      delete run.storedPositions;
      for (const field of ['events', 'approvals']) {
        if (Array.isArray(run[field]?.$activity)) found.push({ run, field });
      }
    }
  }
  return found;
}

function readPiece(directory, field, name, json) {
  if (json === undefined) throw new SyntaxError('Missing activity file ' + name);
  const run = JSON.parse(json);
  if (!Array.isArray(run?.[field])) throw new SyntaxError('Invalid activity file ' + name);
  return decodeChat({ [FLAG]: 1, runs: [run] }).runs[0][field];
}

// Rebuilds the arrays in place. A missing piece fails the load; never guess.
function* restoreLists(directory, chat, strings, loaded) {
  for (const { run, field } of storedLists(chat)) {
    const { $activity: names, tail } = run[field];
    const list = [];
    for (const name of names) {
      if (!pieceName.test(name)) throw new SyntaxError('Invalid activity reference');
      const json = yield pieceFile(directory, name);
      const start = list.length;
      for (const entry of readPiece(directory, field, name, json)) {
        if (strings) pool(entry, strings);
        list.push(entry);
      }
      loaded.push({ list, start, end: list.length, field, name });
    }
    for (const entry of tail ?? []) list.push(entry);
    run[field] = list;
  }
}

// Long strings repeat across entries and pieces; hold each once.
function pool(record, strings) {
  for (const key in record) {
    const value = record[key];
    if (typeof value === 'string' && value.length >= 64) {
      const match = strings.get(value);
      if (match !== undefined) record[key] = match;
      else strings.set(value, value);
    } else if (value && typeof value === 'object') pool(value, strings);
  }
}

function remember(directory, loaded) {
  for (const { list, start, end, field, name } of loaded) {
    const { full } = pieceEnd(list, field, start, end);
    cacheFor(directory, list).set(start, { end, full, name, values: capture(list, start, end) });
  }
}

const readMissing = error => {
  if (error.code === 'ENOENT') return undefined;
  throw error;
};

// Both return a callback to run once the loaded entries have their final values.
async function restoreChat(directory, chat, strings) {
  const loaded = [];
  const steps = restoreLists(directory, chat, strings, loaded);
  for (let step = steps.next(); !step.done;) {
    step = steps.next(await fs.promises.readFile(step.value, 'utf8').catch(readMissing));
  }
  return () => remember(directory, loaded);
}

function restoreChatSync(directory, chat) {
  const loaded = [];
  const steps = restoreLists(directory, chat, null, loaded);
  for (let step = steps.next(); !step.done;) {
    let json;
    try { json = fs.readFileSync(step.value, 'utf8'); }
    catch (error) { readMissing(error); }
    step = steps.next(json);
  }
  return () => remember(directory, loaded);
}

// Deletes pieces nothing refers to any more, such as those of a deleted chat.
function removeUnused(directory, used, candidates) {
  const folder = path.join(directory, ACTIVITY_FOLDER);
  let names = candidates;
  if (!names) {
    try {
      names = fs.readdirSync(folder).filter(file => file.endsWith('.tmp') || pieceName.test(file.replace(/\.json$/, '')))
        .map(file => file.replace(/\.json$/, ''));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
  }
  for (const name of names) {
    if (used.has(name)) continue;
    fs.rmSync(name.endsWith('.tmp') ? path.join(folder, name) : pieceFile(directory, name), { force: true });
  }
}

module.exports = { ACTIVITY_FOLDER, existing, storeChat, storedApart, restoreChat, restoreChatSync, removeUnused };
