'use strict';

window.convokeNotifications = (() => {
  const bell = document.getElementById('notification-button');
  const dot = bell.querySelector('.notification-dot');
  const badge = bell.querySelector('.notification-question-count');
  const popover = document.getElementById('notification-popover');
  const content = document.getElementById('notification-content');
  const storageKey = 'convoke.seenCompletions';
  const maxItems = 20;
  const recentWindow = 7 * 24 * 60 * 60 * 1000;
  const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  let seen = new Set();
  let rendered;
  let bellDescription;

  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (Array.isArray(saved)) seen = new Set(saved.filter(id => typeof id === 'string').slice(-3 * maxItems));
  } catch { /* Notifications still work for this session. */ }

  function recentCompletions(conversations) {
    const cutoff = Date.now() - recentWindow;
    const completions = [];
    for (const chat of conversations) {
      if (chat.archived) continue;
      const seenThrough = Date.parse(chat.readAt) || 0;
      const lanes = Array.isArray(chat.agentChats) ? chat.agentChats : Object.values(chat.agentChats ?? {});
      for (const lane of [chat, ...lanes]) {
        const run = lane.runs?.findLast(run => run.status === 'completed' && !run.inherited && run.finishedAt);
        const time = Date.parse(run?.finishedAt);
        if (!(time >= cutoff)) continue;
        const agentId = lane === chat ? 'main' : lane.agentId ?? lane.id;
        const key = JSON.stringify([chat.id, agentId, run.id]);
        const title = (chat.title || 'Conversation') + (lane === chat ? '' : ` · ${lane.label || 'Sub-agent'}`);
        completions.push({ key, id: chat.id, agentId, title, time, unread: time > seenThrough && !seen.has(key) });
      }
    }
    return completions.sort((a, b) => b.time - a.time).slice(0, maxItems);
  }

  function outstandingQuestions(conversations) {
    const items = [];
    for (const chat of conversations) {
      if (chat.archived) continue;
      const lanes = Array.isArray(chat.agentChats) ? chat.agentChats : Object.values(chat.agentChats ?? {});
      for (const lane of [chat, ...lanes]) {
        const entry = window.convokeAgentQuestion.unanswered(lane);
        if (!entry) continue;
        const agentId = lane === chat ? 'main' : lane.agentId ?? lane.id;
        const questionAgentId = entry.question.askedByAgentId;
        const asker = questionAgentId && (chat.settings?.workers?.find(worker => worker.id === questionAgentId) ??
          chat.runs?.at(-1)?.agents?.find(agent => agent.id === questionAgentId));
        const agentLabel = lane !== chat ? lane.label || 'Sub-agent' : questionAgentId ? asker?.label || 'Sub-agent' : '';
        const title = [chat.title || 'Conversation', agentLabel].filter(Boolean).join(' · ');
        items.push({ key: JSON.stringify([chat.id, agentId, entry.runId, entry.question.id]), id: chat.id, agentId, questionAgentId,
          title, prompt: entry.question.prompt });
      }
    }
    return items;
  }

  function render(conversations, onOpen) {
    const questions = outstandingQuestions(conversations);
    const completions = recentCompletions(conversations);
    const unread = completions.filter(item => item.unread);
    if (!popover.hidden && unread.length) {
      for (const item of unread) seen.add(item.key);
      seen = new Set([...seen].slice(-3 * maxItems));
      try { localStorage.setItem(storageKey, JSON.stringify([...seen])); } catch { /* Keep session state. */ }
    }
    const unreadCount = popover.hidden ? unread.length : 0;
    dot.hidden = !unreadCount || Boolean(questions.length);
    badge.hidden = !questions.length;
    const badgeText = questions.length > 99 ? '99+' : String(questions.length);
    if (badge.textContent !== badgeText) badge.textContent = badgeText;
    const description = [questions.length && `${questions.length} ${questions.length === 1 ? 'question needs' : 'questions need'} your input`,
      unreadCount && `${unreadCount} unread`].filter(Boolean).join(', ');
    if (description !== bellDescription) {
      bellDescription = description;
      bell.title = description ? `Notifications (${description})` : 'Notifications';
      if (description) bell.setAttribute('aria-description', description);
      else bell.removeAttribute('aria-description');
    }
    if (popover.hidden) return;

    const items = [...questions, ...completions];
    const signature = JSON.stringify(items.map(({ key, title, time, prompt }) => [key, title, time, prompt]));
    if (rendered === signature) return;
    rendered = signature;
    if (!items.length) {
      const empty = document.createElement('p');
      empty.className = 'notification-empty';
      empty.textContent = 'No recent completions';
      content.replaceChildren(empty);
      return;
    }
    const list = document.createElement('ol');
    list.className = 'notification-list';
    for (const item of items) {
      const row = document.createElement('li');
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'notification-row';
      action.title = item.prompt ? `${item.title} · ${item.prompt}` : item.title;
      const glyph = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      glyph.setAttribute('aria-hidden', 'true');
      const use = document.createElementNS(glyph.namespaceURI, 'use');
      use.setAttribute('href', item.prompt ? '#i-alert' : item.agentId === 'main' ? '#i-chat' : '#i-agents');
      glyph.append(use);
      const title = document.createElement('span');
      title.textContent = item.title;
      action.append(glyph, title);
      if (item.prompt) {
        const prompt = document.createElement('span');
        prompt.className = 'notification-question-prompt';
        prompt.textContent = item.prompt;
        action.classList.add('notification-question');
        action.append(prompt);
      } else {
        const time = document.createElement('time');
        time.dateTime = new Date(item.time).toISOString();
        time.textContent = 'Finished · ' + dateFormat.format(item.time);
        action.append(time);
      }
      action.addEventListener('click', () => onOpen(item));
      row.append(action);
      list.append(row);
    }
    content.replaceChildren(list);
  }

  return { render };
})();
