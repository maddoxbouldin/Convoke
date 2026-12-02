'use strict';

window.convokeNotifications = (() => {
  const bell = document.getElementById('notification-button');
  const dot = bell.querySelector('.notification-dot');
  const popover = document.getElementById('notification-popover');
  const content = document.getElementById('notification-content');
  const storageKey = 'convoke.seenCompletions';
  const maxItems = 20;
  const recentWindow = 7 * 24 * 60 * 60 * 1000;
  const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  let seen = new Set();
  let rendered;
  let unreadCount = 0;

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

  function render(conversations, onOpen) {
    const items = recentCompletions(conversations);
    const unread = items.filter(item => item.unread);
    if (!popover.hidden && unread.length) {
      for (const item of unread) seen.add(item.key);
      seen = new Set([...seen].slice(-3 * maxItems));
      try { localStorage.setItem(storageKey, JSON.stringify([...seen])); } catch { /* Keep session state. */ }
    }
    const count = popover.hidden ? unread.length : 0;
    if (count !== unreadCount) {
      unreadCount = count;
      dot.hidden = !count;
      bell.title = count ? `Notifications (${count} unread)` : 'Notifications';
      if (count) bell.setAttribute('aria-description', `${count} unread`);
      else bell.removeAttribute('aria-description');
    }
    if (popover.hidden) return;

    const signature = JSON.stringify(items.map(({ key, title, time }) => [key, title, time]));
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
      action.title = item.title;
      const glyph = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      glyph.setAttribute('aria-hidden', 'true');
      const use = document.createElementNS(glyph.namespaceURI, 'use');
      use.setAttribute('href', item.agentId === 'main' ? '#i-chat' : '#i-agents');
      glyph.append(use);
      const title = document.createElement('span');
      title.textContent = item.title;
      const time = document.createElement('time');
      time.dateTime = new Date(item.time).toISOString();
      time.textContent = 'Finished · ' + dateFormat.format(item.time);
      action.append(glyph, title, time);
      action.addEventListener('click', () => onOpen(item));
      row.append(action);
      list.append(row);
    }
    content.replaceChildren(list);
  }

  return { render };
})();
