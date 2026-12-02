'use strict';

const { communicate } = require('./process');
const { imageUrl } = require('../attachments');
const { screenshotResult } = require('./screenshot-result');
const { createReasoningFeed } = require('./reasoning');
const workspace = require('./workspace');
const { commandAvailable, commandTool, runCommand } = require('./command');
const { reasoningModes, usageWindow, usageSummary, imageInputCapability } = require('./capabilities');

// Use a private stdio server, never the shared daemon or its thread list.
const args = ['app-server', '--stdio', '-c', 'web_search="disabled"', '-c', 'notify=[]'];
for (const feature of ['apps', 'plugins', 'hooks', 'multi_agent', 'multi_agent_v2',
  'shell_tool', 'unified_exec', 'computer_use', 'memories', 'image_generation', 'code_mode']) {
  args.push('-c', `features.${feature}=false`);
}
const loginMessage = 'Sign in with your ChatGPT account using codex login.';

async function connect(command, options, work) {
  return communicate(command, args, options, async ({ ask, send }) => {
    let seq = 0;
    const call = (method, params) => {
      const id = ++seq;
      return ask(id, { id, method, params });
    };
    await call('initialize', { clientInfo: { name: 'convoke', title: 'Convoke', version: '1.0.0' },
      capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    const { account } = await call('account/read', { refreshToken: false });
    return work(call, account);
  });
}

async function discover(command, options) {
  return connect(command, options, async (call, account) => {
    if (account?.type !== 'chatgpt') return { authenticated: false, models: [], status: 'sign_in', message: loginMessage };
    const { config } = await call('config/read', { cwd: options.cwd, includeLayers: false });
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

async function accountUsage(command, options) {
  return connect(command, options, async (call, account) => {
    if (account?.type !== 'chatgpt') return { windows: [], status: 'sign_in', message: loginMessage };
    const report = await call('account/rateLimits/read', {});
    const bucket = report.rateLimitsByLimitId?.codex || report.rateLimits;
    const summary = usageSummary([bucket?.primary, bucket?.secondary].filter(Boolean).map(w => {
      const mins = w.windowDurationMins;
      const label = mins === 10080 ? 'Weekly' : mins === 300 ? '5h' : mins > 0 ? `${mins} min` : 'Usage window';
      const reset = Number.isFinite(w.resetsAt) ? new Date(w.resetsAt * 1000).toISOString() : null;
      return usageWindow(label, mins, w.usedPercent, reset);
    }));
    const credits = bucket?.credits ?? report.rateLimits?.credits;
    const balance = typeof credits?.balance === 'string' ? credits.balance.trim() : '';
    const remaining = /^-?\d+(?:\.\d+)?$/.test(balance) ? Number(balance) : NaN;
    if (credits?.unlimited !== true && Number.isFinite(remaining)) {
      return { ...summary, status: 'ready', balance: { kind: 'credits', remaining } };
    }
    return summary;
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

async function run(command, options) {
  const { cwd, privateCwd, prompt, model, reasoningMode, signal, onEvent, toolsDisabled } = options;
  const dynamicTools = toolsDisabled ? [] : [...workspace.tools];
  if (commandAvailable(options)) dynamicTools.push(commandTool);
  const mcpTools = toolsDisabled ? [] : options.mcp?.tools || [];
  dynamicTools.push(...mcpTools);
  const reasoning = createReasoningFeed(onEvent);
  const messages = new Map();
  const pendingCommands = new Map();
  let usage = {};
  let threadId;
  let resolveTurn;
  const completed = new Promise(resolve => { resolveTurn = resolve; });
  function message(id) {
    if (!messages.has(id)) messages.set(id, { text: '', phase: null });
    return messages.get(id);
  }
  async function onMessage(msg, send) {
    const p = msg.params || {};
    if (msg.method === 'serverRequest/resolved' && p.threadId === threadId) {
      pendingCommands.get(p.requestId)?.abort();
      return;
    }
    if (msg.id != null && msg.method) {
      if (msg.method === 'item/tool/call' && threadId && p.threadId === threadId && !p.namespace &&
          dynamicTools.some(tool => tool.name === p.tool)) {
        let success = true;
        let text;
        try {
          if (p.tool === commandTool.name || mcpTools.some(tool => tool.name === p.tool)) {
            if (pendingCommands.has(msg.id)) return;
            const controller = new AbortController();
            pendingCommands.set(msg.id, controller);
            try {
              const toolSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
              text = p.tool === commandTool.name ? await runCommand(p.arguments, { ...options, signal: toolSignal })
                : await options.mcp.execute(p.tool, p.arguments, toolSignal);
            } finally {
              pendingCommands.delete(msg.id);
            }
          }
          else {
            onEvent({ type: 'status', text: `Reading workspace · ${p.tool}` });
            text = await workspace.readWorkspace(cwd, p.tool, p.arguments, file => {
              onEvent({ type: 'workspace_file', path: file, tool: p.tool });
            });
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
        send({ id: msg.id, result: { contentItems, success } });
      } else {
        send({ id: msg.id, error: { code: -32601, message: 'This request is unavailable in Convoke.' } });
      }
      return;
    }
    if (!threadId || p.threadId !== threadId) return;
    reasoning.codex(msg.method, p);
    if (msg.method === 'item/started' && p.item?.type === 'agentMessage') {
      message(p.item.id).phase = p.item.phase;
    }
    if (msg.method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
      const item = message(p.itemId);
      item.text += p.delta;
      if (item.phase === 'commentary') onEvent({ type: 'assistant_commentary_delta', sectionId: p.itemId, text: p.delta });
      else onEvent({ type: 'text_delta', text: p.delta });
    }
    if (msg.method === 'item/completed' && p.item?.type === 'agentMessage') {
      const item = message(p.item.id);
      const text = p.item.text || item.text;
      item.phase = p.item.phase ?? item.phase;
      if (item.phase === 'commentary') {
        if (text !== item.text) onEvent({ type: 'assistant_commentary', sectionId: p.item.id, text });
      } else if (text.startsWith(item.text) && text.length > item.text.length) {
        onEvent({ type: 'text_delta', text: text.slice(item.text.length) });
      }
      item.text = text;
    }
    if (msg.method === 'thread/tokenUsage/updated') {
      usage = normalizedUsage(p.tokenUsage?.total);
      if (Number.isSafeInteger(p.tokenUsage?.modelContextWindow)) {
        onEvent({ type: 'context_window', tokens: p.tokenUsage.modelContextWindow });
      }
      onEvent({ type: 'usage', usage });
    }
    if (msg.method === 'error' && p.willRetry) onEvent({ type: 'status', text: 'Codex is reconnecting.' });
    if (msg.method === 'model/rerouted') onEvent({ type: 'status', text: `Codex routed this request to ${p.toModel}.` });
    if (msg.method === 'turn/completed') resolveTurn(p.turn);
  }
  try {
    return await connect(command, { cwd: privateCwd, signal, onMessage }, async (call, account) => {
      if (account?.type !== 'chatgpt') throw new Error(loginMessage);
      // Config layers merge individual MCP server keys. Override each effective
      // entry before starting a thread so external user MCP tools cannot run.
      const { config } = await call('config/read', { cwd: privateCwd, includeLayers: false });
      const servers = Object.fromEntries(Object.keys(config.mcp_servers || {}).map(key => [key, { enabled: false }]));
      const started = await call('thread/start', {
        cwd: privateCwd, model: model === 'default' ? null : model, modelProvider: 'openai',
        allowProviderModelFallback: false, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only', environments: [],
        selectedCapabilityRoots: [], dynamicTools, config: { mcp_servers: servers, web_search: 'disabled' },
        developerInstructions: toolsDisabled ? 'Respond using only the information provided in this request.' :
          'You are working in Convoke. Use list_directory and read_text for files in the linked folder.' +
          (commandAvailable(options) ? ' Use run_command for local development actions such as edits and network requests.' : '') +
          (dynamicTools.some(tool => tool.name === 'search_web') ? ' Use search_web to find current public sources.' : '') +
          (options.mcp?.computerInstructions ? ' ' + options.mcp.computerInstructions : '') +
          ' Return the requested answer directly.'
      });
      if (started.thread?.ephemeral !== true) throw new Error('Codex did not confirm an ephemeral thread. Update your local CLI.');
      threadId = started.thread.id;
      onEvent({ type: 'status', text: `Connected to ${started.model || 'Codex'}.` });
      await call('turn/start', { threadId, environments: [], summary: 'auto', serviceTierForTurn: options.serviceTier || 'default', ...(reasoningMode && { effort: reasoningMode }),
        input: [{ type: 'text', text: prompt, text_elements: [] }, ...(options.media ?? []).map(item => ({ type: 'image', url: imageUrl(item) }))] });
      const turn = await completed;
      if (turn.status !== 'completed') {
        throw Object.assign(new Error(turn.error?.message || `Codex turn ${turn.status}.`), { code: turn.error?.codexErrorInfo });
      }
      const chunks = [...messages.values()].filter(item => item.phase !== 'commentary');
      const text = chunks.map(item => item.text).join('\n\n');
      if (!text.trim()) throw new Error('Codex finished without an answer.');
      return { text, usage };
    });
  } catch (err) { err.usage = usage; throw err; }
}

module.exports = { discover, run, normalizedUsage, accountUsage };
