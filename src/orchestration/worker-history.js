'use strict';

// Reading a worker is independent of dispatch eligibility. Never hand a model
// the stored run, tool payloads, hidden reasoning, or the parent's messages.
const { nativeIdPattern } = require('../native-conversations');
const { indexed, load } = require('../session-deferred');

function preview(value, max) {
  return typeof value === 'string' ? value.length <= max ? value : value.slice(0, max - 1) + '…' : undefined;
}

// Prefer the exact model recorded at dispatch. A provider alias can point to
// a different model after a refresh or subscription change.
function recordedModel(source) {
  return source.resolvedModel || source.modelId ||
    (source.calls ?? indexed(source))?.find(event => event.type === 'provider_call_started')?.resolvedModel || source.model;
}

function metadata(id, source, at) {
  const model = recordedModel(source);
  return {id, label: preview(source.label || source.title || id, 120), provider: source.provider,
    model, ...(source.reasoningMode && {reasoningMode:source.reasoningMode}),
    ...(source.serviceTier && {serviceTier:source.serviceTier}), status:source.status, updatedAt:at};
}

function localIndex(chat) {
  const index = new Map();
  function add(id, source, time, output) {
    const previous = index.get(id);
    if (previous && previous.worker.updatedAt > time) return;
    index.set(id,{worker:metadata(id,source,time),output});
  }
  for (const lane of [chat, ...(chat.agentChats ?? [])]) {
    for (const run of lane.runs) {
      const time = run.finishedAt || run.createdAt;
      for (const child of run.nativeWorkers ?? []) {
        add('codex/' + child.id, {...child,provider:'codex'},child.updatedAt || time,
          child.status === 'running' ? child.progress : child.text);
      }
      if (lane !== chat) continue;
      for (const worker of run.agents) {
        if (worker.role === 'worker') add(worker.id,worker,time,worker.text);
      }
    }
    if (lane !== chat) {
      const run = lane.runs.at(-1);
      const agent = run?.agents.find(a => a.id === lane.id);
      const last = lane.messages.at(-1);
      if (run || last) add(lane.id, {label:lane.label, provider:lane.provider, model:lane.model,
        reasoningMode:lane.reasoningMode,...run?.model,calls:agent && indexed(agent),status:run?.status || 'idle'},
        run?.finishedAt || run?.createdAt || last?.createdAt, agent?.text || (last?.role === 'assistant' && last.text));
    }
  }
  return index;
}

function recent(a,b) {
  return (b.updatedAt || '').localeCompare(a.updatedAt || '') || a.id.localeCompare(b.id);
}

function localMessages(chat,id) {
  const rows = [];
  const lane = chat.agentChats?.find(item => item.id === id);
  function add(role,text,at,source) {
    if (typeof text !== 'string' || !text || !['user','assistant'].includes(role)) return;
    rows.push({role,text,createdAt:at,provider:source?.provider,model:source && recordedModel(source),
      reasoningMode:source?.reasoningMode});
  }
  for (const run of chat.runs) {
    const worker = run.agents.find(a => a.id === id && a.role === 'worker');
    if (!worker) continue;
    add('user',worker.instructions,run.createdAt,worker);
    for (const event of worker.events ?? []) {
      if (event.type === 'agent_report') add('assistant',event.text,event.at,worker);
    }
    add('assistant',worker.text,run.finishedAt || run.createdAt,worker);
  }
  if (lane) {
    const runs = new Map(lane.runs.map(run => [run.id,run]));
    for (const message of lane.messages) {
      const run = runs.get(message.runId);
      add(message.role,message.text,message.steeredAt || message.createdAt,
        run?.agents.find(agent => agent.id === id) || run?.model || lane);
    }
    const live = lane.runs.at(-1);
    if (live?.status === 'running') add('assistant',live.agents.find(a => a.id === id)?.text,live.createdAt,live.model);
  }
  return rows.sort((a,b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
}

function page(rows,offset,size) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error('Invalid subagent history offset.');
  const end = Math.min(rows.length,offset + size);
  return {total:rows.length, ...(end < rows.length && {nextOffset:end})};
}

// Split long outputs into readable pieces instead of permanently dropping the middle.
function transcript(worker,rows,offset) {
  const parts = [];
  for (const row of rows) {
    if (!['user','assistant'].includes(row.role) || typeof row.text !== 'string') continue;
    let start = 0;
    while (start < row.text.length) {
      let end = Math.min(start + 3000,row.text.length);
      if (end < row.text.length && /[\uD800-\uDBFF]/.test(row.text[end-1])) end--;
      parts.push({role:row.role,text:row.text.slice(start,end),createdAt:row.createdAt,
        ...(row.model && {model:row.model}),...(row.provider && {provider:row.provider}),
        ...(row.reasoningMode && {reasoningMode:row.reasoningMode}),
        ...(start > 0 && {continued:true})});
      start = end;
    }
  }
  const end = Math.max(0,parts.length-offset);
  return {worker,...page(parts,offset,8),messages:parts.slice(Math.max(0,end-8),end)};
}

function createWorkerHistory(chat, {assertActive,listCodex,readCodex,listClaude,readClaude,claudeChildren}) {
  // A continuation page should see the same ordering even if another worker
  // finished in between. Offset zero always refreshes live data.
  let directory;
  return {
    summary() {
      // No filesystem access or transcript loading on the send path.
      const recentWorkers = [...localIndex(chat).values()].sort((a,b) => recent(a.worker,b.worker));
      const rows = [];
      let budget = 5200;
      for (const {worker,output} of recentWorkers) {
        const item = {...worker, updatedAt:undefined, ...(output && {report:preview(output,160)})};
        budget -= Buffer.byteLength(JSON.stringify(item)) + 1;
        if (budget < 0) break;
        rows.push(item);
      }
      return rows.length ? JSON.stringify({workers:rows,more:rows.length < recentWorkers.length}) : '';
    },
    async list({offset=0}={}) {
      assertActive();
      if (offset && directory) return {...page(directory.workers,offset,24),
        workers:directory.workers.slice(offset,offset+24),...(directory.partial && {partial:true})};
      const [codex,claude,nativeClaude] = await Promise.allSettled([listCodex(),listClaude(),claudeChildren()]);
      assertActive();
      const index = localIndex(chat);
      for (const [provider,result] of [['codex',codex],['claude',claude],['claude-agent',nativeClaude]]) {
        if (result.status !== 'fulfilled') continue;
        for (const child of result.value) {
          const id = provider + '/' + child.id;
          const local = index.get(id)?.worker;
          const native = metadata(id,child,child.updatedAt);
          const latest = local && (!native.updatedAt || local.updatedAt >= native.updatedAt) ? local : native;
          index.set(id,{worker:{...latest, model:native.model || local?.model,
            reasoningMode:native.reasoningMode || local?.reasoningMode}});
        }
      }
      const workers = [...index.values()].map(value => value.worker).sort(recent);
      const partial = [codex,claude,nativeClaude].some(result => result.status === 'rejected');
      directory = {workers,partial};
      return {...page(workers,offset,24),workers:workers.slice(offset,offset+24),...(partial && {partial:true})};
    },
    async read({id,offset=0}={}) {
      assertActive();
      if (typeof id !== 'string' || !id) throw Error('Choose a subagent from list_subagents.');
      const local = localIndex(chat).get(id)?.worker;
      if (/^claude-agent\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) {
        const childId = id.slice('claude-agent/'.length);
        const rows = await claudeChildren(childId);
        assertActive();
        const child = rows.find(row => row.id === childId);
        if (!child) throw Error('This Claude subagent is unavailable in this conversation.');
        return transcript(metadata(id,child,child.updatedAt), child.messages || [],offset);
      }
      if (id.startsWith('codex/') && nativeIdPattern.test(id.slice(6)) ||
          /^claude\/[0-9a-f]{64}$/.test(id)) {
        const child = id.startsWith('codex/') ? await readCodex(id.slice(6)) : await readClaude(id.slice(7));
        assertActive();
        const worker = metadata(id,child,child.updatedAt);
        return transcript({...local,...worker,model:worker.model || local?.model},child.messages || [],offset);
      }
      if (!local) throw Error('Choose a subagent from this conversation using list_subagents.');
      await load(chat.runs.filter(run => run.agents.some(agent => agent.id === id)));
      assertActive();
      return transcript(local,localMessages(chat,id),offset);
    },
  };
}

module.exports = {createWorkerHistory};
