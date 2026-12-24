'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { archiveProviders } = require('./provider-archive');

function setup(t, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-archive-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const roots = {
    claude: path.join(dir, '.claude', 'convoke'),
    codex: path.join(dir, '.codex', 'convoke'),
  };
  const providers = { list: () => Object.keys(roots), run };
  const archive = archiveProviders({ providers, sessionRoot: provider => roots[provider] });
  function input(provider, callId, phase = 'worker') {
    return {
      provider, model: provider + '-example', prompt: 'Task for ' + callId, cwd: dir,
      sessionInfo: { conversationId: 'chat-1', runId: 'turn-1', callId, phase, agentId: callId, agentLabel: 'Agent ' + callId },
    };
  }
  function records(call) {
    const { conversationId, runId, callId } = call.sessionInfo;
    const file = path.join(roots[call.provider], conversationId, runId, callId + '.jsonl');
    return fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  }
  return { archive, input, records, roots };
}

test('Claude logs record the connected model separately from the requested alias', async t => {
  const { archive, input, records } = setup(t, async call => {
    call.onEvent({ type: 'status', resolvedModel: 'claude-opus-5-6' });
    if (call.sessionInfo.callId === 'mixed') call.onEvent({ type: 'status', resolvedModel: 'claude-opus-5-5' });
    return { text: 'done', usage: { totalTokens: 9 } };
  });
  for (const id of ['single', 'mixed']) {
    const call = { ...input('claude', id), model: 'opus' };
    await archive.run(call);
    const log = records(call);
    assert.equal(log[0].model, 'opus');
    assert.equal(log.at(-1).resolvedModel, id === 'single' ? 'claude-opus-5-6' : undefined);
  }
});

test('concurrent calls in one turn retain independent prompt, event and usage logs under the selected provider roots', async t => {
  const releases = [];
  let allStarted;
  const started = new Promise(resolve => { allStarted = resolve; });
  const { archive, input, records, roots } = setup(t, async call => {
    call.onEvent({ type: 'text_delta', text: call.prompt + '…' });
    await new Promise(resolve => {
      releases.push(resolve);
      if (releases.length === 3) allStarted();
    });
    return { text: 'Answer for ' + call.sessionInfo.callId, usage: { totalTokens: call.prompt.length } };
  });
  assert.deepEqual(await archive.list(), ['claude', 'codex']);
  const calls = [input('claude', 'a'), input('codex', 'bb'), input('claude', 'ccc', 'synthesis')];
  const forwarded = [];
  const pending = calls.map(call => archive.run({ ...call, onEvent: event => forwarded.push(event.text) }));
  await started;
  assert.equal(releases.length, calls.length);
  assert.deepEqual(forwarded.sort(), calls.map(call => call.prompt + '…').sort());
  assert.deepEqual(fs.readdirSync(path.join(roots.claude, 'chat-1', 'turn-1')).sort(), ['a.jsonl', 'ccc.jsonl']);
  assert.deepEqual(fs.readdirSync(path.join(roots.codex, 'chat-1', 'turn-1')), ['bb.jsonl']);
  const closing = archive.close();
  for (const release of releases.reverse()) release();
  await closing;
  const results = await Promise.all(pending);
  calls.forEach((call, i) => {
    const list = records(call);
    assert.deepEqual(list.map(record => record.type), ['session_started', 'provider_event', 'session_finished']);
    const [start, middle, finish] = list;
    for (const [key, value] of Object.entries(call.sessionInfo)) assert.equal(start[key], value);
    for (const key of ['provider', 'model', 'prompt', 'cwd']) assert.equal(start[key], call[key]);
    assert.equal(start.version, 1);
    assert.ok(list.every(record => Number.isFinite(Date.parse(record.at))));
    assert.equal(middle.event.text, call.prompt + '…');
    assert.equal(finish.status, 'completed');
    assert.equal(finish.text, results[i].text);
    assert.deepEqual(finish.usage, results[i].usage);
  });
});

test('native usage receipts stay with the right archived call, including interrupted responses', async t => {
  const {archive, input, records} = setup(t, async call => {
    const receipt = {sessionId: call.provider + '-session', ...(call.provider === 'codex' && {turnId:'first'})};
    if (call.logNativeUsage) call.onEvent({type:'native_usage_session', ...receipt});
    if (call.provider === 'codex') throw Error('stopped');
    return {text:'ok',usage:{totalTokens:12}};
  });
  const claude = {...input('claude', 'work'), logNativeUsage:true};
  const codex = {...input('codex', 'coord', 'coordination'), logNativeUsage:true};
  const old = input('claude', 'off');
  await Promise.all([archive.run(claude), assert.rejects(archive.run(codex), /stopped/), archive.run(old)]);
  await archive.close();
  assert.deepEqual(records(claude).at(-1).nativeUsage, {sessionId:'claude-session'});
  assert.equal(records(claude).at(-1).usage.totalTokens,12);
  assert.equal(records(codex).at(-1).status,'failed');
  assert.equal(records(codex).at(-1).usageSource,'native');
  assert.deepEqual(records(codex).at(-1).nativeUsage, {sessionId:'codex-session',turnId:'first'});
  assert.equal(records(old)[0].historyRequest,'ephemeral');
  assert.equal(records(old).at(-1).nativeUsage,undefined);
});

test('usage backups keep only native IDs and preserve a single provider usage count', async t => {
  const { pickRun, readUsageArchive, writeUsageArchive } = require('./usage-archive');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-usage-receipt-'));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  const file = path.join(root, 'usage.json');
  const receipt = {sessionId:'session',turnId:'turn'};
  const item = {type:'provider_call_finished', callId:'call', phase:'coordination', agentId:'lead',
    provider:'codex', model:'test', status:'completed', nativeUsage:{...receipt, prompt:'private'}, usage:{totalTokens:13}};
  const run = pickRun({id:'run',status:'completed',events:[item]});
  await writeUsageArchive(file,{format:'Convoke usage',version:1,providers:[],runs:[run]});
  const archive = await readUsageArchive(file);
  assert.equal(archive.runs[0].events.length,1);
  assert.deepEqual(archive.runs[0].events[0].nativeUsage, receipt);
  assert.equal(archive.runs[0].events[0].usage.totalTokens,13);
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),/private/);
});

test('an aborted call keeps partial output and records a cancelled terminal event', async t => {
  const controller = new AbortController();
  const failure = Object.assign(new Error('Provider cancelled.'), { usage: { totalTokens: 8 } });
  let deliver;
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  const { archive, input, records } = setup(t, ({ signal, onEvent }) => {
    deliver = onEvent;
    onEvent({ type: 'text_delta', text: 'Partial answer' });
    ready();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(failure), { once: true }));
  });
  const call = { ...input('codex', 'cancelled'), signal: controller.signal };
  const pending = archive.run(call);
  await started;
  controller.abort();
  await assert.rejects(pending, error => error === failure);
  await archive.close();
  deliver({ type: 'command_activity', status: 'canceled' });
  const list = records(call);
  assert.equal(list[1].event.text, 'Partial answer');
  assert.equal(list.at(-1).status, 'cancelled');
  assert.deepEqual(list.at(-1).usage, failure.usage);
});

test('provider events continue while an archive batch is writing and finish in source order', async t => {
  let allowWrite;
  let enterWrite;
  let finish;
  let deliver;
  const blocked = new Promise(resolve => { allowWrite = resolve; });
  const entered = new Promise(resolve => { enterWrite = resolve; });
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const log = await open(...args);
    const write = log.writeFile.bind(log);
    log.writeFile = async (content, ...options) => {
      if (content.includes('"text":"first"')) {
        enterWrite();
        await blocked;
      }
      return write(content, ...options);
    };
    return log;
  });
  const { archive, records, input } = setup(t, ({ onEvent }) => new Promise(resolve => {
    deliver = onEvent;
    finish = () => resolve({ text: 'answer' });
    onEvent({ type: 'text_delta', text: 'first' });
  }));
  const call = input('claude', 'batch');
  const forwarded = [];
  const pending = archive.run({ ...call, onEvent: event => forwarded.push(event.text) });
  try {
    await entered;
    deliver({ type: 'text_delta', text: 'second' });
    finish();
    assert.deepEqual(forwarded, ['first', 'second']);
    assert.deepEqual(records(call).map(record => record.type), ['session_started']);
  } finally {
    allowWrite();
    await pending;
  }
  assert.deepEqual(records(call).slice(1).map(record => record.event?.text ?? record.text), ['first', 'second', 'answer']);
});

test('an adapter returning after abort retains the cancellation in its archive', async t => {
  const controller = new AbortController();
  let finish;
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  const { archive, input, records } = setup(t, () => new Promise(resolve => { finish = resolve; ready(); }));
  const call = { ...input('claude', 'late'), signal: controller.signal };
  const pending = archive.run(call);
  await started;
  controller.abort();
  finish({ text: 'Late answer', usage: { totalTokens: 3 } });
  await Promise.allSettled([pending]);
  await archive.close();
  const last = records(call).at(-1);
  assert.equal(last.status, 'cancelled');
  assert.equal(last.usage.totalTokens, 3);
});

test('provider failures preserve diagnostic details and a duplicate call cannot overwrite the original archive', async t => {
  const failure = Object.assign(new Error('Provider unavailable.'), { usage: { totalTokens: 6 } });
  let dispatches = 0;
  const { archive, input, records } = setup(t, () => { dispatches++; throw failure; });
  const call = input('claude', 'failed');
  await assert.rejects(archive.run(call), error => error === failure);
  const before = records(call);
  assert.equal(before.at(-1).status, 'failed');
  assert.equal(before.at(-1).error, failure.message);
  assert.deepEqual(before.at(-1).usage, failure.usage);
  await assert.rejects(archive.run(call), /could not create/i);
  assert.equal(dispatches, 1);
  assert.deepEqual(records(call), before);
  await archive.close();
});
