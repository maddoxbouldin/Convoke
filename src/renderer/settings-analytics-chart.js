'use strict';

(() => {
  const dayMs = 24 * 60 * 60 * 1000;
  const svgNamespace = 'http://www.w3.org/2000/svg';
  const width = 800;
  const height = 200;
  const hues = [151, 216, 27, 277, 335, 183, 48, 247, 8, 105];
  const averages = [[1, 'Daily'], [7, '7-day average'], [30, '30-day average']];
  const metrics = [['tokens', 'Tokens'], ['cost', 'Cost']];
  const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
  const tokens = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
  const dollars = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 8 });
  const axisDollars = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 6 });
  const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const shortDateWithYear = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const unavailable = 'Unavailable';
  const unknownProvider = '(unknown-provider)';

  function svg(tag, attributes = {}) {
    const element = document.createElementNS(svgNamespace, tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    return element;
  }

  function selectControl(create, label, options) {
    const select = create('select', 'settings-input cva-chart-select');
    select.setAttribute('aria-label', label);
    fillOptions(create, select, options);
    return select;
  }

  function fillOptions(create, select, options) {
    select.replaceChildren(...options.map(([value, label]) => {
      const option = create('option', '', label);
      option.value = value;
      return option;
    }));
  }

  function metricText(kind, value) {
    return (kind === 'cost' ? dollars : tokens).format(value);
  }

  function providerKey(record) {
    return record.provider || unknownProvider;
  }

  function providerLabel(catalog, key) {
    return key === unknownProvider ? 'Unknown provider' : catalog.get(key)?.label || key;
  }

  function upperBound(values, limit) {
    let left = 0;
    let right = values.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (values[middle] <= limit) left = middle + 1;
      else right = middle;
    }
    return left;
  }

  function prepareSeries(model, { first, last, historyStart }, metric, smoothing) {
    const measured = metric === 'cost' ? 'priced' : 'counted';
    const days = [...model.daily.keys()].sort((a, b) => a - b);
    const sums = [{ value: 0, measured: 0, records: 0, estimates: 0 }];
    const sampleDays = new Set([first, last]);
    function addSample(day) {
      if (day > first && day - 1 <= last) sampleDays.add(day - 1);
      if (day >= first && day <= last) sampleDays.add(day);
    }
    for (const day of days) {
      const total = model.daily.get(day);
      const prior = sums.at(-1);
      sums.push({ value: prior.value + total[metric], measured: prior.measured + total[measured],
        records: prior.records + total.records, estimates: prior.estimates + total.estimates });
      addSample(day);
      addSample(day + smoothing);
    }
    // The first average windows grow as the history accumulates enough days.
    for (let day = historyStart; day < historyStart + smoothing; day += 1) addSample(day);
    const available = sums.at(-1).measured > 0;
    function at(day) {
      if (day < historyStart) return { value: null, count: 0, partial: false };
      const start = Math.max(historyStart, day - smoothing + 1);
      const before = sums[upperBound(days, start - 1)];
      const through = sums[upperBound(days, day)];
      const count = through.measured - before.measured;
      const records = through.records - before.records;
      return {
        value: !available || (!count && records) ? null : Math.max(0, through.value - before.value) / (day - start + 1),
        count,
        partial: count < records,
        ...(metric === 'cost' && through.estimates > before.estimates && { estimated: true }),
      };
    }
    const samples = available ? [...sampleDays].sort((a, b) => a - b).map(day => ({ day, ...at(day) })) : [];
    return { ...model, at, samples, visible: samples.some(sample => sample.value != null) };
  }

  function chartData(data, provider, metric, smoothing, tally, add) {
    const { first, last, historyStart, records, catalog } = data;
    const lookback = Math.max(historyStart, first - smoothing + 1);
    const models = new Map();
    const dailyCosts = new Map();
    const total = tally();
    for (const record of records) {
      const { day, model } = record;
      const providerId = providerKey(record);
      if (day == null || day < lookback || day > last || (provider && provider !== providerId)) continue;
      const key = JSON.stringify([providerId, model]);
      if (!models.has(key)) {
        const label = catalog.get(providerId)?.models?.find(entry => entry.id === model)?.label || model || 'Unknown model';
        models.set(key, { key, label, provider: providerLabel(catalog, providerId), daily: new Map() });
      }
      const series = models.get(key);
      if (!series.daily.has(day)) series.daily.set(day, tally());
      add(series.daily.get(day), record);
      if (day < first) continue;
      add(total, record);
      if (!dailyCosts.has(day)) dailyCosts.set(day, new Map());
      const providers = dailyCosts.get(day);
      if (!providers.has(providerId)) providers.set(providerId, tally());
      add(providers.get(providerId), record);
    }
    const series = [...models.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.label.localeCompare(b.label))
      .map(model => prepareSeries(model, data, metric, smoothing));
    return { series, total, dailyCosts };
  }

  function scaleFor(series, metric) {
    let max = 0;
    for (const line of series) for (const { value } of line.samples) max = Math.max(max, value ?? 0);
    if (!max) return metric === 'cost' ? 0.04 : 4;
    const step = max / 4;
    const power = 10 ** Math.floor(Math.log10(step));
    return 4 * power * [1, 2, 2.5, 5, 10].find(value => power * value >= step);
  }

  function renderPath(areas, lines, series, x, y) {
    let line = '';
    let area = '';
    let start = null;
    let stop = null;
    function closeArea() {
      if (start == null) return;
      if (start === stop) {
        line += 'h.001'; // Round caps make isolated observations visible.
        return;
      }
      area += `L${stop},${height}L${start},${height}Z`;
    }
    for (const { day, value } of series.samples) {
      if (value == null) {
        closeArea();
        start = null;
        continue;
      }
      stop = x(day);
      const point = `${start == null ? 'M' : 'L'}${stop},${y(value)}`;
      start ??= stop;
      line += point;
      area += point;
    }
    closeArea();
    const fill = svg('path', { class: 'cva-series-area', d: area });
    const stroke = svg('path', { class: 'cva-series-line', d: line });
    for (const path of [fill, stroke]) path.style.setProperty('--series-hue', series.hue);
    areas.append(fill);
    lines.append(stroke);
  }

  function plotView(create, dateRange, data, details, metric, smoothing) {
    const { first, last, catalog } = data;
    const series = details.series.filter(model => model.visible);
    const span = last - first;
    const fraction = day => span ? (day - first) / span : 0.5;
    const x = day => +(width * fraction(day)).toFixed(2);
    const scale = scaleFor(series, metric);
    const y = value => +(height * (1 - value / scale)).toFixed(2);
    const chart = create('div', 'cva-series-chart');
    const axis = create('div', 'cva-series-axis');
    axis.setAttribute('aria-hidden', 'true');
    const plot = create('div', 'cva-series-plot');
    const image = svg('svg', { viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    const grid = svg('g', { class: 'cva-series-grid' });
    const areas = svg('g');
    const lines = svg('g');
    for (let index = 0; index <= 4 && series.length; index += 1) {
      const value = scale * (1 - index / 4);
      const label = (metric === 'cost' ? axisDollars : compact).format(value);
      axis.append(create('span', '', label));
      grid.append(svg('line', { x1: 0, y1: y(value), x2: width, y2: y(value), 'vector-effect': 'non-scaling-stroke' }));
    }
    for (const model of series) renderPath(areas, lines, model, x, y);
    image.append(grid, areas, lines);
    plot.append(image);
    const empty = metric === 'cost' ? 'No costs reported in this range.' : 'No token counts reported in this range.';
    if (!series.length) plot.append(create('p', 'cva-series-empty', empty));
    const labels = create('div', 'cva-series-dates');
    const crossesYear = new Date(first * dayMs).getUTCFullYear() !== new Date(last * dayMs).getUTCFullYear();
    const formatter = crossesYear ? shortDateWithYear : shortDate;
    for (const day of new Set([first, last])) labels.append(create('span', '', formatter.format(day * dayMs)));
    chart.append(axis, plot, labels);

    const legend = create('ul', 'cva-series-legend');
    legend.setAttribute('aria-label', 'Models in the chart');
    for (const model of series) {
      const item = create('li', '', model.label);
      item.title = model.provider;
      item.style.setProperty('--series-hue', model.hue);
      legend.append(item);
    }
    if (series.length) chart.append(legend);
    if (details.series.length) {
      wirePlot({ create, dateRange, plot, details, metric, smoothing, catalog, first, last, fraction, y });
    }
    return chart;
  }

  function addDetail(create, list, label, secondary, value, hue) {
    const row = create('div', 'cva-tooltip-row');
    const name = create('dt', '', label);
    if (secondary) name.append(create('small', '', secondary));
    if (hue != null) {
      name.classList.add('cva-tooltip-model');
      name.style.setProperty('--series-hue', hue);
    }
    row.append(name, create('dd', '', value));
    list.append(row);
  }

  function wirePlot({ create, dateRange, plot, details, metric, smoothing, catalog, first, last, fraction, y }) {
    const guide = create('div', 'cva-series-guide');
    const tooltip = create('div', 'cva-series-tooltip');
    for (const element of [guide, tooltip]) {
      element.hidden = true;
      element.setAttribute('aria-hidden', 'true');
      plot.append(element);
    }
    const metricLabel = metric === 'cost' ? 'Cost' : 'Tokens';
    const averageLabel = smoothing === 1 ? '' : ` · ${smoothing}-day average`;
    const sortLabel = metric === 'cost' || smoothing !== 1 ? ' · Sorted by daily tokens' : '';
    const modelCaption = metricLabel + averageLabel + sortLabel;
    const costCaption = 'Cost that day';
    plot.tabIndex = 0;
    plot.setAttribute('role', 'slider');
    plot.setAttribute('aria-label', 'Usage chart date');
    plot.setAttribute('aria-valuemin', '0');
    plot.setAttribute('aria-valuemax', String(last - first));
    let selected = last;
    let shownDay;
    let hasDetails = false;
    let keyboard = false;

    function move(day, show, clientX) {
      selected = day;
      const position = fraction(day);
      if (day !== shownDay) {
        const date = dateRange(day, day);
        const modelRows = [];
        const costs = [];
        const modelList = create('dl');
        const markers = [];
        let combined = null;
        let combinedCount = 0;
        let combinedPartial = false;
        let combinedEstimated = false;
        for (const model of details.series) {
          const { value, count, partial, estimated } = model.at(day);
          combinedPartial ||= partial;
          combinedEstimated ||= estimated;
          if (!(value > 0)) continue;
          const text = (estimated ? '≈' : '') + metricText(metric, value) + (partial ? ' · partial' : '');
          const daily = model.daily.get(day);
          const dailyTokens = daily && !daily.counted ? -1 : daily?.tokens ?? 0;
          modelRows.push({ model, text, dailyTokens });
          combined = (combined ?? 0) + value;
          combinedCount += count;
          if (model.visible) {
            const marker = create('span', 'cva-series-marker');
            marker.style.top = `${100 * y(value) / height}%`;
            marker.style.setProperty('--series-hue', model.hue);
            markers.push(marker);
          }
        }
        hasDetails = modelRows.length > 0;
        shownDay = day;
        plot.setAttribute('aria-valuenow', String(day - first));
        if (!hasDetails) {
          plot.setAttribute('aria-valuetext', date + '. No positive ' + metricLabel.toLowerCase() + ' reported.');
          return hide();
        }
        const summaries = [];
        modelRows.sort((a, b) => b.dailyTokens - a.dailyTokens);
        for (const { model, text } of modelRows) {
          addDetail(create, modelList, model.label, model.provider, text, model.visible ? model.hue : null);
          summaries.push(`${model.label}, ${model.provider}, ${text}`);
        }
        const combinedList = create('dl', 'cva-tooltip-combined');
        const combinedLabel = `Total ${metricLabel.toLowerCase()}`;
        const combinedText = combined == null || (combinedPartial && !combinedCount) ? unavailable
          : (combinedEstimated ? '≈' : '') + metricText(metric, combined) + (combinedPartial ? ' · partial' : '');
        addDetail(create, combinedList, combinedLabel, '', combinedText);
        const providerList = create('dl');
        for (const [id, total] of details.dailyCosts.get(day) ?? []) {
          if (!total.priced) continue;
          const label = providerLabel(catalog, id);
          const text = (total.estimates ? '≈' : '') + dollars.format(total.cost) + (total.priced < total.records ? ' · partial' : '');
          addDetail(create, providerList, label, '', text);
          costs.push(`${label}, ${text}`);
        }
        tooltip.replaceChildren(create('strong', 'cva-tooltip-date', date),
          create('p', 'cva-tooltip-caption', modelCaption), modelList,
          create('p', 'cva-tooltip-caption cva-tooltip-cost', costCaption),
          costs.length ? providerList : create('p', 'cva-caption', 'No cost reported'), combinedList);
        tooltip.scrollTop = 0;
        guide.replaceChildren(...markers);
        plot.setAttribute('aria-valuetext', `${date}. ${modelCaption}. ${summaries.join('; ')}. ${costCaption}. ${costs.join('; ') || 'No cost reported'}. ${combinedLabel}, ${combinedText}.`);
      }
      if (!show || !hasDetails) return hide();
      guide.hidden = false;
      tooltip.hidden = false;
      guide.style.left = `${position * 100}%`;
      const box = plot.getBoundingClientRect();
      const pane = plot.closest('.settings-scroller')?.getBoundingClientRect();
      const viewportHeight = document.documentElement.clientHeight;
      const roomAbove = box.top - Math.max(0, pane?.top ?? 0);
      const roomBelow = Math.min(viewportHeight, pane?.bottom ?? viewportHeight) - box.bottom;
      const above = roomAbove > roomBelow;
      tooltip.toggleAttribute('data-above', above);
      tooltip.style.setProperty('--cva-tooltip-room', `${Math.max(0, (above ? roomAbove : roomBelow) - 8)}px`);

      // Let the pointer approach the scrollbar directly from the plot.
      const anchor = clientX == null ? position * box.width : clientX - box.left;
      const tooltipWidth = tooltip.offsetWidth;
      const left = anchor + 12 - tooltipWidth;
      tooltip.style.left = `${Math.max(0, Math.min(box.width - tooltipWidth, left))}px`;
    }

    function moveToPointer(event) {
      const box = plot.getBoundingClientRect();
      const position = Math.max(0, Math.min(1, (event.clientX - box.left) / box.width));
      move(first + Math.round((last - first) * position), true, event.clientX);
    }

    function hide() {
      tooltip.hidden = true;
      guide.hidden = true;
    }

    plot.addEventListener('pointermove', event => {
      if (!tooltip.contains(event.target)) moveToPointer(event);
    });
    plot.addEventListener('pointerleave', () => { if (!keyboard) hide(); });
    plot.addEventListener('click', event => {
      if (tooltip.contains(event.target)) return;
      moveToPointer(event);
      plot.focus({ preventScroll: true });
    });
    plot.addEventListener('focus', () => {
      keyboard = plot.matches(':focus-visible');
      if (keyboard || tooltip.hidden) move(selected, true);
    });
    plot.addEventListener('blur', () => {
      keyboard = false;
      if (!tooltip.matches(':hover')) hide();
    });
    plot.addEventListener('keydown', event => {
      const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowDown: -1, ArrowUp: 1 }[event.key];
      if (!offset && !['Home', 'End', 'Escape'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === 'Escape') { hide(); return; }
      keyboard = true;
      const target = event.key === 'Home' ? first : event.key === 'End' ? last : selected + offset;
      move(Math.max(first, Math.min(last, target)), true);
    });
    move(last, false);
  }

  function mount({ create, panel, segmented, tally, add, dateRange, periods, onPeriod }) {
    const { section, heading, content } = panel('Usage over time', '');
    section.classList.add('cva-usage-chart');
    const description = heading.querySelector('.cva-caption');
    const total = create('div', 'cva-chart-total');
    const totalLabel = create('p', 'cva-caption');
    const totalValue = create('strong');
    total.append(totalLabel, totalValue);
    heading.append(total);
    const toolbar = create('div', 'cva-chart-toolbar');
    const range = selectControl(create, 'Usage date range', periods);
    const provider = selectControl(create, 'Chart provider', []);
    const average = selectControl(create, 'Chart aggregation', averages);
    const body = create('div', 'cva-series-body');
    const providerChoices = new Map();
    const manualAverages = new Map();
    const palette = new Map();
    let data;
    let metric = 'tokens';
    let providerId = '';
    const toggle = segmented(metrics, 'Usage metric', kind => {
      if (metric === kind) return;
      metric = kind;
      draw();
    });
    toolbar.append(toggle.controls, provider, average, range);
    content.append(toolbar, body);
    range.addEventListener('change', () => onPeriod(range.value));
    provider.addEventListener('change', () => { providerId = provider.value; draw(); });
    average.addEventListener('change', () => { manualAverages.set(data.period, Number(average.value)); draw(); });

    function draw() {
      const { first, last, period } = data;
      const smoothing = manualAverages.get(period) ?? (period === 'lifetime' ? 30 : (period === '7' || period === '30') ? 7 : 1);
      const details = chartData(data, providerId, metric, smoothing, tally, add);
      for (const model of details.series) {
        if (!palette.has(model.key)) palette.set(model.key, hues[palette.size % hues.length]);
        model.hue = palette.get(model.key);
      }
      description.textContent = dateRange(first, last);
      range.value = period;
      provider.value = providerId;
      average.value = String(smoothing);
      toggle.select(metric);
      const measured = details.total[metric === 'cost' ? 'priced' : 'counted'];
      const estimated = metric === 'cost' && details.total.estimates;
      totalLabel.textContent = metric === 'cost' ? 'Cost in range' : 'Tokens in range';
      totalValue.textContent = measured ? (estimated ? '≈' : '') + metricText(metric, details.total[metric]) : '—';
      totalValue.title = measured ? `${measured} of ${details.total.records} usage records` +
        (estimated ? ` · ${estimated} estimated at OpenAI API rates` : '') : 'No values reported';
      body.replaceChildren(plotView(create, dateRange, data, details, metric, smoothing));
    }

    function update(next) {
      data = { ...next, catalog: new Map(next.catalog.map(entry => [entry.id, entry])) };
      const providers = new Set(data.records.filter(record => record.day != null).map(providerKey));
      const options = [['', 'All providers'], ...[...providers].map(id => [id, providerLabel(data.catalog, id)])
        .sort((a, b) => a[1].localeCompare(b[1]))];
      if (options.length !== providerChoices.size || options.some(([id, label]) => providerChoices.get(id) !== label)) {
        providerChoices.clear();
        for (const [id, label] of options) providerChoices.set(id, label);
        fillOptions(create, provider, options);
      }
      if (!providers.has(providerId)) providerId = '';
      draw();
    }

    return { section, update };
  }

  if (typeof module === 'object') module.exports = { chartData };
  else window.convokeAnalyticsChart = { mount };
})();
