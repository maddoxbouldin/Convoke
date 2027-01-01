'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');
const os = require('node:os');
const { realpathSync } = require('node:fs');
const { realpath } = require('node:fs/promises');
const { communicate } = require('./process');
const { nativeIdPattern } = require('../native-conversations');
const { questionFromReply, questionToolName } = require('../user-question');
const { workerLaunchToolName } = require('./worker-launch-tool');
const { imageUrl } = require('../attachments');
const { hasReference } = require('../renderer/markdown');
const { screenshotResult } = require('./screenshot-result');
const { createReasoningFeed } = require('./reasoning');
const { openNativeThread, forkNativeThread, finalAnswer, toolDirectory, hasNativeWriter, mediaConfig } = require('./codex-session');
const { createCodexWorkerFeed } = require('./codex-workers');
const { createSoundFiles, soundFiles } = require('./codex-sound');
const { createCodexSkills, skillDirectory } = require('./codex-skills');
const { openCodexHostBridge } = require('./codex-host-bridge');
const workspace = require('./workspace');
const { commandAvailable, commandTool, checkTool, runCommand, checkCommand } = require('./command');
const { readCompactions } = require('../codex-compaction');
const { reasoningModes, usageWindow, usageSummary, imageInputCapability } = require('./capabilities');
const { detectUsageLimit } = require('../usage-limit');
const { estimate } = require('../renderer/openai-pricing');

// Use a private stdio server, never the shared daemon or its thread list.
const args = ['app-server', '--stdio', '-c', 'web_search="disabled"', '-c', 'notify=[]'];
for (const feature of ['hooks', 'multi_agent', 'multi_agent_v2',
  'shell_tool', 'unified_exec', 'computer_use', 'memories', 'code_mode']) {
  args.push('-c', `features.${feature}=false`);
}
const loginMessage = 'Sign in with your ChatGPT account using codex login.';
const routingTimeout = 'workspace routing discovery timed out';
const activeNativeSessions = new Set();

function activeWriterError(cause, beforeTurn) {
  const error = new Error('This Codex chat has an active writer (another app or Codex session). ' +
    'Close the chat in the Codex app, IDE extension, or CLI that opened it, then retry in Convoke.', { cause });
  if (beforeTurn) error.code = 'CODEX_ACTIVE_WRITER_BEFORE_TURN';
  return error;
}

async function checkNativeWriter(nativeSession, cwd, signal) {
  const id = nativeSession?.id;
  if (typeof id !== 'string' || !nativeIdPattern.test(id) || activeNativeSessions.has(id.toLowerCase())) return;
  signal?.throwIfAborted();
  const home = path.resolve(cwd, process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  if (nativeSession.home && path.relative(home, nativeSession.home)) return;
  if (await hasNativeWriter(home, id)) {
    // A writer can be in the middle of closing, especially between queued turns.
    await delay(100, undefined, { signal });
    if (!activeNativeSessions.has(id.toLowerCase()) && await hasNativeWriter(home, id)) throw activeWriterError(undefined, true);
  }
}

class WorkspaceRoutingTimeout extends Error {
  constructor(cause) {
    super('Codex timed out connecting to your ChatGPT workspace.', { cause });
  }
}

class AccountReadRetry extends Error {}

async function readAccount(call, signal, retryRead) {
  signal?.throwIfAborted();
  try {
    return await call('account/read', { refreshToken: false });
  } catch (error) {
    if (error.message === routingTimeout && retryRead) return readAccount(call, signal, false);
    if (error.message !== routingTimeout && error.code !== 'ETIMEDOUT') throw error;
    throw new WorkspaceRoutingTimeout(error);
  }
}

async function connect(command, options, work) {
  const launchArgs = [...args, '-c', `features.image_generation=${options.imageGeneration === true}`];
  if (!options.nativePlugins) launchArgs.push('-c', 'features.plugins=false', '-c', 'features.remote_plugin=false');
  if (!options.soundGeneration && !options.videoUnderstanding && !options.nativePlugins) launchArgs.push('-c', 'features.apps=false');
  const open = retryRead => communicate(command, launchArgs, options, async ({ ask, send }) => {
    let seq = 0;
    const call = (method, params, timeout) => {
      const id = ++seq;
      return ask(id, { id, method, params }, timeout);
    };
    const initialized = await call('initialize', { clientInfo: { name: 'convoke', title: 'Convoke', version: '1.0.0' },
      capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    // The local config and workspace account routing are independent. Keep
    // both scoped to this server, and require both before opening a thread.
    const configRead = options.readConfig ? call('config/read', { cwd: options.cwd, includeLayers: false }) : undefined;
    // Account verification may fail before the config is consumed.
    configRead?.catch(() => {});
    const accountState = options.metadataOnly ? {} : await readAccount(call, options.signal, retryRead);
    if (!options.metadataOnly && !Object.hasOwn(accountState ?? {}, 'account')) {
      throw new Error('Codex could not confirm your ChatGPT sign-in. Try again in a moment.');
    }
    options.signal?.throwIfAborted();
    if (retryRead && options.onRoutingRetry && accountState.account === null && accountState.requiresOpenaiAuth !== false) {
      throw new AccountReadRetry();
    }
    const config = accountState.account?.type === 'chatgpt' ? (await configRead)?.config : undefined;
    options.signal?.throwIfAborted();
    return work(call, accountState.account, initialized?.codexHome, config);
  });
  try {
    return await open(true);
  } catch (error) {
    // Both errors are raised by the account check before work can touch a thread.
    // Recover a foreground send with one fresh private server after closing the first.
    if (!(error instanceof WorkspaceRoutingTimeout || error instanceof AccountReadRetry) || !options.onRoutingRetry) throw error;
    options.signal?.throwIfAborted();
    options.onRoutingRetry();
    await delay(750, undefined, { signal: options.signal });
    return open(false);
  }
}

// Inspect the profile on demand without starting a thread or a model call.
async function profileSkills(command, { cwd, signal }) {
  return connect(command, { cwd, signal, readConfig: true, nativePlugins: true }, async (call, account, home, config) => {
    if (account?.type !== 'chatgpt') throw new Error(loginMessage);
    const skills = await createCodexSkills(call, cwd, signal, config.features).list();
    return skills.map(({ name, description }) => ({ name, description: description?.slice(0, 300) || '' }))
      .sort((a, b) => a.name.localeCompare(b.name));
  });
}

// Cancellation closes the stdio server before turn/completed. Only clean up
// a confirmed log if the same home still has just our original, inactive turn.
async function archiveInterruptedLog(command, cwd, home, { sessionId: threadId, turnId }) {
  if (!path.isAbsolute(home || '')) return;
  await connect(command, { cwd, metadataOnly: true, signal: AbortSignal.timeout(3000) }, async (call, _, currentHome) => {
    if (!currentHome || path.relative(home, currentHome)) return;
    const { thread } = await call('thread/read', { threadId });
    if (thread?.id !== threadId || thread.ephemeral !== false || thread.status?.type === 'active') return;
    const { data, nextCursor } = await call('thread/turns/list', { threadId, limit: 2, itemsView: 'notLoaded' });
    if (nextCursor || data?.length !== 1 || data[0].id !== turnId || data[0].status === 'inProgress') return;
    await call('thread/archive', { threadId });
  });
}

async function browserSignIn(command, { cwd, signal, openExternal }) {
  let loginId;
  let finish;
  const earlyCompletions = new Map();
  const completion = new Promise(resolve => { finish = resolve; });
  return connect(command, { cwd, signal, metadataOnly: true, onMessage(message) {
    const result = message.params;
    if (message.method !== 'account/login/completed' || typeof result?.loginId !== 'string') return;
    if (loginId === undefined) earlyCompletions.set(result.loginId, result.success === true);
    else if (result.loginId === loginId) finish(result.success === true);
  } }, async call => {
    const response = await call('account/login/start', { type: 'chatgpt' });
    if (response?.type !== 'chatgpt' || typeof response.loginId !== 'string' || !response.loginId) {
      throw new Error('Codex returned an invalid ChatGPT sign-in request.');
    }
    loginId = response.loginId;
    if (earlyCompletions.has(loginId)) finish(earlyCompletions.get(loginId));
    earlyCompletions.clear();
    const url = new URL(response.authUrl);
    if (url.protocol !== 'https:' || url.port || url.username || url.password ||
        !['auth.openai.com', 'chatgpt.com'].includes(url.hostname)) {
      throw new Error('Codex returned an unexpected sign-in destination.');
    }
    signal?.throwIfAborted();
    await openExternal(url.href);
    return completion;
  });
}

async function discover(command, options) {
  return connect(command, { ...options, readConfig: true }, async (call, account, _home, config) => {
    if (account?.type !== 'chatgpt') return { authenticated: false, models: [], status: 'sign_in', message: loginMessage };
    const configuredEffort = config?.model_reasoning_effort;
    const models = [];
    const seen = new Set();
    let cursor = null;
    do {
      const page = await call('model/list', { cursor, limit: 100, includeHidden: false, modelProvider: 'openai' });
      for (const m of page.data || []) {
        const id = m.model || m.id;
        if (m.hidden || !id || models.some(model => model.id === id)) continue;
        models.push({ id, label: m.displayName || id, source: 'Codex model/list', supportsImageInput: imageInputCapability(m),
          description: m.description || '', isDefault: !!m.isDefault,
          serviceTiers: (m.serviceTiers || []).filter(tier => /^(priority|fast|ultrafast)$/.test(tier.id))
            .map(({ id, name, description }) => ({ id, label: name, description })),
          reasoningModes: reasoningModes((m.supportedReasoningEfforts || []).map(e => e.reasoningEffort)),
          defaultReasoningMode: configuredEffort || m.defaultReasoningEffort || '' });
      }
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('Codex returned a repeated model-list cursor.');
      seen.add(cursor);
    } while (cursor);
    models.sort((a,b) => Number(b.isDefault) - Number(a.isDefault));
    return { authenticated: true, models, status: models.length ? 'ready' : 'unavailable',
      message: models.length ? 'Models reported by your signed-in Codex CLI.' : 'Your signed-in CLI returned no visible models.' };
  });
}

function rateWindows(bucket) {
  return [bucket?.primary, bucket?.secondary].filter(Boolean).map(w => {
    const mins = w.windowDurationMins;
    const label = mins === 10080 ? 'Weekly' : mins === 300 ? '5h' : mins > 0 ? `${mins} min` : 'Usage window';
    const reset = Number.isFinite(w.resetsAt) ? new Date(w.resetsAt * 1000).toISOString() : null;
    return usageWindow(label, mins, w.usedPercent, reset);
  });
}

async function accountUsage(command, options) {
  return connect(command, options, async (call, account) => {
    if (account?.type !== 'chatgpt') return { windows: [], status: 'sign_in', message: loginMessage };
    const report = await call('account/rateLimits/read', {});
    const bucket = report.rateLimitsByLimitId?.codex || report.rateLimits;
    const summary = usageSummary(rateWindows(bucket));
    const credits = bucket?.credits ?? report.rateLimits?.credits;
    const balance = typeof credits?.balance === 'string' ? credits.balance.trim() : '';
    const remaining = /^-?\d+(?:\.\d+)?$/.test(balance) ? Number(balance) : NaN;
    if (credits?.unlimited !== true && Number.isFinite(remaining)) {
      return { ...summary, status: 'ready', balance: { kind: 'credits', remaining } };
    }
    return summary;
  });
}

async function forkNative(command, options) {
  if (activeNativeSessions.has(options.sourceId?.toLowerCase())) return null;
  return connect(command, { cwd: options.privateCwd, signal: options.signal }, (call, _account, codexHome) =>
    forkNativeThread(call, options, codexHome));
}

async function restoreNativeTitles(command, { cwd, home, sessions, signal }) {
  const candidates = new Map();
  for (const { nativeId, title } of sessions) {
    if (typeof nativeId !== 'string' || !nativeIdPattern.test(nativeId) || typeof title !== 'string') continue;
    const name = title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 250);
    if (name) candidates.set(nativeId.toLowerCase(), name);
  }
  if (!candidates.size) return { updated: 0, unavailable: 0 };
  return connect(command, { cwd, signal, metadataOnly: true }, async (call, _account, codexHome) => {
    if (!path.isAbsolute(codexHome || '') || path.relative(await realpath(home), await realpath(codexHome))) {
      return { updated: 0, unavailable: candidates.size };
    }
    let updated = 0;
    let unavailable = 0;
    for (const [threadId, name] of candidates) {
      signal?.throwIfAborted();
      try {
        const { thread } = await call('thread/read', { threadId });
        if (thread?.id?.toLowerCase() !== threadId || thread.ephemeral !== false || thread.status?.type === 'active') {
          unavailable++;
          continue;
        }
        if (thread.name) continue;
        await call('thread/name/set', { threadId, name });
        updated++;
      } catch {
        signal?.throwIfAborted();
        unavailable++;
      }
    }
    return { updated, unavailable };
  });
}

function normalizedUsage(raw) {
  const usage = {};
  if (!raw) return usage;
  const mapping = { inputTokens: 'inputTokens', outputTokens: 'outputTokens', cachedInputTokens: 'cachedInputTokens',
    cacheWriteInputTokens: 'cacheCreationInputTokens', reasoningOutputTokens: 'reasoningTokens', totalTokens: 'totalTokens' };
  for (const [field, key] of Object.entries(mapping)) {
    if (Number.isFinite(raw[field])) usage[key] = raw[field];
  }
  return usage;
}

function turnInput(text, images = []) {
  return [{ type: 'text', text, text_elements: [] }, ...images.map(item => ({ type: 'image', url: imageUrl(item) }))];
}

function generatedImageReference(item, home, threadId) {
  if (item?.type !== 'imageGeneration' || item.status !== 'completed' || !nativeIdPattern.test(threadId || '') ||
      typeof home !== 'string' || !path.isAbsolute(home) || typeof item.savedPath !== 'string' || !path.isAbsolute(item.savedPath)) return null;
  const filename = path.relative(path.join(home, 'generated_images', threadId), item.savedPath);
  if (!/^[a-z0-9_-]{1,240}\.(?:png|gif)$/i.test(filename)) return null;
  return `generated_images/${threadId}/${filename}`;
}

async function run(command, options) {
  const { cwd, privateCwd, prompt, model, reasoningMode, signal, onEvent, toolsDisabled, nativeSession } = options;
  const logNativeUsage = !nativeSession && options.logNativeUsage === true;
  const imageGeneration = !toolsDisabled && options.imageGeneration !== false;
  const soundGeneration = !toolsDisabled && options.soundGeneration !== false;
  const videoUnderstanding = !toolsDisabled && options.videoUnderstanding === true;
  const nativeSkills = !toolsDisabled && options.nativeSkills === true;
  // Third-party plugins can perform actions outside Convoke's approval flow.
  // Keep the user's own Codex app/plug-in settings only for Full access.
  const nativePlugins = nativeSkills && options.accessMode === 'full';
  let skills;
  const hostCommandAvailable = commandAvailable(options);
  // An empty selection disables execution, including on resumed threads.
  // Convoke's host tools still authorize commands and desktop input separately.
  const environments = hostCommandAvailable ? [{ environmentId: 'local', cwd }] : [];
  const dynamicTools = toolsDisabled ? [] : [...workspace.tools];
  if (nativeSkills) dynamicTools.push(skillDirectory);
  const audio = soundGeneration ? createSoundFiles(options) : null;
  if (audio) dynamicTools.push(soundFiles);
  if (hostCommandAvailable) dynamicTools.push(commandTool, checkTool);
  const mcpTools = toolsDisabled ? [] : options.mcp?.tools || [];
  dynamicTools.push(...mcpTools);
  const reasoning = createReasoningFeed(onEvent);
  const workerRegistrations = [];
  let callWorker;
  const receiveWorkerEvent = createCodexWorkerFeed(onEvent, (workerId, activeTurn) => {
    if (!options.registerNativeWorkerSteer || !callWorker) return;
    const available = deliverySignal => !turnFinished && !signal?.aborted && !deliverySignal?.aborted && Boolean(callWorker);
    const release = options.registerNativeWorkerSteer(workerId, async ({ id, text = '', images = [], attachments }, deliverySignal, transport) => {
      if (!available(deliverySignal) || attachments?.length || (!text.trim() && !images.length)) return false;
      let expectedTurnId = activeTurn();
      if (!expectedTurnId) {
        const page = await callWorker('thread/turns/list', { threadId: workerId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
        const latest = page.data?.[0];
        if (latest?.status !== 'inProgress' || !latest.id) return false;
        expectedTurnId = latest.id;
      }
      if (!available(deliverySignal)) return false;
      try {
        transport?.onSubmitted?.();
        const receipt = await callWorker('turn/steer', { threadId: workerId, expectedTurnId,
          clientUserMessageId: id, input: turnInput(text, images) });
        if (receipt.turnId !== expectedTurnId) throw new Error('Unexpected Codex worker steering receipt.');
        return true;
      } catch (error) {
        if (/no active turn|turn.*(?:mismatch|not active)|method not found/i.test(error.message)) return false;
        throw error;
      }
    });
    if (release) workerRegistrations.push(release);
  });
  const messages = new Map();
  const generatedImages = new Set();
  const pendingCommands = new Map();
  let usage = {};
  // Compaction requests are billed but left out of the thread's total above.
  let compacted = {};
  let compactionsSeen = 0;
  let counting = Promise.resolve();
  let threadLog;
  let nativeUsage;
  let claimedSession;
  let priorUsage;
  let pricingModel = model;
  let threadId;
  let imageHome;
  let activeTurnId;
  let hostBridge;
  let queuedMessages;
  let releaseSteer;
  let rateLimits;
  let turnFinished = false;
  let resolveTurn;
  const completed = new Promise(resolve => { resolveTurn = resolve; });
  function claimSession(id) {
    const key = id.toLowerCase();
    if (key === claimedSession) return;
    if (activeNativeSessions.has(key)) throw new Error('This Codex chat is already running in Convoke.');
    activeNativeSessions.add(key);
    claimedSession = key;
  }
  function message(id) {
    if (!messages.has(id)) messages.set(id, { type: 'agentMessage', text: '', phase: null });
    return messages.get(id);
  }
  function allUsage() {
    const sum = { ...usage };
    for (const [key, value] of Object.entries(compacted)) {
      // A cost is only added to a cost; an unpriced model stays unpriced.
      if (key !== 'estimatedCostUsd' || !usage.totalTokens || usage.estimatedCostUsd != null) sum[key] = (sum[key] ?? 0) + value;
    }
    return sum;
  }
  async function readThreadCompactions() {
    const rows = (await readCompactions(threadLog, threadId)).filter(row => row.turnId === activeTurnId);
    const sum = {};
    for (const row of rows) {
      const usd = estimate(pricingModel, row.usage, { tier: options.serviceTier, request: true });
      for (const [key, value] of Object.entries(row.usage)) sum[key] = (sum[key] ?? 0) + value;
      if (usd != null) sum.estimatedCostUsd = (sum.estimatedCostUsd ?? 0) + usd;
    }
    return { sum, count: rows.length };
  }
  // Codex may announce a compaction a moment before its log has the record.
  function countCompactions() {
    if (!threadLog || !activeTurnId) return counting;
    return counting = counting.then(async () => {
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await new Promise(resolve => setTimeout(resolve, 150));
        const { sum, count } = await readThreadCompactions();
        if (sum.totalTokens > (compacted.totalTokens ?? 0)) {
          compacted = sum;
          onEvent({ type: 'usage', usage: allUsage() });
        }
        if (count >= compactionsSeen) return;
      }
    }).catch(() => { /* Without its log, only the thread's total is known. */ });
  }
  function recordGeneratedImage(item) {
    if (!imageGeneration || item?.type !== 'imageGeneration' || typeof item.id !== 'string' ||
        !['completed', 'failed'].includes(item.status)) return;
    const reference = generatedImageReference(item, imageHome, threadId);
    if (reference && generatedImages.has(reference)) return;
    if (reference) generatedImages.add(reference);
    onEvent({ type: 'image_generation_activity', id: item.id, status: item.status,
      ...(reference && { reference }) });
  }
  function executeHostTool(name, input, toolSignal) {
    if (skills && name === skillDirectory.name) return skills.search(input);
    if (audio && name === soundFiles.name) return audio.saved().then(result => JSON.stringify(result));
    if (name === commandTool.name) return runCommand(input, { ...options, signal: toolSignal });
    if (name === checkTool.name) return checkCommand(input, { ...options, signal: toolSignal });
    if (mcpTools.some(tool => tool.name === name)) return options.mcp.execute(name, input, toolSignal);
    onEvent({ type: 'status', text: `Reading workspace · ${name}` });
    return workspace.readWorkspace(cwd, name, input, file => {
      onEvent({ type: 'workspace_file', path: file, tool: name });
    });
  }
  async function onMessage(msg, send) {
    let p = msg.params || {};
    if (msg.method === 'account/rateLimits/updated') {
      rateLimits = p.rateLimits;
      // An update can leave fields out. Pass on only windows it fully describes.
      if (!rateLimits?.limitId || rateLimits.limitId === 'codex') {
        const windows = rateWindows(rateLimits).filter(row => row?.windowMinutes > 0);
        if (windows.length) options.onRateLimits?.(windows);
      }
      return;
    }
    if (queuedMessages && (msg.id == null || p.threadId === threadId)) { queuedMessages.push([msg, send]); return; }
    if (threadId && p.threadId === threadId && (nativeSession || activeTurnId)) {
      // The server can stream before replying to turn/start. Handle only
      // messages from the turn it actually assigned to this request.
      const incomingTurn = p.turnId || p.turn?.id;
      if (!activeTurnId || (incomingTurn && incomingTurn !== activeTurnId)) {
        if (msg.id != null && msg.method) send({ id: msg.id, error: { code: -32601, message: 'This turn is unavailable in Convoke.' } });
        return;
      }
    }
    if (msg.method === 'serverRequest/resolved' && p.threadId === threadId) {
      pendingCommands.get(p.requestId)?.abort();
      return;
    }
    if (msg.id != null && msg.method) {
      if (nativeSession && !toolsDisabled && msg.method === 'item/tool/call' && threadId && p.threadId === threadId &&
          !p.namespace && p.tool === toolDirectory.name) {
        if (p.arguments?.name === undefined) {
          send({ id: msg.id, result: { contentItems: [{ type: 'inputText', text: JSON.stringify(dynamicTools) }], success: true } });
          return;
        }
        p = { ...p, tool: p.arguments.name, arguments: p.arguments.arguments || {} };
      }
      if (msg.method === 'item/tool/call' && threadId && p.threadId === threadId && !p.namespace &&
          dynamicTools.some(tool => tool.name === p.tool)) {
        let success = true;
        let text;
        try {
          if (pendingCommands.has(msg.id)) return;
          const controller = new AbortController();
          pendingCommands.set(msg.id, controller);
          try {
            const toolSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
            text = await executeHostTool(p.tool, p.arguments, toolSignal);
            if (toolSignal.aborted) return;
          } finally {
            pendingCommands.delete(msg.id);
          }
        }
        catch (err) {
          if (err.name === 'AbortError') return;
          success = false; text = err.message;
        }
        const image = screenshotResult(p.tool, text);
        const contentItems = image ? [
          ...(image.text ? [{ type: 'inputText', text: image.text }] : []),
          { type: 'inputImage', imageUrl: imageUrl(image) },
        ] : [{ type: 'inputText', text }];
        const reminder = options.mcp?.chatReminder?.(p.tool);
        if (reminder) contentItems.push({ type: 'inputText', text: reminder });
        send({ id: msg.id, result: { contentItems, success } });
      } else {
        send({ id: msg.id, error: { code: -32601, message: 'This request is unavailable in Convoke.' } });
      }
      return;
    }
    if (!toolsDisabled && !turnFinished) receiveWorkerEvent(msg.method, p, threadId);
    if (!threadId || p.threadId !== threadId) return;
    // Codex records a follow-up as it hands it to the model.
    if (msg.method === 'item/started' && p.item?.type === 'userMessage') options.commandJobs?.resume();
    if (msg.method === 'thread/tokenUsage/updated') options.commandJobs?.settle();
    if (msg.method === 'item/completed' && p.item?.type === 'contextCompaction' && p.turnId === activeTurnId) {
      compactionsSeen++;
      void countCompactions();
    }
    reasoning.codex(msg.method, p);
    if (activeTurnId && p.turnId === activeTurnId && (msg.method === 'item/started' || msg.method === 'item/completed')) {
      audio?.observe(p.item, msg.method === 'item/completed');
      if (videoUnderstanding && p.item?.type === 'mcpToolCall' && p.item.server === 'codex_apps' &&
          /^video_understanding\.(get_metadata|video_view)$/.test(p.item.tool)) {
        onEvent({ type: 'mcp_tool_activity', activityId: 'video/' + p.item.id, server: 'Video Understanding',
          tool: p.item.tool, status: msg.method === 'item/started' ? 'running' : p.item.status === 'completed' ? 'completed' : 'failed' });
      }
    }
    if (activeTurnId && p.turnId === activeTurnId && msg.method === 'item/completed' && p.item?.type === 'imageView' &&
        typeof p.item.path === 'string') {
      // Record the file Codex opened by its real path, so its picture can be shown.
      try {
        onEvent({ type: 'workspace_file', path: realpathSync.native(path.resolve(cwd, p.item.path)), tool: 'view_image' });
      } catch { /* The picture is already gone, so there is nothing to show. */ }
    }
    if (activeTurnId && p.turnId === activeTurnId && imageGeneration) {
      if (msg.method === 'item/started' && p.item?.type === 'imageGeneration' && typeof p.item.id === 'string') {
        onEvent({ type: 'image_generation_activity', id: p.item.id, status: 'running' });
      }
      if (msg.method === 'item/completed') recordGeneratedImage(p.item);
    }
    if (msg.method === 'item/started' && p.item?.type === 'agentMessage') {
      message(p.item.id).phase = p.item.phase;
    }
    if (msg.method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
      const item = message(p.itemId);
      item.text += p.delta;
      if (item.phase === 'commentary') onEvent({ type: 'assistant_commentary_delta', sectionId: p.itemId, text: p.delta });
      else onEvent({ type: 'text_delta', sectionId: p.itemId, text: p.delta });
    }
    if (msg.method === 'item/completed' && p.item?.type === 'agentMessage') {
      const item = message(p.item.id);
      const text = p.item.text || item.text;
      item.phase = p.item.phase ?? item.phase;
      if (item.phase === 'commentary') {
        if (text !== item.text || questionFromReply(text)) onEvent({ type: 'assistant_commentary', sectionId: p.item.id, text });
      } else if (text.startsWith(item.text) && text.length > item.text.length) {
        onEvent({ type: 'text_delta', sectionId: p.item.id, text: text.slice(item.text.length) });
      }
      item.text = text;
    }
    if (msg.method === 'thread/tokenUsage/updated') {
      const total = normalizedUsage(p.tokenUsage?.total);
      const last = normalizedUsage(p.tokenUsage?.last);
      const previous = usage;
      if (nativeSession?.id) {
        // Totals cover the lifetime of a thread. The first update of this
        // turn gives both the cumulative total and the latest model call.
        priorUsage ??= Object.fromEntries(Object.entries(total).filter(([key]) => key in last)
          .map(([key, count]) => [key, Math.max(0, count - last[key])]));
        usage = Object.fromEntries(Object.entries(total).filter(([key]) => key in priorUsage)
          .map(([key, count]) => [key, Math.max(0, count - priorUsage[key])]));
      } else usage = total;
      // Price only the change since the previous notification. Replays add
      // nothing, and missed notifications cannot turn a sum into a long prompt.
      const delta = {};
      for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheCreationInputTokens']) {
        if (key in usage) delta[key] = usage[key] - (previous[key] ?? 0);
      }
      const request = delta.inputTokens === last.inputTokens && delta.outputTokens === last.outputTokens;
      const usd = estimate(pricingModel, delta, { tier: options.serviceTier, request });
      if (usd != null && (previous.estimatedCostUsd != null || !(previous.inputTokens || previous.outputTokens))) {
        usage.estimatedCostUsd = (previous.estimatedCostUsd ?? 0) + usd;
      }
      if (Number.isSafeInteger(p.tokenUsage?.modelContextWindow)) {
        onEvent({ type: 'context_window', tokens: p.tokenUsage.modelContextWindow });
      }
      const context = (last.inputTokens ?? 0) + (last.outputTokens ?? 0);
      onEvent({ type: 'usage', usage: allUsage(), ...(context > 0 && { context }) });
    }
    if (msg.method === 'error' && p.willRetry) onEvent({ type: 'status', text: 'Codex is reconnecting.' });
    if (msg.method === 'model/rerouted') {
      pricingModel = p.toModel;
      onEvent({ type: 'status', text: `Codex routed this request to ${p.toModel}.` });
    }
    if (msg.method === 'turn/completed') {
      turnFinished = true;
      releaseSteer?.();
      resolveTurn(p.turn);
    }
  }
  try {
    if (typeof nativeSession?.id === 'string') claimSession(nativeSession.id);
    if (nativeSession?.id && nativeSession.adopted && dynamicTools.length) {
      hostBridge = await openCodexHostBridge({ tools: dynamicTools, signal, chatReminder: options.mcp?.chatReminder, execute(name, input, toolSignal) {
        if (!activeTurnId || turnFinished) throw new Error('This Convoke turn is unavailable.');
        return executeHostTool(name, input, toolSignal);
      } });
    }
    return await connect(command, { cwd: privateCwd, signal, onMessage, imageGeneration, soundGeneration, videoUnderstanding, nativePlugins, readConfig: true, envOverrides: hostBridge?.envOverrides,
      onRoutingRetry: () => onEvent({ type: 'status', code: 'codex_workspace_routing_retry',
        text: 'Reconnecting to your ChatGPT workspace…' }),
    }, async (call, account, codexHome, config) => {
      if (account?.type !== 'chatgpt') throw new Error(loginMessage);
      imageHome = codexHome;
      const apps = mediaConfig(config, soundGeneration, videoUnderstanding);
      if (nativeSkills) skills = createCodexSkills(call, cwd, signal, config.features);
      // Config layers merge individual MCP server keys. Override each effective
      // entry before starting a thread so external user MCP tools cannot run.
      const servers = Object.fromEntries(Object.keys(config.mcp_servers || {}).map(key => [key, { enabled: false }]));
      const hostCommandInstructions = hostCommandAvailable
        ? ' The built-in Codex sandbox is read-only. Convoke provides a separate host tool, run_command, for file edits and other local commands in the working folder. ' +
          'Convoke applies its access policy to that tool. If the user asks for file changes, use run_command to apply and verify the authorized changes. ' +
          'For local commands use run_command, never the provider shell or exec_command. ' +
          'For app launches prefer desktop_open when supported. For unlisted apps use run_command to find and launch them. ' +
          'Respect denied approvals and never retry through another tool to bypass them. ' +
          'An open-window list is not an installation inventory. Base any report that a write is blocked on the Convoke approval or host command result.'
        : '';
      const common = {
        cwd: privateCwd, model: model === 'default' ? null : model, modelProvider: 'openai',
        approvalPolicy: 'never', sandbox: 'read-only', config: {
          model_reasoning_summary: 'detailed',
          ...(!nativePlugins && { apps: apps.settings }),
          mcp_servers: servers, web_search: 'disabled', features: { image_generation: imageGeneration,
            ...(!nativePlugins && { apps: apps.apps, plugins: false, remote_plugin: false }),
            computer_use: false, shell_tool: false, unified_exec: false },
        },
        developerInstructions: toolsDisabled ? 'Respond using only the information provided in this request. No desktop or command access is granted for this turn.' :
          (hostBridge ? `You are continuing a linked Codex conversation in Convoke. Use the ${hostBridge.name} MCP server for this turn’s Convoke tools. ` +
            `Its workspace tools operate in ${JSON.stringify(cwd)}, even when the native Codex thread has a different working folder. ` :
            'You are working in Convoke. ') + 'Use list_directory and read_text for files in the linked folder.' +
          hostCommandInstructions +
          (skills ? ' Use matching enabled Codex skills. If needed, use list_codex_skills to discover skills by purpose or name and read their SKILL.md with run_command. Use tool search for their available apps. Respect disabled integrations and Convoke permissions.' : '') +
          (apps.video ? ' For user-selected video analysis, use tool search for Video Understanding (video_understanding.get_metadata and video_understanding.video_view).' +
            ' For an authorized YouTube link, use download_youtube in mp4 mode first. Never pass web URLs to video tools.' +
            ' Inspect only the selected clip. A local path can upload video to OpenAI. Do not upload for offline tasks or simple file operations.' +
            ' For local files call get_metadata once, then reuse its source_ref unchanged for video_view and follow-ups. For an uploaded sediment://file_ pointer use video_view directly.' +
            ' Inspect requested timestamps or sample the full timeline before zooming in. Follow pagination. Request audio only when useful and supported.' +
            ' Ground findings in timestamps. If unavailable, use available frame previews and explain what you could not inspect.' : '') +
          (apps.sound ? ' For requested audio generation, use tool search to find the native Sound app (sound.generate_audio, sound.get_audio_result, sound.extend_audio).' +
            ' Follow the tool instructions. Convoke saves the WAV and matching .dat automatically. Call sound_files after completion to verify local files and link the WAV.' +
            ' Keep continuation files, task IDs and download URLs private. If unavailable, report that instead of synthesizing a substitute.' : '') +
          (dynamicTools.some(tool => tool.name === 'search_web') ? ' Use search_web to find current public sources.' : '') +
          (options.mcp?.computerInstructions ? ' ' + options.mcp.computerInstructions : '') +
          ' Return the requested answer directly.'
      };
      if (nativeSession && !nativeSession.adopted && !toolsDisabled) common.developerInstructions +=
        ' During Convoke turns, convoke_tools can list and call the tools currently available in Convoke.' +
        (apps.sound && nativeSession.id ? ' If sound_files is missing, call it through convoke_tools.' : '') +
        (mcpTools.some(tool => tool.name === questionToolName) ? ` If ${questionToolName} is missing from the thread’s direct tools, call it through convoke_tools to show clickable choices.` : '') +
        (mcpTools.some(tool => tool.name === 'list_subagents') ? ' If list_subagents or read_subagent is missing from this thread’s direct tools, call it through convoke_tools to look up prior worker history.' : '') +
        (mcpTools.some(tool => tool.name === 'send_convoke_chat_message') ? ' If chat messaging tools or replyToMessageId are missing, call the current tools through convoke_tools.' : '') +
        (mcpTools.some(tool => tool.name === workerLaunchToolName) ? ` If ${workerLaunchToolName} is missing from this thread’s direct tools, call it through convoke_tools for independent assignments, including during PC Control.` : '') +
        (mcpTools.some(tool => tool.name === 'computer_start')
          ? ' If a PC Control tool or its current arguments are missing from this thread, list the tools with convoke_tools({}) and use its current PC Control entries. Respect denials and stop requests.' : '') +
        (hostCommandAvailable ? ' If run_command is missing from the thread’s direct tools, call it through convoke_tools.' : '');
      if (!toolsDisabled) common.developerInstructions += ' For multi-step work, give a short public progress update in commentary when starting a new stage. Describe the concrete action or result. Keep private reasoning out of these updates.';
      if (nativeSession?.instructions) common.developerInstructions += '\n\n' + nativeSession.instructions;
      const started = nativeSession ? await openNativeThread(call, options, common, dynamicTools, codexHome, claimSession, hostBridge, environments)
        : await call('thread/start', { ...common, allowProviderModelFallback: false, ephemeral: !logNativeUsage, environments,
          dynamicTools });
      if (logNativeUsage) {
        if (started.thread?.ephemeral !== false || typeof started.thread.id !== 'string' || !nativeIdPattern.test(started.thread.id)) {
          throw new Error('Codex did not confirm a persistent thread for usage logging.');
        }
      } else if (!nativeSession && started.thread?.ephemeral !== true) {
        throw new Error('Codex did not confirm an ephemeral thread. Update your local CLI.');
      }
      threadId = started.thread.id;
      if (typeof started.thread.path === 'string' && path.isAbsolute(started.thread.path)) threadLog = started.thread.path;
      if (logNativeUsage) {
        // A live worker can briefly appear in Codex before it is archived.
        // Older servers may not support naming a thread before its first turn.
        try { await call('thread/name/set', { threadId, name: options.usageLogName || 'Convoke worker' }, 1500); }
        catch { signal?.throwIfAborted(); }
      }
      callWorker = call;
      onEvent({ type: 'status', code: 'codex_workspace_connected', text: `Connected to ${started.model || 'Codex'}.` });
      queuedMessages = [];
      options.preventSteerRestart?.();
      const startedTurn = await call('turn/start', { threadId, environments, summary: 'detailed',
        ...(nativeSession?.messageId && { clientUserMessageId: nativeSession.messageId }),
        serviceTierForTurn: options.serviceTier || 'default', ...(reasoningMode && { effort: reasoningMode }),
        input: [...turnInput(prompt, options.media ?? []), ...(skills ? await skills.mentions(options.skillText) : [])] });
      const expectedTurnId = startedTurn.turn?.id;
      activeTurnId = expectedTurnId;
      if (logNativeUsage) {
        if (typeof activeTurnId !== 'string' || !activeTurnId.trim()) throw new Error('Codex did not confirm the new turn.');
        nativeUsage = { sessionId: threadId, turnId: activeTurnId };
        await onEvent({ type: 'native_usage_session', ...nativeUsage });
      }
      if (nativeSession) {
        if (!expectedTurnId) throw new Error('Codex did not confirm the new turn.');
        onEvent({ type: 'native_turn_started', sessionId: threadId, turnId: activeTurnId });
      }
      const queued = queuedMessages;
      queuedMessages = undefined;
      // Dispatch buffered messages like live stdio events. An early tool call may
      // wait for approval while the user sends more input to the active turn.
      const replay = Promise.all(queued.map(([msg, send]) => onMessage(msg, send)));
      if (!turnFinished && expectedTurnId) releaseSteer = options.registerNativeSteer?.(async ({ id, text, images }, deliverySignal, transport) => {
        if (turnFinished || signal?.aborted || deliverySignal?.aborted) return false;
        try {
          const mentions = skills ? await skills.mentions(text) : [];
          if (turnFinished || signal?.aborted || deliverySignal?.aborted) return false;
          transport?.onSubmitted?.();
          const reply = await call('turn/steer', { threadId, expectedTurnId, clientUserMessageId: id,
            input: [...turnInput(text, images), ...mentions] });
          if (reply.turnId !== expectedTurnId) throw new Error('Unexpected Codex steering receipt.');
          return true;
        } catch (error) {
          if (/no active turn|turn.*(?:mismatch|not active)|method not found/i.test(error.message)) return false;
          throw error;
        }
      });
      await replay;
      const turn = await completed;
      // Read before the log is archived, which moves it.
      if (compactionsSeen) await countCompactions();
      // Only archive the new, single-use logging thread, never a linked
      // conversation or a provider-owned child. Keep the rollout for Tokscale.
      if (nativeUsage && turn.id === nativeUsage.turnId) {
        try { await call('thread/archive', { threadId }, 3000); }
        catch {
          onEvent({ type: 'status', code: 'codex_usage_archive_failed',
            text: 'The usage log was saved but could not be archived in Codex.' });
        }
      }
      if (turn.status !== 'completed') {
        const error = new Error(turn.error?.message || `Codex turn ${turn.status}.`);
        error.code = turn.error?.codexErrorInfo;
        const windows = [rateLimits?.primary, rateLimits?.secondary].filter(row => row?.usedPercent === 100)
          .map(row => ({ remainingPercent: 0, resetAt: row.resetsAt }));
        const limit = detectUsageLimit(error, { windows });
        if (limit) error.usageLimit = limit;
        throw error;
      }
      for (const item of turn.items ?? []) {
        if (item.type === 'reasoning') reasoning.codex('item/completed', { item });
        if (expectedTurnId && turn.id === expectedTurnId) audio?.observe(item, true);
        if (expectedTurnId && turn.id === expectedTurnId) recordGeneratedImage(item);
        if (item.type !== 'agentMessage') continue;
        const streamed = message(item.id);
        streamed.phase = item.phase ?? streamed.phase;
        streamed.text = item.text ?? streamed.text;
      }
      const answer = finalAnswer({ ...turn, items: [...messages.values()] })?.text;
      const links = [...generatedImages].filter(reference => !hasReference(answer, reference))
        .map(reference => `![Generated image](${reference})`);
      if (audio) links.push(...await audio.links(answer));
      const text = [answer, ...links].filter(Boolean).join('\n\n');
      if (!text?.trim()) throw new Error('Codex finished without an answer.');
      return { text, usage: allUsage(), ...(nativeUsage && { nativeUsage }) };
    });
  } catch (error) {
    if (compactionsSeen) await countCompactions();
    if (nativeUsage && !turnFinished) {
      try { await archiveInterruptedLog(command, privateCwd, imageHome, nativeUsage); }
      catch { /* Preserve the original interruption and its usage receipt. */ }
    }
    const writerConflict = claimedSession && /\balready has an active writer\b/i.test(error.message);
    const failure = error instanceof WorkspaceRoutingTimeout
      ? new Error(error.message + ' The message was not sent.', { cause: error })
      : writerConflict
      ? activeWriterError(error, !activeTurnId)
      : error;
    failure.usage = allUsage();
    if (nativeUsage) failure.nativeUsage = nativeUsage;
    throw failure;
  }
  finally {
    callWorker = undefined;
    for (const release of workerRegistrations) release();
    releaseSteer?.();
    try { await hostBridge?.close(); }
    finally { if (claimedSession) activeNativeSessions.delete(claimedSession); }
  }
}

module.exports = { discover, run, profileSkills, forkNative, restoreNativeTitles, normalizedUsage, accountUsage, browserSignIn, checkNativeWriter };
