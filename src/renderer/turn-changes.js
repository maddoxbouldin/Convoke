'use strict';

window.convokeTurnChanges = (() => {
  const number = new Intl.NumberFormat();
  let conversation;
  let view;
  let ui;

  function node(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }

  function glyph(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS(svg.namespaceURI, 'use');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  function changesCount(added, removed) {
    const counts = node('span', 'turn-changes-count');
    counts.setAttribute('aria-label', number.format(added) + ' lines added, ' + number.format(removed) + ' lines removed');
    counts.append(node('span', 'turn-changes-added', '+' + number.format(added)),
      node('span', 'turn-changes-removed', '−' + number.format(removed)));
    return counts;
  }

  function fileCount(file) {
    return file.counted !== false && [file.added, file.removed].every(value => Number.isSafeInteger(value) && value >= 0)
      ? changesCount(file.added, file.removed) : null;
  }

  function mount() {
    const workspace = document.getElementById('workspace-panel')?.parentElement;
    if (!workspace) return;
    const panel = node('aside', 'turn-changes-panel');
    panel.hidden = true;
    panel.setAttribute('aria-labelledby', 'turn-changes-title');
    const title = node('h2', 'turn-changes-title', 'Changes');
    title.id = 'turn-changes-title';
    title.tabIndex = -1;
    const summary = node('span', 'turn-changes-summary');
    const header = node('header', 'turn-changes-header');
    const closeButton = node('button', 'icon-button compact');
    closeButton.type = 'button';
    closeButton.title = 'Close changes';
    closeButton.setAttribute('aria-label', closeButton.title);
    closeButton.append(glyph('close'));
    closeButton.addEventListener('click', () => close());
    header.append(glyph('file-plus'), title, summary, closeButton);

    const files = node('nav', 'turn-changes-nav');
    files.setAttribute('aria-label', 'Changed files');
    const filter = node('input', 'turn-changes-filter');
    filter.type = 'search';
    filter.placeholder = 'Filter files';
    filter.setAttribute('aria-label', 'Filter changed files');
    filter.addEventListener('input', () => drawFiles());
    const entries = node('ul', 'turn-changes-files');
    files.append(filter, entries);

    const comparison = node('section', 'turn-changes-comparison');
    comparison.setAttribute('aria-labelledby', 'turn-diff-file-name');
    const details = node('header', 'turn-diff-file-header');
    const output = node('div', 'turn-diff-output');
    output.tabIndex = 0;
    comparison.append(details, output);
    const body = node('div', 'turn-changes-body');
    body.append(files, comparison);
    panel.append(header, body);
    panel.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || (event.target === filter && filter.value)) return;
      event.preventDefault();
      close();
    });
    workspace.append(panel);
    return { panel, title, summary, filter, entries, details, output };
  }

  function drawFiles(focus = false) {
    const query = ui.filter.value.trim().toLowerCase();
    const visible = view.files.filter(file => file.path.toLowerCase().includes(query) || file.from?.toLowerCase().includes(query));
    let current;
    ui.entries.replaceChildren(...visible.map(file => {
      const row = node('li');
      const button = node('button', 'turn-changes-file');
      button.type = 'button';
      button.title = file.from ? file.from + ' → ' + file.path : file.path;
      const match = file.path === view.selectedPath;
      if (match) {
        button.setAttribute('aria-current', 'true');
        current = button;
      }
      button.append(node('span', 'turn-changes-path', file.path));
      const counts = fileCount(file);
      if (counts) button.append(counts);
      button.addEventListener('click', () => {
        if (view.selectedPath === file.path) return;
        view.selectedPath = file.path;
        drawFiles(true);
        drawDiff(file);
      });
      row.append(button);
      return row;
    }));
    if (!visible.length) ui.entries.append(node('li', 'turn-changes-empty', 'No files match the filter.'));
    if (focus) current?.focus({ preventScroll: true });
  }

  function savedPatches(file) {
    const source = Array.isArray(file.patches) && file.patches.length ? file.patches : [file];
    return source.map(item => typeof item === 'string' ? { patch: item } : item ?? {});
  }

  function patchLines(patch) {
    const rows = node('div', 'turn-diff-lines');
    let oldLine;
    let newLine;
    let previousOld = 1;
    let previousNew = 1;
    let changed = false;
    for (const line of patch.replace(/\r\n/g, '\n').split('\n')) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (header) {
        oldLine = Number(header[1]) + (header[2] === '0' ? 1 : 0);
        newLine = Number(header[3]) + (header[4] === '0' ? 1 : 0);
        const gap = Math.min(oldLine - previousOld, newLine - previousNew);
        const separation = node('div', 'turn-diff-hunk', gap > 0
          ? number.format(gap) + ' unchanged ' + (gap === 1 ? 'line' : 'lines') : line);
        separation.title = line;
        rows.append(separation);
      } else if (oldLine !== undefined && [' ', '+', '-'].includes(line[0])) {
        const mark = line[0];
        const row = node('div', 'turn-diff-line');
        if (mark === '+') row.dataset.change = 'added';
        else if (mark === '-') row.dataset.change = 'removed';
        changed ||= mark !== ' ';
        const oldNumber = node('span', 'turn-diff-number', mark === '+' ? '' : oldLine++);
        const newNumber = node('span', 'turn-diff-number', mark === '-' ? '' : newLine++);
        const marker = node('span', 'turn-diff-mark', mark);
        if (mark !== '+') oldNumber.setAttribute('aria-label', 'Old line ' + oldNumber.textContent);
        else oldNumber.setAttribute('aria-hidden', 'true');
        if (mark !== '-') newNumber.setAttribute('aria-label', 'New line ' + newNumber.textContent);
        else newNumber.setAttribute('aria-hidden', 'true');
        if (mark === ' ') marker.setAttribute('aria-hidden', 'true');
        else marker.setAttribute('aria-label', mark === '+' ? 'Added' : 'Removed');
        row.append(oldNumber, newNumber, marker, node('code', '', line.slice(1)));
        rows.append(row);
        previousOld = oldLine;
        previousNew = newLine;
      } else if (oldLine !== undefined && line.startsWith('\\ ')) {
        rows.append(node('div', 'turn-diff-hunk', line.slice(2)));
      }
    }
    return changed ? rows : null;
  }

  function drawDiff(file) {
    const snapshots = savedPatches(file);
    const path = node('h3', 'turn-diff-file-name', file.path);
    path.id = 'turn-diff-file-name';
    path.title = file.path;
    const title = node('div', 'turn-diff-file-label');
    title.append(path);
    if (file.from && file.from !== file.path) title.append(node('div', 'turn-diff-from', 'From ' + file.from));
    ui.details.replaceChildren(title);
    const counts = fileCount(file);
    if (counts) ui.details.append(counts);
    ui.output.setAttribute('aria-label', 'Saved diff for ' + file.path);

    function show(snapshot) {
      const diff = typeof snapshot.patch === 'string' ? patchLines(snapshot.patch) : null;
      if (diff) {
        ui.output.replaceChildren(diff);
        if (snapshot.truncated || (snapshots.length === 1 && file.truncated)) {
          ui.output.append(node('p', 'turn-diff-message', 'The saved diff was truncated.'));
        }
      } else {
        ui.output.replaceChildren(node('p', 'turn-diff-message', snapshot.truncated
          ? 'The saved diff was truncated before any changed text.' : 'No text diff was saved for this edit.'));
      }
      ui.output.scrollTo(0, 0);
    }

    if (snapshots.length > 1) {
      const edits = node('div', 'turn-diff-edits');
      edits.setAttribute('role', 'group');
      edits.setAttribute('aria-label', 'Recorded edits');
      const position = node('span', 'turn-diff-edit-position');
      position.setAttribute('role', 'status');
      const previous = node('button', 'icon-button compact turn-diff-edit-previous');
      const next = node('button', 'icon-button compact');
      let index = Math.max(0, snapshots.findIndex(item => item.patch));
      function refresh() {
        previous.disabled = index === 0;
        next.disabled = index === snapshots.length - 1;
        position.textContent = 'Edit ' + number.format(index + 1) + ' of ' + number.format(snapshots.length);
        show(snapshots[index]);
      }
      for (const [button, label, step, alternate] of [
        [previous, 'Previous edit', -1, next], [next, 'Next edit', 1, previous],
      ]) {
        button.type = 'button';
        button.title = label;
        button.setAttribute('aria-label', label);
        button.append(glyph('chevron-right'));
        button.addEventListener('click', () => {
          index += step;
          const focused = document.activeElement === button;
          refresh();
          if (focused && button.disabled) alternate.focus({ preventScroll: true });
        });
      }
      edits.append(previous, position, next);
      ui.details.append(edits);
      refresh();
    } else show(snapshots[0]);
  }

  function open({ key, files, selectedPath }) {
    if (!files?.length) return;
    ui ??= mount();
    if (!ui) return;
    const file = files.find(item => item.path === selectedPath) ?? files[0];
    const trigger = ui.panel.contains(document.activeElement) ? view?.trigger : document.activeElement;
    if (view?.key !== key) ui.filter.value = '';
    view = { key, files, selectedPath: file.path, trigger };
    ui.filter.hidden = files.length < 4;
    ui.summary.replaceChildren(node('span', '', files.length === 1 ? 'This reply · 1 file' : 'This reply · ' + number.format(files.length) + ' files'));
    if (files.every(file => file.counted !== false && Number.isSafeInteger(file.added) && Number.isSafeInteger(file.removed))) {
      ui.summary.append(changesCount(files.reduce((total, file) => total + file.added, 0),
        files.reduce((total, file) => total + file.removed, 0)));
    }
    ui.panel.hidden = false;
    window.dispatchEvent(new Event('convoke:show-right-panel'));
    drawFiles();
    drawDiff(file);
    ui.title.focus({ preventScroll: true });
    void window.convokeWorkbench?.syncBrowserViewport();
  }

  function close(restoreFocus = true) {
    if (!view) return;
    const { trigger } = view;
    view = undefined;
    ui.panel.hidden = true;
    ui.entries.replaceChildren();
    ui.details.replaceChildren();
    ui.output.replaceChildren();
    if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true });
    void window.convokeWorkbench?.syncBrowserViewport();
  }

  function setConversation(id) {
    if (id === conversation) return;
    conversation = id;
    close(false);
  }

  return { open, setConversation };
})();
