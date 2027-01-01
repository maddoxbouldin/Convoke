'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readHistory, tally, add, grouped } = require('./settings-analytics');
const { chartData } = require('./settings-analytics-chart');
const { usageCatalog, timeCall } = require('./usage-data');
const { compactEvents } = require('./stream-updates');
const { pickRun } = require('../usage-archive');
const { estimate } = require('./openai-pricing');

const at = '2026-12-21T12:00:00';
const call = (provider, model, totalTokens, reportedCostUsd) => ({
  type: 'provider_call_finished', provider, model, at, usage: { totalTokens, reportedCostUsd },
});

function seriesFor(snapshot, metric = 'tokens') {
  const records = readHistory(snapshot);
  const day = records[0].day;
  const catalog = new Map(usageCatalog(snapshot).map(provider => [provider.id, provider]));
  return chartData({ records, catalog, first: day, last: day, historyStart: day }, '', metric, 1, tally, add).series;
}

test('a call that crosses midnight is split between the days its requests ran', () => {
  const update = (at, inputTokens, outputTokens) => ({ type: 'usage', callId: 'one', at,
    usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } });
  const events = () => [
    { type: 'provider_call_started', callId: 'one', at: '2026-12-31T03:30:00Z' },
    { type: 'usage', callId: 'one', at: '2026-12-31T03:30:00Z', usage: { estimatedTokens: 50 } },
    // 22:40 and 00:10 in New York, which is UTC-5.
    update('2026-12-31T03:40:00Z', 100, 10),
    update('2026-12-31T05:10:00Z', 300, 20),
    update('2026-12-31T05:11:00Z', 290, 20),
    // The final count can include tokens that no update reported.
    { type: 'provider_call_finished', callId: 'one', provider: 'claude', model: 'opus', at: '2026-12-31T20:00:00Z',
      usage: { inputTokens: 300, outputTokens: 30, totalTokens: 330, reportedCostUsd: 3.3 } },
  ];
  const snapshot = (usageTimeZone, list = events()) => ({ usageTimeZone, conversations: [{ runs: [{ id: 'run',
    status: 'completed', finishedAt: '2026-12-31T20:00:00Z', events: list }] }] });
  const days = rows => rows.map(row => [new Date(row.day * 86400000).toISOString().slice(0, 10),
    row.tokens, row.input, row.output, Number(row.cost.toFixed(4)), row.call]);
  assert.deepEqual(days(readHistory(snapshot('America/New_York'))), [
    ['2026-12-30', 110, 100, 10, 1.1, false], ['2026-12-31', 220, 200, 20, 2.2, true]]);
  // The same requests are all on one day in another zone, and the total never changes.
  assert.deepEqual(days(readHistory(snapshot('UTC'))), [['2026-12-31', 330, 300, 30, 3.3, true]]);

  // A finished turn drops its older updates. The split has to survive that and a usage backup.
  const list = events();
  const compacted = compactEvents(list);
  assert.equal(compacted.filter(event => event.type === 'usage').length, 1);
  assert.deepEqual(days(readHistory(snapshot('America/New_York', compacted))).map(row => row.slice(0, 2)),
    [['2026-12-30', 110], ['2026-12-31', 220]]);
  const saved = pickRun(snapshot('America/New_York', compacted).conversations[0].runs[0]);
  assert.deepEqual(days(readHistory({ usageTimeZone: 'America/New_York', usageArchive: { runs: [saved] } })).map(row => row.slice(0, 2)),
    [['2026-12-30', 110], ['2026-12-31', 220]]);

  const live = events();
  timeCall(live, live.at(-1));
  assert.deepEqual(live.at(-1).usageTimes, compacted.find(event => event.type === 'provider_call_finished').usageTimes);
});

test('historical Codex and API costs share model prices but keep provider totals separate', () => {
  const priced = (provider, model) => ({ ...call(provider, model), usage: {
    inputTokens: 1000000, cachedInputTokens: 900000, outputTokens: 10000, reasoningTokens: 5000,
  } });
  const snapshot = { providers: [{ id: 'connection-123', label: 'Custom name', kind: 'openai', models: [] }],
    usageArchive: { runs: [{ id: 'run', events: [
      priced('codex', 'GPT-6.3 Astra'), priced('codex', 'gpt-6.2-sol'), priced('codex', 'gpt-6.1-terra'),
      priced('connection-123', 'gpt-6.3-astra'), priced('other', 'gpt-6.3-astra'),
      call('codex', 'gpt-6.3-astra', 105), call('codex', 'gpt-6.3-astra', 7, 0),
    ] }] } };
  const rows = readHistory(snapshot);
  assert.deepEqual(rows.map(row => row.cost), [1.56, 0.39, 0.195, 1.56, null, null, 0]);
  const providers = grouped(rows, row => row.provider);
  assert.equal(providers.get('codex').estimates, 3);
  assert.equal(providers.get('codex').priced, 4);
  assert.equal(providers.get('connection-123').estimatedUsd, 1.56);
  const point = seriesFor(snapshot, 'cost').find(line => line.label === 'GPT-6.3 Astra').at(rows[0].day);
  assert.deepEqual(point, { value: 1.56, partial: true, estimated: true, count: 2 });
  assert.equal(snapshot.usageArchive.runs[0].events[0].usage.estimatedCostUsd, undefined);
});

test('real charges take precedence over stored estimates and legacy agent breakdowns', () => {
  const usage = { inputTokens: 5000, outputTokens: 50, estimatedCostUsd: 0.33 };
  const event = { ...call('codex', 'gpt-6.2-sol'), usage };
  const archived = pickRun({ id: 'archived', events: [event, { ...event, usage: { ...usage, reportedCostUsd: 0.12 } }] });
  const records = readHistory({ usageArchive: { runs: [archived,
    { id: 'legacy', createdAt: at, agents: [event], usage: { reportedCostUsd: 0.1 } },
  ] } });
  assert.deepEqual(records.map(r => r.cost), [0.33, 0.12, null, 0.1]);
  assert.equal(records.filter(r => r.estimated).length, 1);
});

test('OpenAI pricing separates reads and writes and applies long context only per request', () => {
  const tokens = { inputTokens: 272000, cachedInputTokens: 200000, cacheCreationInputTokens: 2000, outputTokens: 1000 };
  const model = 'gpt-6.3-astra-2026-12-01';
  assert.equal(estimate(model, tokens, { request: true, writes12h: 1000 }), 0.71);
  assert.equal(estimate(model, { ...tokens, inputTokens: 300000 }, { request: true, tier: 'priority' }), 3.656);
  assert.equal(estimate(model, { ...tokens, cachedInputTokens: 275000 }), null);
  assert.equal(estimate('gpt-6.3-astra-unknown', tokens), null);
  assert.equal(estimate(model, { totalTokens: 15 }), null);
});

test('the Opus alias and exact ID share one daily line and ranking across live and archived calls', () => {
  const snapshot = {
    providers: [{ id: 'claude', label: 'Claude', models: [
      { id: 'default', label: 'Default', resolvedModel: 'claude-opus-5-6', isDefault: true },
      { id: 'opus', label: 'Opus 5.6', resolvedModel: 'claude-opus-5-6' },
    ] }],
    conversations: [{ runs: [{ id: 'now', events: [call('claude', 'opus', 120360112, 1)] }] }],
    usageArchive: {
      providers: [{ id: 'claude', models: [{ id: 'claude-opus-5-6', label: 'claude-opus-5-6' }] }],
      runs: [{ id: 'old', events: [call('claude', 'claude-opus-5-6', 1624982, 2), call('claude', 'Claude Opus 5.6')] }],
    },
  };
  const records = readHistory(snapshot);
  const groups = grouped(records, row => JSON.stringify([row.provider, row.model]));
  assert.equal(groups.size, 1);
  assert.equal([...groups.values()][0].calls, 3);
  const lines = seriesFor(snapshot);
  assert.deepEqual(lines.map(line => line.label), ['Opus 5.6']);
  assert.deepEqual(lines[0].at(records[0].day), { value: 121985094, partial: true, count: 2 });
  assert.equal(seriesFor(snapshot, 'cost')[0].at(records[0].day).value, 3);
  assert.equal(snapshot.usageArchive.runs[0].events[0].model, 'claude-opus-5-6');
});

test('a recorded resolved ID survives archival and a change in the current alias', () => {
  const archived = pickRun({ id: 'saved', events: [
    { ...call('claude', 'opus', 11), resolvedModel: 'claude-opus-5-6' },
    call('claude', 'claude-opus-5-6', 13),
    { ...call('claude', 'opus', 7), resolvedModel: 'claude-opus-5-7' },
  ] });
  const lines = seriesFor({ usageArchive: { runs: [archived] }, providers: [{ id: 'claude', models: [
    { id: 'opus', label: 'Opus 5.7', resolvedModel: 'claude-opus-5-7' },
  ] }] });
  assert.deepEqual(lines.map(line => [line.label, line.daily.values().next().value.tokens]),
    [['Opus 5.6', 24], ['Opus 5.7', 7]]);
});

test('catalog aliases work across providers without merging distinct local IDs or ambiguous labels', () => {
  const models = [
    { id: 'quick', label: 'Quick Chat', resolvedModel: 'vendor/chat-2' },
    { id: 'local-a', label: 'Local' }, { id: 'local-b', label: 'Local' },
    { id: 'foo-bar', label: 'First' }, { id: 'foo_bar', label: 'Second' },
  ];
  const snapshot = {
    providers: [{ id: 'custom', models }, { id: 'codex', models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' }] }],
    conversations: [{ runs: [{ events: [
      ...['quick', 'QUICK CHAT', 'vendor/chat-2', 'local-a', 'local-b', 'Local', 'foo-bar', 'foo_bar']
        .map(name => call('custom', name, 1)),
      call('another', 'vendor/chat-2', 3), call('codex', 'GPT-6.3 Astra', 4), call('codex', 'gpt-6.3-astra', 5),
    ] }] }],
  };
  const lines = seriesFor(snapshot);
  assert.equal(lines.length, 8);
  assert.equal(lines.find(line => line.label === 'Quick Chat').daily.values().next().value.tokens, 3);
  assert.equal(lines.find(line => line.label === 'GPT-6.3 Astra').daily.values().next().value.tokens, 9);
});

test('historical labels without a live catalog retain versions, context sizes and aggregate remainders', () => {
  const snapshot = { usageArchive: { runs: [{
    id: 'legacy', createdAt: at, model: { provider: 'claude', model: 'Opus 5.6' }, usage: { totalTokens: 17 },
    agents: [call('claude', 'claude-opus-5-6', 10)],
  }, { id: 'current', events: [
    call('claude', 'claude-opus-5-6[1m]', 5), call('claude', 'opus 5.5', 2),
    call('claude', 'claude-sonnet-5-6', 3), call('claude', 'Sonnet 5.6', 8),
  ] }] } };
  const lines = seriesFor(snapshot);
  assert.equal(lines.length, 4);
  assert.equal(lines.find(line => line.label === 'Opus 5.6').daily.values().next().value.tokens, 17);
  assert.equal(lines.find(line => line.label === 'Sonnet 5.6').daily.values().next().value.tokens, 11);
});
