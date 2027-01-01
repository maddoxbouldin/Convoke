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

  // A long-running chat can record hundreds of thousands of events. Copying all
  // of them into the window on every change freezes it, so only recent turns
  // travel in full. Older ones carry what their collapsed view shows, and the
  // rest is loaded when the turn is opened.
  const FULL_ACTIVITY_EVENTS = 3000;
  const compactedEvents = new WeakMap();
  const bulkTypes = new Set(['command_activity', 'reasoning_status', 'reasoning_delta', 'usage', 'context_window',
    'action_approval', 'workspace_file', 'status', 'web_search_activity', 'mcp_tool_activity', 'computer_activity',
    'browser_opened', 'native_worker_usage', 'checklist']);
  // These shape a turn's work history. One stand-in of each kind per gap between
  // replies keeps the history's toggle and the split between those replies.
  const standInKinds = new Map([['reasoning_status', 'reasoning'], ['reasoning_delta', 'reasoning'],
    ['action_approval', 'approval'], ...['command_activity', 'workspace_file', 'web_search_activity', 'mcp_tool_activity',
      'computer_activity', 'browser_opened'].map(type => [type, 'action'])]);
  const replyTypes = new Set(['text_delta', 'assistant_commentary', 'assistant_commentary_delta', 'user_steered']);
  const heavyFields = ['command', 'files', 'text', 'lastLine', 'error', 'query', 'sources'];
  const deltaTypes = new Set(['text_delta', 'assistant_commentary_delta']);
  const commentaryTypes = new Set(['assistant_commentary', 'assistant_commentary_delta']);
  // What a collapsed turn would show from commentary.
  const pictureReference = /!\[|<img\b|\.(?:png|jpe?g|gif|webp|svg|avif|bmp)(?![a-z0-9])/i;

  // Model, reasoning mode and update time are read only once a turn is opened,
  // which loads the whole of it. Copying without them, instead of deleting them
  // afterwards, keeps these many objects quick.
  const brief = ({ model, reasoningMode, updatedAt, ...event }) => event;
  function stub({ model, reasoningMode, updatedAt, ...event }) {
    for (const field of heavyFields) {
      if (field in event) {
        const copy = {};
        for (const key in event) if (!heavyFields.includes(key)) copy[key] = event[key];
        return copy;
      }
    }
    return event;
  }

  const sectionKey = event => (event.agentId ?? 'lead') + '\n' + (event.callId ?? event.phase) + '\n' + event.sectionId;

  // A collapsed turn also shows the progress summary that follows a steer.
  const summary = event => event.type === 'reasoning_delta' && event.provider === 'claude' && event.displaySummary !== false &&
    event.phase !== 'planning' && event.phase !== 'review' && typeof event.text === 'string';

  // Commentary shows in a collapsed turn only if it holds a picture or the
  // reader steered the turn. Answers null when all of it has to be kept.
  function picturedCommentary(events) {
    if (events.some(event => event.type === 'user_steered')) return null;
    const texts = new Map();
    for (const event of events) {
      if (!commentaryTypes.has(event.type) || typeof event.text !== 'string') continue;
      const key = sectionKey(event);
      texts.set(key, (texts.get(key) ?? '') + event.text);
    }
    return new Set([...texts].filter(([, text]) => pictureReference.test(text)).map(([key]) => key));
  }

  const commandKey = event => JSON.stringify([event.agentId ?? 'lead', event.callId ?? event.phase, event.commandId]);

  // The last command_activity for each command repeats the earlier ones.
  function lastCommands(events) {
    const last = new Map();
    for (const event of events) {
      if (event.type === 'command_activity' && event.commandId != null) last.set(commandKey(event), event);
    }
    return last;
  }

  // For a running turn. Its stream patches address events by position, so
  // nothing is removed; only text that a later event repeats is dropped.
  function slimRunningRun(run) {
    const last = lastCommands(run.events ?? []);
    const replaced = new Map();
    const events = run.events?.map(event => {
      if (event.type !== 'command_activity' || event.commandId == null) return event;
      const final = last.get(commandKey(event));
      if (final === event || final.command !== event.command) return event;
      const { command, ...rest } = event;
      replaced.set(event, rest);
      return rest;
    });
    if (!replaced.size) return run;
    return { ...run, events,
      agents: run.agents?.map(agent => ({ ...agent, events: agent.events?.map(event => replaced.get(event) ?? event) })) };
  }

  // A closed turn's lists seldom change. Filtering a whole history again for
  // every update stalls the app.
  const indexEvents = new WeakMap();
  const workerEvents = new WeakMap();
  const indexTypes = new Set(['provider_call_finished', 'provider_call_started', 'agent_assignment']);
  const workerTypes = new Set(['agent_assignment', 'provider_call_started']);
  function only(cache, types, events) {
    if (!events) return events;
    const known = cache.get(events);
    if (known && known.length === events.length && known.last === events[events.length - 1]) return known.result;
    const result = events.filter(event => types.has(event.type));
    cache.set(events, { length: events.length, last: events[events.length - 1], result });
    return result;
  }

  function compactEvents(recorded) {
    const cached = compactedEvents.get(recorded);
    if (cached?.length === recorded.length) return cached.result;
    // The usage chart splits a call by day from updates that are dropped here.
    const events = (typeof module === 'object' ? require('./usage-data') : window.convokeUsageData).timeCalls(recorded);
    const keep = new Set(), latest = new Map(), stoodIn = new Map();
    const kinds = agent => stoodIn.get(agent) ?? stoodIn.set(agent, new Set()).get(agent);
    const commands = lastCommands(events);
    const pictured = picturedCommentary(events);
    for (const [index, event] of events.entries()) {
      if (!bulkTypes.has(event.type)) { keep.add(index); continue; }
      const agent = event.agentId ?? 'lead';
      // Token badges, the context meter and checklists read the latest of each.
      if (event.type === 'usage') {
        const call = JSON.stringify(['usage', agent, event.callId]);
        latest.set(call, index);
        if (event.usage) latest.set(call + 'usage', index);
        if (event.provider) latest.set(call + 'provider', index);
        if (event.context > 0) latest.set(JSON.stringify(['context', agent]), index);
      } else if (event.type === 'context_window') {
        latest.set(JSON.stringify(['window', agent, event.provider, event.model]), index);
      } else if (event.type === 'checklist' || event.type === 'status') {
        latest.set(JSON.stringify([event.type, agent]), index);
      } else if (event.type === 'native_worker_usage') {
        latest.set(JSON.stringify([event.type, event.workerId]), index);
      }
    }
    for (const index of latest.values()) keep.add(index);
    const result = [];
    // The last thing kept for each agent, which a following piece of the same
    // reply can be joined to.
    const tails = new Map();
    // Agents that were steered and have not replied since. A steer sits where
    // it was sent, which is before the provider confirms it.
    const steered = new Set(), sent = new Set();
    const add = (agent, event) => { tails.set(agent, result.length); result.push(event); };
    for (const [index, event] of events.entries()) {
      // The changed-files summary needs each command's final file list.
      const changed = event.type === 'command_activity' && event.files?.length &&
        (event.commandId == null || commands.get(commandKey(event)) === event);
      const agent = event.agentId ?? 'lead';
      if (pictured && commentaryTypes.has(event.type) && !pictured.has(sectionKey(event))) {
        // One stand-in per gap keeps the work history and the replies around it apart.
        if (event.text && !kinds(agent).has('commentary')) {
          add(agent, { ...brief(event), type: 'assistant_commentary_delta', text: '…' });
          kinds(agent).add('commentary');
        }
        continue;
      }
      if (event.type === 'user_steer_pending') {
        steered.add(agent);
        sent.add(event.messageId);
      } else if (event.type === 'user_steered') {
        if (!sent.has(event.messageId)) steered.add(agent);
      } else if (deltaTypes.has(event.type) && event.text?.trim()) steered.delete(agent);
      const summarized = steered.has(agent) && summary(event);
      if (summarized || deltaTypes.has(event.type) && typeof event.text === 'string') {
        const at = tails.get(agent);
        const tail = result[at];
        if (tail?.type === event.type && tail.callId === event.callId && tail.sectionId === event.sectionId &&
            tail.phase === event.phase && typeof tail.text === 'string') tail.text += event.text;
        else add(agent, brief(event));
      } else if (changed) {
        const copy = stub(event);
        copy.files = event.files.map(({ patch, ...file }) => file);
        add(agent, copy);
        kinds(agent).add('action');
      } else if (keep.has(index)) add(agent, event);
      else if (standInKinds.has(event.type) && !kinds(agent).has(standInKinds.get(event.type))) {
        add(agent, stub(event));
        kinds(agent).add(standInKinds.get(event.type));
      }
      if (replyTypes.has(event.type)) stoodIn.delete(agent);
    }
    compactedEvents.set(recorded, { length: recorded.length, result });
    return result;
  }

  // The desktop sidebar needs messages, assignments, and usage, but not every
  // command and diff from every closed chat. Live streams keep every event
  // because their patches address both event arrays by index.
  // standIn answers for a turn whose activity is not loaded.
  function desktopChat(chat, selected, isPinned = () => false, standIn = () => undefined) {
    // Newest turns first, the lane's recent activity stays complete.
    function fullRuns(runs) {
      const full = new Set();
      let budget = FULL_ACTIVITY_EVENTS;
      for (let index = (runs?.length ?? 0) - 1; index >= 0 && budget > 0; index--) {
        const size = standIn(runs[index])?.length ?? runs[index].events?.length ?? 0;
        if (size <= budget) full.add(runs[index]);
        budget -= size;
      }
      return full;
    }
    function projectRun(run, full) {
      const unloaded = standIn(run);
      if (unloaded && (!selected || (!full.has(run) && !isPinned(run.id)))) return unloaded.project(selected, chat.id);
      if (!run.finishedAt || run.status === 'running') return selected ? slimRunningRun(run) : run;
      const reviewed = selected && run.approvals?.length
        ? new Set(run.agents?.map(agent => agent.approvalId).filter(Boolean)) : null;
      // A turn already compacted by the main process stays that way.
      const whole = selected && !run.activityDeferred && (full.has(run) || isPinned(run.id));
      const compacted = selected && !whole && run.events ? compactEvents(run.events) : null;
      const deferred = run.activityDeferred ?? (compacted && compacted.length !== run.events.length
        ? { id: chat.id, runId: run.id } : undefined);
      return { ...run,
        ...(deferred && { activityDeferred: deferred }),
        events: selected ? compacted ?? run.events : only(indexEvents, indexTypes, run.events),
        // Activity uses run.events. Only worker search and dispatch detection
        // need the separate per-agent index once streaming has ended.
        agents: run.agents?.map(agent => ({ ...agent, events: only(workerEvents, workerTypes, agent.events) })),
        approvals: reviewed?.size ? run.approvals.filter(item => reviewed.has(item.id)) : [],
      };
    }
    const lane = value => {
      const full = selected ? fullRuns(value.runs) : null;
      return { ...value, runs: value.runs?.map(run => projectRun(run, full)) };
    };
    return { ...lane(chat), ...(chat.agentChats && { agentChats: chat.agentChats.map(lane) }) };
  }

  function desktopSnapshot(value, isPinned, standIn) {
    if (value?.state?.conversations && Number.isSafeInteger(value.state.revision)) {
      return { ...value, state: desktopSnapshot(value.state, isPinned, standIn) };
    }
    if (!Array.isArray(value?.conversations) || !Number.isSafeInteger(value.revision) ||
        !Object.hasOwn(value, 'activeConversationId')) return value;
    return { ...value, activityConversationId: value.activeConversationId,
      conversations: value.conversations.map(chat =>
        desktopChat(chat, chat.id === value.activeConversationId, isPinned, standIn)) };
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

  if (typeof module === 'object' && module.exports) module.exports = { compactEvents, desktopSnapshot, desktopChat, apply, applyQueues, packForks, expandFork, eventTailFor, sameSnapshotValue };
  else window.convokeStreamUpdates = { desktopChat, apply, applyQueues, expandFork, eventTailFor, sameSnapshotValue };
})();
