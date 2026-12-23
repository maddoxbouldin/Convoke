'use strict';

const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, createHash } = require('node:crypto');
const { sign, valid, readLine } = require('./client');

const windows = process.platform === 'win32';
const token = () => randomBytes(32).toString('hex');
const quote = text => "'" + text.replaceAll("'", windows ? "''" : "'\\''") + "'";

async function write(file, value, mode = 0o600) {
  const temp = file + '.' + token() + '.tmp';
  try {
    await fs.writeFile(temp, value, { mode, flag: 'wx' });
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }).catch(() => {}); }
}

// Only the profile that installed this command should ever answer it. Keep
// connection secrets out of command lines, the app's exports and project folders.
function createCliHost({ dataDir, launch, dispatch, home = os.homedir() }) {
  const profile = createHash('sha256').update(dataDir).digest('hex').slice(0, 16);
  const binDir = path.join(home, '.convoke', 'cli', profile, 'bin');
  const launcher = path.join(binDir, windows ? 'convoke.cmd' : 'convoke');
  const config = path.join(binDir, 'launch.json');
  const endpointFile = path.join(binDir, 'endpoint.json');
  const sockets = new Set();
  let server, socketDir, closing = false, chain = Promise.resolve();
  const serialize = fn => {
    const pending = chain.then(fn);
    chain = pending.catch(() => {});
    return pending;
  };

  function state() {
    const onPath = (process.env.PATH || '').split(path.delimiter).some(dir => dir && !path.relative(dir, binDir));
    return { enabled: Boolean(server?.listening), path: launcher, binDir, onPath,
      command: onPath ? 'convoke' : (windows ? '& ' : '') + quote(launcher) };
  }

  async function connect(socket, secret) {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
    const nonce = token();
    socket.write(JSON.stringify({ nonce, proof: sign(secret, 'server:' + nonce) }) + '\n');
    const { payload, proof } = await readLine(socket, 2 * 1024 * 1024);
    if (closing || !server?.listening || socket.destroyed || typeof payload !== 'string' ||
        !valid(secret, nonce + ':' + payload, proof)) return socket.destroy();
    socket.setTimeout(120000);
    const { method, params } = JSON.parse(payload);
    try {
      const result = await dispatch(method, params);
      socket.end(JSON.stringify({ result }) + '\n');
    } catch (error) {
      socket.end(JSON.stringify({ error: error.message || 'Convoke CLI request failed.' }) + '\n');
    }
  }

  async function stop() {
    if (!server) return;
    const previous = server;
    server = undefined;
    for (const socket of sockets) socket.destroy();
    if (previous.listening) await new Promise(resolve => previous.close(resolve));
    await fs.rm(endpointFile, { force: true });
    if (socketDir) await fs.rmdir(socketDir).catch(() => {});
    socketDir = undefined;
  }

  async function enable() {
    if (closing) throw new Error('Convoke is closing.');
    await fs.mkdir(binDir, { recursive: true, mode: 0o700 });
    await fs.chmod(binDir, 0o700);
    const shim = windows ? '@echo off\r\nsetlocal\r\nset "NoDefaultCurrentDirectoryInExePath=1"\r\nnode.exe "%~dp0client.js" %*\r\n' :
      '#!/bin/sh\nexec node "$(dirname "$0")/client.js" "$@"\n';
    for (const file of ['client.js', 'terminal.js']) {
      await write(path.join(binDir, file), await fs.readFile(path.join(__dirname, file)));
    }
    await write(path.join(binDir, 'package.json'), '{"type":"commonjs","private":true}');
    await write(config, JSON.stringify(launch));
    await write(launcher, shim, 0o700);
    if (server?.listening) return state();
    const secret = token();
    if (!windows) socketDir = await fs.mkdtemp(path.join('/tmp', 'convoke-'));
    const endpoint = windows ? '\\\\.\\pipe\\convoke-' + token() : path.join(socketDir, 'cli.sock');
    server = net.createServer(socket => connect(socket, secret).catch(() => socket.destroy()));
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(endpoint, resolve);
      });
      await write(endpointFile, JSON.stringify({ endpoint, secret }));
      return state();
    } catch (error) { await stop(); throw error; }
  }

  return {
    state,
    resume: () => serialize(async () => {
      try { await fs.access(config); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
      await enable();
    }),
    setEnabled: ({ enabled } = {}) => serialize(async () => {
      if (enabled === true) return enable();
      if (enabled !== false) throw new Error('Choose whether to enable the CLI.');
      await stop();
      for (const file of [config, launcher, endpointFile, ...['client.js','terminal.js','package.json'].map(f => path.join(binDir,f))]) {
        await fs.rm(file, { force: true });
      }
      return state();
    }),
    close() { closing = true; return serialize(stop); },
  };
}

module.exports = { createCliHost };
