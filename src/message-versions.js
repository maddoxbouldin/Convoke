'use strict';

function* savedVersions(lane) {
  for (const group of lane.messageVersions ?? []) {
    for (const edition of group.editions) {
      if (edition.history) yield edition.history;
    }
  }
}

function* allRuns(lane) {
  yield* lane.runs;
  for (const history of savedVersions(lane)) yield* history.runs;
}

function splitHistory(lane, after) {
  const index = after === null ? 0 : lane.messages.findIndex(message => message.id === after) + 1;
  if (index === 0 && after !== null) throw new Error('This message version no longer matches the conversation.');
  const messages = lane.messages.slice(index);
  const ids = new Set(messages.map(message => message.runId));
  return {
    prefix: { messages: lane.messages.slice(0, index), runs: lane.runs.filter(run => !ids.has(run.id)) },
    tail: { messages, runs: lane.runs.filter(run => ids.has(run.id)) },
  };
}

function versionGroup(lane, message, index) {
  const previous = lane.messageVersions?.find(group => group.editions.some(edition => edition.messageId === message.id));
  if (previous) return previous;
  const first = message.runId ? lane.messages.findIndex(item => item.runId === message.runId) : index;
  return { id: message.id, after: lane.messages[first - 1]?.id ?? null, editions: [{ messageId: message.id }] };
}

function withVersionMetadata(lane) {
  const lookup = new Map();
  for (const group of lane.messageVersions) {
    group.editions.forEach((edition, index) => lookup.set(edition.messageId, {
      versionGroupId: group.id, version: index + 1, versionCount: group.editions.length,
    }));
  }
  return lane.messages.map(message => lookup.has(message.id) ? { ...message, ...lookup.get(message.id) } : message);
}

module.exports = { savedVersions, allRuns, splitHistory, versionGroup, withVersionMetadata };
