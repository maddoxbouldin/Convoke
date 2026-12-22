'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readHistory, tally, add, grouped } = require('./settings-analytics');
const { chartData } = require('./settings-analytics-chart');
const { usageCatalog } = require('./usage-data');
const { pickRun } = require('../usage-archive');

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
