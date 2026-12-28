'use strict';

(() => {
  const hosts = new WeakMap();
  const expanders = new WeakMap();
  const availableModels = new WeakMap();
  const empty = [];
  const names = { claude: 'Claude', codex: 'Codex' };
  const providerBrands = new Set(['aider', 'amp', 'anthropic', 'azure', 'bedrock', 'cohere', 'copilot', 'deepseek', 'gemini', 'llamacpp', 'lmstudio', 'mistral', 'moonshot', 'ollama', 'openai', 'opencode', 'openrouter', 'qwen', 'vertex', 'vllm', 'xai', 'zhipu']);
  const nativeRank = new Map([['claude', 0], ['codex', 1]]);
  const localKinds = new Set(['ollama', 'lmstudio', 'llamacpp', 'vllm']);
  const unavailableStatuses = new Set(['unavailable', 'error', 'missing', 'not_installed', 'not_authenticated', 'signed_out']);
  let nextPanel = 0;

  function node(tag, className, text) {
    const item = document.createElement(tag);
    item.className = className;
    if (text != null) item.textContent = text;
    return item;
  }

  function button(className, text) {
    const item = node('button', className, text);
    item.type = 'button';
    return item;
  }

  function isDefaultAlias(model) {
    const alias = /^(?:(?:provider|model)\s+)?(?:default|recommended)(?:[\s()\[\]-]+(?:recommended|default)[)\]]*)?$/i;
    return [model?.id, model?.label].some(value => typeof value === 'string' && alias.test(value.trim()));
  }

  function requiresCredits(model) {
    return model.creditOnly || model.requiresCredits || model.requiresUsageCredits || model.requiresExtraUsage ||
      /credits?[ -]only|requires (?:extra usage|(?:usage )?credits)/i.test(
        [model.id, model.label, model.resolvedModel, model.description].filter(Boolean).join(' '));
  }

  function isSelectableModel(model) {
    return Boolean(model?.id && !isDefaultAlias(model) && !requiresCredits(model));
  }

  function isLocalProvider(provider) {
    return provider?.local === true || [provider?.kind, provider?.id].some(id => localKinds.has(id));
  }

  function providerReady(provider) {
    return Boolean(provider?.installed && provider.authenticated !== false &&
      !unavailableStatuses.has(String(provider.status || '').toLowerCase()));
  }

  function modelOptions(provider) {
    if (!provider) return empty;
    const known = availableModels.get(provider);
    if (known) return known;
    const local = isLocalProvider(provider);
    const models = provider.models || [];
    const key = model => String(model.resolvedModel || model.id).toLowerCase();
    const restricted = new Set(models.filter(model => model && requiresCredits(model)).map(key));
    const result = local && !providerReady(provider) ? empty :
      models.filter(model => model?.id && !isDefaultAlias(model) && !restricted.has(key(model)) && (!local || model.installed !== false));
    availableModels.set(provider, result);
    return result;
  }

  function displayModelLabel(providerId, id, label) {
    if (label && label !== id) return label;
    const gpt = providerId === 'codex' && /^gpt-(\d+(?:\.\d+)?[a-z]?)((?:-[a-z0-9]+)*)$/i.exec(id);
    if (!gpt) return label || id;
    const suffix = gpt[2].replace(/-([a-z][a-z0-9]*)/gi, (_, word) => ' ' + word[0].toUpperCase() + word.slice(1));
    return 'GPT-' + gpt[1] + suffix;
  }

  // Catalog aliases and resolved IDs can name the same visible model.
  function modelChanged(previous, next, label) {
    if (!previous?.model || !next?.model) return false;
    if (previous.provider !== next.provider) return true;
    if (previous.model === next.model) return false;
    const visible = selection => label(selection).trim().replace(/\s+/g, ' ').toLowerCase();
    return visible(previous) !== visible(next);
  }

  function providerIcon(provider) {
    const kind = provider?.kind || provider?.id;
    if (kind === 'claude' || kind === 'codex') return kind;
    const brand = kind?.replace(/-cli$/, '');
    if (providerBrands.has(brand)) return 'brand-' + brand;
    return isLocalProvider(provider) ? 'terminal' : 'mark';
  }

  function providerGroups(providers = []) {
    const hosted = providers.filter(provider => !provider.duplicateOf && !isLocalProvider(provider));
    hosted.sort((first, second) => (nativeRank.get(first.id) ?? 2) - (nativeRank.get(second.id) ?? 2));
    const groups = hosted.map(provider => ({
      id: provider.id,
      label: provider.label || names[provider.id] || provider.id,
      icon: providerIcon(provider),
      providers: [provider],
    }));
    groups.push({
      id: 'local-models', label: 'Local models', icon: 'terminal', local: true,
      providers: providers.filter(provider => isLocalProvider(provider) && modelOptions(provider).length),
    });
    return groups;
  }

  function reasoningModes(model) {
    const modes = [];
    for (const entry of model.reasoningModes || []) {
      const value = typeof entry === 'string' ? entry : entry?.id;
      if (value && !isDefaultAlias({ id: value, label: entry.label }) && !modes.some(mode => mode.id === value)) {
        modes.push({ id: value, label: entry.label || value.charAt(0).toUpperCase() + value.slice(1) });
      }
    }
    return modes;
  }

  function effectiveReasoningMode(selection, model) {
    const chosen = selection?.reasoningMode;
    if (chosen && chosen !== 'default') return chosen;
    const fallback = model?.defaultReasoningMode;
    return fallback && reasoningModes(model).some(mode => mode.id === fallback) ? fallback : '';
  }

  function reasoningModeClass(provider, id, label) {
    if (provider !== 'codex') return '';
    const mode = (id && id !== 'default' ? id : label).toLowerCase();
    return mode === 'ultra' || mode === 'persistent' ? 'model-' + mode : '';
  }

  function featuredModels(providerId, options) {
    let featured = options.filter(model => model.featured === true);
    if (!featured.length && providerId === 'claude') {
      // Aliases, explicit versions and older releases may arrive in any order.
      const latest = new Map();
      for (const model of options) {
        const version = /\b(fable|opus|sonnet|haiku)[\s._-]*(\d+)(?:[\s._-]+(\d{1,3})\b)?/i
          .exec([model.resolvedModel, model.label, model.id].join(' '));
        if (!version) continue;
        const family = version[1].toLowerCase();
        const major = Number(version[2]), minor = Number(version[3] || 0);
        const prior = latest.get(family);
        if (!prior || major > prior.major || (major === prior.major && minor > prior.minor)) {
          latest.set(family, { major, minor, model });
        }
      }
      for (const family of ['fable', 'opus', 'sonnet', 'haiku']) {
        if (latest.has(family)) featured.push(latest.get(family).model);
      }
    }
    if (providerId === 'codex') {
      const generations = options.map(model => Number(/\bgpt[- ](\d+)\b/i.exec(model.id)?.[1]) || 0);
      const newest = Math.max(0, ...generations);
      if (newest) featured = options.filter((model, index) => generations[index] === newest || model.featured === true);
      else if (!featured.length) featured = options.slice(0, 3);
    }
    if (!featured.length && options.length) featured = [options.find(model => model.isDefault) || options[0]];
    return featured;
  }

  function expandable(control, build, expanded, onToggle, initialWork) {
    const panel = node('div', 'cvp-reveal');
    const clip = node('div', 'cvp-clip');
    panel.append(clip);
    panel.id = 'cvp-section-' + ++nextPanel;
    control.setAttribute('aria-controls', panel.id);
    function setOpen(value) {
      if (value && !clip.firstChild) clip.append(build());
      control.setAttribute('aria-expanded', String(value));
      panel.classList.toggle('expanded', value);
      panel.inert = !value;
      panel.setAttribute('aria-hidden', String(!value));
    }
    expanders.set(control, setOpen);
    if (expanded && initialWork) initialWork.push(() => setOpen(true));
    else setOpen(expanded);
    control.addEventListener('click', () => {
      const open = control.getAttribute('aria-expanded') !== 'true';
      setOpen(open);
      onToggle(open);
    });
    return panel;
  }

  function modelList(items, build, draft) {
    const list = node('div', 'cvp-model-list');
    let index = 0;
    function append(deadline) {
      const fragment = document.createDocumentFragment();
      const end = Math.min(items.length, index + 24);
      do {
        fragment.append(build(items[index++]));
      } while (index < end && performance.now() < deadline);
      list.append(fragment);
      return index < items.length;
    }
    function scheduleNext() {
      requestAnimationFrame(() => {
        if (list.isConnected) appendBatch();
      });
    }
    function appendBatch() {
      if (append(performance.now() + 4)) scheduleNext();
    }
    if (items.length) {
      if (draft?.preparing) {
        draft.work.push(deadline => {
          if (append(deadline)) draft.afterMount.push(scheduleNext);
        });
      } else appendBatch();
    }
    return list;
  }

  function freeAIList(items, build) {
    const section = node('div', 'cvp-subcatalog');
    if (items.length <= 8) {
      section.append(modelList(items, build));
      return section;
    }
    const search = node('input', 'cvp-model-search');
    search.type = 'search';
    search.placeholder = 'Search FreeAI models';
    search.setAttribute('aria-label', search.placeholder);
    search.autocomplete = 'off';
    search.spellcheck = false;
    const results = node('div', 'cvp-matches');
    const empty = node('p', 'cvp-empty', 'No matching models');
    empty.setAttribute('role', 'status');
    const catalog = items.map(model => ({ model, key: [model.label, model.id].join(' ').toLowerCase() }));
    function filter() {
      const terms = search.value.toLowerCase().trim().split(/\s+/);
      const matches = terms[0] ? catalog.filter(({ key }) => terms.every(term => key.includes(term))).map(item => item.model) : items;
      results.replaceChildren(matches.length ? modelList(matches, build) : empty);
    }
    search.addEventListener('input', filter);
    search.addEventListener('keydown', event => {
      if (event.isComposing || !['Enter', 'ArrowDown'].includes(event.key)) return;
      // The worker picker can sit inside the Add agent form.
      event.preventDefault();
      const first = results.querySelector('.cvp-model-line');
      first?.focus();
      if (event.key === 'Enter') first?.click();
    });
    section.append(search, results);
    filter();
    return section;
  }

  function modelKey(providerId, modelId) {
    return JSON.stringify([providerId, modelId]);
  }

  function collapseOtherReasoningRows(host, expandedModel) {
    for (const row of host.querySelectorAll('.cvp-model-line[aria-expanded="true"]')) {
      if (row.dataset.reasoningModel !== expandedModel) expanders.get(row)(false);
    }
  }

  function modelRow(providerId, model, options, local, source) {
    const id = modelKey(providerId, model.id);
    const label = displayModelLabel(providerId, model.id, model.label);
    const selected = options.selection?.provider === providerId && options.selection.model === model.id;
    const wrap = node('div', 'cvp-model');
    const line = button('cvp-model-line');
    if (selected) line.classList.add('selected');
    const pick = mode => local.onSelect({ provider: providerId, model: model.id, reasoningMode: mode,
      ...(selected && options.selection.serviceTier && { serviceTier: options.selection.serviceTier }) });
    const name = node('span', 'cvp-name', label);
    if (source) name.append(node('small', 'cvp-model-source', source));
    line.append(name);
    const modes = reasoningModes(model);
    if (!modes.length) {
      line.setAttribute('aria-pressed', String(selected));
      line.addEventListener('click', () => pick(''));
      wrap.append(line);
      return wrap;
    }
    line.setAttribute('aria-label', 'Options for ' + label);
    line.dataset.reasoningModel = id;
    line.append(node('span', 'cvp-chevron'));
    const buildModes = () => {
      const list = node('div', 'cvp-modes');
      list.setAttribute('role', 'group');
      list.setAttribute('aria-label', label + ' reasoning');
      for (const mode of modes) {
        const choice = button('cvp-mode', mode.label);
        const modeClass = reasoningModeClass(providerId, mode.id, mode.label);
        if (modeClass) choice.classList.add(modeClass);
        choice.setAttribute('aria-pressed', String(selected && effectiveReasoningMode(options.selection, model) === mode.id));
        choice.addEventListener('click', () => pick(mode.id));
        list.append(choice);
      }
      return list;
    };
    wrap.append(line, expandable(line, buildModes, local.expandedModel === id, open => {
      local.expandedModel = open ? id : null;
      const host = line.closest('.cvp-picker');
      if (open && host) collapseOtherReasoningRows(host, id);
    }));
    return wrap;
  }

  function providerSection(group, options, local, draft) {
    const { id, label: name, providers } = group;
    const provider = providers[0];
    const current = providers.some(entry => entry.id === options.selection?.provider);
    const section = node('section', 'cvp-provider');
    section.toggleAttribute('data-current-provider', current);
    section.setAttribute('aria-label', name);
    const toggleGroup = button('cvp-provider-toggle');
    const identity = node('span', 'cvp-provider-identity');
    const logo = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS(logo.namespaceURI, 'use');
    logo.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#i-' + group.icon);
    logo.append(use);
    identity.append(logo, node('span', '', name));
    toggleGroup.append(identity, node('span', 'cvp-chevron'));
    section.append(toggleGroup);
    const build = () => {
      const contents = node('div', 'cvp-provider-models');
      const models = modelOptions(provider);
      if (group.local) {
        const installed = providers.flatMap(source => modelOptions(source).map(model => ({ source, model })));
        const currentIndex = installed.findIndex(({ source, model }) => source.id === options.selection?.provider && model.id === options.selection?.model);
        if (currentIndex > 0) installed.unshift(installed.splice(currentIndex, 1)[0]);
        if (installed.length) contents.append(modelList(installed,
          ({ source, model }) => modelRow(source.id, model, options, local, source.label || source.id), draft));
        else contents.append(node('p', 'cvp-empty', 'No local models found.'));
        const find = button('cvp-more cvp-find-local', 'Find local models');
        find.addEventListener('click', () => {
          local.onFindLocal?.();
          window.ConvokeLocalModels?.open();
        });
        contents.append(find);
      } else if (!models.length || !providerReady(provider)) {
        const message = provider?.status === 'checking' ? 'Checking models…' : provider?.message || 'No models available.';
        contents.append(node('p', 'cvp-empty', message));
      } else {
        // FreeAI uses the same OpenCode connection. Only group the rows in
        // the picker, keeping the full provider and model IDs for dispatch.
        const freeAI = new Map();
        const regular = provider.kind === 'opencode-cli' ? models.filter(model => {
          if (!model.id.startsWith('freeai/')) return true;
          freeAI.set(model.id, model);
          return false;
        }) : models;
        const featured = featuredModels(id, regular);
        const featuredSet = new Set(featured);
        const make = model => modelRow(id, model, options, local);
        if (featured.length) contents.append(modelList(featured, make, draft));
        function addSection(sectionId, label, items, renderList) {
          if (!items.length) return;
          const key = id + '/' + sectionId;
          const selected = current && items.find(model => model.id === options.selection?.model);
          const toggle = button('cvp-more', label);
          toggle.toggleAttribute('data-current-section', Boolean(selected));
          if (sectionId === 'freeai') toggle.append(node('span', 'cvp-catalog-count', String(items.length)));
          toggle.append(node('span', 'cvp-chevron'));
          contents.append(toggle, expandable(toggle, () => {
            if (selected) items.unshift(items.splice(items.indexOf(selected), 1)[0]);
            return renderList(items);
          }, Boolean(selected) || local.expanded.has(key), open => {
            if (open) local.expanded.add(key);
            else local.expanded.delete(key);
          }, draft?.preparing ? draft.afterMount : null));
        }
        addSection('older', 'More Models', regular.filter(model => !featuredSet.has(model)), items => {
          const more = modelList(items, make);
          more.classList.add('cvp-older');
          return more;
        });
        addSection('freeai', 'FreeAI', [...freeAI.values()], items => freeAIList(items, model => {
          const row = make(model);
          row.title = model.id;
          return row;
        }));
      }
      return contents;
    };
    const open = current || (local.groups.get(id) ?? (!group.local && !options.selection?.provider && id === options.providers?.[0]?.id));
    section.append(expandable(toggleGroup, build, open, expanded => local.groups.set(id, expanded),
      draft?.preparing ? draft.work : null));
    return section;
  }

  // A saved connection UUID alone proves neither the provider nor the account.
  // Offer an explicit re-selection, never send the draft to a guessed account.
  function appendRecovery(root, { providers, selection, onlyProvider }, local) {
    if (onlyProvider || !selection?.model || !selection.provider?.startsWith('connection-')) return;
    const previous = providers.find(item => item.id === selection.provider);
    if (previous && (previous.kind !== 'openai' || providerReady(previous))) return;
    for (const item of providers) {
      if (item.kind !== 'openai' || item.duplicateOf || !providerReady(item)) continue;
      const model = modelOptions(item).find(option => option.id === selection.model);
      if (!model) continue;
      const name = displayModelLabel(item.id, model.id, model.label);
      const use = button('cvp-provider-toggle cvp-recover', 'Use ' + item.label + ' · ' + name);
      const mode = reasoningModes(model).find(entry => entry.id === selection.reasoningMode);
      use.addEventListener('click', () => local.onSelect({ provider:item.id, model:model.id, reasoningMode:mode?.id || '' }));
      root.append(use);
    }
  }

  function hostState(host) {
    let local = hosts.get(host);
    if (!local) {
      local = { expanded: new Set(), groups: new Map() };
      hosts.set(host, local);
    }
    return local;
  }

  function matches(state, options, selectionKey) {
    return state?.providers === options.providers && state?.selectionKey === selectionKey &&
      state?.onlyProvider === options.onlyProvider;
  }

  function prepare(host, options, deadline) {
    if (!host?.isConnected || !host.hidden) return true;
    const end = performance.now() + Math.min(4, deadline?.timeRemaining() ?? 4);
    const local = hostState(host);
    const selectionKey = JSON.stringify(options.selection);
    if (matches(local, options, selectionKey) && host.firstChild) {
      local.draft = null;
      return true;
    }
    // Reuse one detached draft for the current catalog and selection.
    let draft = local.draft;
    if (!draft || !matches(draft, options, selectionKey)) {
      draft = { providers: options.providers, onlyProvider: options.onlyProvider, selectionKey, root: document.createDocumentFragment(),
        work: [], afterMount: [], preparing: true };
      draft.work.push(() => {
        appendRecovery(draft.root, options, local);
        for (const group of providerGroups(options.providers)) {
          if (options.onlyProvider && group.id !== options.onlyProvider) continue;
          draft.work.push(() => draft.root.append(providerSection(group, options, local, draft)));
        }
      });
      local.draft = draft;
    }
    while (draft.work.length && performance.now() < end) draft.work.shift()(end);
    return !draft.work.length;
  }

  function cancelPreparation(host) {
    const local = hosts.get(host);
    if (local) local.draft = null;
  }

  function revealCurrent(host, local, opening, selection) {
    const provider = host.querySelector('[data-current-provider]') || (opening && !selection?.provider ? host.firstElementChild : null);
    const path = new Set();
    if (provider) {
      for (const selector of ['.cvp-provider-toggle', '[data-current-section]']) {
        const control = provider.querySelector(selector);
        expanders.get(control)?.(true);
        if (control) path.add(control);
      }
      const model = provider.querySelector('.cvp-model-line.selected');
      if (model?.dataset.reasoningModel && model.dataset.reasoningModel === local.expandedModel) {
        expanders.get(model)?.(true);
        path.add(model);
      }
    }
    if (opening) {
      for (const control of host.querySelectorAll('[aria-expanded="true"]')) {
        if (!path.has(control)) expanders.get(control)?.(false);
      }
    }
  }

  function scrollToSelection(host, local, { selection, providers }) {
    local.cancelScroll?.();
    const item = providers?.find(provider => provider.id === selection?.provider);
    if (!providerReady(item) || !modelOptions(item).some(model => model.id === selection.model)) return;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const move = () => {
      if (host.hidden || !host.isConnected) return cancel();
      const row = host.querySelector('.cvp-model-line.selected');
      if (!row?.getClientRects().length) return;
      const container = host.getBoundingClientRect();
      const visible = row.parentElement.getBoundingClientRect();
      const target = visible.height < host.clientHeight ? visible : row.getBoundingClientRect();
      if (target.top < container.top + 6 || target.bottom > container.bottom - 6) {
        host.scrollTop += target.top - container.top - Math.max(6, (host.clientHeight - target.height) / 2);
      }
      cancel();
    };
    const observer = new MutationObserver(move);
    observer.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
    const frame = requestAnimationFrame(move);
    controller.signal.addEventListener('abort', () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      if (local.cancelScroll === cancel) local.cancelScroll = null;
    }, { once: true });
    local.cancelScroll = cancel;
    for (const event of ['pointerdown', 'wheel', 'keydown']) host.addEventListener(event, cancel, { signal: controller.signal });
  }

  function render(host, options, { opening = false } = {}) {
    if (!host) return;
    const local = hostState(host);
    if (opening) {
      local.expanded.clear();
      local.groups.clear();
    }
    local.onSelect = options.onSelect;
    local.onFindLocal = options.onFindLocal;
    const selectionKey = JSON.stringify(options.selection);
    if (opening || local.selectionKey !== selectionKey) {
      const { provider, model } = options.selection ?? {};
      local.expandedModel = provider && model ? modelKey(provider, model) : null;
    }
    const draft = local.draft;
    local.draft = null;
    if (!matches(local, options, selectionKey) || !host.firstChild) {
      local.providers = options.providers;
      local.onlyProvider = options.onlyProvider;
      local.selectionKey = selectionKey;
      host.classList.add('cvp-picker');
      if (draft && matches(draft, options, selectionKey)) {
        draft.preparing = false;
        while (draft.work.length) draft.work.shift()(performance.now() + 4);
        host.replaceChildren(draft.root);
        for (const start of draft.afterMount.splice(0)) start();
        collapseOtherReasoningRows(host, local.expandedModel);
      } else {
        const root = document.createDocumentFragment();
        appendRecovery(root, options, local);
        for (const group of providerGroups(options.providers)) {
          if (options.onlyProvider && group.id !== options.onlyProvider) continue;
          root.append(providerSection(group, options, local));
        }
        host.replaceChildren(root);
      }
    }
    // Menu nodes are cached between openings. A previous filter must not
    // hide the current selection or interfere with scrollToSelection.
    if (opening) {
      for (const input of host.querySelectorAll('.cvp-model-search')) {
        if (!input.value) continue;
        input.value = '';
        input.dispatchEvent(new Event('input'));
      }
    }
    revealCurrent(host, local, opening, options.selection);
    if (opening) scrollToSelection(host, local, options);
  }

  window.convokePickers = { render, prepare, cancelPreparation, isSelectableModel, isDefaultAlias, isLocalProvider, reasoningModes, effectiveReasoningMode, reasoningModeClass, providerReady, modelOptions, displayModelLabel, modelChanged, providerIcon, providerGroups };
})();
