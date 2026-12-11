'use strict';

const { unanswered } = require('./renderer/agent-question');

function pendingQuestions(chat) {
  const pending = new Map();
  if (chat.archived) return pending;
  for (const lane of [chat, ...(chat.agentChats ?? [])]) {
    const entry = unanswered(lane);
    if (!entry) continue;
    const { runId, question } = entry;
    const prompt = question.prompt;
    const agentId = lane === chat ? 'main' : lane.id;
    const worker = question.askedByAgentId && lane.runs.at(-1).agents?.find(agent => agent.id === question.askedByAgentId);
    const label = question.askedByAgentId ? worker?.label || 'Sub-agent' : lane !== chat && (lane.label || 'Sub-agent');
    const key = JSON.stringify([agentId, runId, question.id || prompt]);
    pending.set(key, {
      target: { id: chat.id, agentId, ...(question.askedByAgentId && { questionAgentId: question.askedByAgentId }) },
      title: [chat.title || 'Convoke', label].filter(Boolean).join(' · '),
      body: prompt.replace(/\s+/g, ' ').trim().slice(0, 180),
    });
  }
  return pending;
}

// The workspace publishes both full snapshots and partial updates. A question can
// move from a live run into its final reply without becoming a new request.
function createQuestionNotifications({ Notification, open, report = console.warn }) {
  const active = new Map();
  function dismiss(items) {
    for (const alert of items.values()) {
      try { alert?.close(); } catch (error) { report('Closing notification failed', error); }
    }
  }
  function update(state, initial = false) {
    const chats = state.conversations ?? [];
    if (state.baseRevision == null && active.size) {
      const ids = new Set(chats.map(chat => chat.id));
      for (const [id, items] of active) {
        if (!ids.has(id)) { dismiss(items); active.delete(id); }
      }
    }
    for (const chat of chats) {
      const before = active.get(chat.id) ?? new Map();
      const next = new Map();
      for (const [key, item] of pendingQuestions(chat)) {
        if (before.has(key)) {
          next.set(key, before.get(key));
          before.delete(key);
          continue;
        }
        next.set(key, null);
        if (initial) continue;
        try {
          if (!Notification.isSupported()) continue;
          const alert = new Notification({ title: item.title + ' needs your input', body: item.body, silent: false });
          alert.on('click', () => {
            if (active.get(item.target.id)?.get(key) === alert) open(item.target);
          });
          alert.on('failed', (_event, reason) => report('Question notification failed', reason));
          alert.show();
          next.set(key, alert);
        } catch (error) { report('Question notification unavailable', error); }
      }
      dismiss(before);
      if (next.size) active.set(chat.id, next);
      else active.delete(chat.id);
    }
  }
  return { update, close() { for (const items of active.values()) dismiss(items); active.clear(); } };
}

module.exports = { createQuestionNotifications };
