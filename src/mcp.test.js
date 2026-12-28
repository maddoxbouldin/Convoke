'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { normalizeMcpServers, appendMcpServer, createMcpService, testMcpServer } = require('./mcp');
const { createActionApprovals } = require('./action-approvals');
const { createPreferences } = require('./preferences');
const { createProviders } = require('./providers');
const { runWithMcpText } = require('./providers/mcp-text');
const { withWebSearch } = require('./providers/web-search');

const fixture = { id: 'fixture', name: 'Fixture', transport: 'stdio', command: process.execPath, args: [], enabled: true };
function rpc(message) {
  switch (message.method) {
    case 'initialize': return { protocolVersion: message.params.protocolVersion, serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {} } };
    case 'tools/list': return { tools: [{ name: 'echo', description: 'Echo the given text.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] };
    case 'tools/call': return { content: [{ type: 'text', text: message.params.arguments.text }] };
  }
}

test('invalid configuration and credentials in HTTP URLs are rejected', () => {
  assert.throws(() => normalizeMcpServers([fixture, fixture]), /distinct/);
  assert.throws(() => normalizeMcpServers([{ ...fixture, transport: 'http', url: 'https://u:p@host/' }]), /credentials/);
  assert.throws(() => normalizeMcpServers([{ ...fixture, transport: 'http', url: 'http://remote.test', bearerTokenEnv: 'TOKEN' }]), /HTTPS/);
});

test('skill tools read only enabled IDs and deliver full instructions through hosted and linked text calls', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-skill-tools-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const preferences = createPreferences({ dataDir });
  const skill = { id: 'review-draft', name: 'Review Draft', description: 'Check wording', body: 'Review structure.\n\nUse the draft rubric.' };
  preferences.saveSkill(skill);
  const mcp = createMcpService({ getServers: () => [], listConvokeExtensions: preferences.listConvokeExtensions, readConvokeSkill: preferences.readConvokeSkill });
  const approveAction = () => assert.fail('Reading an enabled skill should not request action approval.');
  assert.equal(await mcp.forTurn({ toolsDisabled: true, approveAction }), null);
  const toolTurn = await mcp.forTurn({ approveAction });
  t.after(() => toolTurn.close());
  const available = JSON.parse(await toolTurn.execute('list_convoke_extensions', {}));
  assert.equal(available.entries[0].description, skill.description);
  assert.equal(available.entries[0].body, undefined);
  await assert.rejects(toolTurn.execute('list_convoke_extensions', { offset: -1 }), /nextOffset/);
  await assert.rejects(toolTurn.execute('read_convoke_skill', { id: skill.id, path: 'another/file' }), /exact ID/);
  await assert.rejects(toolTurn.execute('read_convoke_skill', { id: '../preferences.json' }), /exact skill ID/);
  const aborted = AbortSignal.abort();
  await assert.rejects(toolTurn.execute('read_convoke_skill', { id: skill.id }, aborted), { name: 'AbortError' });

  const prompt = 'Review the draft.';
  const instructions = preferences.promptInstructions(prompt);
  const read = '[[CONVOKE_MCP]]\n' + JSON.stringify({ name: 'read_convoke_skill', input: { id: skill.id } });
  for (const [kind, nativeSession] of [['compatible', undefined], ['openai', undefined], ['gemini-cli', {}], ['gemini-cli', { id: 'native-fixture' }]]) {
    const calls = [];
    const providers = createProviders({ dataDir, mcp, connections: {
      get: async () => ({ kind, nativeSessions: kind === 'gemini-cli', authenticated: true, models: [{ id: 'fixture' }] }),
      async run(options) {
        calls.push(options);
        if (kind === 'openai') {
          assert.ok(options.mcp.tools.some(tool => tool.name === 'read_convoke_skill'));
          const result = await options.mcp.execute('read_convoke_skill', { id: skill.id }, options.signal);
          assert.ok(result.endsWith(skill.body));
          return { text: 'Draft reviewed.' };
        }
        if (options.nativeSession) options.onEvent({ type: 'native_session', sessionId: 'native-fixture' });
        return { text: calls.length === 1 ? read : 'Draft reviewed.' };
      },
    } });
    const response = await providers.run({ provider: 'fixture', model: 'fixture', approveAction,
      prompt: nativeSession ? prompt : instructions + '\n\n' + prompt,
      ...(nativeSession && { nativeSession: { ...nativeSession, instructions } }) });
    assert.equal(response.text, 'Draft reviewed.');
    const start = calls[0].nativeSession?.instructions || calls[0].prompt;
    assert.match(start, /Check wording/);
    assert.doesNotMatch(start, /Use the draft rubric/);
    if (kind === 'openai') continue;
    assert.match(start, /read_convoke_skill/);
    assert.match(calls[1].prompt, /Review structure\.\\n\\nUse the draft rubric\./);
    if (nativeSession) {
      assert.equal(calls[0].prompt, prompt);
      assert.equal(calls[1].nativeSession.id, 'native-fixture');
    }
  }
  preferences.saveSkill({ ...skill, enabled: false });
  assert.deepEqual(JSON.parse(await toolTurn.execute('list_convoke_extensions', {})).entries, []);
  await assert.rejects(toolTurn.execute('read_convoke_skill', { id: skill.id }), /disabled/);
});

test('adding an MCP server prompts in Ask and Auto and preserves concurrent settings changes', async t => {
  let servers = [];
  const service = createMcpService({ getServers: () => servers, addServer: server => { servers = appendMcpServer(servers, server); } });
  assert.equal(await service.forTurn({}), null);
  assert.equal(await service.forTurn({ toolsDisabled: true, approveAction: () => true }), null);
  const signal = AbortSignal.timeout(5000);
  const run = { id: 'r', status: 'running', events: [], agents: [{ id: 'lead', events: [] }] };
  let accessMode = 'ask';
  let pending = Promise.withResolvers();
  const approvals = createActionApprovals({ change: () => { if (approvals.pending().length) pending.resolve(approvals.pending()[0]); } });
  const turn = await service.forTurn({ signal, approveAction: (action, callSignal) => approvals.request({
    conversationId: 'chat', run, agent: run.agents[0], accessMode, action, signal: callSignal,
  }) });
  t.after(() => turn.close());
  assert.ok(turn.tools.some(tool => tool.name === 'add_mcp_server'));
  const input = { name: ' Weather ', transport: 'http', url: 'https://weather.invalid', bearerTokenEnv: 'WEATHER_TOKEN' };
  const declined = turn.execute('add_mcp_server', input);
  const first = await pending.promise;
  assert.match(first.details, /https:\/\/weather\.invalid\//);
  assert.match(first.details, /WEATHER_TOKEN/);
  assert.equal(first.rememberScope, undefined);
  approvals.decide({ conversationId: 'chat', id: first.id, decision: 'deny' });
  await assert.rejects(declined, /declined/);
  assert.deepEqual(servers, []);

  accessMode = 'auto';
  pending = Promise.withResolvers();
  const added = turn.execute('add_mcp_server', input);
  const second = await pending.promise;
  servers.push(fixture); // Another Settings edit while approval is pending.
  approvals.decide({ conversationId: 'chat', id: second.id, decision: 'allow' });
  const result = JSON.parse(await added);
  assert.equal(servers.length, 2);
  assert.deepEqual(servers[1], { id: result.server, name: 'Weather', transport: 'http', enabled: true,
    url: 'https://weather.invalid/', bearerTokenEnv: 'WEATHER_TOKEN' });
  await assert.rejects(turn.execute('add_mcp_server', input), /already exists/);
  await assert.rejects(turn.execute('add_mcp_server', { ...input, name: 'Alias' }), /already configured/);

  const actions = [];
  const later = await service.forTurn({ approveAction: action => { actions.push(action); return false; } });
  t.after(() => later.close());
  assert.ok(later.tools.find(tool => tool.name === 'list_mcp_tools').description.includes(result.server));
  await assert.rejects(later.execute('list_mcp_tools', { server: result.server }), /declined/);
  assert.equal(actions[0].kind, 'mcp');
});

test('Full Access saves an MCP server without a prompt or connection', async t => {
  let servers = [];
  const service = createMcpService({ getServers: () => servers, addServer: server => { servers = appendMcpServer(servers, server); } });
  const run = { id: 'r', status: 'running', events: [], agents: [{ id: 'lead', events: [] }] };
  const approvals = createActionApprovals({ change() {} });
  const turn = await service.forTurn({ approveAction: (action, signal) => approvals.request({
    conversationId: 'chat', run, agent: run.agents[0], accessMode: 'full', action, signal,
  }) });
  t.after(() => turn.close());
  const input = { name: 'Fixture', transport: 'stdio', command: 'unavailable-fixture.exe' };
  const result = JSON.parse(await turn.execute('add_mcp_server', input));
  assert.deepEqual(servers, [{ ...input, id: result.server, enabled: true, args: [], envVars: [] }]);
  assert.deepEqual(approvals.pending(), []);
  assert.deepEqual(run.approvals.map(({ status, decidedBy }) => [status, decidedBy]), [['approved', 'policy']]);
});

test('agent plugin installation uses approval and the existing preferences importer', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-plugin-tool-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'research');
  const skill = path.join(source, 'skills', 'notes');
  await fs.mkdir(skill, { recursive: true });
  await fs.writeFile(path.join(skill, 'SKILL.md'), 'Use these notes.');
  await fs.writeFile(path.join(source, '.mcp.json'), JSON.stringify({ helper: { command: 'unavailable-plugin-fixture.exe' } }));
  const preferences = createPreferences({ dataDir: path.join(root, 'profile') });
  const service = createMcpService({ getServers: () => preferences.get().mcpServers,
    importPlugin: folder => preferences.importPlugin(folder).at(-1) });
  assert.equal(await service.forTurn({}), null);
  assert.equal(await service.forTurn({ toolsDisabled: true, approveAction: () => true }), null);

  const run = { id: 'r', status: 'running', events: [], agents: [{ id: 'lead', events: [] }] };
  const pending = Promise.withResolvers();
  const approvals = createActionApprovals({ change: () => { if (approvals.pending().length) pending.resolve(approvals.pending()[0]); } });
  let accessMode = 'auto';
  const turn = await service.forTurn({ signal: AbortSignal.timeout(5000), approveAction: (action, signal) => approvals.request({
    conversationId: 'chat', run, agent: run.agents[0], accessMode, action, signal,
  }) });
  t.after(() => turn.close());
  assert.deepEqual(turn.tools.map(tool => tool.name), ['install_plugin']);
  await assert.rejects(turn.execute('install_plugin', { path: 'research' }), /absolute path/);
  await assert.rejects(turn.execute('install_plugin', { path: source, enabled: true }), /absolute path/);
  assert.equal(run.approvals, undefined);

  const input = { path: source };
  const denied = turn.execute('install_plugin', input);
  const request = await pending.promise;
  assert.equal(request.kind, 'plugin_installation');
  assert.ok(request.details.includes(source));
  approvals.decide({ conversationId: 'chat', id: request.id, decision: 'deny' });
  await assert.rejects(denied, /declined/);
  assert.deepEqual(preferences.listPlugins(), []);

  accessMode = 'full';
  assert.deepEqual(JSON.parse(await turn.execute('install_plugin', input)), {
    plugin: 'research', name: 'research', skills: ['notes'], mcpServers: ['research--helper'],
  });
  assert.deepEqual(approvals.pending(), []);
  assert.equal(preferences.listSkills()[0].enabled, true);
  assert.equal(preferences.get().mcpServers[0].enabled, false);
  await assert.rejects(turn.execute('install_plugin', input), /already exists/);
  assert.equal(preferences.listPlugins().length, 1);
});

test('registration validates only supported fields, checks for concurrent duplicates and honors cancellation', async () => {
  let servers = [];
  let saves = 0;
  const actions = [];
  const service = createMcpService({ getServers: () => servers, addServer: server => {
    servers = appendMcpServer(servers, server);
    saves++;
  } });
  const input = { name: 'Fixture', transport: 'stdio', command: 'unavailable-fixture.exe', args: ['--stdio'], envVars: ['TEST_TOKEN'] };
  let decide = () => false;
  const turn = await service.forTurn({ approveAction: action => { actions.push(action); return decide(); } });
  try {
    for (const extra of [{ id: 'existing' }, { env: { TOKEN: 'value' } }, { url: 'http://example.org' }, { args: ['argument\u202esecret'] }]) {
      await assert.rejects(turn.execute('add_mcp_server', { ...input, ...extra }));
    }
    await assert.rejects(turn.execute('add_mcp_server', { name: 'Fixture', transport: 'http', url: 'https://user:pass@example.org/' }));
    assert.equal(actions.length, 0);
    decide = () => { servers = appendMcpServer(servers, { ...input, id: 'competitor', enabled: false }); return true; };
    await assert.rejects(turn.execute('add_mcp_server', input), /already exists/);
    assert.equal(saves, 0);
    assert.equal(servers[0].id, 'competitor');

    servers = [];
    const cancel = new AbortController();
    decide = () => { cancel.abort(); return true; };
    await assert.rejects(turn.execute('add_mcp_server', input, cancel.signal), { name: 'AbortError' });
    assert.equal(saves, 0);
    decide = () => true;
    const saved = JSON.parse(await turn.execute('add_mcp_server', input));
    assert.equal(saves, 1);
    assert.equal(servers[0].command, input.command);
    assert.equal(actions.at(-1).requireUser, true);
    assert.equal(actions.at(-1).autoEligible, false);
    decide = () => false;
    await assert.rejects(turn.execute('list_mcp_tools', { server: saved.server }), /declined/);
    assert.equal(actions.at(-1).kind, 'mcp');
    assert.equal(actions.at(-1).autoEligible, false);
  } finally { await turn.close(); }
});

test('built-in web search checks access and exact query before any network traffic', async () => {
  const denied = [];
  let requests = 0;
  const options = { accessMode: 'ask', approveAction: action => { denied.push(action); return false; },
    fetchImpl: () => { requests++; throw new Error('Unexpected network traffic'); } };
  assert.equal(withWebSearch(null, { ...options, toolsDisabled: true }), null);
  assert.equal(withWebSearch(null, { ...options, approveAction: undefined }), null);
  for (const accessMode of ['ask', 'auto']) {
    const tool = withWebSearch(null, { ...options, accessMode });
    await assert.rejects(tool.execute('search_web', { query: ' public query ' }), /declined/);
    assert.equal(denied.at(-1).details, 'Search provider: Exa (mcp.exa.ai)\nQuery: public query');
    assert.equal(denied.at(-1).autoEligible, false);
    await assert.rejects(tool.execute('search_web', { query: 'query\nspoof' }), /one-line/);
  }
  const controller = new AbortController();
  const canceled = withWebSearch(null, { ...options, approveAction: () => { controller.abort(); return true; } });
  await assert.rejects(canceled.execute('search_web', { query: 'cancel me' }, controller.signal), { name: 'AbortError' });
  assert.equal(denied.length, 2);
  assert.equal(requests, 0);
});

test('web search returns bounded source excerpts through the text protocol and records activity', async () => {
  const events = [];
  const calls = [];
  const raw = ['Title: Electron docs\nURL: https://electronjs.org/\nPublished: N/A\nHighlights:\n' + 'a'.repeat(3000),
    'Title: Unsafe URL\nURL: javascript:alert(1)', 'Title: Duplicate\nURL: https://electronjs.org/',
    'Title: Credential URL\nURL: https://user:password@example.com/',
    'Title: Second source\nURL: https://example.com/doc\nHighlights:\nAnother document'].join('\n\n---\n\n');
  const fetchImpl = async (url, options) => {
    assert.equal(new URL(url).hostname, 'mcp.exa.ai');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    if (options.method === 'GET') return new Response(null, { status: 405 });
    const msg = JSON.parse(options.body);
    if (msg.id === undefined) return new Response(null, { status: 202 });
    let result = rpc(msg);
    if (msg.method === 'tools/call') {
      calls.push(msg.params);
      result = { content: [{ type: 'text', text: raw }] };
    }
    return Response.json({ jsonrpc: '2.0', id: msg.id, result });
  };
  const custom = { tools: [{ name: 'external' }], execute: () => 'Configured MCP result' };
  const tool = withWebSearch(custom, { accessMode: 'full', fetchImpl, onEvent: event => events.push(event) });
  assert.equal(await tool.execute('external', {}), 'Configured MCP result');
  const prompts = [];
  const result = await runWithMcpText({ prompt: 'Look up Electron', mcp: tool, onEvent: () => {},
    run: async prompt => {
      prompts.push(prompt);
      return { text: prompts.length === 1 ? '[[CONVOKE_MCP]]\n{"name":"search_web","input":{"query":"Electron documentation"}}' : 'Found the docs.' };
    } });
  assert.equal(result.text, 'Found the docs.');
  assert.match(prompts[1], /Another document/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'web_search_exa');
  assert.equal(calls[0].arguments.query, 'Electron documentation');
  assert.deepEqual(events.map(e => e.status), ['running', 'succeeded']);
  assert.equal(events[0].searchId, events[1].searchId);
  assert.deepEqual(events[1].sources.map(s => s.url), ['https://electronjs.org/', 'https://example.com/doc']);
  assert.equal(events[1].sources[0].snippet.length, 1800);
});

test('rate-limited searches emit a terminal failure and do not return fabricated sources', async () => {
  const events = [];
  const tool = withWebSearch(null, { accessMode: 'full', onEvent: event => events.push(event),
    fetchImpl: async () => new Response('Rate limited', { status: 429 }) });
  await assert.rejects(tool.execute('search_web', { query: 'official documentation' }), /rate limit/);
  assert.deepEqual(events.map(event => event.status), ['running', 'failed']);
  assert.equal(events[1].sources, undefined);
});

test('stdio test lists tools; discovery and each invocation require an approval', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-mcp-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls');
  const script = path.join(dir, 'server.cjs');
  await fs.writeFile(script, [
    "'use strict';",
    rpc.toString(),
    "const fs = require('node:fs');",
    "require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
    "const message = JSON.parse(line); fs.appendFileSync(process.argv[2],message.method+'\\n');",
    "if (message.id !== undefined) console.log(JSON.stringify({jsonrpc:'2.0',id:message.id,result:rpc(message)})); });",
  ].join('\n'));
  const server = { ...fixture, args: [script, log] };
  assert.deepEqual(await testMcpServer(server, { cwd: dir }), { name: 'Fixture', toolCount: 1, tools: ['echo'] });
  await fs.unlink(log);
  let configs = [];
  const service = createMcpService({ getServers: () => configs, addServer: proposed => { configs = appendMcpServer(configs, proposed); } });
  assert.equal(await service.forTurn({}), null);
  assert.equal(await service.forTurn({ toolsDisabled: true, approveAction: () => true }), null);
  let allow = true;
  const approvals = [];
  const turn = await service.forTurn({ cwd: dir, approveAction: action => { approvals.push(action); return allow; } });
  try {
    const registered = JSON.parse(await turn.execute('add_mcp_server', { name: server.name, transport: server.transport,
      command: server.command, args: server.args }));
    assert.equal(approvals.shift().kind, 'mcp_registration');
    await assert.rejects(fs.stat(log), { code: 'ENOENT' });
    allow = false;
    const input = { server: registered.server, tool: 'echo', arguments: { text: 'hello' } };
    await assert.rejects(turn.execute('call_mcp_tool', input), /declined/);
    await assert.rejects(fs.stat(log), { code: 'ENOENT' });
    allow = true;
    assert.equal(JSON.parse(await turn.execute('list_mcp_tools', {server: registered.server}))[0].name, 'echo');
    assert.match(await turn.execute('call_mcp_tool', input), /hello/);
    configs = [{ ...configs[0], enabled: false }];
    await assert.rejects(turn.execute('call_mcp_tool', input), /changed/);
    assert.ok(approvals.every(a => a.kind === 'mcp' && a.autoEligible === false));
    assert.match(approvals[0].details, /"text": "hello"/);
    const methods = (await fs.readFile(log, 'utf8')).trim().split(/\r?\n/);
    assert.deepEqual(methods, ['initialize','notifications/initialized','tools/list','tools/call']);
  } finally { await turn.close(); }
});

test('Streamable HTTP sends bearer auth, handles SSE responses and terminates the session', async t => {
  const received = [];
  const app = http.createServer(async (req, res) => {
    received.push({ method: req.method, session: req.headers['mcp-session-id'], token: req.headers.authorization });
    if (req.method === 'DELETE') { res.writeHead(200); return res.end(); }
    if (req.method === 'GET') { res.writeHead(405); return res.end(); }
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const msg = JSON.parse(Buffer.concat(parts).toString());
    if (msg.id === undefined) { res.writeHead(202); return res.end(); }
    const body = JSON.stringify({ jsonrpc:'2.0', id:msg.id, result:rpc(msg) });
    if (msg.method === 'initialize') { res.writeHead(200, {'Content-Type':'application/json','mcp-session-id':'mock-session'}); return res.end(body); }
    res.writeHead(200, { 'Content-Type':'text/event-stream' });
    res.end('event: message\ndata: ' + body + '\n\n');
  });
  app.listen(0,'127.0.0.1');
  await once(app,'listening');
  t.after(() => new Promise(resolve => app.close(resolve)));
  process.env.CONVOKE_MCP_TEST_TOKEN = 'fixture-only';
  t.after(() => { delete process.env.CONVOKE_MCP_TEST_TOKEN; });
  const server = { ...fixture, transport:'http', url:'http://127.0.0.1:' + app.address().port + '/mcp', bearerTokenEnv:'CONVOKE_MCP_TEST_TOKEN' };
  const info = await testMcpServer(server);
  assert.deepEqual(info.tools, ['echo']);
  assert.ok(received.every(r => r.token === 'Bearer fixture-only'));
  assert.ok(received.slice(1).every(r => r.session === 'mock-session'));
  assert.equal(received.at(-1).method, 'DELETE');
});

test('text adapters suppress fragmented tool requests, deliver the actual result and sum usage', async () => {
  const events = [], prompts = [], calls = [];
  const mcp = { tools:[{name:'list_mcp_tools'}], execute: async (name,input) => { calls.push({name,input}); return 'Verified fixture tool'; } };
  const result = await runWithMcpText({ prompt:'Find a tool', mcp, onEvent: e => events.push(e),
    run: async (prompt, send) => {
      prompts.push(prompt);
      const chunks = prompts.length === 1 ? ['\n[[CON','VOKE_MCP]]\n','{"name":"list_mcp_tools","input":{"server":"fixture"}}'] : ['Verified ', 'answer'];
      for (const text of chunks) send({type:'text_delta',text});
      return {text:chunks.join(''), usage:{totalTokens:7}};
    } });
  assert.equal(calls[0].input.server,'fixture');
  assert.match(prompts[1], /Verified fixture tool/);
  assert.equal(result.text,'Verified answer');
  assert.equal(result.usage.totalTokens,14);
  assert.equal(events.map(e => e.text).join(''),'Verified answer');
});

test('native Codex and Claude bridges advertise the host tools and route calls back into Convoke', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-mcp-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const script = path.join(dir,'mock-cli.cjs');
  function fakeCli() {
    const args = process.argv.slice(2);
    const emit = data => console.log(JSON.stringify(data));
    if (args.includes('auth')) { emit({loggedIn:true,authMethod:'claude.ai'}); return; }
    const threadId = 't1';
    const request = {server:'fixture',tool:'echo',arguments:{text:'answer'}};
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const msg = JSON.parse(line);
      if (args.includes('app-server')) {
        const reply = result => emit({id:msg.id,result});
        if (msg.method === 'initialize') reply({});
        if (msg.method === 'account/read') reply({account:{type:'chatgpt'}});
        if (msg.method === 'config/read') reply({config:{mcp_servers:{}}});
        if (msg.method === 'thread/start') {
          if (!msg.params.dynamicTools.some(tool => tool.name === 'call_mcp_tool')) throw Error('Tool missing');
          if (!msg.params.developerInstructions.includes('Use the frameId from the screenshot.')) throw Error('Missing PC Control instructions');
          reply({thread:{id:threadId,ephemeral:true}});
        }
        if (msg.method === 'turn/start') {
          reply({});
          const commentary = { id: 'progress', type: 'agentMessage', phase: 'commentary' };
          emit({method:'item/started',params:{threadId,item:commentary}});
          emit({method:'item/agentMessage/delta',params:{threadId,itemId:commentary.id,delta:'Checking '}});
          emit({method:'item/agentMessage/delta',params:{threadId,itemId:commentary.id,delta:'the fixture.'}});
          emit({method:'item/completed',params:{threadId,item:{...commentary,text:'Checking the fixture.'}}});
          emit({id:42,method:'item/tool/call',params:{threadId,tool:'call_mcp_tool',arguments:request}});
        }
        if (msg.id === 42 && msg.result) {
          if (msg.result.contentItems[0].text !== 'Fixture result') throw Error('Text tool result missing');
          emit({id:43,method:'item/tool/call',params:{threadId,tool:'computer_screenshot',arguments:{}}});
        }
        if (msg.id === 43 && msg.result) {
          const [frame, image] = msg.result.contentItems;
          if (frame.type !== 'inputText' || frame.text !== 'Frame 17' || image.type !== 'inputImage' || image.imageUrl !== 'data:image/png;base64,cG5n') throw Error('Wrong screenshot result');
          emit({method:'item/completed',params:{threadId,item:{id:'message',type:'agentMessage',text:'Fixture result'}}});
          emit({method:'turn/completed',params:{threadId,turn:{status:'completed'}}});
        }
      } else {
        const control = (id,message) => emit({type:'control_request',request_id:id,request:{subtype:'mcp_message',server_name:'convoke',message}});
        if (msg.type === 'control_request' && msg.request.subtype === 'initialize') {
          const value = key => args[args.indexOf(key) + 1];
          if (!args.includes('--safe-mode') || !args.includes('--restricted') || !args.includes('--strict-mcp-config') ||
              value('--permission-mode') !== 'dontAsk' || value('--tools') !== 'Read,Glob,Grep,TaskCreate,TaskUpdate,TaskGet,TaskList,TodoWrite' ||
              JSON.parse(value('--mcp-config')).mcpServers.convoke.type !== 'sdk' ||
              !value('--allowedTools').split(',').includes('mcp__convoke__computer_screenshot') ||
              value('--append-system-prompt') !== 'Use the frameId from the screenshot.') throw Error('Incorrect managed screenshot tool configuration');
          emit({type:'control_response',response:{subtype:'success',request_id:msg.request_id,response:{models:[{value:'haiku',resolvedModel:'claude-haiku-5-5'}]}}});
        }
        if (msg.type === 'user') control('list',{id:1,method:'tools/list'});
        if (msg.response?.request_id === 'list') {
          if (!msg.response.response.mcp_response.result.tools.some(t => t.name === 'call_mcp_tool')) throw Error('Tool missing');
          if (!msg.response.response.mcp_response.result.tools.find(t => t.name === 'computer_screenshot')?._meta?.['anthropic/alwaysLoad']) throw Error('Screenshot deferred');
          control('call',{id:2,method:'tools/call',params:{name:'call_mcp_tool',arguments:request}});
        }
        if (msg.response?.request_id === 'call') {
          if (msg.response.response.mcp_response.result.content[0].text !== 'Fixture result') throw Error('Text tool result missing');
          control('frame',{id:3,method:'tools/call',params:{name:'computer_screenshot',arguments:{}}});
        }
        if (msg.response?.request_id === 'frame') {
          const reply = msg.response.response.mcp_response;
          if (reply.id !== 3 || reply.jsonrpc !== '2.0' || msg.response.subtype !== 'success') throw Error('Image reply sent to a different call');
          const [frame, image] = reply.result.content;
          if (frame.type !== 'text' || frame.text !== 'Frame 17' || image.type !== 'image' || image.mimeType !== 'image/png' || image.data !== 'cG5n') throw Error('Wrong screenshot result');
          emit({type:'result',subtype:'success',result:'Fixture result'});
        }
      }
    });
  }
  await fs.writeFile(script,'(' + fakeCli.toString() + ')();');
  for (const [name, model] of [['claude','claude-haiku-5-5'],['codex','codex-model']]) {
    const received = [];
    const events = [];
    const result = await require('./providers/' + name).run({file:process.execPath,prefix:[script]}, {
      model, prompt:'Use echo', cwd:dir, privateCwd:dir, accessMode:'ask', signal:AbortSignal.timeout(4000), onEvent:event => events.push(event),
      mcp:{computerInstructions:'Use the frameId from the screenshot.',tools:['call_mcp_tool','computer_screenshot'].map(name => ({type:'function',name,description:'Call',inputSchema:{type:'object'}})), execute:async (...args) => {
        received.push(args);
        return args[0] === 'computer_screenshot' ? {image:Buffer.from('png'), mimeType:'image/png', text:'Frame 17'} : 'Fixture result';
      }},
    });
    assert.equal(result.text, 'Fixture result');
    if (name === 'codex') {
      assert.deepEqual(events.filter(event => event.type.startsWith('assistant_commentary')), [
        {type:'assistant_commentary_delta',sectionId:'progress',text:'Checking '},
        {type:'assistant_commentary_delta',sectionId:'progress',text:'the fixture.'},
      ]);
      assert.equal(events.filter(event => event.type === 'text_delta').map(event => event.text).join(''), 'Fixture result');
    }
    assert.equal(received[0][0],'call_mcp_tool');
    assert.deepEqual(received[0][1],{server:'fixture',tool:'echo',arguments:{text:'answer'}});
    assert.ok(received[0][2] instanceof AbortSignal);
  }
});

test('shared text bridge handles commentary, inline JSON and split markers across session types', async () => {
  for (const native of [false, true]) {
    const calls = [], visible = [];
    const mcp = { tools: [{name:'list_mcp_tools'}, {name:'call_mcp_tool'}], execute: async (name,input) => {
      calls.push([name,input]);
      return name === 'list_mcp_tools' ? 'list_roblox_studios' : 'fixture-place';
    } };
    let count = 0;
    const result = await runWithMcpText({ native, prompt:'List my studios', mcp, onEvent:e=>visible.push(e.text),
      run: async (prompt, send, image, instructions) => {
        const marker = (instructions || prompt).match(/\[\[CONVOKE_MCP_[a-f0-9]+\]\]/)[0];
        count++;
        if (count === 2) assert.match(prompt, /list_roblox_studios/);
        if (count === 3) assert.match(prompt, /fixture-place/);
        const text = count === 1 ? 'I will check.\r\n\r\n' + marker + ' {"name":"list_mcp_tools","input":{"server":"demo"}}'
          : count === 2 ? marker + '\n{"name":"call_mcp_tool","input":{"server":"demo","tool":"list_roblox_studios","arguments":{}}}'
          : 'Found [fixture-place].';
        for (const ch of text) send({type:'text_delta',text:ch});
        return { text };
      } });
    assert.equal(result.text,'Found [fixture-place].');
    assert.equal(visible.join(''),'I will check.\r\n\r\nFound [fixture-place].');
    assert.deepEqual(calls.map(([name])=>name),['list_mcp_tools','call_mcp_tool']);
  }
});

test('ambiguous markers get a bounded correction without execution or leaking JSON', async () => {
  const sample = 'Checking.\n[[CONVOKE_MCP]] {"name":"example","input":{}}';
  const mcp = { tools:[{name:'example'}], execute:()=>assert.fail('unexpected call') };
  const visible = [];
  let calls = 0;
  await assert.rejects(runWithMcpText({prompt:'demo', mcp, onEvent:e=>visible.push(e.text), run:async(prompt,send)=>{
    if (++calls > 1) assert.match(prompt,/No tool ran/);
    send({type:'text_delta',text:sample});
    return {text:sample};
  }}), /could not format/);
  assert.equal(calls,3);
  assert.doesNotMatch(visible.join(''), /CONVOKE|example/);
  const example = '~~~json\n' + sample + '\n~~~';
  const result = await runWithMcpText({prompt:'demo',mcp,onEvent:()=>{},run:async()=>({text:example})});
  assert.equal(result.text,example);
});

test('text providers continue long tool turns and still stop when cancelled', async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    let calls = 0;
    const turn = runWithMcpText({ prompt: 'inspect', signal: controller.signal, onEvent() {},
      mcp: { tools: [{ name: 'inspect' }], execute() {
        if (++calls === 35 && cancel) controller.abort();
        return 'ok';
      } },
      run: async () => ({ text: calls < 40 ? '[[CONVOKE_MCP]]\n{"name":"inspect","input":{}}' : 'Done',
        usage: { totalTokens: 2 } }),
    });
    if (cancel) await assert.rejects(turn, { name: 'AbortError' });
    else assert.deepEqual(await turn, { text: 'Done', usage: { totalTokens: 82 } });
    assert.equal(calls, cancel ? 35 : 40);
  }
});

test('text providers stop a loop of redundant tool directory requests', async () => {
  let runs = 0;
  await assert.rejects(runWithMcpText({ prompt: 'list', onEvent() {},
    mcp: { tools: [{ name: 'list_mcp_tools' }], execute: () => 'already found' },
    run: async () => ({ text: ++runs < 10 ? '[[CONVOKE_MCP]]\n{"name":"list_mcp_tools","input":{}}' : 'Done',
      usage: { totalTokens: 2 } }),
  }), { message: /no progress/, usage: { totalTokens: 18 } });
});

test('a model repeating the same tool lookup sees the existing result without rerunning it', async () => {
  let calls = 0, turns = 0;
  const result = await runWithMcpText({prompt:'Which tools?',onEvent:()=>{},mcp:{
    tools:[{name:'list_mcp_tools'}],execute:async()=>{calls++;return 'fixture_action';}
  },run:async prompt=>{
    if (++turns < 3) return {text:'[[CONVOKE_MCP]]\n{"name":"list_mcp_tools","input":{"server":"demo"}}'};
    assert.match(prompt,/fixture_action/);
    assert.match(prompt,/Already listed/);
    return {text:'fixture_action'};
  }});
  assert.equal(result.text,'fixture_action');
  assert.equal(calls,1);
});

test('usage snapshots accumulate across tool continuations without counting provisional estimates twice', async () => {
  let calls = 0;
  const updates = [];
  const result = await runWithMcpText({prompt:'check', onEvent:e=>{if(e.type==='usage')updates.push(e.usage)},
    mcp:{tools:[{name:'lookup'}],execute:async()=> 'found'},
    run:async(prompt,send)=>{
      calls++;
      send({type:'usage',usage:{estimatedTokens:3}});
      const usage = {totalTokens:10*calls};
      send({type:'usage',usage});
      return {text:calls===1?'[[CONVOKE_MCP]]\n{"name":"lookup","input":{}}':'found',usage};
    }
  });
  assert.deepEqual(updates,[{estimatedTokens:3},{totalTokens:10},{totalTokens:10,estimatedTokens:3},{totalTokens:30}]);
  assert.deepEqual(result.usage,{totalTokens:30});
});
