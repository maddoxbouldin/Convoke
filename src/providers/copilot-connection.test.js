'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { runCopilot, discoverCopilot } = require('./copilot-connection');
const { providerSetup } = require('./setup');
const { createProviderImport } = require('../provider-import');

test('Copilot authorizes with the chat runtime and verifies a saved login from a fresh client', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-copilot-login-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const { CopilotClient } = await import('@microsoft/copilot-sdk');
  const proto = CopilotClient.prototype;
  const clients = [], deleted = [], opened = [], cancelled = [];
  let authenticated = false, status = 'completed', policy = 'enabled';
  let url = 'https://github.com/login/oauth/authorize?state=test';
  t.mock.method(proto, 'start', async function () {
    clients.push(this);
    assert.notEqual(this.buildRuntimeEnv().COPILOT_DISABLE_KEYTAR, '1');
  });
  t.mock.method(proto, 'stop', async () => {});
  t.mock.method(proto, 'getAuthStatus', async () => ({ isAuthenticated: authenticated }));
  t.mock.method(proto, 'listModels', async () => [{ id: 'model', policy: { state: policy } }]);
  t.mock.method(proto, 'deleteSession', async id => deleted.push(id));
  t.mock.method(proto, 'createSession', async options => {
    assert.deepEqual(options.tools.availableTools, []);
    assert.equal(options.enableConfigDiscovery, false);
    return { sessionId: 'setup', async disconnect() {}, rpc: {
      options: { async update() {} },
      accounts: { login: {
        async begin(request) {
          assert.deepEqual(request, { kind: 'gitHub', method: 'web' });
          return { flowId: 'flow', step: { kind: 'open-url', url } };
        },
        async advance(request) {
          assert.deepEqual(request, { flowId: 'flow' });
          assert.equal(opened.at(-1), url);
          authenticated = status === 'completed';
          return { kind: 'completed', result: { status } };
        },
        async cancel({ flowId }) { cancelled.push(flowId); },
      } },
    } };
  });
  const signIn = () => providerSetup('copilot-cli', { dataDir, openExternal: async value => opened.push(value) });
  const discover = () => discoverCopilot({ cwd: dataDir });
  assert.deepEqual(await Promise.all([signIn(), signIn()]), [{ verify: true }, { verify: true }]);
  assert.equal((await discover()).status, 'ready');
  assert.equal(clients.length, 2);
  assert.notEqual(clients[0], clients[1]);
  assert.equal(clients[0].buildRuntimeEnv().COPILOT_HOME, clients[1].buildRuntimeEnv().COPILOT_HOME);
  assert.deepEqual(await signIn(), { verify: true });
  assert.deepEqual(opened, [url]);
  policy = 'disabled';
  const blocked = await discover();
  assert.equal(blocked.authenticated, true);
  assert.match(blocked.message, /no models/);
  authenticated = false;
  status = 'needs-plaintext-consent';
  assert.match((await signIn()).message, /securely/);
  url = 'https://github.com.example.org/login/oauth/authorize';
  assert.equal((await signIn()).failed, true);
  assert.equal(opened.length, 2);
  assert.deepEqual(cancelled, ['flow', 'flow']);
  assert.deepEqual(deleted, ['setup', 'setup', 'setup']);
});

test('Copilot keeps linked history, resumes the same session, and only executes managed tools', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-copilot-test-'));
  const saved = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = home;
  t.after(async () => {
    if (saved === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = saved;
    await fs.rm(home, { recursive: true, force: true });
  });
  const { CopilotClient } = await import('@microsoft/copilot-sdk');
  const proto = CopilotClient.prototype;
  const created = [], resumed = [], sent = [], deleted = [], events = [], executed = [];
  let busy = false, missing = false, fail = false, receipt;
  const coordination = { id: randomUUID(), text: 'Coordination from another Convoke agent.', fromConvokeAgent: true };
  const immediate = [];
  const session = sessionId => {
    let emit;
    return {
      rpc: { options: { async update(patch) { assert.deepEqual(patch, { plugins: { installed: [] } }); } } },
      sessionId, on(listener) { emit = listener; }, async disconnect() {},
      async send(turn) {
        immediate.push(turn);
        emit({ type: 'user.message', data: { clientTurnId: turn.clientTurnId, delivery: 'steering' } });
      },
      async sendAndWait(turn) {
        emit({ type: 'user.message', data: { clientTurnId: turn.clientTurnId } });
        await receipt;
        sent.push(turn);
        if (fail) throw new Error('fixture failure');
        emit({ type: 'assistant.message_delta', data: { messageId: 'progress', deltaContent: 'Checking.' } });
        emit({ type: 'assistant.message_delta', data: { messageId: 'answer', deltaContent: 'Ans' } });
        return { data: { messageId: 'answer', content: 'Answer' } };
      },
    };
  };
  t.mock.method(proto, 'start', async () => {});
  t.mock.method(proto, 'stop', async () => {});
  t.mock.getter(proto, 'rpc', () => ({ sessions: {
    async checkInUse({ sessionIds }) { return { inUse: busy ? sessionIds : [] }; },
    async hasEvents() { return { exists: !missing }; },
  } }));
  t.mock.method(proto, 'createSession', async config => { created.push(config); return session(config.sessionId || 'private'); });
  t.mock.method(proto, 'resumeSession', async (id, config) => { resumed.push(config); return session(id); });
  t.mock.method(proto, 'deleteSession', async id => { deleted.push(id); });

  const mcp = { tools: [{ name: 'list_mcp_tools', description: 'List tools', inputSchema: { type: 'object' } }],
    computerInstructions: 'Check the display.', async execute(name, args, signal) {
      signal.throwIfAborted();
      executed.push([name, args]); return 'Catalog';
    } };
  const invoke = (prompt, nativeSession, options) => runCopilot({ cwd: home, model: 'fixture', prompt, nativeSession, mcp,
    onEvent: event => events.push(event), ...options });
  const firstTurn = randomUUID(), nextTurn = randomUUID();
  const answer = await invoke('first', { title: 'Chat "one"', instructions: 'Per-turn context', messageId: firstTurn });
  assert.equal(answer.text, 'Answer');
  assert.deepEqual(events.filter(event => event.type === 'text_delta').map(({ sectionId, text }) => [sectionId, text]), [
    ['progress', 'Checking.'], ['answer', 'Ans'], ['answer', 'wer'],
  ]);
  const linked = events.find(event => event.type === 'native_session');
  assert.deepEqual(linked, { type: 'native_session', sessionId: created[0].sessionId, home, cwd: home });
  assert.equal(created[0].name, 'Chat  one');
  await invoke('second', { id: linked.sessionId, home, instructions: 'New context', messageId: nextTurn }, {
    registerNativeSteer(send) { receipt = send(coordination); return () => {}; },
  });
  assert.equal(await receipt, true);
  assert.deepEqual(immediate, [{ prompt: coordination.text, mode: 'immediate', clientTurnId: coordination.id }]);
  assert.deepEqual(sent, [{ prompt: 'first', clientTurnId: firstTurn }, { prompt: 'second', clientTurnId: nextTurn }]);
  for (const config of [created[0], resumed[0]]) {
    assert.equal(config.enableConfigDiscovery, false);
    assert.equal(config.systemMessage.mode, 'append');
    assert.match(config.systemMessage.content, /context\n\nCheck the display\./);
    assert.deepEqual(config.permissions.onRequest(), { kind: 'denied-by-rules' });
    assert.deepEqual(config.tools.availableTools, ['custom:list_mcp_tools']);
    assert.equal(config.tools.definitions.length, 1);
    assert.equal(await config.tools.definitions[0].handler({ server: 'fixture' }, {}), 'Catalog');
  }
  assert.equal(executed.length, 2);
  busy = true;
  await assert.rejects(invoke('busy', { id: linked.sessionId }), /another client/);
  busy = false; missing = true;
  await assert.rejects(invoke('missing', { id: linked.sessionId }), /missing/);
  await assert.rejects(invoke('wrong home', { id: linked.sessionId, home: path.join(home, 'other') }), /another Copilot profile/);
  assert.equal(resumed.length, 1);
  missing = false; fail = true;
  await assert.rejects(invoke('retry', { id: linked.sessionId }, { toolsDisabled: true }), /fixture failure/);
  assert.deepEqual(resumed.at(-1).tools.availableTools, []);
  assert.deepEqual(deleted, []);
  await assert.rejects(invoke('private'), /fixture failure/);
  assert.equal(created[1].sessionId, undefined);
  assert.deepEqual(created[1].tools.availableTools, []);
  assert.deepEqual(deleted, ['private']);
});

test('linked Copilot history returns only visible messages from the selected native session', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-copilot-history-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const id = randomUUID(), local = randomUUID();
  const dir = path.join(home, 'session-state', id), file = path.join(dir, 'events.jsonl');
  await fs.mkdir(dir, { recursive: true });
  const event = (type, data, extra) => JSON.stringify({ id: randomUUID(), timestamp: new Date().toISOString(), type, data, ...extra });
  const start = event('session.start', { sessionId: id, context: { cwd: home } });
  const rows = [
    event('user.message', { content: 'Local question', clientTurnId: local, transformedContent: 'private context' }),
    event('assistant.message', { content: 'Local reply', reasoningText: 'hidden' }),
    event('user.message', { source: 'skill-hidden', content: 'injected' }),
    event('assistant.message', { content: 'hidden reply' }),
    event('user.message', { content: 'External follow-up' }),
    event('assistant.message_delta', { deltaContent: 'partial reply' }),
    event('assistant.message', { content: 'private thinking', phase: 'thinking' }),
    event('assistant.message', { content: 'subtask', agentId: 'child' }, { agentId: 'child' }),
    event('assistant.message', { content: '', toolRequests: [{ name: 'example' }] }),
    event('tool.execution_complete', { result: 'private result' }),
    event('assistant.message', { content: 'External reply', messageId: 'reply-id', model: 'fixture' }),
  ];
  const history = createProviderImport({ dataDir: home });
  await fs.writeFile(file, [start, ...rows, rows.at(-1), '{"partial":'].join('\n'));
  const result = await history.linked('copilot-cli', { id, home });
  assert.equal(result.nativeId, id);
  assert.equal(result.cwd, home);
  assert.deepEqual(result.messages.map(message => message.text), ['Local question', 'Local reply', 'External follow-up', 'External reply']);
  assert.equal(result.messages[0].itemId, local);
  assert.equal(result.messages.at(-1).model, 'fixture');
  assert.equal(result.messages.at(-1).itemId, 'reply-id');
  await fs.writeFile(file, [event('session.start', { sessionId: randomUUID() }), ...rows].join('\n'));
  assert.equal(await history.linked('copilot-cli', { id, home }), null);
});
