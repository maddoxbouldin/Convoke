'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { canceled, endProcess, environment } = require('./process');
const { readWorkspace } = require('./workspace');
const { observeFiles } = require('./command-files');
const { workerLaunchToolName } = require('./worker-launch-tool');

const windows = process.platform === 'win32';
const shell = windows ? 'PowerShell' : 'sh';
const hostInspections = new WeakSet();
const MAX_COMMAND_LENGTH = 100000;
const maxCommandLabel = MAX_COMMAND_LENGTH.toLocaleString('en-US');
const DEFAULT_SECONDS = 600;
const MAX_SECONDS = 3600;
// Kept from the start and the end of long output; errors are usually last.
const OUTPUT_HALF = 24000;
const unsafeCharacter = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|\r(?!\n)/u;
const commandTool = {
  type: 'function', name: 'run_command',
  description: `Run one local ${shell} command from the working folder. Use this for development work, file edits and network requests. Provide the exact command and its purpose. Wait for the result before assuming it ran. A command can be up to ${maxCommandLabel} characters, so write a whole file or script in one call instead of splitting it. It is stopped after ${DEFAULT_SECONDS} seconds unless timeoutSeconds allows longer, up to ${MAX_SECONDS}. Processes it starts in the background keep running after it returns; redirect their output to a file.`,
  inputSchema: { type: 'object', properties: { command: { type: 'string' }, reason: { type: 'string' },
    filePaths: { type: 'array', items: { type: 'string' }, maxItems: 96,
      description: 'Optional workspace paths you expect to create, edit, move or delete. Include both ends of moves. Convoke checks their actual changes.' },
    timeoutSeconds: { type: 'integer', minimum: 1, maximum: MAX_SECONDS, description: 'Optional time limit for a long build, test or download.' } },
    required: ['command', 'reason'], additionalProperties: false }
};

const checkTool = {
  type: 'function', name: 'check_command',
  description: 'Get the result of a command that was handed back while still running. It waits until the command finishes, or until the user sends a follow-up. Set stop to true to end the command instead.',
  inputSchema: { type: 'object', properties: { commandId: { type: 'string' },
    waitSeconds: { type: 'integer', minimum: 0, maximum: MAX_SECONDS, description: 'Optional: return after this long if it is still running.' },
    stop: { type: 'boolean' } },
    required: ['commandId'], additionalProperties: false }
};

// Neither CLI reads a follow-up until the current tool call returns, and a command
// can run for an hour. So the call is handed back and the command keeps running.
function createCommandJobs({ graceMs = 2000 } = {}) {
  const running = new Map();
  const waiting = new Set();
  let heldUntil = 0;
  let handedBack = false;
  const resume = () => { heldUntil = 0; };
  return {
    // The user sent a follow-up. Release every call that is waiting on a command,
    // and any that the model makes before it has read the follow-up.
    interrupt() {
      heldUntil = Date.now() + 60_000;
      handedBack = false;
      for (const release of waiting) release();
    },
    resume,
    // A model response finished. It had the follow-up if a call was handed back.
    settle() { if (handedBack) resume(); },
    get: id => running.get(id),
    forget: id => { running.delete(id); },
    async wait(job, millis, signal) {
      let timer;
      let grace;
      let release;
      let abort;
      const early = new Promise(resolve => {
        // A command that is about to finish still returns its result.
        release = () => { grace ??= setTimeout(() => resolve('follow_up'), graceMs); };
        abort = () => resolve('canceled');
        if (Number.isFinite(millis)) timer = setTimeout(() => resolve('time'), millis);
      });
      waiting.add(release);
      signal?.addEventListener('abort', abort, { once: true });
      if (Date.now() < heldUntil) release();
      try {
        const outcome = await Promise.race([job.done.then(() => 'done'), early]);
        if (outcome === 'canceled') throw canceled();
        if (outcome === 'follow_up') handedBack = true;
        if (outcome === 'done') running.delete(job.id);
        else running.set(job.id, job);
        return outcome;
      } finally {
        waiting.delete(release);
        signal?.removeEventListener('abort', abort);
        clearTimeout(timer);
        clearTimeout(grace);
      }
    },
  };
}

function stillRunning(job, outcome) {
  return (outcome === 'follow_up'
    ? 'The user sent a follow-up, so Convoke handed this call back early. Read and act on the follow-up first. '
    : '') +
    `The command is still running with commandId ${job.id}. Call check_command with it to get the result or to stop it, ` +
    'through convoke_tools if it is not a direct tool. The command is stopped when your turn ends, so collect it before you finish.\n' +
    'Output so far:\n' + (job.live.output?.() || '(none)');
}

async function checkCommand(input, { commandJobs, signal } = {}) {
  const job = typeof input?.commandId === 'string' && commandJobs?.get(input.commandId);
  if (!job) throw new Error('No command is waiting under that commandId. Its result may already have been returned.');
  const seconds = input.waitSeconds;
  if (seconds != null && (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_SECONDS)) {
    throw new Error(`waitSeconds must be a whole number from 0 to ${MAX_SECONDS}.`);
  }
  if (signal?.aborted) throw canceled();
  if (input.stop === true && !job.settled) {
    job.live.stop?.();
    // Ending the process is quick, and a follow-up must not report it early.
    await job.done;
    commandJobs.forget(job.id);
    return 'Stopped the command.\nOutput:\n' + (job.live.output?.() || '(none)');
  }
  const outcome = await commandJobs.wait(job, seconds == null ? Infinity : seconds * 1000, signal);
  return outcome === 'done' ? job.work : stillRunning(job, outcome);
}

function commandAvailable({ toolsDisabled, accessMode, approveAction }) {
  return !toolsDisabled && (accessMode === 'full' || typeof approveAction === 'function');
}

function claudeWorkerInvocation(command, reason) {
  const worker = '\\b(?:sub[- ]?agents?|workers?)\\b';
  const assignment = new RegExp('\\b(?:(?:act|serve|work) as|you are)\\b[^.!?\\r\\n]{0,120}' + worker, 'i');
  const outsourcing = new RegExp('\\b(?:launch|start|spawn|dispatch|run|use|assign|ask)\\b[^.!?\\r\\n]{0,120}' + worker, 'i');
  const delegates = outsourcing.test(reason) || /\bdelegat(?:e|es|ing|ion)\b/i.test(reason);
  const quoted = word => word.startsWith("'") || word.startsWith('"');
  const literal = word => quoted(word) ? word.slice(1, -1) : word;
  const hasAssignment = words => words.some(word => quoted(word) && assignment.test(literal(word)));
  const invokes = (words, piped) => {
    const [entry, ...args] = words[0] === '&' ? words.slice(1) : words;
    if (!entry || !/^claude(?:\.(?:exe|cmd|bat|ps1))?$/i.test(literal(entry).split(/[\\/]/).at(-1))) return false;
    const flags = args.map(literal);
    if (['auth', 'login', 'logout', '--help', '--version', '-v'].includes(flags[0])) return false;
    const endOfOptions = flags.indexOf('--');
    const print = flags.slice(0, endOfOptions < 0 ? flags.length : endOfOptions).some(flag => flag === '-p' || flag === '--print');
    return print && (delegates || piped || hasAssignment(args));
  };
  // Recognize literal direct and pipeline forms. Keep quoted examples and shell
  // comments outside the command-name check.
  const tokens = /'(?:''|[^'])*'|"(?:\\[\s\S]|`[\s\S]|""|[^"\\`])*"|#[^\r\n]*|\|\||&&|[|;\r\n&]|[^\s'"|;&]+/g;
  let words = [];
  let piped = false;
  for (const [word] of command.matchAll(tokens)) {
    if (word.startsWith('#')) continue;
    if (/^(?:\|\|?|&&|[;\r\n])$/.test(word)) {
      if (invokes(words, piped)) return true;
      piped = word === '|' && (piped || hasAssignment(words));
      words = [];
    } else words.push(word);
  }
  return invokes(words, piped);
}

// These exact operations have host implementations. Shell lookup, aliases,
// startup scripts and workspace executables cannot change what they do.
function inspection(command, cwd) {
  const name = windows ? command.trim().toLowerCase() : command.trim();
  if (name === 'pwd' || (windows && name === 'get-location')) return () => cwd;
  if (windows && name === 'get-date') return () => new Date().toString();
  if (name === 'ls' || (windows && name === 'get-childitem -name')) {
    return () => readWorkspace(cwd, 'list_directory', { path: '.' });
  }
  return null;
}

// Keep the last nonblank stdout line independently of the model's output
// budget. Newline and UTF-8 boundaries need not line up with pipe chunks.
function outputSummary() {
  let line = '';
  let lastLine = '';
  let diagnostic = '';
  function clean(text) {
    return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim();
  }
  function finishLine() {
    const text = clean(line);
    if (text) lastLine = text.length > 360 ? text.slice(0, 359) + '…' : text;
    line = '';
  }
  return {
    stdout(chunk) {
      const parts = chunk.split(/[\r\n]/);
      for (let i = 0; i < parts.length; i++) {
        line += (line ? parts[i] : parts[i].trimStart()).slice(0, 512 - line.length);
        if (i < parts.length - 1) finishLine();
      }
    },
    stderr(chunk) { diagnostic += chunk.slice(0, 900 - diagnostic.length); },
    read() {
      finishLine();
      return { lastLine, diagnostic: clean(diagnostic).split(/\r?\n/).map(row => row.trim()).filter(Boolean).slice(0, 4).join('\n').slice(0, 600) };
    }
  };
}

function execute(command, cwd, signal, summary, seconds, live) {
  const file = windows ? path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe') : '/bin/sh';
  const env = environment({});
  // Pass the original text as data, including quotes and newlines. Standard
  // input avoids Windows' 32,767-character limit on arguments and variables. A
  // separate script block also preserves leading param/using declarations.
  const bootstrap = [
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$ProgressPreference = "SilentlyContinue"',
    "$epilogue = 'if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }'",
    '$reader = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.UTF8Encoding]::new($false))',
    '$script = [ScriptBlock]::Create($reader.ReadToEnd() + [Environment]::NewLine + $epilogue)',
    '$reader.Dispose()',
    'Remove-Variable reader',
    '& $script'
  ].join('\n');
  const args = windows ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-Command', bootstrap] : ['-c', command];
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, windowsHide: true, detached: !windows, stdio: [windows ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    // A shell that exits early closes the pipe; its exit code reports why.
    child.stdin?.on('error', () => {});
    child.stdin?.end(command, 'utf8');
    let head = '';
    let tail = '';
    let dropped = false;
    let stopped;
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', chunk => {
        if (stream === child.stdout) summary.stdout(chunk);
        else summary.stderr(chunk);
        const remaining = OUTPUT_HALF - head.length;
        head += chunk.slice(0, remaining);
        if (chunk.length <= remaining) return;
        tail += chunk.slice(remaining);
        if (tail.length > OUTPUT_HALF) {
          dropped = true;
          tail = tail.slice(-OUTPUT_HALF);
        }
      });
    }
    function stop(error) {
      if (stopped) return;
      stopped = error;
      endProcess(child).catch(() => child.kill()).finally(() => {
        // A program may have already exited while a descendant holds a pipe.
        // A timed-out command must release the transport in that case too.
        child.stdout.destroy();
        child.stderr.destroy();
        clean();
        reject(error);
      });
    }
    live.output = () => head + (dropped ? '\n[Output truncated.]\n' : '') + tail;
    live.stop = () => stop(canceled());
    const abort = () => stop(canceled());
    const timer = setTimeout(() => stop(new Error(`Command reached its ${seconds}-second time limit.`)), seconds * 1000);
    let drain;
    // A background process can hold the output pipes open after the shell ends.
    child.once('exit', () => {
      drain = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, 2000);
    });
    function clean() {
      clearTimeout(timer);
      clearTimeout(drain);
      signal?.removeEventListener('abort', abort);
    }
    child.once('error', err => { clean(); reject(err); });
    child.once('close', (code, termSignal) => {
      clean();
      if (stopped) reject(stopped);
      else resolve({ code, termSignal,
        text: `Exit code: ${code}\n${head}${dropped ? '\n[Output truncated.]\n' : ''}${tail}` });
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

async function runCommand(input, { cwd, accessMode, approveAction, signal, onEvent, toolsDisabled, mcp, commandJobs }) {
  if (toolsDisabled || !['ask', 'auto', 'full'].includes(accessMode)) throw new Error('Commands are unavailable for this run.');
  const command = input?.command;
  const reason = input?.reason;
  if (typeof command !== 'string' || !command.trim()) throw new Error('Provide a command to run.');
  if (command.length > MAX_COMMAND_LENGTH) {
    throw new Error(`This command is ${command.length.toLocaleString('en-US')} characters. The limit is ${maxCommandLabel}, so split it into smaller commands.`);
  }
  const unsafe = unsafeCharacter.exec(command);
  if (unsafe) {
    const code = unsafe[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
    throw new Error(`This command contains a disallowed control or text-direction character (U+${code}) at position ${unsafe.index + 1}. Remove it and try again. Length is not the problem.`);
  }
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw new Error('Provide a short purpose for this command.');
  const seconds = input.timeoutSeconds ?? DEFAULT_SECONDS;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_SECONDS) {
    throw new Error(`timeoutSeconds must be a whole number from 1 to ${MAX_SECONDS}.`);
  }
  if (signal?.aborted) throw canceled();
  if (mcp?.tools?.some(tool => tool.name === workerLaunchToolName) && claudeWorkerInvocation(command, reason)) {
    throw new Error(`Use ${workerLaunchToolName} with the Claude provider, requested model, and assignment so the worker appears in Convoke's Agents panel.`);
  }
  const read = inspection(command, cwd);
  const action = { kind: 'command', title: `Run ${shell} command`, command, details: command, cwd, reason, autoEligible: !!read };
  if (read) hostInspections.add(action);
  // The orchestrator also records decisions in Full access. Missing handlers
  // fail closed in every mode that requires a decision.
  const approved = approveAction ? await approveAction(action, signal) : accessMode === 'full';
  if (signal?.aborted) throw canceled();
  if (approved !== true) throw new Error('Command declined. It did not run.');
  const activity = { type: 'command_activity', commandId: randomUUID(), command };
  onEvent?.({ ...activity, status: 'running' });
  const summary = outputSummary();
  const changes = onEvent && !read ? await observeFiles(cwd, command, input.filePaths) : async () => [];
  const live = {};
  async function finish() {
    let result;
    let failure;
    try {
      if (signal?.aborted) throw canceled();
      if (read) {
        const text = await read();
        summary.stdout(text);
        result = { code: 0, text };
      } else result = await execute(command, cwd, signal, summary, seconds, live);
      return result.text;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const files = await changes();
      const { lastLine, diagnostic } = summary.read();
      const status = failure?.name === 'AbortError' ? 'canceled' : result?.code === 0 ? 'succeeded' : 'failed';
      const error = failure?.message || diagnostic || (result?.termSignal ? 'Stopped by ' + result.termSignal :
        Number.isInteger(result?.code) ? `Command exited with code ${result.code}.` : 'Command ended without an exit code.');
      onEvent?.({ ...activity, status, exitCode: result?.code ?? null, lastLine,
        error: status === 'succeeded' ? '' : error.slice(0, 600), files });
    }
  }
  const work = finish();
  if (!commandJobs || read) return work;
  const job = { id: activity.commandId, work, live, settled: false };
  job.done = work.then(() => { job.settled = true; }, () => { job.settled = true; });
  const outcome = await commandJobs.wait(job, Infinity);
  return outcome === 'done' ? work : stillRunning(job, outcome);
}

module.exports = { commandAvailable, commandTool, checkTool, runCommand, checkCommand, createCommandJobs, isHostInspection: action => hostInspections.has(action) };
