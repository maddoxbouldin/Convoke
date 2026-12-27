'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createLiveUpdates, activityState } = require('./phone-live-updates');

test('the push projection counts shared chats once and only includes public status fields', () => {
  const data = activityState([
    { status: 'running', title: 'hidden' }, { status: 'completed' },
    { status: 'waiting_for_input', approval: true, id: 'hidden' }, { status: 'waiting_for_input' },
    { status: 'running' }, { status: 'running' }
  ]);
  assert.deepEqual(data, { active: 5, attention: 2,
    rows: ['approval', 'input', 'working', 'working'].map(status => ({ status })) });
});

test('ActivityKit registrations pause, refresh, expire, and end without leaking names', async t => {
  const calls = [];
  let time = 100000;
  let rows = [{ status: 'running' }];
  const live = createLiveUpdates({ snapshot: () => rows, now: () => time,
    send: async (token, aps, signal) => { calls.push({ aps, signal }); return 200; } });
  t.after(() => live.close());
  const body = { clientID: 'a'.repeat(36), token: 'ef'.repeat(32), background: false, sequence: 1 };
  assert.equal(live.register({ ...body, token: 'bad' }), false);
  body.sequence++;
  assert.ok(live.register(body));
  await live.tick();
  assert.equal(calls.length, 0);
  time += 41000;
  await live.tick();
  await live.tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].aps['stale-date'], 501);
  rows[0].status = 'waiting_for_input';
  time += 10000;
  await live.tick();
  assert.equal(calls.at(-1).aps['content-state'].attention, 1);
  assert.ok(live.register({ ...body, token: null, sequence: 3 }));
  assert.equal(calls[1].signal.aborted, true);
  assert.ok(live.register({ ...body, background: true }));
  await live.tick();
  assert.equal(calls.length, 2);
  body.sequence = 4;
  assert.ok(live.register({ ...body, background: true }));
  rows = [];
  await live.tick();
  assert.equal(calls.at(-1).aps.event, 'end');
  rows = [{ status: 'running' }];
  await live.tick();
  assert.equal(calls.length, 3);
  body.sequence++;
  assert.ok(live.register(body));
  time += 8 * 3600 * 1000;
  await live.tick();
  assert.equal(calls.length, 3);
  live.close();
  assert.equal(live.register(body), false);
});
