'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { contextUsage, describeContext } = require('./context-meter');

const call = (context, extra) => ({ type: 'usage', agentId: 'lead', provider: 'claude', model: 'm', context, ...extra });
const size = tokens => ({ type: 'context_window', agentId: 'lead', provider: 'claude', model: 'm', tokens });

test('the context meter follows the latest lead call and ignores sub-agents', () => {
  const chat = { runs: [{ events: [call(1000), size(200000)] },
    { events: [call(50000), call(82000), call(190000, { agentId: 'worker' }), { type: 'usage', agentId: 'lead' }] }] };
  assert.deepEqual(contextUsage(chat), { used: 82000, window: 200000, percent: 41 });
  assert.deepEqual(describeContext(contextUsage(chat)),
    { label: '41%', detail: '82k / 200k · 41%', title: 'Context used: 82k of 200k tokens (41%)', percent: 41, high: false });
});

test('without a known window it shows tokens, and without data it stays hidden', () => {
  const chat = { runs: [{ events: [call(82000)] }] };
  assert.equal(describeContext(contextUsage(chat)).label, '82k');
  assert.equal(contextUsage(chat, () => 100000).percent, 82);
  assert.equal(describeContext(contextUsage(chat, () => 100000)).high, true);
  assert.equal(describeContext(contextUsage({ runs: [{ events: [] }] })), null);
  assert.equal(contextUsage(undefined), null);
});