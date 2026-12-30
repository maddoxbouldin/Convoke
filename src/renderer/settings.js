(() => {
  'use strict';

  const pages = [
    ['usage', 'Usage', 'chart', 'Check provider limits, balances, and reported token usage.'],
    ['analytics', 'Analytics', 'activity', 'Explore activity and costs across your saved conversations.'],
    ['appearance', 'Appearance', 'appearance', 'Choose how Convoke looks on this device.'],
    ['personalization', 'Personalization', 'personalization', 'Set chat behavior, reply preferences, and agent instructions.'],
    ['remote-control', 'Remote Control', 'phone', 'Connect your phone to this Convoke workspace.'],
    ['command-line', 'Command Line', 'terminal', 'Chat and manage phone access from your terminal with the Convoke CLI.'],
    ['storage', 'Storage', 'archive', 'Manage conversation folders and ZIP archives.'],
    ['mcp', 'MCP servers', 'mcp', 'Manage Model Context Protocol connections for your agents.'],
    ['git', 'Git', 'fork', 'Set defaults for worktrees, pull requests, merges, and pushes.'],
    ['shortcuts', 'Keyboard shortcuts', 'keyboard', 'Assign shortcuts and choose which ones are active.'],
    ['skills', 'Skills', 'skills', 'Manage reusable instructions that agents can load when needed.'],
    ['plugins', 'Plugins', 'archive', 'Import bundles of skills and MCP server configurations.'],
  ];

  const icons = {
    activity: 'M3 19.5h18M4 15l5-5 4 3 7-8m-4 0h4v4',
    appearance: 'M12 3.5a8.5 8.5 0 0 0 0 17h1a1.8 1.8 0 0 0 1.3-3.1 1.1 1.1 0 0 1 .8-1.9h2.2a3 3 0 0 0 3.2-3.1A8.5 8.5 0 0 0 12 3.5ZM7 12h.1m3-4h.1m4.2.2h.1m3.1 3h.1',
    personalization: 'M5 6h14M5 12h14M5 18h14M9 4v4m6 2v4m-5 2v4',
    mcp: 'M9 3.5v4m6-4v4M7 7.5h10V11a5 5 0 0 1-10 0V7.5Zm5 8.5v4.5',
    keyboard: 'M4 6h16a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 20 18H4a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 4 6Zm2.5 4h.1m3.6 0h.1m3.6 0h.1m3.6 0h.1M7 14h.1m2.8 0h4.2m2.8 0h.1',
    skills: 'M12 3.5 3.5 8l8.5 4.4 8.5-4.4L12 3.5ZM3.5 12l8.5 4.4 8.5-4.4m-17 4 8.5 4.4 8.5-4.4',
    back: 'm13 6-6 6 6 6m-6-6h13',
    gear: 'M10 3.5h4l.5 2a7 7 0 0 1 1.6.9l2-.6 2 3.4-1.4 1.5a7 7 0 0 1 0 1.8l1.4 1.5-2 3.4-2-.6a7 7 0 0 1-1.6.9l-.5 2.3h-4l-.5-2.3a7 7 0 0 1-1.6-.9l-2 .6-2-3.4 1.4-1.5a7 7 0 0 1 0-1.8L3.9 9.2l2-3.4 2 .6a7 7 0 0 1 1.6-.9l.5-2ZM15 11.8a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z',
  };

  const panels = new Map();
  const tabButtons = new Map();
  let container;
  let scroller;
  let options = {};
  let preferences = null;
  let loadingPreferences = null;
  let pendingUpdate = Promise.resolve();
  let activeTab = 'usage';
  let previousFocus;
  let capture = null;
  let refreshColors;
  let refreshDictationModels;
  let closeFontPicker;
  let refreshMcpServers;
  let refreshSkills;
  let refreshConversationStorage;
  let refreshRemoteControl;
  let refreshCommandLine;

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content != null) node.textContent = content;
    return node;
  }

  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    if (Object.hasOwn(icons, name)) {
      const path = document.createElementNS(ns, 'path');
      svg.setAttribute('viewBox', '0 0 24 24');
      path.setAttribute('d', icons[name]);
      svg.append(path);
    } else {
      const use = document.createElementNS(ns, 'use');
      use.setAttribute('href', '#i-' + name);
      svg.append(use);
    }
    return svg;
  }

  function button(label, callback, className = 'outline-button') {
    const node = element('button', className, label);
    node.type = 'button';
    if (callback) node.addEventListener('click', callback);
    return node;
  }

  function status() {
    const line = element('p', 'settings-status');
    line.setAttribute('role', 'status');
    line.hidden = true;
    return line;
  }

  function message(line, text = '', error = false) {
    line.textContent = text;
    line.hidden = !text;
    line.classList.toggle('settings-error', error);
  }

  function errorText(error) {
    return (error?.message || String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
  }

  function request(method, payload) {
    if (typeof window.convoke?.[method] !== 'function') throw new Error('Convoke’s settings connection is unavailable.');
    return window.convoke[method](payload);
  }

  function adoptPreferences(next) {
    preferences = next;
    options.onPreferences?.(next);
  }

  function loadPreferences() {
    if (preferences) return Promise.resolve(preferences);
    if (!loadingPreferences) {
      loadingPreferences = Promise.resolve().then(async () => {
        try {
          adoptPreferences(await request('getPreferences'));
          return preferences;
        } finally {
          loadingPreferences = null;
        }
      });
    }
    return loadingPreferences;
  }

  function savePreferences(section, values, line) {
    message(line, 'Saving…');
    const operation = pendingUpdate.then(async () => {
      try {
        const previousMcpServers = section === 'mcpServers' ? preferences.mcpServers || [] : undefined;
        adoptPreferences(await request('updatePreferences', { section, values: typeof values === 'function' ? values() : values,
          ...(previousMcpServers && { previousMcpServers }) }));
        message(line, 'Saved.');
        return true;
      } catch (error) {
        message(line, errorText(error), true);
        return false;
      }
    });
    pendingUpdate = operation;
    return operation;
  }

  function group(parent, title, detail = '') {
    const box = element('section', 'settings-group');
    const heading = element('div', 'settings-group-heading');
    heading.append(element('h3', '', title));
    if (detail) heading.append(element('p', 'settings-muted', detail));
    box.append(heading);
    parent.append(box);
    return box;
  }

  let fieldSequence = 0;
  function field(label, control, help) {
    const wrap = element('label', 'settings-field');
    const name = element('span', 'settings-label', label);
    name.id = 'settings-field-' + ++fieldSequence;
    control.setAttribute('aria-labelledby', name.id);
    wrap.append(name, control);
    if (help) {
      const description = element('span', 'settings-muted', help);
      description.id = name.id + '-help';
      control.setAttribute('aria-describedby', description.id);
      wrap.append(description);
    }
    return wrap;
  }

  function row(title, detail, control) {
    const entry = element('div', 'settings-row');
    const description = element('div', 'settings-row-description');
    description.append(element('strong', '', title));
    if (detail) description.append(element('p', 'settings-muted', detail));
    entry.append(description);
    if (control) entry.append(control);
    return entry;
  }

  function input(value = '', properties = {}) {
    return Object.assign(element('input', 'settings-input'), { value, autocomplete: 'off', ...properties });
  }

  function textarea(value = '', properties = {}) {
    return Object.assign(element('textarea', 'settings-input'), { value, ...properties });
  }

  function select(items, value) {
    const control = element('select', 'settings-input');
    control.append(...items.map(([id, name]) => new Option(name, id)));
    control.value = value;
    return control;
  }

  function actions(...children) {
    const bar = element('div', 'settings-actions');
    bar.append(...children);
    return bar;
  }

  function saveButton(label) {
    const control = button(label, null, 'settings-primary');
    control.type = 'submit';
    return control;
  }

  function onSubmit(form, callback) {
    form.addEventListener('submit', event => {
      event.preventDefault();
      void callback();
    });
  }

  function switchControl(enabled, label) {
    const toggle = input('', { type: 'checkbox', checked: enabled });
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-label', label);
    toggle.className = 'settings-switch';
    return toggle;
  }

  async function perform(control, line, progress, operation) {
    control.disabled = true;
    message(line, progress);
    try {
      await operation();
    } catch (error) {
      message(line, errorText(error), true);
    } finally {
      control.disabled = false;
    }
  }

  function chatCount(count) {
    return `${count} ${count === 1 ? 'chat' : 'chats'}`;
  }

  function remoteControl(host) {
    const panel = group(host, 'Phone access');
    const toggle = switchControl(false, 'Allow workspace phone access');
    const mode = select([['tailscale', 'Tailscale · Private'], ['internet', 'Internet'], ['lan', 'Local network']], 'internet');
    const lanOption = mode.querySelector('option[value="lan"]');
    mode.setAttribute('aria-label', 'Connection');
    const address = select([], '');
    address.setAttribute('aria-label', 'Local network address');
    const toggleRow = row('Allow phone access', 'Anyone with the link can open active chats, send files and start conversations. Turn this off to disconnect the link.', toggle);
    const desktop = switchControl(true, 'Use desktop permissions');
    const desktopRow = row('Use desktop permissions', 'Anyone with the link can use project tools, approve actions and change turn permissions in existing and new chats. Restrict individual chats in Remote Control. Turn off the link to change this default.', desktop);
    const developer = switchControl(false, 'Terminal and Git on iPhone');
    const developerRow = row('Terminal and Git on iPhone', 'Anyone with this link can run shell commands as you, access files and change repositories in Full access chats. Only enable this on a private link you control. Turn off phone access to revoke it.', developer);
    const previewPort = input('', { type: 'number', min: 1024, max: 65535, placeholder: 'Off' });
    previewPort.setAttribute('aria-label', 'Development server port');
    const portRow = row('Development server port', 'Optional. Allow read-only HTTP previews from one port on 127.0.0.1. Leave blank to keep previews off.', previewPort);
    const remember = switchControl(false, 'Resume private access');
    const rememberRow = row('Resume private access', 'Reconnect automatically after network changes and when Convoke reopens. Desktop permissions reset on restart. Turn off phone access to forget the link.', remember);
    const connectionRow = row('Connection', '', mode);
    const connectionNote = element('p', 'settings-muted');
    connectionRow.firstElementChild.append(connectionNote);
    const addressRow = row('Local network address', '', address);
    const progress = status();
    const errorLine = status();
    const setup = button('Enable Tailscale Serve', async () => {
      const url = snapshot?.setupUrl;
      if (!/^https:\/\/login\.tailscale\.com\/f\/serve\?node=[a-zA-Z0-9_-]+$/.test(url)) return;
      try { await request('openExternal', {url}); }
      catch { message(errorLine, 'Open ' + url + ' to enable Serve, then try again.', true); }
    });
    const retry = button('Try again', () => {
      if (readError || !snapshot) void refresh();
      else if (actionFailure) void update(actionFailure.operation.enabled, actionFailure.operation);
      else if (snapshot.enabled) void update(true);
    });
    retry.classList.add('settings-remote-retry');

    const pairing = element('div', 'settings-remote-pairing');
    const qr = Object.assign(element('img', 'settings-remote-qr'), {
      width: 156, height: 156, alt: 'Scan to open your Convoke workspace on your phone',
    });
    const details = element('div', 'settings-remote-pairing-details');
    const link = input('', { readOnly: true, spellcheck: false });
    link.setAttribute('aria-label', 'Workspace pairing link');
    const pairNote = element('p', 'settings-muted');
    const copied = status();
    const copy = button('Copy link', () => void copyLink());
    const paired = status();
    const replace = button('Disconnect all and replace link', () => {
      if (!pending && snapshot?.enabled && !pairing.hidden) void update(true, { mode: mode.value, address: address.value, replaceLink: true });
    });
    const linkRow = actions(link, copy);
    linkRow.classList.add('settings-remote-link');
    details.append(element('h4', '', 'Pair your phone'), pairNote, linkRow, copied, paired, actions(replace));
    pairing.append(qr, details);
    panel.append(toggleRow, desktopRow, connectionRow, rememberRow, addressRow, developerRow, portRow, progress, errorLine, setup, retry, pairing);

    const startupStages = {
      listening: 'Opening the phone connection…',
      'starting-relay': 'Connecting to the Internet relay…',
      'checking-route': 'Checking that the phone link is reachable…',
      'waiting-dns': 'Cloudflare is still publishing the link. This can take several minutes. You can leave this panel open or come back later.',
      'waiting-route': 'Waiting for the Internet relay to respond. Convoke will keep checking in the background.',
      'retrying-relay': 'The Internet relay didn’t respond. Trying a new link…',
    };
    let snapshot;
    let change;
    let pending;
    let readError;
    let actionFailure;
    let readSequence = 0;
    let draftMode = 'internet';
    let draftAddress = '';
    let addressOptions = '';

    function draw() {
      const newerChange = change?.revision > (snapshot?.revision ?? -1) ? change : null;
      const phase = newerChange ?? snapshot;
      const enabled = pending?.enabled ?? snapshot?.enabled === true;
      const editable = Boolean(snapshot && !pending && !newerChange && phase.status !== 'starting');
      toggle.checked = enabled;
      if (snapshot?.enabled) desktop.checked = snapshot.workspaceDesktopDefault === true;
      desktop.disabled = !editable || enabled;
      toggle.disabled = !snapshot || Boolean(pending && !pending.enabled);
      mode.disabled = address.disabled = !editable;
      const addresses = snapshot?.addresses ?? [];
      const signature = JSON.stringify(addresses);
      if (signature !== addressOptions) {
        addressOptions = signature;
        address.replaceChildren(...addresses.map(({ address: ip, label }) =>
          new Option(label && label !== ip ? `${label} (${ip})` : ip, ip)));
      }
      lanOption.disabled = !addresses.length;
      mode.value = pending?.mode ?? (snapshot?.enabled ? snapshot.mode : draftMode === 'lan' && !addresses.length ? 'internet' : draftMode);
      if (snapshot?.enabled && !pending) {
        developer.checked = snapshot.workbench === true;
        previewPort.value = snapshot.previewPort ?? '';
      }
      developerRow.hidden = !desktop.checked || mode.value === 'lan';
      developer.disabled = previewPort.disabled = !editable || enabled;
      portRow.hidden = developerRow.hidden || !developer.checked;
      const selected = pending?.address ?? (snapshot?.enabled ? snapshot.address : draftAddress);
      address.value = addresses.some(({ address: ip }) => ip === selected) ? selected : addresses[0]?.address ?? '';
      addressRow.hidden = mode.value !== 'lan' || addresses.length < 2;
      rememberRow.hidden = mode.value !== 'tailscale';
      remember.disabled = !editable || enabled;
      if (snapshot?.enabled) remember.checked = snapshot.resumePrivate === true;
      connectionNote.textContent = mode.value === 'tailscale'
        ? 'Connect both devices to the same Tailscale network. For one-time pairing, turn on Resume private access before starting, then choose Connect on launch on your iPhone. Keep this computer awake with Convoke open.'
        : mode.value === 'internet'
        ? 'Keep Convoke open. Cloudflare handles HTTPS and can see shared content. On iPhone, turn on “Enable desktop controls” when pairing to send messages.'
        : 'Use trusted Wi-Fi only. Traffic is unencrypted. The iPhone app is read-only on this connection. ' + (snapshot?.lanHelp ?? 'Connect your phone to the same Wi-Fi.');

      const url = snapshot?.enabled && !pending && !newerChange ? snapshot.url || '' : '';
      const image = url && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(snapshot.qr) ? snapshot.qr : '';
      pairing.hidden = !url;
      if (link.value !== url) {
        link.value = url;
        message(copied);
      }
      if (image && qr.getAttribute('src') !== image) qr.src = image;
      if (!image) qr.removeAttribute('src');
      qr.hidden = !image;
      message(paired, !url ? '' : snapshot.sharedDisplay ? 'Streaming now · ' + snapshot.sharedDisplay : snapshot.pairedAt
        ? 'First connected at ' + new Date(snapshot.pairedAt).toLocaleTimeString() + '.'
        : 'Waiting for a phone to connect…');
      pairNote.textContent = snapshot?.linkRenewed && !snapshot.pairedAt ? 'The Internet link changed. Scan the new QR code or copy the new link.'
        : image ? 'Scan in Convoke on iPhone or paste the link into the app. Keep this link private.' : 'Open the link on your phone.';

      const failure = !pending && (readError || actionFailure?.error || snapshot?.error);
      let detail = '';
      if (!snapshot && !failure) detail = 'Checking phone access…';
      else if (pending && !pending.enabled) detail = 'Turning off phone access…';
      else if (pending?.enabled && newerChange?.status === 'ready') detail = 'Preparing the pairing code…';
      else if (pending || phase?.status === 'starting') detail = startupStages[phase?.stage] ?? 'Starting phone access…';
      else if (phase?.status === 'reconnecting') detail = mode.value === 'tailscale'
        ? 'Waiting for private access. Check Tailscale and MagicDNS on this computer. Convoke will retry automatically.'
        : 'Reconnecting to the Internet relay…';
      message(progress, detail);
      message(errorLine, failure ? errorText(failure) : '', true);
      retry.hidden = Boolean(pending || !failure);
      setup.hidden = retry.hidden || mode.value !== 'tailscale' || !snapshot?.setupUrl;
    }

    async function refresh() {
      if (pending) return;
      const sequence = ++readSequence;
      try {
        const current = await request('remoteControlWorkspaceState');
        if (sequence !== readSequence) return;
        snapshot = current;
        readError = null;
      } catch (error) {
        if (sequence !== readSequence) return;
        readError = error;
      }
      draw();
    }

    async function update(enabled, previousOperation) {
      if (!snapshot || (pending && (enabled || !pending.enabled))) return;
      draftMode = previousOperation?.mode ?? mode.value;
      draftAddress = previousOperation?.address ?? address.value;
      const operation = { enabled, remember: remember.checked, replaceLink: previousOperation?.replaceLink === true, useDesktopPermissions: desktop.checked, mode: draftMode, ...(draftMode === 'lan' && draftAddress && { address: draftAddress }) };
      if (enabled && desktop.checked && developer.checked && draftMode !== 'lan') {
        operation.workbench = true;
        if (previewPort.value || previewPort.validity?.badInput) {
          const port = previewPort.valueAsNumber;
          if (!Number.isInteger(port) || port < 1024 || port > 65535) {
            toggle.checked = snapshot.enabled;
            message(errorLine, 'Choose a development server port from 1024 to 65535 or leave it blank.', true);
            previewPort.focus();
            return;
          }
          operation.previewPort = port;
        }
      }
      pending = operation;
      actionFailure = null;
      ++readSequence;
      draw();
      try {
        const current = await request('remoteControlSetWorkspaceEnabled', operation);
        if (pending !== operation) return;
        if (!current.enabled) { developer.checked = false; previewPort.value = ''; }
        snapshot = current;
        readError = null;
      } catch (error) {
        if (pending !== operation) return;
        actionFailure = { error, operation };
      }
      pending = null;
      draw();
      if (actionFailure || change?.revision > snapshot?.revision) void refresh();
    }

    async function copyLink() {
      const value = link.value;
      if (!value || pairing.hidden) return;
      let feedback;
      try {
        if (window.convoke?.copyText) await request('copyText', { text: value });
        else await navigator.clipboard.writeText(value);
        feedback = 'Link copied.';
      } catch {
        feedback = 'Could not copy the link. Select it to copy it manually.';
      }
      if (link.value === value && !pairing.hidden) message(copied, feedback);
    }

    function changeConnection() {
      draftMode = mode.value;
      draftAddress = address.value;
      if (snapshot?.enabled) void update(true);
      else draw();
    }

    toggle.addEventListener('change', () => void update(toggle.checked));
    desktop.addEventListener('change', () => { developer.checked = false; draw(); });
    developer.addEventListener('change', draw);
    mode.addEventListener('change', changeConnection);
    address.addEventListener('change', changeConnection);
    window.convoke?.onRemoteControlState?.(next => {
      if (next?.scope !== 'workspace' || next.revision <= Math.max(change?.revision ?? -1, snapshot?.revision ?? -1)) return;
      change = next;
      draw();
      if (isOpen() && activeTab === 'remote-control') void refresh();
    });
    refreshRemoteControl = refresh;
    draw();
    void refresh();
    screenStreaming(host);
  }

  function screenStreaming(host) {
    const panel = group(host, 'Screen streaming');
    const content = element('div');
    panel.append(content);

    async function load() {
      content.replaceChildren(element('p', 'settings-muted', 'Loading screen streaming settings…'));
      try {
        await loadPreferences();
        draw();
      } catch (error) {
        const line = status();
        message(line, errorText(error), true);
        content.replaceChildren(line, actions(button('Try again', () => void load())));
      }
    }

    function draw() {
      const saved = preferences.screenStreaming;
      const label = 'Allow view-only screen streaming';
      const enabled = switchControl(saved.enabled, label);
      const enabledRow = row(label, '', enabled);
      const warning = element('p', 'settings-muted',
        'Anyone with an active workspace link can view all displays while phone access is on, regardless of desktop permissions.');
      warning.id = 'settings-screen-streaming-warning';
      enabled.setAttribute('aria-describedby', warning.id);
      enabledRow.firstElementChild.append(warning);
      const transport = element('p', 'settings-muted',
        'Local network mode uses unencrypted HTTP. Use Tailscale or Internet for private screens. The iPhone app streams over HTTPS.');
      const toggleStatus = status();
      enabled.addEventListener('change', async () => {
        enabled.disabled = true;
        if (!await savePreferences('screenStreaming', { enabled: enabled.checked }, toggleStatus)) {
          enabled.checked = preferences.screenStreaming.enabled;
        }
        enabled.disabled = false;
      });

      const fps = select([1, 3, 5, 8, 10, 15, 20].map(value => [value, value + ' fps']), saved.fps);
      const bandwidth = input(saved.bandwidthKbps, { type: 'number', min: 500, max: 20000, required: true });
      const width = input(saved.maxWidth, { type: 'number', min: 640, max: 2560, required: true });
      const quality = input(saved.quality, { type: 'number', min: 40, max: 90, required: true });
      const form = element('form', 'settings-form settings-screen-streaming-form');
      const fields = element('div', 'settings-field-grid');
      fields.append(field('Frame rate', fps), field('Bandwidth limit (kbps)', bandwidth, '500–20,000'),
        field('Longest edge (px)', width, '640–2,560'), field('JPEG quality', quality, '40–90'));
      const save = saveButton('Save streaming settings');
      const line = status();
      form.append(fields, actions(save, line));
      onSubmit(form, async () => {
        const values = {
          fps: Number(fps.value),
          bandwidthKbps: bandwidth.valueAsNumber,
          maxWidth: width.valueAsNumber,
          quality: quality.valueAsNumber,
        };
        save.disabled = true;
        await savePreferences('screenStreaming', values, line);
        save.disabled = false;
      });
      content.replaceChildren(enabledRow, transport, toggleStatus, form);
    }

    void load();
  }

  function commandLine(host) {
    const launcher = group(host, 'CLI launcher', 'Requires Node.js 22 or later on your PATH.');
    const install = button('Install CLI', () => void update(true), 'settings-primary');
    const disable = button('Disable CLI', () => void update(false));
    const retry = button('Try again', () => void refresh());
    const summary = element('strong');
    const path = element('p', 'settings-path');
    const installation = row('', '', actions(install, disable, retry));
    installation.firstElementChild.replaceChildren(summary, path);
    const feedback = status();

    const start = group(host, 'Start from a terminal', 'Open a terminal (PowerShell on Windows) and run the start command. The CLI opens Convoke if needed. Keep Convoke running while using the CLI.');
    const command = input('', { readOnly: true, spellcheck: false });
    const copy = button('Copy start command', () => void copyCommand());
    copy.prepend(icon('copy'));
    const commandRow = actions(field('Start command', command), copy);
    commandRow.classList.add('settings-cli-command');
    const pathNote = element('p', 'settings-muted settings-cli-path-note');
    const copyFeedback = status();
    launcher.append(installation, feedback);
    start.append(commandRow, pathNote, copyFeedback);

    const examples = [];
    for (const [heading, commands] of [
      ['Chat commands', [
        ['', 'Start an interactive chat'],
        ['-p "Summarize this project"', 'Send a single prompt'],
        ['--resume ID', 'Resume a chat by ID'],
        ['chats', 'List saved chats and their IDs'],
        ['models', 'List available models'],
        ['--help', 'Show all options'],
      ]],
      ['Remote Control commands', [
        ['remote start internet', 'Start phone access over the internet'],
        ['remote status', 'Check the phone connection'],
        ['remote stop', 'Stop phone access'],
      ]],
    ]) {
      const section = group(host, heading);
      for (const [args, label] of commands) {
        const code = element('code', 'settings-cli-example');
        section.append(row(label, '', code));
        examples.push({ args, code });
      }
    }

    let state;
    let busy = false;

    function draw() {
      const enabled = state?.enabled === true;
      summary.textContent = enabled ? 'Installed' : state ? 'Disabled' : busy ? 'Checking installation…' : 'Installation status unavailable';
      path.textContent = enabled ? state.path : '';
      path.hidden = !path.textContent;
      install.textContent = enabled ? 'Reinstall CLI' : 'Install CLI';
      install.hidden = !state;
      disable.hidden = !state;
      install.disabled = busy;
      disable.disabled = busy || !enabled;
      retry.hidden = !!state || busy;
      start.hidden = !enabled;
      const value = enabled ? state.command : '';
      if (command.value !== value) message(copyFeedback);
      command.value = value;
      copy.disabled = busy || !value;
      pathNote.hidden = !enabled || state.onPath || !state.binDir;
      pathNote.textContent = pathNote.hidden ? '' : `To run convoke by name, add ${state.binDir} to your PATH and reopen your terminal.`;
      for (const { args, code } of examples) code.textContent = (value || 'convoke') + (args ? ' ' + args : '');
    }

    async function refresh() {
      if (busy) return;
      busy = true;
      message(feedback);
      draw();
      try {
        state = await request('cliState');
      } catch (error) {
        state = null;
        message(feedback, errorText(error), true);
      } finally {
        busy = false;
        draw();
      }
    }

    async function update(enabled) {
      if (busy || !state) return;
      busy = true;
      message(feedback, enabled ? 'Installing CLI…' : 'Disabling CLI…');
      draw();
      try {
        state = await request('cliSetEnabled', { enabled });
        message(feedback, enabled ? 'CLI installed.' : 'CLI disabled.');
      } catch (error) {
        message(feedback, errorText(error), true);
      } finally {
        busy = false;
        draw();
      }
    }

    async function copyCommand() {
      const value = command.value;
      if (busy || !value) return;
      try {
        if (window.convoke?.copyText) await request('copyText', { text: value });
        else await navigator.clipboard.writeText(value);
        if (command.value === value) message(copyFeedback, 'Start command copied.');
      } catch {
        if (command.value === value) message(copyFeedback, 'Could not copy the command. Select it to copy it manually.', true);
      }
    }

    refreshCommandLine = refresh;
    void refresh();
  }

  function storageWarning(count) {
    if (!count) return '';
    return count === 1 ? 'One previous directory could not be read.' : `${count} previous directories could not be read.`;
  }

  function chooseConversationArchiveExport() {
    return new Promise(resolve => {
      const dialog = element('dialog');
      const form = element('form', 'dialog-form');
      const heading = element('h2', '', 'Export conversations as ZIP');
      heading.id = 'conversation-zip-heading';
      dialog.setAttribute('aria-labelledby', heading.id);
      dialog.setAttribute('closedby', 'any');
      form.method = 'dialog';
      const keep = Object.assign(element('input'), { type: 'checkbox', checked: true });
      const option = element('label', 'conversation-export-option');
      option.append(keep, 'Keep original files on this PC');
      const explanation = element('p', 'settings-muted', 'Turn this off to move verified Codex session logs into the ZIP. Convoke removes those logs from Codex on this computer after verifying the ZIP.');
      explanation.id = 'conversation-zip-move-help';
      keep.setAttribute('aria-describedby', explanation.id);
      const notice = status();
      message(notice, 'Checking for active chats…');
      let activeCount;
      const cancel = button('Cancel', () => dialog.close());
      cancel.autofocus = true;
      const submit = button('Choose ZIP file…', null, 'primary-button');
      submit.type = 'submit';
      submit.value = 'export';
      submit.disabled = true;
      function updateLabel() {
        if (activeCount) submit.textContent = 'Stop active chats and export…';
        else submit.textContent = keep.checked ? 'Choose ZIP file…' : 'Move logs and export…';
      }
      keep.addEventListener('change', updateLabel);
      const footer = element('div', 'dialog-actions');
      footer.append(cancel, submit);
      form.append(heading, option, explanation, notice, footer);
      dialog.append(form);
      dialog.addEventListener('close', () => {
        const selection = dialog.returnValue === 'export' && activeCount !== undefined
          ? { moveOriginals: !keep.checked, stopActive: activeCount > 0 } : null;
        dialog.remove();
        resolve(selection);
      }, { once: true });
      document.body.append(dialog);
      dialog.showModal();
      void Promise.resolve().then(() => request('conversationArchiveStatus')).then(result => {
        if (!dialog.open) return;
        if (!Number.isSafeInteger(result?.activeCount) || result.activeCount < 0) throw new Error('Could not check active chats.');
        activeCount = result.activeCount;
        message(notice, activeCount ? `Exporting will stop ${chatCount(activeCount)} currently working in Convoke.` : '');
        updateLabel();
        submit.disabled = false;
      }).catch(error => {
        if (dialog.open) message(notice, errorText(error), true);
      });
    });
  }

  function openConversationMigration(onMigrated) {
    if (document.getElementById('conversation-migration-dialog')) return;
    const dialog = element('dialog', 'provider-import-dialog');
    dialog.id = 'conversation-migration-dialog';
    const form = element('form', 'dialog-form');
    const heading = element('h2', '', 'Migrate conversations');
    heading.id = 'conversation-migration-heading';
    dialog.setAttribute('aria-labelledby', heading.id);
    const description = element('p', 'provider-import-description', 'Choose chats to copy into your current conversation directory. Originals are kept in their previous folders.');
    const list = element('div', 'provider-import-list');
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', 'Chats in previous directories');
    const selectAll = Object.assign(element('input'), { type: 'checkbox' });
    const selectRow = element('label', 'provider-import-row provider-import-link-choice');
    selectRow.append(selectAll, element('span', '', 'Select all'));
    const notice = element('p', 'provider-import-status');
    notice.setAttribute('role', 'status');
    const close = button('Close', () => dialog.close());
    close.autofocus = true;
    const retry = button('Retry', () => void load());
    retry.hidden = true;
    const submit = button('Migrate selected', null, 'outline-button primary-button');
    submit.type = 'submit';
    const footer = element('div', 'dialog-actions');
    footer.append(retry, close, submit);
    form.append(heading, description, selectRow, list, notice, footer);
    dialog.append(form);

    const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
    const rows = [];
    let loading = false;
    let migrating = false;
    let backdropPress = false;

    function setNotice(text, error = false) {
      notice.textContent = text;
      notice.hidden = !text;
      notice.classList.toggle('dialog-error', error);
    }

    function sync() {
      const busy = loading || migrating;
      const count = rows.filter(({ checkbox }) => checkbox.checked).length;
      for (const { checkbox } of rows) checkbox.disabled = busy;
      selectAll.checked = count > 0 && count === rows.length;
      selectAll.indeterminate = count > 0 && count < rows.length;
      selectAll.disabled = busy;
      list.hidden = selectRow.hidden = rows.length === 0;
      list.setAttribute('aria-busy', String(busy));
      submit.disabled = busy || !count;
      retry.disabled = busy;
      close.disabled = migrating;
    }

    function addRow(chat) {
      const row = element('label', 'provider-import-row');
      const checkbox = Object.assign(element('input'), { type: 'checkbox' });
      checkbox.addEventListener('change', sync);
      const detail = element('span', 'provider-import-row-details');
      detail.append(element('span', 'provider-import-title', chat.title || 'Untitled chat'));
      if (chat.project) detail.append(element('span', 'provider-import-project-path', chat.project));
      const date = Date.parse(chat.updatedAt);
      if (Number.isFinite(date)) {
        const time = element('time', '', dateFormat.format(date));
        time.dateTime = new Date(date).toISOString();
        detail.append(time);
      }
      row.append(checkbox, detail);
      if (chat.archived) row.append(element('span', 'provider-import-marker', 'Archived'));
      rows.push({ checkbox, entry: { id: chat.id, sourceId: chat.sourceId } });
      return row;
    }

    async function load(success = '') {
      loading = true;
      retry.hidden = true;
      rows.length = 0;
      list.replaceChildren();
      setNotice(success || 'Looking for chats in previous directories…');
      sync();
      try {
        const { conversations, unavailable } = await request('listConversationMigration');
        if (!dialog.open) return;
        const fragment = document.createDocumentFragment();
        for (const chat of conversations) fragment.append(addRow(chat));
        list.append(fragment);
        const empty = rows.length ? '' : 'No chats are waiting to migrate.';
        setNotice([success, empty, storageWarning(unavailable)].filter(Boolean).join(' '));
      } catch (error) {
        if (!dialog.open) return;
        setNotice([success, errorText(error)].filter(Boolean).join(' '), true);
        retry.hidden = false;
      } finally {
        loading = false;
        if (dialog.open) sync();
      }
    }

    selectAll.addEventListener('change', () => {
      for (const { checkbox } of rows) checkbox.checked = selectAll.checked;
      sync();
    });
    onSubmit(form, async () => {
      const entries = rows.filter(({ checkbox }) => checkbox.checked).map(({ entry }) => entry);
      if (loading || migrating || !entries.length) return;
      migrating = true;
      setNotice('Migrating selected chats…');
      sync();
      try {
        const result = await request('migrateConversations', { entries });
        const complete = `Migrated ${chatCount(result.migrated)}.`;
        const skipped = result.skipped ? ` ${chatCount(result.skipped)} skipped.` : '';
        onMigrated(complete + skipped, result.state);
        if (dialog.open) await load(complete + skipped);
      } catch (error) {
        if (dialog.open) setNotice(errorText(error), true);
      } finally {
        migrating = false;
        if (dialog.open) sync();
      }
    });

    const outside = event => {
      if (event.target !== dialog) return false;
      const rect = dialog.getBoundingClientRect();
      return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
    };
    dialog.addEventListener('pointerdown', event => { backdropPress = outside(event); });
    dialog.addEventListener('click', event => {
      if (!migrating && backdropPress && outside(event)) dialog.close();
      backdropPress = false;
    });
    dialog.addEventListener('cancel', event => { if (migrating) event.preventDefault(); });
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
    void load();
  }

  function storage(host) {
    const panel = group(host, 'Conversations');
    const location = element('p', 'settings-path', 'Loading…');
    const remaining = element('p', 'settings-muted');
    const warning = status();
    const line = status();
    let count = 0;
    let choosing = false;
    let busy = false;
    const edit = button('Edit', () => void changeDirectory());
    edit.setAttribute('aria-label', 'Edit conversation storage directory');
    const migrate = button('Migrate', () => openConversationMigration((text, state) => {
      if (state) options.onWorkspaceState?.(state);
      message(line, text);
      void refresh();
    }));
    const locationRow = row('Conversation storage directory', '', edit);
    const previousRow = row('Previous directories', '', migrate);
    locationRow.firstElementChild.append(location);
    previousRow.firstElementChild.append(remaining);
    panel.append(locationRow, previousRow, warning, line);

    function sync() {
      edit.disabled = choosing || busy;
      migrate.disabled = choosing || busy || !count;
    }

    async function refresh() {
      if (busy) return;
      busy = true;
      sync();
      try {
        const { directory, previousCount, unavailable } = await request('getConversationStorage');
        location.textContent = directory;
        location.title = directory;
        count = previousCount;
        remaining.textContent = count ? `You have ${chatCount(count)} to migrate from previous directories.` : 'No chats are waiting to migrate.';
        message(warning, storageWarning(unavailable));
      } catch (error) {
        if (location.textContent === 'Loading…') location.textContent = 'Directory unavailable';
        message(warning, errorText(error), true);
      } finally {
        busy = false;
        sync();
      }
    }

    async function changeDirectory() {
      choosing = true;
      sync();
      message(line, 'Choose a folder for your conversations.');
      try {
        const result = await request('chooseConversationStorageDirectory');
        if (result?.changed || result?.restarting) {
          message(line, 'Reopening Convoke with the selected directory…');
          return;
        }
        message(line);
      } catch (error) {
        message(line, errorText(error), true);
      }
      choosing = false;
      sync();
    }

    refreshConversationStorage = refresh;
    void refresh();

    const archives = group(host, 'Conversation ZIP archives', 'Save the ZIP to a drive of your choice. Linked provider logs restore to the Codex and Claude folders on this computer.');
    const archiveStatus = status();
    let transferringArchive = false;
    const exportArchive = button('Export ZIP…', () => void transferArchive('export'));
    const importArchive = button('Import ZIP…', () => void transferArchive('import'));
    archives.append(
      row('Export conversations', 'Save your chats and available linked provider sessions in a ZIP file.', exportArchive),
      row('Import conversations', 'Choose a Convoke conversation ZIP file.', importArchive),
      archiveStatus,
    );

    async function transferArchive(direction) {
      if (transferringArchive) return;
      transferringArchive = exportArchive.disabled = importArchive.disabled = true;
      archives.setAttribute('aria-busy', 'true');
      message(archiveStatus);
      const exporting = direction === 'export';
      try {
        const selection = exporting ? await chooseConversationArchiveExport() : undefined;
        if (exporting && !selection) return;
        message(archiveStatus, exporting ? 'Choose where to save the ZIP. Preparing the archive may take a moment.' :
          'Choose a ZIP to import. Restoring conversations may take a moment.');
        const result = await request(exporting ? 'exportConversationArchive' : 'importConversationArchive', selection);
        if (!result || result.cancelled || result.canceled) {
          message(archiveStatus);
          return;
        }
        const details = [`${exporting ? 'Exported' : 'Imported'} ${chatCount(result.conversationCount ?? 0)}.`];
        if (result.nativeSessionCount) {
          details.push(`${result.nativeSessionCount} provider session log${result.nativeSessionCount === 1 ? '' : 's'} ${exporting ? 'included' : 'restored'}.`);
        }
        if (result.movedCount) details.push(`${result.movedCount} Codex session log${result.movedCount === 1 ? '' : 's'} moved.`);
        if (Array.isArray(result.warnings)) details.push(...result.warnings.filter(warning => typeof warning === 'string'));
        message(archiveStatus, details.join(' '));
        if (!exporting) void refresh();
      } catch (error) {
        message(archiveStatus, errorText(error), true);
      } finally {
        transferringArchive = exportArchive.disabled = importArchive.disabled = false;
        archives.removeAttribute('aria-busy');
      }
    }
  }

  function appearanceColor(key, title, detail, update, descriptionId) {
    const text = input(preferences.appearance?.[key] || '', { size: 7, maxLength: 7, spellcheck: false });
    text.classList.add('settings-hex');
    text.setAttribute('aria-label', title + ' hex value');
    text.setAttribute('aria-describedby', descriptionId);
    const picker = input('', { type: 'color' });
    picker.className = 'settings-color-picker';
    picker.setAttribute('aria-label', 'Choose ' + title.toLowerCase());
    const reset = button('Use theme default', () => setValue(''));
    reset.setAttribute('aria-label', 'Use theme default for ' + title.toLowerCase());
    const control = actions(picker, text, reset);
    control.classList.add('settings-color-controls');

    function setValue(value) {
      text.value = value;
      update();
    }

    function refresh(fallback, invalid, saving) {
      const value = text.value.trim();
      text.placeholder = fallback;
      const swatch = window.convokePalette.isHexColor(value) ? value.toLowerCase() : fallback;
      if (picker.value !== swatch) picker.value = swatch;
      text.setAttribute('aria-invalid', String(invalid));
      text.disabled = picker.disabled = saving;
      reset.disabled = saving || !value;
    }

    text.addEventListener('input', update);
    picker.addEventListener('input', () => setValue(picker.value));
    return { key, node: row(title, detail, control), getValue: () => text.value.trim(), clear: () => { text.value = ''; }, refresh };
  }

  function appearancePalette(host, getMode) {
    const palette = window.convokePalette;
    const groupBox = group(host, 'Colors', 'Customize the app background and the main text color.');
    const form = element('form', 'settings-color-form');
    const contrast = status();
    contrast.id = 'settings-palette-contrast';
    const line = status();
    const apply = saveButton('Apply colors');
    const reset = button('Restore theme defaults', () => {
      colors.forEach(color => color.clear());
      void applyColors();
    });
    const colors = [
      appearanceColor('backgroundColor', 'Background color', 'The main Convoke window and related surfaces.', edit, contrast.id),
      appearanceColor('foregroundColor', 'Foreground color', 'The primary text and icons.', edit, contrast.id),
    ];
    let saving = false;

    function edit() {
      message(line);
      refresh();
    }

    function refresh() {
      const saved = preferences.appearance || {};
      const mode = getMode();
      const defaults = palette.presetFor(saved, mode);
      const draft = Object.fromEntries(colors.map(color => [color.key, color.getValue()]));
      const changed = colors.some(color => draft[color.key] !== (saved[color.key] || ''));
      const invalid = colors.filter(color => draft[color.key] && !palette.isHexColor(draft[color.key]));
      const checks = palette.checks({ ...saved, ...draft });
      const readable = checks.some(pair => pair.readable);
      const fallback = checks.find(pair => !pair.readable);
      for (const color of colors) {
        color.refresh(defaults[color.key], invalid.includes(color) || (!invalid.length && !readable), saving);
      }
      apply.disabled = saving || !changed || invalid.length > 0 || !readable;
      reset.disabled = saving || !colors.some(color => saved[color.key] || draft[color.key]);

      if (invalid.length) message(contrast, 'Enter a six-digit hex color such as #fcfbf9.', true);
      else if (!readable) {
        const guidance = `Choose colors with at least ${palette.minimumContrast}:1 contrast.`;
        message(contrast, changed ? guidance : `Convoke is using theme defaults for readability. ${guidance}`, true);
      } else if (fallback) {
        const name = fallback.mode === 'dark' ? 'Dark' : 'Light';
        message(contrast, `Convoke uses theme defaults in ${name} mode to keep text readable.`);
      } else message(contrast);

      return apply.disabled ? null : draft;
    }

    async function applyColors() {
      const draft = refresh();
      if (!draft) return;
      saving = true;
      refresh();
      await savePreferences('appearance', draft, line);
      saving = false;
      refresh();
    }

    form.append(...colors.map(color => color.node), contrast, actions(apply, reset), line);
    onSubmit(form, applyColors);
    groupBox.append(form);
    return refresh;
  }

  function appearanceVanta(host, getMode) {
    const groupBox = group(host, 'Animated background');
    const form = element('form', 'settings-color-form');
    const { animationStyles, defaultAnimation, defaultAnimationOpacity } = window.convokePalette;
    const animation = select([['off', 'Off'], ...Object.entries(animationStyles)], 'off');
    animation.setAttribute('aria-label', 'Background animation');
    const opacity = Object.assign(element('input', 'settings-animation-opacity-slider'), {
      type: 'range', min: '0', max: '100', step: '1',
    });
    opacity.setAttribute('aria-label', 'Effect opacity');
    const opacityLabel = element('span', 'settings-muted');
    opacityLabel.setAttribute('aria-hidden', 'true');
    const opacityControl = element('div', 'settings-animation-opacity');
    opacityControl.append(opacity, opacityLabel);
    const validation = status();
    validation.id = 'settings-vanta-color-validation';
    const line = status();
    const apply = saveButton('Apply animation colors');
    const reset = button('Restore animation defaults', () => {
      colors.forEach(color => color.clear());
      void applyColors();
    });
    const colors = [
      appearanceColor('vantaColor', 'Effect color', 'The animated lines, dots, or shapes.', edit, validation.id),
      appearanceColor('vantaBackgroundColor', 'Animation background color', '', edit, validation.id),
    ];
    let saving = false;
    let opacityDraft;

    function edit() {
      message(line);
      refresh();
    }

    function labelOpacity() {
      const percent = opacity.value + '%';
      opacityLabel.textContent = percent;
      opacity.setAttribute('aria-valuetext', percent);
    }

    function refresh() {
      const saved = preferences.appearance || {};
      const defaults = window.convokeAppearance.vantaDefaults(saved, getMode());
      const draft = Object.fromEntries(colors.map(color => [color.key, color.getValue()]));
      const changed = colors.some(color => draft[color.key] !== (saved[color.key] || ''));
      const invalid = colors.filter(color => draft[color.key] && !window.convokePalette.isHexColor(draft[color.key]));
      for (const color of colors) color.refresh(defaults[color.key], invalid.includes(color), saving);
      if (!saving) animation.value = saved.vantaEnabled === true ? saved.backgroundAnimation || defaultAnimation : 'off';
      animation.disabled = saving;
      if (!opacityDraft) opacity.value = String(saved.backgroundAnimationOpacity ?? defaultAnimationOpacity);
      opacity.disabled = animation.value === 'off';
      labelOpacity();
      apply.disabled = saving || !changed || invalid.length > 0;
      reset.disabled = saving || !colors.some(color => saved[color.key] || draft[color.key]);
      message(validation, invalid.length ? 'Enter a six-digit hex color such as #fcfbf9.' : '', invalid.length > 0);
      return apply.disabled ? null : draft;
    }

    async function save(values) {
      saving = true;
      refresh();
      await savePreferences('appearance', values, line);
      saving = false;
      refresh();
    }

    function applyColors() {
      const draft = refresh();
      if (draft) return save(draft);
    }

    animation.addEventListener('change', () => {
      const style = animation.value;
      return save(style === 'off' ? { vantaEnabled: false } : { vantaEnabled: true, backgroundAnimation: style });
    });
    opacity.addEventListener('input', () => {
      opacityDraft = { value: opacity.valueAsNumber };
      labelOpacity();
      window.convokeVanta.previewOpacity(opacityDraft.value);
    });
    opacity.addEventListener('change', async () => {
      const draft = opacityDraft;
      if (!draft) return;
      await savePreferences('appearance', { backgroundAnimationOpacity: draft.value }, line);
      if (opacityDraft === draft) {
        opacityDraft = undefined;
        window.convokeVanta.previewOpacity();
      }
      refresh();
    });
    form.append(row('Background animation', '', animation),
      row('Effect opacity', '', opacityControl),
      ...colors.map(color => color.node), validation, actions(apply, reset), line);
    onSubmit(form, applyColors);
    groupBox.append(form);
    return refresh;
  }

  function appearance(host) {
    const system = window.matchMedia('(prefers-color-scheme: dark)');
    const palette = window.convokePalette;
    function getMode() {
      const theme = preferences.appearance?.theme ?? 'dark';
      return theme === 'system' ? (system.matches ? 'dark' : 'light') : theme;
    }

    const visual = group(host, 'Theme');
    const line = status();
    const picker = element('div', 'settings-segmented');
    picker.setAttribute('role', 'group');
    picker.setAttribute('aria-label', 'Theme');
    const themeButtons = ['System', 'Light', 'Dark'].map(label => {
      const key = label.toLowerCase();
      const control = button(label, async () => {
        await savePreferences('appearance', { theme: key }, line);
        updateTheme();
        refreshColors();
      }, 'settings-segment');
      control.dataset.theme = key;
      return control;
    });
    function updateTheme() {
      for (const control of themeButtons) control.setAttribute('aria-pressed', String(control.dataset.theme === (preferences.appearance?.theme ?? 'dark')));
    }
    picker.append(...themeButtons);
    updateTheme();
    const preset = select(Object.entries(palette.presets).map(([key, theme]) => [key, theme.label]), preferences.appearance?.themePreset || 'default');
    preset.setAttribute('aria-label', 'Theme preset');
    const preview = element('span', 'settings-theme-preview', 'Aa');
    preview.setAttribute('aria-hidden', 'true');
    const presetControl = element('div', 'settings-theme-selector');
    presetControl.append(preview, preset);
    preset.addEventListener('change', async () => {
      await savePreferences('appearance', { themePreset: preset.value }, line);
      refreshColors();
    });
    visual.append(row('Color mode', 'System follows your device’s appearance.', picker),
      row('Theme preset', 'Custom colors take priority when they meet the contrast requirement.', presetControl));
    const layout = element('div', 'settings-segmented');
    layout.setAttribute('role', 'group');
    layout.setAttribute('aria-label', 'Providers layout');
    const layoutStatus = status();
    function showLayout() {
      const current = preferences.appearance?.providerLayout ?? 'compact';
      for (const item of layout.children) item.setAttribute('aria-pressed', String(item.dataset.layout === current));
    }
    for (const label of ['Compact', 'Expanded']) {
      const providerLayout = label.toLowerCase();
      const choice = button(label, async () => {
        await savePreferences('appearance', { providerLayout }, layoutStatus);
        showLayout();
      }, 'settings-segment');
      choice.dataset.layout = providerLayout;
      layout.append(choice);
    }
    showLayout();
    const sidebar = group(host, 'Sidebar');
    sidebar.append(row('Providers layout', 'Show connected providers in compact rows or expanded cards.', layout), layoutStatus);
    const refreshPalette = appearancePalette(host, getMode);
    const refreshVanta = appearanceVanta(host, getMode);
    refreshColors = () => {
      const saved = preferences.appearance || {};
      preset.value = saved.themePreset || 'default';
      const colors = palette.presetFor(saved, getMode());
      preview.style.backgroundColor = colors.backgroundColor;
      preview.style.color = colors.foregroundColor;
      refreshPalette();
      refreshVanta();
    };
    system.addEventListener('change', refreshColors);
    refreshColors();

    const typography = group(host, 'Typography');
    const custom = input('', { placeholder: 'Installed font name', maxLength: 60, required: true, spellcheck: false });
    const customForm = element('form', 'settings-custom-font');
    const apply = saveButton('Apply font');
    const font = window.convokeFontPicker.create({
      title: 'Interface font',
      detail: 'Choose a font installed on this device.',
      value: preferences.appearance?.fontFamily || '',
      async onSelect(family) {
        customForm.hidden = true;
        if (await savePreferences('appearance', { fontFamily: family }, line)) font.setValue(family);
      },
      onCustom(family) {
        custom.value = family;
        customForm.hidden = false;
        custom.focus();
      },
    });
    closeFontPicker = font.close;
    customForm.hidden = true;
    customForm.append(field('Installed font family', custom), apply);
    onSubmit(customForm, async () => {
      const family = custom.value.trim();
      if (!family) return;
      apply.disabled = true;
      if (await savePreferences('appearance', { fontFamily: family }, line)) font.setValue(family);
      apply.disabled = false;
    });
    typography.append(font.element, customForm);
    host.append(line);
  }

  function git(host) {
    const box = group(host, 'Branch defaults');
    const form = element('form', 'settings-form');
    const defaults = preferences.git || {};
    const baseBranch = input(defaults.defaultBranch || '', { placeholder: 'Repository default', spellcheck: false, maxLength: 128 });
    const branchPrefix = input(defaults.branchPrefix || '', { placeholder: 'feature/', spellcheck: false, maxLength: 128 });
    const remote = input(defaults.remote || 'origin', { placeholder: 'origin', spellcheck: false, maxLength: 128 });
    const mergeMethod = select([['merge', 'Merge commit'], ['squash', 'Squash'], ['ff-only', 'Fast-forward only']], defaults.mergeMethod || 'merge');
    const forcePush = switchControl(defaults.forcePush === true, 'Use force-with-lease on pushes');
    const line = status();
    const save = saveButton('Save Git settings');
    form.append(
      field('Default base branch', baseBranch, 'Preselects the base for pull requests and new worktrees when available.'),
      field('Worktree branch prefix', branchPrefix, 'Prefills the name of a new worktree branch.'),
      field('Preferred remote', remote, 'Preselects the remote when pushing a branch.'),
      field('Merge strategy', mergeMethod, 'Sets how Git combines the source branch with the current branch.'),
      row('Use force-with-lease on pushes', 'A force-with-lease push checks that the remote branch still matches the expected commit.', forcePush),
      actions(save, line),
    );
    onSubmit(form, async () => {
      save.disabled = true;
      await savePreferences('git', {
        defaultBranch: baseBranch.value.trim(), branchPrefix: branchPrefix.value.trim(), remote: remote.value.trim(),
        mergeMethod: mergeMethod.value, forcePush: forcePush.checked,
      }, line);
      save.disabled = false;
    });
    box.append(form);
  }

  function markdownEditor(label, placeholder, maxLength, rows) {
    const control = textarea('', { placeholder, maxLength, rows, spellcheck: false });
    control.classList.add('settings-markdown-source');
    const editor = element('div', 'settings-markdown-editor');
    const preview = element('div', 'markdown settings-markdown-preview');
    preview.hidden = true;
    preview.tabIndex = 0;
    preview.setAttribute('aria-label', label + ' preview');
    const source = field(label, control);
    const toggle = button('Preview Markdown', () => {
      const showPreview = preview.hidden;
      if (showPreview) {
        preview.replaceChildren(control.value.trim() ? markdown.render(control.value) : element('p', 'settings-muted', 'No content to preview.'));
      }
      source.hidden = showPreview;
      preview.hidden = !showPreview;
      toggle.textContent = showPreview ? 'Edit Markdown' : 'Preview Markdown';
    });
    editor.append(actions(toggle), source, preview);
    return { editor, control };
  }

  function dictationSettings(host) {
    const dictation = group(host, 'Dictation');
    const trimLabel = 'Trim long pauses';
    const trim = switchControl(preferences.personalization?.trimDictationSilence === true, trimLabel);
    const trimStatus = status();
    dictation.append(row(trimLabel, 'Shorten quiet gaps longer than one second while keeping about ¾ second of pause.', trim), trimStatus);
    trim.addEventListener('change', async () => {
      trim.disabled = true;
      if (!await savePreferences('personalization', { trimDictationSilence: trim.checked }, trimStatus)) {
        trim.checked = preferences.personalization?.trimDictationSilence === true;
      }
      trim.disabled = false;
    });
    const models = element('div', 'settings-dictation-models');
    models.setAttribute('role', 'radiogroup');
    models.setAttribute('aria-label', 'Dictation model');
    const localModels = element('div', 'settings-local-dictation-models');
    const catalogStatus = status();
    const dictationStatus = status();
    const retry = button('Retry model list', () => void loadModels());
    retry.hidden = true;
    const downloads = new Set();
    const options = new Map();
    let loading = false;
    let pendingSelection;
    let catalogVersion = 0;

    const openAi = element('div', 'settings-form settings-openai-dictation');
    const cloudModel = select([], '');
    cloudModel.setAttribute('aria-label', 'OpenAI transcription model');
    const cloudDetail = element('p', 'settings-muted');
    const pricing = button('OpenAI pricing', async () => {
      try { await request('openExternal', { url: pricing.dataset.url }); }
      catch (error) { message(dictationStatus, errorText(error), true); }
    });
    pricing.hidden = true;
    openAi.append(row('OpenAI transcription model', '', cloudModel), actions(cloudDetail, pricing));
    const keyForm = element('form', 'settings-form');
    const key = input('', { type: 'password', autocomplete: 'new-password', maxLength: 1024, required: true, spellcheck: false });
    const keyStatus = status();
    const saveKey = saveButton('Save key');
    const removeKey = button('Remove key', () => void changeKey(null));
    let configured = false;
    let savingKey = false;
    let keyRevision = 0;

    function updateChoices() {
      const selected = pendingSelection ?? preferences.personalization?.dictationModel ?? 'auto';
      for (const [id, entry] of options) {
        const { choice, download, model } = entry;
        choice.checked = id === selected;
        choice.disabled = Boolean(pendingSelection) || Boolean(model && !model.installed);
        if (!download) continue;
        const installing = downloads.has(id);
        download.hidden = model.installed;
        download.disabled = installing;
        download.textContent = installing ? 'Downloading…' : 'Download';
      }
    }

    function modelRow(id, label, detail, model) {
      const wrapper = element('div', 'settings-row settings-dictation-row');
      const control = element('label', 'settings-dictation-choice');
      const choice = input(id, { type: 'radio', name: 'dictation-model' });
      choice.className = '';
      choice.setAttribute('aria-label', label);
      const description = element('span', 'settings-row-description');
      description.append(element('strong', '', label));
      if (detail) {
        const note = element('span', 'settings-muted', detail);
        note.id = 'settings-field-' + ++fieldSequence;
        choice.setAttribute('aria-describedby', note.id);
        description.append(note);
      }
      control.append(choice, description);
      wrapper.append(control);
      choice.addEventListener('change', async () => {
        if (!choice.checked || pendingSelection) return;
        pendingSelection = id;
        updateChoices();
        await savePreferences('personalization', { dictationModel: id }, dictationStatus);
        pendingSelection = undefined;
        updateChoices();
        void showOpenAiSettings();
      });
      const entry = { choice, model, wrapper };
      if (model) {
        const download = button('Download', () => void downloadModel(id), 'outline-button settings-dictation-download');
        download.setAttribute('aria-label', 'Download ' + label);
        entry.download = download;
        wrapper.append(download);
      }
      options.set(id, entry);
      return wrapper;
    }

    function displaySize(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '';
      return bytes >= 1e9 ? (bytes / 1e9).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' GB'
        : Math.round(bytes / 1e6) + ' MB';
    }

    function addLocalModel(model) {
      const detail = [model.description, displaySize(model.sizeBytes)].filter(Boolean).join(' · ');
      const entry = options.get(model.id);
      const updated = modelRow(model.id, model.label, detail, model);
      updated.classList.toggle('settings-dictation-uninstalled', !model.installed);
      if (entry) entry.wrapper.replaceWith(updated);
      else localModels.append(updated);
    }

    async function downloadModel(id) {
      const entry = options.get(id);
      if (!entry?.model || entry.model.installed || downloads.has(id)) return;
      downloads.add(id);
      updateChoices();
      message(dictationStatus, 'Downloading ' + entry.model.label + '…');
      try {
        const installed = await request('downloadDictationModel', { id });
        catalogVersion++;
        addLocalModel(installed);
        message(dictationStatus, installed.label + ' is ready to use.');
      } catch (error) {
        message(dictationStatus, errorText(error), true);
      } finally {
        downloads.delete(id);
        updateChoices();
      }
    }

    function updateCloudDetail() {
      const selected = cloudModel.selectedOptions[0];
      cloudDetail.textContent = selected?.dataset.detail ?? '';
    }

    async function loadModels() {
      if (loading) return;
      loading = true;
      retry.hidden = true;
      if (!localModels.children.length) message(catalogStatus, 'Checking installed Whisper models…');
      const version = catalogVersion;
      try {
        const catalog = await request('getDictationModels');
        if (version !== catalogVersion) return;
        for (const model of catalog.local) addLocalModel(model);
        cloudModel.replaceChildren(...catalog.cloud.map(model => {
          const label = [model.label, model.rate, model.deprecated ? 'Legacy' : ''].filter(Boolean).join(' · ');
          const choice = new Option(label, model.id);
          choice.dataset.detail = [model.id, model.description].filter(Boolean).join(' · ');
          return choice;
        }));
        cloudModel.value = preferences.personalization?.openAiDictationModel ?? 'gpt-transcribe';
        if (cloudModel.selectedIndex < 0 && cloudModel.options.length) cloudModel.selectedIndex = 0;
        cloudModel.disabled = !cloudModel.options.length;
        updateCloudDetail();
        pricing.dataset.url = catalog.pricingUrl ?? '';
        pricing.hidden = !catalog.pricingUrl;
        message(catalogStatus);
      } catch (error) {
        message(catalogStatus, errorText(error), true);
        retry.hidden = false;
      } finally {
        loading = false;
        updateChoices();
        if (version !== catalogVersion) void loadModels();
      }
    }

    cloudModel.disabled = true;
    cloudModel.addEventListener('change', async () => {
      cloudModel.disabled = true;
      if (!await savePreferences('personalization', { openAiDictationModel: cloudModel.value }, dictationStatus)) {
        cloudModel.value = preferences.personalization?.openAiDictationModel ?? 'gpt-transcribe';
      }
      cloudModel.disabled = false;
      updateCloudDetail();
    });

    function showKeyStatus() {
      key.placeholder = configured ? 'Saved. Enter a key to replace it.' : 'Enter an OpenAI API key';
      key.disabled = saveKey.disabled = savingKey;
      removeKey.disabled = savingKey || !configured;
    }

    async function showOpenAiSettings() {
      openAi.hidden = preferences.personalization?.dictationModel !== 'openai';
      const revision = ++keyRevision;
      if (openAi.hidden) {
        key.value = '';
        return;
      }
      try {
        const result = await request('getDictationApiKeyStatus');
        if (revision !== keyRevision) return;
        configured = result?.configured === true;
        showKeyStatus();
      } catch (error) {
        if (revision === keyRevision) message(keyStatus, errorText(error), true);
      }
    }

    async function changeKey(apiKey) {
      if (savingKey) return;
      savingKey = true;
      keyRevision++;
      showKeyStatus();
      message(keyStatus, apiKey === null ? 'Removing…' : 'Saving…');
      try {
        const result = await request('setDictationApiKey', { apiKey });
        configured = result?.configured === true;
        key.value = '';
        message(keyStatus, configured ? 'Key saved.' : 'Key removed.');
      } catch (error) {
        message(keyStatus, errorText(error), true);
      } finally {
        savingKey = false;
        showKeyStatus();
      }
    }

    const keyHelp = 'With OpenAI selected, Convoke sends your dictation recordings to OpenAI using this key. API charges may apply.';
    keyForm.append(field('OpenAI API key', key, keyHelp), actions(saveKey, removeKey, keyStatus));
    onSubmit(keyForm, () => changeKey(key.value));
    showKeyStatus();
    openAi.append(keyForm);
    models.append(modelRow('auto', 'Automatic', 'Choose an installed Whisper model for your hardware.'),
      localModels, modelRow('openai', 'OpenAI API', 'Use your own key for online transcription.'));
    dictation.append(models, catalogStatus, retry, dictationStatus, openAi);
    updateChoices();
    void showOpenAiSettings();
    refreshDictationModels = loadModels;
    void loadModels();
  }

  function personalization(host) {
    const behavior = group(host, 'Chat behavior');
    const followUps = select([['steer', 'Steer'], ['queue', 'Queue']], preferences.personalization?.followUpBehavior ?? 'steer');
    followUps.setAttribute('aria-label', 'Follow-up behavior');
    const followUpStatus = status();
    behavior.append(row('Follow-up behavior', 'Choose what Send does while an agent is working. Ctrl+Enter uses the other mode.', followUps), followUpStatus);
    followUps.addEventListener('change', async () => {
      followUps.disabled = true;
      if (!await savePreferences('personalization', { followUpBehavior: followUps.value }, followUpStatus)) {
        followUps.value = preferences.personalization?.followUpBehavior ?? 'steer';
      }
      followUps.disabled = false;
    });

    const suggestionLabel = 'Next message suggestions';
    const suggestions = switchControl(preferences.personalization?.messageSuggestions !== false, suggestionLabel);
    const suggestionFeedback = status();
    behavior.append(row(suggestionLabel, 'Let the model suggest a short follow-up with its answer. No extra request. Press Tab on desktop or Space on Remote to fill the draft.', suggestions), suggestionFeedback);
    suggestions.addEventListener('change', async () => {
      suggestions.disabled = true;
      if (!await savePreferences('personalization', { messageSuggestions: suggestions.checked }, suggestionFeedback)) {
        suggestions.checked = preferences.personalization?.messageSuggestions !== false;
      }
      suggestions.disabled = false;
    });

    const sidebarAgentsLabel = 'Show sub-agents in the chat list';
    const sidebarAgents = switchControl(preferences.personalization?.showSidebarAgents === true, sidebarAgentsLabel);
    const sidebarFeedback = status();
    behavior.append(row(sidebarAgentsLabel, 'Show sub-agent conversations beneath their lead chat.', sidebarAgents), sidebarFeedback);
    sidebarAgents.addEventListener('change', async () => {
      sidebarAgents.disabled = true;
      if (!await savePreferences('personalization', { showSidebarAgents: sidebarAgents.checked }, sidebarFeedback)) {
        sidebarAgents.checked = preferences.personalization?.showSidebarAgents === true;
      }
      sidebarAgents.disabled = false;
    });

    const recovery = group(host, 'Reconnecting agents', 'A continued agent is sent “Continue.” with the chat’s current access mode.');
    for (const [key, label, detail] of [
      ['sessionTracking', 'Session tracking', 'Remember which agents are running. When Convoke reopens after a quit, restart or update, continue them.'],
      ['crashRecovery', 'Automatic crash recovery', 'Restart an agent that fails and resume its session, a few times at most. Also continues agents after Convoke crashes.'],
      ['reconnect', 'Reconnect after internet drops', 'When the connection is lost, wait for it to come back and then continue the agent.'],
    ]) {
      const toggle = switchControl(preferences.personalization?.[key] !== false, label);
      const feedback = status();
      recovery.append(row(label, detail, toggle), feedback);
      toggle.addEventListener('change', async () => {
        toggle.disabled = true;
        if (!await savePreferences('personalization', { [key]: toggle.checked }, feedback)) {
          toggle.checked = preferences.personalization?.[key] !== false;
        }
        toggle.disabled = false;
      });
    }

    const sessions = group(host, 'Provider sessions');
    for (const [key, label, detail] of [
      ['nativeSessions', 'Link new chats to the provider', 'Use native history for supported CLI providers. API and local model chats keep their history in Convoke.'],
      ['groupNativeSessions', 'Group new Codex chats in Convo', 'Put new linked Codex chats in a Convo project. Claude Code uses its working folder.'],
    ]) {
      const toggle = select([['on', 'On'], ['off', 'Off']], preferences.personalization?.[key] === false ? 'off' : 'on');
      toggle.setAttribute('aria-label', label);
      const feedback = status();
      sessions.append(row(label, detail, toggle), feedback);
      toggle.addEventListener('change', async () => {
        toggle.disabled = true;
        if (!await savePreferences('personalization', { [key]: toggle.value === 'on' }, feedback)) {
          toggle.value = preferences.personalization?.[key] === false ? 'off' : 'on';
        }
        toggle.disabled = false;
      });
    }

    const loggingLabel = 'Log native usage for worker and coordination calls';
    const logging = switchControl(preferences.personalization?.logNativeUsage === true, loggingLabel);
    const loggingFeedback = status();
    const loggingRow = row(loggingLabel, 'Let tools like Tokscale count usage from Claude Code and Codex worker and coordination calls. This saves conversation content, including prompts and responses, in the providers’ local session histories. Applies to new calls in both existing and new chats. Earlier calls are not re-uploaded.', logging);
    const loggingDetail = loggingRow.querySelector('.settings-muted');
    loggingDetail.id = 'settings-native-usage-detail';
    logging.setAttribute('aria-describedby', loggingDetail.id);
    sessions.append(loggingRow, loggingFeedback);
    logging.addEventListener('change', async () => {
      logging.disabled = true;
      if (!await savePreferences('personalization', { logNativeUsage: logging.checked }, loggingFeedback)) {
        logging.checked = preferences.personalization?.logNativeUsage === true;
      }
      logging.disabled = false;
    });

    dictationSettings(host);

    const reply = group(host, 'Reply preferences');
    const form = element('form', 'settings-form');
    const saved = preferences.personalization || {};
    const style = select([['default', 'Default'], ['concise', 'Concise'], ['detailed', 'Detailed']], saved.replyStyle || 'default');
    const tone = select([['default', 'Default'], ['direct', 'Direct'], ['friendly', 'Friendly'], ['technical', 'Technical']], saved.tone || 'default');
    const notes = textarea(saved.instructions || '', { rows: 4, maxLength: 12000, placeholder: 'For example, put the answer first and use metric units.' });
    const save = saveButton('Save reply preferences');
    const line = status();
    const pair = element('div', 'settings-field-grid');
    pair.append(field('Length and detail', style), field('Tone', tone));
    form.append(pair, field('Additional preferences', notes), actions(save, line));
    reply.append(form);
    onSubmit(form, async () => {
      save.disabled = true;
      await savePreferences('personalization', { replyStyle: style.value, tone: tone.value, instructions: notes.value }, line);
      save.disabled = false;
    });

    const instructions = group(host, 'AGENTS.md', 'Convoke uses this Markdown file as instructions across your conversations.');
    const instructionsForm = element('form', 'settings-form');
    const { editor, control } = markdownEditor('Agent instructions', '# Agent instructions', 40000, 10);
    const path = element('p', 'settings-path');
    const notice = status();
    const saveInstructions = saveButton('Save AGENTS.md');
    const reload = button('Load instructions', () => void load());
    reload.hidden = true;
    instructionsForm.hidden = true;
    instructionsForm.id = 'settings-agent-instructions-editor';
    let instructionsLoaded = false;
    let instructionsLoading;
    const editInstructions = button('Edit AGENTS.md', async () => {
      const show = instructionsForm.hidden;
      instructionsForm.hidden = !show;
      editInstructions.textContent = show ? 'Hide editor' : 'Edit AGENTS.md';
      editInstructions.setAttribute('aria-expanded', String(show));
      if (show) {
        if (!instructionsLoaded) await load();
        if (!instructionsForm.hidden && !control.disabled) control.focus();
      }
    });
    editInstructions.setAttribute('aria-controls', instructionsForm.id);
    editInstructions.setAttribute('aria-expanded', 'false');
    function load() {
      if (instructionsLoading) return instructionsLoading;
      control.disabled = saveInstructions.disabled = true;
      reload.hidden = true;
      instructionsLoading = perform(reload, notice, 'Loading AGENTS.md…', async () => {
        try {
          const result = await request('getAgentInstructions');
          control.value = result.text;
          path.textContent = result.path;
          instructionsLoaded = true;
          control.disabled = saveInstructions.disabled = false;
          message(notice);
        } catch (error) {
          reload.hidden = false;
          throw error;
        }
      }).finally(() => {
        instructionsLoading = null;
      });
      return instructionsLoading;
    }
    instructionsForm.append(path, editor, actions(saveInstructions, reload, notice));
    const editorToolbar = actions(editInstructions);
    editorToolbar.classList.add('settings-editor-toolbar');
    instructions.append(editorToolbar, instructionsForm);
    onSubmit(instructionsForm, () => perform(saveInstructions, notice, 'Saving…', async () => {
      const result = await request('saveAgentInstructions', { text: control.value });
      path.textContent = result.path;
      message(notice, 'Saved AGENTS.md.');
    }));
  }

  function managementList(host, title, addLabel, edit, add, editLabel = 'Edit') {
    const box = group(host, title);
    const top = actions();
    const addButton = button(addLabel, add);
    addButton.prepend(icon('plus'));
    top.append(addButton);
    const list = element('div', 'settings-records');
    const editor = element('div', 'settings-record-editor');
    const notice = status();
    box.append(top, list, notice);
    host.append(editor);
    function draw(entries, empty, description, canEdit = () => true) {
      list.replaceChildren();
      if (!entries.length) list.append(element('p', 'settings-muted settings-empty', empty));
      for (const item of entries) {
        const label = canEdit(item) ? button(editLabel, () => edit(item)) : null;
        label?.setAttribute('aria-label', editLabel + ' ' + item.name);
        const detail = description(item);
        list.append(row(item.name, item.enabled ? detail : ['Disabled', detail].filter(Boolean).join(' · '), label));
      }
    }
    return { top, list, editor, notice, draw };
  }

  function confirmRemove(container, itemName, callback) {
    container.replaceChildren();
    const line = element('p', '', 'Remove ' + itemName + '?');
    const confirm = button('Remove', () => void callback(confirm), 'outline-button settings-danger');
    const cancel = button('Keep', () => { container.hidden = true; });
    container.append(line, actions(cancel, confirm));
    container.hidden = false;
    confirm.focus();
  }

  function mcp(host) {
    let editorVersion = 0;
    const view = managementList(host, 'Configured servers', 'Add MCP server', edit, () => edit());
    function entries() { return preferences.mcpServers || []; }
    function draw() {
      view.draw(entries(), 'No MCP servers configured.', item => item.transport === 'stdio' ? item.command : item.url);
    }
    refreshMcpServers = draw;

    function edit(server) {
      const version = ++editorVersion;
      view.editor.replaceChildren();
      message(view.notice);
      const box = group(view.editor, server ? 'Edit MCP server' : 'Add MCP server');
      const form = element('form', 'settings-form');
      const name = input(server?.name || '', { required: true, maxLength: 100, placeholder: 'Documentation server' });
      const transport = select([['stdio', 'Local process (stdio)'], ['http', 'Streamable HTTP']], server?.transport || 'stdio');
      const enabled = switchControl(server?.enabled !== false, 'Enable MCP server');
      const command = input(server?.command || '', { maxLength: 4096, placeholder: 'node', spellcheck: false });
      const args = textarea(JSON.stringify(server?.args || []), { rows: 3, spellcheck: false });
      args.classList.add('settings-markdown-source');
      const envVars = textarea((server?.envVars || []).join('\n'), { maxLength: 8320, rows: 2, placeholder: 'MCP_API_TOKEN\nMCP_ORG', spellcheck: false });
      envVars.classList.add('settings-markdown-source');
      const url = input(server?.url || '', { type: 'url', maxLength: 4096, placeholder: 'http://localhost:3000/mcp', spellcheck: false });
      const bearer = input(server?.bearerTokenEnv || '', { maxLength: 128, placeholder: 'MCP_API_TOKEN', spellcheck: false });
      const local = element('div', 'settings-form');
      const remote = element('div', 'settings-form');
      local.append(
        field('Executable', command, 'Enter the executable name or full path.'),
        field('Arguments', args, 'Enter a JSON array of strings, such as ["server.js"].'),
        field('Environment variable names', envVars, 'Optional. Enter one name per line. Values come from Convoke’s environment.'),
      );
      remote.append(field('Endpoint URL', url), field('Bearer token environment variable', bearer, 'Optional. Enter the name of the environment variable containing the token.'));
      const line = status();
      const confirm = element('div', 'settings-confirm');
      confirm.hidden = true;
      const save = saveButton('Save server');
      const cancel = button('Cancel', () => closeEditor());
      const test = button('Test connection', () => void testConnection());
      const controls = actions(save, test, cancel);
      const itemId = server?.id || crypto.randomUUID();

      function closeEditor() {
        if (version !== editorVersion) return;
        ++editorVersion;
        view.editor.replaceChildren();
        view.top.querySelector('button')?.focus();
      }

      function updateTransport() {
        const stdio = transport.value === 'stdio';
        local.hidden = !stdio;
        remote.hidden = stdio;
        command.disabled = args.disabled = envVars.disabled = !stdio;
        url.disabled = bearer.disabled = stdio;
        command.required = stdio;
        url.required = !stdio;
        message(line);
      }

      function payload() {
        const stdio = transport.value === 'stdio';
        let parsed = [];
        if (stdio && args.value.trim()) {
          try { parsed = JSON.parse(args.value); } catch { throw new Error('Enter arguments as a JSON array of strings.'); }
          if (!Array.isArray(parsed) || parsed.some(value => typeof value !== 'string')) throw new Error('Enter arguments as a JSON array of strings.');
        }
        return {
          id: itemId, name: name.value.trim(), enabled: enabled.checked, transport: transport.value,
          command: stdio ? command.value.trim() : '', args: parsed, url: stdio ? '' : url.value.trim(),
          envVars: stdio ? envVars.value.split('\n').map(value => value.trim()).filter(Boolean) : [],
          bearerTokenEnv: stdio ? '' : bearer.value.trim(),
        };
      }

      async function testConnection() {
        if (!form.reportValidity()) return;
        await perform(test, line, 'Connecting…', async () => {
          const result = await request('testMcpServer', payload());
          message(line, 'Connected to ' + (result.name || name.value) + '. ' + result.toolCount + (result.toolCount === 1 ? ' tool' : ' tools') + ' available.');
          if (result.tools?.length) line.title = result.tools.join(', ');
        });
      }

      if (server) {
        const remove = button('Remove server', () => confirmRemove(confirm, server.name, async control => {
          control.disabled = true;
          if (await savePreferences('mcpServers', () => entries().filter(item => item.id !== server.id), line)) {
            draw();
            closeEditor();
            message(view.notice, 'Removed ' + server.name + '.');
          }
          control.disabled = false;
        }), 'outline-button settings-danger');
        controls.append(remove);
      }
      transport.addEventListener('change', updateTransport);
      updateTransport();
      form.append(field('Name', name), field('Transport', transport), local, remote, row('Enabled', '', enabled), controls, confirm, line);
      onSubmit(form, () => perform(save, line, 'Saving…', async () => {
        const entry = payload();
        const next = () => server ? entries().map(item => item.id === entry.id ? entry : item) : [...entries(), entry];
        if (await savePreferences('mcpServers', next, line)) {
          draw();
          closeEditor();
          message(view.notice, 'Saved ' + entry.name + '.');
        }
      }));
      box.append(form);
      name.focus();
      box.scrollIntoView({ block: 'nearest' });
    }
    draw();
  }

  function codexSkills(host) {
    const box = group(host, 'Codex skills',
      'Use $name in a Codex chat to request a skill. Full Access includes enabled profile plugins. Available tools can vary by project and permissions.');
    const notice = status();
    const list = element('div', 'settings-records');
    const filter = input('', { type: 'search', placeholder: 'Search Codex skills', hidden: true });
    filter.setAttribute('aria-label', 'Search Codex skills');
    let catalog = [];
    function draw() {
      const query = filter.value.trim().toLowerCase();
      const matches = catalog.filter(item => ('$' + item.name + ' ' + item.description).toLowerCase().includes(query));
      list.replaceChildren();
      for (const item of matches) {
        const mention = '$' + item.name;
        const copy = button('Copy', () => void perform(copy, notice, 'Copying…', async () => {
          await request('copyText', { text: mention });
          message(notice, 'Copied ' + mention);
        }));
        copy.setAttribute('aria-label', 'Copy ' + mention);
        list.append(row(mention, item.description, copy));
      }
      message(notice, catalog.length ? matches.length + ' of ' + catalog.length + ' skills' : 'No enabled Codex skills found.');
    }
    filter.addEventListener('input', draw);
    const load = button('Show Codex skills', () => void perform(load, notice, 'Checking Codex…', async () => {
      catalog = await request('listCodexSkills');
      filter.hidden = !catalog.length;
      load.textContent = 'Refresh';
      draw();
    }));
    box.append(actions(load, filter), notice, list);
  }

  function skills(host) {
    let entries = [];
    let editorVersion = 0;
    codexSkills(host);
    const view = managementList(host, 'Convoke skills', 'Create skill', edit, () => edit());
    const add = view.top.firstElementChild;
    const importButton = button('Import files', () => void importFrom('importSkill', importButton, 'Opening file picker…'));
    const importFolder = button('Import folders', () => void importFrom('importSkillFolder', importFolder, 'Opening folder picker…'));
    importFolder.prepend(icon('folder-plus'));
    const retry = button('Reload skills', () => void load());
    retry.hidden = true;
    view.top.append(importButton, importFolder, retry);
    const inbox = actions();
    const open = button('Open .skills', () => void perform(open, view.notice, 'Opening folder…', async () => {
      await request('openSkillsFolder');
      message(view.notice);
    }));
    const bulk = button('Import all from .skills', () => void importFrom('importDroppedSkills', bulk, 'Importing skills…'));
    inbox.append(open, bulk);
    view.top.after(element('p', 'settings-muted',
      'Drop folders containing SKILL.md or standalone Markdown files into .skills, then import all. Existing skills stay unchanged.'), inbox);

    function draw() {
      view.draw(entries, 'No Convoke skills installed.', item => ['$' + item.id, item.description,
        item.pluginId && 'From plugin ' + item.pluginId].filter(Boolean).join(' · '), item => !item.pluginId);
    }

    async function importFrom(method, control, progress) {
      importButton.disabled = importFolder.disabled = bulk.disabled = retry.disabled = true;
      await perform(control, view.notice, progress, async () => {
        const result = await request(method);
        if (result) {
          entries = result.entries;
          retry.hidden = true;
          draw();
        }
        if (!result) return message(view.notice);
        const { imported, errors } = result;
        const summary = imported || errors.length
          ? `Imported ${imported} skill${imported === 1 ? '' : 's'}.`
          : 'No skills found. Add skill folders or Markdown files to .skills first.';
        message(view.notice, [summary, ...errors.map(item => item.name + ' — ' + item.message)].join(' '), !!errors.length);
      });
      importButton.disabled = importFolder.disabled = bulk.disabled = retry.disabled = false;
    }

    async function load() {
      add.disabled = importButton.disabled = importFolder.disabled = bulk.disabled = true;
      retry.hidden = true;
      await perform(retry, view.notice, 'Loading skills…', async () => {
        try {
          entries = await request('listSkills');
          draw();
          message(view.notice);
        } catch (error) {
          retry.hidden = false;
          throw error;
        }
      });
      add.disabled = importButton.disabled = importFolder.disabled = bulk.disabled = false;
    }

    function edit(skill) {
      const version = ++editorVersion;
      view.editor.replaceChildren();
      message(view.notice);
      const box = group(view.editor, skill ? 'Edit skill' : 'Create skill');
      const form = element('form', 'settings-form');
      const name = input(skill?.name || '', { required: true, maxLength: 100, placeholder: 'Code review' });
      const description = input(skill?.description || '', { maxLength: 400, placeholder: 'Review a change for regressions and missing validation.' });
      const enabled = switchControl(skill?.enabled !== false, 'Enable skill');
      const { editor, control } = markdownEditor('Skill instructions', '# Instructions', 20000, 10);
      control.value = skill?.body || '';
      const line = status();
      const confirm = element('div', 'settings-confirm');
      confirm.hidden = true;
      const save = saveButton('Save skill');
      const controls = actions(save, button('Cancel', () => closeEditor()));

      function closeEditor() {
        if (version !== editorVersion) return;
        ++editorVersion;
        view.editor.replaceChildren();
        add.focus();
      }

      if (skill) {
        const remove = button('Remove skill', () => confirmRemove(confirm, skill.name, control => perform(control, line, 'Removing…', async () => {
          entries = await request('removeSkill', { id: skill.id });
          draw();
          closeEditor();
          message(view.notice, 'Removed ' + skill.name + '.');
        })), 'outline-button settings-danger');
        controls.append(remove);
        form.append(element('p', 'settings-path', skill.path));
      }
      form.append(field('Name', name), field('Description', description), editor, row('Enabled', 'Type ' + (skill ? '$' + skill.id : '$skill-name') + ' in a message to use this skill.', enabled), controls, confirm, line);
      onSubmit(form, () => perform(save, line, 'Saving…', async () => {
        entries = await request('saveSkill', { id: skill?.id, name: name.value.trim(), description: description.value.trim(), body: control.value, enabled: enabled.checked });
        draw();
        closeEditor();
        message(view.notice, 'Saved ' + name.value.trim() + '.');
      }));
      box.append(form);
      name.focus();
      box.scrollIntoView({ block: 'nearest' });
    }
    refreshSkills = load;
    void load();
  }

  function plugins(host) {
    let entries = [];
    const view = managementList(host, 'Installed plugins', 'Import plugin folder', manage, () => void importPlugin(), 'Manage');
    const importButton = view.top.firstElementChild;
    importButton.firstElementChild.replaceWith(icon('folder-plus'));
    const retry = button('Reload plugins', () => void load());
    retry.hidden = true;
    view.top.append(retry);

    function draw() {
      view.draw(entries, 'No plugins installed.', item => [item.enabled && 'Enabled', item.version && 'v' + item.version,
        item.description].filter(Boolean).join(' · '));
    }

    function adopt(result) {
      entries = result;
      draw();
      void refreshSkills?.();
    }

    async function load() {
      importButton.disabled = true;
      retry.hidden = true;
      await perform(retry, view.notice, 'Loading plugins…', async () => {
        try {
          entries = await request('listPlugins');
          draw();
          message(view.notice);
        } catch (error) {
          retry.hidden = false;
          throw error;
        }
      });
      importButton.disabled = false;
    }

    async function importPlugin() {
      retry.disabled = true;
      await perform(importButton, view.notice, 'Opening folder picker…', async () => {
        const result = await request('importPlugin');
        if (result) {
          retry.hidden = true;
          adopt(result);
        }
        message(view.notice, result ? 'Plugin imported.' : '');
      });
      retry.disabled = false;
    }

    function manage(plugin) {
      view.editor.replaceChildren();
      message(view.notice);
      const box = group(view.editor, plugin.name);
      const details = element('div', 'settings-form');
      const enabled = switchControl(plugin.enabled, 'Enable ' + plugin.name);
      const line = status();
      const confirm = element('div', 'settings-confirm');
      confirm.hidden = true;
      const remove = button('Remove plugin', () => confirmRemove(confirm, plugin.name, control => perform(control, line, 'Removing…', async () => {
        enabled.disabled = remove.disabled = true;
        try {
          adopt(await request('removePlugin', { id: plugin.id }));
          if (box.isConnected) closeEditor();
          message(view.notice, 'Removed ' + plugin.name + '.');
        } finally {
          enabled.disabled = remove.disabled = false;
        }
      })), 'outline-button settings-danger');

      function closeEditor() {
        view.editor.replaceChildren();
        importButton.focus();
      }

      enabled.addEventListener('change', () => void perform(enabled, line, 'Saving…', async () => {
        confirm.hidden = true;
        remove.disabled = true;
        try {
          adopt(await request('updatePlugin', { id: plugin.id, enabled: enabled.checked }));
          message(line, enabled.checked ? 'Plugin enabled.' : 'Plugin disabled.');
        } finally {
          enabled.checked = entries.some(item => item.id === plugin.id && item.enabled);
          remove.disabled = false;
        }
      }));
      if (plugin.path) details.append(element('p', 'settings-path', plugin.path));
      details.append(row('Enabled', '', enabled));
      if (plugin.skills.length) details.append(row('Bundled skills', plugin.skills.map(id => '$' + id).join(', ')));
      if (plugin.mcpServers.length) {
        const names = plugin.mcpServers.map(id => preferences.mcpServers?.find(server => server.id === id)?.name ?? id);
        details.append(row('Bundled MCP servers', names.join(', ') + '. Manage these connections in MCP servers.'));
      }
      details.append(actions(button('Close', closeEditor), remove), confirm, line);
      box.append(details);
      enabled.focus();
      box.scrollIntoView({ block: 'nearest' });
    }
    void load();
  }

  const namedKeys = new Map([
    [' ', 'Space'], ['ArrowUp', 'Up'], ['ArrowDown', 'Down'], ['ArrowLeft', 'Left'], ['ArrowRight', 'Right'],
    ['Escape', 'Escape'], ['Tab', 'Tab'], ['Enter', 'Enter'], ['Backspace', 'Backspace'], ['Delete', 'Delete'],
    ['Insert', 'Insert'], ['Home', 'Home'], ['End', 'End'], ['PageUp', 'PageUp'], ['PageDown', 'PageDown'],
  ]);

  const punctuation = new Map([
    ['Backquote', '`'], ['Minus', '-'], ['Equal', '='], ['BracketLeft', '['], ['BracketRight', ']'], ['Backslash', '\\'],
    ['Semicolon', ';'], ['Quote', "'"], ['Comma', ','], ['Period', '.'], ['Slash', '/'],
  ]);

  function shortcutAccelerator(event) {
    if (event.isComposing || event.getModifierState?.('AltGraph')) return '';
    const functionKey = /^F(?:[1-9]|1\d|2[0-4])$/.test(event.key);
    if (!functionKey && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) return event.key === 'Enter' ? 'Enter' : '';
    let key = functionKey ? event.key : namedKeys.get(event.key);
    if (!key && (event.ctrlKey || event.altKey || event.metaKey)) {
      const code = event.code || '';
      if (/^Numpad[0-9]$/.test(code)) key = code;
      else if (/^Key[A-Z]$|^Digit[0-9]$/.test(code)) key = code.at(-1);
      else key = punctuation.get(code);
      if (!key && /^[\p{L}\p{N}\p{P}\p{S}]$/u.test(event.key)) key = event.key.toUpperCase();
    }
    if (!key) return '';
    return [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Win', key].filter(Boolean).join('+');
  }

  function stopCapture() {
    if (!capture) return;
    const active = capture;
    capture = null;
    active.button.removeAttribute('data-capturing');
    active.draw();
  }

  function shortcuts(host) {
    const definitions = options.shortcutActions || [];
    const box = group(host, 'Application shortcuts', 'Select a shortcut to record a new key combination. Press Esc to cancel.');
    const line = status();
    const shortcutValue = ({ id, accelerator }) => ({ enabled: true, accelerator, ...preferences.shortcuts?.[id] });
    const list = element('div', 'settings-shortcuts');
    for (const action of definitions) {
      const setting = shortcutValue(action);
      const edit = button('', startCapture, 'outline-button settings-shortcut-key');
      edit.title = 'Record shortcut for ' + action.label;
      const toggle = switchControl(setting.enabled, 'Enable shortcut for ' + action.label);
      const reset = button('Reset', () => void save({ enabled: true, accelerator: action.accelerator }));
      reset.setAttribute('aria-label', 'Reset shortcut for ' + action.label);

      function draw() {
        const current = shortcutValue(action);
        const keys = current.accelerator?.split('+');
        if (keys?.at(-1) === '' && keys.at(-2) === '') keys.splice(-2, 2, '+');
        edit.replaceChildren(...(keys?.length ? keys.map(key => element('kbd', '', key)) : ['Set shortcut']));
        edit.setAttribute('aria-label', 'Record shortcut for ' + action.label + (current.accelerator ? ', currently ' + current.accelerator : ''));
        toggle.checked = current.enabled;
        reset.disabled = current.enabled && current.accelerator === action.accelerator;
      }

      function startCapture() {
        if (capture?.button === edit) {
          stopCapture();
          return;
        }
        stopCapture();
        capture = { button: edit, draw, keydown };
        edit.textContent = 'Press keys…';
        edit.dataset.capturing = '';
        edit.setAttribute('aria-label', 'Press keys for ' + action.label + ' or Escape to cancel');
        edit.focus();
        message(line);
      }

      function keydown(event) {
        if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
          stopCapture();
          return;
        }
        if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph'].includes(event.key) || event.repeat) return;
        const accelerator = shortcutAccelerator(event);
        if (!accelerator || (accelerator === 'Enter' && action.id !== 'send')) {
          message(line, 'Use a modifier with another key, or press a function key.', true);
          return;
        }
        stopCapture();
        void save({ ...shortcutValue(action), accelerator });
      }

      async function save(value) {
        const duplicate = definitions.find(other => other.id !== action.id && value.enabled && shortcutValue(other).enabled &&
          shortcutValue(other).accelerator?.toLowerCase() === value.accelerator?.toLowerCase());
        if (duplicate) {
          message(line, value.accelerator + ' is already assigned to ' + duplicate.label + '.', true);
          draw();
          return;
        }
        edit.disabled = toggle.disabled = reset.disabled = true;
        await savePreferences('shortcuts', { [action.id]: value }, line);
        edit.disabled = toggle.disabled = false;
        draw();
      }

      edit.addEventListener('blur', () => {
        if (capture?.button === edit) stopCapture();
      });
      toggle.addEventListener('change', () => void save({ ...shortcutValue(action), enabled: toggle.checked }));
      draw();
      const controls = actions(edit, reset, toggle);
      controls.classList.add('settings-shortcut-controls');
      list.append(row(action.label, action.description, controls));
    }
    if (!definitions.length) list.append(element('p', 'settings-muted settings-empty', 'No application shortcuts are available.'));
    box.append(list, line);
  }

  function setup(configuration = {}) {
    options = configuration;
    window.convoke?.onMcpServersChanged?.(mcpServers => {
      if (!preferences) return;
      preferences = { ...preferences, mcpServers };
      refreshMcpServers?.();
    });
    return loadPreferences().catch(() => null);
  }

  function mount() {
    if (container) return;
    container = document.getElementById('settings-view');
    if (!container) return;
    container.classList.add('settings-view');
    container.setAttribute('aria-labelledby', 'settings-heading');
    const nav = element('aside', 'settings-nav');
    const back = button('Back to workspace', () => close(), 'settings-back');
    back.prepend(icon('back'));
    const title = element('h1', 'settings-nav-heading', 'Settings');
    title.prepend(icon('gear'));
    title.id = 'settings-heading';
    const tabs = element('div', 'settings-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', 'Settings categories');
    const updateOrientation = () => tabs.setAttribute('aria-orientation', container.clientWidth > 665 ? 'vertical' : 'horizontal');
    new ResizeObserver(updateOrientation).observe(container);
    nav.append(back, title, tabs);
    scroller = element('div', 'settings-scroller');
    container.append(nav, scroller);
    for (const [id, label, glyph, detail] of pages) {
      const tab = button(label, () => selectPage(id), 'settings-tab');
      tab.prepend(icon(glyph));
      tab.id = 'settings-tab-' + id;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', 'settings-panel-' + id);
      tabButtons.set(id, tab);
      tabs.append(tab);

      const panel = element('section', 'settings-panel');
      panel.id = 'settings-panel-' + id;
      panel.hidden = true;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', tab.id);
      panel.tabIndex = 0;
      const heading = element('header', 'settings-page-heading');
      heading.append(element('h2', '', label), element('p', 'settings-muted', detail));
      const host = element('div', 'settings-page-body');
      host.id = 'settings-' + id + '-body';
      panel.append(heading, host);
      scroller.append(panel);
      panels.set(id, { panel, host, scroll: 0, built: false });
    }
    tabs.addEventListener('keydown', event => {
      if (event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
      if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const current = pages.findIndex(([id]) => id === activeTab);
      const forward = event.key === 'ArrowDown' || event.key === 'ArrowRight';
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? pages.length - 1 : (current + (forward ? 1 : -1) + pages.length) % pages.length;
      event.preventDefault();
      const id = pages[next][0];
      selectPage(id);
      tabButtons.get(id).focus();
    });
    document.addEventListener('keydown', event => {
      if (capture) {
        event.preventDefault();
        event.stopImmediatePropagation();
        capture.keydown(event);
      }
    }, true);
  }

  async function populate(id, view, pageOptions) {
    if (id === 'usage' || id === 'analytics') {
      const render = id === 'usage' ? options.renderUsage : options.renderAnalytics;
      render?.(view.host, pageOptions);
      return;
    }
    if (view.built) {
      if (id === 'appearance') refreshColors?.();
      if (id === 'personalization') void refreshDictationModels?.();
      if (id === 'storage') void refreshConversationStorage?.();
      if (id === 'remote-control') void refreshRemoteControl?.();
      if (id === 'command-line') void refreshCommandLine?.();
      return;
    }
    if (view.loading) return;
    view.loading = true;
    view.host.replaceChildren(element('p', 'settings-muted', 'Loading settings…'));
    try {
      if (id !== 'remote-control' && id !== 'command-line') await loadPreferences();
      view.host.replaceChildren();
      const render = { appearance, personalization, 'remote-control': remoteControl, 'command-line': commandLine, storage, mcp, git, shortcuts, skills, plugins }[id];
      render(view.host);
      view.built = true;
    } catch (error) {
      const line = status();
      message(line, errorText(error), true);
      view.host.replaceChildren(line, button('Try again', () => void populate(id, view, pageOptions)));
    } finally {
      view.loading = false;
    }
  }

  function selectPage(id, pageOptions = {}) {
    const view = panels.get(id);
    if (!view) return;
    if (activeTab !== id) rememberPage();
    stopCapture();
    for (const [key, entry] of panels) {
      const selected = key === id;
      entry.panel.hidden = !selected;
      const tab = tabButtons.get(key);
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    activeTab = id;
    void populate(id, view, pageOptions);
    scroller.scrollTop = view.scroll;
  }

  function isOpen() {
    return !!container && !container.hidden;
  }

  function rememberPage() {
    const view = panels.get(activeTab);
    view.scroll = scroller.scrollTop;
    if (activeTab === 'analytics') options.hideAnalytics?.(view.host);
    if (activeTab === 'appearance') closeFontPicker?.();
  }

  function open(id = 'usage', pageOptions = {}) {
    mount();
    if (!container) return;
    if (!isOpen()) {
      previousFocus = document.activeElement;
      options.onOpen?.();
    }
    container.hidden = false;
    selectPage(panels.has(id) ? id : 'usage', pageOptions);
    tabButtons.get(activeTab).focus();
  }

  function close() {
    if (!isOpen()) return;
    stopCapture();
    rememberPage();
    container.hidden = true;
    options.onClose?.();
    if (previousFocus?.isConnected) previousFocus.focus();
    previousFocus = null;
  }

  function refresh() {
    if (isOpen() && activeTab === 'analytics') void populate(activeTab, panels.get(activeTab), {});
  }

  window.convokeSettings = { setup, open, close, refresh, isOpen, isCapturingShortcut: () => !!capture, shortcutAccelerator };
})();
