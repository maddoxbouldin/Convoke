'use strict';

const http = require('node:http');
const path = require('node:path');
const { createTerminals } = require('./workbench/terminal');

const maxAsset = 2 * 1024 * 1024; // base64 and metadata must fit a 3 MiB phone response.
const allowedTypes = new Set([
  'text/html', 'text/plain', 'text/css', 'text/javascript', 'application/javascript',
  'application/json', 'application/wasm', 'image/png', 'image/jpeg', 'image/webp',
  'image/svg+xml', 'image/avif', 'image/gif', 'image/x-icon', 'font/woff', 'font/woff2',
]);

const portOrNull = port => Number.isSafeInteger(port) && port >= 1024 && port <= 65535 ? port : null;

// One fetch per request. The desktop operator chooses the sole allowed loopback port.
// Never forward request headers, cookies, credentials, redirects or arbitrary response headers.
function preview(port, resource, signal) {
  if (typeof resource !== 'string' || resource.length > 4096 || !/^\/(?!\/)/.test(resource)
    || /[^\x21-\x7e]|[\\#]|%(?:0a|0d|00)/i.test(resource)) throw new Error('Invalid preview path.');
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('The development server did not return a supported preview.'));
    const request = http.get({
      hostname: '127.0.0.1', port, path: resource, agent: false, signal,
      headers: { 'Accept-Encoding': 'identity' },
    }, response => {
      const mime = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
      if (response.statusCode !== 200 || !allowedTypes.has(mime)
        || (response.headers['content-encoding'] ?? 'identity') !== 'identity'
        || Number(response.headers['content-length']) > maxAsset) {
        response.destroy();
        fail();
        return;
      }
      let size = 0;
      const chunks = [];
      response.on('error', fail);
      response.on('data', bytes => {
        size += bytes.length;
        if (size > maxAsset) { response.destroy(); fail(); return; }
        chunks.push(bytes);
      });
      response.on('end', () => {
        if (!response.complete || signal.aborted) return fail();
        resolve({ mime, data: Buffer.concat(chunks).toString('base64') });
      });
    });
    request.on('error', fail);
    request.on('upgrade', (_, socket) => { socket.destroy(); fail(); });
    const timeout = setTimeout(() => request.destroy(new Error('Timeout')), 6000);
    timeout.unref();
    request.once('close', () => clearTimeout(timeout));
  });
}

// Keep phone PTYs entirely separate from desktop tabs. The owner comes from the
// authenticated server session and the chat root is resolved afresh by the host.
function createPhoneTerminal({ terminals = createTerminals(() => {}), idleMs = 10 * 60 * 1000 } = {}) {
  const sessions = new Map();

  function release(slot) {
    if (sessions.get(slot.key) !== slot) return;
    sessions.delete(slot.key);
    clearTimeout(slot.expiry);
    slot.controller.abort();
    return terminals.close(slot.key, slot.id);
  }

  async function close(clientID) {
    await Promise.allSettled([...sessions.values()]
      .filter(slot => clientID === undefined || slot.clientID === clientID).map(release));
  }

  function touch(slot) {
    clearTimeout(slot.expiry);
    slot.expiry = setTimeout(() => { void release(slot)?.catch(() => {}); }, idleMs);
    slot.expiry.unref();
  }

  async function run({ clientID, chatID, cwd, action, input = {}, previewPort }) {
    if (typeof clientID !== 'string' || !clientID || typeof chatID !== 'string' || !chatID
      || typeof cwd !== 'string' || !path.isAbsolute(cwd)
      || !input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid terminal request.');
    const key = JSON.stringify([clientID, chatID]);
    const port = portOrNull(previewPort);
    let slot = sessions.get(key);
    if (slot && slot.cwd !== cwd) {
      await release(slot);
      throw new Error('The chat workspace changed. Open a new terminal.');
    }
    if (action === 'open' && !slot) {
      if (sessions.size >= 8) throw new Error('Close an unused phone terminal first.');
      const { id } = terminals.open(key, cwd, { interactive: true, cols: input.cols, rows: input.rows });
      slot = { key, id, cwd, clientID, sequence: 0, controller: new AbortController(), outstanding: 0 };
      sessions.set(key, slot);
      touch(slot);
    }
    if (action === 'status' && !slot) return { status: 'closed', previewPort: port };
    if (!slot || (action !== 'open' && action !== 'status' && input.id !== slot.id)) {
      throw new Error('This phone terminal has closed.');
    }
    if (action === 'close') {
      await release(slot);
      return { status: 'closed', previewPort: port };
    }
    if (action === 'preview') {
      if (!port || input.port !== port || slot.outstanding >= 6) throw new Error('Preview unavailable.');
      slot.outstanding++;
      try { return await preview(port, input.path, slot.controller.signal); }
      finally { slot.outstanding--; }
    }
    const offset = input.offset ?? 0;
    const output = terminals.read(key, slot.id, offset);
    switch (action) {
      case 'input':
        // A lost HTTP response is reconciled with read. Never replay a command.
        if (!Number.isSafeInteger(input.sequence) || input.sequence !== slot.sequence + 1
          || typeof input.text !== 'string' || !input.text || Buffer.byteLength(input.text) > 8192) {
          throw new Error('Terminal input rejected. Refresh before sending again.');
        }
        terminals.input(key, slot.id, input.text);
        slot.sequence = input.sequence;
        break;
      case 'resize':
        terminals.resize(key, slot.id, { cols: input.cols, rows: input.rows });
        break;
      case 'status':
      case 'read':
      case 'open':
        break;
      default:
        throw new Error('Unknown terminal request.');
    }
    touch(slot);
    const { status, title, exitCode } = terminals.list(key)[0];
    return { id: slot.id, status, title, exitCode, sequence: slot.sequence, ...output, previewPort: port };
  }

  return { run, close };
}

module.exports = { createPhoneTerminal };
