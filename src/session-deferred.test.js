'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSessionStore } = require('./session-store');
const deferred = require('./session-deferred');
const { desktopSnapshot } = require('./renderer/stream-updates');
const { wasComputerTurn } = require('./orchestration/computer-turn');

function folder(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-deferred-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const call = { agentId: 'lead', callId: 'call' };

function turn(id, count, extra = {}) {
  const events = [{ ...call, type: 'provider_call_started', cwd: path.resolve('project'), resolvedModel: 'exact' }];
  for (let i = 0; i < count; i++) {
    events.push(i % 50 === 0 ? { ...call, type: 'text_delta', sectionId: 's' + i, text: 'Reply ' + i }
      : { ...call, type: 'command_activity', commandId: i, status: 'succeeded', command: 'echo ' + 'a'.repeat(60) + i,
        ...(i === 3 && { files: [{ path: 'a.js', added: 1, removed: 0, patch: '+a' }] }) });
  }
  events.push({ ...call, type: 'computer_activity' }, { ...call, type: 'user_question', question: { prompt: 'Which?' } },
    { ...call, type: 'provider_call_finished', usage: { totalTokens: 9 } });
  return { id, status: 'completed', createdAt: '2026-12-01T00:00:00Z', finishedAt: '2026-12-01T00:01:00Z', events,
    approvals: [{ id: id + '-approval', status: 'approved', command: events[2].command, details: events[2].command }],
    agents: [{ id: 'lead', role: 'lead', text: 'Done', events: events.slice() }], ...extra };
}

const history = () => ({ version: 1, projects: [], activeConversationId: 'chat', conversations: [
  { id: 'chat', messages: [], runs: [turn('old', 4000), turn('new', 20)] },
  { id: 'other', messages: [], runs: [turn('quiet', 400)] },
] });

async function open(directory) {
  return createSessionStore(directory).loadAsync({ reuseActivity: true, deferActivity: true });
}

function saved(t) {
  const directory = folder(t);
  const state = history();
  createSessionStore(directory).save(state);
  return { directory, expected: structuredClone(history()) };
}

const pieces = directory => fs.readdirSync(path.join(directory, 'Activity')).sort();
const unloaded = state => state.conversations.flatMap(chat => chat.runs).filter(deferred.isDeferred).map(run => run.id);

test('finished turns load on demand and read the same as before', async t => {
  const { directory, expected } = saved(t);
  const state = await open(directory);
  assert.deepEqual(unloaded(state), ['old', 'quiet']);
  const [old] = state.conversations[0].runs;
  assert.deepEqual(deferred.indexed(old).map(event => event.type), ['provider_call_started', 'provider_call_finished']);
  assert.equal(deferred.indexed(old.agents[0]).length, 1);
  assert.equal(wasComputerTurn(old), true);
  assert.deepEqual(unloaded(state), ['old', 'quiet'], 'asking the summary loads nothing');
  assert.equal(old.events.length, expected.conversations[0].runs[0].events.length);
  assert.equal(old.agents[0].events[1], old.events[1], 'timelines still share their entries');
  assert.deepEqual(unloaded(state), ['quiet']);
  assert.deepEqual(state, expected);
  assert.deepEqual(unloaded(state), []);
});

test('saving a history that was never loaded keeps it whole', async t => {
  const { directory, expected } = saved(t);
  const state = await open(directory);
  const store = createSessionStore(directory);
  state.conversations[1].title = 'Renamed';
  expected.conversations[1].title = 'Renamed';
  store.save(state);
  await store.saveCheckpoint(state);
  store.save(state);
  assert.deepEqual(unloaded(state), ['old', 'quiet']);
  assert.deepEqual(await createSessionStore(directory).loadAsync(), expected);
  assert.deepEqual(createSessionStore(directory).load(), expected);
  const again = await open(directory);
  assert.deepEqual(unloaded(again), ['old', 'quiet']);
  assert.deepEqual(again, expected);
});

test('a change to a loaded turn reaches the disk', async t => {
  const { directory, expected } = saved(t);
  const state = await open(directory);
  const store = createSessionStore(directory);
  store.save(state);
  state.conversations[0].runs[0].events[2500].status = 'failed';
  expected.conversations[0].runs[0].events[2500].status = 'failed';
  expected.conversations[0].runs[0].agents[0].events[2500].status = 'failed';
  store.save(state);
  assert.deepEqual(await createSessionStore(directory).loadAsync(), expected);
});

test('the window shows an unloaded turn exactly as a loaded one', async t => {
  const { directory } = saved(t);
  const full = await createSessionStore(directory).loadAsync();
  for (const selected of ['chat', 'other']) {
    const state = await open(directory);
    const view = value => desktopSnapshot({ ...value, revision: 1, activeConversationId: selected },
      () => false, deferred.standIn);
    assert.deepEqual(view(state), view(full));
    assert.ok(unloaded(state).includes('old'), 'a long old turn is not loaded to be shown');
  }
});

test('many turns can be brought in ahead of reading them', async t => {
  const { directory, expected } = saved(t);
  const state = await open(directory);
  await deferred.load(state.conversations.flatMap(chat => chat.runs));
  assert.deepEqual(unloaded(state), []);
  assert.deepEqual(state, expected);
});

test('summaries follow their turns and are rebuilt when lost', async t => {
  const { directory, expected } = saved(t);
  const state = await open(directory);
  const summaries = () => pieces(directory).filter(name => /\.(turn|view)\.json$/.test(name));
  assert.equal(summaries().length, 4);
  for (const name of summaries()) fs.rmSync(path.join(directory, 'Activity', name));
  assert.deepEqual(await open(directory), expected);
  assert.equal(summaries().length, 4);
  state.conversations.splice(1, 1);
  createSessionStore(directory).save(state);
  assert.equal(summaries().length, 2);
});

test('a missing piece still stops the load, and a new folder gets the whole history', async t => {
  const { directory, expected } = saved(t);
  const state = await open(directory);
  const elsewhere = folder(t);
  createSessionStore(elsewhere).save(state);
  assert.deepEqual(await createSessionStore(elsewhere).loadAsync(), expected);
  const piece = pieces(directory).find(name => /^[a-f0-9]{40}\.json$/.test(name));
  fs.rmSync(path.join(directory, 'Activity', piece));
  await assert.rejects(open(directory), /could not read its session file|Missing activity/);
});