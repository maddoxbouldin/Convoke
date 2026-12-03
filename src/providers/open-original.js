'use strict';

const os = require('node:os');
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { locate, findCommand, environment } = require('./process');
const { copilotEnvironment, locateCopilot } = require('./copilot-connection');

async function ttyCommand(command, label) {
  if (!command) throw new Error('Install ' + label + ' to open this session.');
  if (!command.asNode || process.platform !== 'win32' || !process.versions.electron) return command;
  // Electron running as Node does not expose the Windows console as a TTY.
  const dirs = (process.env.PATH || '').split(path.delimiter).map(dir => dir.replace(/^"|"$/g, ''));
  const node = await findCommand(dirs.filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, 'node.exe')));
  if (!node) throw new Error('Opening an npm-installed ' + label + ' session requires Node.js on PATH.');
  return { file: node.file, prefix: command.prefix };
}

async function openOriginal({ providerId, nativeId, home, cwd, file }, {
  openExternal, openTerminal, openFile, locateCli = locate,
}) {
  if (typeof nativeId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(nativeId)) throw new Error('Invalid native session ID.');
  if (providerId === 'codex') {
    await openExternal('codex://threads/' + nativeId);
    return;
  }
  if (providerId === 'aider-cli') {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('The Aider history file is unavailable.');
    await openFile(file);
    return;
  }
  if (providerId === 'gemini-cli' || providerId === 'copilot-cli') {
    const gemini = providerId === 'gemini-cli';
    if (!path.isAbsolute(cwd || '') || !path.isAbsolute(home || '')) throw new Error('The provider session folder is unavailable.');
    const title = gemini ? 'Gemini CLI' : 'GitHub Copilot CLI';
    const command = await ttyCommand(gemini ? await require('./gemini-connection').locateGemini()
      : await locateCopilot(), title);
    return openTerminal({ title, cwd, file: command.file,
      args: [...command.prefix, ...(gemini ? ['--resume', nativeId] : ['--resume=' + nativeId])],
      env: gemini ? { ...environment(command), GEMINI_CLI_HOME: path.dirname(home) }
        : { ...copilotEnvironment(command), COPILOT_HOME: home } });
  }
  if (providerId !== 'claude') throw new Error('Unsupported session provider.');
  const command = await ttyCommand(await locateCli('claude'), 'Claude Code');

  // A finished Windows PTY keeps a console reader alive. Give the one-shot
  // desktop handoff its own worker so its terminal resources are released.
  const worker = new Worker(__filename, { workerData: { command, nativeId, home } });
  try {
    await new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('The Claude Desktop handoff stopped.')));
      worker.once('message', error => error ? reject(new Error(error)) : resolve());
    });
  } finally {
    await worker.terminate();
  }
}

async function launchClaude({ command, nativeId, home }) {
  // Claude's desktop handoff requires a TTY, even when no input is sent.
  const terminal = require('node-pty').spawn(command.file, [...command.prefix, '--desktop', '--resume', nativeId], {
    name: 'xterm', cwd: os.homedir(), env: { ...environment(command), CLAUDE_CONFIG_DIR: home }, cols: 140, rows: 24,
  });
  await new Promise((resolve, reject) => {
    let output = '';
    const data = terminal.onData(chunk => { output = (output + chunk).slice(-1500); });
    const timer = setTimeout(() => {
      terminal.kill();
      reject(new Error('Claude Code timed out while opening the original session.'));
    }, 30000);
    terminal.onExit(({ exitCode }) => {
      clearTimeout(timer);
      data.dispose();
      if (exitCode === 0) return resolve();
      const withoutTitles = output.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
      const diagnostic = stripVTControlCharacters(withoutTitles).trim().split(/[\r\n]+/).filter(Boolean).at(-1);
      reject(new Error(diagnostic?.slice(0, 400) || 'Claude Desktop could not open this session.'));
    });
  });
}

if (!isMainThread && workerData?.command) {
  launchClaude(workerData).then(() => parentPort.postMessage(null), error => parentPort.postMessage(error.message));
}

module.exports = { openOriginal };
