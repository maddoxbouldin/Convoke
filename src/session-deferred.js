'use strict';

// A finished turn's activity stays on disk until something reads it. In memory
// its run keeps the stored references and a small summary. Reading the run's
// events or approvals, or an agent's timeline, loads all of them and turns it
// back into an ordinary run, so code that does not know about this still sees
// everything. Only the paths that run often ask the summary instead.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { ACTIVITY_FOLDER, pieceFile, pool, readPiece, remember, replyTexts } = require('./session-activity');
const { compactEvents } = require('./renderer/stream-updates');
const { timeCalls } = require('./renderer/usage-data');

// Raise this whenever a summary gains or changes a field.
const SUMMARY_VERSION = 2;
const INDEX_TYPES = new Set(['provider_call_started', 'provider_call_finished', 'agent_assignment']);
// An agent's own timeline is only searched for how it was dispatched.
const WORKER_TYPES = new Set(['provider_call_started', 'agent_assignment']);
const computerApprovals = new Set(['computer_start', 'desktop_view', 'desktop_capture']);
const records = new WeakMap(); // run -> record
const owners = new WeakMap();  // run or agent -> record, while not loaded
const stats = { loads: 0, onLoad: null };

const stored = value => Array.isArray(value?.$activity) && !value.tail?.length;

function canDefer(run) {
  return Boolean(run?.finishedAt && run.status !== 'running' && run.storedPositions && stored(run.events) &&
    (run.approvals === undefined || stored(run.approvals) || Array.isArray(run.approvals) && !run.approvals.length) &&
    Array.isArray(run.agents) && run.agents.every(agent => agent.events === undefined || Array.isArray(agent.events)));
}

function without(source, ...keys) {
  const result = {};
  for (const key of Object.keys(source)) if (!keys.includes(key)) result[key] = source[key];
  return result;
}

function ownEvents(events, own) {
  return own.map(entry => {
    if (typeof entry === 'number') {
      if (!Number.isInteger(entry) || entry < 0 || entry >= events.length) throw new SyntaxError('Invalid stored reference');
      return events[entry];
    }
    return entry && Object.hasOwn(entry, '$lit') ? entry.$lit : entry;
  });
}

function readList(directory, field, value, texts, strings, loaded) {
  if (!value?.$activity) return value;
  const list = [];
  for (const name of value.$activity) {
    const file = pieceFile(directory, name);
    const start = list.length;
    for (const entry of readPiece(directory, field, name, texts?.get(file) ?? fs.readFileSync(file, 'utf8'))) {
      if (strings) pool(entry, strings);
      list.push(entry);
    }
    loaded?.push({ list, start, end: list.length, field, name });
  }
  return list;
}

function plain(target, key, value) {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function lazy(target, key, run) {
  Object.defineProperty(target, key, { enumerable: true, configurable: true,
    get() { materialize(run); return target[key]; },
    set(value) { materialize(run); target[key] = value; } });
}

// Loads a deferred run for good. texts holds piece files already read.
function materialize(run, texts) {
  const record = records.get(run);
  if (!record) return;
  const strings = new Map(), loaded = [];
  const events = readList(record.directory, 'events', record.stored.events, texts, strings, loaded);
  const approvals = readList(record.directory, 'approvals', record.stored.approvals, texts, strings, loaded);
  const agents = [...record.agents].map(([agent, own]) => [agent, ownEvents(events, own)]);
  records.delete(run);
  owners.delete(run);
  plain(run, 'events', events);
  if (record.stored.approvals !== undefined) plain(run, 'approvals', approvals);
  for (const [agent, own] of agents) {
    owners.delete(agent);
    plain(agent, 'events', own);
  }
  // The next save can keep the pieces as they are.
  remember(record.directory, loaded);
  stats.loads++;
  stats.onLoad?.(run);
}

const isDeferred = run => records.has(run);

// The same, a file at a time, for work that reads a whole history.
async function load(runs) {
  for (const run of runs) {
    const record = records.get(run);
    if (!record) continue;
    const texts = new Map();
    for (const value of [record.stored.events, record.stored.approvals]) {
      for (const name of value?.$activity ?? []) {
        const file = pieceFile(record.directory, name);
        texts.set(file, await fs.promises.readFile(file, 'utf8'));
      }
    }
    materialize(run, texts);
    await new Promise(setImmediate);
  }
}

function summarize(recorded, approvals, agents) {
  // The index keeps finished calls but not the updates that date their tokens.
  const events = timeCalls(recorded);
  const reviewed = new Set(agents.map(agent => agent.approvalId).filter(Boolean));
  const own = agents.map(agent => agent.events ?? []);
  const folders = {}, replies = {};
  for (const agent of agents) {
    folders[agent.id] = events.findLast(event => event.type === 'provider_call_started' && event.agentId === agent.id &&
      event.phase !== 'planning' && event.phase !== 'review' && typeof event.cwd === 'string' && path.isAbsolute(event.cwd))?.cwd;
    replies[agent.id] = replyTexts(events, agent.id);
  }
  return {
    turn: { v: SUMMARY_VERSION, length: events.length,
      computer: events.some(event => event.type === 'computer_activity') ||
        (approvals ?? []).some(entry => computerApprovals.has(entry.kind)),
      index: events.filter(event => INDEX_TYPES.has(event.type)),
      agents: own.map(list => list.filter(event => WORKER_TYPES.has(event.type))) },
    view: { v: SUMMARY_VERSION, events: compactEvents(events),
      reviewed: (approvals ?? []).filter(item => reviewed.has(item.id)),
      media: { questions: events.filter(event => event.type === 'user_question'),
        images: events.filter(event => event.type === 'image_generation_activity'), folders, replies } },
  };
}

async function readJson(file) {
  try {
    const value = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return value?.v === SUMMARY_VERSION ? value : null;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return null;
  }
}

async function writeJson(file, value) {
  const pending = file + '.' + process.pid + '.tmp';
  await fs.promises.writeFile(pending, JSON.stringify(value), { mode: 0o600 });
  await fs.promises.rename(pending, file);
}

// Summaries are a cache: named for the pieces they describe, and rebuilt from
// them when absent. A missing piece still fails the load.
async function summaryFor(directory, run, files) {
  const references = [run.events.$activity, run.approvals?.$activity ?? [],
    run.agents.map(agent => [agent.id, agent.approvalId ?? null, agent.events ?? null])];
  const key = createHash('sha256').update(JSON.stringify([SUMMARY_VERSION, ...references])).digest('hex').slice(0, 40);
  const names = [...references[0], ...references[1]];
  for (const name of names) {
    if (!/^[a-f0-9]{40}$/.test(name) || !files.has(name + '.json')) throw new SyntaxError('Missing activity file ' + name);
  }
  const turnFile = pieceFile(directory, key + '.turn');
  const viewFile = pieceFile(directory, key + '.view');
  let turn = files.has(key + '.turn.json') && files.has(key + '.view.json') ? await readJson(turnFile) : null;
  let view;
  if (!turn) {
    const texts = new Map();
    for (const name of names) {
      const file = pieceFile(directory, name);
      texts.set(file, await fs.promises.readFile(file, 'utf8'));
    }
    const events = readList(directory, 'events', run.events, texts);
    const approvals = readList(directory, 'approvals', run.approvals, texts);
    const agents = run.agents.map(agent => ({ ...agent, events: ownEvents(events, agent.events ?? []) }));
    const summary = summarize(events, approvals, agents);
    turn = summary.turn;
    try {
      await writeJson(viewFile, summary.view);
      await writeJson(turnFile, turn);
      files.add(key + '.turn.json').add(key + '.view.json');
    } catch (error) {
      console.warn('Could not save a turn summary', error);
      view = summary.view;
    }
  }
  return { turn, view, viewFile, names: [...names, key + '.turn', key + '.view'] };
}

// Takes the finished turns out of a parsed chat before its activity is
// restored. Returns what puts them back, not loaded, once the rest is ready.
async function holdBack(directory, chat, files) {
  const attach = [];
  for (const lane of [chat, ...(chat.agentChats ?? [])]) {
    for (const run of lane.runs ?? []) {
      if (!canDefer(run)) continue;
      const summary = await summaryFor(directory, run, files);
      const value = { events: run.events, approvals: run.approvals };
      const agents = new Map(run.agents.filter(agent => Array.isArray(agent.events) && agent.events.length)
        .map(agent => [agent, agent.events]));
      const record = { directory, stored: value, agents, ...summary,
        order: new Map(run.agents.map((agent, index) => [agent, index])) };
      delete run.events;
      delete run.approvals;
      delete run.storedPositions;
      for (const agent of agents.keys()) delete agent.events;
      attach.push(() => {
        records.set(run, record);
        owners.set(run, record);
        lazy(run, 'events', run);
        if (value.approvals !== undefined) lazy(run, 'approvals', run);
        for (const agent of agents.keys()) {
          owners.set(agent, record);
          lazy(agent, 'events', run);
        }
      });
    }
  }
  return attach;
}

// What the save writes for a run that was never loaded: the same references.
function storedForm(directory, run, used, files, fixed) {
  const record = records.get(run);
  if (!record) return;
  const referenced = record.names.filter(name => !name.includes('.'));
  if (record.directory !== directory || !referenced.every(name => files.has(name + '.json'))) return materialize(run);
  for (const name of record.names) used.add(name);
  const agents = run.agents.map(agent => {
    const own = record.agents.get(agent);
    if (!own || owners.get(agent) !== record) return agent;
    if (own.every(at => typeof at === 'number')) fixed.set(own, { length: own.length * 7 });
    return { ...without(agent, 'events'), events: own };
  });
  return { ...without(run, 'events', 'approvals', 'agents'), agents, events: record.stored.events,
    ...(record.stored.approvals !== undefined && { approvals: record.stored.approvals }), storedPositions: true };
}

function viewOf(record) {
  if (record.view) return record.view;
  return record.view = JSON.parse(fs.readFileSync(record.viewFile, 'utf8'));
}

// What the window shows for a turn, without loading it.
function standIn(run) {
  const record = records.get(run);
  if (!record) return;
  return { length: record.turn.length,
    project(selected, chatId) {
      const view = selected ? viewOf(record) : null;
      const events = view ? view.events : record.turn.index;
      return { ...without(run, 'events', 'approvals', 'agents'), events,
        agents: run.agents.map(agent => ({ ...without(agent, 'events'),
          events: record.turn.agents[record.order.get(agent)] ?? [] })),
        approvals: view ? view.reviewed : [],
        ...(view && events.length !== record.turn.length && { activityDeferred: { id: chatId, runId: run.id } }) };
    } };
}

// The calls and assignments of a run or of one agent's timeline. Unlike
// reading .events, this does not load anything.
function indexed(target) {
  const record = owners.get(target);
  if (!record) return target?.events;
  return record.order.has(target) ? record.turn.agents[record.order.get(target)] : record.turn.index;
}

const computerUse = run => records.get(run)?.turn.computer;
const mediaOf = run => records.has(run) ? viewOf(records.get(run)).media : undefined;

module.exports = { computerUse, holdBack, indexed, isDeferred, load, materialize, mediaOf, standIn, stats, storedForm };