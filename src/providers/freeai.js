'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { request } = require('./hosted-http');
const { modelRow } = require('./hosted-catalog');
const { reasoningModes } = require('./capabilities');

const baseUrl = 'https://www.freeai.com/api/v1';
const providerPackage = '@opencode/ai/providers/openai-compatible';
const tokenFormat = /^fai_[\w-]{32}$/;

// Inspect metadata only when listing providers. Read the official connection
// helper's token only on an explicit import, never on launch or refresh.
function privateEntry(stat) {
  return stat && (typeof process.getuid !== 'function' ||
    (stat.uid === process.getuid() && (stat.mode & 0o077) === 0));
}
function helperFile(home) {
  const dir = path.join(home, '.freeai-connect');
  const file = path.join(dir, 'token');
  try {
    const folder = fs.lstatSync(dir);
    if (!folder.isDirectory() || !privateEntry(folder)) return;
    const stat = fs.lstatSync(file);
    if (stat.isFile() && privateEntry(stat) && stat.size >= 36 && stat.size <= 128) return { file, stat };
  } catch { /* No private helper token. */ }
}
function tokenAvailable() {
  return tokenFormat.test(process.env.FREEAI_API_KEY?.trim()) || !!helperFile(os.homedir());
}
async function resolveToken(input, home = os.homedir()) {
  if (input) {
    if (!tokenFormat.test(input)) throw new Error('Enter a FreeAI token from Settings → API, without the Bearer prefix.');
    return input;
  }
  const env = process.env.FREEAI_API_KEY?.trim();
  if (tokenFormat.test(env)) return env;
  const saved = helperFile(home);
  if (saved) {
    let handle;
    try {
      handle = await fs.promises.open(saved.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = await handle.stat();
      if (privateEntry(stat) && stat.isFile() && stat.ino === saved.stat.ino && stat.dev === saved.stat.dev && stat.size <= 128) {
        const key = (await handle.readFile('utf8')).trim();
        if (tokenFormat.test(key)) return key;
      }
    } catch { /* Report a setup hint without local paths. */ }
    finally { await handle?.close(); }
  }
  throw new Error('No usable FreeAI token found. Connect in the browser or enter a token from FreeAI Settings → API.');
}

function validModel(id) {
  return typeof id === 'string' && id.length <= 293 && /^@?[a-zA-Z0-9][a-zA-Z0-9._/+:@-]*$/.test(id) &&
    !id.split('/').some(part => ['', '.', '..', 'constructor', 'prototype', '__proto__'].includes(part));
}

async function models(apiKey) {
  // Discovery only. No generation, project details or user messages.
  const catalog = await request({ kind:'compatible', baseUrl, apiKey }, 'models', { signal:AbortSignal.timeout(15000) });
  const unique = new Map();
  for (const entry of Array.isArray(catalog?.data) ? catalog.data : []) {
    if (entry?.free === false || !validModel(entry?.id) || entry.id.includes(apiKey)) continue;
    // The dedicated Toolcall selector requires enabled native tools and a
    // non-streaming request. Regular chat models with tool support are fine.
    if (/^(?:auto\/|freeai\/)?toolcall(?::free)?$/i.test(entry.id) ||
        /^(?:FreeAI )?Toolcall$/i.test(entry.name)) continue;
    const model = modelRow('compatible', entry);
    if (!model) continue;
    const label = model.label.includes(apiKey) ? entry.id : model.label.replace(/[\x00-\x1f\x7f]/g, ' ').trim() || entry.id;
    unique.set(entry.id, {
      ...model, id:'freeai/' + entry.id, label, source:'FreeAI via OpenCode', isFree:true,
      // Only the Auto Reasoning route documents the OpenCode effort variants.
      reasoningModes:entry.id === 'auto/reasoning:free' ? reasoningModes(['low','medium','high']) : [],
      supportsImageInput:false,
      ...(!model.contextWindow && /^auto\/(?:chat|coding|reasoning):free$/.test(entry.id) && { contextWindow:128000 }),
    });
  }
  if (!unique.size) throw new Error('FreeAI returned no compatible chat models.');
  const ordered = [...unique.values()];
  ordered.sort((a, b) => Number(b.id === 'freeai/auto/coding:free') - Number(a.id === 'freeai/auto/coding:free'));
  return ordered;
}

// Isolate this single request from user projects, other provider logins and
// global OpenCode plugins. Never write a token to an OpenCode configuration.
async function withWorkspace({ apiKey, id, signal }, work) {
  if (!validModel(id) || !tokenFormat.test(apiKey)) throw new Error('Reconnect FreeAI in OpenCode settings.');
  signal?.throwIfAborted();
  const cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'convoke-freeai-'));
  try {
    const dir = path.join(cwd, 'opencode');
    await fs.promises.mkdir(dir, { mode:0o700 });
    const config = {
      update:'disable', permissions:[{ action:'*', resource:'*', effect:'deny' }],
      providers:{ freeai:{ name:'FreeAI', env:['FREEAI_API_KEY'], package:providerPackage,
        settings:{ baseURL:baseUrl }, models:{ [id]:{ name:id } } } },
    };
    await fs.promises.writeFile(path.join(dir,'opencode.json'), JSON.stringify(config), { mode:0o600, flag:'wx' });
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      /^(PATH|SystemRoot|TMP|TEMP|TMPDIR|ProgramFiles|SystemDrive|ComSpec|PATHEXT|windir|LANG|LC_ALL)$/i.test(k)));
    Object.assign(env, { FREEAI_API_KEY:apiKey, XDG_CONFIG_HOME:cwd, XDG_DATA_HOME:cwd,
      XDG_STATE_HOME:cwd, XDG_CACHE_HOME:cwd, HOME:cwd, USERPROFILE:cwd, APPDATA:cwd, LOCALAPPDATA:cwd });
    return await work({ cwd, env, signal });
  } finally {
    await fs.promises.rm(cwd, { recursive:true, force:true, maxRetries:4, retryDelay:100 });
  }
}

module.exports = { baseUrl, providerPackage, resolveToken, tokenAvailable, models, withWorkspace };
