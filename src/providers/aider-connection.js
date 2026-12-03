'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { canceled, endProcess } = require('./process');

const aiderOption = {
  kind:'aider-cli', label:'Aider CLI', group:'Agent CLIs', authMode:'cli', needsModel:true,
  description:'Ask-only chat using your installed Aider CLI. Enter a provider/model ID and set its API key in the Windows environment.',
};
const keyByProvider = {
  openai:'OPENAI_API_KEY', anthropic:'ANTHROPIC_API_KEY', gemini:'GEMINI_API_KEY',
  openrouter:'OPENROUTER_API_KEY', deepseek:'DEEPSEEK_API_KEY', groq:'GROQ_API_KEY', xai:'XAI_API_KEY'
};
const flags = ['--dry-run','--no-git','--no-auto-commits','--no-auto-lint','--no-auto-test','--no-suggest-shell-commands',
  '--no-detect-urls','--no-analytics','--no-check-update','--no-show-release-notes','--no-stream','--no-pretty'];
const historyName = '.aider.chat.history.md';
const maxHistoryBytes = 16 * 1024 * 1024;
const chatId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

async function readNativeHistory(file) {
  try {
    const parent = await fs.lstat(path.dirname(file));
    if (!parent.isDirectory()) throw new Error('The linked Aider history folder is unavailable.');
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > maxHistoryBytes) {
      throw new Error('The linked Aider history is not a readable chat file.');
    }
    return await fs.readFile(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return Buffer.alloc(0);
  }
}

async function saveNativeHistory(file, before, after, signal) {
  const home = path.dirname(file);
  const stage = path.join(home, randomUUID() + '.tmp');
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(home)).isDirectory()) throw new Error('The linked Aider history folder is unavailable.');
  try {
    await fs.writeFile(stage, after, { flag: 'wx', mode: 0o600 });
    const latest = await readNativeHistory(file);
    if (!before.equals(latest)) throw new Error('Aider history changed while this turn was running. Send the message again to continue from the latest history.');
    signal.throwIfAborted();
    await fs.rename(stage, file);
  } finally {
    await fs.rm(stage, { force: true });
  }
}

function credential(model, env) {
  const match = typeof model === 'string' && model.match(/^([a-z0-9_]+)\/([a-z0-9][a-z0-9._:/-]{0,180})$/i);
  if (!match || !Object.hasOwn(keyByProvider,match[1]) || model.includes('..') || model.includes('//')) {
    throw new Error('Enter a provider/model ID for OpenAI, Anthropic, Gemini, OpenRouter, DeepSeek, Groq, or xAI.');
  }
  const name = keyByProvider[match[1]];
  if (!env[name]?.trim()) throw new Error('Set ' + name + ' for Aider, then restart Convoke.');
  return name;
}

async function locateAider() {
  const exe = process.platform === 'win32' ? 'aider.exe' : 'aider';
  const dirs = [path.join(os.homedir(),'.local','bin'), ...(process.env.PATH || '').split(path.delimiter).map(s=>s.replace(/^"|"$/g,''))];
  for (const dir of dirs.filter(s=>path.isAbsolute(s))) {
    const file = path.join(dir,exe);
    if (await fs.stat(file).then(s=>s.isFile(),()=>false)) return { file, prefix:[] };
  }
  throw new Error('Install the Aider CLI and add it to PATH, then refresh.');
}

function readReply(log) {
  // Aider prefixes every line of an LLM payload with its role, including embedded newlines.
  const lines = log.replace(/\r\n/g,'\n').split('\n');
  const last = lines.findLastIndex(line=>/^LLM RESPONSE \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(line));
  if (last < 0) throw new Error('Aider returned no assistant response. Check the model ID and its provider credentials.');
  const reply = [];
  for (const line of lines.slice(last+1)) {
    if (line === '') continue;
    if (!line.startsWith('ASSISTANT ')) throw new Error('Unrecognized Aider response format.');
    reply.push(line.slice('ASSISTANT '.length));
  }
  const text = reply.join('\n').trim();
  if (!text) throw new Error('Aider returned an empty assistant response. Check the model ID and its provider credentials.');
  return text;
}

function invoke(command,args,cwd,env,signal) {
  signal.throwIfAborted();
  return new Promise((resolve,reject) => {
    const child = spawn(command.file,[...command.prefix,...args],{ cwd, env, windowsHide:true,
      detached:process.platform !== 'win32', stdio:['ignore','pipe','ignore'] });
    let output = '', stop = null;
    const abort = () => { stop ||= endProcess(child).catch(()=>child.kill()); };
    signal.addEventListener('abort',abort,{once:true});
    if (signal.aborted) abort();
    child.stdout.setEncoding('utf8').on('data',s=>{ if (output.length < 150000) output += s.slice(0,150000-output.length); });
    child.once('error',()=>{ signal.removeEventListener('abort',abort); reject(new Error('Aider could not start. Check its installation.')); });
    child.once('close',async code=>{
      signal.removeEventListener('abort',abort);
      if (stop) await stop;
      if (signal.aborted) return reject(signal.reason?.name === 'TimeoutError' ? new Error('Aider timed out.') : canceled());
      if (code !== 0) return reject(new Error('Aider did not complete the request. Check the CLI version, model ID, and provider credentials.'));
      resolve(output);
    });
  });
}

function createAider({ locate = locateAider, environment = process.env } = {}) {
  async function session(command,key,signal,work) {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(),'convoke-aider-'));
    try {
      const cwd = path.join(temp,'work');
      const home = path.join(temp,'profile');
      const config = path.join(home,'aider.yml'), dotenv = path.join(home,'.env');
      await fs.mkdir(cwd,{mode:0o700});
      await fs.mkdir(home,{mode:0o700});
      await Promise.all([fs.writeFile(config,'{}\n',{mode:0o600}),fs.writeFile(dotenv,'',{mode:0o600})]);
      const env = { HOME:home, USERPROFILE:home, APPDATA:home, LOCALAPPDATA:home, XDG_CONFIG_HOME:home,
        XDG_CACHE_HOME:home, XDG_DATA_HOME:home, TEMP:temp, TMP:temp, TMPDIR:temp, GIT_CEILING_DIRECTORIES:temp,
        GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:dotenv, PYTHONIOENCODING:'utf-8', PYTHONUTF8:'1', NO_COLOR:'1' };
      for (const name of ['PATH','SystemRoot','WINDIR','COMSPEC','PATHEXT','SystemDrive','LANG','LC_ALL']) {
        if (environment[name]) env[name] = environment[name];
      }
      if (key) env[key] = environment[key];
      return await work({cwd, invoke:(args)=>invoke(command,['--config',config,'--env-file',dotenv,...args],cwd,env,signal)});
    } finally { await fs.rm(temp,{recursive:true,force:true,maxRetries:4,retryDelay:50}); }
  }
  async function discoverAider({ model } = {}) {
    let installed = false;
    try {
      const command = await locate();
      installed = true;
      const help = await session(command,null,AbortSignal.timeout(20000),s=>s.invoke(['--help']));
      if (![...flags,'--no-restore-chat-history','--message-file','--llm-history-file','--chat-mode'].every(f=>help.includes(f))) throw new Error('Update Aider to a version supporting ask-only operation.');
      credential(model,environment);
      return { installed:true, authenticated:true, status:'ready', models:[{id:model,label:model,reasoningModes:[],isDefault:true}],
        nativeSessions: help.includes('--chat-history-file') && help.includes('--restore-chat-history'),
        message:'Aider ask mode · provider key found in the environment.' };
    } catch (err) { return {installed,authenticated:false,status:'unavailable',models:[],message:err.message}; }
  }
  async function runAider({provider,model,prompt,signal,onEvent=()=>{},nativeSession}) {
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Enter a message for Aider.');
    const key = credential(model,environment);
    const deadline = AbortSignal.timeout(540000);
    const lifetime = signal ? AbortSignal.any([signal,deadline]) : deadline;
    lifetime.throwIfAborted();
    const id = nativeSession?.id ?? nativeSession?.conversationId;
    if (nativeSession && (typeof id !== 'string' || !chatId.test(id) || id !== nativeSession.conversationId || !path.isAbsolute(nativeSession.root || ''))) {
      throw new Error('Invalid linked Aider chat.');
    }
    const home = nativeSession && path.join(nativeSession.root,id);
    const nativeFile = home && path.join(home,historyName);
    const before = nativeFile && await readNativeHistory(nativeFile);
    if (nativeSession?.id && !before.length) throw new Error('The linked Aider history could not be found.');
    return session(await locate(),key,lifetime,async s=>{
      const message = path.join(s.cwd,'message.txt'), history = path.join(s.cwd,'reply.log');
      const stagedHistory = path.join(s.cwd,historyName);
      // --message-file uses the in-chat dispatcher. A fixed leading sentence makes slash and ! input literal.
      await fs.writeFile(message,'Answer the following user message.\n\n'+prompt,{mode:0o600});
      if (nativeFile) await fs.writeFile(stagedHistory,before,{mode:0o600});
      await s.invoke(['--model',model,'--weak-model',model,'--chat-mode','ask',...flags,
        before?.length ? '--restore-chat-history' : '--no-restore-chat-history',
        ...(nativeFile ? ['--chat-history-file',stagedHistory] : []),
        '--map-tokens','0','--encoding','utf-8','--message-file',message,'--llm-history-file',history]);
      const stat = await fs.stat(history).catch(()=>null);
      if (!stat || stat.size > maxHistoryBytes) throw new Error('Aider returned no readable assistant response.');
      const text = readReply(await fs.readFile(history,'utf8'));
      let commitNative;
      if (nativeFile) {
        const after = await readNativeHistory(stagedHistory);
        if (after.length <= before.length || !after.subarray(0,before.length).equals(before)) {
          throw new Error('Aider did not append this turn to its native chat history.');
        }
        let commit;
        commitNative = () => commit ??= saveNativeHistory(nativeFile,before,after,lifetime).then(()=>{
          onEvent({type:'native_session',provider,sessionId:id,home});
        });
        // The text MCP loop decides which reply is the final user-visible turn.
        if (!nativeSession.deferCommit) await commitNative();
      }
      onEvent({type:'text_delta',text});
      return {text,usage:{},...(nativeSession?.deferCommit && {commitNative})};
    });
  }
  return {discoverAider,runAider};
}

module.exports = {aiderOption,...createAider(),createAider};
