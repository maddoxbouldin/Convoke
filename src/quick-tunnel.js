'use strict';

const { execFile, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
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
const STARTUP_TIMEOUT = 45000;
const PROVISIONING_RETRY_DELAYS = [500, 1000, 2000];
const TRANSIENT_NETWORK_ERROR = /\b(?:context deadline exceeded|Client\.Timeout exceeded|i\/o timeout|TLS handshake timeout|no recent network activity|connection reset by peer|forcibly closed by the remote host|connection refused|temporary failure in name resolution|EOF)\b/i;

// The desktop can display these messages without exposing raw relay output.
class QuickTunnelError extends Error {
  constructor(message, { cause, transient = false } = {}) {
    super(message, { cause });
    this.transient = transient;
  }
}

function provisioningError(line) {
  const status = Number(/quick tunnel provisioning failed with status (\d{3})\b/i.exec(line)?.[1]);
  if (status === 429) return new QuickTunnelError('Cloudflare is limiting new Internet links.');
  if (status === 408 || (status >= 500 && status <= 599)) {
    return new QuickTunnelError('Cloudflare’s service could not create the Internet link.', { transient: true });
  }
  if (status) return new QuickTunnelError('Cloudflare rejected the request for an Internet link.');
  if (!/failed to (?:request quick tunnel|read quick-tunnel response)\b/i.test(line)) return;
  const transient = TRANSIENT_NETWORK_ERROR.test(line);
  return new QuickTunnelError('Convoke could not reach Cloudflare to create the Internet link.', { transient });
}

function registrationError(line) {
  if (!/\b(?:failed to dial to edge|unable to establish connection|failed to serve quic connection|register tunnel error)\b/i.test(line) ||
      !TRANSIENT_NETWORK_ERROR.test(line)) return;
  return new QuickTunnelError('The Cloudflare internet relay lost its connection during startup.', { transient: true });
}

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
  if (!asset) throw new QuickTunnelError('Internet rooms require 64-bit Windows or macOS.');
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
      throw new QuickTunnelError('Convoke could not download the Cloudflare internet relay from GitHub.', { cause: error });
    });
    let stagedExecutable = download;
    if (asset.archiveHash) {
      if (!await matches(download, asset.archiveHash, signal)) throw new QuickTunnelError('The Cloudflare relay archive failed its SHA-256 check.');
      await exec('/usr/bin/tar', ['-xzf', download, '-C', staging, name], { timeout: 15000, signal });
      stagedExecutable = path.join(staging, name);
      await fs.chmod(stagedExecutable, 0o700);
    }
    if (!await matches(stagedExecutable, asset.executableHash, signal)) throw new QuickTunnelError('The Cloudflare relay executable failed its SHA-256 check.');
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

async function startTunnelProcess(executable, port, { signal, onExit, timeout, launch, keepConnected }) {
  const cwd = path.dirname(executable);
  const env = { HOME: cwd, USERPROFILE: cwd };
  for (const name of ['SystemRoot', 'SystemDrive', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  // An empty explicit config skips Cloudflare's config discovery. Only this adapter
  // is exposed. The metrics endpoint stays on a separate, OS-assigned loopback port.
  let child;
  try {
    child = launch(executable, ['tunnel', '--config=', '--no-autoupdate', '--no-prechecks',
      '--metrics', '127.0.0.1:0', '--grace-period', '1s',
      // Keep the existing hostname through ordinary connection interruptions.
      ...(keepConnected ? ['--retries', '6'] : []), '--url', `http://127.0.0.1:${port}`], {
      cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (cause) {
    throw new QuickTunnelError('Convoke could not start the Cloudflare internet relay.', { cause });
  }
  const closed = new Promise(resolve => child.once('close', () => resolve(true)));
  let closePromise;
  let closing = false;
  let ready = false;
  function close() {
    closing = true;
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
  let stopped;
  try {
    const url = await new Promise((resolve, reject) => {
      let assignedUrl;
      let registered = false;
      let reportedError;
      const onLine = line => {
        assignedUrl ||= publicUrl.exec(line)?.[1]?.toLowerCase();
        registered ||= line.includes('Registered tunnel connection');
        if (assignedUrl && registered) resolve(assignedUrl);
        else if (assignedUrl) reportedError ||= registrationError(line);
        else reportedError ||= provisioningError(line);
      };
      for (const reader of lines) reader.on('line', onLine);
      abort = () => {
        if (ready) void close();
        else reject(signal.reason);
      };
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => reject(new QuickTunnelError(assignedUrl
        ? 'The Cloudflare relay did not establish a connection in time.'
        : 'Cloudflare did not provide an Internet link in time.', { transient: true })), timeout);
      child.once('error', cause => {
        reject(new QuickTunnelError('Convoke could not start the Cloudflare internet relay.', { cause }));
      });
      child.once('close', (code, killedBy) => {
        signal?.removeEventListener('abort', abort);
        if (closing) return;
        const error = new QuickTunnelError(`The Cloudflare internet relay stopped (${killedBy ?? code ?? 'exited'}).`);
        if (ready) onExit?.(error);
        else {
          stopped = (!registered && code > 0 && reportedError) || error;
          reject(stopped);
        }
      });
    });
    signal?.throwIfAborted();
    if (stopped) throw stopped;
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

async function startQuickTunnel(origin, { cacheDir, signal, onExit, retryProvisioning = false, keepConnected = false }, {
  prepare = ensureCloudflared, launch = spawn, wait = delay
} = {}) {
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(origin)?.[1];
  if (!port || Number(port) > 65535) throw new Error('An internet room needs a loopback-only relay adapter.');
  signal?.throwIfAborted();
  let executable;
  try {
    executable = await prepare(cacheDir, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof QuickTunnelError) throw error;
    throw new QuickTunnelError('Convoke could not prepare the Cloudflare internet relay.', { cause: error });
  }

  const deadline = performance.now() + STARTUP_TIMEOUT;
  let attempt = 0;
  while (true) {
    signal?.throwIfAborted();
    try {
      return await startTunnelProcess(executable, port, {
        signal, onExit, launch, keepConnected, timeout: Math.ceil(deadline - performance.now())
      });
    } catch (error) {
      signal?.throwIfAborted();
      const retryDelay = PROVISIONING_RETRY_DELAYS[attempt++];
      if (!retryProvisioning || !(error instanceof QuickTunnelError && error.transient) ||
          retryDelay === undefined || performance.now() + retryDelay >= deadline) throw error;
      await wait(retryDelay, undefined, { signal });
      if (performance.now() >= deadline) throw error;
    }
  }
}

module.exports = { startQuickTunnel, QuickTunnelError };
