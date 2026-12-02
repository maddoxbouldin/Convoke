'use strict';

(() => {
  const fallbackFamilies = [
    'Aptos', 'Arial', 'Arial Black', 'Bahnschrift', 'Baskerville', 'Calibri', 'Cambria', 'Candara',
    'Cascadia Code', 'Cascadia Mono', 'Century Gothic', 'Comic Sans MS', 'Consolas', 'Constantia',
    'Corbel', 'Courier New', 'DejaVu Sans', 'DejaVu Sans Mono', 'Futura', 'Garamond', 'Georgia',
    'Gill Sans', 'Helvetica', 'Helvetica Neue', 'Impact', 'Liberation Sans', 'Lucida Console',
    'Menlo', 'Monaco', 'Noto Sans', 'Noto Serif', 'Optima', 'Palatino', 'Segoe UI', 'Segoe UI Variable Text',
    'Tahoma', 'Times New Roman', 'Trebuchet MS', 'Verdana',
  ];
  const defaultLabel = 'Convoke default';
  let fontCatalog;

  async function installedFamilies() {
    let names = [];
    try {
      names = (await window.queryLocalFonts()).map(face => face.family);
    } catch {
      // Keep the picker useful if local font enumeration is unavailable.
    }
    const fontFamily = window.convokeAppearance.fontFamily;
    const unique = new Map();
    for (const name of names.length ? names : fallbackFamilies) {
      if (fontFamily(name)) unique.set(name.toLowerCase(), name);
    }
    const context = document.createElement('canvas').getContext('2d');
    function width(stack) {
      context.font = '24px ' + stack;
      return context.measureText('AaBbMmWw 0123456789').width;
    }
    const fallbacks = context ? ['monospace', 'serif'].map(family => [family, width(family)]) : [];
    const installed = [];
    let deadline = performance.now() + 6;
    for (const name of unique.values()) {
      // Some names returned by the OS cannot be resolved as CSS families.
      if (fallbacks.some(([family, baseline]) => width(`${fontFamily(name)}, ${family}`) !== baseline)) installed.push(name);
      if (performance.now() >= deadline) {
        await new Promise(resolve => setTimeout(resolve, 0));
        deadline = performance.now() + 6;
      }
    }
    return installed.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS(svg.namespaceURI, 'use');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  function paintLabel(label, family) {
    const face = window.convokeAppearance.fontFamily(family);
    label.textContent = family || defaultLabel;
    label.title = label.textContent;
    label.style.fontFamily = face ? `${face}, var(--default-ui)` : '';
  }

  function create({ title, detail, value, onSelect, onCustom }) {
    const host = element('div', 'settings-font-picker');
    const trigger = element('button', 'settings-row settings-font-trigger');
    const description = element('span', 'settings-row-description');
    description.append(element('strong', '', title), element('span', 'settings-muted', detail));
    const field = element('span', 'settings-input settings-font-field');
    const label = element('span', 'settings-font-preview');
    trigger.type = 'button';
    field.append(label, icon('chevron-down'));
    trigger.append(description, field);
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-expanded', 'false');
    const panel = element('div', 'settings-font-popup');
    panel.popover = 'auto';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Choose an interface font');
    trigger.popoverTargetElement = panel;

    const list = element('div', 'settings-font-list');
    list.id = 'settings-font-options';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', 'Interface fonts');
    const search = element('input', 'settings-input settings-font-search');
    Object.assign(search, { type: 'search', placeholder: 'Search fonts', autocomplete: 'off', autofocus: true, spellcheck: false });
    search.setAttribute('role', 'combobox');
    search.setAttribute('aria-label', 'Search fonts');
    search.setAttribute('aria-autocomplete', 'list');
    search.setAttribute('aria-expanded', 'true');
    search.setAttribute('aria-controls', list.id);
    const empty = element('p', 'settings-font-empty settings-muted');
    empty.setAttribute('role', 'status');
    const custom = element('button', 'settings-font-custom', 'Custom font…');
    custom.type = 'button';
    panel.append(search, list, empty, custom);
    host.append(trigger, panel);

    const entries = [];
    let matches = [];
    let active = -1;
    let loading = true;
    let started = false;
    const isOpen = () => panel.matches(':popover-open');
    const isSelected = family => family.toLowerCase() === value.toLowerCase();
    function close() {
      if (isOpen()) panel.hidePopover();
    }

    function addFamily(family) {
      const row = element('div', 'settings-font-option');
      const preview = element('span', 'settings-font-preview');
      paintLabel(preview, family);
      row.id = list.id + '-' + entries.length;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(isSelected(family)));
      row.append(preview, icon('check'));
      list.append(row);
      entries.push({ family, row, searchName: (family || defaultLabel).toLowerCase() });
    }

    function setValue(next) {
      value = next;
      paintLabel(label, value);
      trigger.setAttribute('aria-label', title + ', ' + label.textContent);
      for (const entry of entries) entry.row.setAttribute('aria-selected', String(isSelected(entry.family)));
    }

    function highlight(index, scroll) {
      matches[active]?.row.removeAttribute('data-active');
      active = index;
      const row = matches[active]?.row;
      if (!row) {
        search.removeAttribute('aria-activedescendant');
        return;
      }
      row.setAttribute('data-active', '');
      search.setAttribute('aria-activedescendant', row.id);
      if (scroll) row.scrollIntoView({ block: 'nearest', container: 'nearest' });
    }

    function refresh(restoreSelection = false) {
      highlight(-1);
      const query = search.value.trim().toLowerCase().split(/\s+/);
      matches = entries.filter(entry => {
        const matched = query.every(word => entry.searchName.includes(word));
        entry.row.hidden = !matched;
        return matched;
      });
      empty.hidden = !loading && matches.length > 0;
      empty.textContent = loading ? 'Loading installed fonts…' : 'No matching fonts.';
      list.scrollTop = 0;
      const selected = restoreSelection && !search.value ? matches.findIndex(entry => isSelected(entry.family)) : -1;
      highlight(Math.max(0, selected), restoreSelection && isOpen());
    }

    function choose(index) {
      const entry = matches[index];
      if (!entry) return;
      close();
      trigger.focus({ preventScroll: true });
      void onSelect(entry.family);
    }

    addFamily('');
    setValue(value);
    panel.addEventListener('beforetoggle', event => {
      const opening = event.newState === 'open';
      trigger.setAttribute('aria-expanded', String(opening));
      if (!opening) return;
      search.value = '';
      refresh(true);
      if (started) return;
      started = true;
      fontCatalog ??= installedFamilies().catch(() => []);
      void fontCatalog.then(families => {
        for (const family of families) addFamily(family);
        loading = false;
        if (isOpen()) refresh(true);
      });
    });
    panel.addEventListener('toggle', event => {
      if (event.newState === 'open') highlight(active, true);
    });
    panel.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      close();
      trigger.focus({ preventScroll: true });
    });
    panel.addEventListener('focusout', event => {
      if (event.relatedTarget && !host.contains(event.relatedTarget)) close();
    });
    search.addEventListener('input', () => refresh());
    search.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (matches.length) highlight((active + matches.length + (event.key === 'ArrowDown' ? 1 : -1)) % matches.length, true);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        choose(active);
      }
    });
    list.addEventListener('mousedown', event => {
      // Keep focus on the search field until the option receives its click.
      if (event.button === 0 && event.target.closest('.settings-font-option')) event.preventDefault();
    });
    list.addEventListener('click', event => choose(matches.findIndex(entry => entry.row === event.target.closest('.settings-font-option'))));
    custom.addEventListener('click', () => {
      close();
      onCustom(value);
    });
    return { element: host, setValue, close };
  }

  window.convokeFontPicker = { create };
})();
