'use strict';

(() => {
  let nextPaletteId = 0;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  function matches(item, query) {
    const search = [item.label, item.detail, item.keywords].filter(Boolean).join(' ').toLowerCase();
    return query.toLowerCase().trim().split(/\s+/).every(term => search.includes(term));
  }

  function commandAt(value, caret) {
    const start = value.lastIndexOf('/', caret - 1);
    if (start < 0 || start >= caret || (start && !/\s/.test(value[start - 1]))) return;
    if (caret < value.length && !/\s/.test(value[caret])) return;
    const command = value.slice(start, caret);
    if (/[\r\n\\]/.test(command)) return;
    return { start, end: caret, command };
  }

  function attach({ input, form, commands, onOpen, onError, enabled = () => true }) {
    const host = element('div', 'slash-palette popover');
    const heading = element('div', 'slash-heading');
    const title = element('span', 'slash-title');
    const back = element('button', 'icon-button slash-back');
    back.type = 'button';
    back.tabIndex = -1;
    back.title = 'Go back';
    back.setAttribute('aria-label', back.title);
    back.append(icon('chevron-right'));
    heading.append(back, title);
    const list = element('div', 'slash-list');
    list.id = 'slash-results-' + ++nextPaletteId;
    list.setAttribute('role', 'listbox');
    title.id = list.id + '-title';
    list.setAttribute('aria-labelledby', title.id);
    const empty = element('div', 'slash-empty');
    empty.setAttribute('role', 'status');
    host.append(heading, list, empty);
    host.hidden = true;
    form.classList.add('slash-anchor');
    form.prepend(host);

    const root = { title: 'Commands', items: commands, prefix: '/' };
    const pages = [root];
    let range;
    let ignoredValue;
    let updating = false;
    let index = -1;
    let items = [];
    let painted = '';
    let revision = 0;

    function close() {
      host.hidden = true;
      input.removeAttribute('aria-controls');
      input.removeAttribute('aria-autocomplete');
      input.removeAttribute('aria-activedescendant');
    }

    function reset() {
      close();
      pages.length = 1;
      range = undefined;
      ignoredValue = undefined;
      revision++;
    }

    function dismiss() {
      reset();
      ignoredValue = input.value;
    }

    function select(next, scroll = true) {
      if (index !== next) list.children[index]?.setAttribute('aria-selected', 'false');
      index = next;
      const row = list.children[index];
      if (!row) {
        input.removeAttribute('aria-activedescendant');
        return;
      }
      row.setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', row.id);
      if (scroll) row.scrollIntoView({ block: 'nearest' });
    }

    function resultRow(item, choice) {
      const row = element('div', 'slash-row');
      row.id = list.id + '-' + choice;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', 'false');
      const text = element('span', 'slash-text');
      text.append(element('span', 'slash-label', item.label));
      if (item.detail) text.append(element('span', 'slash-detail', item.detail));
      row.append(icon(item.icon), text);
      if (item.items || item.current) {
        const marker = item.items ? 'chevron-right' : 'check';
        const indicator = icon(marker);
        indicator.classList.add(item.items ? 'slash-next' : 'slash-current');
        row.append(indicator);
      }
      if (item.current) row.setAttribute('aria-label', [item.label, item.detail, 'current selection'].filter(Boolean).join(', '));
      row.addEventListener('pointermove', () => select(choice, false));
      row.addEventListener('click', event => {
        event.stopPropagation();
        void choose(choice);
      });
      return row;
    }

    function refresh() {
      const nextRange = input.selectionStart === input.selectionEnd && commandAt(input.value, input.selectionStart);
      if (!enabled() || document.activeElement !== input || input.readOnly || input.disabled ||
          input.value === ignoredValue || !nextRange) {
        close();
        if (!nextRange) pages.length = 1;
        return;
      }
      if (range?.start !== nextRange.start) pages.length = 1;
      range = nextRange;
      const value = range.command;
      while (pages.length > 1 && !value.startsWith(pages.at(-1).prefix)) pages.pop();
      if (pages.length === 1 && /\s/.test(value)) {
        const name = value.split(' ', 1)[0];
        const parent = root.items()?.find(item => item.items && '/' + item.id === name);
        if (!parent) return close();
        pages.push({ title: parent.title || parent.label, items: parent.items, empty: parent.empty,
          prefix: name + ' ', parentValue: name, parentId: parent.id });
      }
      const page = pages.at(-1);
      const available = page.items();
      if (!available) {
        close();
        return;
      }
      const query = value.slice(page.prefix.length);
      const next = available.filter(item => matches(item, query));
      // Inline paths and ordinary prose must not capture the send shortcut.
      if (range.start && !next.length && page === root) return close();
      const previous = items[index]?.id;
      items = next;
      const signature = JSON.stringify([page.prefix, page.title, page.empty, available.length, query,
        next.map(item => [item.id, item.label, item.detail, item.icon, Boolean(item.items), item.current])]);
      const wasHidden = host.hidden;
      host.hidden = false;
      input.setAttribute('aria-controls', list.id);
      input.setAttribute('aria-autocomplete', 'list');
      if (signature !== painted) {
        painted = signature;
        title.textContent = page.title;
        back.hidden = pages.length === 1;
        list.replaceChildren(...next.map(resultRow));
        empty.hidden = next.length > 0;
        empty.textContent = available.length ? 'No matches' : page.empty || 'No options available';
        const selected = page.query === query ? next.findIndex(item => item.id === previous) : -1;
        select(selected >= 0 ? selected : next.length ? 0 : -1);
      } else {
        select(index, false);
      }
      page.query = query;
      if (wasHidden) onOpen?.();
    }

    function write(value, caret = value.length) {
      updating = true;
      input.value = value;
      input.setSelectionRange(caret, caret);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      updating = false;
    }

    function replaceCommand(text) {
      const before = input.value.slice(0, range.start);
      const after = input.value.slice(range.end);
      write(before + text + after, before.length + text.length);
    }

    function goBack() {
      if (pages.length === 1) return;
      const page = pages.pop();
      replaceCommand(page.parentValue);
      refresh();
      const prior = items.findIndex(item => item.id === page.parentId);
      if (prior >= 0) select(prior);
    }

    async function choose(choice = index) {
      const item = items[choice];
      if (host.hidden || !item) return;
      if (item.items) {
        const prefix = pages.at(-1).prefix + item.id + ' ';
        pages.push({ title: item.title || item.label, items: item.items, empty: item.empty, prefix, parentValue: range.command, parentId: item.id });
        replaceCommand(prefix);
        refresh();
        return;
      }
      if (item.back) {
        goBack();
        return;
      }
      const draft = input.value;
      const { start, end } = range;
      // Remove the single separator typed before the command, preserving
      // line breaks, indentation and the rest of the draft on either side.
      const caret = start && draft[start - 1] === ' ' && (end === draft.length || draft[end] === ' ')
        ? start - 1 : start;
      const remaining = draft.slice(0, caret) + draft.slice(end);
      reset();
      const submittedRevision = revision;
      write(remaining, caret);
      try {
        await item.run();
      } catch (error) {
        if (!input.isConnected || revision !== submittedRevision) return;
        if (input.value === remaining) {
          ignoredValue = draft;
          write(draft, end);
        }
        onError?.(error);
      }
    }

    function handleKey(event) {
      if (host.hidden || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return;
      const page = pages.at(-1);
      const caretAtEnd = input.selectionStart === range.end && input.selectionEnd === range.end;
      if (event.key === 'Escape') {
        if (page !== root) goBack();
        else {
          ignoredValue = input.value;
          close();
        }
      } else if (event.shiftKey) {
        return;
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (items.length) select((index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
      } else if (page !== root && caretAtEnd && range.command === page.prefix && ['ArrowLeft', 'Backspace'].includes(event.key)) {
        goBack();
      } else if (event.key === 'Enter' || event.key === 'Tab' && items.length ||
          event.key === 'ArrowRight' && caretAtEnd && items[index]?.items) {
        if (!event.repeat) void choose();
      } else {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
    }

    form.addEventListener('mousedown', event => {
      if (!host.hidden && event.target.closest('.slash-row, .slash-back, [type="submit"]')) event.preventDefault();
    });
    back.addEventListener('click', goBack);
    input.addEventListener('input', event => {
      if (updating || event.isComposing) return;
      if (input.value !== ignoredValue) ignoredValue = undefined;
      refresh();
    });
    input.addEventListener('selectionchange', () => {
      if (!updating && !host.hidden && (input.selectionStart !== range.end || input.selectionEnd !== range.end)) refresh();
    });
    input.addEventListener('compositionend', refresh);
    input.addEventListener('focus', refresh);
    input.addEventListener('blur', close);
    input.addEventListener('keydown', handleKey, true);
    form.addEventListener('submit', event => {
      if (host.hidden) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void choose();
    }, true);

    return { refresh, reset, dismiss };
  }

  window.convokeSlashCommands = { attach };
})();
