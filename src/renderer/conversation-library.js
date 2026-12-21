'use strict';

window.convokeLibrary = (() => {
  let state = { conversations: [] };
  let handlers = {};
  let dialog, heading, body, errorBox, results;
  let mode, deleting, previousMode, busy = false;
  let viewId = 0;
  let query = '', showArchived = false, limit = 60;
  const fields = { names: true, user: true, assistant: true };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function button(text, className, action) {
    const node = el('button', className, text);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }

  function check(text, checked, change) {
    const label = el('label', 'cl-check');
    const input = el('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.addEventListener('change', () => change(input.checked));
    label.append(input, document.createTextNode(text));
    return label;
  }

  function setup() {
    if (dialog) return;
    dialog = el('dialog', 'cl-dialog');
    dialog.setAttribute('aria-labelledby', 'convoke-library-heading');
    heading = el('h2');
    heading.id = 'convoke-library-heading';
    const head = el('div', 'cl-heading');
    const close = button('Close', 'outline-button', () => dialog.close());
    head.append(heading, close);
    body = el('div', 'cl-body');
    errorBox = el('p', 'dialog-error cl-error');
    errorBox.setAttribute('role', 'alert');
    errorBox.hidden = true;
    dialog.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || mode !== 'search' || !event.target.matches('input[type="search"]')) return;
      event.preventDefault();
      dialog.close();
    });
    dialog.addEventListener('close', () => { if (!dialog.open) { mode = null; results = null; } });
    dialog.append(head, body, errorBox);
    document.body.append(dialog);
  }

  function open(view, title) {
    setup();
    viewId += 1;
    mode = view;
    heading.textContent = title;
    body.replaceChildren();
    results = null;
    errorBox.hidden = true;
    if (!dialog.open) dialog.showModal();
  }

  async function act(action, done) {
    if (busy) return;
    const requestedView = viewId;
    busy = true;
    dialog.setAttribute('aria-busy', 'true');
    errorBox.hidden = true;
    try {
      const result = await action();
      if (Array.isArray(result?.conversations)) state = result;
      if (dialog.open && requestedView === viewId) done();
    } catch (error) {
      if (dialog.open && requestedView === viewId) {
        errorBox.textContent = error?.message || String(error);
        errorBox.hidden = false;
      }
    } finally {
      busy = false;
      dialog.removeAttribute('aria-busy');
    }
  }

  function jump(destination) {
    return act(() => handlers.onJump ? handlers.onJump(destination) : window.convoke.selectConversation({ id: destination.id, markRead: true }), () => dialog.close());
  }

  function archive(id, archived) {
    const action = handlers.onArchive || window.convoke.archiveConversation;
    return action({ id, archived });
  }

  function deleteConfirmation(id) {
    const chat = state.conversations.find(item => item.id === id);
    if (!chat || busy) return;
    previousMode = dialog?.open && mode !== 'delete' ? mode : null;
    deleting = id;
    open('delete', 'Remove conversation');
    body.append(el('p', 'cl-chat-name', chat.title));
    const detail = el('p', 'cl-caption');
    const primary = button('', 'primary-button', () => {
      const checked = box.querySelector('input').checked;
      if (checked && chat.archived) { back(); return; }
      const remove = handlers.onDelete || window.convoke?.deleteConversation;
      void act(() => checked ? archive(deleting, true) : remove({ id: deleting }), back);
    });
    function choose(checked) {
      primary.textContent = checked ? (chat.archived ? 'Keep archived' : 'Archive') : 'Delete permanently';
      primary.classList.toggle('cl-danger', !checked);
      detail.textContent = checked
        ? 'Keep the conversation and its provider logs in the archive. You can restore it later.'
        : 'Permanently delete this conversation’s saved record and its Convoke session files for Claude and Codex. Other conversations keep their records and files.';
    }
    function back() {
      if (previousMode === 'archive') openArchive();
      else if (previousMode === 'search') openSearch();
      else dialog.close();
    }
    const box = check('Archive instead', false, choose);
    choose(false);
    const actions = el('div', 'cl-actions');
    actions.append(button('Cancel', 'outline-button', () => { if (!busy) back(); }), primary);
    body.append(box, detail, actions);
    box.querySelector('input').focus();
  }

  function deleteProjectConfirmation(id) {
    const project = state.projects?.find(item => item.id === id);
    if (!project || busy || !handlers.onDeleteProject) return;
    open('delete-project', 'Delete project');
    const actions = el('div', 'cl-actions');
    const cancel = button('Cancel', 'outline-button', () => { if (!busy) dialog.close(); });
    const confirm = button('Delete project', 'primary-button cl-danger', () => {
      void act(() => handlers.onDeleteProject({ id }), () => dialog.close());
    });
    actions.append(cancel, confirm);
    body.append(el('p', 'cl-chat-name', project.name),
      el('p', 'cl-caption', 'Chats in this project will move to No Project. Files on disk will stay where they are.'), actions);
    cancel.focus();
  }

  function openArchive() {
    open('archive', 'Archived conversations');
    results = el('div', 'cl-list');
    body.append(results);
    drawArchive();
  }

  function drawArchive() {
    const rows = document.createDocumentFragment();
    const chats = state.conversations.filter(chat => chat.archived);
    const signature = JSON.stringify(chats.map(chat => [chat.id, chat.title]));
    if (results.dataset.signature === signature) return;
    results.dataset.signature = signature;
    for (const chat of chats) {
      const row = el('div', 'cl-archive-row');
      const view = button(chat.title, 'cl-open-title', () => void jump({ id: chat.id }));
      const restore = button('Restore', 'outline-button', () => void act(() => archive(chat.id, false), drawArchive));
      row.append(view, restore, button('Delete…', 'outline-button', () => deleteConfirmation(chat.id)));
      rows.append(row);
    }
    results.replaceChildren(chats.length ? rows : el('p', 'cl-empty', 'No archived conversations.'));
  }

  function openSearch() {
    open('search', 'Search conversations');
    const input = el('input', 'cl-query');
    input.type = 'search';
    input.autocomplete = 'off';
    input.placeholder = 'Search conversations';
    input.setAttribute('aria-label', 'Search conversations');
    input.value = query;
    input.addEventListener('input', () => { query = input.value; limit = 60; drawSearch(); });
    const filters = el('div', 'cl-filters');
    for (const [key, title] of Object.entries({ names: 'Names', user: 'Your messages', assistant: 'Assistant replies' })) {
      filters.append(check(title, fields[key], value => { fields[key] = value; limit = 60; drawSearch(); }));
    }
    filters.append(check('Include archived', showArchived, value => { showArchived = value; limit = 60; drawSearch(); }));
    results = el('div', 'cl-list');
    body.append(input, filters, results);
    drawSearch();
    input.focus();
    input.select();
  }

  function* matches(chat, needle) {
    function match(value, author, dest) {
      if (typeof value !== 'string') return null;
      const offset = value.toLowerCase().indexOf(needle);
      if (offset < 0) return null;
      const start = Math.max(0, offset - 44);
      const end = Math.min(value.length, Math.max(start + 140, offset + Math.min(needle.length, 140)));
      const snippet = (start ? '…' : '') + value.slice(start, end).replace(/\s+/g, ' ').trim() + (end < value.length ? '…' : '');
      return { author, snippet, dest: { id: chat.id, ...dest } };
    }
    if (fields.names) {
      const hit = match(chat.title, 'Conversation', {});
      if (hit) {
        const preview = chat.messages?.at(-1)?.text;
        if (preview) hit.snippet = preview.slice(0, 140).replace(/\s+/g, ' ').trim();
        yield hit;
      }
    }
    if (!needle) return;
    for (const lane of [chat, ...(chat.agentChats || [])]) {
      const route = lane === chat ? {} : { agentId: lane.id };
      if (lane !== chat && fields.names) {
        const hit = match([lane.label, lane.title].filter(Boolean).join(' · '), 'Agent chat', route);
        if (hit) yield hit;
      }
      for (const message of lane.messages || []) {
        if (!fields[message.role]) continue;
        const author = message.role === 'user' ? 'You' : lane.label || 'Lead';
        const hit = match(message.text, lane !== chat && message.role === 'user' ? 'You → ' + lane.label : author,
          { ...route, messageId: message.id, runId: message.runId });
        if (hit) yield hit;
      }
    }
    if (fields.assistant) {
      for (const run of chat.runs || []) {
        for (const worker of run.agents || []) {
          if (worker.role !== 'worker') continue;
          for (const event of worker.events || []) {
            if (event.type !== 'agent_assignment') continue;
            const assignment = match(event.text, 'Lead → ' + worker.label, { agentId: worker.id, runId: run.id, eventType: 'agent_assignment' });
            if (assignment) yield assignment;
          }
          const hit = match(worker.text, worker.label || 'Agent', { agentId: worker.id, runId: run.id });
          if (hit) yield hit;
        }
      }
    }
  }

  function drawSearch() {
    const rows = document.createDocumentFragment();
    const needle = query.trim().toLowerCase();
    const chats = state.conversations.filter(chat => showArchived || !chat.archived)
      .sort((a, b) => (b.sidebarUpdatedAt || b.updatedAt || '').localeCompare(a.sidebarUpdatedAt || a.updatedAt || ''));
    const hits = [];
    let moreResults = false;
    outer: for (const chat of chats) {
      for (const hit of matches(chat, needle)) {
        if (hits.length === limit) {
          moreResults = true;
          break outer;
        }
        hits.push({ ...hit, title: chat.title, archived: chat.archived === true });
      }
    }
    // Preserve keyboard focus when unrelated streaming snapshots arrive.
    const signature = JSON.stringify([hits, moreResults, Boolean(needle)]);
    if (results.dataset.signature === signature) return;
    results.dataset.signature = signature;
    for (const hit of hits) {
      const item = button('', 'cl-result', () => void jump(hit.dest));
      const heading = el('span', 'cl-result-head');
      heading.append(el('strong', '', hit.title), el('small', '', hit.author + (hit.archived ? ' · Archived' : '')));
      item.append(heading, el('span', 'cl-snippet', hit.snippet));
      rows.append(item);
    }
    if (moreResults) rows.append(button('Show more results', 'outline-button cl-more', () => { limit += 60; drawSearch(); }));
    if (!hits.length) rows.append(el('p', 'cl-empty', needle ? 'No matching conversations or messages.' : 'Enter text to search messages.'));
    results.replaceChildren(rows);
  }

  function update(snapshot, options) {
    if (Array.isArray(snapshot?.conversations)) state = snapshot;
    if (options) handlers = options;
    if (!dialog?.open || busy) return;
    if (mode === 'archive') drawArchive();
    if (mode === 'search') drawSearch();
  }

  return { update, openSearch, openArchive, deleteConfirmation, deleteProjectConfirmation };
})();
