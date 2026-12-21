'use strict';

const { nativeIdPattern } = require('../native-conversations');
const { finalAnswer } = require('./codex-session');

const collabStatuses = new Map([
  ['pendingInit', 'running'], ['running', 'running'], ['completed', 'completed'], ['errored', 'failed'],
  ['interrupted', 'cancelled'], ['shutdown', 'cancelled'],
]);
const activityStatuses = new Map([['started', 'running'], ['completed', 'completed'], ['interrupted', 'cancelled']]);
const turnStatuses = new Map([['completed', 'completed'], ['failed', 'failed'], ['interrupted', 'cancelled']]);
const threadId = value => typeof value === 'string' && nativeIdPattern.test(value) ? value.toLowerCase() : undefined;
const nonempty = value => typeof value === 'string' && value.trim() ? value : undefined;

function createCodexWorkerFeed(onEvent, onWorker) {
  let root;
  const workers = new Map();
  const activityIds = new Set();
  const activeTurns = new Map();
  const finalItems = new Map();
  const usageBaselines = new Map();

  function update(id, parentThreadId, fields) {
    if (!id || id === root || id === parentThreadId) return;
    const current = workers.get(id);
    if (current && current.parentThreadId !== parentThreadId) return;
    const patch = Object.fromEntries(Object.entries(fields).filter(([key, value]) => value !== undefined && value !== current?.[key]));
    if (current && !Object.keys(patch).length) return;
    const identity = { id, parentThreadId };
    workers.set(id, { ...current, ...identity, ...patch });
    onEvent({ type: 'codex_worker', worker: { ...identity, ...patch } });
    if (!current) onWorker?.(id, () => activeTurns.get(id));
  }

  function item(parent, entry, completed) {
    if (entry?.type === 'subAgentActivity') {
      const status = activityStatuses.get(entry.kind);
      if (!status || activityIds.has(entry.id)) return;
      const id = threadId(entry.agentThreadId);
      const worker = workers.get(id);
      if (status === 'completed' && ['failed', 'cancelled'].includes(worker?.status)) return;
      if (typeof entry.id === 'string') activityIds.add(entry.id);
      update(id, parent, { status, label: worker?.label || nonempty(entry.agentPath)?.split('/').filter(Boolean).at(-1),
        model: nonempty(entry.model), reasoningMode: nonempty(entry.reasoningEffort) });
      return;
    }
    if (!completed || entry?.type !== 'collabAgentToolCall' || threadId(entry.senderThreadId) !== parent || activityIds.has(entry.id)) return;
    if (typeof entry.id === 'string') activityIds.add(entry.id);
    const spawn = entry.tool === 'spawnAgent' && entry.status === 'completed';
    const assigned = ['sendInput', 'followupTask'].includes(entry.tool) && entry.status === 'completed';
    const receivers = Array.isArray(entry.receiverThreadIds) ? entry.receiverThreadIds : [];
    for (const target of receivers) {
      const id = threadId(target);
      if (!spawn && !workers.has(id)) continue;
      const state = entry.agentsStates?.[target];
      if (state?.status === 'notFound') continue;
      const current = workers.get(id)?.status;
      const status = state?.status === 'shutdown' && current === 'completed' ? current :
        collabStatuses.get(state?.status) || (assigned || spawn && !current ? 'running' : undefined);
      const text = status === 'completed' || status === 'failed' ? nonempty(state?.message) : undefined;
      update(id, parent, { status, text,
        instructions: spawn || assigned ? nonempty(entry.prompt) : undefined,
        ...(spawn && { model: nonempty(entry.model), reasoningMode: nonempty(entry.reasoningEffort) }) });
    }
  }

  return (method, params, rootThreadId) => {
    root = threadId(rootThreadId);
    if (!root) return;
    if (method === 'thread/started') {
      const thread = params.thread;
      const parent = threadId(thread?.parentThreadId);
      if (parent !== root && !workers.has(parent)) return;
      const id = threadId(thread.id);
      if (id === root) return;
      const status = thread.status?.type === 'systemError' ? 'failed' : workers.get(id)?.status || 'running';
      update(id, parent, { status, label: nonempty(thread.agentNickname) || nonempty(thread.agentRole),
        model: nonempty(thread.model), reasoningMode: nonempty(thread.reasoningEffort) });
      return;
    }
    const source = threadId(params.threadId);
    const worker = workers.get(source);
    if (source !== root && !worker) return;
    if (method === 'item/completed' || method === 'item/started') item(source, params.item, method === 'item/completed');
    if (method === 'turn/completed') {
      for (const entry of params.turn?.items ?? []) item(source, entry, true);
    }
    if (!worker) return;
    if (method === 'thread/tokenUsage/updated') {
      // Like the parent, a resumed worker reports lifetime thread totals.
      // Publish only this invocation's delta, separate from the parent receipt.
      const total = params.tokenUsage?.total?.totalTokens;
      const last = params.tokenUsage?.last?.totalTokens;
      if (!Number.isSafeInteger(total) || total < 0) return;
      if (!usageBaselines.has(source)) {
        usageBaselines.set(source, Number.isSafeInteger(last) && last >= 0 ? Math.max(0, total - last) : 0);
      }
      onEvent({ type: 'native_worker_usage', workerId: source, tokens: Math.max(0, total - usageBaselines.get(source)) });
      return;
    }
    if (method === 'turn/started') {
      if (nonempty(params.turn?.id)) activeTurns.set(source, params.turn.id);
      finalItems.delete(source);
      update(source, worker.parentThreadId, { status: 'running' });
    } else if (method === 'item/completed' && params.item?.type === 'agentMessage' && params.item.phase === 'commentary') {
      update(source, worker.parentThreadId, { progress: nonempty(params.item.text) });
    } else if (method === 'item/completed' && params.item?.type === 'agentMessage') {
      const next = params.item;
      if (nonempty(next.text) && (next.phase === 'final_answer' || finalItems.get(source)?.phase !== 'final_answer')) finalItems.set(source, next);
    } else if (method === 'turn/completed') {
      if (activeTurns.has(source) && activeTurns.get(source) !== params.turn?.id) return;
      activeTurns.delete(source);
      const status = turnStatuses.get(params.turn?.status);
      const answer = finalAnswer(params.turn) || finalItems.get(source);
      update(source, worker.parentThreadId, { status,
        text: status === 'completed' ? nonempty(answer?.text) : nonempty(params.turn?.error?.message) });
      finalItems.delete(source);
    }
  };
}

module.exports = { createCodexWorkerFeed };
