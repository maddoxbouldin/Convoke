'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createAttachmentStore } = require('../attachments');
const { createProviders } = require('./index');
const codex = require('./codex');
const claude = require('./claude');
const { streamTurn } = require('./hosted-http');
const { modelRow } = require('./hosted-catalog');

function setTestEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

test('Claude persists only designated leads, resumes their UUID and refuses concurrent or mismatched sessions', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-claude-session-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cli = path.join(dir, 'fixture.cjs');
  const stateFile = path.join(dir, 'state.json');
  const logFile = path.join(dir, 'calls.jsonl');
  function fixture() {
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const state = require('./state.json');
    const send = obj => console.log(JSON.stringify(obj));
    if (args[0] === 'auth') return send({ loggedIn: true, authMethod: state.authMethod || 'claude.ai', configDirectory: './fixture-home' });
    if (args[0] === 'agents') return send(state.sessions || []);
    const value = key => args.includes(key) ? args[args.indexOf(key) + 1] : null;
    const id = value('--session-id') || value('--resume');
    const instructionsFile = value('--append-system-prompt-file');
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const frame = JSON.parse(line);
      if (frame.type === 'control_request') {
        return send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id,
          response: { models: [{ value: 'haiku', resolvedModel: 'claude-haiku-5-5' }] } } });
      }
      fs.appendFileSync('calls.jsonl', JSON.stringify({ args, frame, instructions: instructionsFile && fs.readFileSync(instructionsFile, 'utf8') }) + '\n');
      send({ type: 'system', subtype: 'init', parent_tool_use_id: 'child', session_id: 'unrelated' });
      send({ type: 'system', subtype: 'init', session_id: state.mismatch ? 'wrong' : id });
      send({ type: 'result', subtype: 'success', result: 'Answer', total_cost_usd: 0.25, usage: { output_tokens: 7 } });
    });
  }
  await fs.writeFile(cli, '(' + fixture.toString() + ')();');
  await fs.writeFile(stateFile, '{}');
  const command = { file: process.execPath, prefix: [cli] };
  const events = [];
  const options = { cwd: dir, model: 'claude-haiku-5-5', onEvent: event => events.push(event),
    mcp: { tools: [], computerInstructions: 'Confirm the screenshot.' } };
  const messageId = require('node:crypto').randomUUID();
  const turn = { ...options, prompt: 'First question', nativeSession: { title: 'My chat', instructions: 'Style guide', messageId } };
  const first = await claude.run(command, turn);
  assert.equal(first.usage.reportedCostUsd, 0.25);
  const [linked] = events.filter(event => event.type === 'native_session');
  const id = linked.sessionId;
  assert.match(id, /^[\da-f-]{36}$/);
  assert.equal(linked.home, path.join(dir, 'fixture-home'));
  assert.equal(linked.cwd, dir);
  assert.ok(events.indexOf(linked) < events.findIndex(e => e.type === 'text_delta'));
  const next = { ...options, prompt: 'Next question', nativeSession: { id, title: 'Old title', instructions: 'Updated style' } };
  const pending = claude.run(command, next);
  await assert.rejects(claude.run(command, next), /already running in Convoke/);
  assert.deepEqual((await pending).usage, { outputTokens: 7 });
  await claude.run(command, { ...options, prompt: 'Private worker' });
  const calls = (await fs.readFile(logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(calls.length, 3);
  assert.equal(calls[0].args[calls[0].args.indexOf('--session-id') + 1], id);
  assert.equal(calls[0].args.includes('--name=My chat'), true);
  assert.equal(calls[0].frame.uuid, messageId);
  assert.equal(calls[0].frame.session_id, id);
  assert.equal(calls[0].instructions, 'Style guide\n\nConfirm the screenshot.');
  assert.equal(calls[1].args[calls[1].args.indexOf('--resume') + 1], id);
  assert.equal(calls[1].args.some(arg => arg.startsWith('--name')), false);
  assert.equal(calls[1].frame.message.content, 'Next question');
  assert.equal(calls[1].instructions, 'Updated style\n\nConfirm the screenshot.');
  for (const call of calls.slice(0, 2)) {
    assert.equal(call.args.includes('--no-session-persistence'), false);
    assert.equal(call.args.includes('--restricted') && call.args.includes('--safe-mode'), true);
    assert.equal(call.args[call.args.indexOf('--system-prompt-snapshot') + 1], 'off');
    await assert.rejects(fs.stat(call.args[call.args.indexOf('--append-system-prompt-file') + 1]), { code: 'ENOENT' });
  }
  assert.equal(calls[2].args.includes('--no-session-persistence'), true);
  assert.equal(calls[2].args.includes('--resume') || calls[2].args.includes('--session-id'), false);
  await fs.writeFile(stateFile, JSON.stringify({ sessions: [{ sessionId: id, status: 'busy' }] }));
  await assert.rejects(claude.run(command, next), /open in Claude Code/);
  await fs.writeFile(stateFile, JSON.stringify({ authMethod: 'api_key' }));
  await assert.rejects(claude.run(command, next), /Sign in/);
  await fs.writeFile(stateFile, JSON.stringify({ mismatch: true }));
  await assert.rejects(claude.run(command, next), /different session|did not confirm/);
  await assert.rejects(claude.run(command, { ...next, nativeSession: { id: '--continue' } }), /Invalid Claude Code session ID/);
  assert.deepEqual(events.filter(event => event.type === 'native_session'), [linked, linked]);
});

test('subscription limits refresh through private CLIs with both desktop clients closed', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-cli-limits-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const fixture = path.join(dataDir, 'usage.cjs');
  await fs.writeFile(fixture, [
    "const assert = require('node:assert/strict');",
    "const mode = require('./mode.json');",
    "const send = row => console.log(JSON.stringify(row));",
    "if (process.argv[2] === 'auth') {",
    "  assert.deepEqual(process.argv.slice(2), ['auth','status']);",
    "  send({ loggedIn: mode !== 'signed-out', authMethod: 'claude.ai' });",
    "} else require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
    "  const m = JSON.parse(line);",
    "  if (process.argv[2] === 'app-server') {",
    "    assert.ok(process.argv.includes('--stdio'));",
    "    if (m.method === 'initialized') return;",
    "    if (m.method === 'initialize') return send({id:m.id, result:{}});",
    "    if (m.method === 'account/read') return send({id:m.id, result:{account:mode === 'signed-out' ? null : {type:'chatgpt'}}});",
    "    assert.equal(m.method, 'account/rateLimits/read');",
    "    assert.notEqual(mode, 'signed-out');",
    "    return send({id:m.id, result:{rateLimits:{primary:{windowDurationMins:300,usedPercent:0,resetsAt:1900000000}}}});",
    "  }",
    "  assert.equal(process.argv[process.argv.indexOf('--tools') + 1], '');",
    "  if (m.type === 'control_request') {",
    "    assert.equal(m.request.subtype, 'initialize');",
    "    return send({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{commands:[{name:'usage',builtin:mode !== 'unsupported'}]}}});",
    "  }",
    "  assert.equal(m.message.content, '/usage');",
    "  assert.notEqual(mode, 'unsupported');",
    "  const text = 'Current session: 42% used · resets 5pm\\nCurrent week (all models): 100% used\\nCurrent week (Sonnet only): 1% used\\nTop skills: fixture 80%';",
    "  const limits = mode === 'structured' ? [{kind:'session',percent:42.25,resets_at:'2030-08-15T18:00:00Z'}] : null;",
    "  if (mode !== 'result-only') send({type:'assistant',usage_report:{rate_limits:{limits}},message:{content:[{type:'text',text}]}});",
    "  send({type:'result',result:text});",
    "});",
  ].join('\n'), { mode: 0o700 });
  for (const key of ['CONVOKE_CODEX_PATH','CONVOKE_CLAUDE_PATH']) setTestEnv(t, key, fixture);
  const providers = createProviders({ dataDir });
  async function refresh(mode) {
    await fs.writeFile(path.join(dataDir, 'mode.json'), JSON.stringify(mode));
    return providers.usage();
  }
  const [codexLimits, claudeLimits] = await refresh('structured');
  assert.deepEqual(codexLimits.windows, [{ label: '5h', windowMinutes: 300, remainingPercent: 100, resetAt: new Date(1900000000000).toISOString() }]);
  assert.deepEqual(claudeLimits.windows, [{ label: '5h', windowMinutes: 300, remainingPercent: 57.75, resetAt: '2030-08-15T18:00:00.000Z' }]);
  for (const mode of ['text', 'result-only']) {
    const [, row] = await refresh(mode);
    assert.deepEqual(row.windows, [
      { label: '5h', windowMinutes: 300, remainingPercent: 58 },
      { label: 'Weekly', windowMinutes: 10080, remainingPercent: 0 },
      { label: 'Weekly · Sonnet only', windowMinutes: 10080, remainingPercent: 99 },
    ]);
  }
  assert.equal((await refresh('unsupported'))[1].status, 'unavailable');
  assert.deepEqual((await refresh('signed-out')).map(row => row.status), ['sign_in', 'sign_in']);
  await fs.unlink(fixture);
  assert.deepEqual((await refresh('missing')).map(row => row.status), ['missing', 'missing']);
});

test('Codex quota prioritizes an independent installation and reuses a signed-in bundled CLI as needed', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-quota-install-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => dataDir);
  const bin = path.join(dataDir, '.local/bin');
  await fs.mkdir(bin, { recursive: true });
  const installed = path.join(bin, process.platform === 'win32' ? 'codex.exe' : 'codex');
  const bundled = path.join(dataDir, 'bundled.cjs');
  for (const cli of [installed, bundled]) await fs.writeFile(cli, '', { mode: 0o700 });
  for (const [key, value] of Object.entries({ CONVOKE_CODEX_PATH: undefined, CODEX_APP_RUNTIME_CLI_PATH: bundled,
    LOCALAPPDATA: dataDir, APPDATA: dataDir, PATH: bin, CONVOKE_CLAUDE_PATH: path.join(dataDir, 'absent.cjs') })) setTestEnv(t, key, value);
  const ready = { status: 'ready', windows: [{ label: '5h', remainingPercent: 55 }] };
  const signIn = { status: 'sign_in', windows: [] };
  const calls = [];
  let primary = ready;
  t.mock.method(codex, 'accountUsage', async command => {
    const file = command.prefix[0] || command.file;
    calls.push(file);
    if (file === bundled) return ready;
    assert.equal(file, installed);
    return primary;
  });
  const providers = createProviders({ dataDir });
  assert.equal((await providers.usage())[0].status, 'ready');
  assert.deepEqual(calls.splice(0), [installed]);
  primary = signIn;
  assert.equal((await providers.usage())[0].status, 'ready');
  assert.deepEqual(calls, [installed, bundled]);
});

test('Codex sends live input through turn/steer with the active thread and expected turn ID', { timeout: 6000 }, async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-codex-steering-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const fixture = path.join(cwd, 'stdio.cjs');
  await fs.writeFile(fixture, `
    const input = require('node:readline').createInterface({ input: process.stdin });
    const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
    input.on('line', line => {
      const { method, id, params } = JSON.parse(line);
      if (!id) return;
      if (method === 'account/read') return send({ id, result: { account: { type: 'chatgpt' } } });
      if (method === 'config/read') return send({ id, result: { config: {} } });
      if (method === 'thread/start') return send({ id, result: { thread: { id: 'thread-a', ephemeral: true } } });
      if (method === 'turn/start') return send({ id, result: { turn: { id: 'turn-a' } } });
      if (method === 'turn/steer') {
        const correct = params.threadId === 'thread-a' && params.expectedTurnId === 'turn-a' &&
          params.clientUserMessageId === 'user-2' && params.input[0].text === 'Adjust the ending.';
        send({ id, result: { turnId: correct ? 'turn-a' : 'incorrect' } });
        send({ method: 'item/completed', params: { threadId: 'thread-a', item: { id: 'reply', type: 'agentMessage', text: 'Adjusted.' } } });
        return send({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'completed' } } });
      }
      send({ id, result: {} });
    });`);
  let handler;
  const ready = Promise.withResolvers();
  const answer = codex.run({ file: process.execPath, prefix: [fixture] }, {
    cwd, privateCwd: cwd, model: 'model', prompt: 'Write a draft.', toolsDisabled: true, onEvent() {},
    registerNativeSteer(steer) { handler = steer; ready.resolve(); return () => { handler = null; }; },
  });
  await ready.promise;
  assert.equal(await handler({ id: 'user-2', text: 'Adjust the ending.' }), true);
  assert.equal((await answer).text, 'Adjusted.');
  assert.equal(handler, null);
});

test('the Claude CLI Haiku alias exposes visual control with its pinned image model and respects explicit text-only metadata', () => {
  const row = { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku' };
  for (const [metadata, expected] of [[{}, true], [{ inputModalities: ['text', 'image'] }, true],
      [{ inputModalities: ['text'] }, false], [{ supportsImageInput: false }, false]]) {
    const [model] = claude.modelCatalog({ models: [{ ...row, ...metadata }] });
    assert.equal(model.id, 'haiku');
    assert.equal(model.resolvedModel, 'claude-haiku-5-5');
    assert.equal(model.supportsImageInput, expected);
  }
  assert.deepEqual(claude.modelCatalog({ models: [{ value: 'haiku' }] }), []);
});

test('turns wait for their selected catalog, reject removed models and cancel during discovery', { timeout: 5000 }, async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-provider-selection-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const cli = path.join(dataDir, 'fixture.cjs');
  await fs.writeFile(cli, '', { mode: 0o700 });
  for (const key of ['CONVOKE_CODEX_PATH', 'CONVOKE_CLAUDE_PATH']) {
    const previous = process.env[key];
    process.env[key] = cli;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  const catalog = id => ({ authenticated: true, models: [{ id, reasoningModes: [], isDefault: true }] });
  const unrelated = Promise.withResolvers();
  const updated = Promise.withResolvers();
  let refreshing = false;
  t.mock.method(codex, 'discover', async () => refreshing ? updated.promise : catalog('original'));
  t.mock.method(claude, 'discover', async () => unrelated.promise);
  const dispatch = t.mock.method(codex, 'run', async (_cli, { model }) => ({ text: model, usage: {} }));
  const providers = createProviders({ dataDir });
  const initial = providers.list({ refresh: true });
  const turn = { provider: 'codex', model: 'original', prompt: 'Fixture', toolsDisabled: true };
  assert.equal((await providers.run(turn)).text, 'original');
  unrelated.resolve(catalog('unrelated'));
  await initial;

  refreshing = true;
  const refresh = providers.list({ refresh: true });
  const controller = new AbortController();
  const stopped = providers.run({ ...turn, signal: controller.signal });
  const removed = providers.run(turn);
  controller.abort();
  await assert.rejects(stopped, { name: 'AbortError' });
  updated.resolve(catalog('replacement'));
  await assert.rejects(removed, /no longer available/);
  await refresh;
  assert.equal((await providers.run({ ...turn, model: 'default' })).text, 'replacement');
  assert.equal(dispatch.mock.callCount(), 2);
});

test('both selected excerpts reach the model after file attachments consume their text budget', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-selection-provider-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const attachmentStore = createAttachmentStore(dataDir);
  const files = ['a', 'b', 'c'].map(letter => attachmentStore.stage({ name: letter + '.txt', bytes: Buffer.from(letter.repeat(32_000)) }));
  const excerpts = ['The first 🌲 example.', 'The second example.\n  Keep this indentation.'];
  const selections = excerpts.map(text => attachmentStore.stageSelection({ text }));
  const ids = [...files, ...selections].map(item => item.id);
  const attachments = (await attachmentStore.persist(ids)).map(item => ({ ...item, current: true }));
  attachmentStore.sent(ids);
  let received;
  const providers = createProviders({ dataDir, attachmentStore, connections: {
    get: async () => ({ kind: 'compatible', authenticated: true, models: [{ id: 'model' }] }),
    run: async ({ prompt }) => { received = prompt; return { text: 'Done.' }; },
  } });
  await providers.run({ provider: 'fixture', model: 'model', prompt: 'Explain the selected text.', attachments });
  const context = received.split('User-selected excerpts from the conversation.')[1].split('\n')[1];
  assert.deepEqual(JSON.parse(context), excerpts);
  const textFiles = JSON.parse(received.split('User-supplied files.')[1].split('\n')[1]);
  assert.equal(textFiles[2].content.length, 8_000);
  assert.equal(textFiles[2].truncated, true);
});

test('managed HTTP vision turns deliver the current screenshot once alongside original attachments', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-vision-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const provider = 'fixture';
  const selected = modelRow('compatible', { id: 'model', architecture: { input_modalities: ['text', 'image'] } });
  const bodies = [];
  const calls = [];
  const screenshot = Buffer.from('private image pixels');
  const attachment = { name: 'Original.jpg', mime: 'image/jpeg', base64: 'YWJj' };
  const metadata = 'frameId: fixture14\nDisplay 14 · 1280 x 800';
  t.mock.method(global, 'fetch', async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    const replies = ['[[CONVOKE_MCP]]\n{"name":"computer_start","input":{"display":"primary","purpose":"Open the dialog"}}',
      '[[CONVOKE_MCP]]\n{"name":"computer_screenshot","input":{}}',
      '[[CONVOKE_MCP]]\n{"name":"computer_action","input":{"frameId":"fixture14","action":{"type":"move","x":17,"y":28}}}',
      '[[CONVOKE_MCP]]\n{"name":"computer_stop","input":{}}', 'Done'];
    const choice = { delta: { content: replies[bodies.length - 1] }, finish_reason: 'stop' };
    return new Response('data: ' + JSON.stringify({ choices: [choice] }) + '\n\ndata: [DONE]\n\n');
  });
  const providers = createProviders({ dataDir, connections: {
    get: async () => ({ kind: 'compatible', authenticated: true, models: [selected] }),
    run: options => streamTurn({ kind: 'compatible', baseUrl: 'https://example.invalid/v1' }, options),
  }, computerControl: true, desktopDispatch: (name, input, context) => {
    calls.push([name, input]);
    assert.equal(context.sessionInfo.agentLabel, 'Mock agent');
    assert.ok(context.sessionSignal instanceof AbortSignal);
    if (name === 'computer_prepare') return { id: '14', label: 'Mock display' };
    if (name === 'computer_screenshot') return { image: screenshot, mimeType: 'image/png', text: metadata };
    if (name === 'computer_action') return { status: 'Pointer at (17,28)' };
    return {};
  }, attachmentStore: { forProvider: () => ({ media: [attachment], textFiles: [], missing: [] }) } });
  const visible = [];
  const result = await providers.run({ provider, model: selected.id, prompt: 'Open the dialog.', onEvent: event => visible.push(event),
    sessionInfo: { conversationId: 'chat', phase: 'agent_chat', desktopAllowed: true, agentLabel: 'Mock agent' }, approveAction: () => true,
    attachments: [{ mime: 'image/jpeg', name: attachment.name, current: true }] });
  assert.equal(result.text, 'Done');
  assert.deepEqual(calls.map(([name]) => name), ['computer_prepare', 'computer_start', 'computer_screenshot', 'computer_action', 'computer_stop']);
  assert.deepEqual(calls[3][1], { frameId: 'fixture14', action: { type: 'move', x: 17, y: 28 } });
  const content = bodies.map(body => body.messages[0].content);
  const original = 'data:image/jpeg;base64,' + attachment.base64;
  const png = screenshot.toString('base64');
  assert.deepEqual(content.map(parts => parts.slice(1).map(part => part.image_url.url)), [[original], [original], [original, 'data:image/png;base64,' + png], [original], [original]]);
  assert.match(content[0][0].text, /call computer_screenshot and inspect the returned image/);
  assert.match(content[0][0].text, /Do not call another agent, model or external tool/);
  assert.match(content[2][0].text, /frameId: fixture14/);
  assert.match(content[3][0].text, /Pointer at \(17,28\)/);
  assert.ok(content.every(parts => !parts[0].text.includes(png) && !parts[0].text.includes('"type":"Buffer"')));
  assert.ok(!JSON.stringify(visible).includes(png));
});

test('text-only adapters expose the Computer Use tools authorized by the local interactive turn', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-computer-scope-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const providers = createProviders({ dataDir, computerControl: true, desktopDispatch: () => assert.fail('No tool call expected'), connections: {
    get: async () => ({ kind: 'aider-cli', authenticated: true, models: [{ id: 'fixture', supportsImageInput: true }] }),
    run: async ({ prompt }) => ({ text: prompt }),
  } });
  const turn = { provider: 'fixture', model: 'fixture', prompt: 'Hello', approveAction: () => true };
  for (const phase of ['direct', 'worker', 'synthesis', 'agent_chat', 'review', 'planning', 'live-room-worker']) {
    const interactive = ['direct', 'synthesis', 'agent_chat'].includes(phase);
    for (const desktopPointerOnly of [false, true]) {
      const sessionInfo = { conversationId: 'chat', desktopAllowed: true, desktopPointerOnly, phase };
      const { text } = await providers.run({ ...turn, sessionInfo });
      assert.equal(text.includes('"name":"computer_start"'), interactive);
      assert.equal(text.includes('"name":"computer_action"'), interactive && desktopPointerOnly);
      assert.equal(text.includes('"name":"computer_activate_window"'), process.platform === 'win32' && interactive && !desktopPointerOnly);
      if (phase === 'worker') {
        assert.doesNotMatch(text, /"name":"desktop_/);
        assert.match(text, /"name":"browser_read"/);
      }
      assert.ok(!text.includes('"name":"computer_screenshot"'));
    }
  }
  for (const options of [{}, { desktopAllowed: false }, { desktopAllowed: true, toolsDisabled: true }]) {
    const { text } = await providers.run({ ...turn, toolsDisabled: options.toolsDisabled,
      sessionInfo: { conversationId: 'chat', phase: 'direct', desktopAllowed: options.desktopAllowed, desktopPointerOnly: true } });
    assert.ok(!text.includes('"name":"computer_action"'));
  }
});

test('text-only connections decline screenshot requests before capture even if a bridge lists them', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-text-tools-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  for (const [kind, supportsImageInput] of [['gemini-cli', true], ['cohere', true], ['openai', false], ['compatible', undefined]]) {
    const turns = [];
    const providers = createProviders({ dataDir, connections: {
      get: async () => ({ kind, authenticated: true, models: [{ id: 'fixture', supportsImageInput }] }),
      run: async options => {
        turns.push(options);
        return { text: turns.length === 1 ? '[[CONVOKE_MCP]]\n{"name":"computer_screenshot","input":{}}' : 'Finished' };
      },
    }, mcp: { forTurn: () => ({ tools: [{ name: 'computer_screenshot' }], execute: () => assert.fail('Unexpected screenshot capture'), close() {} }) } });
    await providers.run({ provider: 'fixture', model: 'fixture', prompt: 'Fixture' });
    assert.equal(turns[1].media, undefined);
    assert.match(turns[1].prompt, /cannot receive screenshot images/);
    assert.doesNotMatch(turns[1].prompt, /secret|private image pixels|"Buffer"|cHJpdmF0ZSBpbWFnZSBwaXhlbHM=/);
  }
});
