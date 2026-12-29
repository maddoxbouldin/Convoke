'use strict';

const { createHash, randomBytes, randomInt, timingSafeEqual } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const http = require('node:http');
const { isIPv4 } = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { liveRoomAddresses } = require('./live-room');
const { HOST_PATTERN, ROOM_PATH, checkRoute, waitForRoute } = require('./live-room-internet');
const { startQuickTunnel, QuickTunnelError } = require('./quick-tunnel');
const { label: responseStatus } = require('./renderer/response-status');
const { questionForLane } = require('./renderer/agent-question');
const { chatSidebarStatus } = require('./renderer/chat-sidebar-status');
const { createPhoneTerminal } = require('./phone-terminal');
const { createLiveUpdates } = require('./phone-live-updates');
const { subscriptionModels, findSelectedModel } = require('./providers/capabilities');
const { providerIdPattern } = require('./providers/session-paths');
const { createPhoneArtifacts } = require('./phone-artifacts');
const tokenTotals = require('./renderer/token-totals');
const { phoneTurn } = require('./phone-activity');

const REMOTE_PATH = '/remote/';
const API_PATH = REMOTE_PATH + 'api/chats';
const TEXT_LIMIT = 20_000;
const BODY_LIMIT = TEXT_LIMIT * 6 + 512;
const CHUNK_BYTES = 1024 * 1024;
const INLINE_LIMIT = 14 * CHUNK_BYTES; // Older pages send inline JSON instead of chunks.
const WAV_LIMIT = 16000 * 2 * 300 + 65536;
const TRANSCRIPT_LIMIT = 512_000;
const PENDING_TEXT_LIMIT = 16_000;
const PENDING_UPDATE_LIMIT = 4_000;
const MESSAGE_LIMIT = 250;
const ARCHIVED_TURN_LIMIT = 24;
const ARCHIVED_ACTIVITY_LIMIT = 160_000;
const AGENT_TEXT_LIMIT = 16_000;
const MODEL_PROVIDER_LIMIT = 32;
const MODEL_PER_PROVIDER_LIMIT = 64;
const MODEL_CATALOG_LIMIT = 384;
const REASONING_ID = /^[a-z0-9_-]{1,48}$/i;
const PHONE_SERVICE_TIERS = ['priority', 'fast', 'ultrafast'];
const MODEL_ALIAS = /^(?:(?:provider|model)\s+)?(?:default|recommended)(?:[\s()\[\]-]+(?:recommended|default)[)\]]*)?$/i;
const UNAVAILABLE_PROVIDERS = new Set(['unavailable', 'error', 'missing', 'not_installed', 'not_authenticated', 'signed_out']);
const RATE_WINDOW = 60_000;
const READ_RATE = 300;
const SEND_RATE = 12;
const OPEN_RATE = 60;
const CREATE_RETRY_LIMIT = 512;
const EARLY_ROUTE_RETRY_DELAYS = [200, 400, 700];
const RELAY_RECONNECT_DELAYS = [1000, 2500, 5000, 15000, 30000, 60000];
const RELAY_CHECK_INTERVAL = 30000;
const CHAT_ID = /^[a-z0-9_-]{1,160}$/i;
const STATUS = new Set(['running', 'completed', 'waiting_for_input', 'failed', 'cancelled']);
const BUSY_AGENT = new Set(['queued', 'planning', 'running']);
const STATIC = new Map([
  [REMOTE_PATH, ['index.html', 'text/html; charset=utf-8']],
  [REMOTE_PATH + 'app.js', ['app.js', 'text/javascript; charset=utf-8']],
  [REMOTE_PATH + 'dictation.js', ['dictation.js', 'text/javascript; charset=utf-8']],
  [REMOTE_PATH + 'dictation-worklet.js', ['../renderer/dictation-worklet.js', 'text/javascript; charset=utf-8']],
  [REMOTE_PATH + 'message-suggestions.css', ['../renderer/message-suggestions.css', 'text/css; charset=utf-8']],
  [REMOTE_PATH + 'message-suggestions.js', ['../renderer/message-suggestions.js', 'text/javascript; charset=utf-8']],
  [REMOTE_PATH + 'phrase-effects.js', ['../renderer/phrase-effects.js', 'text/javascript; charset=utf-8']],
  [REMOTE_PATH + 'markdown.js', ['../renderer/markdown.js', 'text/javascript; charset=utf-8']],
  [REMOTE_PATH + 'token-totals.js', ['../renderer/token-totals.js', 'text/javascript; charset=utf-8']],
  [REMOTE_PATH + 'response-activity.js', ['../renderer/response-activity.js', 'text/javascript; charset=utf-8']],
  [REMOTE_PATH + 'response-activity.css', ['../renderer/response-activity.css', 'text/css; charset=utf-8']],
  [REMOTE_PATH + 'streaming-text.js', ['../renderer/streaming-text.js', 'text/javascript; charset=utf-8']],
  [REMOTE_PATH + 'conversation-work.js', ['../renderer/conversation-work.js', 'text/javascript; charset=utf-8']],
  [REMOTE_PATH + 'checklist.js', ['../renderer/checklist.js', 'text/javascript; charset=utf-8']],
  [REMOTE_PATH + 'checklist.css', ['../renderer/checklist.css', 'text/css; charset=utf-8']],
  [REMOTE_PATH + 'styles.css', ['styles.css', 'text/css; charset=utf-8']]
]);
for (const provider of ['anthropic', 'codex', 'gemini', 'openai', 'ollama', 'lmstudio']) {
  STATIC.set(REMOTE_PATH + 'brand/' + provider + '.png', ['../renderer/brand/' + provider + '.png', 'image/png']);
}
const HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()'
};

function phoneAddresses() {
  return liveRoomAddresses({ systemOrder: true }).filter(({ address }) => !address.startsWith('127.'));
}

const lanHelp = process.platform === 'win32'
  ? 'Same Wi-Fi. If blocked on a trusted network, set it to Private and allow Convoke in Windows Firewall.'
  : 'Same Wi-Fi. If blocked, allow incoming connections for Convoke in your firewall.';

function isLocalPeer(address) {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 10 || first === 127 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) || (first === 169 && second === 254);
}

function accepts(req, secret) {
  const value = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? '')?.[1];
  return Boolean(value && timingSafeEqual(Buffer.from(value), secret));
}

// Complete the receipt before writing to a socket that the phone may have lost.
const deliveryReceipt = Symbol('deliveryReceipt');
function respond(res, status, body, extra) {
  const receipt = res[deliveryReceipt];
  if (receipt && !receipt.result) {
    if (status === 201) receipt.chatId = body.chat.id;
    receipt.result = { status, data: status === 201 ? null : body };
  }
  res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'X-Convoke-Phone': '1', ...extra });
  res.end(JSON.stringify(body));
}

function reject(res, status, error, headers) {
  respond(res, status, { error }, headers);
}

function allowRequest(queue, max) {
  const now = Date.now();
  while (queue.length && now - queue[0] >= RATE_WINDOW) queue.shift();
  if (queue.length >= max) return false;
  queue.push(now);
  return true;
}

function readRequestBytes(req, limit) {
  return new Promise((resolve, reject) => {
    let length = 0;
    const chunks = [];
    const complete = (error, body) => {
      req.off('data', read);
      req.off('end', finish);
      req.off('error', complete);
      req.off('close', close);
      if (error) reject(error);
      else resolve(body);
    };
    const read = chunk => {
      length += chunk.length;
      if (length > limit) {
        complete(Object.assign(new Error('The request is too large.'), { status: 413 }));
        req.resume();
      } else chunks.push(chunk);
    };
    const finish = () => complete(null, Buffer.concat(chunks, length));
    const close = () => complete(new Error('The request ended early.'));
    req.on('data', read);
    req.once('end', finish);
    req.once('error', complete);
    req.once('close', close);
  });
}

async function readBody(req) {
  return (await readRequestBytes(req, BODY_LIMIT)).toString('utf8');
}

function field(value, limit) {
  return typeof value === 'string' ? value.slice(0, limit) : '';
}

function publicProjects(snapshot) {
  return (snapshot.projects ?? []).filter(project => typeof project?.id === 'string' && CHAT_ID.test(project.id))
    .map(project => ({ id: project.id, name: field(project.name, 240) || 'Project' }));
}

function phoneFileNames(message, includeImages = false) {
  if (message.participant?.id !== 'remote-phone') return {};
  const fileNames = (message.attachments ?? []).filter(file => typeof file?.name === 'string' &&
    (includeImages || !file.mime?.startsWith('image/'))).map(file => file.name.split(/[\\/]/).at(-1).slice(0, 255));
  return fileNames.length ? { fileNames } : {};
}

function publicQueue(chat) {
  let remaining = TRANSCRIPT_LIMIT;
  const queue = [];
  for (const entry of chat.queuedMessages ?? []) {
    if (entry.participant?.id !== 'remote-phone' || !CHAT_ID.test(entry.id ?? '') || typeof entry.text !== 'string') continue;
    if (queue.length >= MESSAGE_LIMIT || entry.text.length > remaining) break;
    const text = field(entry.text, TEXT_LIMIT);
    queue.push({ id: entry.id, text, ...phoneFileNames(entry, true), steering: Boolean(entry.sending || entry.steerDeferred),
      ...(entry.steerSubmitted && { submitted: true }), version: entry.editRevision ?? 0 });
    remaining -= text.length;
  }
  return queue;
}

function followUpResponse(result) {
  const followUp = result.followUpResult;
  if (followUp?.mode !== 'queue' && followUp?.mode !== 'steering') return { accepted: true };
  const reason = followUp.reason === 'queue_paused' ? 'The queue is paused. Resume it on the desktop.'
    : followUp.reason === 'steer_unavailable' ? 'Live steering is unavailable for this turn. Your message is still queued.' : '';
  return { accepted: true, followUpResult: { mode: followUp.mode, ...(reason && { reason }) } };
}

function time(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/.test(value) && value.length <= 32 ? value : '';
}

function transcript(messages, projectArtifacts) {
  const result = [];
  let remaining = TRANSCRIPT_LIMIT;
  for (let i = (messages?.length ?? 0) - 1; i >= 0 && result.length < MESSAGE_LIMIT && remaining > 0; i--) {
    const message = messages[i];
    if (!['user', 'assistant'].includes(message?.role) || typeof message.text !== 'string') continue;
    if (result.length && message.text.length > remaining) break;
    const text = message.text.slice(0, remaining);
    const artifacts = projectArtifacts?.(message, i, text);
    const files = phoneFileNames(message, !artifacts?.length);
    if (!text && !artifacts?.length && !files.fileNames) continue;
    remaining -= text.length;
    result.push({ id: field(message.id, 160) || String(i), role: message.role, text, ...files, createdAt: time(message.createdAt),
      ...(CHAT_ID.test(message.runId ?? '') && { runId: message.runId }),
      ...(message.role === 'assistant' && typeof message.suggestion === 'string' && { suggestion: field(message.suggestion, 100) }),
      ...(message.role === 'user' && message.followUpMode === 'steer' && { followUpMode: 'steer' }),
      ...(artifacts?.length && { artifacts }) });
  }
  return result.reverse();
}

function publicQuestion(chat) {
  const entry = questionForLane(chat);
  if (!entry || !CHAT_ID.test(entry.runId)) return;
  const { runId, question } = entry;
  const options = (question.options ?? []).slice(0, 3).map(option => field(option, 500)).filter(Boolean);
  return { runId, prompt: field(question.prompt, 1600),
    ...(CHAT_ID.test(question.id ?? '') && { questionId: question.id }),
    ...(options.length >= 2 && { options, recommended: options[question.recommended] ? question.recommended : 0 }),
    ...(question.answerPending && { answerPending: true }) };
}

function publicReply(run) {
  const lead = run?.agents?.find(agent => agent.id === 'lead' && agent.role === 'lead');
  if (!lead || !['running', 'completed', 'waiting_for_input'].includes(lead.status)) return '';
  const text = field(lead.text, PENDING_TEXT_LIMIT);
  return text.trim() ? text : '';
}

function publicUpdate(run, agentId = 'lead') {
  const chunks = [];
  const events = run?.events ?? [];
  let remaining = PENDING_UPDATE_LIMIT;
  let latest;
  // Commentary is addressed to the user. Reasoning, planning and tool data stay on the desktop.
  for (let i = events.length - 1; i >= 0 && remaining > 0; i--) {
    const event = events[i];
    if (event.agentId !== agentId || event.phase === 'planning' || event.phase === 'review' ||
        !['assistant_commentary', 'assistant_commentary_delta'].includes(event.type) ||
        typeof event.text !== 'string' || !event.text) continue;
    latest ??= event;
    if (event.callId !== latest.callId || event.sectionId !== latest.sectionId) break;
    const text = field(event.text, remaining);
    chunks.push(text);
    remaining -= text.length;
    if (event.type === 'assistant_commentary' || event.sectionId == null) break;
  }
  return chunks.reverse().join('').trim();
}

function publicActivity(run, state) {
  if (state === 'waiting_for_input') return 'Waiting for your reply…';
  if (state === 'failed') return 'The turn failed. Check Convoke on your computer.';
  if (state === 'cancelled') return 'The turn stopped.';
  if (state !== 'running') return '';
  if (run?.approvals?.some(approval => approval.status === 'pending')) return 'Waiting for your approval in Convoke…';
  if (run?.approvals?.some(approval => approval.status === 'reviewing')) return 'Waiting for an action review…';
  return responseStatus(run) || 'Starting this turn…';
}

function publicModel(selection, providers) {
  if (!selection?.provider) return undefined;
  const provider = providers?.find(item => item.id === selection.provider);
  const models = provider?.models?.filter(item => !item.creditOnly) ?? [];
  const model = selection.model ? findSelectedModel(models, selection.provider, selection.model)
    : models.find(item => item.isDefault) ?? models.find(item => item.id === 'default') ?? models[0];
  const modes = model?.reasoningModes ?? [];
  const mode = modes.find(item => item.id === (selection.reasoningMode || model?.defaultReasoningMode));
  return {
    provider: field(provider?.label || selection.provider, 100),
    model: field(model?.label || model?.id || selection.model, 140),
    reasoning: field(mode?.label || selection.reasoningMode || (modes.length ? (selection.provider === 'claude' ? 'Adaptive' : 'Auto') : ''), 60)
  };
}

function publicTurn(run, providers, agentId = 'lead', live = run?.status === 'running') {
  const agent = run?.agents?.find(item => item.id === agentId);
  const selection = agentId === 'lead' ? run?.model ?? agent : agent ?? run?.model;
  const projected = phoneTurn(run, agentId, { live, modelDisplay: publicModel(selection, providers) });
  const totals = projected && agentId === 'lead' && tokenTotals.turn(run);
  if (totals) projected.tokenTotals = totals;
  return projected;
}

function archivedTurns(runs, assistantRuns, providers, agentId) {
  let remaining = ARCHIVED_ACTIVITY_LIMIT;
  let count = 0;
  const turns = Object.create(null);
  for (let index = (runs?.length ?? 0) - 1; index >= 0 && count < ARCHIVED_TURN_LIMIT; index--) {
    const run = runs[index];
    if (run.status === 'running' || !assistantRuns.has(run.id)) continue;
    const projected = publicTurn(run, providers, agentId, false);
    if (!projected) continue;
    remaining -= JSON.stringify(projected).length;
    if (remaining < 0) break;
    turns[run.id] = projected;
    count++;
  }
  return turns;
}

function phoneSelectableModel(model) {
  return typeof model?.id === 'string' && model.id.trim() === model.id && model.id.length > 0 && model.id.length <= 300 &&
    model.installed !== false && ![model.id, model.label].some(value => typeof value === 'string' && MODEL_ALIAS.test(value.trim()));
}

function phoneModelCatalog(providers, lead) {
  const remaining = [...(providers ?? [])];
  const preferred = remaining.findIndex(provider => provider.id === lead?.provider);
  if (preferred > 0) remaining.unshift(...remaining.splice(preferred, 1));
  const catalog = [];
  let budget = MODEL_CATALOG_LIMIT;
  let selection;
  for (const provider of remaining) {
    if (!budget || catalog.length >= MODEL_PROVIDER_LIMIT) break;
    if (typeof provider?.id !== 'string' || !providerIdPattern.test(provider.id) || !provider.installed || provider.authenticated === false ||
        UNAVAILABLE_PROVIDERS.has(String(provider.status || '').toLowerCase())) continue;
    const models = subscriptionModels(provider.models || []).filter(phoneSelectableModel);
    if (provider.id === lead?.provider) {
      const stored = (provider.models || []).find(item => item.id === lead.model ||
        (!lead.model && item.isDefault));
      const chosen = findSelectedModel(models, provider.id, lead.model) ??
        (stored?.resolvedModel && models.find(item => item.id === stored.resolvedModel || item.resolvedModel === stored.resolvedModel));
      if (chosen) {
        models.unshift(...models.splice(models.indexOf(chosen), 1));
        selection = { provider: provider.id, model: chosen.id,
          reasoningMode: chosen.reasoningModes?.some(mode => mode.id === lead.reasoningMode) ? lead.reasoningMode : '' };
      }
    }
    const options = models.slice(0, Math.min(budget, MODEL_PER_PROVIDER_LIMIT)).map(model => {
      const modes = (model.reasoningModes ?? []).filter(mode => typeof mode?.id === 'string' && REASONING_ID.test(mode.id) &&
        !MODEL_ALIAS.test(mode.id)).slice(0, 10).map(mode => ({ id: mode.id, label: field(mode.label || mode.id, 60) }));
      const serviceTiers = PHONE_SERVICE_TIERS.flatMap(id => {
        const tier = model.serviceTiers?.find(item => item?.id === id);
        return tier ? [{ id, label: field(tier.label || id, 60) }] : [];
      });
      if (selection?.provider === provider.id && selection.model === model.id &&
          serviceTiers.some(tier => tier.id === lead.serviceTier)) selection.serviceTier = lead.serviceTier;
      return { id: model.id, label: field(model.label || model.id, 140), modes,
        ...(serviceTiers.length && { serviceTiers }),
        ...(serviceTiers.some(tier => tier.id === model.defaultServiceTier) && { defaultServiceTier: model.defaultServiceTier }),
        defaultMode: modes.some(mode => mode.id === model.defaultReasoningMode) ? model.defaultReasoningMode : '' };
    });
    if (!options.length) continue;
    catalog.push({ id: provider.id, label: field(provider.label || provider.id, 100), models: options });
    budget -= options.length;
  }
  return { providers: catalog, ...(selection && { selection }) };
}

function phoneModelChoice(value, catalog) {
  const { provider, model, reasoningMode, serviceTier } = value ?? {};
  if (typeof provider !== 'string' || !providerIdPattern.test(provider) || typeof model !== 'string' || !model ||
      model.length > 300 || Object.keys(value).some(key => !['provider', 'model', 'reasoningMode', 'serviceTier'].includes(key)) ||
      (reasoningMode !== undefined && (typeof reasoningMode !== 'string' || (reasoningMode && !REASONING_ID.test(reasoningMode))))) {
    return null;
  }
  const option = catalog.providers.find(item => item.id === provider)?.models.find(item => item.id === model);
  if (!option || (reasoningMode && !option.modes.some(mode => mode.id === reasoningMode))) return null;
  if (serviceTier !== undefined && (!option.serviceTiers || (serviceTier !== '' &&
      !option.serviceTiers.some(tier => tier.id === serviceTier)))) return null;
  return { provider, model, reasoningMode, ...(serviceTier !== undefined && { serviceTier }) };
}

function workspaceDraftModels(snapshot) {
  const lead = snapshot.conversations?.find(chat => chat.id === snapshot.activeConversationId)?.settings?.lead;
  return phoneModelCatalog(snapshot.providers, lead);
}

function publicAgents(chat, providers, selectedId, canMessage, activeWorkers, readHistory) {
  const byId = new Map();
  function add(agent, run, lane) {
    if (!agent || typeof agent.id !== 'string' || !CHAT_ID.test(agent.id) || agent.id === 'lead' ||
        typeof agent.label !== 'string' || !agent.label || !agent.provider) return;
    const status = activeWorkers?.has(agent.id) && lane ? 'running'
      : STATUS.has(agent.status) || BUSY_AGENT.has(agent.status) ? agent.status : 'ready';
    const at = time(run?.finishedAt || run?.createdAt);
    const busy = BUSY_AGENT.has(status);
    const previous = byId.get(agent.id);
    if (previous && (previous.busy !== busy ? previous.busy : previous.at > at)) return;
    byId.set(agent.id, { agent, at, busy, status, run, lane });
  }

  for (const agent of chat.settings?.workers ?? []) add(agent);
  for (const run of chat.runs ?? []) {
    for (const agent of run.agents ?? []) if (agent.role === 'worker') add(agent, run);
  }
  for (const lane of chat.agentChats ?? []) {
    const run = lane.runs?.findLast(item => item.status === 'running') || lane.runs?.at(-1);
    const record = run?.agents?.find(agent => agent.role === 'worker' && agent.id === lane.id);
    add({ ...lane, ...record, status: record?.status || run?.status }, run, lane);
  }

  const records = [...byId.values()].sort((left, right) => Number(right.busy) - Number(left.busy) || right.at.localeCompare(left.at));
  const agents = records.map(({ agent, status }) => ({
    id: agent.id, label: agent.label, status, model: publicModel(agent, providers)
  }));
  const selected = byId.get(selectedId);
  if (!selected) return agents.length ? { agents } : {};
  const { agent, run, lane, status } = selected;
  const assignment = run?.events?.findLast(event => event.type === 'agent_assignment' && event.agentId === agent.id && event.senderAgentId === 'lead');
  const message = lane && run?.id && lane.messages?.findLast(item => item.role === 'assistant' && item.runId === run.id);
  const historyLane = lane ?? chat.agentChats?.find(item => item.id === selectedId);
  const history = historyLane && readHistory(historyLane, agent.id);
  const canSend = canMessage?.(selectedId);
  const turn = (BUSY_AGENT.has(status) || !message) && publicTurn(run, providers, agent.id, BUSY_AGENT.has(status));
  return { agents, agent: {
    id: agent.id,
    ...(history ?? (canSend && { messages: [] })),
    ...(turn && { turn }),
    ...(canSend && { canSend: true }),
    assignment: field(assignment?.text || agent.instructions, PENDING_UPDATE_LIMIT),
    text: field(message?.text || agent.text, AGENT_TEXT_LIMIT),
    ...(status === 'running' && run && {
      activity: responseStatus(run, agent.id, status) || 'Working…',
      update: publicUpdate(run, agent.id)
    })
  } };
}

function listenOnPort(server, address, port, signal) {
  return new Promise((resolve, reject) => {
    function finish(error) {
      server.off('listening', onListening);
      server.off('error', onError);
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    }
    const onListening = () => finish();
    const onError = error => finish(error);
    const onAbort = () => finish(signal.reason);
    server.once('listening', onListening);
    server.once('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
    try { server.listen({ host: address, port, signal }); }
    catch (error) { finish(error); }
  });
}

async function listen(server, address, signal) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    // A system-assigned port can be in the browser's forbidden HTTP port list.
    // Use the dynamic/private range even when the OS has a lower port range.
    try { return await listenOnPort(server, address, randomInt(49152, 65536), signal); }
    catch (error) {
      if (attempt >= 11 || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    }
  }
}

function stopServer(server) {
  if (!server) return;
  return new Promise(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

const { servePrivate, TailscaleError } = require('./tailscale');

function createPhoneSession({
  terminalFactory = createPhoneTerminal, gitFactory = () => require('./phone-git').createPhoneGit(),
  liveUpdatesFactory = createLiveUpdates,
  startPrivate = servePrivate, privateStore, screens,
  scope, workspace, attachmentStore, tunnelCacheDir, onChange, openConversation, openPhoneFile, openPhoneImage, transcribePhoneAudio, networkAddresses = phoneAddresses,
  startTunnel = startQuickTunnel, verifyTunnel = waitForRoute, probeTunnel = checkRoute,
  relayCheckInterval = RELAY_CHECK_INTERVAL, reconnectDelays = RELAY_RECONNECT_DELAYS, getAppearance = () => undefined
}) {
  const enabled = new Set();
  let workspaceEnabled = false;
  let sharedDisplay;
  let workspaceDesktopDefault = false;
  let workbench = false;
  let previewPort;
  let resumePrivate = false;
  const restrictedChats = new Set();

  function hasActions(id) {
    return phoneApprovalChats.has(id) || Boolean(id && workspaceEnabled && workspaceDesktopDefault && !restrictedChats.has(id));
  }
  const phoneApprovalChats = new Map();
  const turns = new Map();
  let session;
  let mode = 'lan';
  let address = '';
  let status = 'off';
  let setupUrl;
  let error = '';
  let revision = 0;
  let closing = false;
  let cleanup = Promise.resolve();

  function visibleConversations(snapshot = workspace.getState()) {
    return (snapshot.conversations ?? []).filter(chat =>
      !chat.archived && typeof chat.id === 'string' && CHAT_ID.test(chat.id)
    );
  }

  function shares(id) {
    return workspaceEnabled || enabled.has(id);
  }

  function allowed(id) {
    return shares(id) && visibleConversations().some(chat => chat.id === id);
  }

  function state({ id = null } = {}) {
    const visible = new Set(visibleConversations().map(chat => chat.id));
    const permitted = workspaceEnabled || (enabled.has(id) && visible.has(id));
    const enabledCount = workspaceEnabled ? visible.size : [...enabled].filter(item => visible.has(item)).length;
    const addresses = networkAddresses();
    let url = '';
    if ((workspaceEnabled || enabledCount) && session?.origin && (status === 'ready' || session.relay?.verified)) {
      const fragment = new URLSearchParams({ key: session.secret.toString() });
      if (permitted && scope === 'chat') fragment.set('chat', id);
      url = session.origin.origin + REMOTE_PATH + '#' + fragment;
    }
    return { scope, id, enabled: permitted, phoneApprovals: permitted && hasActions(id), enabledCount,
      ...(scope === 'workspace' && { workspaceDesktopDefault, resumePrivate, workbench, previewPort, ...(sharedDisplay && { sharedDisplay }) }),
      mode, status, stage: stage(), url, error, ...(status === 'error' && setupUrl ? {setupUrl} : {}), address, addresses, lanHelp, revision,
      ...(session?.pairedAt && { pairedAt: session.pairedAt }),
      ...(session?.linkRenewed && { linkRenewed: true }) };
  }

  function isCurrent(snapshot) {
    return snapshot.revision === revision && snapshot.status === status && (!snapshot.enabled || workspaceEnabled || allowed(snapshot.id));
  }

  function stage() {
    return status === 'starting' ? session?.stage ?? '' : '';
  }

  function notify() {
    revision++;
    onChange?.({ scope, revision, status, stage: stage() });
  }

  function detach() {
    const previous = session;
    if (!previous) return cleanup;
    session = undefined;
    previous.controller.abort();
    previous.updates?.close();
    for (const turn of turns.values()) {
      if (turn.session === previous) turn.controller.abort();
    }
    turns.clear();
    const shutdown = Promise.allSettled([
      previous.terminal?.close(),
      ...Array.from(previous.uploads.keys(), key => dropUpload(previous, key)),
      stopServer(previous.server),
      closeRelay(previous.relay),
      previous.recovery,
      previous.ready
    ]);
    cleanup = Promise.all([cleanup, shutdown]).then(() => undefined);
    return cleanup;
  }

  function fail(current, message, setup) {
    if (session !== current) return;
    detach();
    status = 'error';
    setupUrl = setup;
    error = message;
    notify();
  }

  function revokePhoneApproval(id) {
    if (session?.terminal) void session.terminal.close(id);
    const grant = phoneApprovalChats.get(id);
    if (!grant) return;
    phoneApprovalChats.delete(id);
    grant.abort();
  }

  function setPhoneApproval(id, granted) {
    if (phoneApprovalChats.has(id) === granted) return false;
    if (granted) phoneApprovalChats.set(id, new AbortController());
    else revokePhoneApproval(id);
    return true;
  }

  function setWorkspaceChatActions({ id, enabled: granted } = {}) {
    if (scope !== 'workspace' || !workspaceEnabled || closing) throw new Error('Turn on the workspace phone link first.');
    if (typeof granted !== 'boolean' || typeof id !== 'string' || !CHAT_ID.test(id) || !allowed(id)) {
      throw new Error('Choose an active saved chat and whether to allow desktop actions.');
    }
    const changed = hasActions(id) !== granted;
    if (granted) restrictedChats.delete(id);
    else restrictedChats.add(id);
    setPhoneApproval(id, granted);
    if (changed) notify();
    return workspaceChatActionsState(id);
  }

  function workspaceChatActionsState(id) {
    return { workspaceLinkEnabled: workspaceEnabled, workspaceDesktopActions: workspaceEnabled && hasActions(id),
      workspaceRevision: revision };
  }

  function revoke(id) {
    session?.artifacts.revoke(id);
    if (session) session.transcriptVersions = new WeakMap();
    const shared = enabled.delete(id);
    const grantRevoked = setPhoneApproval(id, false);
    if (!shared && !grantRevoked && !turns.has(id)) return cleanup;
    turns.get(id)?.controller.abort();
    turns.delete(id);
    if (!workspaceEnabled && !enabled.size) {
      detach();
      status = 'off';
      error = '';
    }
    notify();
    return cleanup;
  }

  function summary(chat, pendingApprovals) {
    const latest = chat.runs?.at(-1)?.status;
    // A phone job can outlive its reply while history is being saved.
    // Only use the job as a startup hint before the first run exists.
    const starting = !chat.runs?.length && turns.get(chat.id)?.running;
    const sidebarStatus = chatSidebarStatus(chat, pendingApprovals) || (starting ? 'running' : '');
    return {
      id: chat.id, title: field(chat.title, 240) || 'Conversation', updatedAt: time(chat.updatedAt),
      status: starting ? 'running' : (STATUS.has(latest) ? latest : 'idle'),
      ...(sidebarStatus && { sidebarStatus })
    };
  }

  function readTranscript({ id, messages, updatedAt, runs }, knownVersion, providers, agentId = 'lead') {
    const { artifacts, transcriptVersions } = session;
    const last = messages?.at(-1);
    const lastRun = runs?.at(-1);
    const cached = messages && transcriptVersions.get(messages);
    // Workspace turns append messages. Editing a message creates a new conversation and transcript.
    if (cached && cached.version === knownVersion && cached.agentId === agentId && cached.length === messages.length &&
        cached.last === last && cached.lastText === last?.text && cached.updatedAt === updatedAt &&
        cached.runStatus === lastRun?.status && cached.runFinishedAt === lastRun?.finishedAt) {
      return { assistantRuns: cached.assistantRuns, transcript: { historyVersion: cached.version } };
    }

    const projectArtifacts = agentId === 'lead' ? (message, index, text) => artifacts.project(id, message, index, text) : undefined;
    const projected = transcript(messages, projectArtifacts);
    const assistantRuns = new Set(projected.filter(message => message.role === 'assistant' && message.runId).map(message => message.runId));
    const turns = archivedTurns(runs, assistantRuns, providers, agentId);
    const historyVersion = createHash('sha256').update(JSON.stringify([projected, turns])).digest('base64url');
    if (messages) transcriptVersions.set(messages, { version: historyVersion, agentId, assistantRuns, length: messages.length,
      last, lastText: last?.text, updatedAt, runStatus: lastRun?.status, runFinishedAt: lastRun?.finishedAt });
    return { assistantRuns, transcript: { historyVersion, ...(knownVersion !== historyVersion && {
      messages: projected, ...(Object.keys(turns).length && { turns })
    }) } };
  }

  function phoneAccess(current, id) {
    let turn = turns.get(id);
    if (!turn) {
      turn = { session: current, controller: new AbortController(), running: false };
      turns.set(id, turn);
    }
    const signal = turn.controller.signal;
    // Bind each send to a revocable grant, including a chat created on the phone.
    if (hasActions(id) && !phoneApprovalChats.has(id)) setPhoneApproval(id, true);
    const grant = phoneApprovalChats.get(id);
    const active = () => session === current && !signal.aborted && allowed(id);
    return { turn, signal, active, desktopSignal: grant?.signal,
      allowDesktopActions: () => Boolean(grant && !grant.signal.aborted && phoneApprovalChats.get(id) === grant && active()) };
  }

  async function dropUpload(current, key) {
    const batch = current.uploads.get(key);
    if (!batch) return;
    current.uploads.delete(key);
    clearTimeout(batch.timer);
    await Promise.allSettled(batch.files.map(file => attachmentStore.discard(file)));
  }

  function refreshUpload(current, key, batch) {
    clearTimeout(batch.timer);
    batch.timer = setTimeout(() => void dropUpload(current, key), 10 * 60_000);
    batch.timer.unref();
  }

  async function startUpload(req, res, current) {
    let files;
    try { files = JSON.parse(await readBody(req)); } catch { /* invalid metadata */ }
    if (!Array.isArray(files) || !files.length || files.length > 4 || files.some(file =>
      typeof file?.name !== 'string' || !file.name.trim() || file.name.length > 255 ||
      /[\\/\x00-\x1f\x7f]/.test(file.name) || !Number.isSafeInteger(file.size) || file.size <= 0)) {
      return reject(res, 400, 'Invalid attachment metadata.');
    }
    if (session !== current || current.uploads.size >= 4) return reject(res, 429, 'Wait for other uploads to finish.');
    const key = randomBytes(24).toString('hex');
    const batch = { files: [], busy: true };
    current.uploads.set(key, batch);
    try {
      for (const { name, size } of files) {
        const draft = await attachmentStore.begin({ name });
        if (session !== current) return attachmentStore.discard(draft);
        batch.files.push({ id: draft.id, name, size, offset: 0, hash: createHash('sha256') });
      }
      batch.busy = false;
      refreshUpload(current, key, batch);
      respond(res, 201, { key, chunkBytes: CHUNK_BYTES });
    } catch (error) {
      await dropUpload(current, key);
      throw error;
    }
  }

  async function appendUpload(req, res, current, key, index, offset) {
    const batch = current.uploads.get(key);
    const file = batch?.files[index];
    const replay = file?.lastOffset === offset;
    if (!file || batch.busy || (!replay && file.offset !== offset) || offset >= file.size) {
      return reject(res, 409, 'Upload expired or out of order.', { Connection: 'close' });
    }
    batch.busy = true;
    try {
      const length = Math.min(CHUNK_BYTES, file.size - offset);
      const bytes = await readRequestBytes(req, length);
      if (bytes.length !== length || current.uploads.get(key) !== batch) {
        return reject(res, 409, 'Incomplete chunk.');
      }
      const digest = createHash('sha256').update(bytes).digest('hex');
      // A lost acknowledgement must not append the same bytes twice.
      if (replay) return digest === file.lastDigest
        ? respond(res, 200, { offset: file.offset })
        : reject(res, 409, 'Chunk contents changed.');
      await attachmentStore.append({ id: file.id, bytes });
      file.lastOffset = offset;
      file.lastDigest = digest;
      file.hash.update(bytes);
      file.offset += bytes.length;
      if (file.offset === file.size) file.digest = file.hash.digest('hex');
      if (current.uploads.get(key) === batch) refreshUpload(current, key, batch);
      respond(res, 200, { offset: file.offset });
    } catch (error) {
      if (!req.complete && !error.status) return;
      await dropUpload(current, key);
      reject(res, error.status || 400, 'Could not save the attachment. Check available disk space and retry.');
    } finally { batch.busy = false; }
  }

  let pendingUploads = 0;
  // Keep only outcomes, never draft text or attachment contents. The link owns
  // these receipts, so another Remote session cannot inspect or replay them.
  function rememberReceipt(current, key, receipt) {
    if (current.receipts.size >= 2048) {
      for (const [id, entry] of current.receipts) {
        if (entry.result) { current.receipts.delete(id); break; }
      }
    }
    current.receipts.set(key, receipt);
  }

  function checkDelivery(res, current, key) {
    const entry = current.receipts.get(key);
    if (!entry) {
      // A check can overtake the original POST in the tunnel. Retire its ID
      // before reporting non-delivery so a late POST cannot start a second turn.
      const result = { status: 409, data: { notDelivered: true } };
      rememberReceipt(current, key, { result });
      return respond(res, 200, result);
    }
    if (entry.chatId && !allowed(entry.chatId)) return reject(res, 404, 'Conversation unavailable.');
    if (!entry.result) return respond(res, 200, { pending: true });
    if (entry.result.status === 201) {
      const chat = visibleConversations().find(chat => chat.id === entry.chatId);
      return respond(res, 200, { status: 201, data: { chat: summary(chat) } });
    }
    return respond(res, 200, entry.result);
  }

  async function readMessage(req, res, fields, current, chatId) {
    fields.push('deliveryId');
    const contentType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json' || req.headers['content-encoding']) {
      req.resume();
      return reject(res, 415, 'Send the message as JSON.', { Connection: 'close' });
    }
    let body;
    const large = !req.headers['content-length'] || Number(req.headers['content-length']) > BODY_LIMIT;
    if (large && pendingUploads >= 2) {
      req.resume();
      return reject(res, 429, 'Wait for the current uploads to finish.', { Connection: 'close' });
    }
    if (large) pendingUploads++;
    try {
      const bytes = await readRequestBytes(req, attachmentStore ? INLINE_LIMIT : BODY_LIMIT);
      body = JSON.parse(bytes.toString('utf8'));
      if (bytes.length > BODY_LIMIT && !body?.attachments?.length) return reject(res, 413, 'The request is too large.');
    } catch (error) {
      return reject(res, error.status || 400, error.status ? error.message : 'Enter a valid message.', { Connection: 'close' });
    } finally { if (large) pendingUploads--; }
    if (body?.upload !== undefined) {
      const batch = typeof body.upload === 'string' && session?.uploads.get(body.upload);
      if (!batch || batch.busy || body.attachments !== undefined || batch.files.some(file => !file.digest)) {
        return reject(res, 400, 'Upload incomplete or expired. Try sending again.');
      }
      body.attachments = batch.files;
      fields.push('upload', 'attachments');
    } else if (body?.attachments !== undefined) {
      const files = body.attachments;
      if (!attachmentStore || !Array.isArray(files) || !files.length || files.length > 4) return reject(res, 400, 'Attach up to four files to a message.');
      for (const file of files) {
        if (!file || Object.keys(file).length !== 2 || typeof file.name !== 'string' || !file.name.trim() ||
            file.name.length > 255 || /[\\/\x00-\x1f\x7f]/.test(file.name) || typeof file.base64 !== 'string' ||
            !file.base64.length || file.base64.length % 4) return reject(res, 400, 'Invalid attachment.');
        const bytes = Buffer.from(file.base64, 'base64');
        if (bytes.toString('base64') !== file.base64) return reject(res, 400, 'Invalid attachment data.');
        file.bytes = bytes;
        delete file.base64;
      }
      fields.push('attachments');
    }
    if (!body || Object.keys(body).some(key => !fields.includes(key)) || typeof body.text !== 'string' ||
        (!body.text.trim() && !body.attachments) || body.text.length > TEXT_LIMIT) {
      return reject(res, 400, 'Enter a message between 1 and 20,000 characters.');
    }
    if (body.deliveryId !== undefined) {
      const key = body.deliveryId;
      if (session !== current) return reject(res, 401, 'This link is no longer active.');
      if (typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key)) return reject(res, 400, 'Invalid delivery ID.');
      if (current.receipts.has(key)) return reject(res, 409, 'Delivery ID already used.');
      const receipt = { chatId };
      rememberReceipt(current, key, receipt);
      res[deliveryReceipt] = receipt;
    }
    body.text = body.text.trim();
    return body;
  }

  async function deliver(body, current, dispatch) {
    if (!body.attachments) return dispatch({});
    // Only claim drafts from this link, once. Never accept desktop IDs from the phone.
    const ids = [];
    try {
      if (body.upload) {
        const batch = current.uploads.get(body.upload);
        if (batch?.files !== body.attachments) throw new Error('Upload expired.');
        current.uploads.delete(body.upload);
        clearTimeout(batch.timer);
        ids.push(...batch.files.map(file => file.id));
        for (const file of batch.files) await attachmentStore.finish(file);
      } else {
        for (const file of body.attachments) ids.push((await attachmentStore.stage(file)).id);
      }
      const attachments = await attachmentStore.persist(ids);
      if (session !== current) throw new Error('Link closed.');
      const result = dispatch({ attachments });
      attachmentStore.sent(ids);
      return result;
    } catch (error) {
      attachmentStore.sendFailed(ids);
      await Promise.allSettled(ids.map(id => attachmentStore.discard({ id })));
      throw error;
    }
  }

  function trackTurn(turn, result) {
    if (!result.finished) return;
    turn.running = true;
    const finished = () => { turn.running = false; };
    void result.finished.then(finished, finished);
  }

  function rejectTurn(res, error) {
    if (error.code === 'REMOTE_PROVIDER_UNAVAILABLE') {
      return reject(res, 503, 'The chat’s model is unavailable. Check the provider on your desktop.');
    }
    reject(res, 409, 'Convoke could not start this turn. Check the conversation on the desktop.');
  }

  async function send(req, res, current, id) {
    const body = await readMessage(req, res, ['text', 'followUpMode', 'questionRunId', 'questionId'], current, id);
    if (!body) return;
    const followUpMode = body.followUpMode === undefined ? 'queue' : body.followUpMode;
    if (followUpMode !== 'queue' && followUpMode !== 'steer') return reject(res, 400, 'Choose Queue or Steer.');
    const chat = session === current && shares(id) && visibleConversations().find(chat => chat.id === id);
    if (!chat) return reject(res, 404, 'This conversation is unavailable.');
    if (body.questionRunId !== undefined || body.questionId !== undefined) {
      const question = publicQuestion(chat);
      const requiresId = question?.questionId && chat.runs?.at(-1)?.status === 'running';
      if (!question || question.answerPending || question.runId !== body.questionRunId ||
          ((requiresId || body.questionId !== undefined) && question.questionId !== body.questionId)) {
        return reject(res, 409, 'This question no longer needs an answer.');
      }
    }
    if (!allowRequest(current.writes, SEND_RATE)) return reject(res, 429, 'Wait a moment before sending again.', { 'Retry-After': '60' });

    const { turn, ...access } = phoneAccess(current, id);
    try {
      const result = await deliver(body, current, files => workspace.sendRemoteText({ ...files, id, text: body.text, followUpMode,
        ...(body.questionRunId && { questionRunId: body.questionRunId }),
        ...(body.questionId && { questionId: body.questionId }), ...access }));
      trackTurn(turn, result);
      respond(res, 202, followUpResponse(result));
    } catch (error) {
      rejectTurn(res, error);
    }
  }

  async function sendAgent(req, res, current, id, agentId) {
    const body = await readMessage(req, res, ['text'], current, id);
    if (!body) return;
    if (session !== current || !allowed(id)) return reject(res, 404, 'This conversation is unavailable.');
    if (agentId === 'lead' || !workspace.canSendRemoteAgentText?.({ id, agentId })) {
      return reject(res, 409, 'This agent cannot receive a message right now.');
    }
    const { turn, ...access } = phoneAccess(current, id);
    const activeWorkers = turn.activeWorkers ??= new Set();
    if (!allowRequest(current.writes, SEND_RATE)) return reject(res, 429, 'Wait a moment before sending again.', { 'Retry-After': '60' });
    try {
      const result = await deliver(body, current, files => workspace.sendRemoteAgentText({ ...files, id, agentId, text: body.text, ...access }));
      if (result.finished) {
        activeWorkers.add(agentId);
        const done = () => activeWorkers.delete(agentId);
        void result.finished.then(done, done);
      }
      respond(res, 202, followUpResponse(result));
    } catch (error) {
      rejectTurn(res, error);
    }
  }

  async function createChat(req, res, current) {
    const body = await readMessage(req, res, ['text', 'projectId', 'clientMessageId', 'selection'], current);
    if (!body) return;
    if (session !== current || !workspaceEnabled) return reject(res, 401, 'This link is no longer active.');
    const { text, projectId, clientMessageId } = body;
    if (projectId !== null && (typeof projectId !== 'string' || !CHAT_ID.test(projectId))) {
      return reject(res, 400, 'Choose an available project or No project.');
    }
    if (clientMessageId !== undefined && (typeof clientMessageId !== 'string' || !CHAT_ID.test(clientMessageId))) {
      return reject(res, 400, 'Use a valid message ID.');
    }
    const requested = body.selection;
    const hash = createHash('sha256').update(JSON.stringify([projectId, text, requested]));
    for (const file of body.attachments ?? []) {
      hash.update(JSON.stringify([file.name, file.digest ?? createHash('sha256').update(file.bytes).digest('hex')]));
    }
    const fingerprint = clientMessageId && hash.digest('hex');
    const previous = current.createdChats.get(clientMessageId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) return reject(res, 409, 'This message ID was already used for another request.');
      const chat = visibleConversations().find(chat => chat.id === previous.id);
      if (!chat) return reject(res, 409, 'The conversation created for this message is no longer available.');
      return respond(res, 201, { chat: summary(chat) });
    }
    const snapshot = workspace.getState();
    if (projectId !== null && !publicProjects(snapshot).some(project => project.id === projectId)) {
      return reject(res, 400, 'Choose an available project or No project.');
    }
    const selection = requested !== undefined && phoneModelChoice(requested, workspaceDraftModels(snapshot));
    if (requested !== undefined && !selection) return reject(res, 400, 'This model, reasoning mode or speed is unavailable.');
    if (!allowRequest(current.writes, SEND_RATE)) return reject(res, 429, 'Wait a moment before sending again.', { 'Retry-After': '60' });

    let createdId;
    try {
      const result = await deliver(body, current, files => {
        if (!workspaceEnabled || current.createdChats.has(clientMessageId)) throw new Error('Chat creation changed.');
        return workspace.createRemoteChat({ ...files, projectId, text, ...(selection && { selection }), accessFor(id) {
          createdId = id;
          const { turn, ...access } = phoneAccess(current, id);
          return access;
        } });
      });
      trackTurn(turns.get(result.id), result);
      if (clientMessageId) {
        if (current.createdChats.size >= CREATE_RETRY_LIMIT) current.createdChats.delete(current.createdChats.keys().next().value);
        current.createdChats.set(clientMessageId, { id: result.id, fingerprint });
      }
      await openConversation(result.id);
      const chat = visibleConversations().find(chat => chat.id === result.id);
      if (!chat) return reject(res, 409, 'The conversation created for this message is no longer available.');
      respond(res, 201, { chat: summary(chat) });
    } catch (error) {
      if (createdId && !allowed(createdId)) {
        revokePhoneApproval(createdId);
        turns.get(createdId)?.controller.abort();
        turns.delete(createdId);
      }
      rejectTurn(res, error);
    }
  }

  function followUpAction(req, res, current, id, messageId) {
    if (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']) {
      req.resume();
      return reject(res, 400, 'This action does not accept a request body.', { Connection: 'close' });
    }
    const runId = req.headers['x-convoke-run'];
    if (!messageId && (typeof runId !== 'string' || !CHAT_ID.test(runId))) {
      return reject(res, 400, 'Refresh the conversation to find the running turn.');
    }
    if (!allowRequest(current.writes, SEND_RATE)) return reject(res, 429, 'Wait a moment before sending again.', { 'Retry-After': '60' });
    const { turn, ...access } = phoneAccess(current, id);
    try {
      if (!messageId) {
        workspace.stopRemoteText({ id, runId, ...access });
        return respond(res, 202, { accepted: true });
      }
      const result = workspace.steerRemoteMessage({ id, messageId, ...access });
      return respond(res, 202, followUpResponse(result));
    } catch {
      return reject(res, 409, messageId ? 'This queued message is unavailable. Refresh the conversation to check its status.'
        : 'This running turn is unavailable. Refresh the conversation to check its status.');
    }
  }

  async function changeQueuedMessage(req, res, current, id, messageId, action) {
    const contentType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json' || req.headers['content-encoding']) {
      req.resume();
      return reject(res, 415, 'Send the request as JSON.', { Connection: 'close' });
    }
    let body;
    try { body = JSON.parse(await readBody(req)); }
    catch (error) { return reject(res, error.status || 400, 'Invalid queued message.', { Connection: 'close' }); }
    const editing = action === 'edit';
    if (!Number.isSafeInteger(body?.version) || body.version < 0 || Object.keys(body).length !== (editing ? 2 : 1) ||
        (editing && (typeof body.text !== 'string' || !body.text.trim() || body.text.length > TEXT_LIMIT))) {
      return reject(res, 400, 'Use the current queued message and up to 20,000 characters.');
    }
    if (session !== current || !allowed(id)) return reject(res, 404, 'This conversation is unavailable.');
    if (!allowRequest(current.writes, SEND_RATE)) return reject(res, 429, 'Wait a moment before sending again.', { 'Retry-After': '60' });
    const { turn, ...access } = phoneAccess(current, id);
    try {
      const result = workspace.changeRemoteQueuedMessage({ id, messageId, version: body.version, ...access,
        ...(action === 'cancel' && { cancelSteer: true }),
        ...(editing && { text: body.text.trim() }) });
      return respond(res, 200, { accepted: true, ...(editing && { version: result.version }) });
    } catch {
      return reject(res, 409, 'This queued message has changed or has already been sent.');
    }
  }

  function phonePermissions(id, snapshot) {
    const { accessMode = 'ask', runId, chatOnlyTurn } = workspace.remoteTurnAccess?.(id) ?? {};
    const granted = hasActions(id);
    const approvals = granted ? (snapshot.pendingApprovals ?? []).filter(item => item.conversationId === id).map(item => ({
      id: field(item.id, 96), title: field(item.title, 180), agent: field(item.agentLabel, 100),
      details: field(item.command || item.details, 100_000), justification: field(item.justification, 500),
    })) : [];
    return { accessMode, granted, ...(granted && runId && { runId }),
      ...(granted && chatOnlyTurn && { chatOnlyTurn: true }), approvals };
  }

  async function changePhonePermission(req, res, current, id, resource) {
    const contentType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json' || req.headers['content-encoding']) {
      req.resume();
      return reject(res, 415, 'Send the request as JSON.', { Connection: 'close' });
    }
    let body;
    try { body = JSON.parse(await readBody(req)); }
    catch (error) { return reject(res, error.status || 400, 'Invalid permission request.', { Connection: 'close' }); }
    if (session !== current || !allowed(id) || !hasActions(id)) {
      return reject(res, 403, 'Turn on “Allow desktop actions” for this chat on the desktop.');
    }
    if (!allowRequest(current.writes, SEND_RATE)) return reject(res, 429, 'Wait a moment before trying again.', { 'Retry-After': '60' });
    try {
      if (resource === 'approvals') {
        if (Object.keys(body ?? {}).length !== 2 || !CHAT_ID.test(body?.id ?? '') || !['allow', 'deny'].includes(body.decision)) {
          return reject(res, 400, 'Choose Allow once or Deny for this action.');
        }
        workspace.resolveActionApproval({ conversationId: id, id: body.id, decision: body.decision });
      } else {
        if (Object.keys(body ?? {}).length !== 2 || !CHAT_ID.test(body?.runId ?? '') || !['ask', 'auto', 'full'].includes(body.accessMode)) {
          return reject(res, 400, 'Choose a valid permission for the current desktop turn.');
        }
        workspace.updateRemoteTurnAccess({ id, runId: body.runId, accessMode: body.accessMode });
      }
      return respond(res, 200, { permissions: phonePermissions(id, workspace.getState()) });
    } catch {
      return reject(res, 409, 'This desktop turn or approval has already changed.');
    }
  }

  async function changePhoneModel(req, res, current, id) {
    const contentType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json' || req.headers['content-encoding']) {
      req.resume();
      return reject(res, 415, 'Send the request as JSON.', { Connection: 'close' });
    }
    let body;
    try { body = JSON.parse(await readBody(req)); }
    catch (error) { return reject(res, error.status || 400, 'Invalid model selection.', { Connection: 'close' }); }
    const snapshot = workspace.getState();
    const chat = session === current && allowed(id) && visibleConversations(snapshot).find(chat => chat.id === id);
    if (!chat) return reject(res, 404, 'This conversation is unavailable.');
    if (chat.runs?.some(run => run.status === 'running')) return reject(res, 409, 'Wait for the current turn to finish.');
    const selection = phoneModelChoice(body, phoneModelCatalog(snapshot.providers, chat.settings?.lead));
    if (!selection) return reject(res, 400, 'This model, reasoning mode or speed is unavailable.');
    if (!allowRequest(current.writes, SEND_RATE)) return reject(res, 429, 'Wait a moment before trying again.', { 'Retry-After': '60' });
    try {
      const lead = workspace.setRemoteLeadModel({ id, selection,
        signal: current.controller.signal, active: () => session === current && allowed(id) });
      return respond(res, 200, { model: publicModel(lead, snapshot.providers) });
    } catch {
      return reject(res, 409, 'The model could not be changed. Check the conversation on the desktop.');
    }
  }

  async function renamePhoneChat(req, res, current, id) {
    if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json' || req.headers['content-encoding']) {
      req.resume();
      return reject(res, 415, 'Send the chat name as JSON.');
    }
    let body;
    try { body = JSON.parse(await readBody(req)); }
    catch (error) { return reject(res, error.status || 400, 'Enter a valid chat name.'); }
    const title = body?.title;
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 120 || Object.keys(body).length !== 1) {
      return reject(res, 400, 'Enter a chat name between 1 and 120 characters.');
    }
    if (session !== current || !allowed(id)) return reject(res, 404, 'This conversation is unavailable.');
    if (!allowRequest(current.writes, SEND_RATE)) return reject(res, 429, 'Wait a moment before renaming again.', { 'Retry-After': '60' });
    workspace.renameConversation({ id, title });
    return respond(res, 200, { title: title.trim() });
  }

  async function dictateFromPhone(req, res, current, id) {
    const type = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (type !== 'audio/wav' || req.headers['content-encoding']) {
      req.resume();
      return reject(res, 415, 'Send a WAV recording.');
    }
    if (Number(req.headers['content-length']) > WAV_LIMIT) {
      req.resume();
      return reject(res, 413, 'Record up to five minutes at a time.');
    }
    if (current.dictating || !allowRequest(current.writes, SEND_RATE)) {
      req.resume();
      return reject(res, 429, 'Wait for the current dictation to finish.', { 'Retry-After': '60' });
    }
    const access = id ? phoneAccess(current, id) : null;
    const disconnected = new AbortController();
    const cancel = () => disconnected.abort();
    const signal = AbortSignal.any([current.controller.signal, disconnected.signal, ...(access ? [access.signal] : [])]);
    res.once('close', cancel);
    current.dictating = true;
    try {
      const wav = await readRequestBytes(req, WAV_LIMIT);
      if (signal.aborted || session !== current || (access && !access.active())) return;
      const result = await transcribePhoneAudio(wav, { signal });
      if (!signal.aborted && (!access || access.active())) respond(res, 200, { text: field(result?.text, TEXT_LIMIT).trim() });
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 413) return reject(res, 413, 'Record up to five minutes at a time.');
      if (error.code === 'PHONE_DICTATION_NO_KEY') {
        return reject(res, 503, 'Add an OpenAI dictation key in Settings on your computer.');
      }
      return reject(res, 502, 'Could not transcribe the recording. Check your OpenAI dictation settings on your computer.');
    } finally {
      res.off('close', cancel);
      current.dictating = false;
      if (signal.aborted && !res.destroyed && !res.headersSent) reject(res, 401, 'This link is no longer active.');
    }
  }

  function fullAccess(current, id) {
    if (current !== session || !workbench || !workspaceEnabled || scope !== 'workspace' ||
        current.mode === 'lan' || !hasActions(id) || !allowed(id)) return false;
    const access = workspace.remoteTurnAccess?.(id);
    return access?.accessMode === 'full' && !access.chatOnlyTurn;
  }

  async function handleWorkbench(req, res, current, id, feature) {
    if (!fullAccess(current, id)) {
      if (current.terminal) void current.terminal.close(id);
      return reject(res, 403, 'Enable workspace developer tools and Full access first.');
    }
    let body;
    try { body = JSON.parse(await readRequestBytes(req, 32768)); }
    catch { return reject(res, 400, 'Invalid workbench request.'); }
    if (!body || typeof body.clientID !== 'string' || !/^[a-f0-9-]{36}$/i.test(body.clientID) || typeof body.action !== 'string' ||
        !body.input || typeof body.input !== 'object' || Array.isArray(body.input)) {
      return reject(res, 400, 'Invalid workbench request.');
    }
    if (!fullAccess(current, id)) return reject(res, 403, 'Access changed.');
    try {
      // Network Git operations can outlast the ordinary chat socket timeout.
      if (feature === 'git') res.setTimeout(45000);
      const cwd = workspace.workbenchDirectory({ id });
      const tool = feature === 'terminal' ? (current.terminal ??= terminalFactory()) : (current.git ??= gitFactory());
      const access = phoneAccess(current, id);
      // The chat owns the revocable grant. A random per-connection identifier
      // keeps two paired phones from sharing a PTY within that grant.
      const data = await tool.run({ clientID: id, chatID: body.clientID, cwd,
        action: body.action, input: body.input, previewPort, signal: access.desktopSignal });
      if (!access.allowDesktopActions() || !fullAccess(current, id) || workspace.workbenchDirectory({ id }) !== cwd) {
        if (current.terminal) void current.terminal.close(id);
        return reject(res, 403, 'The workspace changed.');
      }
      if (Buffer.byteLength(JSON.stringify(data)) > 3 * 1024 * 1024) return reject(res, 413, 'Result too large.');
      return respond(res, 200, data);
    } catch {
      return reject(res, 409, 'Unable to complete that workbench request.');
    }
  }

  async function handle(req, res, current) {
    const route = req.url.split('?', 1)[0];
    if (session !== current || !current.origin || req.headers.host !== current.origin.host ||
        (req.headers.origin && req.headers.origin !== current.origin.origin) ||
        (current.mode === 'lan' && !isLocalPeer(req.socket.remoteAddress))) {
      return reject(res, 404, 'Page unavailable.', { Connection: 'close' });
    }
    if (current.mode !== 'lan' && req.method === 'HEAD' && route === ROOM_PATH + '/ready') {
      res.writeHead(204, { ...HEADERS, 'X-Convoke-Room': current.readiness });
      return res.end();
    }
    if (status !== 'ready' && !current.relay?.verified) return reject(res, 503, 'Phone access is starting.');
    const asset = STATIC.get(route);
    if (asset && (req.method === 'GET' || req.method === 'HEAD')) {
      const [filename, type] = asset;
      const body = await readFile(path.join(__dirname, 'remote', filename));
      res.writeHead(200, { ...HEADERS, 'Content-Type': type });
      return res.end(req.method === 'GET' ? body : undefined);
    }
    if (route !== API_PATH && !route.startsWith(API_PATH + '/')) {
      return reject(res, 404, 'Page unavailable.');
    }
    const assetRoute = /^\/remote\/api\/chats\/([a-z0-9_-]{1,160})\/artifacts\/([A-Za-z0-9_-]{1,160})$/i.exec(route);
    if (assetRoute && (req.method === 'GET' || req.method === 'HEAD')) {
      const [, id, token] = assetRoute;
      const grant = current.artifacts.authenticate(id, token);
      if (grant && shares(id)) {
        if (!allowRequest(current.assetReads, 600)) return reject(res, 429, 'Try opening the file again in a moment.');
        const chat = visibleConversations().find(chat => chat.id === id);
        if (chat && await current.artifacts.serve(req, res, chat, grant, phoneAccess(current, id), HEADERS,
          () => visibleConversations().find(item => item.id === id))) return;
      }
      return reject(res, 404, 'This file is unavailable.');
    }
    if (!accepts(req, current.secret)) {
      return reject(res, 401, 'This link is no longer active.', { 'WWW-Authenticate': 'Bearer', Connection: 'close' });
    }
    if (req.method === 'POST' && route === API_PATH + '/live-activity' && current.updates) {
      if (!allowRequest(current.activityRate, 30)) return reject(res, 429, 'Slow down.');
      try {
        const body = JSON.parse(await readRequestBytes(req, 4096));
        if (session === current && current.updates.register(body)) return respond(res, 200, { accepted: true });
      } catch {}
      return reject(res, 400, 'Invalid Live Activity registration.');
    }
    const tool = /^\/remote\/api\/chats\/([a-zA-Z0-9_-]{1,160})\/workbench\/(git|terminal)$/.exec(route);
    if (tool && req.method === 'POST') {
      if (!allowRequest(current.toolsRate, 480)) return reject(res, 429, 'Slow down.');
      return handleWorkbench(req, res, current, tool[1], tool[2]);
    }
    // Keep sequential file writes independent of the chat polling quota.
    const chunk = /^\/remote\/api\/chats\/uploads\/([a-f0-9]{48})\/([0-3])\/(\d+)$/.exec(route);
    if (chunk && req.method === 'POST' && current.uploads.has(chunk[1])) {
      return appendUpload(req, res, current, chunk[1], Number(chunk[2]), Number(chunk[3]));
    }
    if (!allowRequest(current.reads, READ_RATE)) {
      return reject(res, 429, 'Wait a moment before trying again.', { 'Retry-After': '60', Connection: 'close' });
    }
    // A single-chat key must never list monitors or start a desktop capture.
    if (req.method === 'GET' && scope === 'workspace' && workspaceEnabled && screens) {
      const display = /^\/remote\/api\/chats\/screens(?:\/([a-zA-Z0-9_-]{1,64}))?$/.exec(route);
      if (display) {
        const signal = current.relay?.controller
          ? AbortSignal.any([current.controller.signal, current.relay.controller.signal])
          : current.controller.signal;
        return screens.serve({ id: display[1], signal, res, headers: HEADERS,
          onViewing(label) {
            if (sharedDisplay === label) return;
            sharedDisplay = label;
            notify();
          },
          reply: (code, body) => respond(res, code, body) });
      }
    }
    const receipt = /^\/remote\/api\/chats\/receipts\/([a-f0-9]{32})$/.exec(route);
    if (receipt && req.method === 'POST') return checkDelivery(res, current, receipt[1]);
    if (attachmentStore && route === API_PATH + '/uploads' && req.method === 'POST') {
      return startUpload(req, res, current);
    }
    const cancel = /^\/remote\/api\/chats\/uploads\/([a-f0-9]{48})$/.exec(route);
    if (cancel && req.method === 'DELETE') {
      await dropUpload(current, cancel[1]);
      return respond(res, 200, {});
    }
    if (route === API_PATH && req.method === 'GET') {
      // Both the native app and web client fetch this list after reading the invitation.
      if (scope === 'workspace' && !current.pairedAt) {
        current.pairedAt = Date.now();
        notify();
      }
      const snapshot = workspace.getState();
      const chats = visibleConversations(snapshot).filter(chat => shares(chat.id))
        .sort((a, b) => time(b.sidebarUpdatedAt ?? b.updatedAt).localeCompare(time(a.sidebarUpdatedAt ?? a.updatedAt)))
        .map(chat => summary(chat, snapshot.pendingApprovals));
      return respond(res, 200, { chats, mode: current.mode === 'tailscale' ? 'internet' : current.mode,
        ...(current.mode !== 'lan' && { deliveryReceipts: true }),
        ...(workspaceEnabled && { scope, projects: publicProjects(snapshot) }),
        ...(workbench && { workbench: true }), ...(current.updates && { liveUpdates: true }), appearance: getAppearance() });
    }
    if (route === API_PATH && req.method === 'POST' && workspaceEnabled && workspace.createRemoteChat && openConversation) {
      return createChat(req, res, current);
    }
    if (route === API_PATH + '/models' && req.method === 'GET' && workspaceEnabled && workspace.createRemoteChat) {
      return respond(res, 200, workspaceDraftModels(workspace.getState()));
    }
    if (route === API_PATH + '/dictation' && req.method === 'POST' && workspaceEnabled && transcribePhoneAudio) {
      return dictateFromPhone(req, res, current);
    }
    const segments = route.slice(API_PATH.length + 1).split('/');
    const [id, resource] = segments;
    const snapshot = workspace.getState();
    const chat = CHAT_ID.test(id) && shares(id) && visibleConversations(snapshot).find(chat => chat.id === id);
    if (!chat) return reject(res, 404, 'This conversation is unavailable.', { Connection: 'close' });
    if (segments.length === 1 && req.method === 'GET') {
      const state = summary(chat, snapshot.pendingApprovals);
      const run = state.status === 'running' ? chat.runs?.at(-1) : undefined;
      const { transcript, assistantRuns } = readTranscript(chat, req.headers['x-convoke-history'], snapshot.providers);
      const latest = run ?? chat.runs?.at(-1);
      const turn = latest && (run || !assistantRuns.has(latest.id)) && publicTurn(latest, snapshot.providers);
      const pendingText = publicReply(run);
      const pendingUpdate = publicUpdate(run);
      const activity = publicActivity(run, state.status);
      const queue = publicQueue(chat);
      const question = publicQuestion(chat);
      if (question) {
        const images = current.artifacts.questionImages(chat);
        if (images.length) question.artifacts = images;
      }
      const controls = run && workspace.remoteLeadControls?.({ id, active: () => true, allowDesktopActions: () => hasActions(id) });
      return respond(res, 200, { chat: {
        ...state, ...transcript,
        ...(turn && { turn }),
        ...(queue.length && { queue, ...(chat.queuePaused && { queuePaused: true }) }),
        ...(controls?.canSteer && { canSteer: true }),
        ...(controls?.canStop && CHAT_ID.test(controls.stopRunId) && { canStop: true, stopRunId: controls.stopRunId }),
        ...publicAgents(chat, snapshot.providers, req.headers['x-convoke-agent'], agentId =>
          workspace.canSendRemoteAgentText?.({ id, agentId }), turns.get(id)?.activeWorkers, (lane, agentId) =>
          readTranscript(lane, req.headers['x-convoke-agent-history'], snapshot.providers, agentId).transcript),
        model: publicModel(run?.model ?? chat.settings?.lead, snapshot.providers),
        ...(workspace.setRemoteLeadModel && { canChangeModel: true }),
        ...((workspace.remoteTurnAccess || hasActions(id)) && { permissions: phonePermissions(id, snapshot) }),
        ...(activity && { activity }),
        ...(question && { question }),
        ...(pendingUpdate && { pendingUpdate }),
        ...(pendingText && { pendingText })
      } });
    }
    if (segments.length === 2 && resource === 'open' && req.method === 'POST' && workspaceEnabled && openConversation) {
      if (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']) {
        req.resume();
        return reject(res, 400, 'Opening a conversation does not accept a request body.', { Connection: 'close' });
      }
      if (!allowRequest(current.opens, OPEN_RATE)) return reject(res, 429, 'Wait a moment before opening another chat.', { 'Retry-After': '60' });
      await openConversation(id);
      return respond(res, 200, { accepted: true });
    }
    if (segments.length === 2 && resource === 'model' && workspace.setRemoteLeadModel) {
      if (req.method === 'GET') return respond(res, 200, phoneModelCatalog(snapshot.providers, chat.settings?.lead));
      if (req.method === 'POST') return changePhoneModel(req, res, current, id);
    }
    if (segments.length === 2 && resource === 'messages' && req.method === 'POST') return send(req, res, current, id);
    if (segments.length === 2 && resource === 'rename' && req.method === 'POST' && workspace.renameConversation) {
      return renamePhoneChat(req, res, current, id);
    }
    if (segments.length === 2 && resource === 'dictation' && req.method === 'POST' && transcribePhoneAudio) {
      return dictateFromPhone(req, res, current, id);
    }
    if (segments.length === 4 && resource === 'agents' && CHAT_ID.test(segments[2]) && segments[3] === 'messages' &&
        workspace.sendRemoteAgentText && req.method === 'POST') return sendAgent(req, res, current, id, segments[2]);
    if (segments.length === 2 && resource === 'stop' && req.method === 'POST') return followUpAction(req, res, current, id);
    if (segments.length === 4 && resource === 'queue' && CHAT_ID.test(segments[2]) && req.method === 'POST') {
      const [, , messageId, action] = segments;
      if (action === 'steer') return followUpAction(req, res, current, id, messageId);
      if (['edit', 'remove', 'cancel'].includes(action)) return changeQueuedMessage(req, res, current, id, messageId, action);
    }
    if (segments.length === 2 && req.method === 'POST' && ['permissions', 'approvals'].includes(resource)) {
      return changePhonePermission(req, res, current, id, resource);
    }
    return reject(res, 404, 'Page unavailable.', { Connection: 'close' });
  }

  function closeRelay(relay) {
    if (!relay) return;
    relay.controller.abort();
    clearTimeout(relay.probeTimer);
    if (relay.tunnel) return relay.closing ??= Promise.resolve().then(() => relay.tunnel.close());
  }

  function watchRelay(current, relay, signal) {
    let failures = 0;
    function schedule() {
      if (!signal.aborted) relay.probeTimer = setTimeout(probe, relayCheckInterval).unref();
    }
    async function probe() {
      let reachable = false;
      try { reachable = await probeTunnel(current.origin.origin, current.readiness, signal); }
      catch { /* Let the existing connector recover from a route failure. */ }
      if (signal.aborted || current !== session || current.relay !== relay) return;
      failures = reachable ? 0 : failures + 1;
      const next = reachable ? 'ready' : failures >= 3 ? 'reconnecting' : status;
      if (status !== next) {
        status = next;
        notify();
      }
      schedule();
    }
    schedule();
  }

  async function connectRelay(current, local) {
    const relay = { controller: new AbortController(), verified: false };
    current.relay = relay;
    const signal = AbortSignal.any([current.controller.signal, relay.controller.signal]);
    const advance = stage => {
      current.stage = stage;
      if (status === 'starting') notify();
    };
    try {
      advance('starting-relay');
      relay.tunnel = await startTunnel(local, {
        cacheDir: tunnelCacheDir, signal, retryProvisioning: true, keepConnected: true,
        onExit() {
          if (signal.aborted || session !== current || current.relay !== relay) return;
          relay.stopped = true;
          relay.controller.abort();
          clearTimeout(relay.probeTimer);
          if (relay.verified) {
            current.origin = undefined;
            recoverRelay(current, local, relay);
          }
        },
      });
      signal.throwIfAborted();
      const origin = new URL(relay.tunnel.url);
      if (origin.protocol !== 'https:' || origin.origin !== relay.tunnel.url || !HOST_PATTERN.test(origin.hostname)) {
        throw new Error('Invalid HTTPS phone link.');
      }
      current.origin = origin;
      advance('checking-route');
      await verifyTunnel(origin.origin, current.readiness, signal, {
        initialRetryDelays: EARLY_ROUTE_RETRY_DELAYS,
        onWaiting(stage) {
          if (signal.aborted || current.relay !== relay) return;
          advance(stage);
          // Return a starting snapshot to the renderer. The existing state
          // subscription publishes the verified link even if Settings closes.
          current.background.resolve();
        }
      });
      signal.throwIfAborted();
      relay.verified = true;
      if (current.lastRelayOrigin && current.lastRelayOrigin !== origin.origin) {
        current.linkRenewed = true;
        current.pairedAt = undefined;
      }
      current.lastRelayOrigin = origin.origin;
      status = 'ready';
      notify();
      watchRelay(current, relay, signal);
    } catch (error) {
      current.origin = undefined;
      await Promise.allSettled([closeRelay(relay)]);
      if (relay.stopped) throw new QuickTunnelError('The Cloudflare relay stopped during startup.', { transient: true });
      throw error;
    }
  }

  function recoverRelay(current, local, previous) {
    if (current.recovery) return;
    status = 'reconnecting';
    const { signal } = current.controller;
    current.recovery = (async () => {
      await Promise.allSettled([closeRelay(previous)]);
      let attempt = 0;
      while (!signal.aborted) {
        const wait = reconnectDelays[Math.min(attempt++, reconnectDelays.length - 1)];
        await delay(wait, undefined, { signal, ref: false });
        try {
          await connectRelay(current, local);
          return;
        } catch { /* Retry while phone access is still enabled. */ }
      }
    })().catch(() => {}).finally(() => { current.recovery = undefined; });
    notify();
  }

  // Keep the same loopback server and credentials across private route outages.
  // Replacing or disabling the link aborts both the retry timer and the current Serve process.
  async function maintainPrivate(current, local) {
    const lifetime = current.controller.signal;
    let attempt = 0;
    let verifiedOrigin;
    while (!lifetime.aborted) {
      const relay = current.relay = { controller: new AbortController() };
      const signal = AbortSignal.any([lifetime, relay.controller.signal]);
      try {
        current.stage = 'starting-relay';
        notify();
        relay.tunnel = await startPrivate(local, signal, cause => {
          relay.controller.abort(cause ?? new TailscaleError('Tailscale stopped.', true));
        });
        signal.throwIfAborted();
        const { origin } = relay.tunnel;
        if (verifiedOrigin && verifiedOrigin !== origin.origin) {
          throw new TailscaleError('The Tailscale computer address changed. Restart phone access and pair again.');
        }
        current.origin = origin;
        if (resumePrivate && !verifiedOrigin) {
          let saved;
          try { saved = privateStore.read(); }
          catch { throw new TailscaleError('Could not unlock the saved phone link. Unlock your computer and retry, or turn off phone access to forget it.'); }
          if (saved?.origin === origin.origin && /^[A-Za-z0-9_-]{43}$/.test(saved.key))
            current.secret = Buffer.from(saved.key);
        }
        current.stage = 'checking-route';
        notify();
        try {
          await verifyTunnel(origin.origin, current.readiness, signal);
        } catch {
          throw new TailscaleError('The private HTTPS link did not respond. Check MagicDNS and HTTPS certificates, then retry.', true);
        }
        signal.throwIfAborted();
        if (resumePrivate && !verifiedOrigin) {
          try { privateStore.save({origin: origin.origin, key: current.secret.toString()}); }
          catch { throw new TailscaleError('Could not save this private link in secure storage. Unlock your computer and retry.'); }
        }
        verifiedOrigin = origin.origin;
        attempt = 0;
        status = 'ready';
        notify();
        current.background.resolve();
        // Serve can remain running after the network changes, even with a dead route.
        let misses = 0;
        while (!signal.aborted) {
          await delay(relayCheckInterval, undefined, {signal, ref:false});
          if (!resumePrivate) continue;
          let ok = false;
          try { ok = await probeTunnel(origin.origin, current.readiness, signal); }
          catch { /* A transport failure counts as a missed check. */ }
          misses = ok ? 0 : misses + 1;
          if (misses >= 3) throw new TailscaleError('The private phone link stopped responding.', true);
        }
        signal.throwIfAborted();
      } catch (cause) {
        const failure = signal.reason ?? cause;
        current.origin = undefined;
        await Promise.allSettled([closeRelay(relay)]);
        if (lifetime.aborted) return;
        if (!resumePrivate || !(failure instanceof TailscaleError && failure.transient)) throw failure;
        status = 'reconnecting';
        notify();
        current.background.resolve();
        const wait = reconnectDelays[Math.min(attempt++, reconnectDelays.length - 1)];
        await delay(wait, undefined, {signal: lifetime, ref:false});
      }
    }
  }

  function start(nextMode, nextAddress) {
    const barrier = detach();
    mode = nextMode;
    address = nextAddress;
    status = 'starting';
    error = '';
    const current = {
      mode, background: Promise.withResolvers(), controller: new AbortController(), secret: Buffer.from(randomBytes(32).toString('base64url')),
      readiness: randomBytes(16).toString('hex'), stage: 'listening', reads: [], writes: [], opens: [], createdChats: new Map(), receipts: new Map(), uploads: new Map(),
      toolsRate: [], activityRate: [],
      artifacts: createPhoneArtifacts({ openPhoneFile, openPhoneImage }), assetReads: [], transcriptVersions: new WeakMap()
    };
    const { signal } = current.controller;
    session = current;
    if (scope === 'workspace' && mode !== 'lan') {
      current.updates = liveUpdatesFactory({ snapshot() {
        const snapshot = workspace.getState();
        const approvals = snapshot.pendingApprovals ?? [];
        return visibleConversations(snapshot).map(chat => ({
          status: summary(chat, approvals).sidebarStatus,
          approval: approvals.some(item => item.conversationId === chat.id)
        }));
      } });
    }
    current.ready = (async () => {
      try {
        await barrier;
        signal.throwIfAborted();
        const server = http.createServer({
          maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 90000,
          keepAliveTimeout: 1000, connectionsCheckingInterval: 1000
        }, (req, res) => {
          void handle(req, res, current).catch(() => {
            if (!res.headersSent) reject(res, 500, 'Convoke could not complete this request.', { Connection: 'close' });
            else res.destroy();
          });
        });
        current.server = server;
        server.maxHeadersCount = 40;
        server.maxConnections = 32;
        server.maxRequestsPerSocket = 24;
        server.setTimeout(15000, socket => socket.destroy());
        server.on('error', () => {
          if (status === 'ready' || status === 'reconnecting') fail(current, 'The phone connection stopped. Start phone access again.');
        });

        const host = nextMode === 'lan' ? nextAddress : '127.0.0.1';
        await listen(server, host, signal);
        signal.throwIfAborted();
        const local = 'http://' + host + ':' + server.address().port;
        if (nextMode === 'tailscale') {
          await maintainPrivate(current, local);
        } else if (nextMode === 'internet') {
          try {
            await connectRelay(current, local);
          } catch (cause) {
            signal.throwIfAborted();
            // Only replace a dead or unresponsive relay. A pending DNS record
            // needs the original hostname to stay alive.
            if (!(cause instanceof QuickTunnelError && cause.transient) && cause.code !== 'PHONE_ROUTE_TIMEOUT') throw cause;
            current.stage = 'retrying-relay';
            notify();
            await delay(reconnectDelays[0], undefined, { signal });
            await connectRelay(current, local);
          }
        } else {
          current.origin = new URL(local);
          status = 'ready';
          notify();
        }
      } catch (cause) {
        if (signal.aborted) return;
        const message = nextMode === 'tailscale'
          ? cause instanceof TailscaleError ? cause.message
            : current.stage === 'checking-route' ? 'The private HTTPS link did not respond. Check MagicDNS and HTTPS certificates, then retry.'
              : 'Could not read Tailscale status. Check that the Tailscale service is running.'
          : nextMode === 'lan'
          ? 'Convoke could not listen on the selected local network. Check the connection and try again.'
          : cause instanceof QuickTunnelError ? `${cause.message} Try again later or use LAN.`
            : cause.code === 'PHONE_DNS_TIMEOUT' ? 'Cloudflare still hasn’t published the phone link. Try again later or choose another connection.'
            : ['checking-route', 'waiting-route', 'waiting-dns'].includes(current.stage) ? 'Convoke could not reach the new HTTPS phone link. Try again or use LAN.'
              : 'Convoke could not start the HTTPS phone link. Check the connection and try again.';
        fail(current, message, cause instanceof TailscaleError ? cause.setupUrl : undefined);
      }
    })();
    notify();
    return Promise.race([current.ready, current.background.promise]);
  }

  async function setEnabled({ id, enabled: requested, mode: nextMode = mode, address: nextAddress, phoneApprovals, useDesktopPermissions, remember = false, replaceLink = false,
    workbench: tools = false, previewPort: port } = {}) {
    if (closing) throw new Error('Convoke is closing.');
    if (typeof requested !== 'boolean') throw new Error('Choose whether to enable phone access.');
    if (scope === 'chat' && (typeof id !== 'string' || !CHAT_ID.test(id))) throw new Error('Choose a saved conversation.');
    if (scope === 'workspace' && (id !== undefined || phoneApprovals !== undefined)) throw new Error('Choose workspace phone access.');
    if (phoneApprovals !== undefined && typeof phoneApprovals !== 'boolean') throw new Error('Choose whether to allow desktop actions.');
    if (useDesktopPermissions !== undefined && (scope !== 'workspace' || typeof useDesktopPermissions !== 'boolean')) {
      throw new Error('Choose workspace desktop permissions.');
    }
    if (scope === 'workspace' && !requested) {
      workbench = false;
      previewPort = undefined;
      privateStore?.clear();
      resumePrivate = false;
    }
    if (!requested) {
      if (scope === 'workspace') {
        if (workspaceEnabled) {
          workspaceEnabled = false;
          workspaceDesktopDefault = false;
          restrictedChats.clear();
          for (const id of phoneApprovalChats.keys()) revokePhoneApproval(id);
          status = 'off';
          error = '';
          detach();
          notify();
        }
        await cleanup;
      } else await revoke(id);
      return state({ id });
    }
    if (scope === 'chat' && !visibleConversations().some(chat => chat.id === id)) throw new Error('Choose an active saved conversation.');
    if (nextMode !== 'lan' && nextMode !== 'internet' && !(scope === 'workspace' && nextMode === 'tailscale')) throw new Error('Choose LAN or Internet phone access.');
    if (nextMode === 'lan') {
      const addresses = networkAddresses();
      nextAddress ??= addresses.find(item => item.address === address)?.address ?? addresses[0]?.address;
      if (!addresses.some(item => item.address === nextAddress)) {
        throw new Error('Choose an available local network, or use Internet phone access.');
      }
    } else nextAddress = '';

    if (replaceLink && (scope !== 'workspace' || replaceLink !== true || !workspaceEnabled)) {
      throw new Error('Enable workspace phone access before replacing the link.');
    }
    if (scope === 'workspace') {
      if (tools && requested && (tools !== true || !useDesktopPermissions || nextMode === 'lan' ||
        (port != null && (!Number.isInteger(port) || port < 1024 || port > 65535)))) {
        throw new Error('Use an HTTPS link with desktop permissions. Choose a port from 1024 to 65535 or leave it blank.');
      }
      // Never upgrade an existing bearer to shell access. Restart phone
      // access or rotate the link on the computer to change this grant.
      if (!workspaceEnabled || replaceLink || mode !== nextMode) {
        workbench = tools === true && (!workspaceEnabled || workspaceDesktopDefault);
        previewPort = workbench ? port : undefined;
      }
      if (replaceLink || nextMode !== 'tailscale' || workbench && (!workspaceEnabled || mode !== nextMode)) privateStore?.clear();
      if (!workspaceEnabled || nextMode !== mode) resumePrivate = Boolean(privateStore && nextMode === 'tailscale' && remember === true);
    }
    const added = !shares(id);
    const permissionChanged = typeof phoneApprovals === 'boolean' && setPhoneApproval(id, phoneApprovals);
    if (scope === 'workspace') {
      if (!workspaceEnabled) workspaceDesktopDefault = useDesktopPermissions === true;
      workspaceEnabled = true;
    }
    else enabled.add(id);
    if (replaceLink || !session || mode !== nextMode || address !== nextAddress) {
      await start(nextMode, nextAddress);
    } else {
      if (added || permissionChanged) notify();
      await Promise.race([session.ready, session.background.promise]);
    }
    return state({ id });
  }

  async function close() {
    closing = true;
    workspaceEnabled = false;
    enabled.clear();
    for (const id of phoneApprovalChats.keys()) revokePhoneApproval(id);
    status = 'off';
    error = '';
    const done = detach();
    notify();
    await done;
  }

  return { state, isCurrent, setEnabled, workspaceChatActionsState, setWorkspaceChatActions, revoke, close };
}

function createRemoteControl(options) {
  // Each invitation type owns its listener, bearer key and turn cancellation signals.
  const chat = createPhoneSession({ ...options, scope: 'chat' });
  const workspace = createPhoneSession({ ...options, scope: 'workspace' });
  return {
    state: chat.state,
    setEnabled: chat.setEnabled,
    workspaceChatActionsState: workspace.workspaceChatActionsState,
    setWorkspaceChatActions: workspace.setWorkspaceChatActions,
    workspaceState: () => workspace.state(),
    setWorkspaceEnabled: workspace.setEnabled,
    isCurrent: snapshot => (snapshot.scope === 'workspace' ? workspace : chat).isCurrent(snapshot),
    revoke: id => Promise.all([chat.revoke(id), workspace.revoke(id)]),
    close: () => Promise.all([chat.close(), workspace.close()])
  };
}

module.exports = { createRemoteControl };
