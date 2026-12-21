'use strict';

// Calculate badges separately from billing. A provider may send many cumulative
// snapshots before the one final receipt for the same call.
const convokeTokenTotals = (() => {
  const completed = new WeakMap();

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

  function summarize(run, selected, live, text) {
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
      calls.set(key, { usage: reported(event.usage) ? event.usage : previous?.usage, finished: event.type === 'provider_call_finished' });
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
      for (const call of calls?.values() ?? []) {
        const part = reported(call.usage);
        unfinished ||= !call.finished;
        if (!part) { missing = true; continue; }
        add(total, key, part.value, part.approximate || !call.finished);
        output += count(call.usage.outputTokens) ?? 0;
        seen = found = true;
      }
      const fallback = !found && reported(agent?.usage);
      if (fallback) {
        add(total, key, fallback.value, fallback.approximate || (live && unfinished));
        output = count(agent.usage.outputTokens) ?? 0;
        seen = true;
      } else if (missing) total[key + 'Approximate'] = true;
      const body = (id === lead && text) || agent?.text;
      if (live && (unfinished || !calls) && body) {
        const extra = Math.ceil(body.length / 4) - output;
        if (extra > 0) { add(total, key, extra, true); seen = true; }
      }
    }
    // Older snapshots may only retain the aggregate. It already includes
    // orchestrated workers, so only assign the unaccounted remainder.
    const receipt = !selected && !live && reported(run.usage);
    if (receipt && (!seen || receipt.value > total.main + total.workers)) {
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

  function conversation(chat) {
    const runs = chat?.runs ?? [];
    const seen = new Set(runs.map(run => run.id));
    const extra = [];
    for (const lane of chat?.agentChats ?? []) {
      for (const run of lane.runs ?? []) {
        if (seen.has(run.id)) continue;
        seen.add(run.id);
        extra.push(run);
      }
    }
    const end = run => Date.parse(run.finishedAt) || Infinity;
    extra.sort((a, b) => end(a) - end(b));
    const totals = new Map();
    const rolling = empty();
    let any = false, index = 0;
    function include(run, worker) {
      const live = run.status === 'running';
      let result = live ? undefined : completed.get(run);
      if (result === undefined) {
        result = summarize(run, null, live);
        if (!live && run.finishedAt) completed.set(run, result);
      }
      if (!result) return;
      any = true;
      add(rolling, worker ? 'workers' : 'main', result.main, result.mainApproximate);
      add(rolling, 'workers', result.workers, result.workersApproximate);
    }
    for (const run of runs) {
      include(run, false);
      while (index < extra.length && (run === runs.at(-1) ||
        end(extra[index]) <= Date.parse(run.finishedAt))) include(extra[index++], true);
      if (any) totals.set(run.id, { ...rolling });
    }
    return totals;
  }
  return { summarize, conversation };
})();

if (typeof module !== 'undefined') module.exports = convokeTokenTotals;
else window.convokeTokenTotals = convokeTokenTotals;
