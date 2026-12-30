'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { totalsFor } = require('./usage-data');

const call = (provider, model, usage) => ({ type: 'provider_call_finished', provider, model, at: '2026-12-01T00:00:00Z', usage });
const million = { inputTokens: 1e6, outputTokens: 1e6 };

test('usage totals estimate Codex cost and keep it apart from reported charges', () => {
  const snapshot = { conversations: [{ runs: [{ id: 'run', events: [
    call('codex', 'gpt-6.3-astra', million),
    call('codex', 'gpt-6.2-sol', { ...million, estimatedCostUsd: 1 }),
    call('codex', 'unlisted-model', million),
    call('claude', 'opus', { ...million, reportedCostUsd: 2 }),
  ] }] }] };
  const all = totalsFor(snapshot);
  assert.equal(all.estimatedCostUsd, 49);
  assert.equal(all.reportedCostUsd, 2);
  assert.equal(totalsFor(snapshot, 'codex').estimatedCostUsd, 49);
  assert.equal(totalsFor(snapshot, 'claude').estimatedCostUsd, undefined);
});

test('older runs without call records are estimated only for a single model', () => {
  const run = agents => ({ conversations: [{ runs: [{ id: 'old', model: { provider: 'codex', model: 'gpt-6-astra' }, agents, usage: million }] }] });
  assert.equal(totalsFor(run([])).estimatedCostUsd, 60);
  assert.equal(totalsFor(run([{ provider: 'claude', model: 'opus' }])).estimatedCostUsd, undefined);
});