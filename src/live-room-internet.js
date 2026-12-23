'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket, WebSocketServer, createWebSocketStream } = require('ws');

const ROOM_PATH = '/convoke/live-room';
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/;
const options = {
  maxPayload: 4 * 1024 * 1024 + 4,
  maxFragments: 2048,
  maxBufferedChunks: 8192,
  perMessageDeflate: false,
  closeTimeout: 1500
};
let certificates;
function trustedRoots() {
  if (!tls.getCACertificates) return undefined;
  return certificates ??= [...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])];
}

function asRoomStream(ws) {
  const stream = createWebSocketStream(ws);
  stream.on('end', () => stream.destroy());
  return stream;
}

function createInternetOrigin(canAccept, accept) {
  const readiness = crypto.randomBytes(16).toString('hex');
  const server = http.createServer({
    maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 5000, keepAliveTimeout: 1000,
    connectionsCheckingInterval: 1000
  }, (req, res) => {
    if (req.method === 'HEAD' && req.url === ROOM_PATH + '/ready') {
      res.writeHead(204, {'X-Convoke-Room':readiness, 'Cache-Control':'no-store'});
    } else {
      res.writeHead(404, {'Connection':'close'});
    }
    res.end();
  });
  server.maxConnections = 32;
  server.maxHeadersCount = 40;
  server.maxRequestsPerSocket = 4;
  server.setTimeout(10000, socket => socket.destroy());
  const sockets = new WebSocketServer({...options, noServer:true, clientTracking:false});
  server.on('upgrade', (req, socket, head) => {
    if (req.method !== 'GET' || req.url !== ROOM_PATH || req.headers.origin ||
        req.headers['sec-websocket-protocol'] || !canAccept()) return socket.destroy();
    socket.setTimeout(0);
    sockets.handleUpgrade(req, socket, head, ws => accept(asRoomStream(ws)));
  });
  server.once('close', () => sockets.close());
  return { server, readiness };
}

function connectInternet(hostname) {
  if (!HOST_PATTERN.test(hostname)) throw new Error('Invalid Internet room address.');
  return asRoomStream(new WebSocket('wss://' + hostname + ROOM_PATH, {
    ...options, handshakeTimeout:10000, followRedirects:false, ca:trustedRoots()
  }));
}

function checkRoute(origin, readiness, signal, onFailure) {
  return new Promise(resolve => {
    const req = https.request(origin + ROOM_PATH + '/ready', {
      method:'HEAD', agent:false, ca:trustedRoots(), signal:AbortSignal.any([signal, AbortSignal.timeout(4000)])
    }, res => {
      const verified = res.statusCode === 204 && res.headers['x-convoke-room'] === readiness;
      if (!verified) onFailure?.(res.statusCode);
      resolve(verified);
      res.destroy();
    });
    req.on('error', error => {
      onFailure?.(error.code);
      resolve(false);
    });
    req.end();
  });
}

async function waitForRoute(origin, readiness, signal, {
  initialRetryDelays = [], onWaiting, probe = checkRoute, now = () => performance.now(), wait = delay
} = {}) {
  // A registered Quick Tunnel can take minutes to appear in public DNS.
  // Replacing it in that window restarts publication from scratch.
  const phone = Boolean(onWaiting) && HOST_PATTERN.test(new URL(origin).hostname);
  const started = now();
  let budget = 45000;
  let attempt = 0;
  let stage;
  do {
    signal.throwIfAborted();
    let reason;
    const verified = await probe(origin, readiness, signal, code => { reason = code; });
    signal.throwIfAborted();
    if (verified) return;
    const elapsed = now() - started;
    if (phone) {
      const dns = ['ENOTFOUND', 'EAI_AGAIN', 530].includes(reason);
      if (dns) budget = 20 * 60_000;
      const next = dns ? 'waiting-dns' : 'waiting-route';
      if (elapsed >= 6000 && stage !== next) {
        stage = next;
        onWaiting(stage);
      }
    }
    const interval = phone ? Math.min(10000, 1000 + 1000 * Math.floor(elapsed / 10000)) : 1000;
    const remaining = budget - elapsed;
    if (remaining <= 0) break;
    await wait(Math.min(remaining, initialRetryDelays[attempt++] ?? interval), undefined, {signal});
  } while (now() - started < budget);
  if (phone) {
    const error = new Error('Phone link verification timed out.');
    error.code = stage === 'waiting-dns' ? 'PHONE_DNS_TIMEOUT' : 'PHONE_ROUTE_TIMEOUT';
    throw error;
  }
  throw new Error('The Internet room address could not be reached. Try hosting again or choose LAN.');
}

module.exports = { createInternetOrigin, connectInternet, checkRoute, waitForRoute, HOST_PATTERN, ROOM_PATH };
