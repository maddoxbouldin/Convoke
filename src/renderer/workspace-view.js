'use strict';

window.convokeWorkspace = (() => {
  const greetings = [
    { before: 5, phrases: ['What are we building, night owl?', 'What’s keeping you curious tonight?', 'A late-night idea?'] },
    { before: 12, phrases: ['Good morning. What’s on your mind?', 'What would you like to get done today?', 'Ready to get started?'] },
    { before: 17, phrases: ['Good afternoon. Where should we start?', 'What are we working on?', 'What would you like to tackle next?'] },
    { before: 21, phrases: ['Good evening. What’s the plan?', 'What are we making this evening?', 'What’s on your mind?'] },
    { before: 24, phrases: ['What are we building, night owl?', 'What’s keeping you curious tonight?', 'A late-night idea?'] }
  ];
  const headings = new Map();
  const workspaceFilesByEvents = new WeakMap();
  let lastHeading = '';
  let selectedTurn = '';
  let previousChatId;
  const FILE_ROWS = 200;
  let allFiles = false;
  let loadingActivity;
  let current;
  let openView = '';
  let panelSignature = '';
  let dialogSignature = '';
  let lastComposer = null;
  let composerEmpty;
  let composerMotion = null;
  let composerSize;

  const get = id => document.getElementById(id);

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function glyph(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  function action(label, image, handler, classes = 'icon-button compact', showLabel = false) {
    const button = make('button', classes);
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.append(glyph(image));
    if (showLabel) button.append(make('span', '', label));
    button.addEventListener('click', handler);
    return button;
  }

  function welcomeHeading(chatId) {
    if (!headings.has(chatId)) {
      const hour = new Date().getHours();
      const choices = greetings.find(period => hour < period.before).phrases.filter(phrase => phrase !== lastHeading);
      lastHeading = choices[Math.floor(Math.random() * choices.length)];
      headings.set(chatId, lastHeading);
    }
    return headings.get(chatId);
  }

  function readyRun(conversation) {
    const runs = conversation?.runs ?? [];
    return runs.find(run => run.id === selectedTurn) ?? runs.at(-1);
  }

  const toolNames = {
    read: 'File read',
    read_text: 'File read',
    glob: 'File search',
    grep: 'Content search',
    list_directory: 'Directory listing'
  };

  function workspaceFile(event) {
    const status = event.type === 'status' ? String(event.text ?? '').match(/^Reading workspace · (.+)$/) : null;
    const tool = String(event.tool || status?.[1] || '').toLowerCase();
    if (!toolNames[tool] && !/^file_|^workspace_/.test(event.type ?? '')) return;
    const path = event.path ?? event.filePath ?? event.input?.file_path ?? event.arguments?.path;
    const hasPath = typeof path === 'string' && path.trim() !== '';
    const key = hasPath ? path : tool;
    if (!key) return;
    const icon = tool === 'list_directory' || tool === 'glob' ? 'folder' : 'file';
    const name = hasPath ? path.split(/[\\/]/).filter(Boolean).at(-1) || path : toolNames[tool];
    if (name) return { key, icon, name, title: hasPath ? path : name };
  }

  function filesForRun(events) {
    if (!events?.length) return [];
    const cached = workspaceFilesByEvents.get(events);
    if (cached) return cached;

    const tail = window.convokeStreamUpdates?.eventTailFor?.(events);
    const previous = tail?.previous && workspaceFilesByEvents.get(tail.previous);
    const from = previous ? tail.from : 0;
    // A stream patch can replace the last event. Drop its entry if it was the first occurrence of that file.
    let files = previous?.at(-1)?.index >= from ? previous.slice(0, -1) : previous ?? [];
    let keys;
    for (let index = from; index < events.length; index++) {
      const file = workspaceFile(events[index]);
      if (!file) continue;
      keys ??= new Set(files.map(entry => entry.key));
      if (keys.has(file.key)) continue;
      keys.add(file.key);
      if (files === previous) files = files.slice();
      files.push({ ...file, index });
    }
    workspaceFilesByEvents.set(events, files);
    return files;
  }

  function workspaceEntries(conversation, project) {
    const entries = new Map();
    if (project?.folder) {
      const path = project.folder;
      entries.set('folder:' + path, { root: true, icon: 'folder', name: path.split(/[\\/]/).filter(Boolean).at(-1) || path, title: path });
    }

    for (const lane of [conversation, ...(conversation?.agentChats ?? [])]) {
      for (const run of lane?.runs ?? []) {
        for (const file of filesForRun(run.events)) {
          if (!entries.has(file.key)) entries.set(file.key, file);
        }
      }
    }
    return [...entries.values()];
  }

  function showFiles(entries) {
    const host = get('workspace-files');
    if (!entries.length) {
      host.replaceChildren(make('p', 'workspace-empty', 'No files'));
      return;
    }
    const row = entry => {
      const item = make('div', 'workspace-file');
      item.title = entry.title;
      item.append(glyph(entry.icon), make('span', '', entry.name));
      return item;
    };
    // A long chat reads thousands of files. Listing them all would slow every
    // change to the window, so the latest show until the rest are asked for.
    const files = entries.filter(entry => !entry.root);
    const hidden = allFiles ? 0 : Math.max(0, files.length - FILE_ROWS);
    const items = entries.filter(entry => entry.root).map(row);
    if (hidden) {
      const more = make('button', 'workspace-mini-button', 'Show ' + hidden.toLocaleString() + ' earlier files');
      more.type = 'button';
      more.addEventListener('click', () => {
        allFiles = true;
        showFiles(entries);
      });
      items.push(more);
    }
    host.replaceChildren(...items, ...files.slice(hidden).map(row));
  }

  function agentIcon(agent) {
    if (agent.role === 'reviewer') return glyph('shield-check');
    const provider = ['claude', 'codex'].includes(agent.provider) ? agent.provider : 'agents';
    const icon = glyph(provider);
    icon.classList.add('provider-icon', 'provider-' + provider);
    return icon;
  }

  function agentOutput(agent, conversation, run) {
    if (agent.text) return agent.text;
    if (agent.id !== 'lead' && agent.role !== 'lead') return '';
    return conversation?.messages?.findLast(message => message.runId === run?.id && message.role === 'assistant')?.text || '';
  }

  function outputBody(agent, context, run) {
    const body = make('div', 'workspace-agent-body');
    const description = context.describeAgent?.(agent);
    if (description) body.append(make('p', 'workspace-agent-note', description));
    const response = agentOutput(agent, context.conversation, run);
    if (response) {
      body.append(context.formatMarkup(response));
      const controls = make('div', 'workspace-output-actions');
      controls.append(context.copyButton(response));
      body.append(controls);
    }
    if (agent.error) body.append(make('p', 'workspace-agent-error', agent.error));
    if (!response && !agent.error) {
      const working = ['planning', 'queued', 'running'].includes(agent.status);
      if (agent.instructions) body.append(make('p', 'workspace-agent-note', agent.instructions));
      else body.append(make('p', 'workspace-agent-note', working ? 'Waiting for output…' : 'No output yet'));
    }
    return body;
  }

  function makeAgentRow(agent, context, manual) {
    const button = make('button', 'workspace-agent-row workspace-agent-open');
    button.type = 'button';
    button.dataset.agentId = agent.id;
    button.title = agent.label || 'Sub-agent';
    const details = make('span', 'workspace-agent-details');
    const name = make('span', 'workspace-agent-name', button.title);
    if (manual) {
      const line = make('span', 'workspace-agent-line');
      const mark = make('span', 'manual-mark', 'manual');
      mark.title = 'You added this sub-agent';
      line.append(name, mark);
      details.append(line);
    } else details.append(name);
    if (agent.worktree?.branch) {
      const branch = make('span', 'workspace-agent-branch');
      branch.title = [agent.worktree.branch, agent.worktree.path].filter(Boolean).join('\n');
      branch.append(glyph('fork'), make('span', 'sr-only', 'Branch '),
        make('span', 'workspace-agent-branch-name', agent.worktree.branch));
      details.append(branch);
    }
    button.append(agentIcon(agent), details, context.statusTag(agent.status, agent.serviceTier));
    button.addEventListener('click', () => context.onOpenAgent(agent.id));
    button.addEventListener('contextmenu', event => {
      event.preventDefault();
      event.stopPropagation();
      context.onAgentContext?.(agent.id, button.title, button, event);
    });
    return button;
  }

  function shortDate(value) {
    const date = new Date(value);
    return Number.isNaN(+date) ? '' : date.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function turnControls(context, run) {
    const controls = make('div', 'workspace-turn-controls');
    const controlsLeft = make('div', 'workspace-turn-buttons');
    const runs = context.conversation?.runs ?? [];
    if (runs.length > 1) {
      const label = make('label', 'workspace-turn-picker');
      label.append(make('span', 'sr-only', 'Inspect turn'));
      const select = make('select');
      select.dataset.panelControl = 'turn';
      select.append(new Option('Latest turn', ''));
      for (const [index, item] of [...runs.entries()].reverse()) {
        select.append(new Option('Turn ' + (index + 1) + ' · ' + shortDate(item.createdAt), item.id));
      }
      select.value = selectedTurn;
      select.addEventListener('change', () => {
        selectedTurn = select.value;
        renderPanel(context);
      });
      label.append(select);
      controls.append(label);
    }
    if ((run?.agents?.length ?? 0) > 1) controlsLeft.append(action('Compare', 'columns', () => openDialog('compare'), 'workspace-mini-button', true));
    if (run?.events?.length) controlsLeft.append(action('Activity', 'terminal', () => openDialog('activity'), 'workspace-mini-button', true));
    if (controlsLeft.childElementCount) controls.append(controlsLeft);
    return controls;
  }

  function measureComposer(composer) {
    const parent = composer.offsetParent;
    if (!parent) return null;
    const top = composer.offsetTop + parent.getBoundingClientRect().top;
    return { top, viewport: window.innerHeight };
  }

  function animateComposer() {
    const composer = get('composer');
    if (!composer) return;
    const empty = get('app').classList.contains('empty-chat');
    if (!composerSize) {
      composerSize = new ResizeObserver(() => {
        const currentEmpty = get('app').classList.contains('empty-chat');
        if (currentEmpty !== composerEmpty) return;
        lastComposer = measureComposer(composer);
      });
      composerSize.observe(composer);
      composerSize.observe(get('conversation-scroll'));
    }
    if (composerEmpty === empty) return;
    composerEmpty = empty;
    const previous = lastComposer;
    composerMotion?.cancel();
    lastComposer = measureComposer(composer);
    if (!lastComposer) return;
    if (!previous || previous.viewport !== window.innerHeight || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const distance = previous.top - lastComposer.top;
    if (Math.abs(distance) < 8) return;
    composerMotion = composer.closest('.composer-area').animate(
      [{ transform: 'translateY(' + distance + 'px)', opacity: 0.88 }, { transform: 'translateY(0)', opacity: 1 }],
      { duration: 245, easing: 'cubic-bezier(.22,.65,.32,1)' }
    );
  }

  function renderPanel(context) {
    animateComposer();
    window.convokeWorkbench?.render(context);
    const chatId = context.conversation?.id ?? null;
    if (chatId !== previousChatId) {
      previousChatId = chatId;
      allFiles = false;
      selectedTurn = '';
      panelSignature = '';
      if (get('agent-compare-dialog').open) get('agent-compare-dialog').close();
      openView = '';
    }
    current = context;
    const run = readyRun(context.conversation);
    const configured = typeof context.configuredAgents === 'function' ? context.configuredAgents() : context.configuredAgents ?? [];
    const agentsById = new Map();
    const workersOnly = list => list.filter(agent => agent.id !== 'lead' && agent.role !== 'lead');
    const manual = new Set(workersOnly(configured).map(agent => agent.id));
    for (const agent of workersOnly(configured)) agentsById.set(agent.id, { agent, at: '' });
    for (const turn of context.conversation?.runs ?? []) {
      for (const agent of workersOnly(turn.agents ?? [])) {
        agentsById.set(agent.id, { agent, at: turn.finishedAt ?? turn.createdAt });
      }
    }
    for (const thread of context.conversation?.agentChats ?? []) {
      for (const turn of thread.runs ?? []) {
        for (const agent of turn.agents ?? []) {
          if (agent.role === 'reviewer') agentsById.set(agent.id, { agent, at: turn.finishedAt ?? turn.createdAt });
        }
      }
      const lastTurn = thread.runs?.at(-1);
      const previous = agentsById.get(thread.id);
      if (!previous || lastTurn?.status === 'running' || (lastTurn?.finishedAt ?? lastTurn?.createdAt ?? '') >= previous.at) {
        const status = lastTurn?.status ?? 'ready';
        const worker = lastTurn?.agents?.find(agent => agent.id === thread.id && agent.role === 'worker');
        agentsById.set(thread.id, { agent: { id: thread.id, label: thread.label, provider: thread.provider, status, worktree: worker?.worktree } });
      }
    }
    const agents = [...agentsById.values()].map(({ agent }) => agent);
    const files = workspaceEntries(context.conversation, context.project);
    const signature = JSON.stringify([
      files.map(file => [file.icon, file.name, file.title]), chatId, agents.map(agent => [agent.id, agent.label, agent.provider, agent.status, agent.role,
        agent.worktree?.branch, agent.worktree?.path, manual.has(agent.id)])
    ]);
    if (signature !== panelSignature) {
      panelSignature = signature;
      const host = get('workspace-agents');
      const focusedAgent = host.contains(document.activeElement) ? document.activeElement.dataset.agentId : null;
      showFiles(files);
      host.replaceChildren(...(agents.length ? agents.map(agent => makeAgentRow(agent, context, manual.has(agent.id))) : [make('p', 'workspace-empty', 'No sub-agents')]));
      const actionsHost = get('workspace-agent-actions');
      if (!actionsHost.childElementCount && context.onAddAgent) actionsHost.append(action('Add sub-agent', 'plus', () => current.onAddAgent()));
      if (focusedAgent) [...host.querySelectorAll('[data-agent-id]')].find(node => node.dataset.agentId === focusedAgent)?.focus({ preventScroll: true });
    }
    if (openView && get('agent-compare-dialog').open) renderDialog(context, run);
  }

  function openDialog(view) {
    const dialog = get('agent-compare-dialog');
    openView = view;
    dialogSignature = '';
    renderDialog(current, readyRun(current.conversation));
    if (!dialog.open) dialog.showModal();
  }

  function eventLabel(event) {
    const labels = { run_started: 'Turn started', run_finished: 'Turn finished', agent_status: 'Agent status', provider_call_started: 'Provider call started', provider_call_finished: 'Provider call finished', text_delta: 'Response streamed', warning: 'Warning', status: 'Provider status' };
    const name = String(event.type ?? 'Event').replace(/_/g, ' ');
    return labels[event.type] || name[0].toUpperCase() + name.slice(1);
  }

  function reportedMetrics(usage) {
    const counters = {
      inputTokens: 'Input',
      outputTokens: 'Output',
      totalTokens: 'Total',
      cachedInputTokens: 'Cached input',
      cacheCreationInputTokens: 'Cache creation',
      reasoningTokens: 'Reasoning'
    };
    const values = Object.entries(counters)
      .filter(([id]) => Number.isFinite(usage?.[id]))
      .map(([id, label]) => label + ' ' + Intl.NumberFormat().format(usage[id]));
    if (Number.isFinite(usage?.reportedCostUsd)) {
      const cost = Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
      values.push('Reported cost ' + cost.format(usage.reportedCostUsd));
    } else if (Number.isFinite(usage?.estimatedCostUsd)) {
      const cost = Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
      values.push('Estimated cost ' + cost.format(usage.estimatedCostUsd));
    }
    return values.length ? make('p', 'workspace-agent-note', values.join(' · ')) : null;
  }

  function renderDialog(context, run) {
    // An older turn arrives shortened. Its full activity redraws this once loaded.
    if (openView === 'activity' && run?.activityDeferred && loadingActivity !== run.id) {
      loadingActivity = run.id;
      void window.convoke?.loadRunActivity?.(run.activityDeferred).catch(() => {})
        .finally(() => { loadingActivity = undefined; });
    }
    const runData = openView === 'compare' ? run?.agents?.map(agent => [agent.label, agent.id, agent.provider, agent.model, agent.status, agent.error, agentOutput(agent, context.conversation, run)]) : [run?.usage, run?.events];
    const signature = JSON.stringify([openView, run?.id, runData]);
    if (signature === dialogSignature) return;
    const dialog = get('agent-compare-dialog');
    const compare = openView === 'compare';
    if (!dialog.querySelector('.agent-work-body') || openView !== dialog.dataset.view) {
      const heading = make('div', 'agent-work-heading');
      const title = make('h2', '', compare ? 'Compare agent outputs' : 'Turn activity');
      title.id = 'agent-work-heading';
      heading.append(title, action('Close', 'close', () => dialog.close()));
      dialog.replaceChildren(heading, make('div', 'agent-work-body'));
    }
    dialog.dataset.view = openView;
    dialogSignature = signature;
    const body = dialog.querySelector('.agent-work-body');
    const scroll = body.scrollTop;
    if (compare) {
      const grid = make('div', 'compare-grid');
      for (const agent of run?.agents ?? []) {
        const column = make('article', 'compare-column');
        const header = make('div', 'compare-column-top');
        header.append(agentIcon(agent), make('h3', 'label', agent.label), context.statusTag(agent.status, agent.serviceTier));
        column.append(header, outputBody(agent, context, run));
        grid.append(column);
      }
      body.replaceChildren(grid);
    } else {
      const list = make('div', 'workspace-activity-list');
      const totals = reportedMetrics(run?.usage);
      if (totals) {
        const summary = make('article', 'workspace-activity-event');
        summary.append(make('h3', 'workspace-event-heading', 'Turn token usage'), totals);
        list.append(summary);
      }
      const labels = new Map((run?.agents ?? []).map(agent => [agent.id, agent.label]));
      for (const event of run?.events ?? []) {
        const item = make('article', 'workspace-activity-event');
        const heading = make('div', 'workspace-event-heading');
        heading.append(make('strong', '', eventLabel(event)));
        if (event.at) {
          const time = make('time', '', shortDate(event.at));
          time.dateTime = event.at;
          heading.append(time);
        }
        const details = [labels.get(event.agentId), event.provider, event.model, event.phase, event.status].filter(Boolean).join(' · ');
        item.append(heading);
        if (details) item.append(make('p', 'workspace-agent-note', details));
        if (event.text) item.append(make('p', 'workspace-event-text', event.text));
        const metrics = reportedMetrics(event.usage);
        if (metrics && event.type === 'provider_call_finished') item.append(metrics);
        list.append(item);
      }
      body.replaceChildren(list);
    }
    body.scrollTop = scroll;
  }

  get('agent-compare-dialog').addEventListener('close', () => { openView = ''; });

  return { welcomeHeading, renderPanel };
})();
