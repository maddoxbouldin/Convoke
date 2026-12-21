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
function createQuestionNotifications({ Notification, open, attention, report = console.warn }) {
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
    attention?.update(state, initial, active);
  }
  return { update, close() { for (const items of active.values()) dismiss(items); active.clear(); } };
}


// Windows owns the flashing highlight. A separate overlay stays solid for
// completed conversations until the user comes back to the window.
function createTaskbarAttention(getWindow, nativeImage) {
  const runs = new Map();
  const completed = new Set();
  let previous = new Set();
  const unseen = new Set();
  const busyStatuses = new Set(["running", "planning", "queued"]);
  let flashing = false, marked = false, dot;

  function completionDot() {
    const pixels = Buffer.alloc(16 * 16 * 4);
    for (let i = 0; i < 256; i++) {
      const distance = Math.hypot(i % 16 - 7.5, Math.floor(i / 16) - 7.5);
      if (distance < 7.5) pixels.writeUInt32LE(distance < 6.5 ? 0xff429cff : 0xff144d94, i * 4);
    }
    return nativeImage.createFromBitmap(pixels, { width: 16, height: 16 });
  }

  function paint(flash, mark) {
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    if (flash !== flashing) win.flashFrame(flash);
    if (mark !== marked) win.setOverlayIcon(mark ? (dot ??= completionDot()) : null, mark ? 'Conversation finished' : '');
    flashing = flash;
    marked = mark;
  }

  function clear() {
    unseen.clear();
    completed.clear();
    paint(false, false);
  }

  function update(state, initial, questions) {
    const win = getWindow();
    const away = win && !win.isDestroyed() && (win.isMinimized() || !win.isFocused());
    const requests = new Set((state.pendingApprovals ?? []).map(item => 'approval:' + item.id));
    for (const [id, items] of questions) {
      for (const key of items.keys()) requests.add(JSON.stringify([id, key]));
    }
    for (const key of unseen) if (!requests.has(key)) unseen.delete(key);
    for (const key of requests) if (!previous.has(key)) unseen.add(key);
    previous = requests;
    const chats = state.conversations ?? [];
    if (state.baseRevision == null) {
      const ids = new Set(chats.map(chat => chat.id));
      for (const id of runs.keys()) if (!ids.has(id)) {
        runs.delete(id);
        completed.delete(id);
      }
    }
    for (const chat of chats) {
      const lanes = [chat, ...(chat.agentChats ?? [])];
      const latest = lanes.map(lane => lane.runs?.at(-1)).filter(Boolean);
      const busy = latest.some(run => busyStatuses.has(run.status));
      const pending = lanes.some(lane => !lane.queuePaused && lane.queuedMessages?.some(item => !item.deliveryStatus));
      const before = runs.get(chat.id);
      const finished = latest.some(run => run.status === 'completed' && !run.inherited &&
        busyStatuses.has(before?.get(run.id)));
      runs.set(chat.id, new Map(latest.map(run => [run.id, run.status])));
      if (chat.archived || busy || pending || questions.has(chat.id)) completed.delete(chat.id);
      else if (!initial && away && before && finished) completed.add(chat.id);
    }
    if (!away || initial) return clear();
    const flash = unseen.size > 0;
    paint(flash, !flash && completed.size > 0);
  }
  return { update, clear };
}

module.exports = { createQuestionNotifications, createTaskbarAttention };
