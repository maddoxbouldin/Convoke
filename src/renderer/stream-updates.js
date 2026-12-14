'use strict';

(() => {
  const tails = new WeakMap();

  function eventTail(previous, from, events) {
    // A stream batch can append new events or extend the previous final event.
    if (!Array.isArray(previous) || !Array.isArray(events) || !events.length ||
        !Number.isSafeInteger(from) || from < 0 || from > previous.length || from < previous.length - 1) return null;
    const next = previous.slice(0, from).concat(events);
    tails.set(next, { previous: new WeakRef(previous), from });
    return next;
  }

  function eventTailFor(events) {
    const tail = tails.get(events);
    const previous = tail?.previous.deref();
    if (previous) return { previous, from: tail.from };
  }

  // Workspace snapshots carry plain JSON values. Comparing those directly lets
  // transcript rows retain their DOM without copying large strings from tools.
  function sameSnapshotValue(left, right) {
    if (left === right) return true;
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
    const array = Array.isArray(left);
    if (array !== Array.isArray(right)) return false;
    if (array) {
      if (left.length !== right.length) return false;
      for (let index = 0; index < left.length; index++) {
        if (!sameSnapshotValue(left[index], right[index])) return false;
      }
      return true;
    }
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every(key =>
      Object.hasOwn(right, key) && sameSnapshotValue(left[key], right[key]));
  }

  function apply(conversations, updates) {
    if (!updates?.length) return conversations;
    const next = conversations.slice();
    for (const update of updates) {
      const chatIndex = next.findIndex(chat => chat.id === update.id);
      const chat = next[chatIndex];
      if (!chat) return null;
      const laneIndex = update.laneId === null ? -1 : chat.agentChats?.findIndex(lane => lane.id === update.laneId);
      const lane = update.laneId === null ? chat : chat.agentChats?.[laneIndex];
      const runIndex = lane?.runs.findIndex(run => run.id === update.runId);
      const run = lane?.runs[runIndex];
      if (!run) return null;
      const events = eventTail(run.events, update.eventsFrom, update.events);
      if (!events) return null;
      const agents = run.agents.slice();
      for (const patch of update.agents) {
        const index = agents.findIndex(agent => agent.id === patch.id);
        const agent = agents[index];
        if ((!agent && !patch.fields) || (patch.fields && patch.fields.id !== patch.id)) return null;
        const agentEvents = eventTail(agent?.events ?? [], patch.eventsFrom, patch.events);
        if (!agentEvents) return null;
        const changed = { ...agent, ...patch.fields, events: agentEvents };
        if (patch.textFrom !== undefined) {
          const previous = agent.text ?? '';
          if (previous.length !== patch.textFrom || typeof patch.text !== 'string') return null;
          changed.text = previous + patch.text;
        }
        if (index < 0) agents.push(changed);
        else agents[index] = changed;
      }
      let approvals;
      if (update.approvals?.length) {
        const byId = new Map((run.approvals ?? []).map(approval => [approval.id, approval]));
        for (const approval of update.approvals) byId.set(approval.id, approval);
        approvals = [...byId.values()];
      }
      const runs = lane.runs.slice();
      runs[runIndex] = { ...run, events, agents,
        ...(approvals && { approvals }),
        ...(update.archiveRoots !== undefined && { archiveRoots: update.archiveRoots }),
        ...(update.usage !== undefined && { usage: update.usage }) };
      const changedLane = { ...lane, runs };
      if (update.laneId === null) next[chatIndex] = changedLane;
      else {
        const agentChats = chat.agentChats.slice();
        agentChats[laneIndex] = changedLane;
        next[chatIndex] = { ...chat, agentChats };
      }
    }
    return next;
  }

  // The desktop sidebar needs messages, assignments, and usage, but not every
  // command and diff from every closed chat. Keep live streams intact because
  // their patches address both event arrays by index.
  function desktopChat(chat, selected) {
    function projectRun(run) {
      if (!run.finishedAt || run.status === 'running') return run;
      const reviewed = selected && run.approvals?.length
        ? new Set(run.agents?.map(agent => agent.approvalId).filter(Boolean)) : null;
      return { ...run,
        events: selected ? run.events : run.events?.filter(event =>
          event.type === 'provider_call_finished' || event.type === 'provider_call_started' || event.type === 'agent_assignment'),
        // Activity uses run.events. Only worker search and dispatch detection
        // need the separate per-agent index once streaming has ended.
        agents: run.agents?.map(agent => ({ ...agent, events: agent.events?.filter(event =>
          event.type === 'agent_assignment' || event.type === 'provider_call_started') })),
        approvals: reviewed?.size ? run.approvals.filter(item => reviewed.has(item.id)) : [],
      };
    }
    const lane = value => ({ ...value, runs: value.runs?.map(projectRun) });
    return { ...lane(chat), ...(chat.agentChats && { agentChats: chat.agentChats.map(lane) }) };
  }

  function desktopSnapshot(value) {
    if (value?.state?.conversations && Number.isSafeInteger(value.state.revision)) {
      return { ...value, state: desktopSnapshot(value.state) };
    }
    if (!Array.isArray(value?.conversations) || !Number.isSafeInteger(value.revision) ||
        !Object.hasOwn(value, 'activeConversationId')) return value;
    return { ...value, activityConversationId: value.activeConversationId,
      conversations: value.conversations.map(chat => desktopChat(chat, chat.id === value.activeConversationId)) };
  }

  // A fork usually contains only history that is already in the renderer.
  // Synthetic worker reports have fresh IDs and travel in full.
  function packForks(update) {
    if (!update.addedConversationIds?.length) return update;
    function pack(lane) {
      const { messages, runs, agentChats, ...fields } = lane;
      const generated = new Set(runs.filter(run => run.sourceRunId).map(run => run.id));
      return { ...fields, messages: messages.map(m => generated.has(m.runId) || !m.id ? m : m.id),
        runs: runs.map(run => generated.has(run.id) ? run : run.id),
        ...(agentChats && { agentChats: agentChats.map(pack) }) };
    }
    return { ...update, conversations: update.conversations.map(chat =>
      chat.branchOf && update.addedConversationIds.includes(chat.id)
        ? { ...pack(chat), forkHistoryFrom: chat.branchOf.conversationId } : chat) };
  }

  function expandFork(packed, source) {
    if (!source || source.id !== packed.forkHistoryFrom) return null;
    const { forkHistoryFrom, ...branch } = packed;
    function expand(lane, original) {
      const messages = new Map(original?.messages.map(message => [message.id, message]));
      const runs = new Map(original?.runs.map(run => [run.id, run]));
      const result = { ...lane, messages: [], runs: [] };
      for (const item of lane.messages) {
        const message = typeof item === 'string' ? messages.get(item) : item;
        if (!message) return null;
        // Version navigation belongs to the original chat only.
        const { versionGroupId, version, versionCount, ...copy } = message;
        result.messages.push(copy);
      }
      for (const item of lane.runs) {
        const run = typeof item === 'string' ? runs.get(item) : item;
        if (!run || run.status === 'running') return null;
        result.runs.push({ ...run, inherited: true });
      }
      if (lane.agentChats) {
        result.agentChats = lane.agentChats.map(child => expand(child, original.agentChats?.find(a => a.id === child.id)));
        if (result.agentChats.some(child => !child)) return null;
      }
      return result;
    }
    return expand(branch, source);
  }

  function applyQueues(conversations, updates) {
    if (!updates?.length) return conversations;
    const next = conversations.slice();
    for (const { id, agentId, queuedMessages, queuePaused, emptyLane, answeringRunId } of updates) {
      const index = next.findIndex(chat => chat.id === id);
      const chat = next[index];
      if (!chat) return null;
      const queue = { queuedMessages, queuePaused: queuePaused ?? undefined };
      if (answeringRunId) {
        const lane = agentId === null ? chat : chat.agentChats?.find(item => item.id === agentId);
        const run = lane?.runs.at(-1);
        if (run?.id !== answeringRunId || !run.pendingQuestion) return null;
        queue.runs = lane.runs.slice();
        queue.runs[queue.runs.length - 1] = { ...run, pendingQuestion: { ...run.pendingQuestion, answerPending: true } };
      }
      if (agentId === null) next[index] = { ...chat, ...queue };
      else {
        const laneIndex = chat.agentChats?.findIndex(lane => lane.id === agentId) ?? -1;
        if (laneIndex < 0 && emptyLane?.id !== agentId) return null;
        const agentChats = chat.agentChats?.slice() ?? [];
        if (laneIndex < 0) agentChats.push({ ...emptyLane, ...queue });
        else agentChats[laneIndex] = { ...agentChats[laneIndex], ...queue };
        next[index] = { ...chat, agentChats };
      }
    }
    return next;
  }

  if (typeof module === 'object' && module.exports) module.exports = { desktopSnapshot, desktopChat, apply, applyQueues, packForks, expandFork, eventTailFor, sameSnapshotValue };
  else window.convokeStreamUpdates = { desktopChat, apply, applyQueues, expandFork, eventTailFor, sameSnapshotValue };
})();
