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

function sse(records) {
  const text = records.map(value => 'data: ' + (typeof value === 'string' ? value : JSON.stringify(value)) + '\r\n\r\n').join('');
  const buf = Buffer.from(text);
  return new Response(new ReadableStream({start(c) {
    for (let i=0; i<buf.length; i+=3) c.enqueue(buf.subarray(i,i+3));
    c.close();
  }}));
}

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
