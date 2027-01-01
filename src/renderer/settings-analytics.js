'use strict';

(() => {
  const { usageRuns, usageCatalog, timeCalls } = typeof module === 'object' ? require('./usage-data') : window.convokeUsageData;
  const { estimate } = typeof module === 'object' ? require('./openai-pricing') : window.convokeOpenAIPricing;
  const dayMs = 24 * 60 * 60 * 1000;
  const periods = [['lifetime', 'Lifetime'], ['30', '30 days'], ['7', '7 days'], ['this-month', 'This month'], ['last-month', 'Last month']];
  const number = new Intl.NumberFormat();
  const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
  const cost = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
  const wholeDollars = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const centDollars = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' });
  const dateLong = new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeZone: 'UTC' });
  const dateFull = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeZone: 'UTC' });
  const month = new Intl.DateTimeFormat(undefined, { month: 'short', timeZone: 'UTC' });
  const dashboards = new WeakMap();
  const dailyMetrics = [
    ['tokens', 'Total tokens'],
    ['input', 'Input (incl. cache)'],
    ['output', 'Output'],
    ['cacheRead', 'Cache read'],
    ['reasoning', 'Reasoning'],
    ['cost', 'Cost'],
  ];
  let calendarCount = 0;

  function create(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
  }

  const zoneDays = new Map();

  // A day number, counted in the given time zone or this computer's.
  function localDay(value, timeZone) {
    if (value == null) return null;
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return null;
    if (!timeZone) return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / dayMs;
    let format = zoneDays.get(timeZone);
    if (!format) zoneDays.set(timeZone, format = new Intl.DateTimeFormat('en-US',
      { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' }));
    const parts = Object.fromEntries(format.formatToParts(date).map(part => [part.type, Number(part.value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day) / dayMs;
  }

  // One record for each day a call's requests ran. The call is counted once,
  // on its last day, and its cost follows the tokens.
  function byDay(record, times, timeZone) {
    const days = new Map();
    for (const { at, usage } of times ?? []) {
      const day = localDay(at, timeZone);
      if (!days.has(day)) days.set(day, {});
      const sum = days.get(day);
      for (const [key, value] of Object.entries(usage)) sum[key] = (sum[key] ?? 0) + value;
    }
    if (!days.size) return [record];
    const parts = [...days].sort(([a], [b]) => a - b);
    if (parts.length === 1) return [{ ...record, day: parts[0][0] }];
    const total = parts.reduce((sum, [, usage]) => sum + (usage.totalTokens ?? 0), 0);
    const share = (metric, value) => record[metric] == null ? null : value ?? 0;
    return parts.map(([day, usage], index) => ({
      ...record, day, call: record.call && index === parts.length - 1,
      tokens: share('tokens', usage.totalTokens), input: share('input', usage.inputTokens),
      output: share('output', usage.outputTokens), cacheRead: share('cacheRead', usage.cachedInputTokens),
      reasoning: share('reasoning', usage.reasoningTokens),
      cost: record.cost == null || !total ? record.cost : record.cost * (usage.totalTokens ?? 0) / total,
    }));
  }

  function dateRange(first, last) {
    return first === last ? dateLong.format(first * dayMs) : dateLong.formatRange(first * dayMs, last * dayMs);
  }

  function quantity(value) {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }

  function recordFor({ usage, provider, model }, day, call = false) {
    const input = quantity(usage?.inputTokens);
    const output = quantity(usage?.outputTokens);
    const tokens = quantity(usage?.totalTokens) ?? (input == null || output == null ? null : input + output);
    return {
      day, provider, model, tokens, input, output, cacheRead: quantity(usage?.cachedInputTokens),
      reasoning: quantity(usage?.reasoningTokens), cost: quantity(usage?.reportedCostUsd), call,
    };
  }

  function hasUsage(record) {
    return dailyMetrics.some(([key]) => record[key] != null);
  }

  // Resolve saved IDs before any chart, ranking or legacy-run aggregation. Keep
  // the index local to this snapshot so a provider refresh cannot stale it.
  function analyticsModelIds(catalog) {
    const providers = new Map(catalog.map(provider => [provider.id, provider.models]));
    const indexes = new Map();
    function index(provider, models) {
      const names = new Map();
      const preferred = new Map();
      const cache = new Map();
      // Older Claude archives kept the display name but not resolvedModel.
      // Keep context variants and dated snapshots distinct.
      function versioned(value) {
        if (provider !== 'claude') return;
        const match = /^(?:claude[ -]+)?([a-z]+)[ -]+(\d+)(?:[. -](\d{1,2}))?(\s*\[1m\])?$/i.exec(value.trim());
        if (!match) return;
        const family = match[1][0].toUpperCase() + match[1].slice(1).toLowerCase();
        return family + ' ' + match[2] + (match[3] ? '.' + match[3] : '') + (match[4] ? ' [1m]' : '');
      }
      const key = value => (versioned(value) || value).trim().toLowerCase().replace(/[\s_-]+/g, '-');
      for (const model of models) {
        if (!model.id) continue;
        const { id, label, resolvedModel } = model;
        const legacy = provider === 'claude' && label && versioned(label);
        const family = id.replace(/\[1m\]$/i, '').toLowerCase();
        const alias = legacy && legacy.toLowerCase().startsWith(family + ' ') &&
          /\[1m\]$/i.test(id) === legacy.endsWith('[1m]');
        const target = resolvedModel || (alias && legacy) || id;
        const identity = versioned(target) || target.trim().toLowerCase();
        const score = (model.isDefault || id === 'default' ? -4 : 0) +
          (label && label !== id ? 2 : 0) + (resolvedModel ? 1 : 0);
        if (!preferred.has(identity) || preferred.get(identity).score < score) preferred.set(identity, {
          id: score < 0 ? versioned(target) || target : id, score,
        });
        cache.set(id, identity);
        // A shared label alone is not proof that two catalog IDs are aliases.
        for (const value of [id, resolvedModel, label, ...(model.selectionAliases ?? [])]) {
          if (!value) continue;
          const name = key(value);
          names.set(name, names.has(name) && names.get(name) !== identity ? null : identity);
        }
      }
      const resolve = raw => {
        if (!raw || typeof raw !== 'string') return raw;
        if (!cache.has(raw)) {
          const name = key(raw);
          const identity = names.has(name) ? names.get(name) : versioned(raw) || name;
          if (!identity) return raw;
          if (!preferred.has(identity)) preferred.set(identity, { id: versioned(raw) || raw });
          cache.set(raw, identity);
        }
        return preferred.get(cache.get(raw)).id;
      };
      indexes.set(provider, resolve);
      return resolve;
    }
    return (provider, model) => (indexes.get(provider) ?? index(provider, providers.get(provider) ?? []))(model);
  }

  function readHistory(snapshot, catalog = usageCatalog(snapshot)) {
    const modelId = analyticsModelIds(catalog);
    const openai = new Set(['codex', 'openai']);
    for (const provider of catalog) {
      if (provider.kind === 'openai' || (!provider.kind && provider.label === 'OpenAI API')) openai.add(provider.id);
    }
    function readRecord(entry, day, call, allowEstimate = true) {
      const record = recordFor(entry, day, call);
      const resolved = entry.resolvedModel || record.model;
      record.model = modelId(record.provider, resolved);
      if (record.cost == null && allowEstimate) {
        const saved = quantity(entry.usage?.estimatedCostUsd);
        const options = { tier: entry.serviceTier, at: entry.at ?? day * dayMs };
        const usd = saved ?? (openai.has(record.provider) ?
          estimate(resolved, entry.usage, options) ?? estimate(record.model, entry.usage, options) : null);
        if (usd != null) {
          record.cost = usd;
          record.estimated = true;
        }
      }
      return record;
    }
    const records = [];
    const timeZone = snapshot?.usageTimeZone;
    for (const run of usageRuns(snapshot)) {
      const runDay = localDay(run.finishedAt, timeZone) ?? localDay(run.createdAt, timeZone);
      timeCalls(run.events);
      const calls = (run.events ?? []).filter(event => event.type === 'provider_call_finished');
      if (calls.length) {
        for (const call of calls) {
          records.push(...byDay(readRecord(call, localDay(call.at, timeZone) ?? runDay, true), call.usageTimes, timeZone));
        }
      } else if (run.status !== 'running') {
        const roster = run.agents ?? [];
        // An aggregate charge may already cover agents with no separate price.
        const estimateAgents = quantity(run.usage?.reportedCostUsd) == null;
        const agents = roster.map(agent => readRecord(agent, runDay, false, estimateAgents)).filter(hasUsage);
        const selections = [run.model, ...roster];
        const providers = new Set(selections.map(selection => selection?.provider).filter(Boolean));
        const models = new Set(selections.map(selection => modelId(selection?.provider, selection?.model)).filter(Boolean));
        const provider = providers.size === 1 ? providers.values().next().value : undefined;
        const model = provider && models.size === 1 ? models.values().next().value : undefined;
        const aggregate = readRecord({ provider, model, usage: run.usage, serviceTier: run.model?.serviceTier }, runDay, false, !agents.length);
        // Older runs can store an aggregate alongside a partial agent breakdown.
        // Count only the difference after including the individually attributed usage.
        if (!agents.length) records.push(aggregate);
        else {
          records.push(...agents);
          const remainder = { day: runDay, provider, model, call: false };
          for (const [metric] of dailyMetrics) {
            const known = agents.filter(agent => agent[metric] != null);
            const sum = known.reduce((total, agent) => total + agent[metric], 0);
            remainder[metric] = aggregate[metric] != null && (!known.length || aggregate[metric] - sum > 1e-9)
              ? aggregate[metric] - sum : null;
          }
          if (hasUsage(remainder)) records.push(remainder);
        }
      }
    }
    return records;
  }

  function readMessages(snapshot) {
    const byDay = new Map();
    const seen = new Set();
    for (const conversation of snapshot?.conversations ?? []) {
      for (const lane of [conversation, ...(conversation.agentChats ?? [])]) {
        const inheritedRuns = new Set((lane.runs ?? []).filter(run => run.inherited).map(run => run.id));
        for (const message of lane.messages ?? []) {
          if (message.role !== 'user' && message.role !== 'assistant') continue;
          if (inheritedRuns.has(message.runId) || (message.id && seen.has(message.id))) continue;
          const day = localDay(message.createdAt, snapshot.usageTimeZone);
          if (day == null) continue;
          if (message.id) seen.add(message.id);
          byDay.set(day, (byDay.get(day) ?? 0) + 1);
        }
      }
    }
    return byDay;
  }

  function tally() {
    return { records: 0, calls: 0, tokens: 0, counted: 0, cost: 0, priced: 0, estimates: 0, estimatedUsd: 0 };
  }

  function add(total, record) {
    total.records += 1;
    if (record.call) total.calls += 1;
    if (record.tokens != null) {
      total.counted += 1;
      total.tokens += record.tokens;
    }
    if (record.cost != null) {
      total.priced += 1;
      total.cost += record.cost;
      if (record.estimated) {
        total.estimates += 1;
        total.estimatedUsd += record.cost;
      }
    }
  }

  function summarize(records) {
    const total = tally();
    for (const record of records) add(total, record);
    return total;
  }

  function grouped(records, keyFor) {
    const groups = new Map();
    for (const record of records) {
      const key = keyFor(record);
      if (!groups.has(key)) groups.set(key, tally());
      add(groups.get(key), record);
    }
    return groups;
  }

  function segmented(options, label, onSelect) {
    const controls = create('div', 'cva-segmented');
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', label);
    const buttons = options.map(([value, label]) => {
      const button = create('button', '', label);
      button.type = 'button';
      button.addEventListener('click', () => onSelect(value));
      controls.append(button);
      return [value, button];
    });
    return { controls, select: selected => {
      for (const [value, button] of buttons) button.setAttribute('aria-pressed', String(value === selected));
    } };
  }

  function panel(title, description) {
    const section = create('section', 'cva-card');
    const heading = create('div', 'cva-card-heading');
    const text = create('div');
    text.append(create('h3', '', title), create('p', 'cva-caption', description));
    heading.append(text);
    const content = create('div', 'cva-card-content');
    section.append(heading, content);
    return { section, heading, content };
  }

  function metric(label, value, note, exact = '') {
    const card = create('div', 'cva-card cva-stat');
    const figure = create('dd', 'cva-stat-value', value);
    if (exact) figure.title = exact;
    figure.style.setProperty('--chars', String(value).length);
    card.append(create('dt', '', label), figure, create('dd', 'cva-caption', note));
    return card;
  }

  function costText(value, estimated) {
    const dollars = value > 0 && value < 0.0001 ? '<' + cost.format(0.0001) :
      (value >= 1000 ? wholeDollars : value >= 1 ? centDollars : cost).format(value);
    return (estimated ? '≈' : '') + dollars;
  }

  function costDetail(total) {
    if (!total.priced) return 'No reported cost or supported token breakdown available';
    const lines = [];
    if (total.priced > total.estimates) lines.push(cost.format(total.cost - total.estimatedUsd) + ' reported');
    if (total.estimates) lines.push(cost.format(total.estimatedUsd) + ' estimated at OpenAI API rates');
    if (total.priced < total.records) lines.push('Cost available for ' + total.priced + ' of ' + total.records + ' records');
    return lines.join(' · ');
  }

  function totalsView(host, total, activeDays, span) {
    const countNote = label => label === total.records ? 'Saved usage records' : `${number.format(label)} of ${number.format(total.records)} records`;
    host.replaceChildren(
      metric('Tokens used', total.counted ? compact.format(total.tokens) : '—', total.counted ? countNote(total.counted) : 'No totals reported', total.counted ? number.format(total.tokens) : ''),
      metric(total.estimates ? 'Cost incl. estimates' : 'Reported cost', total.priced ? costText(total.cost, total.estimates) : '—',
        total.priced ? countNote(total.priced) : 'No costs available', costDetail(total)),
      metric('Provider calls', total.calls ? number.format(total.calls) : '0', 'Finished calls on record'),
      metric('Active days', number.format(activeDays), `Out of ${span} days`),
    );
  }

  function dayLabel(day, total, messages) {
    const when = dateLong.format(day * dayMs);
    if (!total?.records && !messages) return `${when} · No activity`;
    if (!total?.counted) return `${when} · Token count unavailable`;
    const value = `${number.format(total.tokens)} tokens`;
    return `${when} · ${value}${total.counted < total.records ? ' reported, some counts missing' : ''}`;
  }

  function setDayTooltip(tooltip, day, records, messages, providers) {
    const metrics = create('dl', 'cva-day-tooltip-metrics');
    let partial = false;
    for (const [key, label] of dailyMetrics) {
      const values = records.map(record => record[key]).filter(value => value != null);
      const total = values.reduce((sum, value) => sum + value, 0);
      let value = '—';
      if (values.length) {
        partial ||= values.length < records.length;
        if (key === 'cost') value = costText(total, records.some(record => record.estimated));
        else value = number.format(total);
      }
      metrics.append(create('dt', '', label), create('dd', '', value));
    }
    metrics.append(create('dt', '', 'Messages'), create('dd', '', number.format(messages)));
    tooltip.replaceChildren(create('p', 'cva-day-tooltip-date', dateFull.format(day * dayMs)), metrics);
    if (records.length) {
      const groups = [...grouped(records, record => record.provider)];
      groups.sort(([, a], [, b]) => Number(Boolean(b.counted)) - Number(Boolean(a.counted)) || b.tokens - a.tokens);
      const breakdown = create('dl', 'cva-day-tooltip-providers');
      for (const [provider, total] of groups) {
        const label = providers.get(provider) || provider || 'Unknown provider';
        breakdown.append(create('dt', '', label), create('dd', '', total.counted ? number.format(total.tokens) : '—'));
      }
      tooltip.append(create('p', 'cva-day-tooltip-breakdown', 'Tokens by provider'), breakdown);
    }
    if (partial) tooltip.append(create('p', 'cva-day-tooltip-note', 'Some records omit usage details.'));
  }

  function wireCalendar(cells, display, tooltip, scroller, fillTooltip) {
    const direction = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 };
    const pane = scroller.closest('.settings-scroller');
    let selected = cells.findLast(cell => cell.dataset.state !== 'inactive') ?? cells.at(-1);
    let hovered, focused, shown, hideTimer, listeners;
    let pointerInTooltip = false;

    function readout(cell) {
      display.textContent = cell.getAttribute('aria-label');
    }

    function hide() {
      clearTimeout(hideTimer);
      if (!shown) return;
      shown.removeAttribute('aria-describedby');
      shown = null;
      tooltip.hidePopover();
      pointerInTooltip = false;
      listeners?.abort();
    }

    function position() {
      const anchor = shown.getBoundingClientRect();
      const clip = scroller.getBoundingClientRect();
      const viewport = document.documentElement;
      const content = pane?.getBoundingClientRect();
      if (!anchor.width || anchor.right <= clip.left || anchor.left >= clip.right ||
          anchor.bottom <= (content?.top ?? 0) || anchor.top >= (content?.bottom ?? viewport.clientHeight)) {
        hide();
        return;
      }
      const width = tooltip.offsetWidth;
      const height = tooltip.offsetHeight;
      const margin = 8;
      const gap = 6;
      const right = viewport.clientWidth - width - margin;
      const bottom = viewport.clientHeight - height - margin;
      let x = anchor.left + (anchor.width - width) / 2;
      let y = anchor.bottom + gap;
      if (y > bottom) {
        y = anchor.top - height - gap;
        if (y < margin) {
          const side = anchor.right + gap <= right ? anchor.right + gap : anchor.left - width - gap;
          if (side >= margin) x = side;
          y = anchor.top + (anchor.height - height) / 2;
        }
      }
      tooltip.style.left = `${Math.max(margin, Math.min(right, x))}px`;
      tooltip.style.top = `${Math.max(margin, Math.min(bottom, y))}px`;
    }

    function dismiss(event) {
      if (event.key !== 'Escape' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      hide();
    }

    function show(cell) {
      clearTimeout(hideTimer);
      readout(cell);
      if (shown === cell) return;
      shown?.removeAttribute('aria-describedby');
      fillTooltip(tooltip, Number(cell.dataset.dayIndex));
      shown = cell;
      cell.setAttribute('aria-describedby', tooltip.id);
      if (!tooltip.matches(':popover-open')) {
        tooltip.showPopover();
        listeners = new AbortController();
        const signal = listeners.signal;
        window.addEventListener('keydown', dismiss, { capture: true, signal });
        window.addEventListener('resize', position, { signal });
        window.addEventListener('scroll', position, { capture: true, passive: true, signal });
      }
      position();
    }

    function scheduleHide() {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        if (pointerInTooltip || !shown) return;
        const next = hovered ?? focused;
        if (next) show(next);
        else {
          hide();
          readout(selected);
        }
      }, 150);
    }

    function select(cell) {
      selected.tabIndex = -1;
      selected = cell;
      selected.tabIndex = 0;
      readout(cell);
    }
    tooltip.addEventListener('pointerenter', () => {
      pointerInTooltip = true;
      clearTimeout(hideTimer);
    });
    tooltip.addEventListener('pointerleave', () => {
      pointerInTooltip = false;
      scheduleHide();
    });
    cells.forEach((cell, index) => {
      cell.addEventListener('pointerenter', () => {
        hovered = cell;
        show(cell);
      });
      cell.addEventListener('pointerleave', () => {
        if (hovered === cell) hovered = null;
        scheduleHide();
      });
      cell.addEventListener('focus', () => {
        focused = cell;
        select(cell);
        show(cell);
      });
      cell.addEventListener('blur', () => {
        focused = null;
        scheduleHide();
      });
      cell.addEventListener('click', () => {
        cell.focus();
        show(cell);
      });
      cell.addEventListener('keydown', event => {
        const offset = direction[event.key];
        if (!offset && event.key !== 'Home' && event.key !== 'End') return;
        event.preventDefault();
        let target = index + offset;
        if (event.key === 'Home') target = 0;
        if (event.key === 'End') target = cells.length - 1;
        cells[Math.min(cells.length - 1, Math.max(0, target))].focus();
      });
    });
    select(selected);
    return () => {
      hovered = focused = null;
      if (shown) readout(selected);
      hide();
    };
  }

  function calendar(host, records, today, catalog, messages) {
    const first = today - 364;
    const history = new Map();
    const providers = new Map(catalog.map(provider => [provider.id, provider.label]));
    const inYear = records.filter(record => record.day != null && record.day >= first && record.day <= today);
    for (const record of inYear) {
      if (!history.has(record.day)) history.set(record.day, []);
      history.get(record.day).push(record);
    }
    const days = grouped(inYear, record => record.day);
    const max = Math.max(1, ...[...days.values()].map(total => total.tokens));
    const offset = (new Date(first * dayMs).getUTCDay() + 6) % 7;
    const count = Math.ceil((365 + offset) / 7);
    const scroller = create('div', 'cva-calendar-scroll');
    const calendar = create('div', 'cva-calendar');
    calendar.style.setProperty('--weeks', count);
    const months = create('div', 'cva-months');
    const grid = create('div', 'cva-days');
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', 'Daily token activity over the past year');
    const weekday = create('div', 'cva-weekday');
    weekday.setAttribute('aria-hidden', 'true');
    for (const label of ['Mon', '', 'Wed', '', 'Fri', '', '']) weekday.append(create('span', '', label));
    for (let gap = 0; gap < offset; gap += 1) grid.append(create('span'));
    const cells = [];
    for (let day = first; day <= today; day += 1) {
      const index = day - first + offset;
      const date = new Date(day * dayMs);
      if (date.getUTCDate() === 1) {
        const label = create('span', '', month.format(date));
        label.style.gridColumn = String(Math.floor(index / 7) + 1);
        months.append(label);
      }
      const total = days.get(day);
      const messageCount = messages.get(day) ?? 0;
      const cell = create('button', 'cva-day');
      cell.type = 'button';
      cell.tabIndex = -1;
      cell.dataset.day = date.toISOString().slice(0, 10);
      cell.dataset.dayIndex = String(day);
      cell.dataset.state = total?.counted ? 'reported' : total?.records || messageCount ? 'unavailable' : 'inactive';
      cell.setAttribute('aria-label', dayLabel(day, total, messageCount));
      if (total?.tokens) cell.dataset.level = String(Math.ceil(4 * Math.sqrt(total.tokens / max)));
      cells.push(cell);
      grid.append(cell);
    }
    calendar.append(months, weekday, grid);
    scroller.append(calendar);
    const footer = create('div', 'cva-calendar-footer');
    const selected = create('p', 'cva-readout');
    selected.setAttribute('aria-live', 'polite');
    const legend = create('div', 'cva-legend');
    legend.setAttribute('aria-label', 'Token activity from low to high, with a striped square for unavailable counts');
    legend.append(create('span', '', 'Low'));
    for (const level of [0, 1, 2, 3, 4]) {
      const swatch = create('span', 'cva-swatch');
      swatch.dataset.level = String(level);
      legend.append(swatch);
    }
    const unknown = create('span', 'cva-swatch');
    unknown.dataset.state = 'unavailable';
    legend.append(create('span', '', 'High'), unknown, create('span', '', 'Unavailable'));
    footer.append(selected, legend);
    const tooltip = create('div', 'cva-day-tooltip');
    tooltip.id = `cva-day-tooltip-${++calendarCount}`;
    tooltip.setAttribute('role', 'tooltip');
    tooltip.setAttribute('popover', 'manual');
    host.replaceChildren(scroller, footer, tooltip);
    scroller.scrollLeft = scroller.scrollWidth;
    return wireCalendar(cells, selected, tooltip, scroller, (element, day) => setDayTooltip(
      element, day, history.get(day) ?? [], messages.get(day) ?? 0, providers
    ));
  }

  function rankings(host, records, catalog, grouping) {
    const providers = new Map((catalog ?? []).map(provider => [provider.id, provider]));
    const byModel = grouping === 'models';
    const groups = grouped(records, record => JSON.stringify([record.provider ?? '', byModel ? record.model ?? '' : '']));
    const entries = [...groups.entries()].sort(([, a], [, b]) => Number(Boolean(b.counted)) - Number(Boolean(a.counted)) ||
      b.tokens - a.tokens || b.calls - a.calls || b.records - a.records);
    if (!entries.length) {
      host.replaceChildren(create('p', 'cva-empty', 'No activity in this date range.'));
      return;
    }
    const table = create('table', 'cva-ranking');
    table.setAttribute('aria-label', byModel ? 'Token usage ranked by model' : 'Token usage ranked by provider');
    const header = create('tr');
    for (const name of [byModel ? 'Model' : 'Provider', 'Tokens', 'Cost (USD)', 'Calls']) {
      const cell = create('th', '', name);
      cell.scope = 'col';
      header.append(cell);
    }
    const head = create('thead');
    head.append(header);
    const body = create('tbody');
    const max = Math.max(1, entries[0][1].tokens);
    for (const [key, total] of entries) {
      const [providerId, modelId] = JSON.parse(key);
      const provider = providers.get(providerId);
      const providerLabel = provider?.label || providerId || 'Unknown provider';
      const model = provider?.models?.find(model => model.id === modelId);
      const name = create('th');
      name.scope = 'row';
      name.append(create('span', 'cva-ranking-name', byModel ? model?.label || modelId || 'Unknown model' : providerLabel));
      if (byModel) name.append(create('small', 'cva-caption', providerLabel));
      const tokens = create('td', '', total.counted ? number.format(total.tokens) : '—');
      if (total.counted) {
        const track = create('span', 'cva-share');
        track.setAttribute('aria-hidden', 'true');
        track.style.setProperty('--share', `${100 * total.tokens / max}%`);
        tokens.append(track);
      } else tokens.title = 'Token count unavailable';
      const reported = create('td', '', total.priced ? costText(total.cost, total.estimates) : '—');
      reported.title = costDetail(total);
      if (total.priced && (total.estimates || total.priced < total.records)) {
        const notes = [];
        if (total.estimates) notes.push(total.estimates === total.priced ? 'Estimated' : 'Includes estimates');
        if (total.priced < total.records) notes.push('Partial');
        reported.append(create('small', 'cva-caption', notes.join(' · ')));
      }
      const calls = create('td', '', number.format(total.calls));
      const row = create('tr');
      row.append(name, tokens, reported, calls);
      body.append(row);
    }
    table.append(head, body);
    host.replaceChildren(table);
  }

  function buildDashboard(host) {
    const view = { period: '30', grouping: 'models' };
    view.totals = create('dl', 'cva-stats');
    view.chart = window.convokeAnalyticsChart.mount({ create, panel, segmented, tally, add, dateRange, periods, onPeriod(period) {
      view.period = period;
      drawPeriod(view);
    } });
    view.calendar = panel('Activity calendar', 'Daily token usage over the past year.');
    view.ranking = panel('Usage breakdown', '≈ shows estimated token value at OpenAI API rates. Older records use short-context rates. Your actual bill may differ.');
    view.groups = segmented([['models', 'Models'], ['providers', 'Providers']], 'Usage breakdown', grouping => {
      view.grouping = grouping;
      drawRankings(view);
    });
    view.ranking.heading.append(view.groups.controls);
    host.classList.add('cva');
    host.replaceChildren(view.totals, view.chart.section, view.calendar.section, view.ranking.section);
    return view;
  }

  function drawRankings(view) {
    view.groups.select(view.grouping);
    rankings(view.ranking.content, view.selected, view.catalog, view.grouping);
  }

  function periodDays({ period, today, historyStart }) {
    if (period === 'lifetime') return [historyStart, today];
    if (period === '7' || period === '30') return [today - Number(period) + 1, today];
    const date = new Date(today * dayMs);
    const monthStart = offset => Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1) / dayMs;
    return period === 'this-month' ? [monthStart(0), today] : [monthStart(-1), monthStart(0) - 1];
  }

  function drawPeriod(view) {
    const [first, last] = periodDays(view);
    view.selected = view.records.filter(record => record.day != null && record.day >= first && record.day <= last);
    const total = summarize(view.selected);
    const days = new Set(view.selected.map(record => record.day)).size;
    totalsView(view.totals, total, days, last - first + 1);
    view.chart.update({ first, last, historyStart: view.historyStart, period: view.period, records: view.records, catalog: view.catalog });
    drawRankings(view);
  }

  function render(host, snapshot) {
    if (!host) return;
    let view = dashboards.get(host);
    if (!view || !host.contains(view.totals)) {
      view?.hideCalendarTooltip?.();
      view = buildDashboard(host);
      dashboards.set(host, view);
    }
    const today = localDay(Date.now(), snapshot?.usageTimeZone);
    const conversations = snapshot?.conversations;
    const providers = snapshot?.providers;
    const archive = snapshot?.usageArchive;
    if (view.conversationSource === conversations && view.providerSource === providers && view.usageSource === archive && view.today === today &&
        view.timeZone === snapshot?.usageTimeZone) return;

    const catalog = usageCatalog(snapshot);
    const records = readHistory(snapshot, catalog);
    const messages = readMessages(snapshot);
    const historySignature = JSON.stringify([today, records]);
    const messagesSignature = JSON.stringify([...messages]);
    const catalogSignature = JSON.stringify(catalog.map(provider => [provider.id, provider.label,
      provider.models?.map(model => [model.id, model.label])]));
    const historyChanged = historySignature !== view.historySignature;
    const catalogChanged = catalogSignature !== view.catalogSignature;
    view.catalog = catalog;
    if (historyChanged) {
      view.historySignature = historySignature;
      view.today = today;
      view.records = records;
      view.historyStart = records.reduce((first, record) => record.day == null ? first : Math.min(first, record.day), today);
    }
    if (historyChanged || catalogChanged) drawPeriod(view);
    if (historyChanged || catalogChanged || messagesSignature !== view.messagesSignature) {
      view.hideCalendarTooltip?.();
      view.hideCalendarTooltip = calendar(view.calendar.content, records, today, catalog, messages);
      view.messagesSignature = messagesSignature;
    }
    view.catalogSignature = catalogSignature;
    view.conversationSource = conversations;
    view.providerSource = providers;
    view.usageSource = archive;
    view.timeZone = snapshot?.usageTimeZone;
  }

  function hide(host) {
    dashboards.get(host)?.hideCalendarTooltip?.();
  }

  if (typeof module === 'object') module.exports = { readHistory, tally, add, grouped };
  else window.convokeAnalytics = { render, hide };
})();
