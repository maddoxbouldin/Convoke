'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { communicate } = require('./process');
const { validId } = require('./hosted-catalog');

const geminiOption = { kind:'gemini-cli', label:'Gemini CLI', group:'Agent CLIs', authMode:'cli',
  description:'Uses Google sign-in from Gemini CLI 0.71.1 or newer. Sign in with Google in gemini first.' };

async function locateGemini() {
  const windows = process.platform === 'win32';
  const candidates = [];
  const explicit = process.env.CONVOKE_GEMINI_PATH;
  if (explicit && path.isAbsolute(explicit)) candidates.push(explicit);
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const folder = entry.replace(/^"|"$/g, '');
    if (!path.isAbsolute(folder)) continue;
    candidates.push(path.join(folder,windows ? 'gemini.exe' : 'gemini'));
    if (windows) candidates.push(path.join(folder,'node_modules','@google','gemini-cli','dist','index.js'));
  }
  for (const file of candidates) {
    if (windows && !/\.(?:exe|js)$/i.test(file)) continue;
    try {
      if (!(await fs.stat(file)).isFile()) continue;
      await fs.access(file,fs.constants.X_OK);
      return file.endsWith('.js') ? { file:process.execPath, prefix:[file], asNode:true } : { file, prefix:[] };
    } catch { /* Continue searching installed programs. */ }
  }
  throw new Error('Install Gemini CLI 0.71.1 or newer, then refresh this connection.');
}

async function session({signal,onEvent=()=>{},model,prompt} = {}) {
  const command = await locateGemini();
  const originalHome = process.env.GEMINI_CLI_HOME || os.homedir();
  const oauth = path.join(originalHome,'.gemini','oauth_creds.json');
  try { await fs.access(oauth,fs.constants.R_OK); }
  catch { throw new Error('Run gemini and sign in with Google first. This connection requires the Gemini CLI cached OAuth login.'); }
  const parent = path.resolve(os.tmpdir());
  const profile = await fs.mkdtemp(path.join(parent,'convoke-gemini-'));
  const cwd = path.join(profile,'workspace');
  const settingsDir = path.join(profile,'.gemini');
  const policy = path.join(profile,'convoke.toml');
  const sentinel = 'convoke-no-tools-' + randomUUID();
  const envOverrides = { GEMINI_CLI_HOME:profile, NO_BROWSER:'true', GOOGLE_APPLICATION_CREDENTIALS:oauth,
    GEMINI_CLI_TRUST_WORKSPACE:'false', GOOGLE_GENAI_USE_VERTEXAI:'false' };
  for (const key of Object.keys(process.env)) {
    if (/^(?:GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GEMINI_BASE_URL|GOOGLE_VERTEX_BASE_URL|CODE_ASSIST_ENDPOINT|GEMINI_SYSTEM_MD|GEMINI_CLI_IDE_PID|GEMINI_CLI_IDE_SERVER_PORT|GEMINI_API_KEY_AUTH_MECHANISM)$/i.test(key)) envOverrides[key] = null;
  }
  const deadline = AbortSignal.timeout(prompt ? 600000 : 30000);
  const lifetime = signal ? AbortSignal.any([signal,deadline]) : deadline;
  try {
    await fs.mkdir(cwd);
    await fs.mkdir(settingsDir,{mode:0o700});
    // Use only the CLI's OAuth credential path. User extensions, hooks, policies,
    // workspace files, and saved conversations stay outside the private CLI home.
    const settings = { security:{auth:{selectedType:'oauth-personal'}}, tools:{core:[sentinel]},
      hooksConfig:{enabled:false}, skills:{enabled:false}, general:{enableAutoUpdate:false} };
    await fs.writeFile(path.join(settingsDir,'settings.json'),JSON.stringify(settings),{mode:0o600});
    await fs.writeFile(policy,'[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n',{mode:0o600});
    const args = ['--acp','--approval-mode','default','--admin-policy',policy,
      '--extensions',sentinel,'--allowed-mcp-server-names',sentinel];
    let sessionId, text = '';
    const onMessage = (msg,send) => {
      if (msg.id != null && msg.method) {
        if (msg.method === 'session/request_permission') send({jsonrpc:'2.0',id:msg.id,result:{outcome:{outcome:'cancelled'}}});
        else send({jsonrpc:'2.0',id:msg.id,error:{code:-32601,message:'This client capability is unavailable.'}});
        return;
      }
      const update = msg.params?.update;
      if (msg.method !== 'session/update' || !sessionId || msg.params.sessionId !== sessionId) return;
      if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        const chunk = update.content.text;
        if (typeof chunk === 'string') { text += chunk; onEvent({type:'text_delta',text:chunk}); }
      }
    };
    return await communicate(command,args,{cwd,signal:lifetime,onMessage,envOverrides},async ({ask})=>{
      let seq = 0;
      const rpc = (method,params,timeout=25000) => ask(++seq,{jsonrpc:'2.0',id:seq,method,params},timeout);
      const init = await rpc('initialize',{protocolVersion:1,clientCapabilities:{}});
      const version = /^(\d+)\.(\d+)\.(\d+)/.exec(init.agentInfo?.version || '');
      if (init.protocolVersion !== 1 || !version || (+version[1] === 0 && (+version[2] < 71 || (+version[2] === 71 && +version[3] < 1)))) {
        throw new Error('unsupported-version');
      }
      const active = await rpc('session/new',{cwd,mcpServers:[]});
      sessionId = active.sessionId;
      if (!sessionId) throw new Error('missing-session');
      const models = (active.models?.availableModels || []).filter(m=>validId(m.modelId)).map(m=>({
        id:m.modelId,label:m.name || m.modelId,source:'Gemini CLI session',reasoningModes:[],defaultReasoningMode:'',
        isDefault:m.modelId === active.models.currentModelId,
      }));
      if (!models.length) throw new Error('no-models');
      if (!prompt) return {installed:true, authenticated:true, status:'ready', models};
      if (!models.some(m=>m.id===model)) throw new Error('model-unavailable');
      if (model !== active.models.currentModelId) await rpc('session/set_model',{sessionId,modelId:model});
      // Prefix text so the CLI can never interpret user input as an ACP slash command.
      const result = await rpc('session/prompt',{sessionId,prompt:[{type:'text',text:'Convoke chat message\n\n'+prompt}]},590000);
      const raw = result.usage || {};
      const usage = {};
      for (const [key,target] of [['inputTokens','inputTokens'],['outputTokens','outputTokens'],['totalTokens','totalTokens'],
        ['thoughtTokens','reasoningTokens'],['cachedReadTokens','cachedInputTokens']]) {
        if (Number.isFinite(raw[key])) usage[target]=raw[key];
      }
      if (result.stopReason !== 'end_turn' || !text.trim()) throw Object.assign(new Error('incomplete'),{usage});
      onEvent({type:'usage',usage});
      return {text,usage};
    });
  } catch (err) {
    if (signal?.aborted) throw signal.reason;
    const msg = err.message === 'unsupported-version' ? 'Update Gemini CLI to version 0.71.1 or newer.'
      : err.message === 'model-unavailable' ? 'The selected Gemini CLI model is no longer available.'
      : err.message === 'incomplete' ? 'Gemini CLI ended the turn without a complete text answer.'
      : 'Gemini CLI could not open or complete the session. Check your Google sign-in, CLI version and connectivity.';
    throw Object.assign(new Error(msg),err.usage && {usage:err.usage});
  } finally {
    if (path.dirname(profile) === parent) await fs.rm(profile,{recursive:true,force:true,maxRetries:3});
  }
}

async function discoverGemini() {
  try { return await session(); }
  catch(err) { return {installed:!err.message.startsWith('Install'),authenticated:false,status:'unavailable',models:[],message:err.message}; }
}

module.exports = {locateGemini, geminiOption, discoverGemini, runGemini:session};
