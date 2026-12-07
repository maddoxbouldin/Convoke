'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { reconcileNativeMessages } = require('./native-conversations');
const { splitHistory } = require('./message-versions');

const sessionId = 'desktop-source';
const native = (id, createdAt, extra) => ({ id, createdAt, role: 'user', text: 'Desktop text',
  nativeSource: { id: sessionId, key: id }, ...extra });

test('Codex backfill moves older native rows into the shared prefix without breaking the current edition', () => {
  const recent = native('recent', '2026-11-27T00:00:00Z');
  const anchor = native('anchor', '2026-11-29T00:00:00Z', { role: 'assistant', text: 'Keep this anchor' });
  const user = { id: 'current', createdAt: '2026-12-06T00:00:00Z', runId: 'local', role: 'user', text: 'Edited prompt' };
  const reply = { id: 'reply', createdAt: '2026-12-06T00:00:02Z', runId: 'local', role: 'assistant', text: 'Local reply' };
  const older = native('older', '2026-09-28T00:00:00Z');
  const recovered = native('recovered', '2026-09-26T00:00:00Z');
  const existing = [recent, anchor, user, reply, older];
  const messageVersions = [{ after: anchor.id, editions: [{ messageId: 'original', history: { messages: [] } }, { messageId: user.id }] }];

  const result = reconcileNativeMessages(existing, [recovered], { messageVersions, sessionId });
  const expected = [recovered, older, recent, anchor, user, reply];
  for (const [index, message] of expected.entries()) assert.equal(result[index], message);
  assert.equal(result.length, expected.length);
  assert.equal(existing.at(-1), older);
  assert.deepEqual(splitHistory({ messages: result, runs: [{ id: 'local' }] }, anchor.id), {
    prefix: { messages: [recovered, older, recent, anchor], runs: [] },
    tail: { messages: [user, reply], runs: [{ id: 'local' }] },
  });
  assert.equal(reconcileNativeMessages(result, [], { messageVersions, sessionId }), result);
});

test('Codex reconciliation retains same-time ordering and leaves undated rows in place', () => {
  const sameTime = '2026-11-29T00:00:00Z';
  const existing = [native('first', sameTime), { id: 'local', createdAt: sameTime }, native('second', sameTime),
    native('unknown', null), native('later', '2026-12-01T00:00:00Z')];
  const added = [native('third', sameTime), native('other-unknown', 'unparseable')];

  assert.deepEqual(reconcileNativeMessages(existing, added, { sessionId }).map(row => row.id),
    ['first', 'local', 'second', 'unknown', 'third', 'later', 'other-unknown']);
});

test('Codex reconciliation preserves local run groups and the order of edition markers with inconsistent timestamps', () => {
  const anchor = native('anchor', '2026-11-29T00:00:00Z');
  const selected = native('current', '2026-11-28T00:00:00Z');
  const user = { id: 'user', createdAt: '2026-12-06T00:00:00Z', runId: 'local' };
  const reply = { id: 'reply', createdAt: '2026-12-06T00:00:02Z', runId: 'local' };
  const found = native('remote', '2026-12-06T00:00:01Z');
  const messageVersions = [{ after: anchor.id, editions: [{ messageId: selected.id }] }];

  assert.deepEqual(reconcileNativeMessages([anchor, selected, user, reply], [found], { messageVersions, sessionId }),
    [anchor, selected, user, reply, found]);
});
