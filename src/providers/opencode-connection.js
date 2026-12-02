'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { endProcess, environment } = require('./process');
const { validId } = require('./hosted-catalog');
const { reasoningModes } = require('./capabilities');

const opencodeOption = { kind:'opencode-cli', label:'OpenCode CLI', group:'Agent CLIs', authMode:'cli',
  description:'Uses saved OpenCode 2.x logins and its configured provider plugins. Stateless generation returns a completed answer without token counts.' };

async function findOpenCode() {
  const explicit = process.env.CONVOKE_OPENCODE_PATH;
  const dirs = (process.env.PATH || '').split(path.delimiter).map(d=>d.replace(/^"|"$/g,'')).filter(path.isAbsolute);
  const candidates = explicit ? [explicit] : dirs.flatMap(d=>process.platform === 'win32' ? [
    path.join(d,'opencode2.exe'),path.join(d,'opencode.exe'),
    path.join(d,'node_modules','@opencode','cli','bin','opencode.exe'),
    path.join(d,'node_modules','@opencode','cli','node_modules','@opencode','cli-windows-'+process.arch,'bin','opencode.exe'),
  ] : [path.join(d,'opencode2'),path.join(d,'opencode')]);
  for (const file of candidates) {
    if (!path.isAbsolute(file) || (process.platform === 'win32' && !/\.exe$/i.test(file))) continue;
    try {
      if (!(await fs.stat(file)).isFile()) continue;
      await fs.access(file,fs.constants.X_OK);
      return file;
    } catch { /* Try the next installed program. */ }
  }
  throw new Error('Install OpenCode 2.x and sign in using opencode auth login.');
}

async function withServer({cwd,signal}, work) {
  const file = await findOpenCode();
  const timeout = AbortSignal.timeout(600000);
  const lifetime = signal ? AbortSignal.any([signal,timeout]) : timeout;
  lifetime.throwIfAborted();
  const password = randomBytes(32).toString('base64url');
  const child = spawn(file,['serve','--stdio','--hostname','127.0.0.1','--port','0'],{
    cwd, env:{...environment({}),OPENCODE_PASSWORD:password}, stdio:['pipe','pipe','ignore'],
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
    async function json(route, body, short = false) {
      const requestSignal = short ? AbortSignal.any([lifetime,AbortSignal.timeout(18000)]) : lifetime;
      const response = await fetch(origin + route, {signal:requestSignal,redirect:'manual',method:body ? 'POST':'GET',
        headers:{Authorization:authorization,'Content-Type':'application/json'}, body:body && JSON.stringify(body)});
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('OpenCode returned HTTP '+response.status+'. Check the saved provider login and OpenCode version.');
      }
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
    // Stateless generation uses the global config location. Read exactly that catalog.
    const directory = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(),'.config'),'opencode');
    const query='?'+new URLSearchParams({'location[directory]':directory});
    const plugins=route('plugin.list','get')+query;
    const deadline=Date.now()+5000;
    while (!(await json(plugins,null,true)).data?.length && Date.now()<deadline) await delay(100);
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

async function discoverOpenCode({cwd}) {
  try {
    return await withServer({cwd,signal:AbortSignal.timeout(30000)},async ({json,route,query})=>{
      const [integrations,catalog] = await Promise.all([
        json(route('integration.list','get')+query,null,true), json(route('model.list','get')+query,null,true),
      ]);
      const authenticated = new Set((integrations.data || []).filter(i=>i.connections?.some(c=>c.type==='credential')).map(i=>i.id));
      const models = (catalog.data || []).filter(m=>authenticated.has(m.providerID) && (!m.type || m.type==='chat') &&
          validId(m.id) && validId(m.providerID) && !m.providerID.includes('/')).map(m=>({
        id:m.providerID+'/'+m.id,label:m.providerID+' · '+(m.name || m.id),source:'OpenCode connected model catalog',
        reasoningModes:reasoningModes((m.variants || []).map(v=>v.id)),defaultReasoningMode:'',
      }));
      if (!models.length) throw new Error('Sign in to a model provider using opencode auth login, then refresh.');
      models[0].isDefault = true;
      return {installed:true,authenticated:true,status:'ready',models};
    });
  } catch(err) { return {installed:!err.message.startsWith('Install'),authenticated:false,status:'unavailable',models:[],message:err.message}; }
}

async function runOpenCode({cwd,model,reasoningMode,prompt,signal,onEvent=()=>{}}) {
  return withServer({cwd,signal},async ({json,generate})=>{
    const separator=model.indexOf('/');
    const ref={providerID:model.slice(0,separator),id:model.slice(separator+1),...(reasoningMode && {variant:reasoningMode})};
    // generate.text passes plain input directly to the model without an agent, tools or persisted session.
    const result=await json(generate,{prompt,model:ref});
    const text=result.data?.text;
    if (typeof text!=='string' || !text.trim()) throw new Error('OpenCode finished without a text answer.');
    onEvent({type:'text_delta',text});
    return {text,usage:{}};
  });
}

module.exports={findOpenCode,opencodeOption,discoverOpenCode,runOpenCode};
