'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readCompactions } = require('./codex-compaction');
const { settleCalls, countPastCompactions } = require('./usage-recovery');
const { createSessionStore } = require('./session-store');
const deferred = require('./session-deferred');
const { compactEvents } = require('./renderer/stream-updates');
const { timeCalls } = require('./renderer/usage-data');

const thread = '01910000-0000-7000-8000-000000000001';
function folder(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-usage-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const record = (at, response, turn, total, owner = thread) => JSON.stringify({ timestamp: at, type: 'compacted',
  payload: { compaction_response_id: response, latest_token_usage_record: { response_id: response, thread_id: owner,
    turn_id: turn, usage: { input_tokens: total - 10, cached_input_tokens: 5, output_tokens: 10, total_tokens: total } } } });

function rollout(home, lines) {
  const directory = path.join(home, 'archived_sessions');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'rollout-2026-12-31T00-00-00-' + thread + '.jsonl');
  fs.writeFileSync(file, lines.join('\n'));
  return file;
}

test('only this thread\u2019s finished compaction requests are read', async t => {
  const file = rollout(folder(t), [record('2026-12-31T01:00:00Z', 'a', 'turn', 100),
    record('2026-12-31T01:00:00Z', 'parent', 'turn', 500, 'another-thread'),
    JSON.stringify({ type: 'event_msg', payload: {} }), '{"compaction_response_id": half']);
  assert.deepEqual(await readCompactions(file, thread), [{ at: '2026-12-31T01:00:00Z', turnId: 'turn',
    usage: { inputTokens: 90, cachedInputTokens: 5, outputTokens: 10, totalTokens: 100 } }]);
});

const started = { type: 'provider_call_started', agentId: 'worker', callId: 'cut', provider: 'claude', model: 'opus',
  phase: 'worker', at: '2026-12-30T04:50:00.000Z' };
const update = (at, usage) => ({ type: 'usage', agentId: 'worker', callId: 'cut', at, usage });
const cutRun = () => ({ id: 'run', status: 'cancelled', usage: { totalTokens: 5 },
  agents: [{ id: 'worker', events: [] }],
  events: [started, update('2026-12-30T04:50:00.000Z', { estimatedTokens: 50 }),
    update('2026-12-30T04:55:00.000Z', { inputTokens: 100, outputTokens: 10, totalTokens: 110 }),
    update('2026-12-30T05:20:00.000Z', { inputTokens: 300, outputTokens: 30, totalTokens: 330 })] });

test('a call cut off before it finished counts what it last reported, once', () => {
  const run = cutRun();
  assert.equal(settleCalls(run), true);
  const call = run.events.at(-1);
  assert.equal(call.type, 'provider_call_finished');
  assert.equal(call.status, 'cancelled');
  assert.equal(call.at, '2026-12-30T05:20:00.000Z');
  assert.deepEqual(call.usage, { inputTokens: 300, outputTokens: 30, totalTokens: 330 });
  assert.deepEqual(call.usageTimes.map(time => [time.at, time.usage.totalTokens]),
    [['2026-12-30T04:45:00.000Z', 110], ['2026-12-30T05:15:00.000Z', 220]]);
  assert.equal(run.usage.totalTokens, 335);
  assert.equal(run.agents[0].usage.totalTokens, 330);
  assert.equal(run.agents[0].events.at(-1), call);
  assert.equal(settleCalls(run), false);
  assert.equal(run.usage.totalTokens, 335);
});

test('recorded activity that is frozen is replaced, never written to', () => {
  const run = cutRun();
  for (const event of run.events) Object.freeze(event);
  Object.freeze(run.events);
  Object.freeze(run.agents[0].events);
  assert.equal(settleCalls(run), true);
  assert.equal(run.events.length, 5);
  assert.equal(run.agents[0].events.length, 1);

  const finished = Object.freeze({ type: 'provider_call_finished', callId: 'cut', usage: { totalTokens: 330 } });
  const recorded = Object.freeze([...cutRun().events.map(Object.freeze), finished]);
  const timed = timeCalls(recorded);
  assert.equal(timed.at(-1).usageTimes.length, 2);
  assert.equal(timeCalls(recorded).at(-1), timed.at(-1));
  assert.equal(compactEvents(recorded).find(event => event.type === 'provider_call_finished').usageTimes.length, 2);
  assert.equal(finished.usageTimes, undefined);
});

test('running turns and calls that never reported usage are left alone', () => {
  const running = { ...cutRun(), status: 'running' };
  assert.equal(settleCalls(running), false);
  assert.equal(running.events.length, 4);
  const silent = cutRun();
  silent.events = silent.events.slice(0, 2);
  assert.equal(settleCalls(silent), true);
  assert.equal(silent.events.length, 2);
  assert.equal(silent.usage.totalTokens, 5);
  assert.equal(settleCalls(silent), false);
});

test('earlier compactions are added to their calls, on their own day, and saved', async t => {
  const directory = folder(t), home = folder(t);
  rollout(home, [record('2026-12-31T03:00:00.000Z', 'a', 'first', 100), record('2026-12-31T06:10:00.000Z', 'b', 'second', 40),
    record('2026-12-31T09:00:00.000Z', 'c', 'elsewhere', 999)]);
  const calls = ['first', 'second'].flatMap((turnId, index) => {
    const call = { agentId: 'lead', callId: turnId, provider: 'codex', model: 'gpt' };
    return [{ ...call, type: 'provider_call_started', at: '2026-12-31T0' + (index * 3 + 2) + ':00:00.000Z' },
      { ...call, type: 'provider_call_finished', at: '2026-12-31T0' + (index * 3 + 4) + ':00:00.000Z',
        nativeUsage: { sessionId: thread, turnId }, usage: { totalTokens: 10 } }];
  });
  // Enough activity that a finished turn is stored apart and loaded on demand.
  const filler = Array.from({ length: 300 }, (_, i) => ({ type: 'command_activity', agentId: 'lead', commandId: i }));
  const events = [...calls, ...filler];
  createSessionStore(directory).save({ version: 1, projects: [], activeConversationId: 'chat', conversations: [
    { id: 'chat', messages: [], runs: [{ id: 'run', status: 'completed', createdAt: '2026-12-31T02:00:00.000Z',
      finishedAt: '2026-12-31T07:00:00.000Z', usage: { totalTokens: 20 }, events,
      agents: [{ id: 'lead', usage: { totalTokens: 20 }, events: events.slice() }] }] }] });
  const store = createSessionStore(directory);
  const state = await store.loadAsync({ reuseActivity: true, deferActivity: true });
  assert.equal(deferred.isDeferred(state.conversations[0].runs[0]), true);
  store.save(state);
  const input = { conversations: state.conversations, before: '2027-01-01T00:00:00.000Z', homes: [home] };
  assert.equal(await countPastCompactions(input), 2);
  assert.equal(await countPastCompactions(input), 0);
  store.save(state);
  const [run] = (await createSessionStore(directory).loadAsync()).conversations[0].runs;
  const finished = run.events.filter(event => event.type === 'provider_call_finished');
  assert.deepEqual(finished.map(call => call.usage.totalTokens), [110, 50]);
  assert.deepEqual(finished[0].usageTimes, [{ at: '2026-12-31T03:00:00.000Z',
    usage: { totalTokens: 100, inputTokens: 90, cachedInputTokens: 5, outputTokens: 10 } },
  { at: '2026-12-31T04:00:00.000Z', usage: { totalTokens: 10 } }]);
  assert.equal(run.usage.totalTokens, 160);
  assert.equal(run.agents[0].usage.totalTokens, 160);
  assert.equal(run.agents[0].events[1], run.events[1]);
});