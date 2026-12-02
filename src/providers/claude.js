'use strict';

const { screenshotResult } = require('./screenshot-result');

const { randomUUID } = require('node:crypto');
const { anthropicContent } = require('../attachments');
const { createReasoningFeed } = require('./reasoning');
const { capture, communicate } = require('./process');
const { reasoningModes, usageWindow, usageSummary, imageInputCapability, knownImageModel } = require('./capabilities');
const { scopedPath } = require('./workspace');
const { commandAvailable, commandTool, runCommand } = require('./command');

const transportArgs = ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
  '--include-partial-messages', '--no-session-persistence', '--restricted', '--safe-mode',
  '--strict-mcp-config', '--no-chrome', '--permission-mode', 'dontAsk'];
const reads = 'Read,Glob,Grep';
const baseArgs = [...transportArgs, '--tools', reads, '--allowedTools', reads];
const loginMessage = 'Sign in to your Claude subscription with claude auth login.';

async function account(command, options) {
  let raw;
  try { raw = await capture(command, ['auth', 'status'], options); }
  catch (err) {
    if (err.code === 1 && err.stdout) raw = err.stdout;
    else throw err;
  }
  const auth = JSON.parse(raw);
  return auth.loggedIn === true && ['claude.ai', 'oauth_token'].includes(auth.authMethod);
}

async function initialize(ask) {
  const id = randomUUID();
  return ask(id, { type: 'control_request', request_id: id, request: { subtype: 'initialize' } });
}

function modelCatalog(initialized) {
  const catalog = [];
  const plan = initialized.account?.subscriptionType || '';
  for (const m of initialized.models || []) {
    if (typeof m.value !== 'string' || !m.value) continue;
    // Pin even 'default' and family aliases to the exact catalog ID before a
    // prompt can run. A changing alias must not select a hidden model.
    let resolved = m.resolvedModel || (/^claude-[a-z0-9.-]+(?:\[1m\])?$/i.test(m.value) ? m.value : '');
    if (!resolved || /fable/i.test([resolved, m.value, m.displayName].join(' '))) continue;
    const creditLabel = [m.displayName, m.description].join(' ');
    if (m.creditOnly === true || m.requiresUsageCredits === true || /\brequires (?:usage credits|extra usage)\b|\busage credits only\b/i.test(creditLabel)) continue;
    const extended = /\[1m\]/i.test(m.value) || /\[1m\]/i.test(resolved);
    if (extended && !/\[1m\]/i.test(resolved)) resolved += '[1m]';
    if (extended && /sonnet-4-6/i.test(resolved)) continue;
    if (extended && /opus-4-6/i.test(resolved) && !/\b(max|ultra|team|enterprise)\b/i.test(plan)) continue;
    const levels = m.supportsEffort !== false && Array.isArray(m.supportedEffortLevels) ? [...m.supportedEffortLevels] : [];
    if (m.supportsThinkingOff === true) levels.unshift('off');
    // Claude Code's documented defaults for these models. The restricted CLI
    // skips local settings. Discovery also checks the CLI for managed overrides.
    const override = process.env.CLAUDE_CODE_EFFORT_LEVEL?.trim().toLowerCase();
    const defaultMode = override === 'ultracode' ? 'xhigh' : override ||
      (/^claude-(?:opus|sonnet|haiku)-5-5(?:\[1m\])?$/i.test(resolved) ? 'medium' : '');
    catalog.push({ id: m.value, label: m.displayName || m.value, description: m.description || '',
      resolvedModel: resolved, source: 'Claude Code supportedModels', supportsImageInput: imageInputCapability(m) ?? knownImageModel('claude', resolved), isDefault: m.value === 'default',
      reasoningModes: reasoningModes(levels), defaultReasoningMode: levels.includes(defaultMode) ? defaultMode : '' });
  }
  return catalog;
}

async function discover(command, options) {
  if (!await account(command, options)) return { authenticated: false, models: [], status: 'sign_in', message: loginMessage };
  const { onCatalogUpdate } = options;
  let finishStatus;
  const onMessage = message => {
    if (message.type === 'result') finishStatus?.(message);
  };
  return new Promise((resolve, reject) => {
    void communicate(command, baseArgs, { ...options, onMessage }, async ({ ask, send }) => {
      const result = await initialize(ask);
      let models = modelCatalog(result);
      resolve({ authenticated: true, models, status: models.length ? 'ready' : 'unavailable',
        message: models.length ? 'Models reported by your signed-in Claude Code CLI.' : 'Claude Code returned no model choices.' });
      if (!onCatalogUpdate || !result.commands?.some(command => command.name === 'effort' && command.builtin === true)) return;

      const candidates = models.filter(model => model.reasoningModes.length && (model.isDefault || model.defaultReasoningMode));
      for (const model of new Set(candidates.map(candidate => candidate.resolvedModel))) {
        const id = randomUUID();
        const selected = await ask(id, { type: 'control_request', request_id: id, request: { subtype: 'set_model', model } }, 3500);
        if (selected?.model !== model) continue;
        let timeout;
        const status = await new Promise(resolveStatus => {
          timeout = setTimeout(() => resolveStatus(null), 3500);
          finishStatus = resolveStatus;
          send({ type: 'user', parent_tool_use_id: null, session_id: '', message: { role: 'user', content: '/effort status' } });
        }).finally(() => {
          clearTimeout(timeout);
          finishStatus = undefined;
        });
        if (!status || status.is_error || status.usage?.input_tokens !== 0 || status.usage?.output_tokens !== 0) break;
        const match = /^Effort level: (?:auto \(currently ([a-z]+)\)|([a-z]+))$/i.exec(status.result?.trim() ?? '');
        if (!match) continue;
        const mode = (match[1] ?? match[2]).toLowerCase();
        const updated = models.map(item => {
          if (item.resolvedModel !== model) return item;
          const defaultReasoningMode = item.reasoningModes.some(level => level.id === mode) ? mode : '';
          return item.defaultReasoningMode === defaultReasoningMode ? item : { ...item, defaultReasoningMode };
        });
        if (updated.some((item, index) => item !== models[index])) {
          models = updated;
          onCatalogUpdate(models);
        }
      }
    }).catch(reject);
  });
}

async function accountUsage(command, options) {
  if (!await account(command, options)) return { windows: [], status: 'sign_in', message: loginMessage };
  let resolveReport;
  const completed = new Promise(resolve => { resolveReport = resolve; });
  const onMessage = m => {
    if (m.type === 'assistant' && m.usage_report) resolveReport(m.usage_report);
    if (m.type === 'result') resolveReport(null);
  };
  return communicate(command, baseArgs, { ...options, onMessage }, async ({ ask, send }) => {
    const init = await initialize(ask);
    if (!init.commands?.some(c => c.name === 'usage' && c.builtin === true)) return usageSummary([]);
    send({ type: 'user', parent_tool_use_id: null, session_id: '', message: { role: 'user', content: '/usage' } });
    const report = await completed;
    const rows = report?.rate_limits?.limits || [];
    return usageSummary(rows.map(row => {
      const mins = row.kind === 'session' ? 300 : row.group === 'weekly' ? 10080 : null;
      const base = mins === 300 ? '5h' : mins === 10080 ? 'Weekly' : row.kind;
      const scope = [row.scope?.model?.display_name, row.scope?.surface?.display_name].filter(Boolean).join(' · ');
      return usageWindow(scope ? base + ' · ' + scope : base, mins, row.percent, row.resets_at);
    }));
  });
}

// Claude reports uncached input separately. Convoke input includes the cache
// reads/writes; these are a breakdown and must not be added to totals again.
function normalizedUsage(raw, cost) {
  const usage = {};
  if (Number.isFinite(cost)) usage.reportedCostUsd = cost;
  if (!raw) return usage;
  if (Number.isFinite(raw.cache_read_input_tokens)) usage.cachedInputTokens = raw.cache_read_input_tokens;
  if (Number.isFinite(raw.cache_creation_input_tokens)) usage.cacheCreationInputTokens = raw.cache_creation_input_tokens;
  if (Number.isFinite(raw.input_tokens)) usage.inputTokens = raw.input_tokens + (usage.cachedInputTokens || 0) + (usage.cacheCreationInputTokens || 0);
  if (Number.isFinite(raw.output_tokens)) usage.outputTokens = raw.output_tokens;
  if (Number.isFinite(raw.reasoning_tokens)) usage.reasoningTokens = raw.reasoning_tokens;
  if (Number.isFinite(usage.inputTokens) && Number.isFinite(usage.outputTokens)) usage.totalTokens = usage.inputTokens + usage.outputTokens;
  return usage;
}

// Claude forwards SDK MCP messages over the same private stdio transport as
// its ordinary events. Only the application executes the advertised command.
async function commandMessage(message, options) {
  const reply = { jsonrpc: '2.0', id: message?.id };
  const params = message?.params;
  switch (message?.method) {
    case 'initialize':
      reply.result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'convoke', version: '1.0.0' } };
      break;
    case 'notifications/initialized':
    case 'notifications/cancelled':
    case 'ping':
      reply.result = {};
      break;
    case 'tools/list': {
      const available = [...(commandAvailable(options) ? [commandTool] : []), ...(options.mcp?.tools || [])];
      reply.result = { tools: available.map(({ name, description, inputSchema }) => ({ name, description, inputSchema,
        ...(options.mcp?.computerInstructions && name.startsWith('computer_') && { _meta: { 'anthropic/alwaysLoad': true } }) })) };
      break;
    }
    case 'tools/call':
      try {
        let text;
        if (params?.name === commandTool.name) text = await runCommand(params.arguments, options);
        else if (options.mcp?.tools.some(tool => tool.name === params?.name)) {
          text = await options.mcp.execute(params.name, params.arguments, options.signal);
        } else throw new Error('Unknown Convoke tool.');
        const image = screenshotResult(params.name, text);
        reply.result = { content: image ? [
          ...(image.text ? [{ type: 'text', text: image.text }] : []),
          { type: 'image', mimeType: image.mime, data: image.base64 },
        ] : [{ type: 'text', text }] };
      } catch (err) {
        reply.result = { isError: true, content: [{ type: 'text', text: err.message }] };
      }
      break;
    default:
      reply.error = { code: -32601, message: 'Unknown Convoke method.' };
  }
  return reply;
}

async function run(command, runOptions) {
  const { cwd, prompt, model, reasoningMode, signal, onEvent, toolsDisabled } = runOptions;
  const envOverrides = { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' };
  if (reasoningMode) envOverrides.MAX_THINKING_TOKENS = reasoningMode === 'off' ? '0' : null;
  const options = { cwd, signal, envOverrides };
  if (!await account(command, options)) throw new Error(loginMessage);
  const settings = { fastMode: false, fallbackModel: [] };
  if (reasoningMode === 'off') settings.alwaysThinkingEnabled = false;
  const commandsEnabled = commandAvailable(runOptions);
  const bridgeTools = [...(commandsEnabled ? [commandTool] : []), ...(toolsDisabled ? [] : runOptions.mcp?.tools || [])];
  const tools = ['--tools', toolsDisabled ? '' : reads];
  if (!toolsDisabled) tools.push('--allowedTools', [reads, ...bridgeTools.map(tool => 'mcp__convoke__' + tool.name)].join(','));
  if (bridgeTools.length) tools.push('--mcp-config', JSON.stringify({ mcpServers: { convoke: { type: 'sdk', name: 'convoke' } } }));
  const args = [...transportArgs, ...tools, '--disable-slash-commands', '--model', model, '--fallback-model', model, '--settings', JSON.stringify(settings)];
  if (!toolsDisabled && runOptions.mcp?.computerInstructions) args.push('--append-system-prompt', runOptions.mcp.computerInstructions);
  // Older Claude 3.7 thinking blocks could contain full reasoning. Only opt
  // into the documented display channel on Claude 4+ model families.
  const family = /^claude-(?:haiku|sonnet|opus)-(\d+)/i.exec(model);
  const summariesRequested = reasoningMode !== 'off' && Number(family?.[1]) >= 4;
  if (summariesRequested) args.push('--thinking-display=summarized');
  const reasoning = createReasoningFeed(onEvent);
  if (reasoningMode && reasoningMode !== 'off') args.push('--effort', reasoningMode);
  const readRequests = new Map();
  const confirmations = [];
  let resolveResult;
  const completed = new Promise(resolve => { resolveResult = resolve; });
  let streamed = '';
  let sawDelta = false;
  const calls = new Map();
  const pendingCommands = new Map();
  let activeMessage;
  let lastUsageReport;
  function observedUsage() {
    const combined = {};
    for (const raw of calls.values()) {
      for (const [key, value] of Object.entries(normalizedUsage(raw))) combined[key] = (combined[key] ?? 0) + value;
    }
    return combined;
  }
  function publishUsage() {
    const usage = observedUsage();
    const signature = JSON.stringify(usage);
    if (signature === lastUsageReport) return;
    lastUsageReport = signature;
    if (Object.keys(usage).length) onEvent({ type: 'usage', usage });
  }
  const onMessage = async (msg, send) => {
    if (msg.type === 'control_cancel_request') {
      pendingCommands.get(msg.request_id)?.controller.abort();
      return;
    }
    if (msg.type === 'control_request') {
      if (bridgeTools.length && msg.request?.subtype === 'mcp_message' && msg.request.server_name === 'convoke') {
        const message = msg.request.message;
        if (message?.method === 'notifications/cancelled') {
          for (const pending of pendingCommands.values()) {
            if (pending.mcpId === message.params?.requestId) pending.controller.abort();
          }
        }
        const controller = new AbortController();
        if (pendingCommands.has(msg.request_id)) return;
        pendingCommands.set(msg.request_id, { controller, mcpId: message?.id });
        let response;
        try {
          response = await commandMessage(message, { ...runOptions,
            signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal });
        } finally {
          pendingCommands.delete(msg.request_id);
        }
        if (controller.signal.aborted || signal?.aborted) return;
        send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id,
          response: { mcp_response: response } } });
      } else {
        send({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id,
          error: 'This Claude control request is unavailable in Convoke.' } });
      }
      return;
    }
    if (msg.parent_tool_use_id) return;
    reasoning.claude(msg, summariesRequested);
    if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
      for (const block of msg.message.content) {
        if (block.type === 'tool_use' && block.name === 'Read' && typeof block.input?.file_path === 'string') {
          readRequests.set(block.id, block.input.file_path);
        }
      }
    }
    if (msg.type === 'user' && Array.isArray(msg.message?.content)) {
      for (const block of msg.message.content) {
        const requested = readRequests.get(block.tool_use_id);
        if (block.type !== 'tool_result' || !requested) continue;
        readRequests.delete(block.tool_use_id);
        if (!block.is_error) confirmations.push(scopedPath(cwd, requested).then(file => {
          onEvent({ type: 'workspace_file', path: file, tool: 'Read' });
        }).catch(() => {}));
      }
    }
    if (msg.type === 'system' && msg.subtype === 'init') {
      onEvent({ type: 'status', text: `Connected to ${msg.model || 'Claude'}.` });
    }
    if (msg.type === 'stream_event') {
      const e = msg.event || {};
      if (e.type === 'message_start') {
        sawDelta = false;
        activeMessage = e.message?.id;
        if (activeMessage && e.message.usage) {
          calls.set(activeMessage, e.message.usage);
          publishUsage();
        }
      }
      if (e.type === 'message_delta' && activeMessage && e.usage) {
        calls.set(activeMessage, { ...calls.get(activeMessage), ...e.usage });
        publishUsage();
      }
      if (e.type === 'content_block_start' && e.content_block?.type === 'tool_use' && ['Read', 'Grep', 'Glob'].includes(e.content_block.name)) {
        onEvent({ type: 'status', text: `Reading workspace · ${e.content_block.name}` });
      }
      if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
        streamed += e.delta.text;
        sawDelta = true;
        onEvent({ type: 'text_delta', text: e.delta.text });
      }
    }
    if (msg.type === 'assistant' && msg.message?.id && msg.message.usage) {
      calls.set(msg.message.id, { ...calls.get(msg.message.id), ...msg.message.usage });
    }
    if (msg.type === 'assistant' && !sawDelta) {
      const text = (msg.message?.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
      if (text) { streamed += text; onEvent({ type: 'text_delta', text }); }
    }
    if (msg.type === 'result') resolveResult(msg);
  };
  return communicate(command, args, { ...options, onMessage }, async ({ ask, send }) => {
    const init = await initialize(ask);
    if (['on', 'cooldown'].includes(init.fast_mode_state)) throw new Error('Claude reported active credit-billed fast mode. Turn off fast mode before sending.');
    const live = modelCatalog(init).find(m => m.resolvedModel === model);
    if (!live) throw new Error('The selected Claude model is excluded or no longer available. Refresh the model list.');
    if (reasoningMode && !live.reasoningModes.some(m => m.id === reasoningMode)) throw new Error('Claude no longer offers this reasoning mode for the selected model.');
    send({ type: 'user', parent_tool_use_id: null, session_id: '', message: { role: 'user', content: anthropicContent(prompt, runOptions.media) } });
    const result = await completed;
    await Promise.all(confirmations);
    const contextWindow = result.modelUsage?.[model]?.contextWindow;
    if (Number.isSafeInteger(contextWindow) && contextWindow > 0) onEvent({ type: 'context_window', tokens: contextWindow });
    const usage = { ...observedUsage(), ...normalizedUsage(result.usage, result.total_cost_usd) };
    onEvent({ type: 'usage', usage });
    if (result.is_error || result.subtype !== 'success') {
      const err = new Error(result.errors?.join('\n') || result.result || streamed || `Claude turn ${result.subtype}.`);
      err.usage = usage;
      throw err;
    }
    const text = result.result || streamed;
    if (!text.trim()) throw Object.assign(new Error('Claude finished without an answer.'), { usage });
    if (!streamed) onEvent({ type: 'text_delta', text });
    return { text, usage };
  }).catch(err => {
    err.usage ??= observedUsage();
    throw err;
  });
}

module.exports = { discover, run, normalizedUsage, accountUsage, modelCatalog };
