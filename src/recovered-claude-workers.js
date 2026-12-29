'use strict';

const { digest } = require('./native-conversations');

const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const resultId = new RegExp('[{,]\\s*"session_id"\\s*:\\s*"(' + uuid + ')"', 'gi');
const executable = /^(?:[A-Z]:[\\/].+[\\/]|\/.*\/)?claude(?:\.(?:exe|cmd|bat|ps1))?$/i;
const maxCandidates = 24;
const clockSlack = 5000;
const maxEvents = 20_000;
const workerIntent = /\b(?:sub[- ]?agents?|workers?|reviewers?|act as[^.!?\r\n]{0,100}review)\b/i;
const textOnlyTask = /\b(?:no tools|without (?:any |using )?tools|do not (?:use|call|run) (?:any )?tools|tools or file access)\b/i;
const deliverable = /\b(?:return|write|generate|create|produce|design|implement|evaluate|audit|inspect|analyze|review|compare)\b/i;

function shellWords(text) {
  const words = [];
  const tokens = /@'\r?\n([\s\S]*?)\r?\n'@|'((?:''|[^'])*)'|"([^"$\x60\\]*)"|([a-z0-9_./:[\]\\=-]+)|([|&])/iy;
  let position = 0;
  while (position < text.length) {
    while (/\s/.test(text[position] || '')) position++;
    if (position === text.length) break;
    tokens.lastIndex = position;
    const word = tokens.exec(text);
    if (!word || words.length >= 64) return null;
    const [, here, single, double, bare, operator] = word;
    words.push({ value: here ?? single?.replace(/''/g, "'") ?? double ?? bare ?? operator,
      quoted: here !== undefined || single !== undefined || double !== undefined, operator });
    position = tokens.lastIndex;
    if (position < text.length && !/[\s|&]/.test(text[position]) && !operator) return null;
  }
  return words;
}

function claudeAssignment(command, purpose) {
  if (typeof command !== 'string' || command.length > 100_000) return null;
  const words = shellWords(command.trim());
  if (!words?.length) return null;
  const pipe = words.findIndex(word => word.operator === '|');
  let assignment;
  let invocation = words;
  if (pipe >= 0) {
    const input = words.slice(0, pipe);
    const simple = input.length === 1 || input.length === 2 && /^(?:echo|write-output)$/i.test(input[0].value);
    const literal = input.at(-1);
    if (!simple || !literal?.quoted) return null;
    assignment = literal.value;
    invocation = words.slice(pipe + 1);
  }
  if (invocation[0]?.operator === '&') invocation = invocation.slice(1);
  if (!executable.test(invocation[0]?.value || '')) return null;

  let print = false;
  const flags = new Map();
  const valued = new Set(['--output-format', '--model', '--max-turns', '--effort', '--tools', '--allowed-tools', '--disallowed-tools']);
  for (let i = 1; i < invocation.length; i++) {
    const word = invocation[i];
    if (word.operator) return null;
    if (!word.quoted && /^(-p|--print)$/.test(word.value)) {
      print = true;
    } else if (!word.quoted && word.value.startsWith('--')) {
      const [flag, inline] = word.value.split('=', 2);
      if (!valued.has(flag) || flags.has(flag)) return null;
      const argument = inline === undefined ? invocation[++i] : { value: inline };
      if (!argument || argument.operator || (!argument.quoted && argument.value.startsWith('--'))) return null;
      flags.set(flag, argument.value);
    } else if (word.quoted && assignment === undefined) {
      assignment = word.value;
    } else {
      return null;
    }
  }
  if (!print || flags.get('--output-format') !== 'json' || !assignment?.trim()) return null;
  if (!workerIntent.test(assignment) && !workerIntent.test(purpose || '') &&
      !(assignment.length >= 120 && textOnlyTask.test(assignment) && deliverable.test(assignment))) return null;
  return { assignment, requestedModel: flags.get('--model'), purpose };
}

function sessionId(stdout) {
  if (typeof stdout !== 'string' || stdout.length > 4_096 || !stdout.trimStart().startsWith('{')) return;
  let result;
  try { result = JSON.parse(stdout); } catch {
    // The command activity keeps a short prefix. Parse that prefix through the
    // full UUID so a quoted string or nested object's field cannot be a match.
    for (const marker of stdout.matchAll(resultId)) {
      try { result = JSON.parse(stdout.slice(0, marker.index + marker[0].length) + '}'); break; }
      catch { /* Continue to a top-level result field. */ }
    }
  }
  const explicit = result?.type === 'result' && result.subtype === 'success';
  const compact = Number.isFinite(result?.duration_api_ms) && result.duration_api_ms >= 0 && result.stop_reason === 'end_turn';
  if ((!explicit && !compact) || result.is_error === true || typeof result.session_id !== 'string' ||
      !new RegExp('^' + uuid + '$', 'i').test(result.session_id)) return;
  return result.session_id.toLowerCase();
}

function claudeWorkerCandidates(conversation, workerId) {
  const matches = new Map();
  const runs = [conversation, ...(conversation.agentChats ?? [])].flatMap(lane => (lane.runs ?? []).slice(-100))
    .filter(run => run.status !== 'running')
    .sort((left, right) => (right.createdAt || '').localeCompare(left.createdAt || ''));
  let remaining = maxEvents;
  for (const run of runs) {
    const events = (run.events ?? []).slice(-remaining);
    remaining -= events.length;
    const started = new Map(events.filter(event => event.type === 'command_activity' && event.status === 'running' && event.commandId)
      .map(event => [event.commandId, event.at]));
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (event.type !== 'command_activity' || event.status !== 'succeeded' || event.exitCode !== 0) continue;
      const nativeId = sessionId(event.lastLine);
      if (!nativeId || matches.has(nativeId)) continue;
      const id = digest('convoke-claude-worker:' + nativeId);
      if (workerId && workerId !== id) continue;
      const approval = run.approvals?.findLast(item => item.command === event.command || item.details === event.command);
      const action = claudeAssignment(event.command, approval?.justification);
      const at = event.at || run.finishedAt;
      const since = started.get(event.commandId) || run.createdAt;
      if (!action || !Number.isFinite(Date.parse(at)) || !Number.isFinite(Date.parse(since))) continue;
      matches.set(nativeId, { ...action, id, nativeId, at, since });
      if (workerId || matches.size >= maxCandidates) return [...matches.values()];
    }
    if (!remaining) break;
  }
  return [...matches.values()];
}

function matchesAssignment(recorded, expected) {
  const normalize = text => text.replace(/\s+/g, ' ').trim();
  const actual = Array.from(normalize(recorded));
  const wanted = Array.from(normalize(expected));
  // Windows PowerShell can replace non-ASCII punctuation or symbols passed
  // to a native executable with question marks. Never disregard letters.
  return actual.length === wanted.length && actual.every((char, index) => char === wanted[index] ||
    char === '?' && wanted[index].codePointAt(0) > 127 && /[\p{P}\p{S}]/u.test(wanted[index]));
}

function titleFor(prompt, purpose) {
  const role = prompt.match(/^\s*(?:(?:act|serve|work) as|you are)\s+(?:the\s+|an?\s+)?([^,.;\n]{4,80})/i)?.[1];
  const words = (role || purpose || prompt.split(/[\r\n]/, 1)[0]).trim().replace(/\s+/g, ' ');
  const title = words.length > 92 ? words.slice(0, 91).trimEnd() + '…' : words;
  return title.charAt(0).toUpperCase() + title.slice(1);
}

function matchesModel(recorded, requested) {
  if (typeof recorded !== 'string' || !/^claude-[a-z0-9-]+$/i.test(recorded)) return false;
  if (!requested) return true;
  const actual = recorded.toLowerCase();
  const expected = requested.toLowerCase().replace(/\[1m\]$/, '').replace(/\./g, '-');
  if (/^(?:opus|sonnet|haiku)$/.test(expected)) return actual.startsWith('claude-' + expected + '-');
  const id = expected.startsWith('claude-') ? expected : 'claude-' + expected;
  return actual === id || new RegExp('^' + id.replace(/[^a-z0-9-]/g, '_') + '-\\d{8}$').test(actual);
}

function modelLabel(id) {
  const match = /^claude-(opus|sonnet|haiku)-(\d+(?:-\d+)?)(?:-\d{8})?$/i.exec(id);
  return match ? match[1][0].toUpperCase() + match[1].slice(1) + ' ' + match[2].replace('-', '.') : id;
}

function recoverClaudeWorker(candidate, source) {
  const messages = source?.messages;
  if (source?.nativeId !== candidate.nativeId || messages?.[0]?.role !== 'user' ||
      !matchesAssignment(messages[0].text, candidate.assignment)) return null;
  const from = Date.parse(candidate.since) - clockSlack;
  const through = Date.parse(candidate.at) + clockSlack;
  const within = message => Date.parse(message.createdAt) >= from && Date.parse(message.createdAt) <= through;
  if (!within(messages[0])) return null;
  const nextUser = messages.findIndex((message, index) => index > 0 && message.role === 'user');
  const replies = messages.slice(1, nextUser === -1 ? undefined : nextUser).filter(message =>
    message.role === 'assistant' && within(message) && matchesModel(message.model, candidate.requestedModel));
  const report = replies.at(-1);
  if (!report) return null;
  const row = { id: candidate.id, provider: 'claude', title: titleFor(messages[0].text, candidate.purpose),
    model: modelLabel(report.model), modelId: report.model, status: 'completed', startedAt: messages[0].createdAt,
    updatedAt: report.createdAt };
  return { ...row, messages: [messages[0], ...replies.slice(-24)].map((message, index) =>
    ({ id: candidate.id + '-' + index, role: message.role, text: message.text.slice(0, 32_000), createdAt: message.createdAt })) };
}

module.exports = { claudeWorkerCandidates, recoverClaudeWorker };
