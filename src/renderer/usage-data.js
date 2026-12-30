'use strict';

(() => {
  const metrics = [
    ['totalTokens', 'Total tokens'], ['inputTokens', 'Input tokens'], ['outputTokens', 'Output tokens'],
    ['cachedInputTokens', 'Cached input'], ['cacheCreationInputTokens', 'Cache creation'],
    ['reasoningTokens', 'Reasoning tokens'], ['reportedCostUsd', 'Reported cost'],
    ['estimatedCostUsd', 'Estimated cost'],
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

  // Looked up on use: in the window the price list loads as a separate script.
  function priceList() {
    return typeof module === 'object' ? require('./openai-pricing') : window.convokeOpenAIPricing;
  }

  // Codex and the OpenAI API report tokens but no charge. Price those calls from
  // the list price, saved at call time when possible.
  function estimatedCost(entry, openai, at) {
    const usage = entry?.usage;
    if (!usage || Number.isFinite(usage.reportedCostUsd)) return null;
    if (Number.isFinite(usage.estimatedCostUsd)) return usage.estimatedCostUsd;
    if (!openai.has(entry.provider)) return null;
    const options = { tier: entry.serviceTier, at: entry.at ?? at };
    const prices = priceList();
    return prices?.estimate(entry.resolvedModel, usage, options) ?? prices?.estimate(entry.model, usage, options) ?? null;
  }

  function totalsFor(snapshot, provider = 'all') {
    const totals = {};
    const openai = new Set(['codex', 'openai']);
    for (const item of usageCatalog(snapshot)) {
      if (item.kind === 'openai' || (!item.kind && item.label === 'OpenAI API')) openai.add(item.id);
    }
    function add(usage, estimate) {
      for (const [key] of metrics) {
        const value = key === 'estimatedCostUsd' ? estimate : usage?.[key];
        if (Number.isFinite(value)) totals[key] = (totals[key] ?? 0) + value;
      }
    }
    for (const run of usageRuns(snapshot)) {
      const calls = finishedCalls(run.events);
      if (!calls.length && provider === 'all' && metrics.some(([key]) => Number.isFinite(run.usage?.[key]))) {
        // One price only fits a run that used a single model.
        const selections = [run.model, ...(run.agents ?? [])].filter(item => item?.provider);
        const single = new Set(selections.map(item => item.provider + '/' + item.model)).size === 1;
        add(run.usage, single ? estimatedCost({ ...selections[0], usage: run.usage }, openai, run.createdAt)
          : run.usage?.estimatedCostUsd);
        continue;
      }
      for (const entry of calls.length ? calls : run.agents ?? []) {
        if (provider === 'all' || entry.provider === provider) add(entry.usage, estimatedCost(entry, openai, run.createdAt));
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
