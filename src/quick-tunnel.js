'use strict';

const { execFile, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const release = '2026.11.2';
const releases = 'https://github.com/cloudflare/cloudflared/releases/download/';
const windowsAsset = {
  filename: 'cloudflared-windows-amd64.exe',
  executableHash: '555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113'
};
const macAssets = {
  x64: {
    filename: 'cloudflared-darwin-amd64.tgz',
    archiveHash: '6153d9ec629174882a3adbff2f7dc5a24b4f3bdd7ccc38eaa84fba26eb890311',
    executableHash: '870dc2094f98befdd993c455234562be4eee51f8fca6e2e356df4579fa7e6766'
  },
  arm64: {
    filename: 'cloudflared-darwin-arm64.tgz',
    archiveHash: 'f6d58eeec91ad1ec5fd1f7e4a587303772929b2625be5d24068033851c36ff55',
    executableHash: '8654fbdc9057f3e13e95f7892f417f8643113bee1b91ee2388fd0acb05210d55'
  }
};
const publicUrl = /(?:^|[\s|])(https:\/\/[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.trycloudflare\.com)(?=$|[\s|])/i;

async function matches(file, expected, signal) {
  try {
    if (!(await fs.lstat(file)).isFile()) return false;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
    return hash.digest('hex') === expected;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function ensureCloudflared(cacheDir, signal) {
  // Cloudflare publishes an x64 Windows executable, which Windows 11 on Arm can emulate.
  const asset = windows && ['x64', 'arm64'].includes(process.arch) ? windowsAsset :
    process.platform === 'darwin' ? macAssets[process.arch] : null;
  if (!asset) throw new Error('Internet rooms require 64-bit Windows or macOS.');
  const installed = path.resolve(cacheDir, release, asset.filename.replace(/\.(exe|tgz)$/, ''));
  const name = windows ? 'cloudflared.exe' : 'cloudflared';
  const executable = path.join(installed, name);
  if (await matches(executable, asset.executableHash, signal)) return executable;
  await fs.mkdir(installed, { recursive: true, mode: 0o700 });
  const staging = await fs.mkdtemp(path.join(installed, '.install-'));
  try {
    const download = path.join(staging, asset.filename);
    const curl = windows ? path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'curl.exe') : '/usr/bin/curl';
    const args = ['-q', '--fail', '--silent', '--show-error', '--location', '--proto', '=https',
      '--proto-redir', '=https', '--retry', '1', '--connect-timeout', '12', '--max-time', '60',
      '--max-filesize', '64000000', '--output', download, releases + release + '/' + asset.filename];
    await exec(curl, args, { windowsHide: true, timeout: 65000, signal }).catch(error => {
      signal?.throwIfAborted();
      throw new Error('Convoke could not download the Cloudflare internet relay from GitHub.', { cause: error });
    });
    let stagedExecutable = download;
    if (asset.archiveHash) {
      if (!await matches(download, asset.archiveHash, signal)) throw new Error('The Cloudflare relay archive failed its SHA-256 check.');
      await exec('/usr/bin/tar', ['-xzf', download, '-C', staging, name], { timeout: 15000, signal });
      stagedExecutable = path.join(staging, name);
      await fs.chmod(stagedExecutable, 0o700);
    }
    if (!await matches(stagedExecutable, asset.executableHash, signal)) throw new Error('The Cloudflare relay executable failed its SHA-256 check.');
    signal?.throwIfAborted();
    try { await fs.rename(stagedExecutable, executable); }
    catch (error) {
      // A second app instance may have installed and started the same verified executable.
      if (!await matches(executable, asset.executableHash, signal)) throw error;
    }
    return executable;
  } finally {
    await fs.rm(staging, { recursive: true, force: true, maxRetries: 4 });
  }
}

function closedWithin(closed, millis) {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(false), millis); });
  return Promise.race([closed, timeout]).finally(() => clearTimeout(timer));
}

async function startQuickTunnel(origin, { cacheDir, signal, onExit }) {
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(origin)?.[1];
  if (!port || Number(port) > 65535) throw new Error('An internet room needs a loopback-only relay adapter.');
  signal?.throwIfAborted();
  const executable = await ensureCloudflared(cacheDir, signal);
  signal?.throwIfAborted();

  const cwd = path.dirname(executable);
  const env = { HOME: cwd, USERPROFILE: cwd };
  for (const name of ['SystemRoot', 'SystemDrive', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  // An empty explicit config skips Cloudflare's config discovery. Only this adapter
  // is exposed. The metrics endpoint stays on a separate, OS-assigned loopback port.
  const child = spawn(executable, ['tunnel', '--config=', '--no-autoupdate', '--no-prechecks',
    '--metrics', '127.0.0.1:0', '--grace-period', '1s', '--url', `http://127.0.0.1:${port}`], {
    cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  const closed = new Promise(resolve => child.once('close', () => resolve(true)));
  let closePromise;
  let ready = false;
  function close() {
    closePromise ??= (async () => {
      if (child.pid && child.exitCode === null && !child.signalCode) child.kill();
      if (!await closedWithin(closed, 1500)) {
        child.kill('SIGKILL');
        await closedWithin(closed, 1500);
      }
    })();
    return closePromise;
  }

  const lines = [child.stdout, child.stderr].map(input => createInterface({ input, crlfDelay: Infinity }));
  let timer;
  let abort;
  try {
    const url = await new Promise((resolve, reject) => {
      let assignedUrl;
      let registered = false;
      const onLine = line => {
        assignedUrl ||= publicUrl.exec(line)?.[1]?.toLowerCase();
        registered ||= line.includes('Registered tunnel connection');
        if (assignedUrl && registered) resolve(assignedUrl);
      };
      for (const reader of lines) reader.on('line', onLine);
      abort = () => {
        if (ready) void close();
        else reject(signal.reason);
      };
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => reject(new Error('Cloudflare did not connect the internet room in time.')), 45000);
      child.once('error', error => {
        reject(new Error('Convoke could not start the Cloudflare internet relay.', { cause: error }));
      });
      child.once('close', (code, killedBy) => {
        signal?.removeEventListener('abort', abort);
        if (closePromise) return;
        const error = new Error(`The Cloudflare internet relay stopped (${killedBy ?? code ?? 'exited'}).`);
        if (ready) onExit?.(error);
        else reject(error);
      });
    });
    signal?.throwIfAborted();
    ready = true;
    return { url, close };
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(timer);
    for (const reader of lines) reader.close();
    // Keep draining the relay's output after we stop parsing readiness messages.
    child.stdout.resume();
    child.stderr.resume();
  }
}

module.exports = { startQuickTunnel };
