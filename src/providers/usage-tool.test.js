'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { usageReport, withUsageTool, usageToolName } = require('./usage-tool');

const rows = [
  { id: 'claude', status: 'ready', windows: [{ label: '5h', remainingPercent: 62, resetAt: '2027-01-01T00:00:00.000Z' }] },
  { id: 'a1', status: 'ready', windows: [], message: 'x', balance: { currency: 'USD', remaining: 4.5, label: 'Account credits' } },
  { id: 'codex', status: 'sign_in', windows: [], message: 'Sign in to Codex.', email: 'person@example.com' },
];

test('the usage report names each provider and keeps only usage figures', () => {
  const report = usageReport(rows, { claude: 'Claude', codex: 'Codex', a1: 'openrouter' });
  assert.deepEqual(report.providers, [
    { provider: 'Claude', id: 'claude', status: 'ready', windows: [{ window: '5h', remainingPercent: 62, resetsAt: '2027-01-01T00:00:00.000Z' }] },
    { provider: 'openrouter', id: 'a1', status: 'ready', balances: [{ label: 'Account credits', remaining: 4.5, currency: 'USD' }] },
    { provider: 'Codex', id: 'codex', status: 'sign_in', note: 'Sign in to Codex.' },
  ]);
});

test('the usage tool joins existing tools and passes other calls through', async () => {
  const base = { tools: [{ name: 'other' }], execute: async name => 'ran ' + name };
  const tools = withUsageTool(base, async () => usageReport(rows), new AbortController().signal);
  assert.deepEqual(tools.tools.map(tool => tool.name), [usageToolName, 'other']);
  assert.equal(JSON.parse(await tools.execute(usageToolName, {})).providers.length, 3);
  assert.equal(await tools.execute('other', {}), 'ran other');
  await assert.rejects(tools.execute('missing', {}), /Unknown Convoke tool/);
  assert.equal(withUsageTool(undefined, async () => {}), undefined);
});
