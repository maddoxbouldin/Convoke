'use strict';

const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const http = require('node:http');
const { isIPv4 } = require('node:net');
const path = require('node:path');
const { liveRoomAddresses } = require('./live-room');
const { HOST_PATTERN, ROOM_PATH, waitForRoute } = require('./live-room-internet');
const { startQuickTunnel } = require('./quick-tunnel');
const { label: responseStatus } = require('./renderer/response-status');
const { providerIdPattern } = require('./providers/session-paths');

const REMOTE_PATH = '/remote/';
const API_PATH = REMOTE_PATH + 'api/chats';
const TEXT_LIMIT = 20_000;
const BODY_LIMIT = TEXT_LIMIT * 6 + 32;
const TRANSCRIPT_LIMIT = 512_000;
const PENDING_TEXT_LIMIT = 16_000;
const PENDING_UPDATE_LIMIT = 4_000;
const MESSAGE_LIMIT = 250;
const AGENT_LIMIT = 100;
const AGENT_TEXT_LIMIT = 16_000;
const MODEL_PROVIDER_LIMIT = 32;
const MODEL_PER_PROVIDER_LIMIT = 64;
const MODEL_CATALOG_LIMIT = 384;
const REASONING_ID = /^[a-z0-9_-]{1,48}$/i;
const MODEL_ALIAS = /^(?:(?:provider|model)\s+)?(?:default|recommended)(?:[\s()\[\]-]+(?:recommended|default)[)\]]*)?$/i;
const UNAVAILABLE_PROVIDERS = new Set(['unavailable', 'error', 'missing', 'not_installed', 'not_authenticated', 'signed_out']);
const RATE_WINDOW = 60_000;
const READ_RATE = 300;
const SEND_RATE = 12;
const EARLY_ROUTE_RETRY_DELAYS = [200, 400, 700];
const CHAT_ID = /^[a-z0-9_-]{1,160}$/i;
const STATUS = new Set(['running', 'completed', 'waiting_for_input', 'failed', 'cancelled']);
const BUSY_AGENT = new Set(['queued', 'planning', 'running']);
const STATIC = new Map([
  [REMOTE_PATH, ['index.html', 'text/html; charset=utf-8']],
  [REMOTE_PATH + 'app.js', ['app.js', 'text/javascript; charset=utf-8']],
  [REMOTE_PATH + 'markdown.js', ['../renderer/markdown.js', 'text/javascript; charset=utf-8']],
  [REMOTE_PATH + 'styles.css', ['styles.css', 'text/css; charset=utf-8']]
]);
const HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
};

function phoneAddresses() {
  return liveRoomAddresses().filter(({ address }) => !address.startsWith('127.'));
}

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

function respond(res, status, body, extra) {
  res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...extra });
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

function readBody(req) {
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
      if (length > BODY_LIMIT) {
        complete(Object.assign(new Error('The message is too large.'), { status: 413 }));
        req.resume();
      } else chunks.push(chunk);
    };
    const finish = () => complete(null, Buffer.concat(chunks, length).toString('utf8'));
    const close = () => complete(new Error('The request ended early.'));
    req.on('data', read);
    req.once('end', finish);
    req.once('error', complete);
    req.once('close', close);
  });
}

function field(value, limit) {
  return typeof value === 'string' ? value.slice(0, limit) : '';
}

function publicQueue(chat) {
  let remaining = TRANSCRIPT_LIMIT;
  const queue = [];
  for (const entry of chat.queuedMessages ?? []) {
    if (entry.participant?.id !== 'remote-phone' || !CHAT_ID.test(entry.id ?? '') || typeof entry.text !== 'string') continue;
    if (queue.length >= MESSAGE_LIMIT || entry.text.length > remaining) break;
    const text = field(entry.text, TEXT_LIMIT);
    queue.push({ id: entry.id, text, steering: Boolean(entry.sending || entry.steerDeferred), version: entry.editRevision ?? 0 });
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

function transcript(messages) {
  const result = [];
  let remaining = TRANSCRIPT_LIMIT;
  for (let i = (messages?.length ?? 0) - 1; i >= 0 && result.length < MESSAGE_LIMIT && remaining > 0; i--) {
    const message = messages[i];
    if (!['user', 'assistant'].includes(message?.role) || typeof message.text !== 'string' || !message.text.length) continue;
    if (result.length && message.text.length > remaining) break;
    const text = message.text.slice(0, remaining);
    remaining -= text.length;
    result.push({ id: field(message.id, 160) || String(i), role: message.role, text, createdAt: time(message.createdAt) });
  }
  return result.reverse();
}

function publicQuestion(chat) {
  const run = chat.runs?.at(-1);
  if (run?.status !== 'waiting_for_input') return;
  const question = chat.messages?.findLast(message => message.role === 'assistant' && message.runId === run.id)?.question;
  if (!CHAT_ID.test(run.id ?? '') || !question?.options?.length) return;
  const options = question.options.slice(0, 3).map(option => field(option, 500)).filter(Boolean);
  if (options.length < 2) return;
  return { runId: run.id, prompt: field(question.prompt, 1600), options, recommended: options[question.recommended] ? question.recommended : 0 };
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
  const model = selection.model ? models.find(item => item.id === selection.model)
    : models.find(item => item.isDefault) ?? models.find(item => item.id === 'default') ?? models[0];
  const modes = model?.reasoningModes ?? [];
  const mode = modes.find(item => item.id === (selection.reasoningMode || model?.defaultReasoningMode));
  return {
    provider: field(provider?.label || selection.provider, 100),
    model: field(model?.label || model?.id || selection.model, 140),
    reasoning: field(mode?.label || selection.reasoningMode || (modes.length ? 'Default' : ''), 60)
  };
}

function phoneSelectableModel(model) {
  return typeof model?.id === 'string' && model.id.trim() === model.id && model.id.length > 0 && model.id.length <= 300 &&
    model.installed !== false && ![model.id, model.label].some(value => typeof value === 'string' && MODEL_ALIAS.test(value.trim())) &&
    !model.creditOnly && !model.requiresCredits && !model.requiresUsageCredits && !model.requiresExtraUsage &&
    !/fable|credit[s]?[ -]only|requires (?:extra usage|(?:usage )?credits)/i.test(
      [model.id, model.label, model.resolvedModel, model.description].filter(Boolean).join(' '));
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
    const models = (provider.models || []).filter(phoneSelectableModel);
    if (provider.id === lead?.provider) {
      const stored = (provider.models || []).find(item => item.id === lead.model ||
        (!lead.model && item.isDefault));
      const chosen = models.find(item => item.id === lead.model) ??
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
      return { id: model.id, label: field(model.label || model.id, 140), modes,
        defaultMode: modes.some(mode => mode.id === model.defaultReasoningMode) ? model.defaultReasoningMode : '' };
    });
    if (!options.length) continue;
    catalog.push({ id: provider.id, label: field(provider.label || provider.id, 100), models: options });
    budget -= options.length;
  }
  return { providers: catalog, ...(selection && { selection }) };
}

function publicAgents(chat, providers, selectedId) {
  const byId = new Map();
  function add(agent, run, lane) {
    if (!agent || typeof agent.id !== 'string' || !CHAT_ID.test(agent.id) || agent.id === 'lead' ||
        !agent.label || !agent.provider) return;
    const status = STATUS.has(agent.status) || BUSY_AGENT.has(agent.status) ? agent.status : 'ready';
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
  const agents = records.slice(0, AGENT_LIMIT).map(({ agent, status }) => ({
    id: agent.id, label: field(agent.label, 120), status, model: publicModel(agent, providers)
  }));
  const selected = agents.some(agent => agent.id === selectedId) && byId.get(selectedId);
  if (!selected) return agents.length ? { agents } : {};
  const { agent, run, lane, status } = selected;
  const assignment = run?.events?.findLast(event => event.type === 'agent_assignment' && event.agentId === agent.id && event.senderAgentId === 'lead');
  const message = lane && run?.id && lane.messages?.findLast(item => item.role === 'assistant' && item.runId === run.id);
  return { agents, agent: {
    id: agent.id,
    assignment: field(assignment?.text || agent.instructions, PENDING_UPDATE_LIMIT),
    text: field(message?.text || agent.text, AGENT_TEXT_LIMIT),
    ...(status === 'running' && run && {
      activity: responseStatus(run, agent.id, status) || 'Working…',
      update: publicUpdate(run, agent.id)
    })
  } };
}

function listen(server, address, signal) {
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
    try { server.listen({ host: address, port: 0, signal }); }
    catch (error) { finish(error); }
  });
}

function stopServer(server) {
  if (!server) return;
  return new Promise(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function createRemoteControl({
  workspace, tunnelCacheDir, onChange, networkAddresses = phoneAddresses,
  startTunnel = startQuickTunnel, verifyTunnel = waitForRoute, getAppearance = () => undefined
}) {
  const enabled = new Set();
  const phoneApprovalChats = new Set();
  const turns = new Map();
  const transcriptVersions = new WeakMap();
  let session;
  let mode = 'lan';
  let address = '';
  let status = 'off';
  let error = '';
  let revision = 0;
  let closing = false;
  let cleanup = Promise.resolve();

  function visibleConversations(snapshot = workspace.getState()) {
    return (snapshot.conversations ?? []).filter(chat =>
      !chat.archived && typeof chat.id === 'string' && CHAT_ID.test(chat.id)
    );
  }

  function allowed(id) {
    return enabled.has(id) && visibleConversations().some(chat => chat.id === id);
  }

  function state({ id = null } = {}) {
    const visible = new Set(visibleConversations().map(chat => chat.id));
    const permitted = enabled.has(id) && visible.has(id);
    const enabledCount = [...enabled].filter(item => visible.has(item)).length;
    const addresses = networkAddresses();
    let url = '';
    if (enabledCount && session?.origin && status === 'ready') {
      const fragment = new URLSearchParams({ key: session.secret.toString() });
      if (permitted) fragment.set('chat', id);
      url = session.origin.origin + REMOTE_PATH + '#' + fragment;
    }
    return { id, enabled: permitted, phoneApprovals: permitted && phoneApprovalChats.has(id), enabledCount,
      mode, status, stage: stage(), url, error, address, addresses, revision };
  }

  function isCurrent(snapshot) {
    return snapshot.revision === revision && snapshot.status === status && (!snapshot.enabled || allowed(snapshot.id));
  }

  function stage() {
    return status === 'starting' ? session?.stage ?? '' : '';
  }

  function notify() {
    revision++;
    onChange?.({ revision, status, stage: stage() });
  }

  function detach() {
    const previous = session;
    if (!previous) return cleanup;
    session = undefined;
    previous.controller.abort();
    for (const turn of turns.values()) {
      if (turn.session === previous) turn.controller.abort();
    }
    turns.clear();
    const shutdown = Promise.allSettled([
      stopServer(previous.server),
      previous.tunnel?.close(),
      previous.ready
    ]);
    cleanup = Promise.all([cleanup, shutdown]).then(() => undefined);
    return cleanup;
  }

  function fail(current, message) {
    if (session !== current) return;
    detach();
    status = 'error';
    error = message;
    notify();
  }

  function revoke(id) {
    if (!enabled.delete(id)) return cleanup;
    phoneApprovalChats.delete(id);
    turns.get(id)?.controller.abort();
    turns.delete(id);
    if (!enabled.size) {
      detach();
      status = 'off';
      error = '';
    }
    notify();
    return cleanup;
  }

  function summary(chat) {
    const latest = chat.runs?.at(-1)?.status;
    return {
      id: chat.id, title: field(chat.title, 240) || 'Conversation', updatedAt: time(chat.updatedAt),
      status: turns.get(chat.id)?.running || chat.runs?.some(run => run.status === 'running')
        ? 'running' : (STATUS.has(latest) ? latest : 'idle')
    };
  }

  function readTranscript({ messages, updatedAt }, knownVersion) {
    const last = messages?.at(-1);
    const cached = messages && transcriptVersions.get(messages);
    // Workspace turns append messages. Editing a message creates a new conversation and transcript.
    if (cached && cached.version === knownVersion && cached.length === messages.length &&
        cached.last === last && cached.lastText === last?.text && cached.updatedAt === updatedAt) {
      return { historyVersion: cached.version };
    }

    const projected = transcript(messages);
    const historyVersion = createHash('sha256').update(JSON.stringify(projected)).digest('base64url');
    if (messages) transcriptVersions.set(messages, { version: historyVersion, length: messages.length, last, lastText: last?.text, updatedAt });
    return { historyVersion, ...(knownVersion !== historyVersion && { messages: projected }) };
  }

  function phoneAccess(current, id) {
    let turn = turns.get(id);
    if (!turn) {
      turn = { session: current, controller: new AbortController(), running: false };
      turns.set(id, turn);
    }
    const signal = turn.controller.signal;
    return { turn, signal, active: () => session === current && !signal.aborted && allowed(id),
      allowDesktopActions: () => phoneApprovalChats.has(id) };
  }

  async function send(req, res, current, id) {
    const contentType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json' || req.headers['content-encoding']) {
      req.resume();
      return reject(res, 415, 'Send the message as JSON.', { Connection: 'close' });
    }
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (error) {
      return reject(res, error.status || 400, error.status ? error.message : 'Enter a valid message.', { Connection: 'close' });
    }
    if (!body || Object.keys(body).some(key => key !== 'text' && key !== 'followUpMode' && key !== 'questionRunId') ||
        typeof body.text !== 'string' || !body.text.trim() || body.text.length > TEXT_LIMIT) {
      return reject(res, 400, 'Enter a message between 1 and 20,000 characters.');
    }
    const followUpMode = body.followUpMode === undefined ? 'queue' : body.followUpMode;
    if (followUpMode !== 'queue' && followUpMode !== 'steer') return reject(res, 400, 'Choose Queue or Steer.');
    const chat = session === current && enabled.has(id) && visibleConversations().find(chat => chat.id === id);
    if (!chat) return reject(res, 404, 'This conversation is unavailable.');
    if (body.questionRunId !== undefined && (!CHAT_ID.test(body.questionRunId) || publicQuestion(chat)?.runId !== body.questionRunId)) {
      return reject(res, 409, 'This question no longer needs an answer.');
    }
    if (!allowRequest(current.writes, SEND_RATE)) return reject(res, 429, 'Wait a moment before sending again.', { 'Retry-After': '60' });

    const { turn, ...access } = phoneAccess(current, id);
    try {
      const result = workspace.sendRemoteText({ id, text: body.text.trim(), followUpMode,
        ...(body.questionRunId && { questionRunId: body.questionRunId }), ...access });
      if (result.finished) {
        turn.running = true;
        const finished = () => { turn.running = false; };
        void result.finished.then(finished, finished);
      }
      respond(res, 202, followUpResponse(result));
    } catch (error) {
      if (error.code === 'REMOTE_PROVIDER_UNAVAILABLE') {
        return reject(res, 503, 'The chat’s model is unavailable. Check the provider on your desktop.');
      }
      reject(res, 409, 'Convoke could not start this turn. Check the conversation on the desktop.');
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
        ...(editing && { text: body.text.trim() }) });
      return respond(res, 200, { accepted: true, ...(editing && { version: result.version }) });
    } catch {
      return reject(res, 409, 'This queued message has changed or has already been sent.');
    }
  }

  function phonePermissions(id, snapshot) {
    const { accessMode = 'ask', runId } = workspace.remoteTurnAccess?.(id) ?? {};
    const granted = phoneApprovalChats.has(id);
    const approvals = granted ? (snapshot.pendingApprovals ?? []).filter(item => item.conversationId === id).map(item => ({
      id: field(item.id, 96), title: field(item.title, 180), agent: field(item.agentLabel, 100),
      details: field(item.command || item.details, 10_000), justification: field(item.justification, 500),
    })) : [];
    return { accessMode, granted, ...(granted && runId && { runId }), approvals };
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
    if (session !== current || !allowed(id) || !phoneApprovalChats.has(id)) {
      return reject(res, 403, 'Enable phone approvals for this chat on the desktop.');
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
    const provider = typeof body?.provider === 'string' && providerIdPattern.test(body.provider) && body.provider;
    const model = typeof body?.model === 'string' && body.model.length <= 300 && body.model;
    const reasoningMode = body?.reasoningMode;
    if (!provider || !model || Object.keys(body).some(key => !['provider', 'model', 'reasoningMode'].includes(key)) ||
        (reasoningMode !== undefined && (typeof reasoningMode !== 'string' || (reasoningMode && !REASONING_ID.test(reasoningMode))))) {
      return reject(res, 400, 'Choose a model and supported reasoning mode.');
    }
    const { providers } = phoneModelCatalog(snapshot.providers, chat.settings?.lead);
    const options = providers.find(item => item.id === provider)?.models.find(item => item.id === model);
    if (!options || (reasoningMode && !options.modes.some(mode => mode.id === reasoningMode))) {
      return reject(res, 400, 'This model or reasoning mode is unavailable.');
    }
    if (!allowRequest(current.writes, SEND_RATE)) return reject(res, 429, 'Wait a moment before trying again.', { 'Retry-After': '60' });
    try {
      const lead = workspace.setRemoteLeadModel({ id, selection: { provider, model, reasoningMode },
        signal: current.controller.signal, active: () => session === current && allowed(id) });
      return respond(res, 200, { model: publicModel(lead, snapshot.providers) });
    } catch {
      return reject(res, 409, 'The model could not be changed. Check the conversation on the desktop.');
    }
  }

  async function handle(req, res, current) {
    const route = req.url.split('?', 1)[0];
    if (session !== current || !current.origin || req.headers.host !== current.origin.host ||
        (req.headers.origin && req.headers.origin !== current.origin.origin) ||
        (current.mode === 'lan' && !isLocalPeer(req.socket.remoteAddress))) {
      return reject(res, 404, 'Page unavailable.', { Connection: 'close' });
    }
    if (current.mode === 'internet' && status === 'starting' && req.method === 'HEAD' && route === ROOM_PATH + '/ready') {
      res.writeHead(204, { ...HEADERS, 'X-Convoke-Room': current.readiness });
      return res.end();
    }
    if (status !== 'ready') return reject(res, 503, 'Phone access is starting.');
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
    if (!accepts(req, current.secret)) {
      return reject(res, 401, 'This link is no longer active.', { 'WWW-Authenticate': 'Bearer', Connection: 'close' });
    }
    if (!allowRequest(current.reads, READ_RATE)) {
      return reject(res, 429, 'Wait a moment before trying again.', { 'Retry-After': '60', Connection: 'close' });
    }
    if (route === API_PATH && req.method === 'GET') {
      const chats = visibleConversations().filter(chat => enabled.has(chat.id)).map(summary);
      chats.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return respond(res, 200, { chats, mode: current.mode, appearance: getAppearance() });
    }
    const segments = route.slice(API_PATH.length + 1).split('/');
    const [id, resource] = segments;
    const snapshot = workspace.getState();
    const chat = CHAT_ID.test(id) && enabled.has(id) && visibleConversations(snapshot).find(chat => chat.id === id);
    if (!chat) return reject(res, 404, 'This conversation is unavailable.', { Connection: 'close' });
    if (segments.length === 1 && req.method === 'GET') {
      const run = chat.runs?.findLast(run => run.status === 'running');
      const state = summary(chat);
      const pendingText = publicReply(run);
      const pendingUpdate = publicUpdate(run);
      const activity = publicActivity(run, state.status);
      const queue = publicQueue(chat);
      const question = publicQuestion(chat);
      const controls = run && workspace.remoteLeadControls?.({ id, active: () => true, allowDesktopActions: () => phoneApprovalChats.has(id) });
      return respond(res, 200, { chat: {
        ...state, ...readTranscript(chat, req.headers['x-convoke-history']),
        ...(queue.length && { queue, ...(chat.queuePaused && { queuePaused: true }) }),
        ...(controls?.canSteer && { canSteer: true }),
        ...(controls?.canStop && CHAT_ID.test(controls.stopRunId) && { canStop: true, stopRunId: controls.stopRunId }),
        ...publicAgents(chat, snapshot.providers, req.headers['x-convoke-agent']),
        model: publicModel(run?.model ?? chat.settings?.lead, snapshot.providers),
        ...(workspace.setRemoteLeadModel && { canChangeModel: true }),
        ...((workspace.remoteTurnAccess || phoneApprovalChats.has(id)) && { permissions: phonePermissions(id, snapshot) }),
        ...(activity && { activity }),
        ...(question && { question }),
        ...(pendingUpdate && { pendingUpdate }),
        ...(pendingText && { pendingText })
      } });
    }
    if (segments.length === 2 && resource === 'model' && workspace.setRemoteLeadModel) {
      if (req.method === 'GET') return respond(res, 200, phoneModelCatalog(snapshot.providers, chat.settings?.lead));
      if (req.method === 'POST') return changePhoneModel(req, res, current, id);
    }
    if (segments.length === 2 && resource === 'messages' && req.method === 'POST') return send(req, res, current, id);
    if (segments.length === 2 && resource === 'stop' && req.method === 'POST') return followUpAction(req, res, current, id);
    if (segments.length === 4 && resource === 'queue' && CHAT_ID.test(segments[2]) && req.method === 'POST') {
      const [, , messageId, action] = segments;
      if (action === 'steer') return followUpAction(req, res, current, id, messageId);
      if (action === 'edit' || action === 'remove') return changeQueuedMessage(req, res, current, id, messageId, action);
    }
    if (segments.length === 2 && req.method === 'POST' && ['permissions', 'approvals'].includes(resource)) {
      return changePhonePermission(req, res, current, id, resource);
    }
    return reject(res, 404, 'Page unavailable.', { Connection: 'close' });
  }

  function start(nextMode, nextAddress) {
    const barrier = detach();
    mode = nextMode;
    address = nextAddress;
    status = 'starting';
    error = '';
    const current = {
      mode, controller: new AbortController(), secret: Buffer.from(randomBytes(32).toString('base64url')),
      readiness: randomBytes(16).toString('hex'), stage: 'listening', reads: [], writes: []
    };
    const { signal } = current.controller;
    session = current;
    current.ready = (async () => {
      try {
        await barrier;
        signal.throwIfAborted();
        const server = http.createServer({
          maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 10000,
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
          if (status === 'ready') fail(current, 'The phone connection stopped. Start phone access again.');
        });

        const host = nextMode === 'lan' ? nextAddress : '127.0.0.1';
        await listen(server, host, signal);
        signal.throwIfAborted();
        const local = 'http://' + host + ':' + server.address().port;
        if (nextMode === 'internet') {
          current.stage = 'starting-relay';
          notify();
          const tunnel = await startTunnel(local, {
            cacheDir: tunnelCacheDir, signal,
            onExit: () => fail(current, 'The Internet phone connection ended. Start phone access again.')
          });
          if (signal.aborted) {
            await tunnel.close();
            return;
          }
          current.tunnel = tunnel;
          const origin = new URL(tunnel.url);
          if (origin.protocol !== 'https:' || origin.origin !== tunnel.url || !HOST_PATTERN.test(origin.hostname)) {
            throw new Error('Invalid HTTPS phone link.');
          }
          current.origin = origin;
          current.stage = 'checking-route';
          notify();
          await verifyTunnel(origin.origin, current.readiness, signal, { initialRetryDelays: EARLY_ROUTE_RETRY_DELAYS });
          signal.throwIfAborted();
        } else current.origin = new URL(local);
        status = 'ready';
        notify();
      } catch {
        if (!signal.aborted) fail(current, nextMode === 'lan'
          ? 'Convoke could not listen on the selected local network. Check the connection and try again.'
          : 'Convoke could not start the HTTPS phone link. Check the connection and try again.');
      }
    })();
    notify();
    return current.ready;
  }

  async function setEnabled({ id, enabled: requested, mode: nextMode = mode, address: nextAddress, phoneApprovals } = {}) {
    if (closing) throw new Error('Convoke is closing.');
    if (typeof id !== 'string' || !CHAT_ID.test(id) || typeof requested !== 'boolean') {
      throw new Error('Choose a saved conversation.');
    }
    if (phoneApprovals !== undefined && typeof phoneApprovals !== 'boolean') throw new Error('Choose whether to allow phone approvals.');
    if (!requested) {
      await revoke(id);
      return state({ id });
    }
    if (!visibleConversations().some(chat => chat.id === id)) throw new Error('Choose an active saved conversation.');
    if (nextMode !== 'lan' && nextMode !== 'internet') throw new Error('Choose LAN or Internet phone access.');
    if (nextMode === 'lan') {
      const addresses = networkAddresses();
      nextAddress ??= addresses.find(item => item.address === address)?.address ?? addresses[0]?.address;
      if (!addresses.some(item => item.address === nextAddress)) {
        throw new Error('Choose an available local network, or use Internet phone access.');
      }
    } else nextAddress = '';

    const added = !enabled.has(id);
    const permissionChanged = typeof phoneApprovals === 'boolean' && phoneApprovalChats.has(id) !== phoneApprovals;
    enabled.add(id);
    if (permissionChanged) {
      if (phoneApprovals) phoneApprovalChats.add(id);
      else phoneApprovalChats.delete(id);
    }
    if (!session || mode !== nextMode || address !== nextAddress) {
      await start(nextMode, nextAddress);
    } else {
      if (added || permissionChanged) notify();
      await session.ready;
    }
    return state({ id });
  }

  async function close() {
    closing = true;
    enabled.clear();
    phoneApprovalChats.clear();
    status = 'off';
    error = '';
    await detach();
  }

  return { state, isCurrent, setEnabled, revoke, close };
}

module.exports = { createRemoteControl };
