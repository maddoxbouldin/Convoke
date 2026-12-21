'use strict';

const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { promisify } = require('node:util');

const { managedExecutable } = require('./managed-cli');

const exec = promisify(execFile);
const windows = process.platform === 'win32';

async function installedCodexPackage() {
  if (!windows || !process.env.SystemRoot) return null;
  const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  try {
    const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation'],
    { timeout: 10000, windowsHide: true });
    return stdout.trim() ? path.join(stdout.trim(), 'app/resources/codex.exe') : null;
  } catch { return null; }
}

async function findCommand(paths) {
  for (const candidate of paths) {
    if (!candidate || !path.isAbsolute(candidate)) continue;
    if (windows && !/\.(exe|[cm]?js)$/i.test(candidate)) continue;
    try {
      if (!(await fs.stat(candidate)).isFile()) continue;
      await fs.access(candidate, fs.constants.X_OK);
      return /\.[cm]?js$/i.test(candidate)
        ? { file: process.execPath, prefix: [candidate], asNode: true }
        : { file: candidate, prefix: [] };
    } catch { /* Try the next installation. */ }
  }
  return null;
}

async function bundledCodexCommand() {
  return await findCommand([process.env.CODEX_APP_RUNTIME_CLI_PATH]) || findCommand([await installedCodexPackage()]);
}

async function standaloneCommand(provider) {
  const filename = windows ? `${provider}.exe` : provider;
  const folders = (process.env.PATH || '').split(path.delimiter)
    .map(p => p.replace(/^"|"$/g, '')).filter(p => p && path.isAbsolute(p));
  // A GUI process may have started before a CLI installer updated PATH.
  if (windows && process.env.APPDATA) folders.push(path.join(process.env.APPDATA, 'npm'));
  if (process.platform === 'darwin') folders.push('/opt/homebrew/bin', '/usr/local/bin');
  const local = process.env.LOCALAPPDATA;
  const paths = [managedExecutable(provider)];
  if (provider === 'codex' && local) paths.push(path.join(local, 'Programs/OpenAI/Codex/bin', filename));
  paths.push(path.join(os.homedir(), '.local/bin', filename));
  if (local) paths.push(path.join(local, 'Microsoft/WinGet/Links', filename));
  for (const folder of folders) {
    // Microsoft Store execution aliases can launch the GUI. Use the package's real CLI.
    if (windows && /Microsoft[\\/]WindowsApps$/i.test(folder)) continue;
    paths.push(path.join(folder, filename));
    if (windows) {
      if (provider === 'codex' && ['x64', 'arm64'].includes(process.arch)) {
        const npm = path.join(folder, 'node_modules', '@openai');
        const platformPackage = 'codex-win32-' + process.arch;
        const target = (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc';
        // npm can nest or hoist the official native package. Prefer the actual
        // CLI over starting its JavaScript shim inside Electron.
        for (const root of [path.join(npm, 'codex', 'node_modules', '@openai', platformPackage),
          path.join(npm, platformPackage), path.join(npm, 'codex')]) {
          paths.push(path.join(root, 'vendor', target, 'bin', filename));
        }
      }
      if (provider === 'claude') paths.push(path.join(folder, 'node_modules/@anthropic-ai/claude-code/bin/claude.exe'));
      paths.push(path.join(folder, 'node_modules', provider === 'codex'
        ? '@openai/codex/bin/codex.js' : '@anthropic-ai/claude-code/cli.js'));
    }
  }
  return findCommand(paths);
}

async function locate(provider) {
  const explicit = process.env[`CONVOKE_${provider.toUpperCase()}_PATH`];
  if (explicit) return findCommand([explicit]);
  if (provider === 'codex') {
    const managed = await findCommand([managedExecutable(provider)]);
    if (managed) return managed;
    const bundled = await bundledCodexCommand();
    if (bundled) {
      if (!windows) return bundled;
      try {
        // Windows can expose Store application files to stat while refusing
        // to launch them for this account. Avoid selecting that CLI repeatedly.
        await capture(bundled, ['--version'], { signal: AbortSignal.timeout(4000) });
        return bundled;
      } catch { return await standaloneCommand(provider) || bundled; }
    }
  }
  return standaloneCommand(provider);
}

async function* usageCommands(provider) {
  const explicit = process.env[`CONVOKE_${provider.toUpperCase()}_PATH`];
  const standalone = explicit ? await findCommand([explicit]) : await standaloneCommand(provider);
  if (standalone) yield standalone;
  if (explicit || provider !== 'codex') return;
  const bundled = await bundledCodexCommand();
  if (bundled && (!standalone || path.relative(standalone.prefix[0] || standalone.file, bundled.prefix[0] || bundled.file))) yield bundled;
}

function environment(command) {
  const env = { ...process.env };
  // Leave subscription credentials in the CLI's normal credential store. A parent
  // terminal's API billing or third-party endpoints must not change this run.
  for (const key of Object.keys(env)) {
    if (/^(OPENAI_API_KEY|OPENAI_BASE_URL|CODEX_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY)|CLAUDECODE|CODEX_(THREAD_ID|SESSION_ID|TOOL_CALL_ID|INTERNAL_ORIGINATOR_OVERRIDE|APP_TOOLS_PIPE_PATH))$/i.test(key)) {
      delete env[key];
    }
  }
  if (command.asNode) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

function canceled() {
  const err = new Error('Run stopped.');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

async function endProcess(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode) return;
  if (windows) {
    const taskkill = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/taskkill.exe');
    try { await exec(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 4000 }); }
    catch { if (child.exitCode === null && !child.signalCode) child.kill(); }
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
  }
}

function exitedWithin(exited, millis) {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(false), millis); });
  return Promise.race([exited, timeout]).finally(() => clearTimeout(timer));
}

async function capture(command, args, { cwd, signal }) {
  const { stdout } = await exec(command.file, [...command.prefix, ...args], {
    cwd, env: environment(command), windowsHide: true, timeout: 20000,
    signal, maxBuffer: 1024 * 1024
  });
  return stdout;
}

// Each invocation owns its transport, pending requests and process tree. Both
// CLIs speak newline-delimited JSON over stdio, with different response IDs.
async function communicate(command, args, { cwd, signal, onMessage, envOverrides = {} }, work) {
  if (signal?.aborted) throw canceled();
  const env = environment(command);
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  const child = spawn(command.file, [...command.prefix, ...args], {
    cwd, env, windowsHide: true, detached: !windows,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const pending = new Map();
  const exited = new Promise(resolve => child.once('close', () => resolve(true)));
  let closed = false;
  let stderr = '';
  let rejectClosed;
  const failed = new Promise((_, reject) => { rejectClosed = reject; });
  function send(obj) {
    if (closed) throw new Error('The CLI connection is closed.');
    child.stdin.write(JSON.stringify(obj) + '\n');
  }
  function ask(id, obj, timeout = 30000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error('Timed out waiting for the local CLI to respond.'), { code: 'ETIMEDOUT' }));
      }, timeout);
      pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: err => { clearTimeout(timer); reject(err); }
      });
      try { send(obj); } catch (err) { pending.get(id).reject(err); pending.delete(id); }
    });
  }
  function settle(id, value, error) {
    if (!pending.has(id)) return false;
    const request = pending.get(id);
    pending.delete(id);
    if (error) request.reject(new Error(String(error)));
    else request.resolve(value);
    return true;
  }
  child.stderr.setEncoding('utf8').on('data', str => { stderr = (stderr + str).slice(-4000); });
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    if (closed || !line.trim()) return;
    try {
      const msg = JSON.parse(line);
      if (msg.type === 'control_response') {
        const r = msg.response || {};
        if (settle(r.request_id, r.response, r.subtype === 'error' && r.error)) return;
      } else if (msg.id != null && !msg.method && settle(msg.id, msg.result, msg.error?.message)) {
        return;
      }
      Promise.resolve(onMessage?.(msg, send)).catch(rejectClosed);
    } catch (err) { rejectClosed(err); }
  });
  const abort = () => rejectClosed(canceled());
  signal?.addEventListener('abort', abort, { once: true });
  child.on('error', rejectClosed);
  child.stdin.on('error', err => { if (err.code !== 'EPIPE') rejectClosed(err); });
  child.on('close', code => {
    closed = true;
    const detail = stderr.split('\n').filter(Boolean).at(-1)?.slice(0, 500);
    rejectClosed(new Error(`Local CLI exited (${code ?? 'stopped'})${detail ? ': ' + detail : '.'}`));
  });
  let finished = false;
  try {
    const result = await Promise.race([failed, work({ send, ask })]);
    finished = true;
    return result;
  } finally {
    closed = true;
    signal?.removeEventListener('abort', abort);
    for (const req of pending.values()) req.reject(new Error('The CLI connection is closed.'));
    pending.clear();
    lines.close();
    if (finished) child.stdin.end();
    if (!finished || !await exitedWithin(exited, 500)) {
      await endProcess(child);
      child.stdin.destroy();
      await exitedWithin(exited, 3000);
    }
  }
}

module.exports = { locate, findCommand, usageCommands, capture, communicate, canceled, endProcess, environment };
