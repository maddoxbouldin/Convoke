'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const { locate, environment, endProcess } = require('./process');
const { locateGemini } = require('./gemini-connection');
const { locateAntigravity, antigravityEnvironment } = require('./antigravity-connection');
const { findOpenCode } = require('./opencode-connection');
const { browserSignIn } = require('./codex');

const login = {
  claude: ['auth', 'login'],
  codex: ['login'],
  'gemini-cli': [],
  'antigravity-cli': ['acp', '--login'],
  'copilot-cli': ['login'],
  'opencode-cli': ['auth', 'login'],
};

const destinations = {
  claude: 'https://code.claude.com/docs/en/quickstart',
  codex: 'https://developers.openai.com/codex/cli/',
  'gemini-cli': 'https://geminicli.com/docs/get-started/authentication/',
  'antigravity-cli': 'https://antigravity.google/docs/cli/acp/',
  'copilot-cli': 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli',
  'opencode-cli': 'https://opencode.ai/docs/cli/providers/',
  'aider-cli': 'https://aider.chat/docs/config/api-keys.html',
  ollama: 'https://ollama.com/download',
  lmstudio: 'https://lmstudio.ai/docs/developer/core/server',
  llamacpp: 'https://github.com/ggml-org/llama.cpp/tree/master/tools/server',
  vllm: 'https://docs.vllm.ai/en/latest/serving/openai_compatible_server/',
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://platform.claude.com/settings/keys',
  gemini: 'https://aistudio.google.com/apikey',
  mistral: 'https://console.mistral.ai/api-keys',
  deepseek: 'https://platform.deepseek.com/api_keys',
  moonshot: 'https://platform.moonshot.ai/console/api-keys',
  qwen: 'https://www.alibabacloud.com/help/en/model-studio/get-api-key',
  zhipu: 'https://z.ai/manage-apikey/apikey-list',
  cohere: 'https://dashboard.cohere.com/api-keys',
  xai: 'https://console.x.ai/',
  kilo: 'https://app.kilo.ai/profile',
  openrouter: 'https://openrouter.ai/settings/keys',
  bedrock: 'https://console.aws.amazon.com/bedrock/',
  azure: 'https://ai.azure.com/',
  vertex: 'https://console.cloud.google.com/vertex-ai',
};

function setupLabel(kind) {
  if (Object.hasOwn(login, kind)) return 'Log in';
  if (!Object.hasOwn(destinations, kind)) return '';
  if (['ollama', 'lmstudio', 'llamacpp', 'vllm', 'aider-cli'].includes(kind)) return 'Open setup';
  return 'Get API key';
}

async function loginCommand(kind) {
  if (kind === 'gemini-cli') return locateGemini();
  if (kind === 'antigravity-cli') return locateAntigravity();
  if (kind === 'opencode-cli') return { file: await findOpenCode(), prefix: [] };
  if (kind !== 'copilot-cli') return locate(kind);
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const folder = entry.replace(/^"|"$/g, '');
    if (!path.isAbsolute(folder)) continue;
    const file = path.join(folder, process.platform === 'win32' ? 'copilot.exe' : 'copilot');
    if ((await fs.stat(file).catch(() => null))?.isFile()) return { file, prefix: [] };
  }
  return null;
}

const pending = new Map();
const terminals = new Set();
let codexLogin;

async function openCodexLogin(command, cwd, openExternal, cancelled) {
  const timeout = AbortSignal.timeout(10 * 60_000);
  const signal = AbortSignal.any([cancelled, timeout]);
  try {
    if (await browserSignIn(command, { cwd, signal, openExternal })) return { verify: true };
    return { failed: true, message: 'ChatGPT sign-in was cancelled or declined. Select Log in to try again.' };
  } catch (error) {
    if (cancelled.aborted) return { failed: true, message: 'Codex sign-in was cancelled.' };
    if (timeout.aborted) return { failed: true, message: 'Codex sign-in timed out. Select Log in to try again.' };
    if (['EACCES', 'EPERM'].includes(error.code)) {
      return { failed: true, message: 'Windows blocked Convoke from starting Codex. Try running codex login in your own terminal, then check the connection.' };
    }
    return { failed: true, message: 'Convoke could not start or finish browser sign-in. Try codex login in your terminal, then check the connection.' };
  }
}

// Finder launches have no inherited terminal. Terminal.app opens a private
// one-shot command file. Paths and arguments are quoted as individual literals.
function shellLiteral(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

async function openMacTerminal(command, args, cwd, overrides) {
  const folder = await fs.mkdtemp(path.join(cwd, 'login-'));
  const file = path.join(folder, 'Provider Login.command');
  const cleanup = () => fs.rm(folder, { recursive: true, force: true });
  const commandLine = [command.file, ...command.prefix, ...args].map(shellLiteral).join(' ');
  const script = [
    '#!/bin/sh',
    'cd ' + shellLiteral(cwd) + ' || exit 1',
    '/bin/rm -f ' + shellLiteral(file),
    '/bin/rmdir ' + shellLiteral(folder),
    'unset OPENAI_API_KEY OPENAI_BASE_URL CODEX_API_KEY ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLAUDECODE',
    'unset GH_TOKEN GITHUB_TOKEN COPILOT_GITHUB_TOKEN GEMINI_API_KEY GOOGLE_API_KEY GOOGLE_GENAI_USE_VERTEXAI GOOGLE_GENAI_USE_GCA',
    ...Object.entries(overrides).map(([key, value]) => value === null ? 'unset ' + key : 'export ' + key + '=' + shellLiteral(value)),
    ...(command.asNode ? ['export ELECTRON_RUN_AS_NODE=1'] : []),
    'exec ' + commandLine,
  ].join('\n') + '\n';
  try {
    await fs.writeFile(file, script, { mode: 0o700, flag: 'wx' });
    await exec('/usr/bin/open', ['-a', 'Terminal', file], { timeout: 10_000 });
  } catch (error) {
    await cleanup();
    throw error;
  }
  // Covers a Launch Services handoff that was accepted but never executed.
  setTimeout(() => void cleanup().catch(() => {}), 600_000).unref();
  return { message: 'Complete sign-in in Terminal, then check the connection here.' };
}

async function start(kind, { dataDir, openExternal, codexSignal, manual }) {
  const native = Object.hasOwn(login, kind);
  const command = !manual && native && ['win32', 'darwin'].includes(process.platform) ? await loginCommand(kind).catch(() => null) : null;
  if (codexSignal?.aborted) return { failed: true, message: 'Codex sign-in was cancelled.' };
  if (!command) {
    await openExternal(destinations[kind]);
    const message = native ? 'Official setup opened. Complete CLI sign-in, then check the connection.'
      : setupLabel(kind) === 'Get API key' ? 'Provider console or setup guide opened. Enter your key here to connect.'
      : 'Official setup opened. Return here to check the connection.';
    return { message };
  }

  const cwd = path.join(dataDir, 'provider-workspace');
  await fs.mkdir(cwd, { recursive: true });
  if (codexSignal) return openCodexLogin(command, cwd, openExternal, codexSignal);
  const overrides = kind === 'antigravity-cli' ? await antigravityEnvironment(cwd) : {};
  if (process.platform === 'darwin') return openMacTerminal(command, login[kind], cwd, overrides);
  const env = environment(command);
  for (const key of Object.keys(env)) {
    if (/^(GH_TOKEN|GITHUB_TOKEN|COPILOT_GITHUB_TOKEN|COPILOT_PROVIDER_.*|COPILOT_PROVIDERS_CONFIG|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENAI_USE_VERTEXAI|GOOGLE_GENAI_USE_GCA)$/i.test(key)) delete env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  // A real console lets the provider display device codes and handle pasted input
  // itself. Never route credentials, login URLs, or interactive prompts through IPC.
  const powershell = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  // The inner console owns the TTY. The outer process waits for its actual exit.
  // Only the fixed script is encoded. Executable paths and arguments stay data.
  const run = [
    "$ErrorActionPreference = 'Stop'",
    '$program = $env:CONVOKE_LOGIN_EXE',
    '$arguments = @(ConvertFrom-Json -InputObject $env:CONVOKE_LOGIN_ARGS)',
    'Remove-Item Env:CONVOKE_LOGIN_EXE, Env:CONVOKE_LOGIN_ARGS',
    '& $program @arguments',
    'exit $LASTEXITCODE',
  ].join('; ');
  const encoded = Buffer.from(run, 'utf16le').toString('base64');
  const open = "$terminal = Start-Process -FilePath (Join-Path $PSHOME powershell.exe) " +
    "-ArgumentList @('-NoLogo','-NoProfile','-EncodedCommand','" + encoded + "') " +
    "-WorkingDirectory $pwd.Path -PassThru -Wait -ErrorAction Stop; exit $terminal.ExitCode";
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', open], {
    cwd, env: { ...env, CONVOKE_LOGIN_EXE: command.file, CONVOKE_LOGIN_ARGS: JSON.stringify([...command.prefix, ...login[kind]]) },
    stdio: 'ignore', windowsHide: true, shell: false,
  });
  terminals.add(child);
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => resolve(code));
      const timer = setTimeout(() => void endProcess(child).catch(() => {}), 10 * 60_000);
      child.once('close', () => clearTimeout(timer));
    });
    if (result !== 0) return { failed: true, message: 'The sign-in command did not finish successfully. Try signing in again.' };
    if (kind === 'antigravity-cli') return { message: 'Sign-in finished. Select Check connection to load your Antigravity models.' };
    return { verify: true };
  } finally {
    terminals.delete(child);
  }
}

function providerSetup(kind, options) {
  if (typeof kind !== 'string' || !Object.hasOwn(destinations, kind)) throw new Error('No official setup is available for this provider.');
  if (!pending.has(kind)) {
    const controller = kind === 'codex' && process.platform === 'win32' ? new AbortController() : undefined;
    if (controller) codexLogin = controller;
    pending.set(kind, start(kind, { ...options, codexSignal: controller?.signal }).finally(() => {
      if (controller) codexLogin = undefined;
      pending.delete(kind);
    }));
  }
  return pending.get(kind);
}

function closeSetup() {
  const login = codexLogin && pending.get('codex');
  codexLogin?.abort();
  return Promise.allSettled([...terminals].map(endProcess).concat(login ? [login] : []));
}

module.exports = { providerSetup, setupLabel, closeSetup };
