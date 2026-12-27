'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { apiCatalog, kinds, endpoint, validId } = require('./hosted-catalog');
const hosted = require('./hosted-http');
const { copilotOption, discoverCopilot, runCopilot } = require('./copilot-connection');
const { geminiOption, discoverGemini, runGemini } = require('./gemini-connection');
const { antigravityOption, discoverAntigravity, runAntigravity } = require('./antigravity-connection');
const { opencodeOption, discoverOpenCode, runOpenCode } = require('./opencode-connection');
const freeAI = require('./freeai');
const { aiderOption, discoverAider, runAider } = require('./aider-connection');

const cli = {
  'copilot-cli': { option:copilotOption, discover:discoverCopilot, run:runCopilot },
  'gemini-cli': { option:geminiOption, discover:discoverGemini, run:runGemini },
  'antigravity-cli': { option:antigravityOption, discover:discoverAntigravity, run:runAntigravity },
  'opencode-cli': { option:opencodeOption, discover:discoverOpenCode, run:runOpenCode },
  'aider-cli': { option:aiderOption, discover:discoverAider, run:runAider },
};
const unavailable = [
  { kind:'amp-cli', label:'Amp CLI', description:'Amp CLI sessions are unavailable in Convoke. Its native tool execution is outside the Convoke approval workflow.' },
].map(option=>({...option,message:option.description,group:'Agent CLIs',authMode:'cli',available:false,disabled:true}));

function createConnections({ dataDir, encrypt, decrypt }) {
  const file = path.join(dataDir, 'provider-connections.json');
  const privateCwd = path.join(dataDir, 'provider-workspace');
  const views = new Map();
  const checking = new Map();
  let mutations = Promise.resolve();

  function mutate(fn) {
    const next = mutations.then(fn);
    mutations = next.catch(() => {});
    return next;
  }
  async function read() {
    let raw;
    try { raw = await fs.readFile(file, 'utf8'); } catch (err) { if (err.code === 'ENOENT') return []; throw err; }
    const saved = JSON.parse(raw);
    if (saved.version !== 1 || !Array.isArray(saved.connections)) throw new Error('Unrecognized provider connection file.');
    return saved.connections;
  }
  async function write(connections) {
    await fs.mkdir(dataDir, { recursive: true });
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, JSON.stringify({version:1, connections}), { mode:0o600, flag:'wx' });
      await fs.rename(temp, file);
    } finally { await fs.rm(temp, { force:true }); }
  }
  async function unseal(record) {
    let apiKey = '';
    if (record.kind === 'aider-cli' && !record.sealed) throw new Error('Reconnect Aider to verify the configured provider and model.');
    if (record.sealed) {
      // Bind the key to its destination, so editing the public JSON cannot redirect it.
      try {
        const secret = JSON.parse(await decrypt(Buffer.from(record.sealed, 'base64')));
        if (secret.id !== record.id || secret.kind !== record.kind || secret.baseUrl !== record.baseUrl ||
            typeof secret.apiKey !== 'string' || ((record.kind === 'aider-cli' || Object.hasOwn(secret, 'model')) && secret.model !== record.model)) throw new Error();
        apiKey = secret.apiKey;
      } catch { throw new Error('The saved provider key could not be unlocked. Reconnect the provider.'); }
    }
    if (Object.hasOwn(cli, record.kind)) return { ...record, apiKey };
    if (!Object.hasOwn(kinds, record.kind)) throw new Error('Unknown connection type.');
    return { ...record, baseUrl: endpoint(record.kind, record.baseUrl), apiKey };
  }
  function publicRow({id,kind,label,sealed}, models, message) {
    return {id, kind, label, models, installed:true, authenticated:!!models.length, status:models.length ? 'ready' : 'unavailable',
      ...(kind === 'opencode-cli' && sealed && {freeai:{connected:true, ...(message && {message})}}),
      removable:true, message:message || 'Connected · ' + models.length + ' model' + (models.length === 1 ? '' : 's')};
  }
  async function inspect(record) {
    if (!Object.hasOwn(cli, record.kind)) return publicRow(record, await hosted.discover(await unseal(record), AbortSignal.timeout(25000)));
    await fs.mkdir(privateCwd, {recursive:true});
    const { model, apiKey } = await unseal(record);
    const state = await cli[record.kind].discover({cwd:privateCwd,model,apiKey});
    if (state.models.length && !state.models.some(m => m.isDefault)) state.models[0].isDefault = true;
    return { ...publicRow(record, state.models, state.message), ...state };
  }
  async function check(record, refresh = false) {
    if (checking.has(record.id)) return checking.get(record.id);
    const view = views.get(record.id);
    if (!refresh && view && Date.now() - view.at < 180000) return view.row;
    const task = (async () => {
      let row;
      try { row = await inspect(record); }
      catch (err) { row = publicRow(record, [], err.message); }
      // An in-flight refresh of the old model list may finish after the key
      // has been replaced or removed.
      if (checking.get(record.id) === task) views.set(record.id, { row, at:Date.now() });
      return row;
    })().finally(() => { if (checking.get(record.id) === task) checking.delete(record.id); });
    checking.set(record.id, task);
    return task;
  }
  async function list({refresh = false} = {}) {
    await mutations;
    return Promise.all((await read()).map(row => check(row, refresh)));
  }
  async function get(id) {
    await mutations;
    const record = (await read()).find(row => row.id === id);
    return record ? check(record) : undefined;
  }
  async function add(input) {
    if (!input || (!Object.hasOwn(kinds, input.kind) && !Object.hasOwn(cli, input.kind))) throw new Error('Choose a supported provider type.');
    const { kind } = input;
    const cliKind = Object.hasOwn(cli, kind);
    const spec = cliKind ? cli[kind].option : kinds[kind];
    const openCode = kind === 'opencode-cli';
    if (Object.hasOwn(input, 'freeai') && (!openCode || typeof input.freeai !== 'boolean')) throw new Error('Choose FreeAI under OpenCode.');
    const connecting = openCode && input.freeai === true;
    const baseUrl = connecting ? freeAI.baseUrl : cliKind ? '' : endpoint(kind, input.baseUrl);
    let apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    if (connecting) apiKey = await freeAI.resolveToken(apiKey);
    else if (cliKind && apiKey) throw new Error('This connection uses the CLI login.');
    if ((!cliKind && !spec.optionalKey && !apiKey) || /[^\x21-\x7e]/.test(apiKey) || apiKey.length > 16384) throw new Error('Enter a valid API key.');
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    if (spec.needsModel && (!validId(model) || !(cliKind ? /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/ : /^[A-Za-z0-9_.-]+$/).test(model))) {
      throw new Error('Enter a valid deployment or model name.');
    }
    const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim() : spec.label;
    if (label.length > 100 || /[\x00-\x1f]/.test(label)) throw new Error('Use a short, single-line provider name.');
    if (openCode) await mutations;
    const prior = openCode && (await read()).find(r => r.kind === kind);
    if (openCode && input.freeai === false && !prior) throw new Error('OpenCode is already disconnected.');
    const record = prior && input.freeai === undefined ? prior : {
      id:prior?.id || 'connection-' + randomUUID(), kind, label:prior?.label || label, baseUrl, ...(spec.needsModel && {model}) };
    if (apiKey || kind === 'aider-cli') {
      if (typeof encrypt !== 'function' || typeof decrypt !== 'function') throw new Error('Secure credential storage is unavailable.');
      const secret = JSON.stringify({ id:record.id, kind, baseUrl, apiKey, ...(record.model && {model:record.model}) });
      const bytes = await encrypt(secret);
      if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('Secure credential storage is unavailable.');
      record.sealed = bytes.toString('base64');
    }
    const row = cliKind ? await inspect(record) : publicRow(record, await hosted.discover({ ...record, apiKey }, AbortSignal.timeout(25000)));
    if (connecting && (!row.freeai?.connected || row.freeai.message)) throw new Error(row.freeai?.message || row.message || 'Reconnect FreeAI.');
    if (input.freeai !== false && (!row.authenticated || !row.models.length)) throw new Error(row.message || 'No usable models were returned.');
    return mutate(async () => {
      const records = await read();
      // Native CLI credentials are shared per tool. Checking the same account
      // again must preserve references to its existing connection.
      const existing = cliKind && kind !== 'aider-cli' && records.find(saved => saved.kind === kind && saved.model === record.model);
      if (openCode && (existing?.id !== prior?.id || existing?.sealed !== prior?.sealed)) {
        throw new Error('OpenCode was changed in another window. Refresh the provider list.');
      }
      if (existing) {
        if (openCode && input.freeai !== undefined) {
          await write(records.map(r => r.id === existing.id ? record : r));
          checking.delete(existing.id);
        }
        const updated = { ...row, id: existing.id, label: existing.label };
        views.set(existing.id, { row: updated, at: Date.now() });
        return updated;
      }
      await write([...records, record]);
      views.set(record.id, {row, at:Date.now()});
      return row;
    });
  }
  async function remove(id) {
    return mutate(async () => {
      const records = await read();
      if (!records.some(r => r.id === id)) return false;
      await write(records.filter(r => r.id !== id));
      checking.delete(id);
      views.delete(id);
      return true;
    });
  }
  async function run(options) {
    const { provider, model, prompt, signal } = options;
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('A nonempty prompt is required.');
    signal?.throwIfAborted();
    await mutations;
    const record = (await read()).find(r => r.id === provider);
    if (!record) throw new Error('This provider connection no longer exists.');
    const info = await check(record);
    if (!info.authenticated) throw new Error(info.message);
    const selected = !model || model === 'default' ? info.models.find(m => m.isDefault) : info.models.find(m => m.id === model);
    if (!selected) throw new Error('The selected model is unavailable. Refresh the provider model list.');
    const reasoningMode = options.reasoningMode === 'default' ? '' : options.reasoningMode;
    if (reasoningMode && !selected.reasoningModes.some(m => m.id === reasoningMode)) throw new Error('The model does not offer that reasoning mode.');
    const turn = { ...options, model:selected.id, reasoningMode };
    if (Object.hasOwn(cli, record.kind)) {
      const secured = await unseal(record);
      if (record.kind === 'aider-cli' && selected.id !== secured.model) throw new Error('Reconnect Aider to verify the configured model.');
      const nativeSession = info.nativeSessions === true && turn.nativeSession;
      return cli[record.kind].run({ ...turn, cwd:privateCwd, apiKey:secured.apiKey, nativeSession: nativeSession
        ? { ...nativeSession, ...(record.kind === 'aider-cli' && { root: path.join(dataDir, 'Native', 'Aider', record.id) }) }
        : undefined });
    }
    return hosted.streamTurn(await unseal(record), { ...turn, nativeSession: undefined });
  }
  async function usage({ onProvider } = {}) {
    await mutations;
    async function readQuota(record) {
      if (Object.hasOwn(cli, record.kind)) return { id:record.id, windows:[], status:'unavailable', message:'This CLI does not report account quota through this connection.' };
      try { return await hosted.accountUsage(await unseal(record)); }
      catch (err) {
        return {id:record.id, windows:[], status:'unavailable', timedOut:/timed out/i.test(err.message), message:err.message};
      }
    }
    return Promise.all((await read()).map(async record => {
      const row = await readQuota(record);
      onProvider?.(row);
      return row;
    }));
  }
  const catalog = () => [...apiCatalog(), ...Object.values(cli).map(c => c.option === opencodeOption
    ? { ...c.option, freeaiTokenAvailable:freeAI.tokenAvailable() } : c.option), ...unavailable];
  return { catalog, list, get, add, remove, run, usage };
}

module.exports = { createConnections };
