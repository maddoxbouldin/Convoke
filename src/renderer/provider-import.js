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

  function conversationCount(count, label = 'conversation') {
    return count + ' ' + label + (count === 1 ? '' : 's');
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
    const description = create('p', 'provider-import-description');
    const modes = create('div', 'provider-import-modes');
    modes.setAttribute('role', 'group');
    modes.setAttribute('aria-label', 'Import type');
    const conversationMode = button('outline-button', 'Conversations');
    const projectMode = button('outline-button', 'Projects');
    modes.append(conversationMode, projectMode);
    const list = create('div', 'provider-import-list');
    list.id = 'provider-import-conversations';
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', provider + ' conversations');
    conversationMode.setAttribute('aria-controls', list.id);
    const projectList = create('div', 'provider-import-list');
    projectList.id = 'provider-import-projects';
    projectList.setAttribute('role', 'group');
    projectList.setAttribute('aria-label', provider + ' projects');
    projectMode.setAttribute('aria-controls', projectList.id);
    const status = create('p', 'provider-import-status');
    status.setAttribute('role', 'status');
    const search = Object.assign(create('input', 'provider-import-search'), { type: 'search', hidden: true, autocomplete: 'off' });
    const noMatches = create('p', 'provider-import-status', 'No matches.');
    noMatches.hidden = true;
    const linkChoice = create('label', 'provider-import-row provider-import-link-choice');
    const linkNative = Object.assign(create('input'), { type: 'checkbox', checked: true });
    const linkLabel = create('span');
    linkChoice.append(linkNative, linkLabel);
    linkChoice.title = 'Continue the same sessions from either app.';
    const selectionLimit = create('p', 'provider-import-status', 'You can import up to ' + conversationCount(batchLimit) + ' at a time.');
    selectionLimit.setAttribute('role', 'status');
    const actions = create('div', 'dialog-actions');
    const close = button('outline-button', 'Close');
    close.autofocus = true;
    const retry = button('outline-button', 'Retry');
    const submit = button('outline-button primary-button', 'Import selected', 'submit');
    retry.hidden = true;
    close.addEventListener('click', () => dialog.close());
    retry.addEventListener('click', () => void load());
    actions.append(retry, close, submit);
    form.append(heading, description, modes, search, list, projectList, noMatches, linkChoice, selectionLimit, status, actions);
    dialog.append(form);

    const selected = new Set();
    const rows = new Map();
    const projectRows = new Map();
    let selectedProject = null;
    let projectModeActive = false;
    let listStatus = '';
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

    function filterRows() {
      const words = search.value.toLocaleLowerCase().split(/\s+/).filter(Boolean);
      const shown = projectModeActive ? projectList : list;
      let matches = 0;
      for (const row of shown.children) {
        const text = row.dataset.search;
        row.hidden = !words.every(word => text.includes(word));
        if (!row.hidden) matches++;
      }
      search.hidden = !shown.children.length;
      search.placeholder = projectModeActive ? 'Search projects' : 'Search conversations';
      search.setAttribute('aria-label', search.placeholder);
      noMatches.hidden = !shown.children.length || matches > 0;
    }

    search.addEventListener('input', filterRows);
    // Enter in the search box must not start an import.
    search.addEventListener('keydown', event => { if (event.key === 'Enter') event.preventDefault(); });

    function syncSelection() {
      const atLimit = selected.size >= batchLimit;
      selectionLimit.hidden = projectModeActive || !atLimit;
      for (const [id, row] of rows) {
        row.checkbox.checked = row.imported || selected.has(id);
        row.checkbox.disabled = busy || row.imported || (atLimit && !selected.has(id));
        row.status.hidden = !row.imported;
      }
      for (const [id, radio] of projectRows) {
        radio.checked = selectedProject?.id === id;
        radio.disabled = busy;
      }
      heading.textContent = projectModeActive ? 'Import a project' : 'Import conversations';
      description.textContent = projectModeActive
        ? 'Import all conversations from a ' + provider + ' project into a Convoke project.'
        : 'Choose from your local ' + provider + ' history.';
      modes.hidden = !rows.size || !projectRows.size;
      conversationMode.disabled = busy;
      projectMode.disabled = busy;
      conversationMode.setAttribute('aria-pressed', String(!projectModeActive));
      projectMode.setAttribute('aria-pressed', String(projectModeActive));
      list.setAttribute('aria-busy', String(busy));
      list.hidden = projectModeActive || !rows.size;
      projectList.setAttribute('aria-busy', String(busy));
      projectList.hidden = !projectModeActive || !projectRows.size;
      submit.textContent = projectModeActive ? 'Import project' : 'Import selected';
      submit.disabled = busy || (projectModeActive ? !selectedProject : !selected.size);
      submit.hidden = linkChoice.hidden = projectModeActive ? !projectRows.size : !rows.size;
      linkLabel.textContent = projectModeActive ? 'Keep all conversations linked to ' + provider : 'Keep linked to ' + provider;
      linkNative.disabled = busy;
      retry.disabled = busy;
      filterRows();
    }

    function changeMode(showProjects) {
      if (projectModeActive === showProjects) return;
      projectModeActive = showProjects;
      search.value = '';
      setStatus(listStatus);
      syncSelection();
    }

    conversationMode.addEventListener('click', () => changeMode(false));
    projectMode.addEventListener('click', () => changeMode(true));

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
      label.dataset.search = (title || 'Untitled conversation').toLocaleLowerCase();
      label.append(checkbox, details, marker);
      list.append(label);
      rows.set(id, { checkbox, status: marker, imported });
    }

    function addProject(project) {
      const row = create('label', 'provider-import-row');
      const radio = Object.assign(create('input'), { type: 'radio', name: 'provider-import-project', value: project.id });
      const details = create('span', 'provider-import-row-details');
      details.append(create('span', 'provider-import-title', project.name));
      if (project.cwd) {
        const path = create('span', 'provider-import-project-path', project.cwd);
        path.title = project.cwd;
        details.append(path);
      }
      radio.addEventListener('change', () => {
        if (radio.checked) selectedProject = project;
        syncSelection();
      });
      row.append(radio, details, create('span', 'provider-import-marker', conversationCount(project.conversationCount)));
      row.dataset.search = (project.name + ' ' + (project.cwd || '')).toLocaleLowerCase();
      projectList.append(row);
      projectRows.set(project.id, radio);
    }

    function skippedMessage(count) {
      return count ? ' ' + conversationCount(count) + ' skipped.' : '';
    }

    async function load() {
      busy = true;
      retry.hidden = true;
      setStatus('Looking for local ' + provider + ' conversations…');
      syncSelection();
      try {
        const { conversations, projects = [], skipped } = await window.convoke.listProviderConversations({ providerId });
        if (!dialog.open) return;
        for (const conversation of conversations) addRow(conversation);
        for (const project of projects) addProject(project);
        projectModeActive = !rows.size && projectRows.size > 0;
        const message = rows.size || projectRows.size ? '' : 'No local ' + provider + ' conversations found.';
        listStatus = (message + skippedMessage(skipped)).trim();
        setStatus(listStatus);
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
      const project = projectModeActive ? selectedProject : null;
      if (busy || (projectModeActive ? !project : !selected.size)) return;
      busy = true;
      setStatus(project ? 'Importing the project…' : 'Importing conversations…');
      syncSelection();
      try {
        const selection = project ? { providerProjectId: project.id } : { ids: [...selected] };
        const result = await window.convoke.importProviderConversations({ providerId, ...selection, linkNative: linkNative.checked });
        if (!dialog.open) return;
        for (const id of [...result.importedIds, ...result.alreadyImportedIds]) {
          if (rows.has(id)) rows.get(id).imported = true;
          selected.delete(id);
        }
        if (project) selectedProject = null;
        const destination = result.project ? ' into Convoke project “' + result.project.name + '”' : '';
        const moved = result.moved ? ' Moved ' + conversationCount(result.moved, 'existing conversation') + '.' : '';
        const linked = result.linked ? ' Linked ' + conversationCount(result.linked, 'existing conversation') +
          ' to ' + provider + '.' : '';
        setStatus('Imported ' + conversationCount(result.imported) + destination + '.' + moved + linked + skippedMessage(result.skipped));
      } catch (error) {
        if (dialog.open) showError(error, project ? 'Could not import the selected project.' : 'Could not import the selected conversations.');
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
