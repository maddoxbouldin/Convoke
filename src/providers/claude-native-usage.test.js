'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const claude = require('./claude');

function mockCli() {
  const fs = require('node:fs');
  const { randomUUID } = require('node:crypto');
  const args = process.argv.slice(2);
  const send = frame => console.log(JSON.stringify(frame));
  if (args[0] === 'auth') return send({ loggedIn: true, authMethod: 'claude.ai' });
  if (args[0] === 'agents') return send([]);
  const flag = args.includes('--resume') ? '--resume' : '--session-id';
  const id = args.includes(flag) ? args[args.indexOf(flag) + 1] : randomUUID();
  fs.appendFileSync('calls.jsonl', JSON.stringify({ args, id, taskList: process.env.CLAUDE_CODE_TASK_LIST_ID }) + '\n');
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const frame = JSON.parse(line);
    if (frame.type === 'control_request') {
      return send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id,
        response: { models: [{ value: 'haiku', resolvedModel: 'claude-haiku-5-5' }], commands: [{ name: 'usage', builtin: true }] } } });
    }
    const prompt = frame.message.content;
    send({ type: 'system', subtype: 'init', parent_tool_use_id: 'child', session_id: randomUUID() });
    if (prompt !== 'Result only') send({ type: 'system', subtype: 'init', session_id: id, model: 'claude-haiku-5-5' });
    send({ type: 'result', subtype: prompt === 'Fail' ? 'error_during_execution' : 'success', is_error: prompt === 'Fail',
      session_id: id, result: prompt === '/usage' ? 'Current session: 3% used' : prompt === 'Fail' ? 'Fixture failure' : 'Answer' });
  });
}

async function fixture(t) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-claude-usage-'));
  t.after(() => fs.rm(cwd, { force: true, recursive: true }));
  const cli = path.join(cwd, 'fixture.cjs');
  await fs.writeFile(cli, '(' + mockCli.toString() + ')();');
  const events = [];
  const options = { cwd, model: 'claude-haiku-5-5', prompt: 'Question', onEvent: event => events.push(event) };
  const command = { file: process.execPath, prefix: [cli] };
  const calls = async () => (await fs.readFile(path.join(cwd, 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { events, options, command, calls, run: extra => claude.run(command, { ...options, ...extra }) };
}

test('logged Claude auxiliaries use independent CLI sessions and task lists alongside a linked lead', async t => {
  const { events, calls, run } = await fixture(t);
  const lead = await run({ nativeSession: {}, logNativeUsage: true });
  const leadEvent = events.find(event => event.type === 'native_session');
  assert.ok(leadEvent);
  assert.ok(events.some(event => event.type === 'status' && event.resolvedModel === 'claude-haiku-5-5'));
  assert.equal(lead.nativeUsage, undefined);
  const worker = await run({ logNativeUsage: true, usageLogName: 'Convoke worker · Review · 12345678' });
  const planner = await run({ logNativeUsage: true, toolsDisabled: true, prompt: 'Result only' });
  const [leadCall, workerCall, plannerCall] = await calls();
  assert.ok(workerCall.args.includes('--name=Convoke worker · Review · 12345678'));
  assert.ok(!leadCall.args.some(arg => arg.startsWith('--name=')));
  assert.equal(leadCall.id, leadEvent.sessionId);
  assert.equal(new Set([leadCall.id, workerCall.id, plannerCall.id]).size, 3);
  assert.deepEqual([worker.nativeUsage, planner.nativeUsage], [{ sessionId: workerCall.id }, { sessionId: plannerCall.id }]);
  assert.deepEqual(events.filter(event => event.type === 'native_usage_session').map(event => event.sessionId), [workerCall.id, plannerCall.id]);
  assert.equal(events.filter(event => event.type === 'native_session').length, 1);
  for (const { args, taskList } of [workerCall, plannerCall]) {
    assert.ok(taskList);
    assert.equal(args.some(flag => ['--no-session-persistence', '--resume', '--session-id'].includes(flag)), false);
  }
  assert.notEqual(workerCall.taskList, plannerCall.taskList);
});

test('Claude retains the confirmed auxiliary ID on failure', async t => {
  const { events, calls, run } = await fixture(t);
  await assert.rejects(run({ logNativeUsage: true, prompt: 'Fail' }), error => {
    assert.match(error.message, /Fixture failure/);
    assert.deepEqual(error.nativeUsage, { sessionId: events.find(event => event.type === 'native_usage_session').sessionId });
    return true;
  });
  assert.equal(events.find(event => event.type === 'native_usage_session').sessionId, (await calls())[0].id);
});

test('default Claude auxiliaries, discovery and quota probes remain ephemeral', async t => {
  const { events, options, command, calls, run } = await fixture(t);
  const result = await run({});
  assert.equal(result.nativeUsage, undefined);
  await claude.discover(command, { ...options, logNativeUsage: true });
  await claude.accountUsage(command, { ...options, logNativeUsage: true });
  const invocations = await calls();
  assert.equal(invocations.length, 3);
  assert.ok(invocations.every(({ args }) => args.includes('--no-session-persistence')));
  assert.equal(events.some(event => event.type === 'native_usage_session' || event.type === 'native_session'), false);
});

test('Claude honors disabled prompt history for opted-in auxiliaries', async t => {
  const { events, calls, run } = await fixture(t);
  const previous = process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY;
    else process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY = previous;
  });
  process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY = '1';
  const result = await run({ logNativeUsage: true });
  assert.equal(result.nativeUsage, undefined);
  assert.ok((await calls())[0].args.includes('--no-session-persistence'));
  assert.equal(events.some(event => event.type === 'native_usage_session'), false);
});
