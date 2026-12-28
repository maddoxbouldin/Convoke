'use strict';

// Calculate badges separately from billing. A provider may send many cumulative
// snapshots before the one final receipt for the same call.
const convokeTokenTotals = (() => {
  const completed = new WeakMap();
  const pricing = typeof module === 'object' ? require('./openai-pricing') : window.convokeOpenAIPricing;

  function count(value) { return Number.isFinite(value) && value >= 0 ? value : null; }

  function reported(usage) {
    if (!usage) return null;
    const input = count(usage.inputTokens), output = count(usage.outputTokens);
    const exact = count(usage.totalTokens);
    const estimate = count(usage.estimatedTokens) || 0;
    if (!estimate && exact == null && input == null && output == null) return null;
    return { value: (exact ?? ((input ?? 0) + (output ?? 0))) + estimate,
      approximate: !!estimate || (exact == null && (input == null || output == null)) };
  }

  function empty() {
    return { main: 0, workers: 0, mainApproximate: false, workersApproximate: false };
  }

  function add(total, key, value, approximate) {
    total[key] += value;
    total[key + 'Approximate'] ||= approximate;
  }

  // Use the same deduplicated receipts as the token badge. Prices estimated
  // from streaming text are display-only and never enter usage history.
  function addCost(total, selection, usage, lookup, extra = 0, provisional = false) {
    if (!lookup || !selection?.provider || !usage) return;
    const id = selection.provider;
    const provider = lookup(id);
    const kind = provider?.kind || id;
    if (provider?.local || ['claude', 'codex'].includes(id) || kind.endsWith('-cli')) return;
    const model = selection.resolvedModel || selection.model;
    const input = count(usage.inputTokens) ?? (provisional ? count(usage.estimatedTokens) : null);
    const output = count(usage.outputTokens) ?? (provisional ? 0 : null);
    const cached = count(usage.cachedInputTokens) ?? 0;
    const options = { tier: selection.serviceTier, at: selection.at };
    const rates = kind === 'openrouter' && provider?.models?.find(row => row.id === model)?.tokenRatesUsd;
    function estimate(prompt, completion, cache) {
      if (kind === 'openai') return pricing?.estimate(model, { ...usage, inputTokens: prompt,
        outputTokens: completion, cachedInputTokens: cache, cacheCreationInputTokens: prompt ? usage.cacheCreationInputTokens : 0 }, options);
      if (rates && cache <= prompt) return (prompt - cache) * rates.input + cache * rates.cached + completion * rates.output;
      return null;
    }
    const reported = count(usage.reportedCostUsd);
    let usd = reported ?? count(usage.estimatedCostUsd);
    if (usd == null && input != null && output != null) usd = estimate(input, output, cached);
    if (usd == null) {
      if (provider?.kind || id.startsWith('connection-')) total.costPartial = true;
      return;
    }
    const increment = extra ? estimate(0, extra, 0) : 0;
    if (increment == null) total.costPartial = true;
    total.costUsd = (total.costUsd ?? 0) + usd + (increment ?? 0);
    if (reported == null || extra) total.costEstimated = true;
  }

  function summarize(run, selected, live, text, lookup) {
    const groups = new Map();
    const native = new Map();
    for (const event of run.events ?? []) {
      const id = event.agentId ?? 'lead';
      if (selected && id !== selected) continue;
      if (event.type === 'native_worker_usage') {
        if (count(event.tokens) != null) native.set(event.workerId, event.tokens);
        continue;
      }
      if (event.type !== 'usage' && event.type !== 'provider_call_started' && event.type !== 'provider_call_finished') continue;
      let calls = groups.get(id);
      if (!calls) groups.set(id, calls = new Map());
      const key = event.callId ?? 'legacy';
      const previous = calls.get(key);
      if (previous?.finished || (previous && event.type === 'provider_call_started')) continue;
      calls.set(key, { usage: reported(event.usage) ? event.usage : previous?.usage,
        selection: event.provider ? event : previous?.selection, finished: event.type === 'provider_call_finished' });
    }
    const total = empty();
    const agents = new Map((run.agents ?? []).map(agent => [agent.id, agent]));
    const lead = selected || run.agents?.find(agent => agent.role === 'lead')?.id || 'lead';
    const ids = selected ? [selected] : new Set([lead, ...groups.keys(), ...agents.keys()]);
    let seen = false;
    for (const id of ids) {
      const agent = agents.get(id);
      const key = id === lead ? 'main' : 'workers';
      const calls = groups.get(id);
      let output = 0, missing = false, unfinished = false, found = false;
      let active;
      const selection = agent?.provider ? agent : id === lead ? run.model : null;
      for (const call of calls?.values() ?? []) {
        const part = reported(call.usage);
        unfinished ||= !call.finished;
        if (!part) { missing = true; continue; }
        add(total, key, part.value, part.approximate || !call.finished);
        output += count(call.usage.outputTokens) ?? 0;
        if (live && !call.finished) {
          if (active) addCost(total, active.selection ?? selection, active.usage, lookup, 0, true);
          active = call;
        } else addCost(total, call.selection ?? selection, call.usage, lookup);
        seen = found = true;
      }
      const fallback = !found && reported(agent?.usage);
      if (fallback) {
        add(total, key, fallback.value, fallback.approximate || (live && unfinished));
        output = count(agent.usage.outputTokens) ?? 0;
        addCost(total, selection, agent.usage, lookup);
        seen = true;
      } else if (missing) total[key + 'Approximate'] = true;
      const body = (id === lead && text) || agent?.text;
      const extra = live && (unfinished || !calls) && body ? Math.max(0, Math.ceil(body.length / 4) - output) : 0;
      if (extra > 0) { add(total, key, extra, true); seen = true; }
      if (active) addCost(total, active.selection ?? selection, active.usage, lookup, extra, true);
    }
    // Older snapshots may only retain the aggregate. It already includes
    // orchestrated workers, so only assign the unaccounted remainder.
    const receipt = !selected && !live && reported(run.usage);
    if (receipt && (!seen || receipt.value > total.main + total.workers)) {
      if (!seen) addCost(total, run.model, run.usage, lookup);
      const key = total.main && ids.size > 1 ? 'workers' : 'main';
      add(total, key, receipt.value - total.main - total.workers, receipt.approximate || ids.size > 1);
      seen = true;
    }
    if (!selected) {
      for (const value of native.values()) { add(total, 'workers', value, false); seen = true; }
      for (const worker of run.nativeWorkers ?? []) {
        if (native.has(worker.id)) continue;
        const chars = (typeof worker.instructions === 'string' ? worker.instructions.length : 0) +
          (typeof worker.text === 'string' ? worker.text.length : 0);
        add(total, 'workers', Math.ceil(chars / 4), true);
        if (chars) seen = true;
      }
    }
    return seen ? total : null;
  }

  // Only calls owned by this turn contribute. Other direct chat lanes have
  // their own receipts, even when they run alongside a lead response.
  function turn(run, lookup, catalogRevision) {
    if (!run) return null;
    const cached = completed.get(run);
    if (cached && cached.lookup === lookup && cached.catalogRevision === catalogRevision) return cached.result;
    const live = run.status === 'running';
    const result = summarize(run, null, live, null, lookup);
    if (!live && run.finishedAt) completed.set(run, { result, lookup, catalogRevision });
    return result;
  }
  return { summarize, turn };
})();

if (typeof module !== 'undefined') module.exports = convokeTokenTotals;
else window.convokeTokenTotals = convokeTokenTotals;
