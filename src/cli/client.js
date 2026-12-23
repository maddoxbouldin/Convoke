'use strict';

// Installed alongside terminal.js. Only Node built-ins are available here.
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const { createHmac, timingSafeEqual } = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

function sign(secret, text) {
  return createHmac('sha256', secret).update(text).digest('hex');
}

function valid(secret, text, mac) {
  return typeof mac === 'string' && /^[a-f0-9]{64}$/.test(mac) &&
    timingSafeEqual(Buffer.from(sign(secret, text)), Buffer.from(mac));
}

function readLine(socket, limit) {
  return new Promise((resolve, reject) => {
    let data = '';
    const error = err => { clean(); reject(err); };
    const end = () => error(new Error('Convoke disconnected. Check the conversation with convoke chats.'));
    function clean() {
      socket.off('data', read).off('error', error).off('close', end).off('end', end);
    }
    function read(chunk) {
      data += chunk;
      if (data.length > limit) return error(new Error('Convoke CLI message too large.'));
      if (!chunk.includes('\n')) return;
      clean();
      try { resolve(JSON.parse(data)); } catch { reject(new Error('Invalid Convoke CLI message.')); }
    }
    socket.setEncoding('utf8').on('data', read).once('error', error).once('end', end).once('close', end);
  });
}

async function request({ endpoint, secret }, method, params) {
  const socket = net.createConnection(endpoint);
  socket.setTimeout(120000, () => socket.destroy(new Error('Convoke stopped responding.')));
  socket.on('error', () => {});
  try {
    const { nonce, proof } = await readLine(socket, 512);
    if (!valid(secret, 'server:' + nonce, proof)) throw new Error('Unrecognized Convoke instance.');
    const payload = JSON.stringify({ method, params });
    const response = readLine(socket, 32 * 1024 * 1024);
    socket.write(JSON.stringify({ payload, proof: sign(secret, nonce + ':' + payload) }) + '\n');
    const reply = await response;
    if (reply.error) throw new Error(reply.error);
    return reply.result;
  } finally { socket.destroy(); }
}

function launch({ executable, args, dataDir }) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|CONVOKE_DATA_DIR)$/i.test(name)) delete env[name];
  }
  if (dataDir) env.CONVOKE_DATA_DIR = dataDir;
  const child = spawn(executable, args, { env, cwd: path.dirname(executable), detached: true, stdio: 'ignore', windowsHide: true });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

function createRpc(dir = __dirname, start = launch) {
  let connected = false;
  return async (method, params = {}) => {
    const until = Date.now() + 45000;
    let launched = false;
    while (true) {
      try {
        const info = JSON.parse(await fs.readFile(path.join(dir, 'endpoint.json'), 'utf8'));
        const data = await request(info, method, params);
        connected = true;
        return data;
      } catch (error) {
        // Only retry failures that precede connection. Never replay a send.
        if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
        if (connected || Date.now() >= until) throw new Error('Open Convoke and check Settings > CLI.');
        if (!launched) {
          const config = JSON.parse(await fs.readFile(path.join(dir, 'launch.json'), 'utf8'));
          await start(config);
          launched = true;
        }
        await sleep(350);
      }
    }
  };
}

if (require.main === module) {
  const { runTerminal } = require('./terminal');
  runTerminal({ argv: process.argv.slice(2), rpc: createRpc() })
    .then(code => { process.exitCode = code; })
    .catch(error => {
      console.error(require('node:util').stripVTControlCharacters(error.message));
      process.exitCode = 1;
    });
}

module.exports = { createRpc, readLine, request, sign, valid };
