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
// Finished turns keep their stored form, so a save does not compare a whole
// history value by value. Appends and removals show in the lists themselves.
const settled = new WeakMap();
// Built once and never edited, so a save need not copy them.
const fixedArrays = new WeakMap();
// Receipts are the only known edit to finished activity. In case of another,
// each save also compares a slice of the settled turns in full, in rotation.
const AUDIT_ENTRIES = 20_000;
const audit = { round: 1, left: AUDIT_ENTRIES, behind: false };

function beginSave() {
  if (!audit.behind) audit.round++;
  audit.left = AUDIT_ENTRIES;
  audit.behind = false;
}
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

// Progress updates are separate from the final answer. Reassemble streamed
// Markdown only within the same public agent, provider call and section.
function replyTexts(events, agentId) {
  const sections = new Map();
  let currentCall;
  let reply;
  for (const [index, event] of events.entries()) {
    if ((event.agentId ?? 'lead') !== agentId || event.phase === 'planning' || event.phase === 'review') continue;
    if (event.type === 'provider_call_started') currentCall = event.callId ?? index;
    if (event.type === 'provider_call_finished' && (event.callId == null || event.callId === currentCall)) currentCall = null;
    // The renderer shows streamed replies before the final message exists.
    // Never join pieces across tools, agents, calls or different sections.
    if (event.type === 'text_delta' && typeof event.text === 'string') {
      const call = event.callId ?? currentCall ?? event.phase;
      if (!reply || reply.call !== call || reply.section !== event.sectionId) {
        reply = { call, section: event.sectionId, key: index };
      }
      sections.set(reply.key, (sections.get(reply.key) ?? '') + event.text);
    } else if (event.type !== 'usage') reply = null;
    if (!['assistant_commentary', 'assistant_commentary_delta'].includes(event.type) || typeof event.text !== 'string') continue;
    const key = JSON.stringify([event.callId ?? currentCall ?? event.phase, event.sectionId ?? index]);
    const prefix = event.type === 'assistant_commentary' ? '' : sections.get(key) ?? '';
    sections.set(key, prefix + event.text);
  }
  return [...sections.values()];
}

// An agent's timeline repeats entries of run.events; store their positions.
function agentPositions(events, own) {
  const cached = positions.get(own);
  const same = (at, i) => typeof at === 'number' ? events[at] === own[i] : cached.own[i] === own[i];
  if (cached && cached.events === events && cached.length === events.length && cached.result.length === own.length &&
      cached.result.every(same)) {
    return cached.result;
  }
  const stored = (entry, at) => at !== undefined ? at
    : entry === null || typeof entry !== 'object' || Object.hasOwn(entry, '$lit') ? { $lit: entry } : entry;
  let result;
  // A running turn only appends. Extend the last answer while it still holds.
  if (cached && cached.events === events && cached.length && events.length >= cached.length &&
      events[cached.length - 1] === cached.last && own.length >= cached.result.length && cached.result.every(same)) {
    const index = new Map();
    for (let i = cached.length; i < events.length; i++) index.set(events[i], i);
    const added = own.slice(cached.result.length);
    if (added.every(entry => index.has(entry))) result = cached.result.concat(added.map(entry => index.get(entry)));
  }
  if (!result) {
    const index = new Map(events.map((item, position) => [item, position]));
    result = own.map(entry => stored(entry, index.get(entry)));
  }
  positions.set(own, { events, length: events.length, last: events[events.length - 1], own: own.slice(), result });
  return result;
}

// What would show that a finished turn gained, lost or replaced activity.
function shape(run) {
  const found = [];
  for (const list of [run.events, run.approvals, ...(Array.isArray(run.agents) ? run.agents.map(agent => agent?.events) : [])]) {
    found.push(list, list?.length, list?.[list.length - 1]);
  }
  return found;
}

function settledParts(directory, run, files) {
  const known = settled.get(run);
  if (!known || known.directory !== directory) return;
  const now = shape(run);
  if (now.length !== known.shape.length || now.some((value, i) => value !== known.shape[i])) return;
  // A reply or delivery receipt from another chat is edited in place.
  if (!known.receipts.every(({ entry, values }) => unchanged(values, [entry], 0, 1))) return;
  for (const name of known.names) if (!files.has(name + '.json')) return;
  return known;
}

function* storeParts(directory, run, files) {
  const names = new Set();
  const parts = { directory, names };
  if (Array.isArray(run.events)) parts.events = yield* storeList(directory, run, 'events', names, files);
  if (Array.isArray(run.approvals)) parts.approvals = yield* storeList(directory, run, 'approvals', names, files);
  if (Array.isArray(run.agents) && Array.isArray(run.events)) {
    parts.positions = run.agents.map(agent => !Array.isArray(agent?.events) || !agent.events.length ? null
      : agentPositions(run.events, agent.events));
  }
  return parts;
}

function* storeRun(directory, run, used, files, deferredForm) {
  const unloaded = deferredForm?.(directory, run, used, files, fixedArrays);
  if (unloaded) return unloaded;
  if (!storedApart(run)) return run;
  const finished = Boolean(run.finishedAt && run.status !== 'running');
  let parts = finished ? settledParts(directory, run, files) : undefined;
  if (parts && parts.round !== audit.round) {
    if (audit.left > 0) {
      audit.left -= run.events?.length ?? 0;
      parts = undefined;
    } else audit.behind = true;
  }
  if (!parts) {
    parts = yield* storeParts(directory, run, files);
    parts.round = audit.round;
    if (finished) {
      parts.shape = shape(run);
      parts.receipts = (Array.isArray(run.events) ? run.events : []).filter(entry => entry?.type === 'convoke_chat_message')
        .map(entry => ({ entry, values: capture([entry], 0, 1) }));
      for (const list of parts.positions ?? []) {
        // Entries stored in place can still change, so those lists stay copied.
        if (list?.every(at => typeof at === 'number')) fixedArrays.set(list, { length: list.length * 7 });
      }
      settled.set(run, parts);
    }
  }
  for (const name of parts.names) used.add(name);
  const result = { ...run };
  if (Array.isArray(run.events)) result.events = parts.events;
  if (Array.isArray(run.approvals)) result.approvals = parts.approvals;
  if (result.events === run.events && result.approvals === run.approvals) return run;
  if (parts.positions) {
    result.agents = run.agents.map((agent, i) => parts.positions[i] ? { ...agent, events: parts.positions[i] } : agent);
    // Positions must be rebuilt into objects even when the events stayed inline.
    result.storedPositions = true;
  }
  return result;
}

// Returns the chat as written to the session file, adding the pieces it uses.
function* storeChat(directory, chat, used, files, deferredForm) {
  let changed = false;
  function* lane(value) {
    if (!Array.isArray(value?.runs)) return value;
    const runs = [];
    let replaced = false;
    for (const run of value.runs) {
      const stored = yield* storeRun(directory, run, used, files, deferredForm);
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
      // Turn summaries go with the pieces they describe.
      names = fs.readdirSync(folder).filter(file => file.endsWith('.tmp') || /^[a-f0-9]{40}(\.turn|\.view)?\.json$/.test(file))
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

module.exports = { ACTIVITY_FOLDER, beginSave, existing, fixedArrays, pieceFile, pool, readPiece, remember, replyTexts,
  storeChat, storedApart, restoreChat, restoreChatSync, removeUnused };
