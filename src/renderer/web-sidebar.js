'use strict';

(() => {
  const byId = id => document.getElementById(id);
  const sourceButtons = [...document.querySelectorAll('#workbench-panel-chats .sidebar-web-open')];
  const filter = byId('sidebar-source-filter');
  const chatFilter = byId('chat-filter');
  const checkboxes = [...filter.querySelectorAll('input[data-source]')];
  const importButton = byId('sidebar-import-chatgpt');
  const error = byId('sidebar-source-error');
  const pageSize = 40;
  const webSources = new Map(['chatgpt', 'cloud'].map(source => [source, {
    section: byId(`sidebar-${source}-section`),
    list: byId(`sidebar-${source}-list`),
    launcher: sourceButtons.find(button => button.dataset.source === source),
    searchButton: byId(`sidebar-search-${source}`),
    search: byId(`sidebar-${source}-filter`),
    rows: new Map(),
    limit: pageSize,
  }]));
  let snapshot = { entries: [] };
  let controls;

  function dismissFilters() {
    if (filter.matches(':popover-open')) filter.hidePopover();
  }

  function updateVisibility() {
    for (const input of checkboxes) {
      const source = input.dataset.source;
      const launcher = sourceButtons.find(button => button.dataset.source === source);
      if (launcher) launcher.hidden = !input.checked;
      const webSource = webSources.get(source);
      if (webSource) {
        webSource.section.hidden = !input.checked;
        if (input.checked) renderRows(source, webSource);
        else {
          webSource.rows.clear();
          webSource.list.replaceChildren();
          webSource.limit = pageSize;
          webSource.key = null;
        }
      } else if (source === 'convoke') {
        byId('new-chat').hidden = !input.checked;
        for (const section of document.querySelectorAll('[data-local-chat-section]')) {
          section.classList.toggle('source-filtered', !input.checked);
        }
      }
    }
  }

  async function run(action) {
    error.hidden = true;
    try {
      await action();
    } catch (reason) {
      error.textContent = controls.errorMessage(reason);
      error.hidden = false;
    }
  }

  function open(source, url) {
    if (!url && webSources.has(source)) webSources.get(source).section.firstElementChild.scrollIntoView({ block: 'start' });
    controls.beforeOpen();
    return run(() => url ? window.convokeWeb.open(source, url) : window.convokeWeb.open(source));
  }

  function makeRow({ source, url, title }) {
    const row = document.createElement('div');
    row.className = 'sidebar-row';
    row.dataset.webUrl = url;
    const label = title || 'Untitled chat';
    const button = controls.makeButton(label, 'row-main', null, () => void open(source, url));
    button.lastElementChild.className = 'row-label';
    const actions = document.createElement('div');
    actions.className = 'row-actions chat-row-actions';
    const showMenu = event => controls.openRowMenu({ url, trigger: menu, event,
      forget: () => run(() => window.convokeWeb.forget(url)) });
    const menu = controls.makeButton(`Chat actions for ${label}`, 'icon-button compact chat-row-menu', 'ellipsis', () => showMenu(), false);
    menu.setAttribute('aria-expanded', 'false');
    actions.append(menu);
    row.append(button, actions);
    row.addEventListener('contextmenu', event => {
      event.preventDefault();
      event.stopPropagation();
      showMenu(event);
    });
    return row;
  }

  function renderRows(source, view) {
    if (view.section.hidden) return;
    const entries = snapshot.entries.filter(entry => entry.source === source && typeof entry.url === 'string');
    const globalQuery = chatFilter.value.trim().toLowerCase();
    view.searchButton.hidden = Boolean(globalQuery) || (!entries.length && view.search.hidden);
    view.search.classList.toggle('source-filtered', Boolean(globalQuery));
    const query = globalQuery || view.search.value.trim().toLowerCase();
    const matching = query ? entries.filter(entry => (entry.title || 'Untitled chat').toLowerCase().includes(query)) : entries;
    matching.sort((a, b) => (new Date(b.updatedAt).valueOf() || 0) - (new Date(a.updatedAt).valueOf() || 0));
    const shown = matching.slice(0, view.limit);
    const next = matching[view.limit];
    const key = JSON.stringify([shown.map(({ url, title }) => [url, title]), next?.url, Boolean(query)]);
    if (view.key !== key) {
      const focused = document.activeElement;
      const focusedUrl = view.list.contains(focused) && focused.closest('.sidebar-row')?.dataset.webUrl;
      view.key = key;
      view.rows = new Map(shown.map(entry => [entry.url, makeRow(entry)]));
      view.list.replaceChildren(...view.rows.values());
      if (!view.rows.size) {
        const empty = document.createElement('p');
        empty.className = 'list-empty';
        if (query) empty.textContent = 'No matching chats.';
        else if (source === 'chatgpt' && !importButton.hidden) empty.textContent = 'Chats appear here when you open or import them.';
        else empty.textContent = 'Chats appear here when you open them.';
        view.list.append(empty);
      }
      if (next) {
        const more = controls.makeButton('Show more', 'project-show-more', 'chevron-down', event => {
          view.limit += pageSize;
          renderRows(source, view);
          if (event.detail === 0) view.rows.get(next.url)?.firstElementChild.focus();
        });
        more.setAttribute('aria-label', `Show more ${view.launcher.textContent} chats`);
        view.list.append(more);
      }
      if (focusedUrl) {
        const selector = focused.matches('.chat-row-menu') ? '.chat-row-menu' : '.row-main';
        (view.rows.get(focusedUrl)?.querySelector(selector) ?? view.launcher).focus({ preventScroll: true });
      }
    }
    for (const [url, row] of view.rows) {
      const active = snapshot.activeSource === source && snapshot.activeUrl === url;
      row.classList.toggle('active', active);
      if (active) row.firstElementChild.setAttribute('aria-current', 'page');
      else row.firstElementChild.removeAttribute('aria-current');
    }
  }

  function render(next) {
    const sourceChanged = snapshot.activeSource !== next.activeSource;
    snapshot = { ...next, entries: next.entries ?? [] };
    if (!controls) return;
    for (const button of sourceButtons) {
      if (button.dataset.source === snapshot.activeSource) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
    for (const [source, view] of webSources) renderRows(source, view);
    if (sourceChanged) controls.onSelection();
  }

  function setup(options) {
    if (!window.convokeWeb?.open) return;
    controls = options;
    chatFilter.addEventListener('input', () => {
      for (const [source, view] of webSources) {
        view.limit = pageSize;
        renderRows(source, view);
      }
    });
    byId('sidebar-source-filter-toggle').hidden = false;
    for (const button of sourceButtons) {
      const source = button.dataset.source;
      button.addEventListener('click', () => void open(source));
    }
    for (const input of checkboxes) {
      const preference = `sidebar-source-${input.dataset.source}`;
      input.checked = controls.loadPreference(preference, input.defaultChecked);
      input.addEventListener('change', () => {
        controls.savePreference(preference, input.checked);
        updateVisibility();
      });
    }
    for (const [source, view] of webSources) {
      const toggleSearch = () => {
        view.search.hidden = !view.search.hidden;
        view.searchButton.setAttribute('aria-expanded', String(!view.search.hidden));
        if (view.search.hidden) {
          view.search.value = '';
          view.limit = pageSize;
          renderRows(source, view);
          (view.searchButton.hidden ? view.launcher : view.searchButton).focus();
        } else view.search.focus();
      };
      view.searchButton.addEventListener('click', toggleSearch);
      view.search.addEventListener('input', () => {
        view.limit = pageSize;
        renderRows(source, view);
      });
      view.search.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        toggleSearch();
      });
    }
    importButton.hidden = typeof window.convokeWeb.importHistory !== 'function';
    importButton.addEventListener('click', async () => {
      importButton.disabled = true;
      await run(() => window.convokeWeb.importHistory());
      importButton.disabled = false;
    });
    updateVisibility();
    render(snapshot);
  }

  function openProvider(source) {
    const checkbox = checkboxes.find(input => input.dataset.source === source);
    if (!controls || !checkbox || source === 'convoke') return;
    if (!checkbox.checked) {
      checkbox.checked = true;
      checkbox.dispatchEvent(new Event('change'));
    }
    return open(source);
  }
  window.convokeWebSidebar = { setup, render, openProvider, dismissFilters, isActive: () => Boolean(snapshot.activeSource) };
})();
