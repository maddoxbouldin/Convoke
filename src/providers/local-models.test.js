'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { createLocalModels } = require('./local-models');
const { estimateFit } = require('./local-hardware');
const { parseFamily, parseDetails } = require('./local-catalog');
const { localKeys } = require('./lmstudio-inventory');
const { workerLaunchToolName, withWorkerLaunchTool } = require('./worker-launch-tool');
const GiB = 1024 ** 3;
const hardware = async () => ({ gpus: [{ name: 'Fixture GPU', bytes: 8*GiB, free: 7*GiB }], ram: 32*GiB, freeRam: 20*GiB });

async function fixture(t, handle, options = {}) {
  const server = http.createServer(async (req, res) => {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    handle(req, res, payload ? JSON.parse(payload) : {});
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const localFetch = (url, init) => {
    const u = new URL(url);
    assert.equal(u.hostname,'127.0.0.1');
    assert.equal(init.redirect,'error');
    return fetch('http://127.0.0.1:' + server.address().port + '/' + u.port + u.pathname,init);
  };
  return createLocalModels({ localFetch, hardware, lmInventory:async()=>new Set(['real','fixture']),
    catalogFetch: async () => { throw Error('offline'); }, ...options });
}
const json = (res, value) => { res.setHeader('Content-Type','application/json'); res.end(JSON.stringify(value)); };

test('local catalogs hide non-chat models by metadata and restore them on refresh', async t => {
  let supported = false;
  const service = await fixture(t, (req,res,body) => {
    if (req.url === '/11434/api/tags') return json(res,{models:[{name:'opaque'},{name:'chat'}]});
    if (req.url === '/11434/api/show') return json(res,{capabilities:[supported || body.model === 'chat' ? 'completion' : 'embedding']});
    if (req.url === '/8000/v1/models') return json(res,{data:[{id:'hidden',supports_streaming:false},{id:'chat'}]});
    res.writeHead(404).end();
  });
  const rows = await service.list();
  for (const row of [rows[0],rows[3]]) assert.deepEqual(row.models.map(m => [m.id,m.isDefault]), [['chat',true]]);
  await assert.rejects(service.run({provider:'ollama',model:'opaque',prompt:'test'}), /unavailable/);
  supported = true;
  assert.equal((await service.list({refresh:true}))[0].models.length, 2);
});

test('local reasoning controls use Ollama thinking values and compatible server efforts', async t => {
  const sent = [];
  const service = await fixture(t, (req, res, body) => {
    if (req.url === '/11434/api/tags') return json(res, { models: [{ name:'named' }, { name:'toggle' }] });
    if (req.url === '/11434/api/show') return json(res, { thinking: { values: body.model === 'named' ? ['low','high'] : [false,true] } });
    if (req.url === '/8000/v1/models') return json(res, { data:[{ id:'local', supported_reasoning_efforts:['medium','high'] }] });
    if (req.url === '/11434/api/chat') { sent.push(body.think); return res.end('{"message":{"content":"OK"},"done":true}\n'); }
    if (req.url === '/8000/v1/chat/completions') {
      sent.push(body.reasoning_effort);
      return res.end('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }
    res.writeHead(503).end();
  });
  const rows = await service.list();
  assert.deepEqual(rows[0].models.map(m => m.reasoningModes.map(mode => mode.id)), [['low','high'],['off','on']]);
  for (const [provider,model,reasoningMode] of [['ollama','named','high'],['ollama','toggle','off'],['vllm','local','medium']]) {
    await service.run({ provider, model, reasoningMode, prompt:'test' });
  }
  assert.deepEqual(sent, ['high',false,'medium']);
});

test('Ollama can dispatch more tracked workers than its general tool-call budget', async () => {
  const assignments = Array.from({ length: 14 }, (_, index) => ({ label: `Reviewer ${index}`, provider: 'claude',
    model: 'opus', instructions: `Review fixture ${index}.` }));
  const dispatched = [];
  const mcp = withWorkerLaunchTool(undefined, async assignment => {
    dispatched.push(assignment);
    return { status: 'completed' };
  });
  const service = createLocalModels({ localFetch: async (url, options) => {
    const route = new URL(url).pathname;
    if (route === '/api/tags') return Response.json({ models: [{ name: 'fixture' }] });
    assert.equal(route, '/api/chat');
    const { messages } = JSON.parse(options.body);
    const completed = messages.filter(message => message.role === 'tool');
    if (completed.length) {
      assert.equal(completed.length, assignments.length);
      return Response.json({ done: true, message: { content: 'All reviewed.' } });
    }
    return Response.json({ done: true, message: { tool_calls: assignments.map(assignment => ({
      type: 'function', function: { name: workerLaunchToolName, arguments: assignment },
    })) } });
  } });
  const result = await service.run({ provider: 'ollama', model: 'fixture', prompt: 'Review the fixtures.', mcp });
  assert.equal(result.text, 'All reviewed.');
  assert.deepEqual(dispatched, assignments);
});

test('Hub search admits public chat GGUFs with an Ollama manifest and verifies pulls locally', async t => {
  const repo = 'Example/Fixture-GGUF';
  const id = 'hf.co/' + repo + ':Q4_K_M';
  const metadata = { id: repo, private: false, gated: false, gguf: { chat_template: 'template', architecture: 'llama' } };
  let offline = false;
  const catalogFetch = async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (offline) throw Error('offline');
    const u = new URL(url);
    assert.equal(u.origin, 'https://huggingface.co');
    if (u.pathname === '/api/models') {
      assert.equal(u.searchParams.get('search'), 'Fixture');
      return Response.json([metadata, { ...metadata, id: 'Example/Private', private: true },
        { ...metadata, id: 'Example/Gated', gated: 'auto' }, { ...metadata, id: 'Example/NoTemplate', gguf: {} },
        { ...metadata, id: '../invalid' }, { ...metadata, id: 'Example/Sharded' }]);
    }
    if (u.pathname.startsWith('/v2/Example/Sharded/manifests/')) return new Response(null, { status: 400 });
    assert.equal(u.pathname, '/v2/' + repo + '/manifests/Q4_K_M');
    return Response.json({ layers: [{ mediaType: 'application/vnd.ollama.image.model', size: 123456 }] });
  };
  const s = await fixture(t, (req, res, body) => {
    if (req.url.endsWith('/api/tags')) return json(res, { models: [{ name: id.toLowerCase() }] });
    assert.equal(req.url, '/11434/api/pull');
    assert.equal(body.model, id);
    res.end('{"status":"success"}');
  }, { catalogFetch });
  await assert.rejects(s.pull({ id }), /catalog/);
  const result = await s.browse({ source: 'huggingface', query: 'Fixture' });
  assert.deepEqual(result.models.map(m => m.id), [id]);
  assert.equal(result.models[0].bytes, 123456);
  await assert.rejects(s.pull({ id: 'hf.co/Example/Sharded:Q4_K_M' }), /catalog/);
  assert.deepEqual(await s.pull({ id }), { id: id.toLowerCase() });
  offline = true;
  const fallback = await s.browse({ source: 'huggingface', query: 'Fixture' });
  assert.match(fallback.source, /Offline/);
  assert.deepEqual(fallback.models.map(m => m.id), [id]);
});

test('Hub search accepts pasted model references and verifies available quantizations', async () => {
  const repo = 'Example/Vision-GGUF';
  const metadata = { id: repo, private: false, gated: false, pipeline_tag: 'image-text-to-text',
    gguf: { chat_template: 'template', architecture: 'qwen' } };
  const requested = [];
  const service = createLocalModels({ hardware, catalogFetch: async url => {
    const u = new URL(url);
    requested.push(u.pathname);
    if (u.pathname === '/api/models') return Response.json([metadata]);
    if (u.pathname === '/api/models/' + repo) return Response.json(metadata);
    if (u.pathname === '/api/models/Example/Private') return new Response(null, { status: 401 });
    if (u.pathname === '/v2/' + repo + '/manifests/latest' || u.pathname === '/v2/' + repo + '/manifests/IQ3_M') {
      return Response.json({ layers: [
        { mediaType: 'application/vnd.ollama.image.model', size: 1000 },
        { mediaType: 'application/vnd.ollama.image.projector', size: 500 }
      ] });
    }
    return new Response(null, { status: 400 });
  } });

  const browse = query => service.browse({ source: 'huggingface', query });
  const result = await browse('Vision');
  assert.deepEqual(requested, ['/api/models', '/v2/' + repo + '/manifests/Q4_K_M', '/v2/' + repo + '/manifests/latest']);
  assert.equal(result.models[0].id, 'hf.co/' + repo + ':latest');
  assert.equal(result.models[0].quantization, 'Hub default');
  assert.equal(result.models[0].input, 'Text, Image');
  assert.equal(result.models[0].bytes, 1500);

  requested.length = 0;
  const explicit = await browse('hf.co/' + repo + ':iq3_m');
  assert.deepEqual(requested, ['/api/models/' + repo, '/v2/' + repo + '/manifests/IQ3_M']);
  assert.equal(explicit.models[0].id, 'hf.co/' + repo + ':IQ3_M');
  assert.equal((await browse('https://huggingface.co/' + repo + '?foo=bar')).models[0].id, result.models[0].id);
  assert.deepEqual((await browse('https://huggingface.co/Example/Private')).models, []);
  assert.deepEqual((await browse('hf.co/' + repo + ':nonexistent')).models, []);
});

test('installed inventory excludes cloud aliases, embedding models and unsupported endpoints', async t => {
  const s = await fixture(t,(req,res) => {
    if (req.url === '/11434/api/tags') return json(res,{ models: [
      { name:'chat:4b' }, { name:'some:cloud' }, { name:'looks-local',remote_host:'https://ollama.com' }, { name:'nomic-embed-text' }] });
    if (req.url === '/1234/api/v1/models') return json(res,{models:[{type:'llm',key:'real',display_name:'Real model'},{type:'embedding',key:'other'}]});
    if (req.url === '/8080/v1/models') return json(res,{data:[{id:'served.gguf'}]});
    res.writeHead(503).end();
  });
  const [ollama,lm,cpp,vllm] = await s.list();
  assert.deepEqual(ollama.models.map(m=>m.id),['chat:4b']);
  assert.equal(lm.models[0].label,'Real model');
  assert.deepEqual(lm.models.map(m=>m.id),['real']);
  assert.equal(cpp.models[0].id,'served.gguf');
  assert.equal(vllm.authenticated,false);
  assert.deepEqual(vllm.models,[]);
  await assert.rejects(s.run({provider:'ollama',model:'looks-local',prompt:'hello'}),/unavailable/);
});

test('runtime metadata distinguishes installed image-capable and text-only models', async t => {
  const service = await fixture(t, (req, res, body) => {
    if (req.url === '/1234/api/v1/models') return json(res, { models: [{ key: 'real', type: 'llm', capabilities: { vision: false } }] });
    assert.equal(req.url, '/11434/api/show');
    return json(res, { capabilities: body.model === 'vision' ? ['completion', 'vision'] : ['completion'] });
  });
  assert.equal((await service.get('lmstudio')).models[0].supportsImageInput, false);
  assert.equal(await service.supportsImageInput('ollama', 'vision'), true);
  assert.equal(await service.supportsImageInput('ollama', 'text'), false);
});

test('native and compatible LM Studio inventories hide remote LM Link keys and ambiguous aliases', async t => {
  const link = {deviceIdentifier:'here',peers:[{deviceIdentifier:'elsewhere',loadedModels:['shadowed']}]};
  const rows = [
    {modelKey:'local',deviceIdentifier:'here'}, {modelKey:'other-local',deviceIdentifier:null},
    {modelKey:'remote',deviceIdentifier:'elsewhere'}, {modelKey:'ambiguous',deviceIdentifier:'here'},
    {modelKey:'ambiguous',deviceIdentifier:'elsewhere'}, {modelKey:'shadowed',deviceIdentifier:'here'},
    {modelKey:'unverified'}, {modelKey:'legacy-file',verifiedLocalFile:true}
  ].map(m=>({...m,type:'llm'}));
  const keys = localKeys(rows,link);
  assert.deepEqual([...keys],['local','other-local','legacy-file']);
  let native = true, cli = true;
  const s = await fixture(t,(req,res) => {
    if (req.url==='/1234/api/v1/models' && native) return json(res,{models:rows.map(m=>({key:m.modelKey,type:'llm'}))});
    if (req.url==='/1234/v1/models') return json(res,{data:rows.map(m=>({id:m.modelKey}))});
    res.writeHead(404).end();
  },{ lmInventory:async()=>{ if (!cli) throw Error('CLI required'); return keys; } });
  for (const flag of [true,false]) {
    native = flag;
    assert.deepEqual((await s.list()).find(r=>r.id==='lmstudio').models.map(m=>m.id),[...keys]);
    await assert.rejects(s.run({provider:'lmstudio',model:'remote',prompt:'hello'}),/unavailable/);
  }
  cli = false;
  const unavailable = (await s.list()).find(r=>r.id==='lmstudio');
  assert.deepEqual(unavailable.models,[]);
  assert.equal(unavailable.message,'CLI required');
});

test('a streamed pull reports real layer bytes, verifies the install, and makes it selectable',async t => {
  const events = [], installed = [];
  const s = await fixture(t,(req,res,body) => {
    if (req.url.endsWith('/api/tags')) return json(res,{models:installed});
    assert.equal(req.url,'/11434/api/pull');
    assert.deepEqual(body,{ model:'gemma3:4b',stream:true });
    res.write('{"status":"pull');
    res.write('ing weights","total":100,"completed":28}\n');
    installed.push({name:body.model});
    res.end('{"status":"success"}');
  }, {onProgress:e=>events.push(e)});
  await assert.rejects(s.pull({id:'made-up:unknown'}),/catalog/);
  assert.deepEqual(await s.pull({id:'gemma3:4b'}),{id:'gemma3:4b'});
  assert.equal(events[1].completed,28);
  assert.equal(events[1].total,100);
  assert.equal(events.at(-1).stage,'done');
});

test('interruption, missing post-pull inventory and cancellation never report an install',async t => {
  const events = [];
  let pulling, verifying, mode = 'truncated';
  const started = new Promise(resolve => { pulling = resolve; });
  const verification = new Promise(resolve => { verifying = resolve; });
  const s = await fixture(t,(req,res) => {
    if (req.url.endsWith('/api/tags')) {
      if (mode === 'verifying') return verifying(() => json(res, { models: [{ name: 'gemma3:4b' }] }));
      return json(res,{models:[]});
    }
    res.write('{"status":"pulling manifest"}\n');
    if (mode === 'stalled') { pulling(); return; }
    res.end(mode === 'truncated' ? '' : '{"status":"success"}');
  },{onProgress:e=>events.push(e)});
  const id = 'gemma3:4b';
  await assert.rejects(s.pull({id}),/disconnected/);
  mode = 'finished';
  await assert.rejects(s.pull({id}),/missing/);
  mode = 'stalled';
  const pending = s.pull({id});
  await started;
  await assert.rejects(s.pull({id}),/already downloading/);
  assert.equal(s.cancel({id}),true);
  await assert.rejects(pending,/cancelled/);
  assert.equal(events.at(-1).stage,'cancelled');

  mode = 'verifying';
  const pendingVerification = s.pull({id});
  const completeVerification = await verification;
  assert.equal(s.cancel({id}),true);
  completeVerification();
  await assert.rejects(pendingVerification,/cancelled/);
  assert.equal(events.at(-1).stage,'cancelled');
  assert.ok(!events.some(e=>e.stage==='done'));
});

test('native Ollama and each compatible server stream results from the selected local model',async t => {
  const s = await fixture(t,(req,res,body) => {
    if (req.url.endsWith('/api/tags')) return json(res,{models:[{name:'fixture'}]});
    if (req.url.endsWith('/api/v1/models')) return res.writeHead(404).end();
    if (req.url.endsWith('/v1/models')) return json(res,{data:[{id:'fixture'}]});
    assert.deepEqual(body.messages,[{role:'user',content:'hello'}]);
    assert.equal(body.model,'fixture');
    if (req.url.endsWith('/api/chat')) return res.end('{"message":{"content":"hi"},"done":true,"prompt_eval_count":4,"eval_count":2}\n');
    res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\r\n\r\n');
    res.end('data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
  });
  for (const provider of ['ollama','lmstudio','llamacpp','vllm']) {
    const emitted = [];
    const reply = await s.run({provider,model:'fixture',prompt:'hello',onEvent:e=>emitted.push(e)});
    assert.equal(reply.text,'hi');
    assert.equal(reply.usage.totalTokens,6);
    assert.ok(emitted.some(e=>e.type === 'text_delta' && e.text === 'hi'));
  }
});

test('catalog retains detailed offline variants, and hardware estimates distinguish GPU, CPU and insufficient memory',async () => {
  const s = createLocalModels({hardware,catalogFetch:async()=>{throw Error('offline')}});
  const result = await s.browse({query:'gemma3'});
  assert.match(result.source,/Offline/);
  assert.ok(result.models.length > 1);
  const m = result.models.find(m=>m.id==='gemma3:4b');
  assert.ok(m.arch && m.quantization && m.parameters && m.context);
  assert.equal(m.fit.label,'Fits GPU');
  assert.equal(estimateFit({bytes:10*GiB},await hardware()).label,'Fits RAM');
  assert.equal(estimateFit({bytes:45*GiB},await hardware()).rank,3);
  const page = ['safe:4b','safe:4b-cloud','safe:4b-mlx','safe:latest'].map(id =>
    '<a href="/library/'+id+'"><p>'+id+'</p><p>4GB · 64K context window · Text, Image · 2 weeks ago</p></a>').join('');
  assert.deepEqual(parseFamily('safe',page).map(m=>m.id),['safe:4b']);
  assert.deepEqual(parseDetails('<span>parameters</span><span class="s">4.1B</span>'),{parameters:'4.1B'});
});
