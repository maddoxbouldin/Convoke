'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { createConnections } = require('./connections');
const { endpoint } = require('./hosted-catalog');
const { streamTurn, discover, accountUsage } = require('./hosted-http');
const { createProviders } = require('./index');
const { modelRow } = require('./hosted-catalog');

function sse(records) {
  const text = records.map(value => 'data: ' + (typeof value === 'string' ? value : JSON.stringify(value)) + '\r\n\r\n').join('');
  const buf = Buffer.from(text);
  return new Response(new ReadableStream({start(c) {
    for (let i=0; i<buf.length; i+=3) c.enqueue(buf.subarray(i,i+3));
    c.close();
  }}));
}

test('catalog compatibility filters unfamiliar models without inference or generation probes', async t => {
  const calls = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    calls.push([String(url), options?.method || 'GET']);
    return Response.json({data:[
      {id:'gpt-future', supported_endpoints:['/v1/chat/completions']},
      {id:'gpt-next', supported_endpoints:['/v1/responses'], output_modalities:['TEXT','audio']},
      {id:'gpt-future-2', capabilities:{streaming:{supported:false}}},
      {id:'gpt-future-3', input_modalities:['video']},
      {id:'gpt-future-4', architecture:{output_modalities:['image']}},
      {id:'gpt-3.5-turbo-instruct'}, {id:'gpt-5-search-api'}, {id:'gpt-unknown-embedding'},
      {id:'gpt-future-5', task:'rerank'}, {id:'gpt-future-6', available:false},
      {id:'gpt-next-mini'},
    ]});
  });
  const rows = await discover({kind:'openai',baseUrl:'https://example.com', apiKey:'test'});
  assert.deepEqual(calls, [['https://example.com/models','GET']]);
  assert.deepEqual(rows.map(m => [m.id,m.isDefault]), [['gpt-next',true],['gpt-next-mini',false]]);
  assert.ok(modelRow('compatible',{ id:'vision-chat', input_modalities:['text','image'], supported_endpoints:['/v1/chat/completions'] }));
  assert.ok(modelRow('compatible',{ id:'team/embedding-specialist', type:'chat' }));
  assert.equal(modelRow('compatible',{ id:'other', endpoints:['responses'] }), undefined);
  assert.equal(modelRow('cohere',{name:'other', endpoints:['embed']}), undefined);
  assert.equal(modelRow('openrouter',{id:'team/other', modalities:{output:['audio']}}), undefined);
  assert.ok(modelRow('openai',{id:'ft:gpt-4o:org:image-labeler:123'}));
});

test('GPT-5.2 variants expose their own picker levels and send the selected effort', async t => {
  const window = {};
  require('node:vm').runInNewContext(await fs.readFile(path.join(__dirname, '../renderer/pickers.js'), 'utf8'), { window });
  const bodies = [];
  t.mock.method(global, 'fetch', async (_url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return sse([{type:'response.output_text.delta',delta:'OK'}, {type:'response.completed',response:{}}]);
  });
  for (const [id, expected] of [
    ['gpt-5.2', ['none', 'low', 'medium', 'high', 'xhigh']],
    ['gpt-5.2-pro-2025-12-11', ['medium', 'high', 'xhigh']],
    ['gpt-5.2-codex', ['low', 'medium', 'high', 'xhigh']],
  ]) {
    const model = modelRow('openai', { id });
    assert.ok(window.convokePickers.isSelectableModel(model));
    const modes = Array.from(window.convokePickers.reasoningModes(model), mode => mode.id);
    assert.deepEqual(modes, expected);
    for (const reasoningMode of modes) {
      await streamTurn({kind:'openai', baseUrl:'https://example.com'}, {model:id, reasoningMode, prompt:'test'});
      assert.deepEqual(bodies.at(-1).reasoning, { effort:reasoningMode });
    }
  }
});

test('account balances preserve currencies, zero, and distinct key allowances without guessing missing values', async t => {
  const read = kind => accountUsage({ kind, baseUrl: 'https://example.com', apiKey: 'test' });
  const responses = {
    'user/balance': { balance_infos: [{currency:'USD',total_balance:0}, {currency:'CNY',total_balance:'-2.34'},
      {currency:'USD',total_balance:null}, {currency:'USD',total_balance:''}] },
    'users/me/balance': { data:{ available_balance:'0.0100' } },
    credits:{data:{ total_credits:'12.50',total_usage:2 }},
    key:{data:{limit_remaining:0}},
  };
  const mock = t.mock.method(global, 'fetch', async url => {
    const row = responses[new URL(url).pathname.slice(1)];
    return row ? Response.json(row) : new Response(null, { status:403 });
  });
  for (const kind of ['openai','anthropic','gemini']) assert.equal((await read(kind)).balance, undefined);
  assert.equal(mock.mock.callCount(), 0);
  assert.deepEqual((await read('deepseek')).balances, [{currency:'USD',remaining:0},{currency:'CNY',remaining:-2.34}]);
  assert.equal((await read('moonshot')).balance.remaining, 0.01);
  assert.deepEqual((await read('openrouter')).balances.map(b => [b.kind,b.remaining]), [['account',10.5],['key-limit',0]]);
  delete responses.credits;
  assert.equal((await read('openrouter')).balance.kind, 'key-limit');
  responses.key.data.limit_remaining = null;
  assert.equal((await read('openrouter')).status, 'unavailable');
});

test('OpenAI effort options cover GPT-6 snapshots and respect narrower catalog metadata', () => {
  const modes = (id, extra) => modelRow('openai', { id, ...extra }).reasoningModes.map(m => m.id);
  const standard = ['low', 'medium', 'high', 'xhigh', 'max'];
  assert.deepEqual(modes('gpt-6.3-astra-2026-12-01'), standard);
  for (const id of ['gpt-6.3-astra','gpt-6.2-astra','gpt-6.1-terra','gpt-6-luna','gpt-5.6-sol']) {
    assert.deepEqual(modes(id + '-healthcare'), modes(id));
    assert.deepEqual(modes(id + '-healthcare-2026-12-01'), modes(id));
    assert.deepEqual(modes(id + '-healthcare', { supported_reasoning_efforts: [] }), []);
  }
  assert.deepEqual(modes('gpt-6.2-sol'), standard);
  assert.deepEqual(modes('gpt-6-luna'), ['none', ...standard]);
  assert.deepEqual(modes('gpt-6.3-astra', { supported_reasoning_efforts: ['low', 'high'] }), ['low', 'high']);
  assert.deepEqual(modes('gpt-4o'), []);
});

test('reasoning selectors respect native effort metadata and provider-specific wire formats', async t => {
  const modes = (kind, data) => modelRow(kind, data).reasoningModes.map(m => m.id);
  assert.deepEqual(modes('anthropic', { id:'claude-opus-5-6' }), ['low','medium','high','xhigh','max']);
  assert.deepEqual(modes('anthropic', { id:'claude-opus-5-6', capabilities:{ effort:{supported:false} } }), []);
  assert.deepEqual(modes('anthropic', { id:'claude-sonnet-5-6', capabilities:{ effort:{ supported:true, medium:{supported:true} } } }), ['medium']);
  assert.deepEqual(modes('vertex', { id:'gemini-4-neon' }), ['low','medium','high','xhigh']);
  assert.deepEqual(modes('gemini', { name:'models/gemini-helium', supportedGenerationMethods:['generateContent'] }), ['minimal','low','medium','high','xhigh']);
  assert.deepEqual(modes('openrouter', { id:'test', reasoning:{ supported_efforts:null, mandatory:true } }),
    ['minimal','low','medium','high','xhigh','max']);
  assert.deepEqual(modes('openrouter', { id:'test', reasoning:{ supported_efforts:['high','low'] } }), ['high','low']);
  assert.deepEqual(modes('deepseek', { id:'test', effort:{ supported_levels:['low','high','max'] } }), ['low','high','max']);
  for (const kind of ['compatible','kilo','qwen','moonshot','xai','mistral','bedrock','zhipu']) {
    assert.deepEqual(modes(kind, { id:'test', supported_reasoning_efforts:['low','high'] }), ['low','high']);
    assert.deepEqual(modes(kind, { id:'test' }), []);
  }
  const bodies = [];
  t.mock.method(global, 'fetch', async (_url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return sse([{choices:[{delta:{content:'OK'},finish_reason:'stop'}]}, '[DONE]']);
  });
  for (const kind of ['openrouter','compatible']) {
    await streamTurn({kind,baseUrl:'https://example.com'}, {model:'test',reasoningMode:'high',prompt:'test'});
  }
  assert.deepEqual(bodies[0].reasoning, {effort:'high'});
  assert.equal(bodies[0].reasoning_effort, undefined);
  assert.equal(bodies[1].reasoning_effort, 'high');
});

test('OpenAI API uses one native tool call, preserving effort, phases, steering and usage', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-api-tools-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const model = 'gpt-6.3-astra';
  const connections = createConnections({ dataDir, encrypt: async s => Buffer.from(s), decrypt: async b => b.toString() });
  const requests = [], calls = [], events = [];
  const call = { type: 'function_call', call_id: 'call-1', name: 'list_mcp_tools', arguments: '{"server":"studio"}' };
  const progress = { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking Studio.' }] };
  const reasoning = { type: 'reasoning', encrypted_content: 'opaque-test-data', summary: [] };
  t.mock.method(global, 'fetch', async (url, opts) => {
    if (url.endsWith('/models')) return Response.json({ data: [{ id: model }] });
    requests.push(JSON.parse(opts.body));
    if (requests.length === 1) return sse([
      { type: 'response.output_text.delta', delta: 'Checking Studio.' },
      { type: 'response.output_item.done', item: call },
      { type: 'response.completed', response: { output: [reasoning, progress, call], usage: { total_tokens: 15 } } },
    ]);
    return sse([{ type: 'response.output_text.delta', delta: 'Found it.' },
      { type: 'response.completed', response: { output: [], usage: { total_tokens: 9 } } }]);
  });
  const row = await connections.add({ kind: 'openai', apiKey: 'test-only' });
  const providers = createProviders({ dataDir, connections, mcp: { forTurn: async () => ({
    tools: [{ name: call.name, description: 'List tools', inputSchema: { type: 'object' } }],
    execute: async (name, input) => { calls.push([name, input]); return 'Studio tools'; },
    close() {},
  }) } });
  let locked = false;
  const result = await providers.run({ provider: row.id, model, prompt: 'Inspect the model', reasoningMode: 'high',
    onEvent: e => events.push(e), preventSteerRestart: () => { locked = true; }, takePendingSteers: async () => ['Check the rig'] });
  assert.deepEqual(result, { text: 'Found it.', usage: { totalTokens: 24 } });
  assert.ok(locked);
  assert.deepEqual(calls, [[call.name, { server: 'studio' }]]);
  assert.equal(requests.length, 2);
  for (const body of requests) {
    assert.deepEqual(body.reasoning, { effort: 'high' });
    assert.equal(body.store, false);
    assert.equal(body.tools[0].name, call.name);
    assert.equal(body.tools[0].strict, false);
    assert.ok(!JSON.stringify(body).includes('CONVOKE_MCP'));
  }
  assert.deepEqual(requests[1].input.slice(1, 5), [reasoning, progress, call,
    { type: 'function_call_output', call_id: 'call-1', output: 'Studio tools' }]);
  assert.match(requests[1].input.at(-1).content, /Check the rig/);
  assert.ok(!JSON.stringify(events).includes('opaque-test-data'));
  assert.deepEqual(events.filter(e => e.type === 'usage').map(e => e.usage.totalTokens), [15, 24]);
  assert.equal(events.filter(e => e.type === 'text_delta').map(e => e.text).join(''), 'Checking Studio.\n\nFound it.');
});

test('OpenAI Sol can use real local files in a standalone chat without PC Control', { timeout: 30000 }, async t => {
  const { createWorkspace } = require('../workspace');
  const { createSessionStore } = require('../session-store');
  const { createOrchestrator } = require('../orchestration');
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-sol-'));
  const model = 'gpt-6.2-sol';
  const connections = createConnections({ dataDir, encrypt: async s => Buffer.from(s), decrypt: async b => b.toString() });
  const requests = [];
  const outside = path.join(dataDir, 'outside chat.txt');
  await fs.writeFile(outside, 'external fixture');
  const command = process.platform === 'win32'
    ? "Get-Content -LiteralPath '" + outside.replaceAll("'", "''") + "' | Set-Content -Encoding ASCII -LiteralPath copied.txt"
    : 'cat ' + JSON.stringify(outside) + ' > copied.txt';
  const steps = [
    ['list_directory', { path: '.' }],
    ['read_text', { path: 'notes.txt' }],
    ['run_command', { command, reason: 'Copy the requested local file', filePaths: ['copied.txt'] }],
    ['read_text', { path: 'copied.txt' }],
  ];
  t.mock.method(global, 'fetch', async (url, opts) => {
    if (url.endsWith('/models')) return Response.json({ data: [{ id: model }] });
    const step = steps[requests.length];
    requests.push(JSON.parse(opts.body));
    if (!step) return sse([{ type: 'response.output_text.delta', delta: 'Verified.' }, { type: 'response.completed', response: {} }]);
    return sse([{ type: 'response.completed', response: { output: [
      { type: 'function_call', name: step[0], arguments: JSON.stringify(step[1]), call_id: 'file-' + requests.length },
    ] } }]);
  });
  const row = await connections.add({ kind: 'openai', apiKey: 'test-only' });
  const { run: runProvider } = createProviders({ dataDir, connections });
  const providers = { run: runProvider, list: async () => [await connections.get(row.id)] };
  const done = Promise.withResolvers();
  const workspace = createWorkspace({ dataDir, providers, store: createSessionStore(dataDir),
    orchestrator: createOrchestrator({ providers }), publish(state) {
      const run = state.conversations[0]?.runs.at(-1);
      if (run?.finishedAt) done.resolve(run);
    } });
  t.after(async () => { await workspace.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  await workspace.refreshProviders();
  workspace.updateAccessSettings({ accessMode: 'full' });
  const id = workspace.createConversation().activeConversationId;
  const cwd = workspace.workbenchDirectory({ id });
  await fs.writeFile(path.join(cwd, 'notes.txt'), 'test notes');
  await workspace.sendMessage({ id, lead: { provider: row.id, model }, text: 'Read my notes and copy the outside fixture here.', autoDelegate: false });
  const run = await done.promise;
  assert.equal(run.status, 'completed', run.error);
  assert.equal(requests[0].model, model);
  assert.match(requests[0].instructions, /even without a project/);
  assert.equal(requests[0].tools.some(tool => tool.name === 'computer_start'), false);
  for (const [name] of steps) assert.equal(requests[0].tools.filter(tool => tool.name === name).length, 1);
  assert.match(requests[1].input.at(-1).output, /notes.txt/);
  assert.equal(requests[2].input.at(-1).output, 'test notes');
  assert.equal(requests[4].input.at(-1).output.trim(), 'external fixture');
  assert.equal((await fs.readFile(path.join(cwd, 'copied.txt'), 'utf8')).trim(), 'external fixture');
  assert.ok(run.events.some(e => e.type === 'command_activity' && e.status === 'succeeded'));
  assert.ok(run.events.some(e => e.type === 'workspace_file' && e.tool === 'read_text'));
});

test('OpenAI file tools coexist with PC Control and honor permission decisions and restricted turns', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-api-access-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const model = 'gpt-6.3-astra';
  const provider = 'api-fixture';
  const calls = [];
  const connections = {
    get: async () => ({ kind: 'openai', authenticated: true, models: [{ id: model, supportsImageInput: true }] }),
    run: async ({ mcp }) => {
      calls.push(mcp?.tools.map(t => t.name) ?? []);
      if (calls.length === 1) {
        await assert.rejects(mcp.execute('read_text', { path: '../outside.txt' }), /outside/);
        await assert.rejects(mcp.execute('run_command', { command: 'pwd', reason: 'Check location' }), /declined/);
      }
      return { text: 'Done' };
    },
  };
  const providers = createProviders({ dataDir: cwd, connections, computerControl: true, desktopDispatch: async () => {} });
  const approvals = [];
  const sessionInfo = { conversationId: 'chat', phase: 'direct', desktopAllowed: true };
  const input = { provider, model, cwd, prompt: 'Test', sessionInfo, approveAction: async action => { approvals.push(action); return false; } };
  await providers.run(input);
  await providers.run({ ...input, toolsDisabled: true });
  await providers.run({ ...input, sessionInfo: { ...sessionInfo, desktopPointerOnly: true } });
  await providers.run({ ...input, sessionInfo: { ...sessionInfo, phase: 'planning' } });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].kind, 'command');
  assert.ok(calls[0].includes('computer_start'));
  for (const tool of ['list_directory', 'read_text', 'run_command', 'download_youtube']) {
    assert.ok(calls[0].includes(tool));
    assert.ok(calls.slice(1).every(names => !names.includes(tool)));
  }
});

test('OpenAI continues long tool turns with steering, once-only execution and cumulative usage', async t => {
  let round;
  t.mock.method(global, 'fetch', async (_url, opts) => {
    const { input } = JSON.parse(opts.body);
    assert.equal(input.filter(item => item.type === 'function_call_output').length, round);
    const users = input.filter(item => item.role === 'user');
    assert.equal(users.length, round < 33 ? 1 : 2);
    if (round >= 33) assert.match(users[1].content, /new direction/);
    const output = round < 40 ? [{ type: 'function_call', name: 'inspect', call_id: 'item-' + round,
      arguments: JSON.stringify({ index: round }) }] : [];
    round++;
    return sse([
      ...(!output.length ? [{ type: 'response.output_text.delta', delta: 'Done' }] : []),
      { type: 'response.completed', response: { output, usage: { total_tokens: 2 } } },
    ]);
  });
  for (const desktop of [false, true]) {
    round = 0;
    const seen = [];
    const tools = [{ name: 'inspect' }];
    if (desktop) tools.push({ name: 'computer_start' });
    const result = await streamTurn({ kind: 'openai', baseUrl: 'https://example.com' }, {
      model: 'test', prompt: 'inspect', takePendingSteers: () => round === 33 ? ['new direction'] : [],
      mcp: { tools, execute(name, { index }) { seen.push(index); return 'ok'; } },
    });
    assert.equal(result.text, 'Done');
    assert.equal(result.usage.totalTokens, 82);
    assert.deepEqual(seen, Array.from({ length: 40 }, (_, i) => i));
  }
});

test('OpenAI only breaks consecutive tool failures and counts their usage once', async t => {
  let round = 0;
  t.mock.method(global, 'fetch', async () => {
    assert.ok(++round <= 16);
    return sse([{ type: 'response.completed', response: { usage: { total_tokens: 2 }, output: [
      { type: 'function_call', name: 'inspect', arguments: '{}', call_id: 'call-' + round },
    ] } }]);
  });
  await assert.rejects(streamTurn({ kind: 'openai', baseUrl: 'https://example.com' }, {
    model: 'test', prompt: 'inspect', mcp: { tools: [{ name: 'inspect' }], execute() {
      if (round === 8) return 'ok';
      throw new Error('lookup failed');
    } },
  }), { message: /in a row failed/, usage: { totalTokens: 32 } });
});

test('OpenAI screenshot tools require image support and return typed images only to capable models', async t => {
  let captures = 0;
  const mcp = { tools: [{ name: 'computer_screenshot', inputSchema: { type: 'object' } }],
    execute() { captures++; return { image: Buffer.from('example'), text: 'Frame' }; } };
  const results = [];
  t.mock.method(global, 'fetch', async (_url, opts) => {
    const last = JSON.parse(opts.body).input.at(-1);
    if (last.type !== 'function_call_output') return sse([{ type: 'response.completed', response: { output: [
      { type: 'function_call', name: 'computer_screenshot', arguments: '{}', call_id: 'capture' },
    ] } }]);
    results.push(last.output);
    return sse([{ type: 'response.output_text.delta', delta: 'Finished' }, { type: 'response.completed', response: {} }]);
  });
  for (const supportsDesktopImages of [false, true]) {
    await streamTurn({ kind: 'openai', baseUrl: 'https://example.com' }, { model: 'test', prompt: 'test', mcp, supportsDesktopImages });
  }
  assert.equal(captures, 1);
  assert.match(results[0], /cannot receive screenshots/);
  assert.equal(results[1][1].image_url, 'data:image/png;base64,ZXhhbXBsZQ==');
});

test('OpenAI never dispatches partial, repeated or invalid requests and can continue tool-only output', async t => {
  let executions = 0;
  const options = { model: 'gpt-6.3-astra', prompt: 'inspect', mcp: {
    tools: [{ name: 'inspect', inputSchema: { type: 'object' } }], execute() { executions++; return 'ok'; },
  } };
  const call = { type: 'function_call', call_id: 'one', name: 'inspect', arguments: '{}' };
  const replies = [
    [{ type: 'response.output_item.done', item: call }],
    [{ type: 'response.incomplete', response: { output: [call] } }],
    ...[{ ...call, call_id: 'bad', arguments: '[' }, { ...call, call_id: 'other', name: 'unknown' }, call, call]
      .map(item => [{ type: 'response.completed', response: { output: [item], usage: { total_tokens: 2 } } }]),
  ];
  t.mock.method(global, 'fetch', async () => sse(replies.shift()));
  const run = () => streamTurn({ kind: 'openai', baseUrl: 'https://example.com' }, options);
  await assert.rejects(run(), /before a completion/);
  await assert.rejects(run(), /incomplete/);
  assert.equal(executions, 0);
  await assert.rejects(run(), { message: /duplicate tool call/, usage: { totalTokens: 8 } });
  assert.equal(executions, 1);
});

async function openAIStore(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-api-'));
  t.after(() => fs.rm(dataDir, { recursive:true, force:true }));
  const encrypt = async s => Buffer.from(s).reverse();
  const decrypt = async b => Buffer.from(b).reverse().toString();
  const file = path.join(dataDir, 'provider-connections.json');
  const calls = [];
  t.mock.method(global, 'fetch', async (url, { headers }) => {
    calls.push([url, headers.Authorization]);
    if (headers.Authorization === 'Bearer rejected') return new Response(null, { status:401 });
    if (url.endsWith('/models')) return Response.json({ data:[{ id:'gpt-6.2-sol' }] });
    return sse([{type:'response.output_text.delta',delta:'OK'}, {type:'response.completed',response:{output:[]}}]);
  });
  return { file, calls, encrypt, decrypt, open: () => createConnections({ dataDir, encrypt, decrypt }) };
}

test('OpenAI reconnect keeps saved chat IDs across restart, rotation and a failed replacement', async t => {
  const { open, calls, file } = await openAIStore(t);
  const store = open();
  const input = { kind:'openai', apiKey:'original' };
  const [first, repeated] = await Promise.all([store.add(input), store.add(input)]);
  assert.equal(first.id, repeated.id);
  assert.equal((await store.list()).length, 1);
  const restarted = open();
  const verifiedConnection = await restarted.add({ ...input, connectionId:first.id, apiKey:'replacement' });
  assert.equal(verifiedConnection.id, first.id);
  const count = calls.length;
  assert.equal((await restarted.list({refresh:true, verifiedConnection}))[0].models[0].id, 'gpt-6.2-sol');
  assert.equal(calls.length, count);
  const before = await fs.readFile(file, 'utf8');
  await assert.rejects(restarted.add({ ...input, connectionId:first.id, apiKey:'rejected' }), /401/);
  assert.equal(await fs.readFile(file, 'utf8'), before);
  assert.ok(!before.includes('replacement'));
  const reply = await open().run({ provider:first.id, model:'gpt-6.2-sol', prompt:'Test' });
  assert.equal(reply.text, 'OK');
  assert.deepEqual(calls.at(-1), ['https://api.openai.com/v1/responses', 'Bearer replacement']);
});

test('old OpenAI duplicates share a catalog and both IDs work without merging separate keys', async t => {
  const { open, file, calls, decrypt, encrypt } = await openAIStore(t);
  const store = open();
  const input = { kind:'openai', apiKey:'one' };
  const first = await store.add(input);
  const second = await store.add({ ...input, apiKey:'two' });
  const data = JSON.parse(await fs.readFile(file, 'utf8'));
  const duplicate = { ...data.connections[0], id:'connection-old' };
  const secret = JSON.parse(await decrypt(Buffer.from(duplicate.sealed, 'base64')));
  duplicate.sealed = (await encrypt(JSON.stringify({ ...secret, id:duplicate.id }))).toString('base64');
  data.connections.push(duplicate);
  await fs.writeFile(file, JSON.stringify(data));
  const restarted = open();
  calls.length = 0;
  const rows = await restarted.list();
  assert.equal(calls.length, 2);
  assert.equal(rows[2].duplicateOf, first.id);
  assert.notEqual(rows[0].label, rows[1].label);
  await restarted.add({ ...input, connectionId:first.id, apiKey:'rotated' });
  for (const provider of [duplicate.id, first.id, second.id]) {
    await restarted.run({ provider, prompt:'Test' });
    assert.equal(calls.at(-1)[1], provider === second.id ? 'Bearer two' : 'Bearer rotated');
  }
  await restarted.remove(first.id);
  assert.deepEqual((await open().list()).map(row => row.id), [second.id]);
});

test('a locked OpenAI key can be repaired in place without accepting a broken storage round trip', async t => {
  const { open, file } = await openAIStore(t);
  const input = { kind:'openai', apiKey:'test' };
  const first = await open().add(input);
  const data = JSON.parse(await fs.readFile(file, 'utf8'));
  data.connections[0].sealed = 'invalid';
  await fs.writeFile(file, JSON.stringify(data));
  const store = open();
  assert.equal((await store.get(first.id)).authenticated, false);
  const broken = createConnections({ dataDir:path.dirname(file), encrypt:async () => Buffer.from('bad'), decrypt:async () => '' });
  await assert.rejects(broken.add({ ...input, connectionId:first.id }), /unlocked/);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), data);
  await store.add({ ...input, connectionId:first.id });
  assert.deepEqual((await open().list()).map(r => [r.id,r.authenticated]), [[first.id,true]]);
});

test('loopback setup verifies models, persists encrypted origin-bound credentials and supports remove', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(),'convoke-connections-'));
  t.after(() => fs.rm(dataDir,{recursive:true,force:true}));
  const server = http.createServer((req,res) => {
    if (req.headers.authorization !== 'Bearer example-secret') {res.writeHead(401).end(); return;}
    if (req.url === '/v1/models') { res.setHeader('content-type','application/json'); res.end(JSON.stringify({data:[{id:'chat'}]})); }
    else if (req.url === '/v1/chat/completions') {
      res.setHeader('content-type','text/event-stream');
      res.end('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: {"choices":[],"usage":{"total_tokens":4}}\n\ndata: [DONE]\n\n');
    } else res.writeHead(404).end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/v1';
  const opts = {dataDir, encrypt:async s=>Buffer.from(s).reverse(), decrypt:async b=>Buffer.from(b).reverse().toString()};
  const store = createConnections(opts);
  await assert.rejects(store.add({kind:'compatible',baseUrl:url,apiKey:'wrong'}),/401/);
  assert.deepEqual(await store.list(),[]);
  const input = {kind:'compatible',baseUrl:url,apiKey:'example-secret'};
  const [a,b] = await Promise.all([store.add(input),store.add(input)]);
  const file = path.join(dataDir,'provider-connections.json');
  const raw = await fs.readFile(file,'utf8');
  assert.ok(!raw.includes(input.apiKey));
  assert.ok(!JSON.stringify(a).includes(input.apiKey));
  const restarted = createConnections(opts);
  assert.equal((await restarted.list()).length,2);
  assert.deepEqual(await restarted.run({provider:a.id,prompt:'ask'}),{text:'hello',usage:{totalTokens:4}});
  await assert.rejects(restarted.run({provider:a.id,prompt:'ask',model:'fake'}), /unavailable/);
  await assert.rejects(restarted.run({provider:a.id,prompt:'ask',reasoningMode:'high'}), /reasoning/);
  const saved = JSON.parse(raw);
  saved.connections.find(r=>r.id===a.id).baseUrl += '/different';
  await fs.writeFile(file, JSON.stringify(saved));
  assert.match((await restarted.list({refresh:true})).find(r=>r.id===a.id).message,/unlocked/);
  await Promise.all([restarted.remove(a.id),restarted.remove(b.id)]);
  assert.equal((await restarted.list()).length,0);
});

test('rejects insecure or credential-bearing endpoints, cloud spoofing and redirects', async t => {
  for (const value of ['http://host/v1','https://key@host/v1','https://host/v1?api-key=foo','file:///tmp']) {
    assert.throws(()=>endpoint('compatible',value));
  }
  assert.throws(()=>endpoint('azure','https://resource.openai.azure.com.other.net/openai/v1'));
  assert.throws(()=>endpoint('openai','https://example.org/v1'));
  const mock = t.mock.method(global,'fetch',async (_url,opts)=>{
    assert.equal(opts.redirect,'manual');
    return new Response('',{status:307,headers:{location:'https://other.net'}});
  });
  await assert.rejects(discover({kind:'openai',baseUrl:'https://api.openai.com/v1',apiKey:'k'}),/Redirects/);
  assert.equal(mock.mock.callCount(),1);
});

test('OpenAI API prices the served model, cache lifetimes and tier separately from reported costs', async t => {
  t.mock.method(global, 'fetch', async () => sse([
    { type: 'response.output_text.delta', delta: 'Done' },
    { type: 'response.completed', response: { model: 'gpt-6.3-astra', service_tier: 'priority', usage: {
      input_tokens: 272000, output_tokens: 1000, input_tokens_details: {
        cached_tokens: 200000, cache_write_tokens: 2000, cache_write_tokens_details: { ttl_12h_tokens: 1000, ttl_30m_tokens: 1000 },
      },
    } } },
  ]));
  const { usage } = await streamTurn({ kind: 'openai', baseUrl: 'https://example.com', apiKey: 'test' },
    { model: 'gpt-6.2-sol', prompt: 'test' });
  assert.equal(usage.estimatedCostUsd, 1.42);
  assert.equal(usage.cacheCreationInputTokens, 2000);
  assert.equal(usage.reportedCostUsd, undefined);
});

test('native protocols stream text across split UTF-8 and CRLF and preserve usage',async t=>{
  const cases = [
    ['openai','responses','authorization',[
      {type:'response.output_text.delta',delta:'é✅'}, {type:'response.completed',response:{usage:{input_tokens:5,output_tokens:3,total_tokens:8}}},
    ],{inputTokens:5,outputTokens:3,totalTokens:8}],
    ['anthropic','messages','x-api-key',[
      {type:'message_start',message:{usage:{input_tokens:2,cache_read_input_tokens:3}}},
      {type:'content_block_delta',delta:{type:'thinking_delta',thinking:'private'}},
      {type:'content_block_delta',delta:{type:'text_delta',text:'é✅'}},{type:'message_delta',usage:{output_tokens:3}},{type:'message_stop'},
    ],{inputTokens:5,cachedInputTokens:3,outputTokens:3,totalTokens:8}],
    ['gemini','models/chat:streamGenerateContent?alt=sse','x-goog-api-key',[
      {candidates:[{content:{parts:[{thought:true,text:'private'},{text:'é✅'}]},finishReason:'STOP'}],
        usageMetadata:{promptTokenCount:5,candidatesTokenCount:2,thoughtsTokenCount:1,totalTokenCount:8}},
    ],{inputTokens:5,outputTokens:3,reasoningTokens:1,totalTokens:8}],
    ['cohere','v2/chat','authorization',[
      {type:'content-delta',delta:{message:{content:{text:'é✅'}}}},{type:'message-end',delta:{usage:{tokens:{input_tokens:5,output_tokens:3}}}},
    ],{inputTokens:5,outputTokens:3,totalTokens:8}],
  ];
  for (const [kind, route, header, records, expected] of cases) {
    const mock=t.mock.method(global,'fetch',async (url,opts)=>{
      assert.equal(url,'https://example.com/'+route);
      assert.ok(new Headers(opts.headers).get(header));
      return sse(records);
    });
    const events=[];
    const result=await streamTurn({kind,baseUrl:'https://example.com',apiKey:'k'}, {model:'chat',prompt:'hi',onEvent:e=>events.push(e)});
    assert.deepEqual(result,{text:'é✅',usage:expected});
    assert.ok(!JSON.stringify(events).includes('private'));
    mock.mock.restore();
  }
});

test('catalog pagination, account verification, stream truncation and genuine zero balances',async t=>{
  const requests=[];
  const mock=t.mock.method(global,'fetch',async url=>{
    requests.push(url);
    if (url.endsWith('/key')) return Response.json({data:{limit_remaining:0}});
    if (url.includes('pageToken=')) return Response.json({models:[{name:'models/gemini-next',supportedGenerationMethods:['generateContent']}]});
    if (url.includes('pageSize=')) return Response.json({models:[{name:'models/embed',supportedGenerationMethods:['embedContent']}],nextPageToken:'a/b'});
    if (url.endsWith('/models')) return Response.json({data:[{id:'alpha'}]});
    return sse([{choices:[{delta:{content:'partial'}}]}]);
  });
  const conn={kind:'gemini',baseUrl:'https://example.com',apiKey:'secret'};
  assert.deepEqual((await discover(conn)).map(m=>m.id),['gemini-next']);
  assert.ok(requests.at(-1).endsWith('pageToken=a%2Fb'));
  conn.kind='openrouter';
  await discover(conn);
  assert.ok(requests.some(u=>u.endsWith('/key')));
  assert.equal((await accountUsage(conn)).balance.remaining,0);
  assert.equal((await accountUsage(conn)).balance.kind,'key-limit');
  await assert.rejects(streamTurn(conn,{model:'alpha',prompt:'ask'}),/completion event/);
  mock.mock.restore();
});

test('Gemini ACP uses an isolated home and deny-all policy, verifies live models, sends literal chat and collects usage',async t=>{
  const {discoverGemini,runGemini}=require('./gemini-connection');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'convoke-gemini-test-'));
  const originalPath=process.env.CONVOKE_GEMINI_PATH, originalHome=process.env.GEMINI_CLI_HOME;
  t.after(async ()=>{
    if (originalPath===undefined) delete process.env.CONVOKE_GEMINI_PATH; else process.env.CONVOKE_GEMINI_PATH=originalPath;
    if (originalHome===undefined) delete process.env.GEMINI_CLI_HOME; else process.env.GEMINI_CLI_HOME=originalHome;
    await fs.rm(dir,{recursive:true,force:true});
  });
  await fs.mkdir(path.join(dir,'.gemini'));
  await fs.writeFile(path.join(dir,'.gemini','oauth_creds.json'),'{}');
  const script=path.join(dir,'gemini.js');
  await fs.writeFile(script,`
const fs=require('node:fs'),path=require('node:path'),rl=require('node:readline');
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
const policy=process.argv[process.argv.indexOf('--admin-policy')+1];
if (!fs.readFileSync(policy,'utf8').includes('toolName = "*"') || !fs.readFileSync(policy,'utf8').includes('decision = "deny"')) process.exit(2);
const settings=JSON.parse(fs.readFileSync(path.join(process.env.GEMINI_CLI_HOME,'.gemini','settings.json'),'utf8'));
if (settings.hooksConfig.enabled || !settings.tools.core[0].startsWith('convoke-no-tools-') ||
    process.cwd()===path.dirname(path.dirname(process.env.GOOGLE_APPLICATION_CREDENTIALS))) process.exit(3);
rl.createInterface({input:process.stdin}).on('line',line=>{
  const m=JSON.parse(line);let result;
  if (m.method==='initialize') result={protocolVersion:1,agentInfo:{version:'0.71.1'}};
  if (m.method==='session/new') result={sessionId:'fixture',models:{currentModelId:'default-model',availableModels:[{modelId:'default-model',name:'Model'}]}};
  if (m.method==='session/prompt') {
    if (m.params.prompt[0].text.startsWith('/')) process.exit(4);
    send({method:'session/update',params:{sessionId:'fixture',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'answer'}}}});
    result={stopReason:'end_turn',usage:{inputTokens:2,outputTokens:3,totalTokens:5}};
  }
  if (result) send({jsonrpc:'2.0',id:m.id,result});
});`);
  await fs.chmod(script, 0o700);
  process.env.CONVOKE_GEMINI_PATH=script;
  process.env.GEMINI_CLI_HOME=dir;
  assert.equal((await discoverGemini()).models[0].id,'default-model');
  assert.deepEqual(await runGemini({model:'default-model',prompt:'/init'}),{text:'answer',usage:{inputTokens:2,outputTokens:3,totalTokens:5}});
});

test('Antigravity connects through ACP, switches models and declines native tool requests', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-antigravity-test-'));
  const previous = process.env.CONVOKE_ANTIGRAVITY_PATH;
  t.after(async () => {
    if (previous === undefined) delete process.env.CONVOKE_ANTIGRAVITY_PATH;
    else process.env.CONVOKE_ANTIGRAVITY_PATH = previous;
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const script = path.join(dataDir, 'agy.js');
  await fs.writeFile(script, `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
assert.deepEqual(process.argv.slice(2), ['acp', '--agent', 'convoke-chat', '--include-default-customizations=false']);
assert.equal(process.env.HOME, process.env.USERPROFILE);
assert.notEqual(process.cwd(), process.env.HOME);
const settings = JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'settings.json')));
assert(settings.permissions.deny.includes('command(*)'));
assert.match(fs.readFileSync(path.join(process.env.HOME, '.gemini', 'config', 'agents', 'convoke-chat.md'), 'utf8'), /inheritMcp: false/);
let selected = 'gemini-flash';
let pending;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  const reply = result => send({ id: request.id, result });
  if (request.method === 'initialize') {
    assert.deepEqual(request.params.clientCapabilities, {});
    reply({ protocolVersion: 1 });
  } else if (request.method === 'session/new') {
    assert.equal(request.params.cwd, process.cwd());
    assert.deepEqual(request.params.mcpServers, []);
    assert.deepEqual(request.params._meta.agy.enabledTools, ['send_message']);
    reply({ sessionId: 'current', configOptions: [{ id: 'model', category: 'model', type: 'select',
      currentValue: selected, options: [{ group: 'Gemini', options: [
        { value: 'gemini-flash', name: 'Flash' }, { value: 'gemini-pro', name: 'Pro' },
      ] }] }] });
  } else if (request.method === 'session/set_config_option') {
    assert.equal(request.params.configId, 'model');
    selected = request.params.value;
    reply({});
  } else if (request.method === 'session/prompt') {
    assert.equal(selected, 'gemini-pro');
    assert.match(request.params.prompt[0].text, /^Convoke chat message/);
    pending = request.id;
    send({ id: 'permission', method: 'session/request_permission', params: { sessionId: 'current' } });
  } else if (request.id === 'permission') {
    assert.equal(request.result.outcome.outcome, 'cancelled');
    send({ method: 'session/update', params: { sessionId: 'other', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ignore' },
    } } });
    send({ method: 'session/update', params: { sessionId: 'current', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP reply' },
    } } });
    send({ id: pending, result: { stopReason: 'end_turn' } });
  }
});
`, { mode: 0o700 });
  process.env.CONVOKE_ANTIGRAVITY_PATH = path.join(dataDir, 'missing');
  const connections = createConnections({ dataDir });
  const kind = 'antigravity-cli';
  assert.equal(connections.catalog().find(option => option.kind === kind).authMode, 'cli');
  await assert.rejects(connections.add({ kind }), /Install Google Antigravity CLI/);
  process.env.CONVOKE_ANTIGRAVITY_PATH = script;
  const provider = await connections.add({ kind });
  assert.deepEqual(provider.models.map(model => model.id), ['gemini-flash', 'gemini-pro']);
  assert.equal((await connections.add({ kind })).id, provider.id);
  const events = [];
  assert.deepEqual(await connections.run({ provider: provider.id, model: 'gemini-pro', prompt: '/help',
    onEvent: event => events.push(event) }), { text: 'ACP reply', usage: {} });
  assert.deepEqual(events, [{ type: 'text_delta', text: 'ACP reply' }]);
});
