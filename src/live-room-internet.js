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

function checkRoute(origin, readiness, signal, onPending) {
  return new Promise(resolve => {
    const req = https.request(origin + ROOM_PATH + '/ready', {
      method:'HEAD', agent:false, ca:trustedRoots(), signal:AbortSignal.any([signal, AbortSignal.timeout(4000)])
    }, res => {
      const valid = res.statusCode === 204 && res.headers['x-convoke-room'] === readiness;
      if (!valid && !signal.aborted) onPending?.(res.statusCode === 530 ? 'edge' : 'https');
      resolve(valid);
      res.destroy();
    });
    req.on('error', error => {
      if (!signal.aborted) onPending?.(['ENOTFOUND', 'EAI_AGAIN'].includes(error.code) ? 'dns' : 'https');
      resolve(false);
    });
    req.end();
  });
}

async function waitForRoute(origin, readiness, signal, {initialRetryDelays = [], publicationDelay = 0, timeout = 45000, onPending} = {}) {
  // Quick Tunnel can register before its DNS record exists. A premature lookup
  // can cache NXDOMAIN for longer than the entire verification window.
  if (publicationDelay) await delay(publicationDelay, undefined, { signal });
  const deadline = Date.now() + timeout;
  let attempt = 0;
  let reason;
  const pending = next => {
    if (next !== reason) onPending?.(next);
    reason = next;
  };
  do {
    signal.throwIfAborted();
    if (await checkRoute(origin, readiness, signal, pending)) return;
    await delay(initialRetryDelays[attempt++] ?? 1000, undefined, {signal});
  } while (Date.now() < deadline);
  signal.throwIfAborted();
  const error = new Error('The Internet room address could not be reached. Try hosting again or choose LAN.');
  error.code = 'CONVOKE_ROUTE_TIMEOUT';
  error.reason = reason;
  throw error;
}

module.exports = { createInternetOrigin, connectInternet, checkRoute, waitForRoute, HOST_PATTERN, ROOM_PATH };
