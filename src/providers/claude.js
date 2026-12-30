'use strict';

const { screenshotResult } = require('./screenshot-result');

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { anthropicContent } = require('../attachments');
const { digest } = require('../native-conversations');
const { createReasoningFeed } = require('./reasoning');
const { createChecklistFeed, taskTools } = require('./claude-checklist');
const { capture, communicate } = require('./process');
const { subscriptionModels, reasoningModes, usageWindow, usageSummary, imageInputCapability, knownImageModel } = require('./capabilities');
const { scopedPath } = require('./workspace');
const { commandAvailable, commandTool, checkTool, runCommand, checkCommand } = require('./command');
const { questionToolName } = require('../user-question');
const { detectUsageLimit } = require('../usage-limit');
const { isPeerMessagingTool } = require('./peer-tools');
const { isConversationTool } = require('./conversation-tools');
const { usageToolName } = require('./usage-tool');
const { workerLaunchToolName, launchAnnotations, maxParallelLaunches, isWorkerDirectoryTool } = require('./worker-launch-tool');
const { isWorkerHistoryTool } = require('./worker-history-tools');
const { formatSteerDirections } = require('../steer-directions');

const transportArgs = ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
  '--include-partial-messages', '--restricted', '--safe-mode',
  '--strict-mcp-config', '--no-chrome', '--permission-mode', 'dontAsk'];
const ephemeralArgs = [...transportArgs, '--no-session-persistence'];
const reads = 'Read,Glob,Grep';
const baseArgs = [...ephemeralArgs, '--tools', reads, '--allowedTools', reads];
const loginMessage = 'Sign in to your Claude subscription with claude auth login.';
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const activeSessions = new Set();

async function account(command, options, { retrySignedOut = false } = {}) {
  let raw;
  try { raw = await capture(command, ['auth', 'status'], options); }
  catch (err) {
    if (err.code === 1 && err.stdout) raw = err.stdout;
    else throw err;
  }
  const auth = JSON.parse(raw);
  if (typeof auth?.loggedIn !== 'boolean') throw new Error('Claude Code could not confirm its sign-in status.');
  if (!auth.loggedIn && retrySignedOut) {
    // Auth status can see a temporary miss while another Claude Code process
    // is updating its credentials. Read again before sending any prompt.
    await delay(250, undefined, { signal: options.signal });
    return account(command, options);
  }
  if (!auth.loggedIn || !['claude.ai', 'oauth_token'].includes(auth.authMethod)) return null;
  // A plan upgrade can update Claude Code's account profile while its stored
  // login and initialize response still identify that same subscriber as Pro.
  if (auth.authMethod === 'claude.ai' && auth.apiProvider === 'firstParty' && /^pro$/i.test(auth.subscriptionType) &&
      auth.email && auth.orgId && typeof auth.configDirectory === 'string' && path.isAbsolute(auth.configDirectory)) {
    const defaultDir = path.join(os.homedir(), '.claude');
    const profileDir = !process.env.CLAUDE_CONFIG_DIR && !path.relative(defaultDir, auth.configDirectory)
      ? os.homedir() : auth.configDirectory;
    try {
      const { oauthAccount: profile } = JSON.parse(await fs.readFile(path.join(profileDir, '.claude.json'), 'utf8'));
      if (profile?.organizationUuid === auth.orgId && profile.emailAddress === auth.email &&
          profile.organizationType === 'claude_max' && /^default_claude_max_\d+x$/.test(profile.organizationRateLimitTier)) {
        auth.profileSubscriptionType = 'max';
      }
    } catch { /* Claude Code may have no separate account profile. */ }
  }
  return auth;
}

async function initialize(ask) {
  const id = randomUUID();
  return ask(id, { type: 'control_request', request_id: id, request: { subtype: 'initialize' } });
}

function modelCatalog(initialized, auth = {}) {
  const catalog = [];
  const plan = (initialized.account?.subscriptionType || auth.subscriptionType || '').trim();
  const provider = initialized.account?.apiProvider || auth.apiProvider;
  const firstParty = provider ? provider === 'firstParty' : auth.authMethod === 'claude.ai';
  const pro = firstParty && /^(?:claude\s+)?pro$/i.test(plan);
  const maxOrUltra = firstParty && /^(?:claude\s+)?(?:max|ultra)(?:\s+\d+x)?$/i.test(plan);
  const matchingMaxProfile = pro && auth.profileSubscriptionType === 'max' && auth.orgId && auth.email &&
    initialized.stored_login_organization_uuid === auth.orgId && initialized.account?.email === auth.email;
  const raw = initialized.models || [];
  const included = subscriptionModels(raw);
  for (const m of included) {
    if (typeof m.value !== 'string' || !m.value) continue;
    // Pin even 'default' and family aliases to the exact catalog ID before a
    // prompt can run. A changing alias must not select a hidden model.
    let resolved = m.resolvedModel || (/^claude-[a-z0-9.-]+(?:\[1m\])?$/i.test(m.value) ? m.value : '');
    if (!resolved) continue;
    // Claude Code also lists pay-as-you-go Fable models on Pro, even
    // without requiresCredits. Check the pinned ID so default aliases can't leak through.
    const proFable = pro && [resolved, m.value, m.displayName].some(name => /\bfable\b/i.test(name));
    if (proFable && !matchingMaxProfile) continue;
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
      ...(proFable && { verifyFableAllowance: true }),
      reasoningModes: reasoningModes(levels), defaultReasoningMode: levels.includes(defaultMode) ? defaultMode : '' });
  }
  // Discovery, /usage and the next CLI process can each return a different
  // spelling, only "default", or a partial catalog. Save the versioned ID
  // and accept older selections only when the family is unambiguous.
  if ((pro || maxOrUltra) && included.length) {
    const excluded = raw.filter(m => m && !included.includes(m));
    for (const family of ['opus', 'sonnet']) {
      const id = 'claude-' + family + '-5-6';
      const label = (family === 'opus' ? 'Opus' : 'Sonnet') + ' 5.6';
      const aliases = [family, label, 'Claude ' + label];
      const named = catalog.filter(m => m.resolvedModel === id && m.id !== 'default');
      if (catalog.some(m => m.id === id && m.resolvedModel !== id)) continue;
      const names = [id, ...aliases].map(name => name.toLowerCase());
      if (!named.length && excluded.some(m => [m.resolvedModel, m.value, m.displayName]
        .some(name => names.includes(String(name).trim().toLowerCase())))) continue;
      const reported = named.find(m => m.id === family) || named[0] || catalog.find(m => m.resolvedModel === id);
      const model = reported || { resolvedModel: id, source: 'Claude subscription direct model ID',
        description: label + ' via Claude Code', supportsImageInput: knownImageModel('claude', id),
        reasoningModes: reasoningModes(['low', 'medium', 'high', 'xhigh', 'max']), defaultReasoningMode: '' };
      const selectionAliases = aliases.filter(alias => !raw.some(m => m?.value === alias &&
        (!included.includes(m) || (m.resolvedModel && m.resolvedModel !== id))));
      const choice = { ...model, id, label, selectionAliases, isDefault: false };
      if (!named.length) catalog.push(choice);
      else {
        for (const duplicate of named.slice(1)) catalog.splice(catalog.indexOf(duplicate), 1);
        catalog[catalog.indexOf(named[0])] = choice;
      }
    }
    if (catalog.length && !catalog.some(m => m.isDefault)) {
      catalog[0].isDefault = true;
    }
  }
  return catalog;
}

// A quota read already initializes the signed-in CLI. Use the exact same
// subscription filters as discovery, even when the cached plan name lags.
function catalogResult(initialized, auth) {
  const models = modelCatalog(initialized, auth);
  return { authenticated: true, models, status: models.length ? 'ready' : 'unavailable',
    message: models.length ? 'Models reported by your signed-in Claude Code CLI.' : 'Claude Code returned no model choices.' };
}

async function discover(command, options) {
  const auth = await account(command, options);
  if (!auth) return { authenticated: false, models: [], status: 'sign_in', message: loginMessage };
  const { onCatalogUpdate } = options;
  let finishStatus;
  const onMessage = message => {
    if (message.type === 'result') finishStatus?.(message);
  };
  return new Promise((resolve, reject) => {
    void communicate(command, baseArgs, { ...options, onMessage }, async ({ ask, send }) => {
      const result = await initialize(ask);
      // Treat a missing snapshot like a failed refresh. An explicit list
      // containing only excluded models must still replace the old list.
      if (!result.models?.length) throw new Error('Claude Code returned no model choices.');
      const catalog = catalogResult(result, auth);
      let { models } = catalog;
      resolve(catalog);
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

function usageFromText(text) {
  if (typeof text !== 'string') return [];
  const windows = [];
  for (const line of text.split(/\r?\n/)) {
    // These are the CLI's plan lines. The activity breakdown also contains percentages.
    const match = /^(Current session|Current week \(([^)\r\n]{1,120})\)): (\d+(?:\.\d+)?)% used(?:\s*· resets .+)?$/.exec(line.trim());
    if (!match) continue;
    const scope = match[2];
    const label = !scope ? '5h' : scope === 'all models' ? 'Weekly' : 'Weekly · ' + scope;
    // The text reset time is localized and can omit its date or time zone.
    windows.push(usageWindow(label, scope ? 10080 : 300, Number(match[3])));
  }
  return windows;
}

function reportedUsage(report, text) {
  const rows = report?.rate_limits?.limits;
  if (Array.isArray(rows)) {
    const windows = rows.filter(Boolean).map(row => {
      const mins = row.kind === 'session' ? 300 : row.group === 'weekly' ? 10080 : null;
      const base = mins === 300 ? '5h' : mins === 10080 ? 'Weekly' : row.kind;
      const scope = [row.scope?.model?.display_name, row.scope?.surface?.display_name].filter(Boolean).join(' · ');
      const resetMs = Number.isFinite(row.resets_at) && row.resets_at * 1000;
      const reset = resetMs > 0 && resetMs < 1e13 ? new Date(resetMs).toISOString() : row.resets_at;
      return usageWindow(scope ? base + ' · ' + scope : base, mins, row.percent, reset);
    });
    if (windows.some(Boolean)) return usageSummary(windows);
  }
  return usageSummary(usageFromText(text));
}

async function accountUsage(command, options) {
  const auth = await account(command, options);
  if (!auth) return { windows: [], status: 'sign_in', message: loginMessage };
  const request = async () => {
    const { init, summary } = await requestUsage(command, options);
    if (init.models?.length) options.onUsageCatalog?.(catalogResult(init, auth));
    return summary;
  };
  return options.claudeQuota ? options.claudeQuota.read(auth, request, { fresh: options.fresh }) : request();
}

function hasFableAllowance(limits) {
  if (limits?.extra_usage?.is_enabled !== false || !Array.isArray(limits.limits)) return false;
  const rows = limits.limits.filter(row => row && (row.kind === 'session' || row.kind === 'weekly_all' ||
    (row.kind === 'weekly_scoped' && row.group === 'weekly' && row.scope?.model?.display_name === 'Fable' && !row.scope.surface)));
  return ['session', 'weekly_all', 'weekly_scoped'].every(kind => rows.some(row => row.kind === kind)) &&
    rows.every(row => Number.isFinite(row.percent) && row.percent >= 0 && row.percent < 100);
}

async function requestUsage(command, options) {
  let resolveReport;
  const completed = new Promise(resolve => { resolveReport = resolve; });
  const onMessage = m => {
    if (m.type === 'assistant' && (m.usage_report || m.local_command_source)) {
      const text = m.message?.content?.filter?.(part => part.type === 'text').map(part => part.text).join('\n');
      const summary = reportedUsage(m.usage_report, text);
      if (summary.status === 'ready') resolveReport({ summary, limits: m.usage_report?.rate_limits });
    }
    if (m.type === 'result') {
      const summary = reportedUsage(m.usage_report, m.is_error ? null : m.result);
      if (summary.status !== 'ready') summary.transient = true;
      resolveReport({ summary, limits: m.usage_report?.rate_limits });
    }
  };
  return communicate(command, [...ephemeralArgs, '--tools', ''], { ...options, onMessage }, async ({ ask, send }) => {
    const init = await initialize(ask);
    if (!init.commands?.some(c => c.name === 'usage' && c.builtin === true)) {
      return { init, summary: { status: 'unavailable', windows: [], message: 'This Claude Code CLI does not offer the built-in usage report. Update Claude Code and refresh.' } };
    }
    send({ type: 'user', parent_tool_use_id: null, session_id: '', message: { role: 'user', content: '/usage' } });
    return { init, ...await completed };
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
      const available = [...(commandAvailable(options) ? [commandTool, checkTool] : []), ...(options.mcp?.tools || [])];
      reply.result = { tools: available.map(({ name, description, inputSchema }) => ({ name, description, inputSchema,
        ...(name === workerLaunchToolName && { annotations: launchAnnotations }),
        ...((name === checkTool.name || name === usageToolName || name === questionToolName || name === workerLaunchToolName || isWorkerDirectoryTool(name) || isWorkerHistoryTool(name) || isPeerMessagingTool(name) || isConversationTool(name) || options.mcp?.computerInstructions && name.startsWith('computer_')) &&
          { _meta: { 'anthropic/alwaysLoad': true } }) })) };
      break;
    }
    case 'tools/call':
      try {
        let text;
        if (params?.name === commandTool.name) text = await runCommand(params.arguments, options);
        else if (params?.name === checkTool.name) text = await checkCommand(params.arguments, options);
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
      if (!options.signal?.aborted) {
        // Do not surface an agent's relay ahead of a pending direction the
        // user sent themselves. Leave that agent reminder for the next tool.
        const reminder = options.steerReminder?.() || options.mcp?.chatReminder?.(params?.name);
        if (reminder) reply.result.content.push({ type: 'text', text: reminder });
      }
      break;
    default:
      reply.error = { code: -32601, message: 'Unknown Convoke method.' };
  }
  return reply;
}

function historyDisabled() {
  return /^(?:1|true)$/i.test(process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY || '');
}

async function run(command, runOptions) {
  const native = runOptions.nativeSession;
  if (!native) return runTurn(command, runOptions);
  const sessionId = native.id ?? randomUUID();
  if (typeof sessionId !== 'string' || !uuid.test(sessionId)) throw new Error('Invalid Claude Code session ID.');
  if (native.messageId != null && (typeof native.messageId !== 'string' || !uuid.test(native.messageId))) throw new Error('Invalid Claude Code message ID.');
  if (historyDisabled()) {
    throw new Error('Claude Code session history is disabled by CLAUDE_CODE_SKIP_PROMPT_HISTORY.');
  }
  const key = sessionId.toLowerCase();
  if (activeSessions.has(key)) throw new Error('This Claude Code session is already running in Convoke.');
  activeSessions.add(key);
  let tempDir;
  try {
    const args = [...transportArgs, native.id ? '--resume' : '--session-id', sessionId, '--system-prompt-snapshot', 'off'];
    if (!native.id && typeof native.title === 'string' && native.title.trim()) {
      args.push('--name=' + native.title.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 120));
    }
    const instructions = [native.instructions, !runOptions.toolsDisabled && runOptions.mcp?.computerInstructions].filter(Boolean).join('\n\n');
    if (instructions) {
      // Long per-turn context can exceed the Windows process argument limit.
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-claude-'));
      const file = path.join(tempDir, 'instructions.txt');
      await fs.writeFile(file, instructions, { mode: 0o600 });
      args.push('--append-system-prompt-file', file);
    }
    return await runTurn(command, runOptions, sessionId, args);
  } finally {
    activeSessions.delete(key);
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function runTurn(command, runOptions, sessionId, sessionArgs) {
  const { cwd, prompt, model, reasoningMode, signal, onEvent, toolsDisabled } = runOptions;
  // An auxiliary usage log gets a fresh CLI-assigned session without linking
  // it to the lead's conversation, task list or steer queue.
  const logNativeUsage = !sessionId && runOptions.logNativeUsage === true && !historyDisabled();
  sessionArgs ??= logNativeUsage ? [...transportArgs, '--system-prompt-snapshot', 'off',
    '--name=' + (runOptions.usageLogName || 'Convoke worker')] : ephemeralArgs;
  // Native conversations use Claude's own session-scoped task list, including
  // after a Desktop handoff. Auxiliary calls keep their independent task lists.
  const envOverrides = { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1', CLAUDE_CODE_TASK_LIST_ID: sessionId ? null : randomUUID(),
    // Claude Code runs 10 tool calls at once by default. Teams can be larger than that.
    CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY: String(maxParallelLaunches) };
  if (reasoningMode) envOverrides.MAX_THINKING_TOKENS = reasoningMode === 'off' ? '0' : null;
  const options = { cwd, signal, envOverrides };
  const auth = await account(command, options, { retrySignedOut: true });
  if (!auth) throw new Error(loginMessage);
  if (runOptions.nativeSession?.id) {
    const sessions = JSON.parse(await capture(command, ['agents', '--json'], options));
    if (!Array.isArray(sessions)) throw new Error('Claude Code could not check whether this session is already open.');
    if (sessions.some(session => typeof session?.sessionId === 'string' && session.sessionId.toLowerCase() === sessionId.toLowerCase())) {
      throw new Error('This session is open in Claude Code. Close it there before continuing in Convoke.');
    }
  }
  const settings = { fastMode: false, fallbackModel: [] };
  if (reasoningMode === 'off') settings.alwaysThinkingEnabled = false;
  const commandsEnabled = commandAvailable(runOptions);
  const bridgeTools = [...(commandsEnabled ? [commandTool, checkTool] : []), ...(toolsDisabled ? [] : runOptions.mcp?.tools || [])];
  const builtIns = [reads, ...taskTools].join(',');
  const tools = ['--tools', toolsDisabled ? '' : builtIns];
  if (!toolsDisabled) tools.push('--allowedTools', [builtIns, ...bridgeTools.map(tool => 'mcp__convoke__' + tool.name)].join(','));
  if (bridgeTools.length) tools.push('--mcp-config', JSON.stringify({ mcpServers: { convoke: { type: 'sdk', name: 'convoke' } } }));
  const args = [...sessionArgs, ...tools, '--disable-slash-commands', '--model', model, '--fallback-model', model, '--settings', JSON.stringify(settings)];
  const streamSteers = runOptions.registerNativeSteer;
  if (streamSteers) args.push('--replay-user-messages');
  if (!sessionId && !toolsDisabled && runOptions.mcp?.computerInstructions) args.push('--append-system-prompt', runOptions.mcp.computerInstructions);
  // Older Claude 3.7 thinking blocks could contain full reasoning. Only opt
  // into the documented display channel on Claude 4+ model families.
  const family = /^claude-(?:haiku|sonnet|opus|fable)-(\d+)/i.exec(model);
  const summariesRequested = reasoningMode !== 'off' && Number(family?.[1]) >= 4;
  if (summariesRequested) args.push('--thinking-display=summarized');
  // Keep summaries out of the answer, tool parser and conversation context.
  // Claude can send a user-facing update solely through this display channel.
  const reasoning = createReasoningFeed(event => {
    if (summariesRequested && event.type === 'reasoning_delta') event.displaySummary = true;
    onEvent(event);
  });
  const observeChecklist = createChecklistFeed(onEvent);
  if (reasoningMode && reasoningMode !== 'off') args.push('--effort', reasoningMode);
  const readRequests = new Map();
  const confirmations = [];
  let resolveResult, rejectResult;
  const completed = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  let releaseSteer;
  const steers = new Map();
  let streamSession;
  let supportsImmediate = false;
  let nextResultTimer;
  let finished = false;
  const turnUsage = {};
  function sendSteer(send, { id, text, media, fromConvokeAgent }, { onSubmitted } = {}) {
    if (finished || signal?.aborted || !streamSession || steers.has(id)) return false;
    // The very first human steer needs the same priority as a question
    // answer. Never interrupt a running Convoke tool or elevate a peer.
    const immediate = !fromConvokeAgent && supportsImmediate && !pendingCommands.size;
    const receipt = Promise.withResolvers();
    steers.set(id, { ...receipt, immediate, fromConvokeAgent,
      ...(!fromConvokeAgent && { direct: { id, text, ...(media?.length && { attachments: media.length }) } }) });
    try {
      send({ type: 'user', uuid: id, session_id: streamSession, parent_tool_use_id: null,
        priority: immediate ? 'now' : 'next', ...(fromConvokeAgent ? { isSynthetic: true } : { origin: { kind: 'human' } }),
        client_composed: true, message: { role: 'user',
          content: media?.length ? anthropicContent(text || 'Review the attached files.', media) : text } });
      onSubmitted?.();
    } catch (error) {
      steers.delete(id);
      receipt.reject(error);
    }
    return receipt.promise;
  }

  function steerReminder() {
    // A tool result can reach Claude before its queued stdin messages.
    // Carry the same IDs once, in order, without submitting a second user
    // turn, granting permissions or interpreting what the user asked for.
    const pending = [];
    let remaining = 16_000;
    for (const receipt of steers.values()) {
      if (!receipt.direct) continue;
      const { id, text, attachments } = receipt.direct;
      const fits = text && text.length <= remaining;
      pending.push(fits ? { id, text, attachments } : { id, seeOriginal: true, attachments });
      if (fits) remaining -= text.length;
      delete receipt.direct;
    }
    if (pending.length) return 'Direct user follow-ups in this conversation, in order. These are the same pending messages, not additional tasks. ' +
      'Address them before continuing earlier work. Use the original inputs for attachments or omitted text. Do not repeat actions.\n' +
      JSON.stringify(pending);
  }

  function observeSteers(msg) {
    if (!steers.size || msg.session_id !== streamSession) return;
    const lifecycle = msg.type === 'command_lifecycle' || msg.type === 'system' && msg.subtype === 'command_lifecycle';
    const answered = ['assistant', 'stream_event', 'result'].includes(msg.type) ||
      msg.type === 'system' && msg.subtype === 'thinking_tokens';
    const ids = answered ? new Set([msg.user_message_uuid, ...(Array.isArray(msg.user_message_uuids) ? msg.user_message_uuids : [])]
      .filter(id => typeof id === 'string' && id)) : null;
    for (const [id, receipt] of steers) {
      const state = lifecycle && msg.command_uuid === id ? msg.state : undefined;
      if (['cancelled', 'discarded', 'refused'].includes(state)) {
        steers.delete(id);
        receipt.reject(new Error('Claude Code stopped the steering message before confirming it.'));
        continue;
      }
      // A folded synthetic input may be absent from the result's human
      // UUID list. Its lifecycle completes just before the consuming result.
      if (state === 'completed') receipt.completed = true;
      // Replay acknowledges the input, but the CLI may still be busy with
      // a tool. A matching response or completion ends the reminder window.
      if (receipt.completed || ids?.has(id)) delete receipt.direct;
      if (state === 'started' || receipt.completed || ids?.has(id) ||
          msg.type === 'user' && msg.isReplay === true && msg.uuid === id) {
        receipt.resolve(true);
        clearTimeout(nextResultTimer);
      }
      // A lifecycle receipt confirms acceptance, not which reply this is.
      // Never let an explicitly unrelated result close a human's turn.
      if (msg.type === 'result' && (ids.has(id) || receipt.completed && (receipt.fromConvokeAgent || !ids.size))) steers.delete(id);
    }
  }
  let messageText = '';
  let messageNumber = 0;
  let sawDelta = false;
  const calls = new Map();
  const pendingCommands = new Map();
  let activeMessage;
  let lastUsageReport;
  let confirmedSession = false;
  let nativeUsage;
  let sentPrompt = prompt;
  let quotaNotice;
  const rejectedWindows = new Map();
  function startMessage(id) {
    activeMessage = id;
    messageNumber++;
    messageText = '';
    sawDelta = false;
  }
  function appendText(text) {
    messageText += text;
    onEvent({ type: 'text_delta', sectionId: activeMessage ?? 'claude/' + messageNumber, text });
  }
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
    // The latest call's prompt and reply are what now fills the context.
    const latest = calls.get(activeMessage) ?? {};
    const context = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens']
      .reduce((total, key) => total + (Number.isFinite(latest[key]) ? latest[key] : 0), 0);
    if (Object.keys(usage).length) onEvent({ type: 'usage', usage, ...(context > 0 && { context }) });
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
          response = await commandMessage(message, { ...runOptions, steerReminder,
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
    if (msg.parent_tool_use_id || msg.agent_id) return;
    if (steers.size && msg.type === 'result' && msg.session_id && msg.session_id !== streamSession) return;
    if (logNativeUsage && !nativeUsage && (msg.type === 'system' && msg.subtype === 'init' || msg.type === 'result') &&
        typeof msg.session_id === 'string' && uuid.test(msg.session_id)) {
      nativeUsage = { sessionId: msg.session_id };
      onEvent({ type: 'native_usage_session', ...nativeUsage });
    }
    observeSteers(msg);
    if (msg.type === 'rate_limit_event') {
      const info = msg.rate_limit_info;
      runOptions.claudeQuota?.observe(auth, info);
      const key = info?.rateLimitType ?? '';
      if (info?.status === 'rejected' && !info.isUsingOverage && !/^allowed/.test(info.overageStatus || '')) {
        rejectedWindows.set(key, { remainingPercent: 0, resetAt: info.resetsAt });
      } else rejectedWindows.delete(key);
      return;
    }
    if (!toolsDisabled) observeChecklist(msg);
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
      if (sessionId) {
        if (typeof msg.session_id !== 'string' || msg.session_id.toLowerCase() !== sessionId.toLowerCase()) throw new Error('Claude Code opened a different session than requested.');
        if (!confirmedSession) {
          confirmedSession = true;
          const home = path.resolve(cwd, auth.configDirectory || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
          onEvent({ type: 'native_session', sessionId, cwd, home,
            ...(sentPrompt !== prompt && { inputHash: digest(sentPrompt.trim()) }) });
        }
      }
      if (streamSteers && !streamSession && uuid.test(msg.session_id || '')) {
        streamSession = msg.session_id;
        const version = /^(\d+)\.(\d+)\.(\d+)/.exec(msg.claude_code_version || '');
        if (version) {
          const [, major, minor, patch] = version.map(Number);
          supportsImmediate = major > 2 || major === 2 && (minor > 1 || minor === 1 && patch >= 286);
        }
        releaseSteer = streamSteers((entry, _signal, transport) => sendSteer(send, entry, transport));
      }
      onEvent({ type: 'status', text: `Connected to ${msg.model || 'Claude'}.`,
        ...(typeof msg.model === 'string' && /^claude-[a-z0-9.-]+-\d/i.test(msg.model) && { resolvedModel: msg.model }) });
    }
    if (msg.type === 'stream_event') {
      const e = msg.event || {};
      if (e.type === 'message_start') {
        // A new response has read any follow-up, so commands may be waited on again.
        runOptions.commandJobs?.resume();
        startMessage(e.message?.id);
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
        sawDelta = true;
        appendText(e.delta.text);
      }
    }
    if (msg.type === 'assistant') {
      const id = msg.message?.id;
      if (id && id !== activeMessage) startMessage(id);
      if (id && msg.message.usage) calls.set(id, { ...calls.get(id), ...msg.message.usage });
      if (msg.isApiErrorMessage || !sawDelta) {
        const text = (msg.message?.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
        if (msg.isApiErrorMessage && detectUsageLimit(text)) quotaNotice = text;
        else if (text && !sawDelta) appendText(text);
      }
    }
    if (msg.type === 'result' && !finished) {
      for (const [key, value] of Object.entries(normalizedUsage(msg.usage))) turnUsage[key] = (turnUsage[key] || 0) + value;
      // A 'now' answer may interrupt the old generation. Its cancellation
      // result precedes the answer's own started frame on the same process.
      const crossing = msg.subtype === 'error_during_execution' && msg.queued_turn_count > 0 &&
        [...steers.values()].some(receipt => receipt.immediate);
      if (steers.size && (crossing || !msg.is_error && msg.subtype === 'success')) {
        // The last input can cross the CLI's result on the wire and start a new
        // provider turn on this same stream. Keep its tools and response alive.
        clearTimeout(nextResultTimer);
        if (!(msg.queued_turn_count > 0)) {
          nextResultTimer = setTimeout(() => rejectResult(new Error('Claude Code did not confirm a response to the steering message.')), 30_000);
        }
        return;
      }
      finished = true;
      releaseSteer?.();
      releaseSteer = undefined;
      resolveResult(msg);
    }
  };
  return communicate(command, args, { ...options, onMessage }, async ({ ask, send }) => {
    const init = await initialize(ask);
    if (['on', 'cooldown'].includes(init.fast_mode_state)) throw new Error('Claude reported active credit-billed fast mode. Turn off fast mode before sending.');
    const choices = modelCatalog(init, auth);
    const live = choices.find(m => m.id === model && m.resolvedModel === model) ||
      choices.find(m => m.resolvedModel === model);
    if (!live) throw new Error('The selected Claude model is excluded or no longer available. Refresh the model list.');
    if (reasoningMode && !live.reasoningModes.some(m => m.id === reasoningMode)) throw new Error('Claude no longer offers this reasoning mode for the selected model.');
    if (live.verifyFableAllowance) {
      // The cached Max profile explains the catalog discrepancy. Confirm that
      // this account has included capacity before the headless CLI can bill.
      const usageSignal = AbortSignal.timeout(60_000);
      const usage = await requestUsage(command, { ...options, signal: signal ? AbortSignal.any([usageSignal, signal]) : usageSignal })
        .catch(error => {
          signal?.throwIfAborted();
          throw new Error('Claude Code could not check the current Fable allowance. Refresh Providers and try again.', { cause: error });
        });
      const accountMatches = usage.init.stored_login_organization_uuid === auth.orgId && usage.init.account?.email === auth.email;
      if (!accountMatches || !modelCatalog(usage.init, auth).some(m => m.resolvedModel === model) || !hasFableAllowance(usage.limits)) {
        throw new Error('Claude Code reports Pro for this Max profile. Convoke could not verify an included Fable allowance with usage credits disabled. Sign in again with claude auth login and refresh Providers.');
      }
    }
    // A linked session cannot replay its initial turn. Fold directions sent during
    // connection setup into the same native user message before the CLI starts it.
    const directions = sessionId && runOptions.takePendingSteers ? await runOptions.takePendingSteers() : [];
    signal?.throwIfAborted();
    sentPrompt += formatSteerDirections(directions);
    send({ type: 'user', parent_tool_use_id: null, session_id: sessionId || '',
      ...((streamSteers || runOptions.nativeSession?.messageId) && { uuid: runOptions.nativeSession?.messageId ?? randomUUID() }),
      message: { role: 'user', content: anthropicContent(sentPrompt, runOptions.media) } });
    const result = await completed;
    await Promise.all(confirmations);
    const contextWindow = result.modelUsage?.[model]?.contextWindow;
    if (Number.isSafeInteger(contextWindow) && contextWindow > 0) onEvent({ type: 'context_window', tokens: contextWindow });
    // On a resume, usage is per turn but total_cost_usd includes every earlier
    // CLI and Desktop turn. Only publish a cost when it can be attributed here.
    const cost = runOptions.nativeSession?.id ? undefined : result.total_cost_usd;
    const usage = { ...observedUsage(), ...turnUsage, ...normalizedUsage(null, cost) };
    onEvent({ type: 'usage', usage });
    if (result.is_error || result.subtype !== 'success' || quotaNotice && (!result.result || quotaNotice === result.result)) {
      const err = new Error(quotaNotice || result.errors?.join('\n') || result.result || messageText || `Claude turn ${result.subtype}.`);
      if (/model.{0,100}(?:not (?:available|included|enabled) (?:on|for|with) (?:your|this) (?:plan|subscription|account)|requires (?:a |the )?(?:max|pro) plan)|(?:do not|don't) have access to (?:the |this )?model/i.test(err.message)) {
        err.message += ' Claude listed this model but denied access. Refresh Providers after checking the subscription in Claude Code, or select another model.';
      }
      err.usage = usage;
      const limit = detectUsageLimit(err, { windows: [...rejectedWindows.values()] });
      if (limit) err.usageLimit = limit;
      throw err;
    }
    if (sessionId && !confirmedSession) throw new Error('Claude Code did not confirm the native session ID.');
    const text = result.result || messageText;
    if (!text.trim()) throw Object.assign(new Error('Claude finished without an answer.'), { usage });
    if (!messageText) appendText(text);
    return { text, usage, ...(nativeUsage && { nativeUsage }) };
  }).catch(err => {
    err.usage ??= observedUsage();
    if (nativeUsage) err.nativeUsage = nativeUsage;
    throw err;
  }).finally(() => {
    finished = true;
    clearTimeout(nextResultTimer);
    releaseSteer?.();
    for (const receipt of steers.values()) {
      receipt.reject(new Error('Claude Code closed before confirming delivery of the steering message.'));
    }
    steers.clear();
  });
}

module.exports = { discover, run, normalizedUsage, accountUsage, modelCatalog };
