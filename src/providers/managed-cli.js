'use strict';

const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { promisify } = require('node:util');
const path = require('node:path');
const os = require('node:os');
const releases = require('./managed-cli-releases.json');

const exec = promisify(execFile);
const pending = new Map();
const labels = { codex: 'Codex CLI', claude: 'Claude Code', 'opencode-cli': 'OpenCode 2' };

function releaseFor(kind, platform = process.platform, arch = process.arch) {
  if (!Object.hasOwn(releases, kind)) return null;
  const target = platform + '-' + arch;
  const { version, builds } = releases[kind];
  if (!Object.hasOwn(builds, target)) return null;
  const windows = platform === 'win32';
  const suffix = windows ? '.exe' : '';
  let name, tag = version, executable;
  if (kind === 'codex') {
    name = '@openai/codex';
    tag += '-' + target;
    const triple = (arch === 'arm64' ? 'aarch64' : 'x86_64') + (windows ? '-pc-windows-msvc' : '-apple-darwin');
    executable = 'vendor/' + triple + '/bin/codex' + suffix;
  } else if (kind === 'claude') {
    name = '@anthropic-ai/claude-code-' + target;
    executable = 'claude' + suffix;
  } else {
    name = '@opencode/cli-' + (windows ? 'windows' : platform) + '-' + arch + (arch === 'x64' ? '-baseline' : '');
    executable = 'bin/opencode' + suffix;
  }
  const url = 'https://registry.npmjs.org/' + name + '/-/' + name.split('/')[1] + '-' + tag + '.tgz';
  return { url, sha512: builds[target], executable, version };
}

function managedDirectory(kind) {
  const base = process.env.CONVOKE_DATA_DIR ? path.resolve(process.env.CONVOKE_DATA_DIR)
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Application Support/Convoke')
      : path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), 'Convoke');
  return path.join(base, 'ProviderCLIs', process.platform + '-' + process.arch, kind);
}

function managedExecutable(kind) {
  const release = releaseFor(kind);
  return release && path.join(managedDirectory(kind), release.executable);
}

function supportsManagedCli(kind) {
  return Boolean(releaseFor(kind));
}

function reportedVersion(output) {
  return /(?:^|\s)v?(\d+\.\d+\.\d+)(?=[\s+-]|$)/i.exec(output)?.[1];
}

async function isCliInstalled(kind) {
  if (!Object.hasOwn(releases, kind)) return false;
  const { locate, capture } = require('./process');
  try {
    const command = kind === 'opencode-cli'
      ? { file: await require('./opencode-connection').findOpenCode(), prefix: [] }
      : await locate(kind);
    if (!command) return false;
    const version = await capture(command, ['--version'], { cwd: os.tmpdir(), signal: AbortSignal.timeout(8000) });
    const reported = reportedVersion(version);
    return Boolean(reported && (kind !== 'opencode-cli' || reported.startsWith('2.')));
  } catch { return false; }
}

async function download(release, archive) {
  const signal = AbortSignal.timeout(10 * 60_000);
  const response = await fetch(release.url, { signal, redirect: 'error' });
  if (!response.ok || !response.body) throw new Error('The official CLI package could not be downloaded. Try again.');
  const hash = createHash('sha512');
  let bytes = 0;
  const digest = new Transform({ transform(chunk, encoding, done) {
    bytes += chunk.length;
    if (bytes > 512 * 1024 * 1024) return done(new Error('The CLI download exceeded its expected size.'));
    hash.update(chunk);
    done(null, chunk);
  } });
  await pipeline(response.body, digest, createWriteStream(archive, { flags: 'wx', mode: 0o600 }), { signal });
  if (hash.digest('base64') !== release.sha512) throw new Error('The CLI package failed its integrity check. Try again.');
}

async function install(kind) {
  const release = releaseFor(kind);
  if (!release) throw new Error('Managed installation is unavailable for this CLI or platform.');
  const label = labels[kind];
  if (await isCliInstalled(kind)) return { installed: true, message: label + ' is already installed.' };
  const override = 'CONVOKE_' + (kind === 'opencode-cli' ? 'OPENCODE' : kind.toUpperCase()) + '_PATH';
  if (process.env[override]) throw new Error('Check the executable specified by ' + override + ' before installing.');

  const destination = managedDirectory(kind);
  const parent = path.dirname(destination);
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = await fs.mkdtemp(path.join(parent, '.install-'));
  try {
    const archive = path.join(temporary, 'download.tgz');
    await download(release, archive);
    // Only these checksum-pinned native packages reach the platform's tar.
    // Extract the complete package so Codex retains its co-located resources.
    const tar = process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:/Windows', 'System32/tar.exe') : '/usr/bin/tar';
    await exec(tar, ['-xzf', archive, '-C', temporary], { timeout: 180000, windowsHide: true });
    const unpacked = path.join(temporary, 'package');
    const file = path.join(unpacked, release.executable);
    if (!(await fs.lstat(file)).isFile()) throw new Error('The CLI executable is missing from its package.');
    if (process.platform === 'darwin') await fs.chmod(file, 0o755);
    const { stdout } = await exec(file, ['--version'], { cwd: temporary, timeout: 15000, windowsHide: true });
    if (reportedVersion(stdout) !== release.version) throw new Error('The installed CLI did not report its expected version.');
    try { await fs.rename(unpacked, destination); }
    catch (error) {
      // Another instance may have published the same verified directory first.
      if (!await isCliInstalled(kind)) throw error;
    }
    return { installed: true, message: label + ' is installed and ready to connect.' };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

function installManagedCli(kind) {
  if (!supportsManagedCli(kind)) return Promise.reject(new Error('Managed installation is unavailable for this CLI or platform.'));
  if (!pending.has(kind)) pending.set(kind, install(kind).finally(() => pending.delete(kind)));
  return pending.get(kind);
}

module.exports = { reportedVersion, releaseFor, managedExecutable, supportsManagedCli, isCliInstalled, installManagedCli };
