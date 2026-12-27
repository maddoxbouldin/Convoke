'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');
const childProcess = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { endProcess, environment } = require('./process');
const { validId, supportsChat } = require('./hosted-catalog');
const { managedExecutable } = require('./managed-cli');
const { reasoningModes } = require('./capabilities');
const freeAI = require('./freeai');

const opencodeOption = { kind:'opencode-cli', label:'OpenCode CLI', group:'Agent CLIs', authMode:'cli',
  description:'Uses saved OpenCode 2.x logins and its configured provider plugins. Free models use Convoke tools through temporary OpenCode sessions.' };

async function findOpenCode() {
  const explicit = process.env.CONVOKE_OPENCODE_PATH;
  const dirs = (process.env.PATH || '').split(path.delimiter).map(d=>d.replace(/^"|"$/g,'')).filter(path.isAbsolute);
  if (process.platform === 'darwin') dirs.push('/opt/homebrew/bin','/usr/local/bin');
  if (process.platform === 'win32' && process.env.APPDATA) dirs.push(path.join(process.env.APPDATA,'npm'));
  dirs.push(path.join(os.homedir(),'.opencode/bin'),path.join(os.homedir(),'.local/bin'));
  const candidates = explicit ? [explicit] : [managedExecutable('opencode-cli'), ...dirs.flatMap(d=>process.platform === 'win32' ? [
    path.join(d,'opencode2.exe'),path.join(d,'opencode.exe'),
    path.join(d,'node_modules','@opencode','cli','bin','opencode.exe'),
    path.join(d,'node_modules','@opencode','cli','node_modules','@opencode','cli-windows-'+process.arch,'bin','opencode.exe'),
  ] : [path.join(d,'opencode2'),path.join(d,'opencode')])];
  for (const file of candidates) {
    if (!file || !path.isAbsolute(file) || (process.platform === 'win32' && !/\.exe$/i.test(file))) continue;
    try {
      if (!(await fs.stat(file)).isFile()) continue;
      await fs.access(file,fs.constants.X_OK);
      return file;
    } catch { /* Try the next installed program. */ }
  }
  throw new Error('Install OpenCode 2.x and sign in using opencode auth login.');
}

// The CLI gateway wraps upstream failures (including 429) in HTTP 502.
// Never surface raw provider bodies, which may contain request or account data.
function openCodeError(status, detail, now = Date.now()) {
  const code = Number.isInteger(detail?.status) ? detail.status : status;
  if (/^free usage limit/i.test(detail?.message ?? '') || code === 429 || detail?.reason === 'rate_limit') {
    const free = /^free usage limit/i.test(detail?.message ?? '');
    const delay = detail?.retryAfterMs;
    const resetAt = Number.isSafeInteger(delay) && delay > 0 && delay <= 366 * 86400000 ? now + delay : undefined;
    const when = resetAt ? ' Try again after ' + new Date(resetAt).toLocaleString(undefined,
      { weekday:'short', hour:'numeric', minute:'2-digit', second:'2-digit' }) + '.' : ' Try again later.';
    const error = new Error((free ? 'OpenCode free usage limit reached.' : 'OpenCode rate limit reached.') + when);
    error.usageLimit = resetAt ? { resetAt } : {};
    return error;
  }
  if (code === 401 || code === 403) return new Error('OpenCode denied access. Check the provider login and model permissions.');
  if (code === 402) return new Error('OpenCode requires credits for this model. Check the provider billing settings.');
  return new Error('OpenCode returned HTTP ' + code + (code >= 500 ? '. The service could not complete the request. Try again later.' : '. Check the selected model and provider settings.'));
}

async function withServer({cwd,signal,env}, work) {
  const file = await findOpenCode();
  const timeout = AbortSignal.timeout(600000);
  const lifetime = signal ? AbortSignal.any([signal,timeout]) : timeout;
  lifetime.throwIfAborted();
  const password = randomBytes(32).toString('base64url');
  const serverEnv = env || environment({});
  // An imported environment token belongs only in the isolated FreeAI
  // process. Never pass it along to ordinary catalog plugins or models.
  if (!env) {
    for (const name of Object.keys(serverEnv)) if (name.toUpperCase() === 'FREEAI_API_KEY') delete serverEnv[name];
  }
  const child = childProcess.spawn(file,['serve','--stdio','--hostname','127.0.0.1','--port','0'],{
    cwd, env:{...serverEnv,OPENCODE_PASSWORD:password}, stdio:['pipe','pipe','ignore'],
    windowsHide:true, detached:process.platform !== 'win32',
  });
  const closed = new Promise(resolve=>child.once('close',resolve));
  child.stdin.on('error',()=>{});
  const lines = readline.createInterface({input:child.stdout,crlfDelay:Infinity});
  const ready = new Promise((resolve,reject)=>{
    child.once('error',()=>reject(new Error('OpenCode could not start. Check your installation.')));
    child.once('close',()=>reject(new Error('OpenCode did not start its private server. Use OpenCode 2.x.')));
    lines.once('line',line=>{
      try {
        const url = new URL(JSON.parse(line).url);
        if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password ||
            url.search || url.hash || url.pathname !== '/') throw new Error();
        resolve(url.origin);
      } catch { reject(new Error('OpenCode did not return a loopback server address.')); }
    });
  });
  const abort = ()=>{ void endProcess(child); };
  lifetime.addEventListener('abort',abort,{once:true});
  let timer;
  try {
    const startup = new Promise((_,reject)=>{ timer=setTimeout(()=>reject(new Error('OpenCode server startup timed out.')),18000); });
    const origin = await Promise.race([ready,startup]);
    clearTimeout(timer);
    const authorization = 'Basic '+Buffer.from('opencode:'+password).toString('base64');
    async function json(route, body, short = false, method = body ? 'POST' : 'GET') {
      const requestSignal = method === 'DELETE' ? AbortSignal.timeout(3000) : short ? AbortSignal.any([lifetime,AbortSignal.timeout(18000)]) : lifetime;
      const response = await fetch(origin + route, {signal:requestSignal,redirect:'manual',method,
        headers:{Authorization:authorization,'Content-Type':'application/json'}, body:body && JSON.stringify(body)});
      if (!response.ok) {
        throw Object.assign(openCodeError(response.status, await response.json().catch(() => null)), {httpStatus:response.status});
      }
      if (response.status === 204) return;
      try { return await response.json(); }
      catch { throw new Error('OpenCode returned an invalid API response.'); }
    }
    const spec = await json('/openapi.json',null,true);
    function route(operation, method) {
      const item = Object.entries(spec.paths || {}).find(([url,op])=>url.startsWith('/') && !url.includes('{') && op[method]?.operationId===operation);
      if (!item) throw new Error('This OpenCode version does not provide the stateless text API. Update to the latest OpenCode 2.x.');
      return item[0];
    }
    const generate = route('experimental.generate.text','post');
    // Read the global model catalog.
    const directory = path.join(env?.XDG_CONFIG_HOME || process.env.XDG_CONFIG_HOME || path.join(os.homedir(),'.config'),'opencode');
    const query='?'+new URLSearchParams({'location[directory]':directory});
    if (!env) {
      const plugins=route('plugin.list','get')+query;
      const deadline=Date.now()+5000;
      while (!(await json(plugins,null,true)).data?.length && Date.now()<deadline) await delay(100);
    }
    return await work({json,route,generate,query});
  } finally {
    clearTimeout(timer);
    lifetime.removeEventListener('abort',abort);
    child.stdin.end();
    lines.close();
    await Promise.race([closed,delay(800,undefined,{ref:false})]);
    await endProcess(child);
  }
}

async function nativeCatalog(cwd) {
  try {
    return await withServer({cwd,signal:AbortSignal.timeout(30000)},async ({json,route,query})=>{
      const [integrations,catalog] = await Promise.all([
        json(route('integration.list','get')+query,null,true), json(route('model.list','get')+query,null,true),
      ]);
      const authenticated = new Set((integrations.data || []).filter(i=>i.connections?.some(c=>c.type==='credential')).map(i=>i.id));
      const models = (catalog.data || []).filter(m=>authenticated.has(m.providerID) && (!m.type || m.type==='chat') &&
          supportsChat('opencode', m, m.id) && validId(m.providerID) && !m.providerID.includes('/')).map(m=>({
        id:m.providerID+'/'+m.id,label:m.providerID+' · '+(m.name || m.id),source:'OpenCode connected model catalog',
        reasoningModes:reasoningModes((m.variants || []).map(v=>v.id)),defaultReasoningMode:'',
      }));
      if (!models.length) throw new Error('Sign in to a model provider using opencode auth login, then refresh.');
      models[0].isDefault = true;
      return {installed:true,authenticated:true,status:'ready',models};
    });
  } catch(err) { return {installed:!err.message.startsWith('Install'),authenticated:false,status:'unavailable',models:[],message:err.message}; }
}

async function discoverOpenCode({cwd,apiKey}) {
  if (!apiKey) return nativeCatalog(cwd);
  const [native, remote] = await Promise.all([nativeCatalog(cwd), freeAI.models(apiKey).catch(error => error)]);
  // Keep unrelated native providers usable if the extra service is down.
  const models = native.models.filter(m => !m.id.startsWith('freeai/'));
  const freeai = { connected:true };
  if (!native.installed) freeai.message = native.message;
  else if (remote instanceof Error) freeai.message = 'FreeAI · ' + remote.message;
  else models.push(...remote);
  if (!models.length) return { ...native, freeai, models, authenticated:false, status:'unavailable', message:freeai.message };
  models[0].isDefault = true;
  return { installed:true, authenticated:true, status:'ready', models, freeai };
}

// OpenCode session counts split uncached input, cached input, visible
// output and reasoning into separate buckets. Convoke includes the
// breakdowns in its input/output totals exactly once.
function sessionUsage(messages, promptLength) {
  const usage = {};
  const add = (key, count) => { usage[key] = (usage[key] || 0) + count; };
  let estimated = 0;
  for (const message of messages) {
    if (message.type !== 'assistant') continue;
    const t = message.tokens;
    const valid = value => Number.isSafeInteger(value) && value >= 0;
    if (valid(t?.input) && valid(t?.output)) {
      const read = valid(t.cache?.read) ? t.cache.read : 0;
      const write = valid(t.cache?.write) ? t.cache.write : 0;
      const reasoning = valid(t.reasoning) ? t.reasoning : 0;
      add('inputTokens', t.input + read + write);
      add('outputTokens', t.output + reasoning);
      add('cachedInputTokens', read);
      add('cacheCreationInputTokens', write);
      add('reasoningTokens', reasoning);
    } else {
      // Only measure lengths. Never forward reasoning text or unfinished
      // protocol payloads as chat content.
      for (const part of message.content || []) estimated += part.text?.length || 0;
    }
  }
  if (usage.inputTokens !== undefined) usage.totalTokens = usage.inputTokens + usage.outputTokens;
  else estimated += promptLength;
  if (estimated) usage.estimatedTokens = Math.ceil(estimated / 4);
  return usage;
}

async function waitForReply(json, session, id, progress) {
  let nextUpdate = 0;
  const missing = new Set();
  const waiting = json('/api/experimental/session/'+id+'/wait', {}).then(() => true);
  while (!await Promise.race([waiting, delay(400, false, {ref:false})])) {
    const {data} = await json(session+'/permission');
    if (progress && !data.length && Date.now() >= nextUpdate) {
      nextUpdate = Date.now() + 1200;
      // A transient metrics failure must not interrupt an active response.
      const snapshot = await json(session+'/message', null, true).catch(() => null);
      if (Array.isArray(snapshot?.data)) progress(snapshot.data);
    }
    for (const request of data) {
      try {
        await json(session+'/permission/'+encodeURIComponent(request.id)+'/reply', {
          decision:'reject', message:'Do not use OpenCode native tools. Follow the Convoke response protocol in the prompt.'
        });
      } catch (error) {
        // Rejecting one of several parallel requests may retire the whole
        // batch. Re-read the queue instead of rejecting a stale sibling or
        // resending the prompt. Preserve failures for an actually broken API.
        if (error.httpStatus !== 404) throw error;
        if (missing.has(request.id)) throw new Error('OpenCode could not resolve a pending tool permission. Update OpenCode and retry.');
        missing.add(request.id);
        break;
      }
    }
  }
}

async function runOpenCode({cwd,model,reasoningMode,prompt,signal,apiKey,onEvent=()=>{}}) {
  const separator=model.indexOf('/');
  const ref={providerID:model.slice(0,separator),id:model.slice(separator+1),...(reasoningMode && {variant:reasoningMode})};
  const managed = ref.providerID === 'freeai' && !!apiKey;
  const run = options => withServer(options,async ({json,generate,route,query})=>{
    let result, usage;
    let last;
    const report = numbers => {
      const key = JSON.stringify(numbers);
      if (key === last) return;
      last = key;
      onEvent({type:'usage',usage:numbers});
    };
    report(sessionUsage([],prompt.length));
    if (managed) {
      // On a cold start plugins can appear before their configured models.
      // Poll only the catalog, never retry a generation.
      const list = route('model.list','get')+query;
      const deadline = Date.now() + 12000;
      let selected;
      do {
        const catalog = await json(list,null,true);
        selected = catalog.data?.find(m => m.providerID === 'freeai' && m.id === ref.id);
        if (selected || Date.now() >= deadline) break;
        await delay(200, undefined, { signal });
      } while (!selected);
      if (!selected || selected.modelID !== ref.id || selected.package !== freeAI.providerPackage ||
          selected.settings?.baseURL !== freeAI.baseUrl || selected.enabled === false) {
        throw new Error('OpenCode could not load the selected FreeAI route. Update OpenCode and refresh the models.');
      }
    }
    // OpenCode 2.x exposes custom providers to sessions but its stateless
    // generation API can reject a valid custom model with ModelNotFoundError.
    if (ref.providerID === 'freeai' || (ref.providerID === 'opencode' && (ref.id.endsWith('-free') || ref.id === 'big-pickle'))) {
      const sessions = route('session.create','post');
      const created = await json(sessions, {title:'Convoke', model:ref,
        permissions:[{action:'*',resource:'*',effect:ref.providerID === 'freeai' ? 'deny' : 'ask'}]});
      const id = created.data?.id;
      if (!/^ses_[a-zA-Z0-9_-]+$/.test(id)) throw Error('Invalid OpenCode session ID.');
      const session = sessions+'/'+id;
      try {
        await json(session+'/prompt',{text:'Respond in text only. Do not call OpenCode native tools. When the prompt provides a Convoke tool protocol, use that exact text format to request a tool. Do not add commentary before a request.\n\n'+prompt});
        // OpenCode's native agent requests permission before acting. Convoke's
        // text provider never approves a request, including in full access mode.
        await waitForReply(json, session, id, snapshot => report(sessionUsage(snapshot, prompt.length)));
        const messages = await json(session+'/message');
        const answer = messages.data.filter(item => item.type === 'assistant')
          .sort((a,b) => (b.time?.created || 0) - (a.time?.created || 0))[0];
        const failure = messages.data.find(item => item.type === 'idle')?.error || answer?.error;
        usage = sessionUsage(messages.data, prompt.length);
        if (failure) throw Object.assign(openCodeError(502, failure), {usage});
        const text = answer?.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
        result = {data:{text}};
      } finally {
        await json(session,null,true,'DELETE').catch(()=>{});
      }
    } else result=await json(generate,{prompt,model:ref});
    const text=result.data?.text;
    if (typeof text!=='string' || !text.trim()) throw new Error('OpenCode finished without a text answer.');
    usage ??= sessionUsage([{ type:'assistant', tokens:result.data.usage, content:[{text}] }], prompt.length);
    report(usage);
    onEvent({type:'text_delta',text});
    return {text,usage};
  });
  return managed ? freeAI.withWorkspace({ apiKey, id:ref.id, signal }, run) : run({cwd,signal});
}

module.exports={sessionUsage,waitForReply,openCodeError,findOpenCode,opencodeOption,discoverOpenCode,runOpenCode};
