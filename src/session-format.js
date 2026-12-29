'use strict';

// Version 2 of sessions.json stores repeated activity once. Only the file
// changes: decoding rebuilds the version 1 shape before anything else reads it.
//   run.agents[].events     position in run.events
//   command_activity        {$e: n}, the same command as run.events[n]
//   approval.command        {$e: n}
//   approval.details        {$c: 1}, the same text as approval.command
// Anything that does not match exactly is stored as is. {$lit: value} protects
// a real value that would otherwise look like a reference.
const FLAG = 'convokeStoredRefs';
const SHORTEST_SHARED = 32;
const NONE = [];

const isObject = value => value !== null && typeof value === 'object';

// The original array unless an entry changed.
function mapChanged(array, change) {
  let result;
  for (let i = 0; i < array.length; i++) {
    const next = change(array[i], i);
    if (next !== array[i]) (result ??= array.slice())[i] = next;
  }
  return result ?? array;
}

// isArchived reports immutable arrays, whose encoded form can be kept.
function createSessionEncoder(isArchived, archive) {
  const eventCache = new WeakMap();
  const approvalCache = new WeakMap();
  const agentCache = new WeakMap();

  function encodeEvents(events) {
    let cached = eventCache.get(events);
    if (cached) return cached;
    const commandAt = new Map();
    const encoded = mapChanged(events, (event, index) => {
      if (event?.type !== 'command_activity') return event;
      const { command } = event;
      if (isObject(command)) return { ...event, command: { $lit: command } };
      if (typeof command !== 'string' || command.length < SHORTEST_SHARED) return event;
      const first = commandAt.get(command);
      if (first !== undefined) return { ...event, command: { $e: first } };
      commandAt.set(command, index);
      return event;
    });
    cached = { encoded, commandAt };
    if (isArchived(events)) {
      if (encoded !== events) archive(encoded);
      eventCache.set(events, cached);
    }
    return cached;
  }

  function encodeApprovals(approvals, events, commandAt) {
    const cached = approvalCache.get(approvals);
    if (cached?.events === events) return cached.encoded;
    const encoded = mapChanged(approvals, approval => {
      if (!isObject(approval)) return approval;
      const { command, details } = approval;
      let next = approval;
      if (isObject(details)) next = { ...next, details: { $lit: details } };
      else if (typeof command === 'string' && command.length >= SHORTEST_SHARED && details === command) {
        next = { ...next, details: { $c: 1 } };
      }
      if (isObject(command)) next = { ...next, command: { $lit: command } };
      else if (commandAt.has(command)) next = { ...next, command: { $e: commandAt.get(command) } };
      return next;
    });
    if (isArchived(approvals) && isArchived(events)) {
      if (encoded !== approvals) archive(encoded);
      approvalCache.set(approvals, { events, encoded });
    }
    return encoded;
  }

  function encodeRun(run) {
    if (!isObject(run)) return run;
    // Already stored apart from the session file; see session-activity.
    if (run.storedPositions || run.events?.$activity || run.approvals?.$activity) return run;
    const events = Array.isArray(run.events) ? run.events : NONE;
    const { encoded, commandAt } = encodeEvents(events);
    const approvals = Array.isArray(run.approvals) ? encodeApprovals(run.approvals, events, commandAt) : run.approvals;
    let positions;
    const agents = Array.isArray(run.agents) ? mapChanged(run.agents, agent => {
      const own = agent?.events;
      if (!Array.isArray(own) || !own.length) return agent;
      const cached = agentCache.get(own);
      let refs = cached?.events === events ? cached.refs : undefined;
      if (!refs) {
        positions ??= new Map(events.map((event, index) => [event, index]));
        // Only the very same object is a reference. A mere look-alike is kept.
        refs = mapChanged(own, entry => {
          if (typeof entry === 'number') return { $lit: entry };
          if (!isObject(entry)) return entry;
          const at = positions.get(entry);
          if (at !== undefined) return at;
          return Object.hasOwn(entry, '$lit') ? { $lit: entry } : entry;
        });
        if (isArchived(own) && isArchived(events)) {
          if (refs !== own) archive(refs);
          agentCache.set(own, { events, refs });
        }
      }
      return refs === own ? agent : { ...agent, events: refs };
    }) : run.agents;
    if (encoded === events && approvals === run.approvals && agents === run.agents) return run;
    const result = { ...run };
    if (encoded !== events) result.events = encoded;
    if (approvals !== run.approvals) result.approvals = approvals;
    if (agents !== run.agents) result.agents = agents;
    return result;
  }

  function encodeLane(lane) {
    if (!Array.isArray(lane?.runs)) return lane;
    const runs = mapChanged(lane.runs, encodeRun);
    return runs === lane.runs ? lane : { ...lane, runs };
  }

  function encodeChat(chat) {
    let result = encodeLane(chat);
    if (Array.isArray(chat?.agentChats)) {
      const agentChats = mapChanged(chat.agentChats, encodeLane);
      if (agentChats !== chat.agentChats) result = { ...result, agentChats };
    }
    return result === chat ? chat : { ...result, [FLAG]: 1 };
  }

  return { encodeChat };
}

function referenced(events, at) {
  if (!Number.isInteger(at) || at < 0 || at >= events.length) throw new SyntaxError('Invalid stored reference');
  return events[at];
}

function storedValue(stored, events) {
  return Object.hasOwn(stored, '$lit') ? stored.$lit : referenced(events, stored.$e).command;
}

// Rebuild a chat in place. A broken reference fails the load; never guess.
function decodeChat(chat) {
  if (chat?.[FLAG] !== 1) return chat;
  delete chat[FLAG];
  for (const lane of [chat, ...(chat.agentChats ?? [])]) {
    for (const run of lane.runs ?? []) {
      const events = run.events ?? NONE;
      // A command reference always points at an earlier, already literal event.
      for (const event of events) {
        if (event?.type === 'command_activity' && isObject(event.command)) event.command = storedValue(event.command, events);
      }
      for (const approval of run.approvals ?? NONE) {
        if (isObject(approval?.command)) approval.command = storedValue(approval.command, events);
        if (isObject(approval?.details)) {
          approval.details = Object.hasOwn(approval.details, '$lit') ? approval.details.$lit : approval.command;
        }
      }
      for (const agent of run.agents ?? NONE) {
        const own = agent?.events;
        if (!Array.isArray(own)) continue;
        for (let i = 0; i < own.length; i++) {
          if (typeof own[i] === 'number') own[i] = referenced(events, own[i]);
          else if (isObject(own[i]) && Object.hasOwn(own[i], '$lit')) own[i] = own[i].$lit;
        }
      }
    }
  }
  return chat;
}

module.exports = { createSessionEncoder, decodeChat };
