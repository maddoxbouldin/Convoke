'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');

const windows = process.platform === 'win32';
const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const maxHistory = 128 * 1024;

function snapshot(term) {
  const { id, title, cwd, status, output, exitCode, interactive, outputOffset } = term;
  return { id, title, cwd, status, exitCode, ...(interactive ? { interactive, outputOffset } : { output }) };
}

function append(term, text) {
  const output = term.output + text;
  let cutoff = Math.max(0, output.length - maxHistory);
  if (cutoff && output.charCodeAt(cutoff) >= 0xdc00 && output.charCodeAt(cutoff) <= 0xdfff) cutoff++;
  term.output = output.slice(cutoff);
  term.outputOffset += text.length;
  term.notify();
}

function terminalDimensions({ cols = 80, rows = 24 } = {}) {
  if (!Number.isSafeInteger(cols) || cols < 2 || cols > 500 || !Number.isSafeInteger(rows) || rows < 2 || rows > 250) {
    throw new Error('Invalid terminal size.');
  }
  return { cols, rows };
}

function startInteractive(term, size, executable) {
  const { spawn: spawnPty } = require('node-pty');
  const program = executable?.file ?? (windows ? path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : path.isAbsolute(process.env.SHELL || '') ? process.env.SHELL : process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
  const env = { ...(executable?.env ?? process.env) };
  if (!executable) delete env.ELECTRON_RUN_AS_NODE;
  delete env.CONVOKE_DATA_DIR;
  const pty = spawnPty(program, executable?.args ?? (windows ? ['-NoLogo', '-NoProfile'] : []), {
    ...terminalDimensions(size), cwd: term.cwd, env, name: 'xterm-256color',
  });
  term.pty = pty;
  term.status = 'open';
  const output = pty.onData(text => append(term, text));
  const exit = pty.onExit(({ exitCode }) => {
    output.dispose();
    exit.dispose();
    if (term.pty !== pty) return;
    term.pty = null;
    term.status = 'exited';
    term.exitCode = exitCode;
    term.notify();
  });
}

function shell(term) {
  // Commands use one shell so Set-Location, environment variables and functions persist.
  let program, args;
  if (windows) {
    program = path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const wrapper = [
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      '$OutputEncoding = [Console]::OutputEncoding',
      'while ($null -ne ($__convokeLine = [Console]::ReadLine())) {',
      '  $global:LASTEXITCODE = 0',
      '  try {',
      '    $__convokeScript = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__convokeLine))',
      '    $__convokeSuccess = $true',
      "    . ([ScriptBlock]::Create($__convokeScript + [Environment]::NewLine + '$__convokeSuccess = $?'))",
      '    $__convokeCode = if ($__convokeSuccess) { 0 } elseif ($global:LASTEXITCODE) { $global:LASTEXITCODE } else { 1 }',
      '  } catch { [Console]::Error.WriteLine($_.Exception.Message); $__convokeCode = 1 }',
      '  $__convokeLocation = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Location).Path))',
      '  [Console]::Write([char]30 + "' + term.marker + ' " + $__convokeCode + " " + $__convokeLocation + [char]31)',
      '}',
    ].join('\n');
    args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(wrapper, 'utf16le').toString('base64')];
  } else {
    program = '/bin/sh';
    const decode = process.platform === 'darwin' ? '/usr/bin/base64 -D' : 'base64 -d';
    args = ['-c', 'while IFS= read -r line; do eval "$(printf %s "$line" | ' + decode + ')"; code=$?; loc=$(pwd | tr -d "\\n" | base64 | tr -d "\\n"); printf "\\036' +
      term.marker + ' %s %s\\037" "$code" "$loc"; done'];
  }
  return spawn(program, args, { cwd: term.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !windows });
}

function start(term) {
  const child = shell(term);
  term.child = child;
  term.settled = new Promise(resolve => { child.once('close', resolve); });
  const prefix = '\x1e' + term.marker + ' ';
  let buffered = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    buffered += chunk;
    const begin = buffered.indexOf(prefix);
    if (begin < 0) {
      const suffix = buffered.lastIndexOf('\x1e');
      const keep = suffix >= 0 && prefix.startsWith(buffered.slice(suffix)) ? suffix : buffered.length;
      if (keep) append(term, buffered.slice(0, keep));
      buffered = buffered.slice(keep);
      return;
    }
    if (begin) { append(term, buffered.slice(0, begin)); buffered = buffered.slice(begin); }
    const end = buffered.indexOf('\x1f', 1);
    if (end < 0 && buffered.length < 32768) return;
    if (end < 0) { append(term, buffered); buffered = ''; return; }
    const [code, location] = buffered.slice(prefix.length, end).split(' ');
    if (/^-?\d+$/.test(code)) {
      term.exitCode = Number(code);
      const cwd = Buffer.from(location || '', 'base64').toString('utf8');
      if (path.isAbsolute(cwd)) term.cwd = cwd;
      if (term.status === 'running') term.status = 'idle';
    }
    append(term, buffered.slice(end + 1));
    buffered = '';
  });
  child.stderr.setEncoding('utf8').on('data', chunk => append(term, chunk));
  const showError = error => append(term, error.message + '\n');
  child.stdin.on('error', showError);
  child.on('error', showError);
  child.on('close', code => {
    if (buffered) append(term, buffered);
    if (term.child === child) {
      term.child = null;
      if (term.status !== 'stopping') {
        term.status = 'exited';
        term.exitCode = code;
      }
      term.notify();
    }
  });
}

function createTerminals(notify) {
  const terms = new Map();
  function lookup(conversationId, id) {
    const term = terms.get(id);
    if (!term || term.conversationId !== conversationId) throw new Error('Terminal session is no longer open.');
    return term;
  }
  async function stopTerm(term) {
    if (term.interactive) {
      const pty = term.pty;
      term.pty = null;
      pty?.kill();
      return;
    }
    if (term.stopping) return term.stopping;
    const child = term.child;
    if (!child) { term.status = 'stopped'; term.notify(); return; }
    term.status = 'stopping';
    term.stopping = (async () => {
      if (child.pid && windows) {
        await new Promise(resolve => {
          const killer = spawn(path.join(system32, 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
            { windowsHide: true, stdio: 'ignore', timeout: 6000 });
          killer.once('error', resolve);
          killer.once('close', resolve);
        });
      } else if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already stopped. */ }
      }
      if (child.exitCode === null) child.kill();
      await term.settled;
      term.status = 'stopped';
      term.notify();
    })().finally(() => { term.stopping = null; });
    return term.stopping;
  }
  return {
    list: conversationId => [...terms.values()].filter(term => term.conversationId === conversationId).map(snapshot),
    hasNativeSession: (conversationId, key) => [...terms.values()].some(term =>
      term.conversationId === conversationId && term.nativeSession === key && term.status === 'open'),
    open(conversationId, cwd, { title, interactive, cols, rows } = {}, executable) {
      if (terms.size >= 32) throw new Error('Close a terminal before opening another.');
      const label = typeof title === 'string' && title.trim() || (windows ? 'PowerShell' : 'Shell');
      const term = { conversationId, id: randomUUID(), title: label.slice(0, 80), cwd,
        status: 'idle', output: '', outputOffset: 0, exitCode: null, interactive: interactive === true,
        nativeSession: executable?.key,
        marker: randomUUID(), notify: () => notify(conversationId, 'terminal') };
      if (term.interactive) startInteractive(term, { cols, rows }, executable);
      terms.set(term.id, term);
      term.notify();
      return snapshot(term);
    },
    rename(conversationId, id, title) {
      const term = lookup(conversationId, id);
      if (typeof title !== 'string' || !title.trim() || title.trim().length > 80) throw new Error('Enter a terminal name of 80 characters or fewer.');
      term.title = title.trim();
      term.notify();
      return snapshot(term);
    },
    read(conversationId, id, offset = 0) {
      const term = lookup(conversationId, id);
      if (!term.interactive) throw new Error('This terminal does not have an interactive session.');
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > term.outputOffset) throw new Error('Invalid terminal output position.');
      const start = term.outputOffset - term.output.length;
      return { output: term.output.slice(Math.max(0, offset - start)), nextOffset: term.outputOffset, truncated: offset < start };
    },
    input(conversationId, id, data) {
      const term = lookup(conversationId, id);
      if (!term.pty) throw new Error('This terminal shell is no longer running.');
      if (typeof data !== 'string' || !data.length || data.length > 65536) throw new Error('Invalid terminal input.');
      term.pty.write(data);
    },
    resize(conversationId, id, size) {
      const term = lookup(conversationId, id);
      const { cols, rows } = terminalDimensions(size);
      term.pty?.resize(cols, rows);
    },
    run(conversationId, id, command) {
      const term = lookup(conversationId, id);
      if (term.interactive) throw new Error('Type the command in the interactive terminal.');
      if (typeof command !== 'string' || !command.trim() || command.length > 20000 || command.includes('\0')) throw new Error('Enter a shell command of 20,000 characters or fewer.');
      if (term.stopping || term.status === 'running') throw new Error('Wait for this command to finish or stop the terminal.');
      if (!term.child) start(term);
      term.status = 'running';
      term.exitCode = null;
      append(term, (term.output && !term.output.endsWith('\n') ? '\n' : '') + term.cwd + '> ' + command + '\n');
      term.child.stdin.write(Buffer.from(command).toString('base64') + '\n');
      return snapshot(term);
    },
    async stop(conversationId, id) {
      const term = lookup(conversationId, id);
      if (term.interactive) term.pty?.write('\x03');
      else await stopTerm(term);
      return snapshot(term);
    },
    async close(conversationId, id) {
      const term = lookup(conversationId, id);
      await stopTerm(term);
      terms.delete(id);
      term.notify();
      return { closed: true };
    },
    async dispose() { await Promise.all([...terms.values()].map(stopTerm)); terms.clear(); },
  };
}

module.exports = { createTerminals };
