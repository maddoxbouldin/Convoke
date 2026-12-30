'use strict';

(() => {
  const names = { claude: 'Claude', codex: 'Codex' };
  const billingPages = new Map([
    ['openai', 'https://platform.openai.com/settings/organization/billing/overview'],
    ['anthropic', 'https://platform.claude.com/spending/billing'],
    ['gemini', 'https://aistudio.google.com/billing'],
    ['openrouter', 'https://openrouter.ai/settings/credits'],
  ]);
  const windows = [
    { minutes: 300, label: '5h', detail: 'Five-hour', radius: 20 },
    { minutes: 10080, label: 'Weekly', detail: 'Weekly', radius: 16 },
  ];
  const { metrics, totalsFor: usageTotals } = window.convokeUsageData;
  const numeral = new Intl.NumberFormat();
  const plural = new Intl.PluralRules();
  const creditCount = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 });
  const percent = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  const cost = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
  const wholeDollars = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const centDollars = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' });
  // Cents are noise on a large total, and fractions of a cent only matter for a tiny one.
  const dollars = value => (value >= 1000 ? wholeDollars : value >= 1 ? centDollars : cost).format(value);
  const resetDay = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
  const resetHour = new Intl.DateTimeFormat(undefined, { hour: 'numeric' });
  const resetMinute = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  let state = {};
  let filter = 'all';
  let footerSignature;
  let modalSignature;
  let refreshing = false;
  let refreshError = '';
  let modal;
  let content;
  let filters;
  let refreshButton;
  let importButton;
  let footer;
  let footerRefresh;
  let footerCards;
  let footerAll;
  let footerError;
  let filterOptionsSignature;
  let overview;
  let totalsHistory;
  let totalsArchive;
  let modalTransfer;
  let transferPending = '';
  let transferNotice = '';
  let transferError = false;
  let selectedChatId;
  const cachedTotals = new Map();

  function create(tag, className, text) {
    const element = document.createElement(tag);
    element.className = className;
    if (text != null) element.textContent = text;
    return element;
  }

  function button(className, text) {
    const element = create('button', className, text);
    element.type = 'button';
    return element;
  }

  function svg(tag, attributes) {
    const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    return element;
  }

  function matchesWindow(entry, config) {
    if (Number.isFinite(entry.windowMinutes)) return entry.windowMinutes === config.minutes;
    return config.minutes === 300 ? /\b5\s*[- ]?\s*h/i.test(entry.label) : /week|\b7\s*[- ]?\s*d/i.test(entry.label);
  }

  function providerRows() {
    // Usage can outlive a connection. Only discovery confirms a live provider.
    const rows = (state.providers ?? []).filter(row =>
      row.installed && row.authenticated === true && row.status === 'ready');
    const providers = new Map();
    for (const id of Object.keys(names)) {
      const row = rows.find(provider => provider.id === id);
      if (row) providers.set(id, row);
    }
    for (const row of rows) providers.set(row.id, row);
    return [...providers.values()];
  }

  function providerLabel(provider) {
    return provider.label || names[provider.id] || provider.id;
  }

  function balancesFor(usage) {
    return (usage?.balances ?? (usage?.balance ? [usage.balance] : [])).flatMap(balance => {
      if (!Number.isFinite(balance?.remaining)) return [];
      if (balance.kind === 'credits') {
        if (usage.id === 'codex' && balance.remaining === 0) return [];
        return [{ label: 'Credit balance', text: creditCount.format(balance.remaining) + (balance.remaining === 1 ? ' credit' : ' credits') }];
      }
      if (!/^[A-Z]{3}$/.test(balance.currency)) return [];
      const text = new Intl.NumberFormat(undefined, { style: 'currency', currency: balance.currency, maximumFractionDigits: 4 }).format(balance.remaining);
      const key = balance.kind === 'key-limit';
      return [{ label: key ? 'Key allowance remaining' : 'Account balance', text, key }];
    });
  }

  function usageValue(window) {
    const value = window?.remainingPercent;
    return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
  }

  function resetText(reset, now = Date.now()) {
    const date = new Date(reset);
    const time = (date.getMinutes() === 0 ? resetHour : resetMinute).format(date);
    const schedule = `Resets ${resetDay.format(date)} at ${time}`;
    const remaining = reset - now;
    if (remaining <= 0) return `${schedule} (reset time passed)`;
    const minutes = Math.floor(remaining / 60_000);
    if (!minutes) return `${schedule} (in less than a minute)`;
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    const duration = days ? `${days}d ${hours % 24}h` : hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
    return `${schedule} (in ${duration})`;
  }

  function updateResetTimes(root, now = Date.now()) {
    for (const clock of root.querySelectorAll('.cvu-limit-reset')) {
      const text = resetText(Date.parse(clock.dateTime), now);
      if (clock.textContent !== text) clock.textContent = text;
    }
  }

  function refreshResetTimes() {
    if (modal?.open) updateResetTimes(content);
    if (overview?.host.isConnected && !overview.host.closest('[hidden]')) updateResetTimes(overview.limits);
  }

  window.setInterval(refreshResetTimes, 30_000);
  window.addEventListener('focus', refreshResetTimes);

  function providerButton(provider) {
    const { id } = provider;
    const name = providerLabel(provider);
    const usage = state.providerUsage?.find(entry => entry.id === id);
    const balances = balancesFor(usage);
    const control = button('cvu-provider cvu-' + window.convokePickers.providerIcon(provider));
    const mark = svg('svg', { class: 'cvu-provider-icon', viewBox: '0 0 46 46', 'aria-hidden': 'true' });
    const values = create('span', 'cvu-values');
    const descriptions = [];
    for (const config of windows) {
      const matches = (usage?.windows || []).filter(entry => matchesWindow(entry, config));
      const usageWindow = matches.find(entry => entry.label === config.label) || matches[0];
      const remaining = usageValue(usageWindow);
      if (remaining == null) continue;
      const formatted = percent.format(remaining) + '%';
      const description = (usageWindow.label || config.label) + ' • ' + formatted + ' left';
      descriptions.push(description);
      const pair = create('span', 'cvu-quota-label');
      pair.title = name + ' • ' + description;
      pair.append(create('span', 'cvu-period', config.label), create('span', 'cvu-number', formatted));
      values.append(pair);
      const circle = { cx: 23, cy: 23, r: config.radius, 'stroke-width': 2.4, fill: 'none' };
      mark.append(svg('circle', { ...circle, class: 'cvu-track' }));
      if (remaining > 0) mark.append(svg('circle', {
        ...circle, class: config.minutes === 300 ? 'cvu-short' : 'cvu-week',
        pathLength: 100, 'stroke-dasharray': remaining + ' ' + (100 - remaining),
        transform: 'rotate(-90 23 23)',
      }));
    }
    mark.append(svg('use', { href: '#i-' + window.convokePickers.providerIcon(provider), x: 13, y: 13, width: 20, height: 20, class: 'cvu-logo' }));
    if (balances.length) {
      const primary = balances[0];
      const prefix = usage?.status === 'stale' ? 'Last ' : '';
      values.append(create('span', 'cvu-number cvu-balance-preview', prefix + (primary.key ? 'Key ' : '') + primary.text));
      descriptions.push(...balances.map(balance => balance.label + ' ' + balance.text));
    }
    if (!values.children.length && billingPages.has(provider.kind) && window.convoke?.openExternal) {
      values.append(create('span', 'cvu-balance-preview', 'Billing'));
      descriptions.push('Open usage details for a link to billing');
    }
    if (!values.children.length) values.append(create('span', 'cvu-number', '—'));
    const availability = usage?.status === 'stale' ? usage.message : '';
    control.title = name + ' • ' + (descriptions.join(' · ') || usage?.message || 'Usage unavailable') +
      (availability && descriptions.length ? ' · ' + availability : '');
    control.setAttribute('aria-label', control.title + '. Open usage details');
    control.setAttribute('aria-haspopup', 'dialog');
    control.append(mark, create('span', 'cvu-name', name), values);
    control.addEventListener('click', () => open(id));
    return control;
  }

  function totalsFor(selected) {
    if (totalsHistory !== state.conversations || totalsArchive !== state.usageArchive) {
      totalsHistory = state.conversations;
      totalsArchive = state.usageArchive;
      cachedTotals.clear();
    }
    if (!cachedTotals.has(selected)) cachedTotals.set(selected, usageTotals(state, selected));
    return cachedTotals.get(selected);
  }

  async function refresh(refreshProviders = false) {
    if (refreshing) return;
    const api = window.convoke;
    const methods = (refreshProviders ? ['refreshProviders', 'refreshUsage'] : ['refreshUsage'])
      .filter(method => typeof api?.[method] === 'function');
    if (!methods.length) return;
    refreshing = true;
    refreshError = '';
    drawFooter();
    drawModal();
    drawOverview();
    try {
      const results = await Promise.allSettled(methods.map(method => api[method]()));
      for (const result of results) {
        if (result.status === 'rejected') refreshError = result.reason?.message || 'Could not refresh provider status.';
      }
    } finally {
      refreshing = false;
      drawFooter();
      drawModal();
      drawOverview();
    }
  }

  function prepareModal() {
    if (modal) return;
    modal = document.getElementById('usage-dialog');
    if (!modal) return;
    const shell = create('div', 'cvu-dialog-content');
    const heading = create('div', 'cvu-heading');
    const title = create('h2', '', 'Usage');
    title.id = 'usage-heading';
    const close = button('outline-button cvu-close', 'Close');
    close.addEventListener('click', () => modal.close());
    heading.append(title, close);
    const filterLabel = create('label', 'cvu-filter-label', 'Provider');
    const filterControl = providerSelect();
    filters = filterControl.select;
    filters.id = 'usage-provider-filter';
    filterLabel.htmlFor = filters.id;
    filters.addEventListener('change', () => { filter = filters.value; drawModal(); });
    const filterRow = create('div', 'cvu-filter-row');
    filterRow.append(filterLabel, filterControl.wrap);
    modalTransfer = usageTransfer('usage-dialog-chat');
    content = create('div', 'cvu-detail cvu-overview');
    modalTransfer.wrapper = create('details', 'cvu-overview-card cvu-files');
    modalTransfer.wrapper.append(create('summary', '', 'Export and import'), modalTransfer.section);
    refreshButton = button('outline-button cvu-refresh', 'Refresh limits');
    refreshButton.addEventListener('click', () => void refresh());
    importButton = button('outline-button cvu-import', 'Import conversations');
    importButton.setAttribute('aria-haspopup', 'dialog');
    importButton.hidden = true;
    importButton.addEventListener('click', () => window.convokeProviderImport?.open(filter));
    const actions = create('div', 'cvu-dialog-actions');
    actions.append(refreshButton, importButton);
    shell.append(heading, filterRow, content, modalTransfer.wrapper, actions);
    modal.replaceChildren(shell);
    modal.addEventListener('click', event => {
      if (event.target !== modal) return;
      const rect = modal.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) modal.close();
    });
  }

  function open(selected = 'all') {
    prepareModal();
    if (!modal) return;
    filter = selected;
    if (!modal.open) modal.showModal();
    drawModal();
    updateResetTimes(content);
    filters.focus();
  }

  function limitItem(quota, label, message) {
    const value = usageValue(quota);
    const line = create('div', 'cvu-limit-item');
    const header = create('div', 'cvu-limit-header');
    const period = create('div', 'cvu-limit-period');
    period.append(create('strong', 'cvu-limit-title', label));
    const reset = Date.parse(quota?.resetAt);
    if (Number.isFinite(reset)) {
      const clock = create('time', 'cvu-limit-reset', resetText(reset));
      clock.dateTime = quota.resetAt;
      clock.title = new Date(reset).toLocaleString();
      period.append(clock);
    }
    const remaining = create('span', 'cvu-limit-remaining', value == null ? 'Unavailable' : '');
    if (value != null) {
      remaining.append(create('b', 'cvu-limit-percent', percent.format(value) + '%'), create('span', '', ' left'));
      if (value <= 30) line.classList.add(value <= 10 ? 'cvu-limit-critical' : 'cvu-limit-low');
    }
    header.append(period, remaining);
    line.append(header);
    if (value != null) {
      const meter = create('div', 'cvu-limit-meter');
      meter.style.setProperty('--cvu-remaining', value + '%');
      meter.setAttribute('aria-hidden', 'true');
      line.append(meter);
    }
    if (value == null && message) line.title = message;
    return line;
  }

  function providerOptions(rows) {
    const labels = new Map(rows.map(provider => [provider.id, providerLabel(provider)]));
    for (const provider of state.usageArchive?.providers ?? []) {
      if (!labels.has(provider.id)) labels.set(provider.id, provider.label);
    }
    return [['all', 'All providers'], ...labels];
  }

  function providerSelect() {
    const wrap = create('span', 'cvu-filter-control');
    const select = create('select', 'cvu-filter-select');
    const caret = svg('svg', { class: 'cvu-filter-caret', 'aria-hidden': 'true' });
    caret.append(svg('use', { href: '#i-chevron-down' }));
    wrap.append(select, caret);
    return { wrap, select };
  }

  function replaceOptions(select, options) {
    select.replaceChildren(...options.map(([id, name]) => {
      const option = create('option', '', name);
      option.value = id;
      return option;
    }));
  }

  function usageTransfer(id) {
    const section = create('section', 'cvu-transfer');
    const heading = create('h3', 'cvu-section-title', 'Usage and conversation files');
    const backups = create('div', 'cvu-transfer-row');
    const backup = button('outline-button', 'Export all usage…');
    const restore = button('outline-button', 'Import usage…');
    backup.addEventListener('click', () => void transfer('exportUsage', 'Preparing usage backup…'));
    restore.addEventListener('click', () => void transfer('importUsage', 'Importing usage backup…'));
    const exportAll = button('outline-button', 'Export all conversations…');
    exportAll.addEventListener('click', () => void exportAllConversations());
    backups.append(backup, restore, exportAll);

    const chatRow = create('div', 'cvu-transfer-row cvu-export-chat');
    const label = create('label', 'cvu-filter-label', 'Chat');
    const { wrap, select } = providerSelect();
    select.id = id;
    label.htmlFor = select.id;
    const exportChat = button('outline-button', 'Export chat as JSON…');
    select.addEventListener('change', () => {
      selectedChatId = select.value;
      transferNotice = '';
      updateTransfers();
    });
    exportChat.addEventListener('click', () => void transfer('exportConversation', 'Preparing chat export…', { id: select.value, includeUsage: true }));
    chatRow.append(label, wrap, exportChat);

    const message = create('p', 'cvu-transfer-message');
    message.setAttribute('role', 'status');
    section.append(heading, backups, chatRow, message);
    return { section, backups, backup, restore, exportAll, chatRow, select, exportChat, message };
  }

  function drawTransfer(view, options) {
    if (!view) return;
    const api = window.convoke;
    view.backup.hidden = typeof api?.exportUsage !== 'function';
    view.restore.hidden = typeof api?.importUsage !== 'function';
    view.exportAll.hidden = typeof api?.exportAllConversations !== 'function';
    view.backups.hidden = view.backup.hidden && view.restore.hidden && view.exportAll.hidden;
    view.chatRow.hidden = typeof api?.exportConversation !== 'function';
    view.section.hidden = view.backups.hidden && view.chatRow.hidden;
    if (view.wrapper) view.wrapper.hidden = view.section.hidden;
    const signature = JSON.stringify(options);
    if (signature !== view.optionsSignature) {
      view.optionsSignature = signature;
      replaceOptions(view.select, options.length ? options : [['', 'No saved chats']]);
    }
    const chosen = options.find(([id]) => id === selectedChatId) || options.find(([id]) => id === state.activeConversationId) || options[0];
    view.select.value = chosen?.[0] ?? '';
    view.backup.disabled = view.restore.disabled = view.exportAll.disabled = Boolean(transferPending);
    view.select.disabled = view.exportChat.disabled = !chosen || Boolean(transferPending);
    const notice = transferPending || transferNotice;
    if (view.message.textContent !== notice) view.message.textContent = notice;
    view.message.hidden = !notice;
    view.message.classList.toggle('dialog-error', transferError);
  }

  function updateTransfers() {
    const views = [modal?.open && modalTransfer, overview?.host.isConnected && !overview.host.closest('[hidden]') && overview.transfer];
    if (!views.some(Boolean)) return;
    const projectNames = new Map((state.projects ?? []).map(project => [project.id, project.name]));
    const options = (state.conversations ?? []).map(chat => [chat.id,
      [chat.title || 'New chat', projectNames.get(chat.projectId), chat.archived && 'Archived'].filter(Boolean).join(' · ')]);
    for (const view of views) drawTransfer(view, options);
  }

  function exportAllConversations({ reportError = false } = {}) {
    return transfer('exportAllConversations', 'Preparing conversation export…', undefined, reportError);
  }

  async function transfer(method, pending, payload, reportError = false) {
    if (transferPending) return;
    const allConversations = method === 'exportAllConversations';
    const previousFocus = allConversations ? document.activeElement : null;
    transferPending = pending;
    transferNotice = '';
    transferError = false;
    updateTransfers();
    try {
      const result = allConversations ? await window.convokeConversationExport.run() : await window.convoke[method](payload);
      if (result.saved) {
        if (allConversations) {
          const count = result.conversations;
          const label = plural.select(count) === 'one' ? 'conversation' : 'conversations';
          transferNotice = Number.isInteger(count) ? `Exported ${numeral.format(count)} ${label}.` : 'Conversation export saved.';
        } else {
          transferNotice = method === 'exportUsage' ? 'Usage backup saved.' : 'Chat export saved.';
        }
      }
      if (result.imported) {
        const changes = [];
        if (result.added) changes.push(`${numeral.format(result.added)} added`);
        if (result.updated) changes.push(`${numeral.format(result.updated)} updated`);
        if (result.skipped) changes.push(`${numeral.format(result.skipped)} already saved`);
        transferNotice = changes.length ? 'Usage records · ' + changes.join(' · ') : 'The backup contains no usage records.';
      }
    } catch (error) {
      transferError = true;
      transferNotice = error.message || (allConversations ? 'The conversation export could not be saved.' : 'The usage file could not be processed.');
      if (reportError) throw error;
    } finally {
      transferPending = '';
      updateTransfers();
      if (previousFocus?.isConnected && document.activeElement === document.body) previousFocus.focus({ preventScroll: true });
    }
  }

  function metricDetails(totals) {
    const section = document.createDocumentFragment();
    const scope = state.usageArchive?.runs.length ? 'Across saved Convoke chats and imported usage' : 'Across saved Convoke chats';
    section.append(create('h3', 'cvu-section-title', 'Local token usage'), create('p', 'cvu-caption', scope));
    const table = create('dl', 'cvu-metrics');
    const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
    for (const [key, label] of metrics) {
      if (!Number.isFinite(totals[key])) continue;
      const line = create('div', 'cvu-metric');
      const money = key === 'reportedCostUsd' || key === 'estimatedCostUsd';
      const text = money ? dollars(totals[key]) : compact.format(totals[key]);
      const value = create('dd', '', text);
      // A long figure shrinks to fit its tile instead of breaking in the middle.
      value.style.setProperty('--chars', text.length);
      value.title = (money ? cost : numeral).format(totals[key]);
      line.append(create('dt', '', label), value);
      table.append(line);
    }
    if (table.childElementCount) section.append(table);
    else section.append(create('p', 'cvu-empty', 'No token usage reported.'));
    if (Number.isFinite(totals.estimatedCostUsd)) {
      section.append(create('p', 'cvu-caption', 'Estimated cost uses OpenAI API list prices for usage that reported no charge. It is not a bill.'));
    }
    return section;
  }

  function limitDetails(rows, selected) {
    const section = document.createDocumentFragment();
    section.append(create('h3', 'cvu-section-title', 'Provider limits and balances'));
    if (selected !== 'all' && !rows.some(provider => provider.id === selected)) {
      section.append(create('p', 'cvu-empty', 'Provider limits are unavailable.'));
    }
    for (const entry of rows) {
      const { id } = entry;
      if (selected !== 'all' && selected !== id) continue;
      const provider = state.providerUsage?.find(item => item.id === id);
      const group = create('div', 'cvu-limit-row cvu-' + window.convokePickers.providerIcon(entry));
      const title = create('h4', 'cvu-limit-provider', '');
      const icon = svg('svg', { 'aria-hidden': 'true' });
      icon.append(svg('use', { href: '#i-' + window.convokePickers.providerIcon(entry) }));
      title.append(icon, create('span', '', providerLabel(entry)));
      group.append(title);
      const items = create('div', 'cvu-limit-values');
      const reported = provider?.windows || [];
      for (const config of windows) {
        const label = config.detail + ' limit';
        const matches = reported.filter(quota => matchesWindow(quota, config));
        for (const quota of matches) {
          const detail = quota.label === config.label || quota.label === config.detail ? '' : quota.label?.replace(/^(5h|Weekly) · /, '');
          items.append(limitItem(quota, detail ? label + ' · ' + detail : label, provider.message));
        }
      }
      for (const quota of reported.filter(quota => windows.every(config => !matchesWindow(quota, config)))) {
        items.append(limitItem(quota, quota.label || 'Usage window', provider.message));
      }
      const balances = balancesFor(provider);
      for (const balance of balances) {
        const value = create('strong', '', balance.text);
        const line = create('span', 'cvu-credit-balance', balance.label + ' ');
        line.append(value);
        items.append(line);
      }
      if (balances.length && provider.status === 'stale') items.append(create('span', '', provider.message));
      const url = billingPages.get(entry.kind);
      if (url && window.convoke?.openExternal) {
        if (!balances.length && provider?.status === 'unavailable') {
          items.append(create('span', '', entry.kind === 'openrouter' ? provider.message :
            'Check your balance on the provider’s billing page.'));
        }
        const link = button('outline-button', 'Open billing ↗');
        link.style.justifySelf = 'start';
        link.addEventListener('click', async () => {
          try { await window.convoke.openExternal({ url }); }
          catch { link.textContent = 'Could not open billing · Retry'; }
        });
        items.append(link);
      }
      const explained = Object.hasOwn(names, id) && provider?.status !== 'ready' && provider?.message;
      if (!items.childElementCount && !explained) items.append(create('span', '', provider?.message || 'Usage unavailable.'));
      if (entry.kind === 'opencode-cli' && window.convokeProviderConnections) {
        const freeAi = button('outline-button', 'FreeAI settings');
        freeAi.style.justifySelf = 'start';
        freeAi.setAttribute('aria-haspopup', 'dialog');
        freeAi.addEventListener('click', () => void window.convokeProviderConnections.open('freeai'));
        items.append(freeAi);
      }
      group.append(items);
      if (Object.hasOwn(names, id) && provider?.status !== 'ready' && provider?.message) {
        const status = create('div', 'cvu-limit-status');
        status.append(create('span', '', provider.message));
        if (['sign_in', 'missing'].includes(provider.status) && window.convokeProviderConnections) {
          const setup = button('outline-button', provider.status === 'sign_in' ? 'Open sign-in setup' : 'Open CLI setup');
          setup.setAttribute('aria-haspopup', 'dialog');
          setup.addEventListener('click', () => void window.convokeProviderConnections.open(id));
          status.append(setup);
        }
        group.append(status);
      }
      section.append(group);
    }
    return section;
  }

  function drawModal() {
    if (!modal?.open) return;
    updateTransfers();
    const rows = providerRows();
    const options = providerOptions(rows);
    if (!options.some(([id]) => id === filter)) filter = 'all';
    importButton.hidden = !window.convokeProviderImport?.supports(filter);
    const totals = totalsFor(filter);
    const optionsSignature = JSON.stringify(options);
    const signature = JSON.stringify([filter, totals, optionsSignature, state.providerUsage, state.usageArchive?.runs.length, refreshing, refreshError]);
    if (signature === modalSignature) return;
    modalSignature = signature;
    if (optionsSignature !== filterOptionsSignature) {
      filterOptionsSignature = optionsSignature;
      replaceOptions(filters, options);
    }
    filters.value = filter;
    const body = document.createDocumentFragment();
    const limits = create('section', 'cvu-overview-limits');
    limits.append(limitDetails(rows, filter));
    const usageCard = create('section', 'cvu-overview-card');
    usageCard.append(metricDetails(totals));
    body.append(limits, usageCard);
    if (refreshError) body.append(create('p', 'dialog-error', refreshError));
    content.replaceChildren(body);
    refreshButton.hidden = typeof window.convoke?.refreshUsage !== 'function';
    refreshButton.disabled = refreshing;
    refreshButton.textContent = refreshing ? 'Refreshing…' : 'Refresh limits';
  }

  function drawOverview() {
    if (!overview?.host.isConnected || overview.host.closest('[hidden]')) return;
    updateTransfers();
    const rows = providerRows();
    const options = providerOptions(rows);
    if (!options.some(([id]) => id === overview.selected)) {
      overview.selected = 'all';
    }
    const optionsSignature = JSON.stringify(options);
    if (optionsSignature !== overview.optionsSignature) {
      overview.optionsSignature = optionsSignature;
      replaceOptions(overview.select, options);
    }
    overview.select.value = overview.selected;
    overview.refresh.hidden = typeof window.convoke?.refreshUsage !== 'function';
    overview.refresh.disabled = refreshing;
    overview.refresh.textContent = refreshing ? 'Refreshing…' : 'Refresh limits';
    overview.error.hidden = !refreshError;
    overview.error.textContent = refreshError;

    const totals = totalsFor(overview.selected);
    const signature = JSON.stringify([overview.selected, optionsSignature, totals, state.providerUsage, state.usageArchive?.runs.length]);
    if (signature === overview.signature) return;
    overview.signature = signature;
    overview.limits.replaceChildren(limitDetails(rows, overview.selected));
    if (!rows.length) overview.limits.append(create('p', 'cvu-empty', 'No providers are available.'));
    overview.metrics.replaceChildren(metricDetails(totals));
  }

  function renderOverview(host, snapshot, { provider } = {}) {
    if (!host) return;
    if (snapshot) state = snapshot;
    if (overview?.host !== host || !host.contains(overview.select)) {
      const toolbar = create('div', 'cvu-overview-toolbar');
      const label = create('label', 'cvu-filter-label', 'Provider');
      const { wrap, select } = providerSelect();
      label.append(wrap);
      select.addEventListener('change', () => {
        overview.selected = select.value;
        drawOverview();
      });
      const refreshLimits = button('outline-button', 'Refresh limits');
      refreshLimits.addEventListener('click', () => void refresh());
      toolbar.append(label, refreshLimits);
      const error = create('p', 'dialog-error');
      error.setAttribute('role', 'status');
      const limits = create('section', 'cvu-overview-limits');
      const metricSection = create('section', 'cvu-overview-card');
      const transfer = usageTransfer('usage-settings-chat');
      // Files are an occasional chore, so they wait folded below the figures.
      transfer.wrapper = create('details', 'cvu-overview-card cvu-files');
      transfer.wrapper.append(create('summary', '', 'Export and import'), transfer.section);
      overview = { host, select, refresh: refreshLimits, error, limits, metrics: metricSection, transfer, selected: 'all' };
      host.classList.add('cvu-overview');
      host.replaceChildren(toolbar, error, limits, metricSection, transfer.wrapper);
    }
    if (provider) overview.selected = provider;
    drawOverview();
    updateResetTimes(overview.limits);
  }

  function prepareFooter() {
    if (footer) return;
    footer = document.getElementById('provider-usage-footer');
    if (!footer) return;
    const heading = create('div', 'cvu-footer-heading');
    const title = create('h2', '', 'Providers');
    footerRefresh = button('icon-button compact cvu-footer-refresh');
    footerRefresh.title = 'Refresh providers';
    footerRefresh.setAttribute('aria-label', footerRefresh.title);
    const mark = svg('svg', { 'aria-hidden': 'true' });
    mark.append(svg('use', { href: '#i-refresh' }));
    footerRefresh.append(mark);
    footerRefresh.addEventListener('click', () => void refresh(true));
    heading.append(title, footerRefresh);
    footerCards = create('div', 'cvu-footer-cards');
    footerAll = button('outline-button cvu-footer-action', 'View all');
    footerAll.addEventListener('click', () => open());
    const add = button('outline-button cvu-footer-action cvu-footer-add', 'Add provider');
    const plus = svg('svg', { 'aria-hidden': 'true' });
    plus.append(svg('use', { href: '#i-plus' }));
    add.prepend(plus);
    add.addEventListener('click', () => void window.convokeProviderConnections.open());
    footerError = create('p', 'dialog-error');
    footerError.setAttribute('role', 'status');
    footer.classList.add('cvu-footer');
    footer.replaceChildren(heading, footerCards, footerAll, add, footerError);
  }

  function drawFooter() {
    prepareFooter();
    if (!footer) return;
    footerRefresh.disabled = refreshing;
    footerRefresh.title = refreshing ? 'Refreshing providers…' : 'Refresh providers';
    footerRefresh.setAttribute('aria-busy', String(refreshing));
    footerError.hidden = !refreshError;
    footerError.textContent = refreshError;
    const rows = providerRows();
    const shown = rows.slice(0, 4);
    const signature = JSON.stringify([shown.map(provider => [provider.id, providerLabel(provider), window.convokePickers.providerIcon(provider)]), state.providerUsage]);
    footerCards.hidden = !shown.length;
    footerAll.hidden = rows.length <= 4;
    if (signature === footerSignature) return;
    const focused = [...footerCards.children].indexOf(document.activeElement);
    footerSignature = signature;
    footerCards.replaceChildren(...shown.map(providerButton));
    if (focused >= 0) footerCards.children[focused]?.focus();
  }

  function render(snapshot) {
    if (!snapshot) return;
    state = snapshot;
    drawFooter();
    drawModal();
    drawOverview();
  }

  window.convokeUsage = { render, open, renderOverview, exportAllConversations, get transferPending() { return Boolean(transferPending); } };
})();
