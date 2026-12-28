'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createSessionStore, parseLargeJson } = require('./session-store');

function folder(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-session-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('the large-chat parser matches JSON.parse wherever the file is split', () => {
  const source = JSON.stringify({ text: 'quote " slash \\ tail\\\\', emoji: '\u{1F600}\u0001', list: [1, -2.5e3, true, false, null, [], {}],
    nested: { '__proto__x': [{ a: '' }] } }, null, 2).replace('"__proto__x"', '"__proto__"');
  for (let size = 1; size <= 12; size++) {
    const pieces = [];
    for (let i = 0; i < source.length; i += size) pieces.push(source.slice(i, i + size));
    assert.deepEqual(parseLargeJson(pieces), JSON.parse(source));
  }
  for (const broken of ['{"a":1,}', '[1 2]', '{"a" 1}', '[1]]', '{"a":"b', '[,1]', '{1:2}', '[01]']) {
    assert.throws(() => parseLargeJson([broken]), SyntaxError, broken);
  }
});

test('a saved chat too large for one string still loads', { timeout: 600000 }, async t => {
  const directory = folder(t);
  const output = 'x'.repeat(1024 * 1024);
  const events = Array.from({ length: 540 }, (_, i) => ({ type: 'output', i, text: output }));
  createSessionStore(directory).save({ version: 1, projects: [], activeConversationId: 'big',
    conversations: [{ id: 'big', messages: [], runs: [{ id: 'run', status: 'completed', finishedAt: 'now', events }] }] });
  assert.ok(fs.statSync(path.join(directory, 'sessions.json')).size > require('node:buffer').constants.MAX_STRING_LENGTH);
  const state = await createSessionStore(directory).loadAsync({ reuseActivity: true });
  assert.equal(state.conversations[0].runs[0].events.length, 540);
  assert.equal(state.conversations[0].runs[0].events[539].text, output);
});
