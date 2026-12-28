'use strict';

(() => {
  let dialog;
  let list;
  let search;
  let details;
  let close;
  let status;
  let catalog = [];
  let providers = [];
  let selected;
  let loading = false;
  let busy = false;
  let viewId = 0;
  const signingIn = new Set();
  let loadError = '';
  let acceptState;
  let catalogRequest;
  let providersSignature;
  let freeAiAttempt;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function button(className, text) {
    const node = element('button', className, text);
    node.type = 'button';
    return node;
  }

  function icon(id) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-' + id);
    svg.append(use);
    return svg;
  }

  function authMode(option) {
    return String(option.authMode || (option.group === 'Local models' ? 'local' : option.needsKey || option.optionalKey ? 'api-key' : 'cli')).toLowerCase();
  }

  function authLabel(option) {
    if (option.managed && option.installed === false && option.checked) return 'Install in Convoke';
    if (option.authLabel) return option.authLabel;
    if (option.kind === 'aider-cli') return 'Environment credentials';
    const mode = authMode(option);
    if (mode === 'cli' || mode === 'subscription') return 'CLI sign-in';
    if (mode === 'local') return 'Local server';
    if (mode === 'environment' || mode === 'credentials') return 'Environment credentials';
    return option.optionalKey ? 'Optional API key' : 'API key';
  }

  function connections(option) {
    return providers.filter(provider => !provider.duplicateOf && (provider.id === option.kind || provider.kind === option.kind));
  }

  function freeAiProvider() {
    return providers.find(provider => provider.kind === 'opencode-cli' && provider.freeai?.connected);
  }

  function freeAiReady(provider) {
    return provider?.freeai?.connected && !provider.freeai.message &&
      window.convokePickers.modelOptions(provider).some(model => model.id.startsWith('freeai/'));
  }

  function setStatus(text, error = false) {
    status.textContent = text;
    status.classList.toggle('failed', error);
  }

  function errorText(error, secret) {
    const message = String(error?.message || error || 'Something went wrong.')
      .replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
    return secret ? message.split(secret).join('[redacted]') : message;
  }

  function drawList() {
    const query = search.value.toLowerCase().trim();
    const groups = new Map();
    for (const option of catalog) {
      const group = option.group || 'Providers';
      const haystack = [option.label, group, authLabel(option), option.description].filter(Boolean).join(' ').toLowerCase();
      if (!query.split(/\s+/).every(word => haystack.includes(word))) continue;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(option);
    }
    const rows = document.createDocumentFragment();
    for (const [name, choices] of groups) {
      const group = element('section', 'cvpc-option-group');
      group.append(element('h3', '', name));
      for (const option of choices) {
        const freeAi = option.kind === 'freeai';
        const choice = button('cvpc-option' + (freeAi ? ' cvpc-child' : ''));
        const label = element('span', 'cvpc-option-text');
        label.append(element('strong', '', option.label), element('small', '', authLabel(option)));
        choice.append(icon(freeAi ? 'globe' : window.convokePickers.providerIcon({ kind: option.kind, local: authMode(option) === 'local' })), label);
        if (freeAi ? freeAiReady(freeAiProvider()) : connections(option).some(window.convokePickers.providerReady)) {
          const ready = icon('check');
          ready.classList.add('cvpc-ready');
          label.append(element('span', 'sr-only', 'Connected'));
          choice.append(ready);
        }
        choice.setAttribute('aria-pressed', String(selected?.kind === option.kind));
        choice.dataset.kind = option.kind;
        choice.disabled = busy;
        choice.addEventListener('click', () => {
          if (selected?.kind === option.kind) return;
          selected = option;
          drawList();
          drawDetails();
          list.querySelector('[aria-pressed="true"]')?.focus();
        });
        group.append(choice);
      }
      rows.append(group);
    }
    if (!groups.size) rows.append(element('p', 'cvpc-note', loading ? 'Loading providers…' : loadError || 'No matching providers.'));
    list.replaceChildren(rows);
  }

  function connectionRows(option) {
    const block = element('div', 'cvpc-connections');
    const saved = connections(option);
    for (const provider of saved) {
      const row = element('div', 'cvpc-connection');
      const description = element('div');
      const ready = window.convokePickers.providerReady(provider);
      const count = window.convokePickers.modelOptions(provider).length;
      description.append(element('strong', '', provider.label || option.label));
      const message = ready
        ? count + (count === 1 ? ' model available' : ' models available')
        : provider.message || 'Connection unavailable';
      description.append(element('small', '', message));
      row.append(description);
      if (provider.removable || provider.id.startsWith('connection-')) {
        const remove = button('outline-button', 'Disconnect');
        remove.disabled = busy;
        remove.addEventListener('click', () => void disconnect(provider.id));
        row.append(remove);
      }
      block.append(row);
    }
    if (option.kind === 'openai' && saved.length) {
      const previous = details.querySelector('.cvpc-key-target')?.value;
      const target = element('select', 'cvpc-key-target');
      target.name = 'connectionId';
      target.setAttribute('aria-label', 'Where to save the OpenAI API key');
      for (const provider of saved) {
        const choice = element('option', '', 'Update ' + provider.label);
        choice.value = provider.id;
        target.append(choice);
      }
      const separate = element('option', '', 'Add a separate connection');
      separate.value = '';
      target.append(separate);
      if (previous === '' || saved.some(item => item.id === previous)) target.value = previous;
      else if (saved.length > 1) target.value = '';
      block.append(target);
    }
    return block;
  }

  function appendField(fields, name, label, { type = 'text', value = '', placeholder = '', required = true } = {}) {
    const input = element('input');
    input.name = name;
    input.id = 'provider-field-' + name;
    input.type = type;
    input.defaultValue = value;
    input.placeholder = placeholder;
    input.required = required;
    input.autocomplete = type === 'password' ? 'new-password' : 'off';
    input.spellcheck = false;
    const caption = element('label', '', label);
    caption.htmlFor = input.id;
    fields.append(caption, input);
    return input;
  }

  function setBusy(value) {
    busy = value;
    search.disabled = value;
    for (const control of dialog.querySelectorAll('button, input, select')) {
      if (control !== close) control.disabled = value || (control.dataset.setupKind && signingIn.has(control.dataset.setupKind));
    }
  }

  function applyResult(result) {
    if (result?.state) {
      providers = result.state.providers ?? providers;
      acceptState?.(result.state);
    }
  }

  function probeCli(option, view, form) {
    form.append(element('p', 'cvpc-note', 'Checking this computer for ' + option.label + '…'));
    details.append(form);
    option.probe ??= window.convoke.providerCliInstalled({ kind:option.kind }).catch(() => undefined);
    void option.probe.then(installed => {
      option.installed = installed;
      option.checked = true;
      delete option.probe;
      if (!dialog.open || !catalog.includes(option)) return;
      drawList();
      if (selected === view) drawDetails();
    });
  }

  function cancelFreeAi() {
    const attempt = freeAiAttempt;
    if (!attempt) return;
    freeAiAttempt = null;
    if (attempt.browser) void window.convoke.cancelFreeAiLogin({ code:attempt.code }).catch(() => {});
    setBusy(false);
    if (dialog.open) { drawList(); drawDetails(); }
  }

  async function connectFreeAi(option, method, apiKey) {
    if (busy || signingIn.has(option.kind)) return;
    const attempt = {};
    freeAiAttempt = attempt;
    const current = () => freeAiAttempt === attempt && dialog.open;
    setBusy(true);
    setStatus('');
    const progress = element('p', 'cvpc-note');
    progress.setAttribute('role', 'status');
    details.replaceChildren(progress);
    details.parentElement.scrollTop = 0;
    let message;
    let failed = false;
    try {
      if (method !== 'disconnect' && option.managed && option.installed === false) {
        progress.textContent = 'Installing OpenCode 2 for your account…';
        await window.convoke.installProviderCli({ kind:option.kind });
        option.installed = true;
        if (!current()) return;
      }
      let result;
      if (method === 'browser') {
        attempt.browser = true;
        progress.textContent = 'Opening FreeAI in your browser…';
        const cancel = button('outline-button', 'Cancel');
        cancel.addEventListener('click', cancelFreeAi);
        const actions = element('div', 'cvpc-actions');
        actions.append(cancel);
        details.append(actions);
        cancel.focus();
        const { code } = await window.convoke.startFreeAiLogin();
        if (!current()) return;
        attempt.code = code;
        progress.textContent = 'Approve the connection on FreeAI.com only if the code matches.';
        progress.append(element('strong', 'cvpc-code', code));
        result = await window.convoke.finishFreeAiLogin({ code });
      } else {
        progress.textContent = method === 'disconnect' ? 'Disconnecting FreeAI…' : 'Checking FreeAI and loading models…';
        result = await window.convoke.connectProvider({ kind:option.kind, freeai:method !== 'disconnect',
          ...(method === 'manual' && { apiKey }) });
      }
      if (!current() && method === 'browser') return;
      applyResult(result);
      const connection = result?.provider?.freeai;
      if (method === 'disconnect') {
        failed = Boolean(connection?.connected);
        message = failed ? 'Could not disconnect FreeAI.' : 'FreeAI disconnected.';
      } else {
        failed = !freeAiReady(result?.provider);
        message = connection?.message ? errorText(connection.message, apiKey)
          : failed ? 'Could not verify FreeAI.' : 'Choose OpenCode → FreeAI in the model picker.';
      }
    } catch (error) {
      failed = true;
      message = errorText(error, apiKey);
    } finally {
      if (freeAiAttempt === attempt) {
        freeAiAttempt = null;
        setBusy(false);
        if (dialog.open) {
          drawList();
          drawDetails();
          setStatus(message, failed);
          status.scrollIntoView({ block:'nearest' });
        }
      }
    }
  }

  function drawFreeAi(option, form) {
    const provider = freeAiProvider();
    if (option.managed && !option.checked) return probeCli(option, selected, form);
    if (provider) {
      const count = window.convokePickers.modelOptions(provider).filter(model => model.id.startsWith('freeai/')).length;
      const state = element('div', 'cvpc-connection');
      const label = element('div');
      label.append(element('strong', '', freeAiReady(provider) ? 'Connected' : 'Needs attention'), element('small', '', provider.freeai.message ||
        count + (count === 1 ? ' model available' : ' models available')));
      const disconnect = button('outline-button', 'Disconnect FreeAI');
      disconnect.addEventListener('click', () => void connectFreeAi(option, 'disconnect'));
      state.append(label, disconnect);
      form.append(state);
    }
    if (signingIn.has(option.kind)) {
      form.append(element('p', 'cvpc-note', 'Finish connecting OpenCode before adding FreeAI.'));
      details.append(form);
      return;
    }
    const install = option.managed && option.installed === false;
    if (install) form.append(element('p', 'cvpc-note', 'Connecting will install a private copy of OpenCode 2 for your account.'));
    form.append(element('p', 'cvpc-note', 'Choose FreeAI models under OpenCode. Some providers may train on your prompts. Keep private code and secrets out of requests.'));
    const actions = element('div', 'cvpc-actions');
    const browser = button('primary-button', provider ? 'Reconnect in browser' : 'Connect in browser');
    browser.addEventListener('click', () => void connectFreeAi(option, 'browser'));
    actions.append(browser);
    if (option.freeaiTokenAvailable) {
      const existing = button('outline-button', 'Use saved token');
      existing.addEventListener('click', () => void connectFreeAi(option, 'existing'));
      actions.append(existing);
    }
    const manual = element('details', 'cvpc-manual');
    const fields = element('div', 'fields');
    const input = appendField(fields, 'apiKey', 'FreeAI API token', { type:'password' });
    const tokenPage = button('outline-button', 'Create token ↗');
    tokenPage.addEventListener('click', async () => {
      try { await window.convoke.openExternal({ url:'https://www.freeai.com/settings/api' }); }
      catch { if (tokenPage.isConnected) setStatus('Open https://www.freeai.com/settings/api to create a token.', true); }
    });
    const save = button('primary-button', provider ? 'Replace token' : 'Connect with token');
    save.type = 'submit';
    const buttons = element('div', 'cvpc-actions');
    buttons.append(tokenPage, save);
    manual.append(element('summary', '', 'Use an API token'), fields, buttons);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const token = input.value.trim();
      input.value = '';
      if (!token) { input.focus(); return; }
      void connectFreeAi(option, 'manual', token);
    });
    form.append(actions, manual);
    details.append(form);
  }

  async function disconnect(id) {
    if (busy) return;
    const requestedView = viewId;
    setStatus('Disconnecting…');
    setBusy(true);
    let message = 'Provider disconnected.';
    let failed = false;
    try {
      applyResult(await window.convoke.disconnectProvider({ id }));
    } catch (error) {
      message = errorText(error);
      failed = true;
    }
    setBusy(false);
    if (dialog.open && requestedView === viewId) {
      drawList();
      drawDetails();
      setStatus(message, failed);
    }
  }

  async function connect(option, form) {
    if (busy) return;
    const requestedView = viewId;
    const values = Object.fromEntries(new FormData(form));
    setStatus('Checking connection…');
    setBusy(true);
    let failed = false;
    let message;
    try {
      const result = await window.convoke.connectProvider({ kind: option.kind, ...values });
      applyResult(result);
      const provider = result?.provider;
      const ready = window.convokePickers.providerReady(provider);
      failed = !ready;
      message = ready ? (provider.label || option.label) + ' connected.' : provider?.message || 'Provider is unavailable.';
      if (ready) form.reset();
    } catch (error) {
      failed = true;
      message = errorText(error, values.apiKey);
    }
    setBusy(false);
    if (dialog.open && requestedView === viewId) {
      drawList();
      const rows = details.querySelector('.cvpc-connections');
      rows?.replaceWith(connectionRows(option));
      setStatus(message, failed);
    }
  }

  async function installAndConnect(option, form) {
    const { kind } = option;
    if (signingIn.has(kind)) return;
    const current = () => dialog.open && selected === option;
    signingIn.add(kind);
    const needsInstall = option.installed === false;
    setStatus(needsInstall ? 'Downloading and installing ' + option.label + '…' : 'Checking for an existing sign-in…');
    for (const control of form.querySelectorAll('button')) control.disabled = true;
    let signIn = false;
    let failure;
    let connected;
    try {
      if (needsInstall) {
        await window.convoke.installProviderCli({kind});
        option.installed = true;
        if (current()) setStatus('Installed. Checking for an existing sign-in…');
      }
      try {
        const result = await window.convoke.connectProvider({kind});
        applyResult(result);
        connected = result.provider;
      } catch (error) {
        // Never launch a login window after the user has left this provider.
        const message = errorText(error);
        if (/sign[ -]?in|log[ -]?in|unauthenticated|not authenticated|authentication required|not connected/i.test(message)) signIn = true;
        else throw error;
      }
    } catch (error) {
      failure = errorText(error);
    } finally {
      signingIn.delete(kind);
      if (dialog.open) drawList();
      if (dialog.open && selected?.parent === option) drawDetails();
    }
    if (!dialog.open || selected?.kind !== kind) return;
    if (selected !== option) selected.checked = false;
    drawDetails();
    if (!current()) return;
    if (failure) setStatus(failure, true);
    else if (signIn) await beginSetup(option, details.querySelector('[data-setup-kind]'));
    else if (connected) setStatus((connected.label || option.label) + ' connected.');
  }

  async function beginSetup(option, control) {
    if (signingIn.has(option.kind)) return;
    signingIn.add(option.kind);
    control.disabled = true;
    const manual = option.managed && option.installed === false;
    setStatus(!manual && option.setupLabel === 'Log in'
      ? (option.kind === 'codex' ? 'Complete ChatGPT sign-in in your browser. Convoke will check the connection when sign-in finishes.'
        : option.kind === 'copilot-cli' ? 'Authorize GitHub Copilot in your browser. Convoke will check your login automatically.'
        : option.kind === 'gemini-cli' || option.kind === 'antigravity-cli'
        ? 'Complete Google sign-in, then select Check connection.'
        : 'Complete sign-in in the browser or terminal. Convoke will check the connection when the sign-in command finishes.')
      : 'Opening official setup…');
    try {
      const result = await window.convoke.startProviderSetup({ kind: option.kind, manual });
      applyResult(result);
      if (selected?.kind !== option.kind || !dialog.open || busy) return;
      if (result.verify) {
        const provider = result.provider;
        const ready = window.convokePickers.providerReady(provider) && window.convokePickers.modelOptions(provider).length > 0;
        if (ready) { drawList(); drawDetails(); }
        const failure = provider?.authenticated === false
          ? 'The sign-in command finished, but Convoke could not confirm the saved login.'
          : 'The sign-in command finished, but Convoke could not load models. Check the connection to try again.';
        setStatus(ready ? (provider.label || option.label) + ' connected.' : failure, !ready);
      } else if (result.message) setStatus(result.message, result.failed === true);
    } catch (error) {
      if (dialog.open && selected?.kind === option.kind && !busy) setStatus(errorText(error), true);
    } finally {
      signingIn.delete(option.kind);
      if (dialog.open && selected?.parent === option) drawDetails();
      if (selected?.kind === option.kind && !busy) {
        const setup = details.querySelector('[data-setup-kind]');
        if (setup) setup.disabled = false;
        const connect = details.querySelector('[data-connect-cli]');
        if (connect) connect.disabled = false;
      }
    }
  }

  function drawDetails() {
    details.replaceChildren();
    details.parentElement.scrollTop = 0;
    setStatus('');
    if (!selected) {
      details.append(element('p', 'cvpc-note', loading ? 'Loading providers…' : 'Choose a provider to see its connection options.'));
      return;
    }
    const option = selected;
    const mode = authMode(option);
    const form = element('form', 'cvpc-form');
    const header = element('div', 'cvpc-provider-header');
    const mark = element('span', 'cvpc-provider-icon');
    mark.append(icon(option.kind === 'freeai' ? 'globe' : window.convokePickers.providerIcon({ kind: option.kind, local: mode === 'local' })));
    const title = element('div');
    title.append(element('h3', '', option.label), element('p', 'cvpc-auth-label', authLabel(option)));
    header.append(mark, title);
    form.append(header);
    if (option.kind === 'freeai') return drawFreeAi(option.parent, form);
    if (option.description) form.append(element('p', 'cvpc-note', option.description));
    if (mode === 'web') {
      const launch = button('primary-button', 'Open ' + option.label);
      launch.addEventListener('click', () => {
        dialog.close();
        void window.convokeWebSidebar.openProvider(option.kind);
      });
      form.append(launch);
      details.append(form);
      return;
    }
    form.append(connectionRows(option));
    if (option.available === false || option.supported === false) {
      const message = option.message || 'This connection method is unavailable.';
      if (message !== option.description) form.append(element('p', 'cvpc-note', message));
    } else {
      const fields = element('div', 'fields');
      if (option.needsKey || option.optionalKey) appendField(fields, 'apiKey', option.keyLabel || 'API key', {
        type: 'password', required: option.needsKey === true,
      });
      if (option.needsUrl) appendField(fields, 'baseUrl', option.urlLabel || 'Endpoint URL', { value: option.defaultUrl || '' });
      if (option.needsModel) appendField(fields, 'model', option.modelLabel || 'Model ID', { placeholder: option.modelPlaceholder || '' });
      if (fields.childElementCount) form.append(fields);
      const actions = element('div', 'cvpc-actions');
      const guided = option.managed && !connections(option).some(window.convokePickers.providerReady);
      if (guided && !option.checked) return probeCli(option, option, form);
      const install = guided && option.installed === false;
      if (guided) {
        const note = install
          ? 'Convoke will install a private copy of the official CLI for your account and check for a saved login. Your other installations stay unchanged.'
          : 'Convoke will use your saved login or guide you through sign-in.';
        form.append(element('p', 'cvpc-note', note));
        const start = button('primary-button', install ? 'Install and connect' : 'Connect');
        start.dataset.connectCli = option.kind;
        start.disabled = signingIn.has(option.kind);
        start.addEventListener('click', () => void installAndConnect(option, form));
        actions.append(start);
      }
      const setupFirst = !guided && option.setupLabel && !fields.childElementCount;
      if (option.setupLabel) {
        const setup = button(setupFirst ? 'primary-button' : 'outline-button', install ? 'Manual setup' : option.setupLabel);
        setup.dataset.setupKind = option.kind;
        setup.disabled = signingIn.has(option.kind);
        setup.addEventListener('click', () => void beginSetup(option, setup));
        actions.append(setup);
      }
      const action = button(setupFirst ? 'outline-button' : 'primary-button', ['cli', 'local', 'subscription'].includes(mode) ? 'Check connection' : 'Connect');
      action.type = 'submit';
      if (!guided) actions.append(action);
      if (option.kind === 'ollama') {
        const browse = button('outline-button', 'Find local models');
        browse.addEventListener('click', () => {
          dialog.close();
          window.ConvokeLocalModels.open();
        });
        actions.append(browse);
      }
      form.append(actions);
    }
    form.addEventListener('submit', event => {
      event.preventDefault();
      void connect(option, form);
    });
    details.append(form);
  }

  function prepare() {
    dialog = document.getElementById('provider-connections-dialog');
    if (!dialog || close) return;
    const shell = element('div', 'cvpc-shell');
    const heading = element('div', 'cvpc-heading');
    const title = element('h2', '', 'Add provider');
    title.id = 'provider-connections-heading';
    close = button('icon-button compact');
    close.title = 'Close';
    close.setAttribute('aria-label', 'Close');
    close.append(icon('close'));
    close.addEventListener('click', () => dialog.close());
    heading.append(title, close);
    const main = element('div', 'cvpc-main');
    const catalogPanel = element('div', 'cvpc-catalog');
    const searchBox = element('div', 'cvpc-search-box');
    search = element('input', 'cvpc-search');
    search.type = 'search';
    search.placeholder = 'Search providers';
    search.setAttribute('aria-label', 'Search providers');
    search.autocomplete = 'off';
    search.addEventListener('input', () => {
      drawList();
      list.scrollTop = 0;
    });
    list = element('div', 'cvpc-options');
    searchBox.append(icon('search'), search);
    catalogPanel.append(searchBox, list);
    const configuration = element('div', 'cvpc-configuration');
    details = element('div');
    status = element('p', 'cvpc-status');
    status.setAttribute('role', 'status');
    configuration.append(details, status);
    main.append(catalogPanel, configuration);
    shell.append(heading, main);
    dialog.replaceChildren(shell);
    dialog.addEventListener('close', () => {
      if (dialog.open) return;
      cancelFreeAi();
      details.replaceChildren();
      setStatus('');
    });
  }

  async function open(preferredKind) {
    prepare();
    if (!dialog || dialog.open) return;
    cancelFreeAi();
    viewId += 1;
    catalog = [];
    selected = null;
    loading = true;
    loadError = '';
    search.value = '';
    drawList();
    drawDetails();
    dialog.showModal();
    search.focus();
    const request = Promise.resolve().then(() => window.convoke.providerOptions());
    catalogRequest = request;
    try {
      const options = await request;
      if (catalogRequest !== request) return;
      if (!Array.isArray(options)) throw new Error('The provider catalog is unavailable.');
      catalog = [...options];
      const index = catalog.findIndex(option => option.kind === 'opencode-cli' && option.available !== false && option.supported !== false);
      if (index >= 0) {
        const parent = catalog[index];
        catalog.splice(index + 1, 0, { kind:'freeai', label:'FreeAI', authLabel:'Via OpenCode', group:parent.group, parent,
          description:'FreeAI.com Free AI models' });
      }
      if (window.convokeWeb?.open && window.convokeWebSidebar?.openProvider) {
        for (const [kind, label] of [['freebuff','Freebuff'],['freecode','Freecode']]) {
          catalog.push({ kind, label, group:'Web providers', authMode:'web', authLabel:'Interactive workspace',
            description:'Use ' + label + ' in its own Convoke tab. Sign in there to access its models and projects. This workspace uses its own chat, tools and permissions.' });
        }
      }
      selected = catalog.find(option => option.kind === preferredKind) ?? null;
    } catch (error) {
      if (catalogRequest !== request) return;
      catalog = [];
      loadError = errorText(error);
    } finally {
      if (catalogRequest === request) {
        loading = false;
        if (dialog.open) {
          drawList();
          drawDetails();
          if (selected && document.activeElement === search) list.querySelector('[aria-pressed="true"]')?.focus();
        }
      }
    }
  }

  function render(state, onState) {
    acceptState = onState;
    const next = state.providers ?? [];
    if (providers === next) return;
    providers = next;
    if (!dialog?.open || busy) return;
    const signature = JSON.stringify(providers.map(({ id, kind, label, installed, authenticated, status, message, models, freeai }) =>
      [id, kind, label, installed, authenticated, status, message, models?.length, freeai?.connected, freeai?.message]));
    if (signature === providersSignature) return;
    providersSignature = signature;
    const activeOption = list.contains(document.activeElement) ? document.activeElement.dataset.kind : '';
    drawList();
    if (activeOption) [...list.querySelectorAll('button')].find(choice => choice.dataset.kind === activeOption)?.focus();
    if (selected?.kind === 'freeai' && !details.querySelector('.cvpc-manual')?.open) drawDetails();
    if (selected) details.querySelector('.cvpc-connections')?.replaceWith(connectionRows(selected));
  }

  window.convokeProviderConnections = { open, render };
})();
