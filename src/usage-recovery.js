'use strict';

// Usage that was used up but never added to a total: calls that were cut off
// before reporting one, and Codex context compactions in older chats.
const fs = require('node:fs');
const path = require('node:path');
const { readCompactions } = require('./codex-compaction');
const { estimate } = require('./renderer/openai-pricing');
const { liveRuns, timeCall, timeCalls } = require('./renderer/usage-data');
const { indexed, load } = require('./session-deferred');

const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheCreationInputTokens',
  'reasoningTokens', 'totalTokens', 'reportedCostUsd'];
const reported = [...USAGE_FIELDS, 'estimatedCostUsd'];
const quarterHour = 15 * 60 * 1000;

function addFields(target, usage, fields = USAGE_FIELDS) {
  const sum = { ...target };
  for (const field of fields) {
    if (Number.isFinite(usage?.[field])) sum[field] = (sum[field] ?? 0) + usage[field];
  }
  return sum;
}

// Calls that started and have no record of finishing.
function openCalls(events) {
  const open = new Map();
  for (const event of events ?? []) {
    if (event.type === 'provider_call_started' && event.callId) open.set(event.callId, event);
    else if (event.type === 'provider_call_finished') open.delete(event.callId);
  }
  return open;
}

const needsSettling = run => Boolean(run) && run.status !== 'running' && !run.callsSettled &&
  openCalls(indexed(run)).size > 0;

// A turn that was stopped, failed or lost with the app may never have heard a
// call finish. Closes each one with the last usage it reported. Returns whether
// the turn changed.
function settleCalls(run) {
  if (!needsSettling(run)) return false;
  const events = run.events, open = openCalls(events), latest = new Map();
  for (const event of events) {
    if (event.type !== 'usage' || !open.has(event.callId)) continue;
    // Estimates of streamed text are for display and are never counted.
    const counts = reported.filter(field => Number.isFinite(event.usage?.[field]));
    if (!counts.length) continue;
    const seen = latest.get(event.callId) ?? { usage: {} };
    for (const field of counts) seen.usage[field] = event.usage[field];
    seen.at = event.at;
    latest.set(event.callId, seen);
  }
  const added = [];
  for (const [callId, { usage, at }] of latest) {
    const { agentId, provider, model, resolvedModel, phase, serviceTier, reasoningMode } = open.get(callId);
    const call = { type: 'provider_call_finished', callId, agentId, provider, model,
      ...(resolvedModel && { resolvedModel }), ...(phase && { phase }), ...(serviceTier && { serviceTier }),
      ...(reasoningMode && { reasoningMode }), status: run.status === 'failed' ? 'failed' : 'cancelled',
      at, usage, recovered: true };
    timeCall(events, call);
    added.push(call);
    run.usage = addFields(run.usage, usage);
  }
  // Finished activity can be frozen, and a new list is what marks it to be saved.
  if (added.length) run.events = [...events, ...added];
  for (const agent of run.agents ?? []) {
    const own = added.filter(call => call.agentId === agent.id);
    if (!own.length) continue;
    if (agent.events) agent.events = [...agent.events, ...own];
    for (const call of own) agent.usage = addFields(agent.usage, call.usage);
  }
  run.callsSettled = true;
  return true;
}

const bucket = at => {
  const time = Date.parse(at);
  return new Date(time - time % quarterHour).toISOString();
};

// The same call with its thread's compaction requests added.
function withCompactions(call, rows) {
  let usage = call.usage;
  // A call with no updates of its own is counted where it finished.
  const { reportedCostUsd: _cost, ...tokens } = usage ?? {};
  const times = call.usageTimes?.map(time => ({ ...time })) ?? [{ at: bucket(call.at), usage: addFields({}, tokens) }];
  for (const row of rows) {
    const cost = Number.isFinite(usage?.estimatedCostUsd) ? estimate(call.resolvedModel ?? call.model, row.usage,
      { tier: call.serviceTier, at: row.at, request: true }) : null;
    usage = addFields(usage, { ...row.usage, ...(cost != null && { estimatedCostUsd: cost }) }, reported);
    const start = bucket(row.at);
    const index = times.findIndex(item => item.at === start);
    if (index >= 0) times[index].usage = addFields(times[index].usage, row.usage);
    else times.push({ at: start, usage: addFields({}, row.usage) });
  }
  times.sort((a, b) => a.at.localeCompare(b.at));
  return { ...call, usage, usageTimes: times, compactionCounted: true };
}

// The Codex calls of ended turns whose thread is known.
function codexCalls(run, before) {
  const calls = [], started = new Map();
  for (const event of indexed(run) ?? []) {
    if (event.type === 'provider_call_started') started.set(event.callId, event);
    if (event.type !== 'provider_call_finished' || event.compactionCounted || !(event.at < before)) continue;
    const start = started.get(event.callId);
    if ((event.provider ?? start?.provider) !== 'codex') continue;
    // A worker logs each call to its own thread. The lead of a linked chat
    // adds turns to one thread, told apart by when they ran.
    let threadId = event.nativeUsage?.sessionId;
    if (!threadId && event.agentId === 'lead' && run.model?.provider === 'codex') threadId = run.nativeSession?.id;
    if (!threadId) continue;
    calls.push({ callId: event.callId, threadId: threadId.toLowerCase(), turnId: event.nativeUsage?.turnId,
      from: start?.at, to: event.at });
  }
  return calls;
}

async function findLogs(homes, wanted) {
  const found = new Map();
  async function walk(folder) {
    let entries;
    try { entries = await fs.promises.readdir(folder, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.name.endsWith('.jsonl')) {
        const id = entry.name.slice(-42, -6).toLowerCase();
        if (wanted.has(id) && !found.has(id)) found.set(id, file);
      }
    }
  }
  for (const home of homes) {
    for (const folder of ['sessions', 'archived_sessions', path.join('convoke', 'sessions')]) {
      await walk(path.join(home, folder));
    }
  }
  return found;
}

// Loading and saving years of activity takes a while, so changed turns are
// saved a few at a time and the app stays usable between them.
function pacer(save) {
  let unsaved = 0;
  return async () => {
    if (++unsaved >= 8) {
      unsaved = 0;
      await save();
    }
    await new Promise(setImmediate);
  };
}

// Settles the cut-off calls of turns saved by earlier versions.
async function settleEarlierCalls({ conversations, save = () => {} }) {
  const changed = pacer(save);
  let settled = 0;
  for (const run of liveRuns(conversations)) {
    if (!needsSettling(run)) continue;
    await load([run]);
    if (!settleCalls(run)) continue;
    settled++;
    await changed();
  }
  return settled;
}

// Adds the compaction requests of calls that ended before this was counted
// live. Edited lists are replaced, so the next save writes them again.
async function countPastCompactions({ conversations, archived = [], before, homes = [], save = () => {} }) {
  const changed = pacer(save);
  const runs = [], wanted = new Set(), folders = new Set(homes);
  for (const run of [...liveRuns(conversations), ...archived]) {
    if (run.status === 'running') continue;
    const calls = codexCalls(run, before);
    if (!calls.length) continue;
    runs.push([run, calls]);
    for (const call of calls) wanted.add(call.threadId);
    // Convoke notes where each turn's logs were, as <home>/convoke/sessions.
    for (const root of [].concat(run.archiveRoots?.codex ?? [])) folders.add(path.dirname(path.dirname(root)));
  }
  if (!wanted.size) return 0;
  const logs = await findLogs(folders, wanted), compactions = new Map();
  for (const [id, file] of logs) {
    try { compactions.set(id, await readCompactions(file, id)); }
    catch (error) { console.warn('Could not read a Codex log', error.message); }
  }
  let counted = 0;
  for (const [run, calls] of runs) {
    const matches = new Map();
    for (const call of calls) {
      const rows = compactions.get(call.threadId)?.filter(row => call.turnId ? row.turnId === call.turnId
        : call.from && row.at >= call.from && row.at <= call.to);
      if (rows?.length) matches.set(call.callId, rows);
    }
    if (!matches.size) continue;
    await load([run]);
    const recorded = run.events, replaced = new Map();
    // Older calls have yet to note when their tokens were used.
    run.events = timeCalls(recorded).map((event, index) => {
      const rows = event.type === 'provider_call_finished' && !event.compactionCounted && matches.get(event.callId);
      if (!rows) {
        if (event !== recorded[index]) replaced.set(recorded[index], event);
        return event;
      }
      const call = withCompactions(event, rows);
      replaced.set(recorded[index], call);
      for (const row of rows) {
        run.usage = addFields(run.usage, row.usage);
        const agent = run.agents?.find(item => item.id === event.agentId);
        if (agent) agent.usage = addFields(agent.usage, row.usage);
      }
      counted++;
      return call;
    });
    for (const agent of run.agents ?? []) {
      if (agent.events) agent.events = agent.events.map(event => replaced.get(event) ?? event);
    }
    await changed();
  }
  return counted;
}

module.exports = { USAGE_FIELDS, settleCalls, settleEarlierCalls, countPastCompactions };