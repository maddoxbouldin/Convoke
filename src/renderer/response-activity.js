'use strict';

window.convokeResponseActivity = (() => {
  const activityTypes = new Set(['command_activity', 'web_search_activity', 'workspace_file', 'browser_opened', 'mcp_tool_activity', 'computer_activity']);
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
    return activityTypes.has(type) || reasoningTypes.has(type) || commentaryTypes.has(type) ||
      ['text_delta', 'provider_call_started', 'provider_call_finished'].includes(type);
  }

  function signature(run, agentId) {
    return relevant(run, agentId, type => timelineType(type) || type === 'usage');
  }

  function statusOf(event, run) {
    if (event.status !== 'running') return event.status;
    const final = event.callId && run.events.find(item => item.type === 'provider_call_finished' && item.callId === event.callId);
    const agent = run.agents?.find(item => item.id === event.agentId);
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
    details.append(summary, body);
    details.addEventListener('toggle', () => {
      if (!details.isConnected) return;
      if (details.open) {
        expanded.add(key);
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

  function commandRow(run, key, event) {
    const state = statusOf(event, run);
    const base = state === 'running' ? 'Running a command' : 'Ran a command';
    const body = node('div', 'response-activity-body');
    body.append(node('pre', 'response-command', event.command));
    body.append(statusLine(state, event.exitCode, event.error));
    if (event.lastLine && event.lastLine !== event.error) {
      const output = node('div', 'response-command-result');
      output.append(node('div', 'response-command-output-label', 'Output'), node('pre', 'response-command-output', event.lastLine));
      body.append(output);
    }
    const { details, text } = disclosure({ key, label: base, glyph: /^\s*(?:git|gh)\s/i.test(event.command) ? 'branch' : 'terminal', body });
    if (typeof event.command === 'string' && event.command.length <= 100 && !/[\r\n]/.test(event.command)) {
      const short = node('span', 'response-command-short');
      short.append((state === 'running' ? 'Running ' : 'Ran '), node('code', '', event.command));
      const fallback = node('span', '', base);
      text.replaceChildren(fallback, short);
      requestAnimationFrame(() => {
        if (text.isConnected && short.scrollWidth <= details.clientWidth - 43) text.dataset.fits = '';
      });
    }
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

  function searchRow(run, key, event, openSource) {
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
    return disclosure({ key, label: state === 'running' ? 'Searching the web' : 'Search the web', glyph: 'globe', body,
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
      const [verb, glyph] = fileVerbs[action];
      const names = entries.length > 1 ? `${entries.length} ${kind === 'directory' ? 'folders' : 'files'}` : fileName(entries[0].path);
      const body = node('div', 'response-activity-body');
      const list = node('ul', 'response-file-list');
      const previews = [];
      for (const file of entries) {
        const path = file.from ? `${file.from} → ${file.path}` : file.path;
        const item = node('li', '', path);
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
        glyph: kind === 'directory' ? 'folder' : glyph, body, onOpen: showPreviews });
      if (details.open) showPreviews();
      return details;
    });
  }

  function recordFileChanges(changed, files) {
    for (const file of files) {
      if (!observedFile(file) || file.kind === 'directory' || file.action === 'read') continue;
      const change = changed.get(file.path) ?? { path: file.path, added: 0, removed: 0, counted: true };
      if (file.action === 'renamed' && file.from !== file.path) {
        const earlier = changed.get(file.from);
        if (earlier) {
          change.added += earlier.added;
          change.removed += earlier.removed;
          change.counted &&= earlier.counted;
          changed.delete(file.from);
        }
      }
      if (Number.isSafeInteger(file.added) && file.added >= 0 && Number.isSafeInteger(file.removed) && file.removed >= 0) {
        change.added += file.added;
        change.removed += file.removed;
        change.counted &&= Number.isSafeInteger(change.added + change.removed);
      } else change.counted = false;
      changed.set(file.path, change);
    }
  }

  function fileSummary(key, run, agentId, allAgentChanges) {
    const commands = new Map();
    for (const [index, event] of relevant(run, agentId, type => type === 'command_activity', allAgentChanges).entries()) {
      const id = JSON.stringify([event.agentId ?? 'lead', event.callId ?? event.phase, event.commandId ?? index]);
      commands.set(id, event);
    }
    const changed = new Map();
    for (const event of commands.values()) {
      if (Array.isArray(event.files)) recordFileChanges(changed, event.files);
    }
    if (!changed.size) return null;
    const footer = node('section', 'response-file-summary');
    footer.setAttribute('aria-label', 'Changed files');
    footer.append(node('p', 'response-file-summary-heading', changed.size === 1 ? '1 file changed' : `${integer.format(changed.size)} files changed`));
    const churn = file => file.counted ? file.added + file.removed : -1;
    const files = [...changed.values()].sort((a, b) => churn(b) - churn(a) || a.path.localeCompare(b.path));
    function list(entries) {
      const items = node('ul', 'response-file-summary-list');
      for (const file of entries) {
        const item = node('li', 'response-file-summary-item');
        const name = node('span', 'response-file-summary-name', fileName(file.path));
        name.title = file.path;
        item.append(icon('file'), name);
        if (file.counted) {
          const counts = node('span', 'response-file-counts');
          counts.title = `${integer.format(file.added)} lines added, ${integer.format(file.removed)} lines removed`;
          counts.append(node('span', 'response-file-count-added', '+' + integer.format(file.added)),
            node('span', 'response-file-count-removed', '-' + integer.format(file.removed)));
          item.append(counts);
        } else item.append(node('span', 'response-file-counts response-file-counts-unknown', 'Counts unavailable'));
        items.append(item);
      }
      return items;
    }
    footer.append(list(files.slice(0, 3)));
    if (files.length > 3) {
      const more = list(files.slice(3));
      const toggle = activityToggle({ key: key + '/changed-files', label: 'View more', expandedLabel: 'Show less',
        live: false, defaultOpen: false, body: more });
      footer.append(more, toggle);
    }
    return footer;
  }

  function timestamp(value) {
    const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  function workLabel(startedAt, endedAt) {
    if (startedAt === undefined || endedAt === undefined || endedAt < startedAt) return 'Activity';
    const seconds = Math.floor((endedAt - startedAt) / 1000);
    if (!seconds) return 'Worked for <1s';
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    return `Worked for ${hours ? `${hours}h ` : ''}${hours || minutes ? `${minutes}m ` : ''}${seconds % 60}s`;
  }

  function timeline(run, agentId) {
    const rows = new Map();
    const finishedCalls = new Set((run?.events ?? [])
      .filter(event => event.type === 'provider_call_finished' && event.callId).map(event => event.callId));
    let active;
    let fileGroup;
    let replyGroup;
    const entries = relevant(run, agentId, timelineType);
    for (const [index, event] of entries.entries()) {
      const call = event.callId ?? event.phase ?? '';
      if (reasoningTypes.has(event.type)) {
        fileGroup = null;
        const native = event.sectionId == null ? null : 'reasoning/' + JSON.stringify([call, event.sectionId]);
        const continuing = event.type === 'reasoning_delta' || event.status === 'completed';
        const id = native ?? (continuing && active?.call === call && active.legacy
          ? active.id : 'reasoning/' + index);
        let row = rows.get(id);
        if (event.type === 'reasoning_status' && event.status === 'completed') {
          if (row) {
            row.finished = true;
            row.updatedAt = event.updatedAt ?? event.at ?? row.updatedAt;
          }
          if (row === active) active = null;
          continue;
        }
        if (!row) {
          row = { id, call, callId: event.callId, legacy: native == null, type: 'reasoning', at: event.at, text: '', status: '' };
          rows.set(id, row);
          replyGroup = null;
        }
        row.updatedAt = event.updatedAt ?? event.at ?? row.updatedAt;
        if (!row.finished) active = row;
        if (event.type === 'reasoning_delta' && event.text) row.text += event.text;
        else if (event.text) row.status = event.text;
        continue;
      }
      if (event.type === 'text_delta' || commentaryTypes.has(event.type)) {
        if (!event.text) continue;
        active = null;
        fileGroup = null;
        if (event.type === 'text_delta') {
          if (!replyGroup) {
            replyGroup = { type: 'reply', at: event.at, text: '' };
            rows.set('reply/' + index, replyGroup);
          }
          replyGroup.text += event.text;
          replyGroup.updatedAt = event.updatedAt ?? event.at ?? replyGroup.updatedAt;
        } else {
          const id = 'commentary/' + JSON.stringify([call, event.sectionId ?? index]);
          const previous = rows.get(id);
          const text = event.type === 'assistant_commentary_delta' ? (previous?.text ?? '') + event.text : event.text;
          if (!previous) replyGroup = null;
          rows.set(id, { type: 'commentary', text, at: previous?.at ?? event.at,
            updatedAt: event.updatedAt ?? event.at ?? previous?.updatedAt });
        }
        continue;
      }
      if (!activityTypes.has(event.type)) {
        fileGroup = null;
        if (event.type !== 'provider_call_finished' || !event.callId || event.callId === active?.call) active = null;
        continue;
      }
      if (event.type === 'workspace_file' && event.path) {
        if (!fileGroup) {
          fileGroup = { type: 'reads', files: new Map(), at: event.at };
          rows.set('read/' + index, fileGroup);
          replyGroup = null;
        }
        fileGroup.updatedAt = event.at ?? fileGroup.updatedAt;
        fileGroup.files.set(event.path, { action: 'read', path: event.path });
        active = null;
        continue;
      }
      const eventId = event.commandId ?? event.searchId ?? event.activityId ?? index;
      const id = event.type + '/' + JSON.stringify([call, eventId]);
      if (!rows.has(id)) {
        active = null;
        fileGroup = null;
        replyGroup = null;
      }
      rows.set(id, { ...event, at: rows.get(id)?.at ?? event.at, updatedAt: event.updatedAt ?? event.at });
    }
    const firstCall = entries.find(event => event.type === 'provider_call_started');
    const lastCall = entries.findLast(event => event.type === 'provider_call_finished');
    const finalEvent = entries.at(-1);
    const worker = agentId != null && agentId !== 'lead';
    return { rows, active, finishedCalls, startedAt: timestamp(firstCall?.at) ?? timestamp(run?.createdAt),
      endedAt: (worker ? timestamp(lastCall?.at) : timestamp(run?.finishedAt)) ??
        timestamp(finalEvent?.updatedAt ?? finalEvent?.at) ?? timestamp(run?.finishedAt) };
  }

  function reconcileReply(rows, text) {
    let remainder = text ?? '';
    for (const [index, row] of rows.entries()) {
      if (row.type !== 'reply') continue;
      if (index === rows.length - 1) {
        row.text = remainder;
        return '';
      }
      // Providers can return only the final answer or include earlier streamed text.
      // Place a matching answer prefix in its recorded position and render it once.
      const streamed = row.text.trim();
      if (!streamed) continue;
      const canonical = remainder.trimStart();
      if (canonical.startsWith(streamed)) {
        row.text = canonical.slice(0, streamed.length);
        remainder = canonical.slice(streamed.length);
      } else if (canonical.includes(streamed)) row.text = '';
    }
    return remainder;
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

  function reasoningRow(key, section, live, thinking, formatMarkup) {
    const row = node('div', 'response-activity-row response-reasoning');
    const fallback = thinking && section.status ? section.status : 'The provider reported thinking activity.';
    const body = formatMarkup(section.text.trim() ? section.text : fallback);
    const toggle = activityToggle({ key, label: thinking ? 'Reasoning' : 'Reasoned', live, defaultOpen: false, body });
    if (thinking) toggle.dataset.thinking = 'true';
    row.append(toggle, body);
    return row;
  }

  function render({ run, agentId, key, live, text, openSource, formatMarkup, allAgentChanges = false }) {
    const { rows, active, finishedCalls, startedAt, endedAt } = timeline(run, agentId);
    const remainder = reconcileReply([...rows.values()], text);
    const box = node('div', 'response-activities');
    const reveal = window.convokeStreamingText.forTurn(key, live);
    const segments = [];
    let segment;
    let nextStart = startedAt;
    function appendActivity(rowKey, event, ...items) {
      if (!items.length) return;
      if (!segment) {
        const first = timestamp(event.at);
        const start = first === undefined ? nextStart : Math.min(nextStart ?? first, first);
        segment = { key: rowKey, body: node('div', 'response-activity-segment'), start };
        segments.push(segment);
        box.append(segment.body);
      }
      const latest = timestamp(event.updatedAt ?? event.at);
      if (latest !== undefined) segment.lastActivity = Math.max(segment.lastActivity ?? latest, latest);
      segment.body.append(...items);
    }
    for (const [eventKey, event] of rows) {
      const rowKey = key + '/' + eventKey;
      if (event.type === 'reply' || event.type === 'commentary') {
        if (event.text.trim()) {
          if (segment) segment.end = timestamp(event.at) ?? segment.lastActivity;
          nextStart = timestamp(event.updatedAt ?? event.at);
          box.append(reveal(eventKey, formatMarkup(event.text)));
          segment = null;
        }
      } else if (event.type === 'reasoning') {
        const thinking = live && !event.finished && (event.legacy || !event.callId
          ? event === active : !finishedCalls.has(event.callId));
        appendActivity(rowKey, event, reasoningRow(rowKey, event, live, thinking, formatMarkup));
        if (thinking) segment.thinking = true;
      } else if (event.type === 'reads') {
        const files = [...event.files.values()];
        appendActivity(rowKey, event, ...fileRows(rowKey, files));
      } else if (event.type === 'command_activity') {
        const files = Array.isArray(event.files) ? event.files : [];
        appendActivity(rowKey, event, commandRow(run, rowKey, event), ...fileRows(rowKey, files));
      } else if (event.type === 'web_search_activity') {
        appendActivity(rowKey, event, searchRow(run, rowKey, event, openSource));
      } else if (event.type === 'browser_opened' && event.url) {
        const row = searchRow(run, rowKey, { status: 'succeeded', sources: [{ url: event.url }] }, openSource);
        row.querySelector('.response-activity-label').textContent = 'Opened a website';
        appendActivity(rowKey, event, row);
      } else if (event.type === 'computer_activity' && event.title) {
        const detail = event.displayName || event.app;
        const label = detail ? `${event.title} · ${detail}` : event.title;
        const status = statusOf(event, run);
        let row;
        if (event.screenshotId) {
          row = screenshotRow(rowKey, event, label);
        } else if (status === 'failed' && event.error) {
          const body = node('div', 'response-activity-body');
          body.append(statusLine(status, null, event.error));
          row = disclosure({ key: rowKey, label, glyph: 'computer', body }).details;
        } else {
          row = node('div', 'response-activity-row');
          const entry = node('span', 'response-activity-toggle');
          entry.append(icon('computer'), node('span', 'response-activity-label', label));
          row.append(entry);
        }
        appendActivity(rowKey, event, row);
      } else if (event.type === 'mcp_tool_activity') {
        const body = node('div', 'response-activity-body');
        body.append(node('p', '', event.server || ''), statusLine(statusOf(event, run), null, event.error));
        const label = event.listing ? 'Checked MCP tools' : `${event.status === 'running' ? 'Using' : 'Used'} ${event.tool || 'an MCP tool'}`;
        appendActivity(rowKey, event, disclosure({ key: rowKey, label, glyph: 'plug', body }).details);
      }
    }
    for (const item of segments) {
      const working = live && item === segment && !remainder.trim();
      const label = working ? 'Working…' : workLabel(item.start, item.end ?? (item === segment ? endedAt : item.lastActivity));
      const toggle = activityToggle({ key: item.key + '/activity', label, live: working, defaultOpen: working, body: item.body });
      toggle.classList.add('response-activity-group-toggle');
      if (working && item.thinking) toggle.dataset.thinking = 'true';
      item.body.before(toggle);
    }
    if (remainder.trim()) box.append(reveal('remainder', formatMarkup(remainder)));
    const files = !live && fileSummary(key, run, agentId, allAgentChanges);
    if (files) box.append(files);
    return box.childElementCount ? box : null;
  }

  function count(value) { return Number.isFinite(value) && value >= 0 ? value : null; }

  function reported(usage) {
    if (!usage) return null;
    const input = count(usage.inputTokens), output = count(usage.outputTokens);
    const exact = count(usage.totalTokens);
    if (exact != null) return { value: exact, partial: false };
    if (input == null && output == null) return null;
    return { value: (input ?? 0) + (output ?? 0), partial: input == null || output == null };
  }

  function tokens(run, agentId, text, live) {
    if (!run) return null;
    const calls = new Map();
    for (const event of relevant(run, agentId, type => ['usage', 'provider_call_started', 'provider_call_finished'].includes(type))) {
      const id = event.callId || 'legacy';
      const previous = calls.get(id);
      if (event.type === 'provider_call_started' && previous) continue;
      if (event.type === 'provider_call_finished' || !previous?.finished) {
        calls.set(id, { usage: reported(event.usage) ? event.usage : previous?.usage, finished: event.type === 'provider_call_finished' });
      }
    }
    let total = 0;
    let hasReported = false;
    let approximate = false;
    let unfinished = false;
    let outputSoFar = 0;
    for (const { usage, finished } of calls.values()) {
      const part = reported(usage);
      if (!finished) unfinished = true;
      if (!part) { approximate = true; continue; }
      hasReported = true;
      total += part.value;
      approximate ||= part.partial || !finished;
      outputSoFar += count(usage.outputTokens) ?? 0;
    }
    if (!hasReported && !live && !calls.size) {
      const fallback = reported(run.agents?.find(agent => agent.id === agentId)?.usage ?? (!agentId ? run.usage : null));
      if (fallback) return { value: fallback.value, approximate: fallback.partial };
    }
    if (live && (unfinished || !calls.size) && text) {
      const estimate = Math.ceil(text.length / 4);
      if (estimate > outputSoFar) {
        total += estimate - outputSoFar;
        approximate = true;
      }
    }
    return hasReported || total ? { value: total, approximate } : null;
  }

  function metadata({ run, agentId, text, key, live }) {
    const tokenTotal = tokens(run, agentId, text, live);
    if (!tokenTotal) return null;
    const line = node('span', 'response-metadata');
    if (live) line.dataset.live = '';
    const { value, approximate } = tokenTotal;
    const formatted = (value >= 10000 ? compact : integer).format(value);
    const previous = tokenDisplays.get(key);
    const count = node('span', 'message-token-count', (approximate ? '~' : '') + formatted + ' tokens');
    const explanation = (approximate ? 'Approximate or partial usage · ' : 'Reported usage · ') + integer.format(value) + ' tokens';
    count.title = explanation;
    count.setAttribute('aria-label', explanation);
    if (previous && previous.value < value && previous.formatted !== formatted) count.dataset.increased = '';
    tokenDisplays.delete(key);
    tokenDisplays.set(key, { value, formatted });
    if (tokenDisplays.size > 800) tokenDisplays.delete(tokenDisplays.keys().next().value);
    line.append(count);
    return line;
  }

  return { render, signature, metadata };
})();
