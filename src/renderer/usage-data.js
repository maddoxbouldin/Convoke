'use strict';

(() => {
  const metrics = [
    ['totalTokens', 'Total tokens'], ['inputTokens', 'Input tokens'], ['outputTokens', 'Output tokens'],
    ['cachedInputTokens', 'Cached input'], ['cacheCreationInputTokens', 'Cache creation'],
    ['reasoningTokens', 'Reasoning tokens'], ['reportedCostUsd', 'Reported cost'],
  ];
  const callsByEvents = new WeakMap();
  const isFinishedCall = event => event?.type === 'provider_call_finished';

  function* liveRuns(conversations) {
    for (const chat of conversations ?? []) {
      for (const lane of [chat, ...(chat.agentChats ?? [])]) {
        for (const run of lane.runs ?? []) {
          if (!run.inherited) yield run;
        }
        yield* (lane.alternateRuns ?? []);
      }
    }
  }

  function* usageRuns({ conversations, usageArchive } = {}) {
    const seen = new Set();
    for (const run of liveRuns(conversations)) {
      if (run.id && seen.has(run.id)) continue;
      if (run.id) seen.add(run.id);
      yield run;
    }
    for (const run of usageArchive?.runs ?? []) {
      if (seen.has(run.id)) continue;
      seen.add(run.id);
      yield run;
    }
  }

  function finishedCalls(events) {
    if (!events?.length) return [];
    const stream = typeof window === 'object' && window.convokeStreamUpdates;
    if (!stream) return events.filter(isFinishedCall);
    const cached = callsByEvents.get(events);
    if (cached) return cached;
    const tail = stream.eventTailFor?.(events);
    const previous = tail?.previous && callsByEvents.get(tail.previous);
    let calls;
    if (previous) {
      const retained = isFinishedCall(tail.previous[tail.from]) ? previous.slice(0, -1) : previous;
      const added = events.slice(tail.from).filter(isFinishedCall);
      calls = added.length ? retained.concat(added) : retained;
    } else {
      calls = events.filter(isFinishedCall);
    }
    callsByEvents.set(events, calls);
    return calls;
  }

  function totalsFor(snapshot, provider = 'all') {
    const totals = {};
    function add(usage) {
      for (const [key] of metrics) {
        if (Number.isFinite(usage?.[key])) totals[key] = (totals[key] ?? 0) + usage[key];
      }
    }
    for (const run of usageRuns(snapshot)) {
      const calls = finishedCalls(run.events);
      if (!calls.length && provider === 'all' && metrics.some(([key]) => Number.isFinite(run.usage?.[key]))) {
        add(run.usage);
        continue;
      }
      for (const entry of calls.length ? calls : run.agents ?? []) {
        if (provider === 'all' || entry.provider === provider) add(entry.usage);
      }
    }
    return totals;
  }

  function usageCatalog({ providers = [], usageArchive } = {}) {
    const merged = new Map((usageArchive?.providers ?? []).map(provider => [provider.id, provider]));
    for (const provider of providers) {
      const previous = merged.get(provider.id);
      if (!previous) {
        merged.set(provider.id, provider);
        continue;
      }
      const models = new Map(previous.models.map(model => [model.id, model]));
      for (const model of provider.models ?? []) models.set(model.id, model);
      merged.set(provider.id, { ...provider, label: provider.label || previous.label, models: [...models.values()] });
    }
    return [...merged.values()];
  }

  const data = { metrics, liveRuns, usageRuns, usageCatalog, totalsFor };
  if (typeof module === 'object') module.exports = data;
  else window.convokeUsageData = data;
})();
