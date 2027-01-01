'use strict';

const fs = require('node:fs');
const { writeJsonArchive } = require('./json-archive');
const { reasoningModes } = require('./providers/capabilities');
const { metrics, timeCalls, totalsFor, usageCatalog, usageRuns } = require('./renderer/usage-data');
const { indexed } = require('./session-deferred');

const format = 'Convoke usage';
const version = 1;

function selectionFor(row = {}) {
  const selection = {};
  for (const field of ['provider', 'model', 'reasoningMode', 'serviceTier']) {
    if (typeof row?.[field] === 'string' && row[field]) selection[field] = row[field];
  }
  return selection;
}

function summarize(usage) {
  return Object.fromEntries(metrics.flatMap(([key]) => Number.isFinite(usage?.[key]) && usage[key] >= 0 ? [[key, usage[key]]] : []));
}

function pickRun(run) {
  const { id, status, createdAt, finishedAt } = run;
  const saved = indexed(run) ?? [];
  timeCalls(saved);
  const events = saved.filter(event => event.type === 'provider_call_finished').map(event => {
    const { type, callId, agentId, phase, status, at } = event;
    return { type, callId, agentId, phase, status, at, ...selectionFor(event),
      ...(event.resolvedModel && { resolvedModel: event.resolvedModel }),
      ...(event.nativeUsage?.sessionId && { nativeUsage: { sessionId: event.nativeUsage.sessionId,
        ...(event.nativeUsage.turnId && { turnId: event.nativeUsage.turnId }) } }),
      usage: { ...summarize(event.usage), ...(Number.isFinite(event.usage?.estimatedCostUsd) && event.usage.estimatedCostUsd >= 0 &&
        { estimatedCostUsd: event.usage.estimatedCostUsd }) },
      ...(event.usageTimes && { usageTimes: event.usageTimes.map(time => ({ at: time.at, usage: summarize(time.usage) })) }) };
  });
  const agents = (run.agents ?? []).map(agent => ({ id: agent.id, role: agent.role, ...selectionFor(agent), usage: summarize(agent.usage) }));
  const usage = summarize(run.usage);
  if (!events.length && !Object.keys(usage).length && !agents.some(agent => Object.keys(agent.usage).length)) return null;
  return { id, status, createdAt, finishedAt, model: selectionFor(run.model), usage, agents, events };
}

function* runSelections(run) {
  yield run.model;
  yield* (run.agents ?? []);
  for (const event of indexed(run) ?? []) {
    if (event.type === 'provider_call_started' || event.type === 'provider_call_finished') yield event;
  }
}

function* chatSelections(chat) {
  for (const lane of [chat, ...(chat.agentChats ?? [])]) {
    yield lane;
    yield lane.settings?.lead;
    yield lane.settings?.safetyReviewer;
    yield* (lane.settings?.workers ?? []);
    for (const message of lane.messages ?? []) yield message.participant;
    for (const run of [...(lane.runs ?? []), ...(lane.alternateRuns ?? [])]) yield* runSelections(run);
  }
}

function selectionLabels(catalog, selections) {
  const available = new Map(catalog.map(provider => [provider.id, provider]));
  const referenced = new Map();
  for (const selection of selections) {
    if (!selection?.provider) continue;
    const { provider, model, reasoningMode, serviceTier } = selection;
    const current = available.get(provider);
    if (!referenced.has(provider)) referenced.set(provider, { id: provider, label: current?.label || provider,
      ...(current?.kind === 'openai' && { kind: 'openai' }), models: new Map() });
    const { models } = referenced.get(provider);
    if (!model) continue;
    const item = current?.models?.find(entry => entry.id === model);
    if (!models.has(model)) models.set(model, { id: model, label: item?.label || model, reasoningModes: new Map(), serviceTiers: new Map() });
    const labels = models.get(model);
    if (reasoningMode) {
      const label = item?.reasoningModes?.find(entry => entry.id === reasoningMode)?.label ?? reasoningModes([reasoningMode])[0]?.label;
      labels.reasoningModes.set(reasoningMode, { id: reasoningMode, label: label || reasoningMode });
    }
    if (serviceTier) {
      const label = item?.serviceTiers?.find(entry => entry.id === serviceTier)?.label;
      labels.serviceTiers.set(serviceTier, { id: serviceTier, label: label || serviceTier });
    }
  }
  return [...referenced.values()].map(provider => ({ ...provider, models: [...provider.models.values()].map(model => ({
    ...model, reasoningModes: [...model.reasoningModes.values()], serviceTiers: [...model.serviceTiers.values()],
  })) }));
}

function describeChatUsage(conversation, catalog) {
  return {
    totals: totalsFor({ conversations: [conversation] }),
    metrics: Object.fromEntries(metrics),
    accounting: 'Totals use finished provider calls when present, otherwise run usage or the available agent usage. ' +
      'Inherited runs are excluded. Count a call only once because it can also appear in its agent history. ' +
      'Missing fields were unreported. Cached and reasoning counts can be included in input or output counts. Costs are provider-reported USD.',
    providers: selectionLabels(catalog, chatSelections(conversation)),
  };
}

function buildUsageArchive(snapshot) {
  const runs = [...usageRuns(snapshot)].map(pickRun).filter(Boolean);
  function* selections() {
    for (const run of runs) yield* runSelections(run);
  }
  return { format, version, exportedAt: new Date().toISOString(), providers: selectionLabels(usageCatalog(snapshot), selections()), runs };
}

function validateArchive(value) {
  const invalid = () => { throw new Error('The selected file is not a supported Convoke usage backup.'); };
  if (value?.format !== format || value?.version !== version || !Array.isArray(value.runs) || !Array.isArray(value.providers)) invalid();
  const id = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
  const string = value => value == null || id(value);
  const date = value => value == null || id(value) && Number.isFinite(Date.parse(value));
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  const selection = value => record(value) && ['provider', 'model', 'reasoningMode', 'serviceTier'].every(field => string(value[field]));
  const usage = value => record(value) && metrics.every(([key]) => value[key] === undefined || Number.isFinite(value[key]) && value[key] >= 0);
  const labelled = value => value && id(value.id) && id(value.label);

  const runs = new Map();
  for (const run of value.runs) {
    if (!run || !id(run.id) || !date(run.createdAt) || !date(run.finishedAt) || !string(run.status) || !selection(run.model) || !usage(run.usage) ||
        !Array.isArray(run.agents) || !Array.isArray(run.events)) invalid();
    for (const agent of run.agents) {
      if (!selection(agent) || !string(agent.id) || !string(agent.role) || !usage(agent.usage)) invalid();
    }
    for (const event of run.events) {
      if (event?.nativeUsage !== undefined && (!record(event.nativeUsage) || !id(event.nativeUsage.sessionId) ||
          !string(event.nativeUsage.turnId) || (event.provider === 'codex' && !id(event.nativeUsage.turnId)))) invalid();
      if (!selection(event) || !string(event.resolvedModel) || event.type !== 'provider_call_finished' || !date(event.at) || !string(event.callId) ||
          !string(event.agentId) || !string(event.phase) || !string(event.status) || !usage(event.usage) ||
          event.usageTimes !== undefined && !(Array.isArray(event.usageTimes) &&
            event.usageTimes.every(time => record(time) && id(time.at) && date(time.at) && usage(time.usage)))) invalid();
    }
    const normalized = pickRun(run);
    if (normalized && !runs.has(run.id)) runs.set(run.id, normalized);
  }
  const providers = value.providers.map(provider => {
    if (!labelled(provider) || !Array.isArray(provider.models)) invalid();
    const models = provider.models.map(model => {
      if (!labelled(model) || !Array.isArray(model.reasoningModes) || !Array.isArray(model.serviceTiers) ||
          !model.reasoningModes.every(labelled) || !model.serviceTiers.every(labelled)) invalid();
      const labels = entries => entries.map(({ id, label }) => ({ id, label }));
      return { id: model.id, label: model.label, reasoningModes: labels(model.reasoningModes), serviceTiers: labels(model.serviceTiers) };
    });
    return { id: provider.id, label: provider.label, ...(provider.kind === 'openai' && { kind: 'openai' }), models };
  });
  return { runs: [...runs.values()], providers };
}

async function readUsageArchive(file) {
  const source = await fs.promises.readFile(file, 'utf8');
  let value;
  try { value = JSON.parse(source.replace(/^\uFEFF/, '')); }
  catch (error) { throw new Error('The selected usage backup contains invalid JSON.', { cause: error }); }
  return validateArchive(value);
}

async function writeUsageArchive(file, { runs, ...metadata }) {
  return writeJsonArchive(file, { metadata, collectionKey: 'runs', items: runs });
}

module.exports = { buildUsageArchive, describeChatUsage, pickRun, readUsageArchive, writeUsageArchive };
