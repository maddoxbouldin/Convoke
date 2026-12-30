'use strict';

window.convokeResponseActivity = (() => {
  const activityTypes = new Set(['command_activity', 'web_search_activity', 'workspace_file', 'browser_opened',
    'mcp_tool_activity', 'computer_activity', 'convoke_chat_message']);
  const chatDeliveryLabels = new Map([
    ['queued', 'Queued a message to '],
    ['steering', 'Requested a steer in '],
    ['steered', 'Sent to '],
    ['replied', 'Received a reply from '],
    ['cancelled', 'Cancelled message to '],
    ['manual', 'Message awaiting Send in '],
    ['unconfirmed', 'Message delivery unconfirmed in '],
    ['not_delivered', 'Could not steer '],
  ]);
  const reasoningTypes = new Set(['reasoning_status', 'reasoning_delta']);
  const commentaryTypes = new Set(['assistant_commentary', 'assistant_commentary_delta']);
  const expanded = new Set();
  const activityOverrides = new Map();
  let disclosureBodyId = 0;
  const loadedIcons = new Map();
  const tokenDisplays = new Map();
  const integer = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
  const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

  function node(tag, classes, text) {
    const result = document.createElement(tag);
    if (classes) result.className = classes;
    if (text != null) result.textContent = text;
    return result;
  }

  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS(svg.namespaceURI, 'use');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  function relevant(run, agentId, type, allAgents = false) {
    return (run?.events ?? []).filter(event => type(event.type) && (event.phase !== 'planning' || reasoningTypes.has(event.type)) &&
      (allAgents || event.agentId === agentId || (agentId == null || agentId === 'lead') && (event.agentId == null || event.agentId === 'lead')));
  }

  function timelineType(type) {
    return interruptsReply(type) || reasoningTypes.has(type) || commentaryTypes.has(type) ||
      ['text_delta', 'provider_call_started', 'provider_call_finished', 'user_question', 'agent_peer_message'].includes(type);
  }

  function interruptsReply(type) {
    return type === 'action_approval' || activityTypes.has(type);
  }

  function signature(run, agentId) {
    return relevant(run, agentId, type => timelineType(type) || type === 'usage');
  }

  function statusOf(event, run) {
    if (event.status !== 'running') return event.status;
    const final = event.callId && run.events.find(item => item.type === 'provider_call_finished' && item.callId === event.callId);
    const agent = run.agents?.find(item => item.id === (event.agentId ?? 'lead'));
    if (final || run.status !== 'running' || ['completed', 'failed', 'cancelled', 'interrupted'].includes(agent?.status)) {
      return final?.status === 'failed' || agent?.status === 'failed' ? 'failed' : 'canceled';
    }
    return 'running';
  }

  function disclosure({ key, label, glyph, body, onOpen }) {
    const details = node('details', 'response-activity-row');
    details.open = expanded.has(key);
    const summary = node('summary', 'response-activity-toggle');
    const text = node('span', 'response-activity-label', label);
    const arrow = icon('chevron-right');
    arrow.classList.add('response-activity-caret');
    if (glyph) summary.append(icon(glyph));
    summary.append(text, arrow);
    details.append(summary);
    let populated = false;
    function populate() {
      if (populated) return;
      populated = true;
      const content = typeof body === 'function' ? body() : body;
      if (content) details.append(content);
    }
    if (typeof body !== 'function' || details.open) populate();
    details.addEventListener('toggle', () => {
      if (!details.isConnected) return;
      if (details.open) {
        expanded.add(key);
        populate();
        onOpen?.();
      } else expanded.delete(key);
    });
    return { details, text };
  }

  function statusLine(state, exitCode, failure) {
    const states = {
      running: ['refresh', 'Running'], succeeded: ['check', 'Success'], failed: ['close', 'Failed'],
      canceled: ['stop', 'Interrupted'],
    };
    const [symbol, label] = states[state] ?? states.canceled;
    const line = node('div', 'response-activity-status');
    line.dataset.state = state;
    line.append(icon(symbol), node('span', '', label));
    if (Number.isInteger(exitCode) && exitCode !== 0) line.append(node('span', 'response-activity-exit', 'Exit code ' + exitCode));
    if (!failure) return line;
    const result = node('div', 'response-activity-result');
    result.append(line, node('pre', 'response-activity-error', failure));
    return result;
  }

  function commandRow(run, key, event, nested = false) {
    const state = statusOf(event, run);
    const base = nested ? 'Command' : state === 'running' ? 'Running a command' : 'Ran a command';
    const command = typeof event.command === 'string' ? event.command : '';
    const glyph = /^\s*(?:git|gh)\s/i.test(command) ? 'branch' : 'terminal';
    const body = node('div', 'response-activity-body');
    if (command) body.append(node('pre', 'response-command', command));
    body.append(statusLine(state, event.exitCode, event.error));
    if (event.lastLine && event.lastLine !== event.error) {
      const output = node('div', 'response-command-result');
      output.append(node('div', 'response-command-output-label', 'Output'), node('pre', 'response-command-output', event.lastLine));
      body.append(output);
    }
    if (!nested) return disclosure({ key, label: base, glyph, body }).details;
    const { details, text } = disclosure({ key, label: command.trim().split(/\r?\n/, 1)[0] || base, glyph, body });
    if (command) text.title = command;
    return details;
  }

  function screenshotRow(key, event, label) {
    const body = node('div', 'response-activity-body');
    const notice = node('p', '', 'Loading screenshot…');
    notice.setAttribute('role', 'status');
    body.append(notice);
    let loading = false;
    async function show() {
      if (loading) return;
      loading = true;
      const source = await window.convoke?.activityScreenshot?.({ id: event.screenshotId }).catch(() => null);
      if (!body.isConnected) return;
      if (!source) {
        notice.textContent = 'This screenshot is no longer available.';
        return;
      }
      const preview = node('button', 'response-screenshot-preview');
      preview.type = 'button';
      preview.setAttribute('aria-label', 'Open screenshot at full size');
      preview.setAttribute('aria-haspopup', 'dialog');
      const image = node('img', '');
      image.alt = 'Desktop screenshot sent to the model';
      image.src = source;
      preview.append(image);
      preview.addEventListener('click', () => window.convokeImageViewer.open({
        groups: [{ images: [{ src: source, name: 'Desktop screenshot' }] }], trigger: preview,
      }));
      body.replaceChildren(preview);
    }
    return disclosure({ key, label, glyph: 'computer', body, onOpen: show }).details;
  }

  function asSource(entry) {
    try {
      const url = new URL(entry.url);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
      return { ...entry, url: url.href, hostname: url.hostname };
    } catch { return null; }
  }

  function sourceIcon(target, host) {
    if (!window.convoke?.siteIcon) return;
    if (!loadedIcons.has(host)) {
      if (loadedIcons.size >= 150) loadedIcons.delete(loadedIcons.keys().next().value);
      loadedIcons.set(host, window.convoke.siteIcon({ hostname: host }).catch(() => null));
    }
    void loadedIcons.get(host).then(data => {
      if (!data || !target.isConnected || target.firstElementChild) return;
      const image = node('img', '');
      image.alt = '';
      const fallback = target.textContent;
      image.addEventListener('error', () => { target.textContent = fallback; }, { once: true });
      image.src = data;
      target.replaceChildren(image);
    });
  }

  function searchRow(run, key, event, openSource, label) {
    const state = statusOf(event, run);
    const body = node('div', 'response-activity-body');
    const requests = [];
    if (event.query) body.append(node('p', 'response-search-query', event.query));
    const list = node('ul', 'response-source-list');
    for (const source of (event.sources ?? []).map(asSource).filter(Boolean)) {
      const item = node('li');
      const link = node('a', 'response-source');
      link.href = source.url;
      link.rel = 'noreferrer';
      const logo = node('span', 'response-source-logo', source.hostname.replace(/^www\./, '').slice(0, 1).toUpperCase());
      logo.setAttribute('aria-hidden', 'true');
      const text = node('span', 'response-source-text');
      text.append(node('span', 'response-source-title', source.title || source.hostname), node('span', 'response-source-url', source.url));
      link.append(logo, text);
      if (openSource) link.addEventListener('click', event => { event.preventDefault(); openSource(source.url); });
      item.append(link);
      list.append(item);
      requests.push([logo, source.hostname]);
    }
    if (list.childElementCount) body.append(list);
    else if (state === 'succeeded') body.append(node('p', '', 'No sources returned.'));
    if (state !== 'succeeded') body.append(statusLine(state, null, state === 'failed' ? event.text : undefined));
    return disclosure({ key, label: label || (state === 'running' ? 'Searching the web' : 'Searched the web'), glyph: 'globe', body,
      onOpen: () => { for (const [logo, host] of requests) sourceIcon(logo, host); },
    }).details;
  }

  const fileVerbs = {
    created: ['Created', 'file-plus'], edited: ['Edited', 'pencil'], deleted: ['Deleted', 'trash'],
      renamed: ['Renamed', 'fork'], read: ['Read', 'file'],
  };

  function observedFile(file) {
    return file && Object.hasOwn(fileVerbs, file.action) && typeof file.path === 'string' && file.path.length > 0;
  }

  function fileName(path) {
    return path.split(/[\\/]/).filter(Boolean).at(-1) || path;
  }

  function fileDiff(file) {
    const lines = file.patch.replace(/\r\n/g, '\n').split('\n');
    const firstHunk = lines.findIndex(line => line.startsWith('@@ '));
    if (firstHunk === -1) return null;
    if (lines.at(-1) === '') lines.pop();
    const hunkLines = lines.slice(firstHunk);
    if (!hunkLines.some(line => line.startsWith('+') || line.startsWith('-'))) return null;
    const pre = node('pre', 'response-file-diff');
    pre.tabIndex = 0;
    pre.setAttribute('aria-label', 'Diff for ' + file.path);
    const code = node('code');
    for (const line of hunkLines) {
      const type = { '+': 'added', '-': 'removed', '@': 'hunk', '\\': 'hunk' }[line[0]];
      code.append(node('span', type ? 'response-diff-' + type : '', line), '\n');
    }
    pre.append(code);
    return pre;
  }

  function fileRows(key, files) {
    const groups = new Map();
    for (const file of files) {
      if (!observedFile(file)) continue;
      const kind = file.kind === 'directory' ? 'directory' : 'file';
      const group = file.action + '/' + kind;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(file);
    }
    return [...groups].map(([group, entries]) => {
      const [action, kind] = group.split('/');
      const [verb, fileGlyph] = fileVerbs[action];
      const glyph = kind === 'directory' ? (action === 'created' ? 'folder-plus' : 'folder') : fileGlyph;
      const noun = kind === 'directory' ? 'folder' : 'file';
      const names = entries.length > 1 ? `${integer.format(entries.length)} ${noun}s` : fileName(entries[0].path);
      const body = node('div', 'response-activity-body');
      const list = node('ul', 'response-file-list');
      const previews = [];
      for (const file of entries) {
        const path = file.from ? `${file.from} → ${file.path}` : file.path;
        const item = node('li', 'response-file-list-item');
        item.append(icon(glyph), node('span', '', path));
        if (kind === 'file' && (typeof file.patch === 'string' && file.patch || file.truncated === true)) previews.push([item, file]);
        list.append(item);
      }
      function showPreviews() {
        for (const [item, file] of previews) {
          const diff = typeof file.patch === 'string' ? fileDiff(file) : null;
          if (diff) item.append(diff);
          if (file.truncated === true) {
            item.append(node('p', 'response-diff-truncated', diff ? 'Diff preview truncated' : 'Diff preview limit reached'));
          }
        }
        previews.length = 0;
      }
      body.append(list);
      const { details } = disclosure({ key: key + '/' + group, label: `${verb} ${names}`,
        glyph, body, onOpen: showPreviews });
      details.classList.add('response-activity-group');
      if (details.open) showPreviews();
      return details;
    });
  }

  // Claude's Read and Codex's image view both open a picture for the model.
  function viewedPicture(event) {
    return event.kind !== 'directory' && ['Read', 'view_image'].includes(event.tool) && /\.(?:png|jpe?g|gif|webp)$/i.test(event.path);
  }

  // Built previews are reused, so a redraw during a live turn does not reload them.
  const viewedPreviews = new Map();

  function viewedPreview(run, { file, agentId, key }) {
    const id = JSON.stringify([run.id, key, file.path]);
    let preview = viewedPreviews.get(id);
    if (preview) return preview;
    const name = fileName(file.path);
    preview = { element: node('figure', 'response-viewed-image') };
    let request;
    const resolve = () => request ??= Promise.resolve()
      .then(() => window.convoke?.replyMedia?.({ runId: run.id, agentId, reference: file.path, viewed: true }))
      .catch(() => null).then(item => {
        if (!item) request = null;
        return item?.url;
      });
    preview.photo = { name, load: resolve };
    let loading = false;
    preview.show = async () => {
      if (loading) return;
      loading = true;
      const notice = node('p', '', 'Loading picture…');
      notice.setAttribute('role', 'status');
      preview.element.replaceChildren(notice);
      const source = await resolve();
      if (!source) {
        loading = false;
        notice.textContent = 'This picture is no longer available.';
        return;
      }
      const button = node('button', 'response-screenshot-preview');
      button.type = 'button';
      button.title = file.path;
      button.setAttribute('aria-label', 'View ' + name);
      button.setAttribute('aria-haspopup', 'dialog');
      const image = node('img', '');
      image.alt = name;
      image.src = source;
      image.addEventListener('error', () => {
        loading = false;
        request = null;
        notice.textContent = 'This picture is no longer available.';
        preview.element.replaceChildren(notice);
      }, { once: true });
      button.append(image);
      button.addEventListener('click', () => window.convokeReplyMedia?.open({ tile: button, photo: preview.photo }));
      preview.element.replaceChildren(button, node('figcaption', '', file.path));
    };
    viewedPreviews.set(id, preview);
    if (viewedPreviews.size > 64) viewedPreviews.delete(viewedPreviews.keys().next().value);
    return preview;
  }

  function viewedRow(run, key, rows) {
    const label = 'Viewed ' + (rows.length > 1 ? integer.format(rows.length) + ' images' : fileName(rows[0].file.path));
    let previews;
    const load = () => previews ??= rows.map(row => viewedPreview(run, row));
    function body() {
      const content = node('div', 'response-activity-body');
      for (const preview of load()) {
        content.append(preview.element);
        void preview.show();
      }
      return content;
    }
    const { details } = disclosure({ key, label, glyph: 'image', body });
    // The viewer steps through these with the pictures in replies. A preview is
    // only asked for once the viewer or this row actually shows it.
    window.convokeReplyMedia?.register(details, rows.map(row => ({ name: fileName(row.file.path),
      load: () => viewedPreview(run, row).photo.load() })));
    return details;
  }

  function recordFileChanges(changed, files) {
    for (const [order, file] of files.entries()) {
      if (!observedFile(file) || file.kind === 'directory' || file.action === 'read') continue;
      const change = changed.get(file.path) ?? { path: file.path, added: 0, removed: 0, counted: true, patches: [] };
      if (file.action === 'renamed' && file.from !== file.path) {
        const earlier = changed.get(file.from);
        change.from = earlier?.from || file.from;
        if (earlier) {
          change.added += earlier.added;
          change.removed += earlier.removed;
          change.counted &&= earlier.counted;
          change.truncated ||= earlier.truncated;
          change.patches.push(...earlier.patches);
          change.patches.sort((a, b) => a.order - b.order);
          changed.delete(file.from);
        }
      }
      if (Number.isSafeInteger(file.added) && file.added >= 0 && Number.isSafeInteger(file.removed) && file.removed >= 0) {
        change.added += file.added;
        change.removed += file.removed;
        change.counted &&= Number.isSafeInteger(change.added + change.removed);
      } else change.counted = false;
      if (file.truncated === true) change.truncated = true;
      change.patches.push({ patch: file.patch, truncated: file.truncated === true, order });
      changed.set(file.path, change);
    }
  }

  function fileCounts(added, removed) {
    const counts = node('span', 'response-file-counts');
    counts.title = `${integer.format(added)} lines added, ${integer.format(removed)} lines removed`;
    counts.append(node('span', 'response-file-count-added', '+' + integer.format(added)),
      node('span', 'response-file-count-removed', '-' + integer.format(removed)));
    return counts;
  }

  function changedFiles(run, agentId, allAgentChanges) {
    const commands = new Map();
    for (const [index, event] of relevant(run, agentId, type => type === 'command_activity', allAgentChanges).entries()) {
      const id = JSON.stringify([event.agentId ?? 'lead', event.callId ?? event.phase, event.commandId ?? index]);
      commands.set(id, event);
    }
    const changed = new Map();
    recordFileChanges(changed, [...commands.values()].flatMap(event => Array.isArray(event.files) ? event.files : []));
    const churn = file => file.counted ? file.added + file.removed : -1;
    return [...changed.values()].sort((a, b) => churn(b) - churn(a) || a.path.localeCompare(b.path));
  }

  function fileSummary(key, run, agentId, allAgentChanges) {
    const files = changedFiles(run, agentId, allAgentChanges);
    if (!files.length) return null;
    // An older turn arrives without its diffs, so fetch them before showing any.
    async function openChanges(selectedPath) {
      let shown = files;
      if (run.activityDeferred) {
        const full = await window.convoke.loadRunActivity(run.activityDeferred).catch(() => null);
        if (full) shown = changedFiles(full, agentId, allAgentChanges);
      }
      window.convokeTurnChanges?.open({ key, files: shown, selectedPath });
    }
    const footer = node('section', 'response-file-summary');
    footer.setAttribute('aria-label', 'Changed files');
    const header = node('div', 'response-file-summary-header');
    const mark = node('span', 'response-file-summary-mark');
    mark.append(icon('file'));
    const overview = node('div', 'response-file-summary-overview');
    overview.append(node('p', 'response-file-summary-heading', files.length === 1 ? '1 file changed' : `${integer.format(files.length)} files changed`));
    const known = files.filter(file => file.counted);
    if (known.length) {
      const totals = fileCounts(known.reduce((sum, file) => sum + file.added, 0), known.reduce((sum, file) => sum + file.removed, 0));
      if (known.length !== files.length) totals.title += ' across files with recorded counts';
      overview.append(totals);
    }
    const view = node('button', 'outline-button response-file-summary-view', 'View changes');
    view.type = 'button';
    view.addEventListener('click', () => openChanges());
    header.append(mark, overview, view);
    footer.append(header);
    function list(entries) {
      const items = node('ul', 'response-file-summary-list');
      for (const file of entries) {
        const item = node('li', 'response-file-summary-item');
        const row = node('button', 'response-file-summary-row');
        row.type = 'button';
        row.title = file.from ? `${file.from} → ${file.path}` : file.path;
        row.addEventListener('click', () => openChanges(file.path));
        const basename = fileName(file.path);
        const display = node('span', 'response-file-summary-path');
        display.append(node('span', 'response-file-summary-directory', file.path.slice(0, -basename.length)),
          node('span', 'response-file-summary-name', basename));
        row.append(display);
        if (file.counted) {
          row.append(fileCounts(file.added, file.removed));
        } else row.append(node('span', 'response-file-counts response-file-counts-unknown', 'Counts unavailable'));
        item.append(row);
        items.append(item);
      }
      return items;
    }
    footer.append(list(files.slice(0, 3)));
    if (files.length > 3) {
      // A turn can change hundreds of files. Their rows are built when asked for,
      // so they do not add to the cost of every later layout.
      const more = list([]);
      let built = false;
      const fill = () => {
        if (built) return;
        built = true;
        more.append(...list(files.slice(3)).children);
      };
      const count = files.length - 3;
      const toggle = activityToggle({ key: key + '/changed-files', label: `Show ${integer.format(count)} more ${count === 1 ? 'file' : 'files'}`,
        expandedLabel: 'Show fewer files',
        live: false, defaultOpen: false, body: more });
      toggle.classList.add('response-file-summary-more');
      if (more.hidden) toggle.addEventListener('click', fill);
      else fill();
      footer.append(more, toggle);
    }
    return footer;
  }

  function timestamp(value) {
    const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  function workLabel(elapsed, live = false) {
    if (elapsed == null) return 'Activity';
    return (live ? 'Working for ' : 'Worked for ') + durationLabel(elapsed);
  }

  function durationLabel(elapsed) {
    const seconds = Math.floor(elapsed / 1000);
    if (!seconds) return '<1s';
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    return (hours ? hours + 'h ' : '') + (hours || minutes ? minutes + 'm ' : '') + seconds % 60 + 's';
  }

  function correctCommentary(section, text) {
    const previous = section.text;
    let start = 0;
    while (start < previous.length && previous[start] === text[start]) start++;
    let previousEnd = previous.length;
    let nextEnd = text.length;
    while (previousEnd > start && nextEnd > start && previous[previousEnd - 1] === text[nextEnd - 1]) {
      previousEnd--;
      nextEnd--;
    }
    // Preserve the unchanged portions before and after actions between commentary fragments.
    let replacement = text.slice(start, nextEnd);
    let offset = 0;
    for (const row of section.rows) {
      const end = offset + row.text.length;
      if (end >= start && offset <= previousEnd) {
        row.text = row.text.slice(0, Math.max(0, start - offset)) + replacement + row.text.slice(previousEnd - offset);
        replacement = '';
      }
      offset = end;
    }
    section.text = text;
  }

  function timelineEntries(run, agentId, steers) {
    if (!steers.length) return relevant(run, agentId, timelineType);
    const isReceipt = type => type === 'user_steer_pending' || type === 'user_steered';
    const entries = relevant(run, agentId, type => timelineType(type) || isReceipt(type));
    const receipts = new Map();
    const anchors = new Map();
    for (const event of entries) {
      if (event.type === 'user_steered') receipts.set(event.messageId, event);
      if (event.type === 'user_steer_pending' || event.type === 'user_steered' && event.questionId) anchors.set(event.messageId, event);
    }
    const located = new Map();
    const notes = [];
    for (const message of steers) {
      const receipt = receipts.get(message.id);
      const at = message.createdAt ?? receipt?.at;
      const note = { type: 'user_steered', message, at, time: timestamp(at) ?? Infinity };
      const anchor = anchors.get(message.id) ?? (receipt?.at && at === receipt.at ? receipt : null);
      if (anchor) located.set(anchor, note);
      else notes.push(note);
    }
    notes.sort((left, right) => left.time - right.time);
    const merged = [];
    let next = 0;
    for (const event of entries) {
      const time = timestamp(event.at);
      while (next < notes.length && notes[next].time < time) merged.push(notes[next++]);
      const note = located.get(event);
      if (note) merged.push(note);
      else if (!isReceipt(event.type)) merged.push(event);
    }
    return merged.concat(notes.slice(next));
  }

  function timeline(run, agentId, steers = []) {
    const rows = [];
    const actions = new Map();
    const reasoning = new Map();
    const commentary = new Map();
    const entries = timelineEntries(run, agentId, steers);
    const agentProvider = run?.agents?.find(agent => agent.id === (agentId ?? 'lead'))?.provider ??
      ((!agentId || agentId === 'lead') ? run?.model?.provider : undefined);
    let currentProvider;
    let currentCall;
    let legacyReasoning;
    let activeReasoning;
    let replyInterrupted = false;
    function finishReasoning(section, at) {
      if (!section || section.finished) return;
      section.finished = true;
      const endedAt = timestamp(at);
      if (section.startedAt !== undefined && endedAt >= section.startedAt) section.elapsed = endedAt - section.startedAt;
    }
    for (const [index, event] of entries.entries()) {
      const call = event.callId ?? currentCall ?? event.phase ?? '';
      const previous = rows.at(-1);
      if (interruptsReply(event.type)) replyInterrupted = true;
      if (reasoningTypes.has(event.type)) {
        const id = event.sectionId == null ? legacyReasoning : JSON.stringify([call, event.sectionId]);
        let section = reasoning.get(id);
        if (event.status === 'completed') {
          finishReasoning(section, event.at);
          if (section === activeReasoning) activeReasoning = null;
          if (id === legacyReasoning) legacyReasoning = null;
          continue;
        }
        if (!section) {
          finishReasoning(activeReasoning, event.at);
          section = { id: id ?? 'legacy/' + index, startedAt: timestamp(event.at), finished: false, hasText: false,
            codex: (event.provider ?? currentProvider ?? agentProvider) === 'codex' };
          activeReasoning = section;
          reasoning.set(id ?? 'legacy/' + index, section);
          legacyReasoning = event.sectionId == null ? id ?? 'legacy/' + index : null;
        }
        // A final Codex snapshot can fill in a step after a tool has started.
        // Keep the original disclosure in place and preserve its open state.
        let row = section.rowIndex != null ? rows[section.rowIndex] : previous;
        if (row?.section !== section) {
          row = { key: 'reasoning/' + index, type: 'reasoning', call, section, parts: [] };
          if (section.codex) section.rowIndex = rows.length;
          rows.push(row);
        }
        if (event.type === 'reasoning_delta') {
          // Keep references only. Collapsed history never assembles or formats summaries.
          row.parts.push(event);
          section.hasText = true;
        }
        continue;
      }
      if (event.type === 'agent_peer_message') {
        if (agentId && agentId !== 'lead' && (event.direction === 'sent' || event.direction === 'received') &&
            typeof event.text === 'string' && event.text.trim()) {
          rows.push({ key: 'peer/' + (event.id ?? index), type: 'peer', event });
        }
        continue;
      }
      finishReasoning(activeReasoning, event.at);
      if (activeReasoning && event.type === 'user_steered') reasoning.delete(activeReasoning.id);
      activeReasoning = null;
      legacyReasoning = null;
      if (event.type === 'provider_call_started') {
        currentProvider = event.provider;
        currentCall = event.callId ?? 'legacy-call/' + index;
      } else if (event.type === 'provider_call_finished') {
        if (event.callId === currentCall || event.callId == null) currentProvider = currentCall = null;
      } else if (event.type === 'user_steered') {
        rows.push({ key: 'steer/' + event.message.id, type: 'steer', message: event.message });
      } else if (event.type === 'user_question' && event.question?.prompt) {
        rows.push({ key: 'question/' + event.question.id, type: 'question', question: event.question });
      } else if (event.type === 'text_delta' && event.text) {
        if (!replyInterrupted && previous?.type === 'reply' && previous.call === call && previous.sectionId === event.sectionId) {
          previous.text += event.text;
        } else {
          rows.push({ key: 'reply/' + index, type: 'reply', call, sectionId: event.sectionId, text: event.text });
        }
        replyInterrupted = false;
      } else if (commentaryTypes.has(event.type) && event.text) {
        const id = JSON.stringify([call, event.sectionId ?? index]);
        if (!commentary.has(id)) commentary.set(id, { text: '', rows: [] });
        const section = commentary.get(id);
        let delta = event.text;
        if (event.type === 'assistant_commentary') {
          if (!event.text.startsWith(section.text)) {
            correctCommentary(section, event.text);
            continue;
          }
          delta = event.text.slice(section.text.length);
        }
        if (!delta) continue;
        const row = previous === section.rows.at(-1) && previous ? previous : { key: 'commentary/' + index, type: 'commentary', call, text: '' };
        if (row !== previous) {
          rows.push(row);
          section.rows.push(row);
        }
        row.text += delta;
        section.text += delta;
      } else if (event.type === 'workspace_file' && event.path) {
        rows.push({ key: 'read/' + index, type: 'read', call, file: { action: 'read', path: event.path, kind: event.kind },
          ...(viewedPicture(event) && { viewed: true, agentId: event.agentId }) });
      } else if (activityTypes.has(event.type) && event.type !== 'workspace_file' &&
          (event.type !== 'browser_opened' || event.url) && (event.type !== 'computer_activity' || event.title)) {
        const eventId = event.commandId ?? event.searchId ?? event.activityId ?? event.id ??
          (event.type === 'convoke_chat_message' ? event.messageId : undefined) ?? index;
        const id = event.type + '/' + JSON.stringify([call, eventId]);
        const row = actions.get(id);
        if (row) row.event = { ...row.event, ...event };
        else {
          const next = { key: id, type: event.type, call, event };
          actions.set(id, next);
          rows.push(next);
        }
      }
    }
    if (run?.status !== 'running') finishReasoning(activeReasoning, run?.finishedAt);
    // Capture neighbors before archiving removes replies and groups tools.
    // Never cross a steer, another agent's call, or a different thought.
    const visibleRows = rows.filter((row, i) => {
      if (row.type !== 'reasoning') return row.type !== 'commentary' && row.type !== 'reply' || row.text.trim();
      if (row.section.codex && !row.parts.length) {
        for (const offset of [1, -1]) {
          const neighbor = rows[i + offset];
          if (neighbor?.call !== row.call || !(neighbor.event || neighbor.file || neighbor.type === 'commentary')) continue;
          row.context = neighbor;
          row.before = offset < 0;
          break;
        }
      }
      return row.parts.length || !row.section.hasText;
    });
    const worker = agentId != null && agentId !== 'lead';
    const firstCall = entries.find(event => event.type === 'provider_call_started');
    const lastCall = entries.findLast(event => event.type === 'provider_call_finished');
    const finalEvent = entries.at(-1);
    const startedAt = (worker ? timestamp(firstCall?.at) : timestamp(run?.createdAt)) ??
      timestamp(firstCall?.at ?? entries[0]?.at) ?? timestamp(run?.createdAt);
    const endedAt = (worker ? timestamp(lastCall?.at) : timestamp(run?.finishedAt)) ??
      timestamp(finalEvent?.updatedAt ?? finalEvent?.at) ?? timestamp(run?.finishedAt);
    const elapsed = startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt ? endedAt - startedAt : null;
    return { rows: visibleRows, elapsed };
  }

  function completedAnswer(run, agentId, text) {
    if (!text?.includes('\n\n')) return text;
    const provider = run?.agents?.find(agent => agent.id === agentId)?.provider ?? run?.model?.provider;
    if (provider !== 'codex' && provider !== 'ollama') return text;
    // Older adapters saved a blank-line join of replies from before and after tools.
    // Only separate them if the recorded stream exactly reconstructs that saved text.
    const segments = [];
    let split = true;
    for (const event of relevant(run, agentId, type => type === 'text_delta' || interruptsReply(type))) {
      if (event.type !== 'text_delta') {
        split = true;
      } else if (event.text) {
        if (event.sectionId != null) return text;
        if (split) segments.push(event.text);
        else segments[segments.length - 1] += event.text;
        split = false;
      }
    }
    const replies = segments.map(segment => segment.trim()).filter(Boolean);
    return replies.length > 1 && replies.join('\n\n') === text.trim() ? replies.at(-1) : text;
  }

  function reconcileLiveReply(rows, text) {
    let remainder = text ?? '';
    if (!remainder.trim()) return '';
    for (const row of rows) {
      if (row.type !== 'reply') continue;
      if (row === rows.at(-1)) {
        row.text = remainder;
        return '';
      }
      const streamed = row.text.trim();
      const canonical = remainder.trimStart();
      if (canonical.startsWith(streamed)) remainder = canonical.slice(streamed.length);
      else row.type = 'commentary';
    }
    return remainder;
  }

  function archiveRows(rows, text) {
    let remaining = text?.trim() || '';
    const lastReply = rows.findLast(row => row.type === 'reply');
    return rows.filter(row => {
      if (row.type !== 'reply') return true;
      const streamed = row.text.trim();
      if (remaining.startsWith(streamed)) {
        remaining = remaining.slice(streamed.length).trimStart();
        return false;
      }
      // A terminal stream is the answer even if the provider revised it when saving.
      if (row === lastReply && (row === rows.at(-1) || remaining && streamed.startsWith(remaining))) return false;
      row.type = 'commentary';
      return true;
    });
  }

  function activityToggle({ key, label, expandedLabel = label, live, defaultOpen, body }) {
    const toggle = node('button', 'response-activity-toggle response-activity-button');
    toggle.type = 'button';
    body.id = 'response-activity-body-' + ++disclosureBodyId;
    toggle.setAttribute('aria-controls', body.id);
    const arrow = icon('chevron-right');
    arrow.classList.add('response-activity-caret');
    const text = node('span', 'response-activity-label');
    toggle.append(text, arrow);

    const override = activityOverrides.get(key);
    if (override && override.live !== live) activityOverrides.delete(key);
    function setExpanded(open) {
      body.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      text.textContent = open ? expandedLabel : label;
    }
    setExpanded(activityOverrides.get(key)?.open ?? defaultOpen);
    toggle.addEventListener('click', () => {
      const open = body.hidden;
      if (open === defaultOpen) activityOverrides.delete(key);
      else activityOverrides.set(key, { live, open });
      setExpanded(open);
    });
    return toggle;
  }

  function readableReasoning(value) {
    const text = value?.trim();
    return text && !/^[*_\x60\s]*(?:thinking|reasoning)[.*_\x60…\s]*$/i.test(text) ? text : '';
  }

  function reasoningRow(key, row, live, formatMarkup) {
    const { finished, elapsed } = row.section;
    const thinking = live && !finished;
    const completedLabel = elapsed >= 1000 ? 'Thought for ' + durationLabel(elapsed) : 'Thought';
    const label = thinking ? 'Thinking' : completedLabel;
    if (!row.parts.length && !row.section.codex) {
      const text = node('p', 'response-thinking-label', label);
      if (thinking) {
        text.dataset.active = '';
        text.setAttribute('role', 'status');
      }
      return text;
    }
    const { details, text } = disclosure({
      key, label, glyph: 'brain',
      body() {
        const summary = readableReasoning(row.parts.map(part => part.text).join(''));
        if (summary) return formatMarkup(summary);
        if (row.section.codex) return codexStepDetails(row, thinking);
      },
    });
    details.classList.add('response-reasoning');
    if (thinking) {
      details.dataset.thinking = 'true';
      text.classList.add('response-thinking-label');
      text.dataset.active = '';
      text.setAttribute('role', 'status');
    }
    return details;
  }

  function codexStepDetails(row, thinking) {
    const body = node('div', 'response-activity-body');
    const { context, before } = row;
    const event = context?.event;
    const description = context?.text || context?.file?.path || event?.command || event?.tool ||
      event?.query || event?.url || event?.title || event?.conversationTitle;
    if (typeof description === 'string' && description.trim()) {
      const label = context.type === 'commentary' ? 'Codex progress update' : before ? 'Previous activity' : 'Next activity';
      body.append(node('strong', '', label), node(event?.command ? 'code' : 'span', '', description));
    } else {
      body.append(node('span', '', thinking ? 'Waiting for a Codex summary…' : 'Codex didn’t send a summary for this step.'));
    }
    return body;
  }

  function activityGroup(key, label, glyph, children) {
    function body() {
      const branch = node('div', 'response-activity-branch');
      branch.append(...children());
      return branch;
    }
    const { details } = disclosure({ key, label, glyph, body });
    details.classList.add('response-activity-group');
    return details;
  }

  function toolRow(run, rowKey, event, { openSource, makeChatLink }) {
    if (event.type === 'web_search_activity') return searchRow(run, rowKey, event, openSource);
    if (event.type === 'browser_opened') {
      return searchRow(run, rowKey, { status: 'succeeded', sources: [{ url: event.url }] }, openSource, 'Opened a website');
    }
    const body = node('div', 'response-activity-body');
    if (event.type === 'convoke_chat_message') {
      const destination = event.conversationTitle || 'another chat';
      const label = (chatDeliveryLabels.get(event.status) ?? 'Sent a message to ') + destination;
      const link = makeChatLink?.({ id: event.conversationId, agentId: event.recipientAgentId, messageId: event.messageId },
        'Open chat', 'Open ' + destination);
      body.append(link ?? node('p', '', 'Chat unavailable'));
      const { details, text } = disclosure({ key: rowKey, label, glyph: 'chat', body });
      text.title = label;
      return details;
    }
    const status = statusOf(event, run);
    if (event.type === 'mcp_tool_activity') {
      if (event.server) body.append(node('p', '', event.server));
      body.append(statusLine(status, null, event.error));
      const label = event.listing ? 'Checked MCP tools' : (status === 'running' ? 'Using ' : 'Used ') + (event.tool || 'an MCP tool');
      return disclosure({ key: rowKey, label, glyph: 'plug', body }).details;
    }
    const detail = event.displayName || event.app;
    const label = detail ? event.title + ' · ' + detail : event.title;
    if (event.screenshotId) return screenshotRow(rowKey, event, label);
    if (status) body.append(statusLine(status, null, event.error));
    if (event.verifiedPosition) {
      const { x, y } = event.verifiedPosition;
      if (Number.isFinite(x) && Number.isFinite(y)) body.append(node('p', '', 'Pointer at ' + x + ', ' + y));
    }
    if (body.childElementCount) return disclosure({ key: rowKey, label, glyph: 'computer', body }).details;
    const row = node('div', 'response-activity-row');
    const entry = node('span', 'response-activity-toggle');
    entry.append(icon('computer'), node('span', 'response-activity-label', label));
    row.append(entry);
    return row;
  }

  const toolGroups = {
    web_search_activity: ['Searched the web', 'globe'],
    browser_opened: ['Opened websites', 'globe'],
    mcp_tool_activity: ['Used MCP tools', 'plug'],
    computer_activity: ['Used the computer', 'computer'],
    convoke_chat_message: ['Cross-chat messages', 'chat'],
  };

  function drawActivityRows(box, rows, { run, key, live, formatMarkup, openSource, makeChatLink }) {
    let offset = 0;
    while (offset < rows.length) {
      const row = rows[offset];
      const rowKey = key + '/' + row.key;
      const type = row.type;
      let boundary = offset + 1;
      if (type === 'reasoning') {
        box.append(reasoningRow(rowKey, row, live, formatMarkup));
      } else {
        while (rows[boundary]?.type === type) boundary++;
        const events = rows.slice(offset, boundary);
        if (type === 'read') {
          const files = new Map(events.filter(item => !item.viewed).map(item => [item.file.path, item.file]));
          box.append(...fileRows(rowKey, [...files.values()]));
          const pictures = new Map(events.filter(item => item.viewed).map(item => [item.file.path, item]));
          if (pictures.size) box.append(viewedRow(run, rowKey + '/viewed', [...pictures.values()]));
        } else if (type === 'command_activity') {
          if (events.length === 1) box.append(commandRow(run, rowKey, row.event));
          else {
            const running = events.some(item => statusOf(item.event, run) === 'running');
            const commands = () => events.map(item => commandRow(run, key + '/' + item.key, item.event, true));
            box.append(activityGroup(rowKey + '/commands', running ? 'Running commands' : 'Ran commands', 'terminal', commands));
          }
          const files = events.flatMap(item => Array.isArray(item.event.files) ? item.event.files : []);
          box.append(...fileRows(rowKey, files));
        } else if (events.length === 1) {
          box.append(toolRow(run, rowKey, row.event, { openSource, makeChatLink }));
        } else {
          const [label, glyph] = toolGroups[type];
          const children = () => events.map(item => toolRow(run, key + '/' + item.key, item.event, { openSource, makeChatLink }));
          box.append(activityGroup(rowKey + '/tools', label, glyph, children));
        }
      }
      offset = boundary;
    }
  }

  function peerMessage({ direction, peerLabel, text }) {
    const row = node('div', 'response-peer-message');
    const heading = node('p', 'response-peer-message-heading');
    const label = (direction === 'sent' ? 'Message to ' : 'Message from ') + (peerLabel || 'another agent');
    heading.append(icon('chat'), node('span', '', label));
    row.append(heading, node('p', 'response-peer-message-text', text));
    return row;
  }

  function claudeSummary(row) {
    const part = row.parts[0];
    if (part?.provider !== 'claude' || part.phase === 'planning' || part.phase === 'review') return '';
    // Before displaySummary was recorded, the Claude display feed used
    // [messageId, blockIndex] or [messageId, uuid, index, "thinking"].
    if (part.displaySummary !== true) {
      if (part.displaySummary != null || typeof part.sectionId !== 'string' || !part.sectionId.startsWith('["')) return '';
      let id;
      try { id = JSON.parse(part.sectionId); } catch { return ''; }
      if (!(id.length === 2 && Number.isInteger(id[1]) ||
          id.length === 4 && Number.isInteger(id[2]) && id[3] === 'thinking')) return '';
    }
    return readableReasoning(row.parts.map(fragment => fragment.text).join(''));
  }

  // Claude can mix several paragraphs of deliberation and a short progress
  // update in the same display block. Be conservative after the opening.
  function isProgressUpdate(text) {
    const line = text.replace(/^[*_\s]+/, '').replaceAll('’', "'");
    if (line.length > 420 || /\b(?:weighing|debating|wondering|considering|thinking (?:about|through)|trying to decide|I (?:could|might|should|need to))\b/i.test(line)) return false;
    return /^(?:(?:next|first|now|then|after that)[,:]?\s+)?(?:I'll|I will|I'm going to|we'll)\s+(?!think\b|consider\b|decide\b|weigh\b)\w+/i.test(line) ||
      /^(?:please\s+|(?:can|could|would) you\s+|you (?:can|need to)\s+|(?:create|open|select|choose|set|save|add|enable|copy|share|upload)\b.*\byour\b)/i.test(line);
  }

  function progressRows(rows, answer, afterSteersOnly = false) {
    const result = [];
    let opening = !afterSteersOnly;
    for (const [index, row] of rows.entries()) {
      if (row.type !== 'reasoning') {
        // A delivered steer starts a new exchange inside the same provider
        // call. A pending bubble can still be followed by the previous reply.
        if (row.type === 'steer') opening = !row.message.deliveryStatus;
        if (row.type === 'reply' || row.type === 'commentary') opening = false;
        result.push(row);
        continue;
      }
      if (afterSteersOnly && !opening) {
        result.push(row);
        continue;
      }
      const text = claudeSummary(row);
      if (!text) {
        result.push(row);
        continue;
      }
      const next = rows[index + 1];
      const following = next?.type === 'reply' || next?.type === 'commentary' ? next.text.trim() : '';
      if (text === answer || text === following) {
        result.push(row);
        opening = false;
        continue;
      }
      const paragraphs = text.split(/\r?\n[ \t]*\r?\n+/);
      let hidden = [];
      function flushHidden(end) {
        if (!hidden.length) return;
        const start = end - hidden.length;
        result.push(paragraphs.length === 1 ? row : {
          ...row, key: row.key + '/thought/' + start, parts: [{ text: hidden.join('\n\n') }],
          section: { finished: end < paragraphs.length || row.section.finished },
        });
        hidden = [];
      }
      for (const [i, paragraph] of paragraphs.entries()) {
        const content = paragraph.trim();
        // Wait for subsequent paragraphs to finish before classifying them.
        // A speculative sentence shouldn't flash inline while streaming.
        const complete = row.section.finished || i < paragraphs.length - 1;
        const show = opening || (!afterSteersOnly && complete && isProgressUpdate(content));
        opening = false;
        if (!show || content === answer || content === following) {
          hidden.push(paragraph);
          continue;
        }
        flushHidden(i);
        result.push({ type: 'progress', key: i ? row.key + '/progress/' + i : row.key, text: content });
      }
      flushHidden(paragraphs.length);
    }
    return result;
  }

  function drawRows(box, rows, options) {
    const { key, live, reveal, makeChatLink, makeSteerMessage = window.convokeMessageActions?.user } = options;
    // Reconciliation can consume a streamed reply completely, leaving no
    // visible text to divide the surrounding activity.
    const filtered = rows.filter(row => {
      if (row.type === 'question') return !live;
      return row.type !== 'reply' && row.type !== 'commentary' || row.text.trim();
    });
    // Only format visible work, never while counting rows in collapsed history.
    // Keep this separate from reply reconciliation so a summary can't become
    // the final answer or consume text from a later assistant message.
    const visible = progressRows(filtered, options.answer?.trim());
    const currentThinking = live && visible.findLast(row => row.type === 'reasoning' && !row.section.finished);
    let start = 0;
    let after = 'start';
    function flushActivity(end) {
      if (start === end) return;
      const batch = visible.slice(start, end);
      if (!live || batch.length === 1 && batch[0].type === 'reasoning') {
        drawActivityRows(box, batch, options);
        return;
      }
      function body() {
        const branch = node('div', 'response-activity-branch');
        drawActivityRows(branch, batch, options);
        return branch;
      }
      const thinking = currentThinking && batch.includes(currentThinking);
      const { details, text } = disclosure({ key: key + '/activity-after/' + after,
        label: thinking ? 'Thinking' : 'Activity', glyph: thinking ? 'brain' : 'chart', body });
      details.classList.add('response-activity-batch');
      if (thinking) {
        text.classList.add('response-thinking-label');
        text.dataset.active = '';
        text.setAttribute('role', 'status');
      }
      box.append(details);
    }
    for (const [index, row] of visible.entries()) {
      if (row.type === 'steer' || row.type === 'question' || row.type === 'peer') {
        flushActivity(index);
        if (row.type === 'steer') {
          const message = makeSteerMessage?.({ message: row.message, key: key + '/' + row.key, makeChatLink,
            deliveryStatus: row.message.deliveryStatus });
          if (message) {
            message.classList.add('response-steer-message');
            box.append(message);
          }
        } else if (row.type === 'peer') {
          box.append(peerMessage(row.event));
        } else {
          const prompt = node('div', 'response-question-prompt');
          prompt.append(options.formatAnswer(row.question.prompt, row.question.askedByAgentId));
          box.append(prompt);
        }
        start = index + 1;
        after = row.key;
        continue;
      }
      if (row.type !== 'reply' && row.type !== 'commentary' && row.type !== 'progress') continue;
      flushActivity(index);
      const markup = reveal(row.key, row.type === 'progress' ? options.formatMarkup(row.text) : options.formatAnswer(row.text));
      if (row.type === 'progress') markup.title = 'Claude progress summary';
      if (row.type === 'commentary') markup.classList.add('response-commentary');
      box.append(markup);
      start = index + 1;
      after = row.key;
    }
    flushActivity(visible.length);
  }

  function finalText(rows, text) {
    return text?.trim() ? text : rows.findLast(row => row.type === 'reply')?.text ?? '';
  }

  function archivedTranscript(rows, text, steers) {
    let answer = finalText(rows, text);
    let work;
    if (steers?.length) {
      answer = reconcileLiveReply(rows, answer);
      const last = rows.at(-1);
      if (!answer && last?.type === 'reply') {
        answer = last.text.replace(/^\n+/, '');
        rows.pop();
      }
      work = progressRows(rows, answer.trim(), true)
        .map(row => row.type === 'reply' ? { ...row, type: 'commentary' } : row);
    } else work = archiveRows(rows, answer);
    const visible = [], history = [];
    let answerMarkup;
    for (const row of work) {
      // Steered messages belong to the work, so they stay inside "Worked for".
      let show = row.type === 'progress';
      if (row.type === 'commentary' && !answer.includes(row.text.trim())) {
        let hasImage = false;
        const newImage = markdown.visitReferences(markdown.imagePathMarkup(row.text), reference => {
          if (!markdown.imageSuffix.test(reference) || /^(?:https?:|data:|blob:)/i.test(reference)) return false;
          hasImage = true;
          answerMarkup ??= markdown.imagePathMarkup(answer);
          return !markdown.hasReference(answerMarkup, reference);
        });
        show = newImage || !hasImage && Boolean(steers?.length);
      }
      (show ? visible : history).push(row);
    }
    return { visible, history, answer };
  }

  function markReply(box) {
    if ([...box.children ?? []].some(child => child.classList?.contains('markdown'))) box.classList.add('with-reply');
  }

  function render({ run, agentId, key, live, text, steers, openSource, makeChatLink, makeSteerMessage, formatMarkup, formatAnswer = formatMarkup,
    allAgentChanges = false }) {
    const box = node('div', 'response-activities');
    const reveal = window.convokeStreamingText.forTurn(key, live);
    let answer = text;
    let workInfo;
    if (live || !text?.trim() || steers?.length || run?.events?.some(event => commentaryTypes.has(event.type))) {
      const { rows, elapsed } = timeline(run, agentId, steers);
      if (live) {
        answer = reconcileLiveReply(rows, text);
        drawRows(box, rows, { run, key, live, answer, formatMarkup, formatAnswer, openSource, makeChatLink, makeSteerMessage, reveal });
      } else {
        const archived = archivedTranscript(rows, text, steers);
        answer = archived.answer;
        // The collapsed work header needs only the count and elapsed time.
        // Avoid reconstructing a long transcript again for that header.
        workInfo = { elapsed, hasWork: archived.history.length > 0 };
        drawRows(box, archived.visible, { run, key, live, formatMarkup, formatAnswer, openSource, makeChatLink, makeSteerMessage, reveal });
      }
    }
    if (answer?.trim()) box.append(reveal('remainder', formatAnswer(answer)));
    const files = !live && fileSummary(key, run, agentId, allAgentChanges);
    if (files) box.append(files);
    markReply(box);
    return { activity: box.childElementCount ? box : null, workInfo };
  }

  function historyInfo({ run, agentId, text, steers, omitTranscript = false }) {
    const { rows, elapsed } = timeline(run, agentId, steers);
    const work = omitTranscript ? archivedTranscript(rows, text, steers).history : archiveRows(rows, finalText(rows, text));
    return { hasWork: work.length > 0, elapsed };
  }

  function history({ run, agentId, key, text, steers, openSource, makeChatLink, makeSteerMessage, formatMarkup, formatAnswer = formatMarkup,
    omitTranscript = false }) {
    const { rows, elapsed } = timeline(run, agentId, steers);
    const work = omitTranscript ? archivedTranscript(rows, text, steers).history : archiveRows(rows, finalText(rows, text));
    if (!work.length) return { body: null, elapsed };
    const body = node('div', 'response-activities');
    drawRows(body, work, { run, key, live: false, answer: text, formatMarkup, formatAnswer, openSource, makeChatLink, makeSteerMessage, reveal: (_key, markup) => markup });
    markReply(body);
    return { body, elapsed };
  }

  function metadata({ run, agentId, text, key, live, totals = run?.tokenTotals, lookupProvider }) {
    if (!run) return null;
    const worker = agentId && agentId !== 'lead' && !run.agents?.some(agent => agent.id === agentId && agent.role === 'lead');
    const data = totals ?? window.convokeTokenTotals.summarize(run, worker ? agentId : null, live, text, lookupProvider);
    if (!data) return null;
    const { main, workers, mainApproximate, workersApproximate } = data;
    const value = main + workers;
    const approximate = mainApproximate || workersApproximate;
    const line = node('span', 'response-metadata');
    if (live) line.dataset.live = '';
    const formatted = (value >= 10000 ? compact : integer).format(value);
    const previous = tokenDisplays.get(key);
    const count = node('span', 'message-token-count', (approximate ? '~' : '') + formatted + ' tokens');
    const label = (amount, partial) => (partial ? '~' : '') + integer.format(amount) + ' tokens';
    const explanation = worker ? label(value, approximate) + ' · This subagent' :
      [label(value, approximate) + ' total', label(main, mainApproximate) + ' main agent',
        label(workers, workersApproximate) + ' subagents'].join(' | ');
    count.title = explanation;
    count.setAttribute('aria-label', explanation);
    if (previous && previous.value < value && previous.formatted !== formatted) count.dataset.increased = '';
    tokenDisplays.delete(key);
    tokenDisplays.set(key, { value, formatted });
    if (tokenDisplays.size > 800) tokenDisplays.delete(tokenDisplays.keys().next().value);
    line.append(count);
    if (Number.isFinite(data.costUsd)) {
      const usd = data.costUsd;
      const amount = usd > 0 && usd < 0.0001 ? '<$0.0001' : '$' + usd.toFixed(usd > 0 && usd < 1 ? 4 : 2);
      const price = node('span', 'message-api-cost', (data.costEstimated ? '~' : '') + amount + (data.costPartial ? '+' : ''));
      price.title = (data.costEstimated ? 'Estimated' : 'Reported') + ' API cost for input and output tokens' +
        (live ? ' so far' : '') + (worker ? ' for this subagent' : ' for this turn, including subagents') +
        (data.costPartial ? '. Some calls have no price available.' : '.');
      price.setAttribute('aria-label', price.textContent + ' · ' + price.title);
      line.append(price);
    }
    return line;
  }

  return { render, signature, metadata, historyInfo, history, workLabel, completedAnswer };
})();
