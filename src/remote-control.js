'use strict';

const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const http = require('node:http');
const { isIPv4 } = require('node:net');
const path = require('node:path');
const { liveRoomAddresses } = require('./live-room');
const { HOST_PATTERN, ROOM_PATH, waitForRoute } = require('./live-room-internet');
const { startQuickTunnel } = require('./quick-tunnel');

const REMOTE_PATH = '/remote/';
const API_PATH = REMOTE_PATH + 'api/chats';
const TEXT_LIMIT = 20_000;
const BODY_LIMIT = TEXT_LIMIT * 6 + 32;
const TRANSCRIPT_LIMIT = 512_000;
const PENDING_TEXT_LIMIT = 16_000;
const MESSAGE_LIMIT = 250;
const RATE_WINDOW = 60_000;
const READ_RATE = 300;
const SEND_RATE = 12;
const EARLY_ROUTE_RETRY_DELAYS = [200, 400, 700];
const CHAT_ID = /^[a-z0-9_-]{1,160}$/i;
const STATUS = new Set(['running', 'completed', 'waiting_for_input', 'failed', 'cancelled']);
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

function publicReply(run) {
  const lead = run?.agents?.find(agent => agent.id === 'lead' && agent.role === 'lead');
  if (!lead || !['running', 'completed', 'waiting_for_input'].includes(lead.status)) return '';
  const text = field(lead.text, PENDING_TEXT_LIMIT);
  return text.trim() ? text : '';
}

function publicModel(selection, providers) {
  if (!selection?.provider) return undefined;
  const provider = providers?.find(item => item.id === selection.provider);
  const models = provider?.models?.filter(item => !item.creditOnly) ?? [];
  const model = selection.model ? models.find(item => item.id === selection.model)
    : models.find(item => item.isDefault) ?? models.find(item => item.id === 'default') ?? models[0];
  const modes = model?.reasoningModes ?? [];
  const mode = modes.find(item => item.id === selection.reasoningMode);
  return {
    provider: field(provider?.label || selection.provider, 100),
    model: field(model?.label || model?.id || selection.model, 140),
    reasoning: field(mode?.label || selection.reasoningMode || (modes.length ? 'Default' : ''), 60)
  };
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
    return { id, enabled: permitted, enabledCount, mode, status, stage: stage(), url, error, address, addresses, revision };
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
    turns.get(id)?.controller.abort();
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
      status: turns.has(chat.id) || chat.runs?.some(run => run.status === 'running')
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
    if (!body || Object.keys(body).length !== 1 || typeof body.text !== 'string' || !body.text.trim() || body.text.length > TEXT_LIMIT) {
      return reject(res, 400, 'Enter a message between 1 and 20,000 characters.');
    }
    const chat = session === current && enabled.has(id) && visibleConversations().find(chat => chat.id === id);
    if (!chat) return reject(res, 404, 'This conversation is unavailable.');
    if (summary(chat).status === 'running') return reject(res, 409, 'Wait for the current turn to finish.');
    if (!allowRequest(current.writes, SEND_RATE)) return reject(res, 429, 'Wait a moment before sending again.', { 'Retry-After': '60' });

    const controller = new AbortController();
    const turn = { session: current, controller };
    turns.set(id, turn);
    const active = () => session === current && !controller.signal.aborted && allowed(id);
    const finished = () => {
      if (turns.get(id) === turn) turns.delete(id);
    };
    try {
      const result = workspace.sendRemoteText({ id, text: body.text.trim(), active, signal: controller.signal });
      void result.finished.then(finished, finished);
      respond(res, 202, { accepted: true });
    } catch (error) {
      finished();
      if (error.code === 'REMOTE_PROVIDER_UNAVAILABLE') {
        return reject(res, 503, 'The chat’s model is unavailable. Check the provider on your desktop.');
      }
      reject(res, 409, 'Convoke could not start this turn. Check the conversation on the desktop.');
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
      const pendingText = publicReply(run);
      return respond(res, 200, { chat: {
        ...summary(chat), ...readTranscript(chat, req.headers['x-convoke-history']),
        model: publicModel(run?.model ?? chat.settings?.lead, snapshot.providers),
        ...(pendingText && { pendingText })
      } });
    }
    if (segments.length === 2 && resource === 'messages' && req.method === 'POST') return send(req, res, current, id);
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

  async function setEnabled({ id, enabled: requested, mode: nextMode = mode, address: nextAddress } = {}) {
    if (closing) throw new Error('Convoke is closing.');
    if (typeof id !== 'string' || !CHAT_ID.test(id) || typeof requested !== 'boolean') {
      throw new Error('Choose a saved conversation.');
    }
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
    enabled.add(id);
    if (!session || mode !== nextMode || address !== nextAddress) {
      await start(nextMode, nextAddress);
    } else {
      if (added) notify();
      await session.ready;
    }
    return state({ id });
  }

  async function close() {
    closing = true;
    enabled.clear();
    status = 'off';
    error = '';
    await detach();
  }

  return { state, isCurrent, setEnabled, revoke, close };
}

module.exports = { createRemoteControl };
