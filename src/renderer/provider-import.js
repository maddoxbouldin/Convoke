'use strict';

(() => {
  const providers = { codex: 'Codex', claude: 'Claude Code' };
  const batchLimit = 100;
  const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

  function create(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function button(className, text, type = 'button') {
    return Object.assign(create('button', className, text), { type });
  }

  function supports(providerId) {
    return Object.hasOwn(providers, providerId) &&
      typeof window.convoke?.listProviderConversations === 'function' &&
      typeof window.convoke?.importProviderConversations === 'function';
  }

  function open(providerId) {
    if (!supports(providerId) || document.getElementById('provider-import-dialog')) return;
    const provider = providers[providerId];
    const dialog = create('dialog', 'provider-import-dialog');
    dialog.id = 'provider-import-dialog';
    const form = create('form', 'dialog-form');
    const heading = create('h2', '', 'Import conversations');
    heading.id = 'provider-import-heading';
    dialog.setAttribute('aria-labelledby', heading.id);
    const description = create('p', 'provider-import-description', 'Choose from your local ' + provider + ' history.');
    const list = create('div', 'provider-import-list');
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', provider + ' conversations');
    const status = create('p', 'provider-import-status');
    status.setAttribute('role', 'status');
    const linkChoice = create('label', 'provider-import-row');
    const linkNative = Object.assign(create('input'), { type: 'checkbox', checked: true });
    linkChoice.append(linkNative, create('span', '', 'Keep linked to ' + provider));
    linkChoice.title = 'Continue the same session from either app.';
    const selectionLimit = create('p', 'provider-import-status', 'You can import up to 100 conversations at a time.');
    selectionLimit.setAttribute('role', 'status');
    selectionLimit.hidden = true;
    const actions = create('div', 'dialog-actions');
    const close = button('outline-button', 'Close');
    const retry = button('outline-button', 'Retry');
    const submit = button('outline-button primary-button', 'Import selected', 'submit');
    retry.hidden = true;
    close.addEventListener('click', () => dialog.close());
    retry.addEventListener('click', () => void load());
    actions.append(retry, close, submit);
    form.append(heading, description, list, linkChoice, selectionLimit, status, actions);
    dialog.append(form);

    const selected = new Set();
    const rows = new Map();
    let busy = false;
    let backdropPress = false;

    function outside(event) {
      if (event.target !== dialog) return false;
      const rect = dialog.getBoundingClientRect();
      return event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom;
    }

    dialog.addEventListener('pointerdown', event => { backdropPress = outside(event); });
    dialog.addEventListener('click', event => {
      if (backdropPress && outside(event)) dialog.close();
      backdropPress = false;
    });
    dialog.addEventListener('close', () => dialog.remove(), { once: true });

    function setStatus(text, error = false) {
      status.textContent = text;
      status.classList.toggle('dialog-error', error);
      status.hidden = !text;
    }

    function showError(error, fallback) {
      const message = error?.message?.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
      setStatus(message || fallback, true);
    }

    function syncSelection() {
      const atLimit = selected.size >= batchLimit;
      selectionLimit.hidden = !atLimit;
      for (const [id, row] of rows) {
        row.checkbox.checked = row.imported || selected.has(id);
        row.checkbox.disabled = busy || row.imported || (atLimit && !selected.has(id));
        row.status.hidden = !row.imported;
      }
      list.setAttribute('aria-busy', String(busy));
      list.hidden = rows.size === 0;
      submit.disabled = busy || selected.size === 0;
      submit.hidden = rows.size === 0;
      linkChoice.hidden = rows.size === 0;
      linkNative.disabled = busy;
      retry.disabled = busy;
    }

    function addRow(conversation) {
      const { id, imported, title, updatedAt } = conversation;
      const label = create('label', 'provider-import-row');
      const checkbox = Object.assign(create('input'), { type: 'checkbox' });
      const details = create('span', 'provider-import-row-details');
      details.append(create('span', 'provider-import-title', title || 'Untitled conversation'));
      const date = Date.parse(updatedAt);
      if (Number.isFinite(date)) {
        const time = create('time', '', dateFormat.format(date));
        time.dateTime = new Date(date).toISOString();
        details.append(time);
      }
      const marker = create('span', 'provider-import-marker', 'Imported');
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.add(id);
        else selected.delete(id);
        syncSelection();
      });
      label.append(checkbox, details, marker);
      list.append(label);
      rows.set(id, { checkbox, status: marker, imported });
    }

    function skippedMessage(count) {
      if (!count) return '';
      return ' ' + count + (count === 1 ? ' conversation skipped.' : ' conversations skipped.');
    }

    async function load() {
      busy = true;
      retry.hidden = true;
      setStatus('Looking for local ' + provider + ' conversations…');
      syncSelection();
      try {
        const { conversations, skipped } = await window.convoke.listProviderConversations({ providerId });
        if (!dialog.open) return;
        for (const conversation of conversations) addRow(conversation);
        const message = rows.size ? '' : 'No local ' + provider + ' conversations found.';
        setStatus((message + skippedMessage(skipped)).trim());
      } catch (error) {
        if (!dialog.open) return;
        showError(error, 'Could not load local conversations.');
        retry.hidden = false;
      } finally {
        busy = false;
        if (dialog.open) syncSelection();
      }
    }

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy || !selected.size) return;
      busy = true;
      setStatus('Importing conversations…');
      syncSelection();
      try {
        const result = await window.convoke.importProviderConversations({ providerId, ids: [...selected], linkNative: linkNative.checked });
        if (!dialog.open) return;
        for (const id of [...result.importedIds, ...result.alreadyImportedIds]) {
          if (rows.has(id)) rows.get(id).imported = true;
          selected.delete(id);
        }
        const { imported, skipped } = result;
        setStatus('Imported ' + imported + (imported === 1 ? ' conversation.' : ' conversations.') + skippedMessage(skipped));
      } catch (error) {
        if (dialog.open) showError(error, 'Could not import the selected conversations.');
      } finally {
        busy = false;
        if (dialog.open) syncSelection();
      }
    });

    document.body.append(dialog);
    dialog.showModal();
    void load();
  }

  window.convokeProviderImport = { open, supports };
})();
