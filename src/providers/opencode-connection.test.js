const test = require('node:test');
const assert = require('node:assert/strict');
const {openCodeError} = require('./opencode-connection');
const {detectUsageLimit} = require('../usage-limit');
test('OpenCode unwraps a quota error and forwards its retry time',()=>{
  const now = Date.now();
  const err = openCodeError(502,{status:429,reason:'rate_limit',message:'Free usage limit reached. private',retryAfterMs:4462000},now);
  assert.match(err.message,/free usage limit reached.*Try again after/);
  assert.doesNotMatch(err.message,/private|login/);
  assert.deepEqual(detectUsageLimit(err,null,now),{resetAt:new Date(now+4462000).toISOString()});
  assert.match(openCodeError(502,{status:401}).message,/login/);
  assert.doesNotMatch(openCodeError(502,null).message,/login/);
});
test('native session declines requests and waits for completion',async()=>{
  const {waitForReply}=require('./opencode-connection');
  let finish;
  const pending=new Promise(resolve=>{finish=resolve});
  const keepAlive=setTimeout(finish,3000);
  const actions=[];
  try{
    await waitForReply(async (path,body)=>{
      if(path.endsWith('/wait'))return pending;
      if(path.endsWith('/permission'))return {data:[{id:'ask1'}]};
      actions.push([path,body.decision]);
      finish();
    },'/api/session/ses_test','ses_test');
    assert.deepEqual(actions,[['/api/session/ses_test/permission/ask1/reply','reject']]);
  }finally{clearTimeout(keepAlive)}
});

test('session usage counts cache and reasoning once, replacing provisional estimates', () => {
  const {sessionUsage} = require('./opencode-connection');
  const answer = {type:'assistant',content:[{text:'12345678'}]};
  assert.deepEqual(sessionUsage([answer],40), {estimatedTokens:12});
  answer.tokens = {input:90,output:50,reasoning:20,cache:{read:60,write:5}};
  assert.deepEqual(sessionUsage([answer,{type:'user'},answer],40),{
    inputTokens:310,outputTokens:140,totalTokens:450,reasoningTokens:40,cachedInputTokens:120,cacheCreationInputTokens:10,
  });
  assert.deepEqual(sessionUsage([{...answer,tokens:{input:NaN,output:-2}}],40),{estimatedTokens:12});
});

test('a stale permission reply refreshes the queue without abandoning or resending the turn', async()=>{
  const {waitForReply}=require('./opencode-connection');
  let finish, polls=0, waits=0;
  const pending = new Promise(resolve=>{finish=resolve});
  const keepAlive = setTimeout(finish,4000);
  const actions=[];
  try {
    await waitForReply(async (path,body)=>{
      if(path.endsWith('/wait')){waits++;return pending;}
      if(path.endsWith('/permission'))return {data:++polls===1?[{id:'expired'},{id:'stale'}]:[{id:'current'}]};
      actions.push([path.split('/').at(-2),body.decision]);
      if(path.includes('/expired/'))throw Object.assign(new Error('not found'),{httpStatus:404});
      finish();
    },'/api/session/ses_test','ses_test');
    assert.equal(waits,1);
    assert.deepEqual(actions,[['expired','reject'],['current','reject']]);
  }finally{clearTimeout(keepAlive)}
});

test('persistent permission failures are bounded and unrelated errors still surface',async()=>{
  const {waitForReply}=require('./opencode-connection');
  for(const status of [404,403]){
    const keepAlive=setTimeout(()=>{},4000);
    let attempts=0;
    try{
      await assert.rejects(waitForReply(async(path)=>{
        if(path.endsWith('/wait'))return new Promise(()=>{});
        if(path.endsWith('/permission'))return {data:[{id:'same'}]};
        attempts++;
        throw Object.assign(new Error('denied'),{httpStatus:status});
      },'/api/session/ses_test','ses_test'),status===404?/pending tool permission/:/denied/);
      assert.equal(attempts,status===404?2:1);
    }finally{clearTimeout(keepAlive)}
  }
});

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createConnections } = require('./connections');
const freeAI = require('./freeai');

test('FreeAI uses the official catalog only and keeps supported text routes and exact nested IDs', async t => {
  const apiKey = 'fai_' + 'j'.repeat(32);
  let status = 200;
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(url, 'https://www.freeai.com/api/v1/models');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer ' + apiKey);
    assert.equal(options.redirect, 'manual');
    return Response.json({ data:[
      { id:'team/coder:free', name:'Coder', context_length:98304, free:true },
      { id:'team/coder:free', name:'Coder', context_length:98304, free:true },
      { id:'auto/coding:free', name:'Auto Coding' },
      { id:'@cf/org/model-2.1' }, { id:'auto/toolcall:free' }, { id:'special', name:'Toolcall' },
      { id:'auto/chat:free' }, { id:'auto/reasoning:free' }, { id:'model-with-toolcall-1' },
      { id:'not-free', free:false }, { id:'disabled', available:false }, { id:'image-only', output_modalities:['image'] },
      { id:'unavailable', status:'retired' }, { id:'../alias' }, { id:'{env:TOKEN}' }, { id:apiKey },
    ] }, { status });
  });
  const result = await freeAI.models(apiKey);
  assert.deepEqual(result.map(m => m.id), ['freeai/auto/coding:free', 'freeai/team/coder:free',
    'freeai/@cf/org/model-2.1', 'freeai/auto/chat:free', 'freeai/auto/reasoning:free', 'freeai/model-with-toolcall-1']);
  assert.equal(result[0].contextWindow, 128000);
  assert.deepEqual(result[4].reasoningModes.map(mode=>mode.id), ['low','medium','high']);
  assert.equal(result[1].contextWindow, 98304);
  assert.equal(result[1].label, 'Coder');
  status = 307;
  await assert.rejects(freeAI.models(apiKey), /Redirects are disabled/);
});

test('FreeAI imports a valid helper token only on request and ignores linked token folders', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-freeai-test-'));
  const dir = path.join(home, '.freeai-connect');
  const oldKey = process.env.FREEAI_API_KEY;
  delete process.env.FREEAI_API_KEY;
  t.after(async () => {
    if (oldKey !== undefined) process.env.FREEAI_API_KEY = oldKey;
    await fs.rm(home, {recursive:true,force:true});
  });
  await fs.mkdir(dir, { mode:0o700 });
  const apiKey = 'fai_' + 's'.repeat(32);
  await fs.writeFile(path.join(dir,'token'), apiKey + '\n', { mode:0o600 });
  assert.equal(await freeAI.resolveToken('', home), apiKey);
  await assert.rejects(freeAI.resolveToken('wrong', home), /Enter a FreeAI token/);
  await fs.rename(dir, dir + '-saved');
  await fs.symlink(dir + '-saved', dir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(freeAI.resolveToken('', home), /No usable FreeAI token/);
});

test('OpenCode can add, refresh, rotate and detach FreeAI without losing the native connection or writing its key in plain text', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-opencode-'));
  const oldPath = process.env.CONVOKE_OPENCODE_PATH;
  const oldKey = process.env.FREEAI_API_KEY;
  const token = 'fai_' + 'a'.repeat(32);
  const second = 'fai_' + 'b'.repeat(32);
  process.env.CONVOKE_OPENCODE_PATH = process.execPath;
  delete process.env.FREEAI_API_KEY;
  t.after(async () => {
    if (oldPath === undefined) delete process.env.CONVOKE_OPENCODE_PATH;
    else process.env.CONVOKE_OPENCODE_PATH = oldPath;
    if (oldKey === undefined) delete process.env.FREEAI_API_KEY;
    else process.env.FREEAI_API_KEY = oldKey;
    await fs.rm(dataDir, {recursive:true,force:true});
  });
  let env, workspace, lastKey, rejected = false, hasNative = true, warm = false;
  const native = {id:'native', providerID:'manual', name:'Manual'};
  t.mock.method(require('node:child_process'), 'spawn', (_file,_args,options) => {
    env = options.env;
    workspace = options.cwd;
    const child = Object.assign(new EventEmitter(), { stdin:new PassThrough(), stdout:new PassThrough() });
    child.stdin.once('finish', () => child.emit('close'));
    setImmediate(() => child.stdout.end('{"url":"http://127.0.0.1:4231"}\n'));
    return child;
  });
  const id = 'org/next:free';
  t.mock.method(global, 'fetch', async (url, options) => {
    if (url === freeAI.baseUrl + '/models') {
      lastKey = options.headers.Authorization;
      return rejected ? Response.json({error:token}, {status:401}) : Response.json({data:[{id}]});
    }
    const target = new URL(url);
    assert.equal(target.origin, 'http://127.0.0.1:4231');
    const body = options.body && JSON.parse(options.body);
    switch (target.pathname) {
      case '/openapi.json': return Response.json({ paths: {
        '/generate':{post:{operationId:'experimental.generate.text'}},
        '/plugins':{get:{operationId:'plugin.list'}},
        '/providers':{get:{operationId:'integration.list'}},
        '/models':{get:{operationId:'model.list'}},
        '/sessions':{post:{operationId:'session.create'}},
      }});
      case '/plugins': return Response.json({data:[{id:'loaded'}]});
      case '/providers': return Response.json({data:[{id:'manual',connections:[{type:'credential'}]}]});
      case '/models': {
        if (!env.FREEAI_API_KEY) return Response.json({data:hasNative?[native]:[]});
        if (!warm) { warm=true; return Response.json({data:[]}); }
        assert.equal(env.FREEAI_API_KEY, token);
        assert.equal(env.HOME, workspace);
        const config = await fs.readFile(path.join(workspace,'opencode','opencode.json'), 'utf8');
        assert.ok(!config.includes(token));
        const route = JSON.parse(config).providers.freeai;
        assert.equal(route.settings.baseURL, freeAI.baseUrl);
        assert.deepEqual(Object.keys(route.models), [id]);
        return Response.json({data:[{id, modelID:id, providerID:'freeai', package:route.package, settings:route.settings}]});
      }
      case '/sessions':
        assert.deepEqual(body.model, {id,providerID:'freeai'});
        assert.equal(body.permissions[0].effect, 'deny');
        return Response.json({data:{id:'ses_test'}});
      case '/sessions/ses_test/prompt':
      case '/sessions/ses_test':
      case '/api/experimental/session/ses_test/wait': return new Response(null,{status:204});
      case '/sessions/ses_test/message': return Response.json({data:[{type:'assistant',content:[{type:'text',text:'managed'}]}]});
      case '/generate':
        assert.equal(env.FREEAI_API_KEY, undefined);
        assert.deepEqual(body.model, {id:'native',providerID:'manual'});
        return Response.json({data:{text:'ordinary'}});
      default: throw new Error('Unexpected call ' + target.pathname);
    }
  });
  const setup = () => createConnections({ dataDir, encrypt:s=>Buffer.from(s).reverse(), decrypt:b=>b.reverse().toString() });
  let connections = setup();
  const kind = 'opencode-cli';
  const initial = await connections.add({kind});
  const managed = await connections.add({kind,freeai:true,apiKey:token});
  assert.equal(managed.id, initial.id);
  assert.deepEqual(managed.models.map(m=>m.id), ['manual/native','freeai/'+id]);
  assert.equal(managed.models[0].isDefault, true);
  const raw = () => fs.readFile(path.join(dataDir, 'provider-connections.json'), 'utf8');
  assert.ok(!(await raw()).includes(token) && !JSON.stringify(managed).includes(token));
  assert.equal((await connections.add({kind})).freeai.connected, true);
  connections = setup();
  const turn = model => connections.run({ provider:managed.id, model, prompt:'sample' });
  assert.equal((await turn('freeai/'+id)).text, 'managed');
  await assert.rejects(fs.stat(workspace), {code:'ENOENT'});
  assert.equal((await turn('manual/native')).text, 'ordinary');
  rejected = true;
  await assert.rejects(connections.add({kind,freeai:true,apiKey:second}), /401/);
  const [partial] = await connections.list({refresh:true});
  assert.equal(lastKey, 'Bearer ' + token);
  assert.equal(partial.authenticated, true);
  assert.match(partial.freeai.message,/401/);
  assert.ok(!JSON.stringify(partial).includes(token));
  rejected = false;
  process.env.FREEAI_API_KEY = second;
  assert.equal(connections.catalog().find(c=>c.kind === kind).freeaiTokenAvailable,true);
  assert.equal((await connections.add({kind,freeai:true})).id, initial.id);
  assert.equal((await turn('manual/native')).text, 'ordinary');
  delete process.env.FREEAI_API_KEY;
  assert.equal(lastKey,'Bearer ' + second);
  const remaining = await connections.add({kind,freeai:false});
  assert.deepEqual(remaining.models.map(m=>m.id), ['manual/native']);
  assert.ok(!remaining.freeai && !(await raw()).includes('sealed'));
  hasNative = false;
  const alone = await connections.add({kind,freeai:true,apiKey:token});
  assert.equal(alone.models[0].id,'freeai/'+id);
  assert.equal(alone.models[0].isDefault,true);
  assert.equal((await connections.add({kind,freeai:false})).authenticated,false);
});
