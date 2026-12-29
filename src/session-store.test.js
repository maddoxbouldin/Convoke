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
  // The activity is kept in bounded files beside the session file.
  const pieces = fs.readdirSync(path.join(directory, 'Activity')).map(name => fs.statSync(path.join(directory, 'Activity', name)).size);
  assert.ok(pieces.reduce((sum, size) => sum + size, 0) > require('node:buffer').constants.MAX_STRING_LENGTH);
  assert.ok(Math.max(...pieces) < 6 * 1024 * 1024);
  assert.ok(fs.statSync(path.join(directory, 'sessions.json')).size < 64 * 1024);
  const state = await createSessionStore(directory).loadAsync({ reuseActivity: true });
  assert.equal(state.conversations[0].runs[0].events.length, 540);
  assert.equal(state.conversations[0].runs[0].events[539].text, output);
});

const command = 'Get-ChildItem -Recurse -Filter *.js | Select-Object -First 20';

// Everything version 2 stores once, plus look-alikes it must leave alone.
function history() {
  const call = (status, extra) => ({ type: 'command_activity', commandId: '1', command, status, agentId: 'lead', ...extra });
  const events = [call('running'), call('completed', { lastLine: 'done' }),
    { type: 'command_activity', command: { $e: 0 }, status: 'odd', agentId: 'lead' },
    { type: 'text_delta', text: 'hi', agentId: 'lead', $lit: 'kept' }];
  const run = { id: 'run', status: 'completed', finishedAt: 'now', events,
    approvals: [{ id: 'a', command, details: command }, { id: 'b', details: { $c: 1 } },
      { id: 'c', command: 'short', details: 'short' }, { id: 'd', command, details: 'different' }],
    agents: [{ id: 'lead', events: [events[0], events[1], events[3], { ...events[1], lastLine: 'other' }, 0, { $lit: 1 }] }] };
  const lane = id => ({ id, messages: [], runs: [structuredClone(run)] });
  const shared = { ...lane('chat'), runs: [run], agentChats: [lane('worker')] };
  return { version: 1, projects: [], activeConversationId: 'chat',
    conversations: [shared, { id: 'plain', messages: [], runs: [] }] };
}

test('repeated activity is stored once and loads in the version 1 shape', async t => {
  const state = history();
  const expected = JSON.parse(JSON.stringify(state));
  const directory = folder(t);
  const file = path.join(directory, 'sessions.json');
  const store = createSessionStore(directory);
  store.save(state);
  const written = fs.readFileSync(file, 'utf8');
  assert.deepEqual(state, expected, 'saving leaves the live state alone');
  await store.saveCheckpoint(state);
  assert.equal(fs.readFileSync(file, 'utf8'), written);

  const raw = JSON.parse(written);
  assert.equal(raw.version, 3);
  const run = raw.conversations[0].runs[0];
  assert.deepEqual(run.events[1].command, { $e: 0 });
  assert.deepEqual(run.approvals[0], { id: 'a', command: { $e: 0 }, details: { $c: 1 } });
  assert.deepEqual(run.agents[0].events.slice(0, 3), [0, 1, 3]);
  assert.equal(raw.conversations[1].convokeStoredRefs, undefined);

  for (const loaded of [createSessionStore(directory).load(),
    await createSessionStore(directory).loadAsync(), await createSessionStore(directory).loadAsync({ reuseActivity: true })]) {
    assert.deepEqual(loaded, expected);
    const restored = loaded.conversations[0].runs[0];
    assert.equal(restored.agents[0].events[0], restored.events[0]);
  }
  // Finished activity keeps its encoded form between saves.
  const reopened = createSessionStore(directory);
  const loaded = await reopened.loadAsync({ reuseActivity: true });
  await reopened.saveCheckpoint(loaded);
  await reopened.saveCheckpoint(loaded);
  assert.deepEqual(await createSessionStore(directory).loadAsync(), expected);
  assert.equal(fs.existsSync(path.join(directory, 'sessions.v1-backup.json')), false);
});

test('a broken stored reference fails the load instead of guessing', async t => {
  const directory = folder(t);
  createSessionStore(directory).save(history());
  const file = path.join(directory, 'sessions.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.conversations[0].runs[0].agents[0].events[0] = 99;
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.throws(() => createSessionStore(directory).load(), /could not read/);
  await assert.rejects(createSessionStore(directory).loadAsync(), /could not read/);
});

test('a version 1 file is backed up before the current format replaces it', async t => {
  const original = JSON.stringify(history());
  for (const open of [store => store.loadAsync(), async store => store.load()]) {
    const directory = folder(t);
    const file = path.join(directory, 'sessions.json');
    const backup = path.join(directory, 'sessions.v1-backup.json');
    fs.writeFileSync(file, original);
    const store = createSessionStore(directory);
    store.save(await open(store));
    assert.equal(fs.readFileSync(backup, 'utf8'), original);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 3);

    // A later version 1 file, e.g. from an older release, never replaces it.
    const newer = JSON.stringify({ ...history(), activeConversationId: 'plain' });
    fs.writeFileSync(file, newer);
    const next = createSessionStore(directory);
    next.save(await open(next));
    assert.equal(fs.readFileSync(backup, 'utf8'), original);
    const extra = fs.readdirSync(directory).filter(name => /^sessions\.v1-backup-\d+\.json$/.test(name));
    assert.equal(extra.length, 1);
    assert.equal(fs.readFileSync(path.join(directory, extra[0]), 'utf8'), newer);
  }
});

test('version 1 is kept when the backup cannot be written', async t => {
  const full = () => { throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); };
  t.mock.method(fs.promises, 'copyFile', async () => full());
  t.mock.method(fs, 'copyFileSync', full);
  t.mock.method(console, 'warn', () => {});
  for (const open of [store => store.loadAsync(), async store => store.load()]) {
    const directory = folder(t);
    const file = path.join(directory, 'sessions.json');
    fs.writeFileSync(file, JSON.stringify(history()));
    const store = createSessionStore(directory);
    const state = await open(store);
    store.save(state);
    await store.saveCheckpoint(state);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), history());
    assert.deepEqual(fs.readdirSync(directory), ['sessions.json']);
  }
});

test('queued messages replay onto a version 2 file', async t => {
  const directory = folder(t);
  const store = createSessionStore(directory, { journalQueues: true });
  const state = history();
  store.save(state);
  const chat = state.conversations[0];
  await store.appendQueue(chat, chat, { id: 'queued', text: 'next' });
  const loaded = await createSessionStore(directory, { journalQueues: true }).loadAsync();
  assert.deepEqual(loaded.conversations[0].queuedMessages, [{ id: 'queued', text: 'next' }]);
});

test('a saved file starts with its version, so reopening never makes another backup', async t => {
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'convoke-version-first-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = { projects: [], conversations: [], activeConversationId: null, version: 1 };
  createSessionStore(dir).save(state);
  const file = require('node:path').join(dir, 'sessions.json');
  assert.match(fs.readFileSync(file, 'utf8'), /^\{"version":3,/);
  const reopened = createSessionStore(dir);
  reopened.save(await reopened.loadAsync());
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes('backup')), []);
});

function longTurn(count, extra = {}) {
  const events = Array.from({ length: count }, (_, i) => ({ type: 'command_activity', agentId: 'lead', commandId: i,
    status: 'succeeded', command: 'echo ' + 'a'.repeat(80) + i }));
  return { version: 1, projects: [], activeConversationId: 'chat', conversations: [{ id: 'chat', messages: [], runs: [{
    id: 'run', status: 'completed', finishedAt: 'now', events,
    approvals: events.slice(0, 700).map((event, i) => ({ id: 'a' + i, status: 'approved', command: event.command, details: event.command })),
    agents: [{ id: 'lead', events: [events[0], events[count - 1], { type: 'note' }] }], ...extra,
  }] }] };
}

const piecesIn = directory => fs.readdirSync(path.join(directory, 'Activity')).sort();

test('finished activity is written once and only changed pieces again', async t => {
  const directory = folder(t);
  const state = longTurn(5000);
  const expected = structuredClone(state);
  const store = createSessionStore(directory);
  store.save(state);
  assert.deepEqual(state, expected);
  const first = piecesIn(directory);
  assert.equal(first.length, 5);
  assert.ok(fs.statSync(path.join(directory, 'sessions.json')).size < 4096);
  store.save(state);
  assert.deepEqual(piecesIn(directory), first);

  // Entries are edited in place; the change must reach the disk.
  state.conversations[0].runs[0].events[4500].status = 'failed';
  await store.saveCheckpoint(state);
  const second = piecesIn(directory);
  assert.equal(second.length, 5);
  assert.equal(second.filter(name => !first.includes(name)).length, 1);

  for (const loaded of [createSessionStore(directory).load(), await createSessionStore(directory).loadAsync(),
    await createSessionStore(directory).loadAsync({ reuseActivity: true })]) {
    assert.deepEqual(loaded, state);
    const run = loaded.conversations[0].runs[0];
    assert.equal(run.agents[0].events[1], run.events[4999]);
  }
  // Reopening reuses what is on disk.
  const reopened = createSessionStore(directory);
  reopened.save(await reopened.loadAsync({ reuseActivity: true }));
  assert.deepEqual(piecesIn(directory), second);
});

test('a running turn seals only its older activity', async t => {
  const directory = folder(t);
  const state = longTurn(5000, { status: 'running', finishedAt: undefined });
  const store = createSessionStore(directory);
  store.save(state);
  const raw = JSON.parse(fs.readFileSync(path.join(directory, 'sessions.json'), 'utf8'));
  assert.equal(raw.conversations[0].runs[0].events.$activity.length, 1);
  assert.equal(raw.conversations[0].runs[0].events.tail.length, 3000);
  const loaded = await createSessionStore(directory).loadAsync();
  assert.deepEqual(loaded.conversations[0].runs[0].events, state.conversations[0].runs[0].events);
});

test('deleted activity is removed and a missing piece is never guessed', async t => {
  const directory = folder(t);
  const state = longTurn(1000);
  const store = createSessionStore(directory);
  store.save(state);
  const [name] = piecesIn(directory);
  fs.renameSync(path.join(directory, 'Activity', name), path.join(directory, 'aside'));
  await assert.rejects(createSessionStore(directory).loadAsync(), /could not read its session file/);
  fs.renameSync(path.join(directory, 'aside'), path.join(directory, 'Activity', name));
  store.save({ ...state, conversations: [] });
  assert.deepEqual(piecesIn(directory), []);
});

test('a version 2 file is kept aside and converted as it loads', async t => {
  const directory = folder(t);
  const file = path.join(directory, 'sessions.json');
  const state = longTurn(1000);
  const original = JSON.stringify({ ...state, version: 2 });
  fs.writeFileSync(file, original);
  const loaded = await createSessionStore(directory).loadAsync({ reuseActivity: true });
  assert.deepEqual(loaded, state);
  assert.equal(fs.readFileSync(path.join(directory, 'sessions.v2-backup.json'), 'utf8'), original);
  assert.ok(piecesIn(directory).length);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});
