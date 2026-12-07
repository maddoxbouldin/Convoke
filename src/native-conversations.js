'use strict';

const { createHash } = require('node:crypto');
const { allRuns } = require('./message-versions');

const nativeProviders = new Set(['codex', 'claude', 'copilot-cli', 'gemini-cli', 'aider-cli']);
const nativeLabels = {
  codex: 'Codex', claude: 'Claude Code', 'copilot-cli': 'GitHub Copilot CLI', 'gemini-cli': 'Gemini CLI', 'aider-cli': 'Aider',
};
const nativeToolResult = '[Convoke tool result]';
const nativeIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const digest = text => createHash('sha256').update(text).digest('hex');

const codexContextPrefix = /^(?:# AGENTS\.md instructions(?: for [^\r\n]+)?[ \t]*\r?\n\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>|<(environment_context|user_instructions|external_codex_apps_open_page)>[\s\S]*?<\/\1>)(?=\s|$)/;
const codexPluginPrefix = /^<recommended_plugins>\s+Here is a list of plugins that are available but not installed\.(?:\s[\s\S]*?)?<\/recommended_plugins>(?=\s|$)/;

function isCodexPluginContext(text) {
  return typeof text === 'string' && codexPluginPrefix.test(text.trimStart());
}

// Codex logs its runtime envelopes with the user role, even when no user typed them.
function stripCodexContext(text) {
  let rest = text.trimStart();
  let match = codexContextPrefix.exec(rest) || codexPluginPrefix.exec(rest);
  if (!match) return text;
  do {
    rest = rest.slice(match[0].length).trimStart();
    match = codexContextPrefix.exec(rest) || codexPluginPrefix.exec(rest);
  } while (match);
  return rest.trimEnd();
}

function localNativeMessage(message, runs) {
  if (!message.createdAt || message.role !== 'user') return false;
  const fingerprint = digest(message.text.trim());
  const timestamp = Date.parse(message.createdAt);
  return runs.some(run => {
    if (message.itemId === run.id) return true;
    const start = Date.parse(run.createdAt);
    const end = Date.parse(run.finishedAt ?? run.createdAt);
    if (timestamp < start - 1500 || timestamp > end + 1500) return false;
    return run.nativeSession.inputHash === fingerprint || run.nativeSession.steerHashes?.includes(fingerprint);
  });
}

function externalMessages(chat, providerId, sessionId, messages) {
  // An unsent edit can reuse the thread, so the provider may contain a turn
  // that belongs to a saved edition rather than the one currently selected.
  const runs = [...allRuns(chat)].filter(run => !run.inherited && run.nativeSession?.id === sessionId);
  const existing = new Set(chat.messages.filter(message => message.nativeSource?.id === sessionId)
    .map(message => message.nativeSource.key));
  const found = [];
  let localTurn = true;
  const occurrences = new Map();
  for (const { nativeKey, explicitUserText, ...message } of messages) {
    if (localTurn && message.role === 'user' && message.text.startsWith(nativeToolResult + '\n')) continue;
    if (message.role === 'user') localTurn = localNativeMessage(message, runs);
    if (localTurn) continue;
    const base = message.itemId || nativeKey || digest(JSON.stringify([message.role, message.createdAt, message.text]));
    const count = occurrences.get(base) ?? 0;
    occurrences.set(base, count + 1);
    const key = count ? base + ':' + count : base;
    if (existing.has(key)) continue;
    existing.add(key);
    found.push({ ...message, nativeSource: { providerId, id: sessionId, key,
      ...(message.itemId && { itemId: message.itemId }), ...(explicitUserText && { explicitUserText }) } });
  }
  return found;
}

function reconcileNativeMessages(existing, added, { messageVersions = [], sessionId } = {}) {
  const editionIds = new Set();
  for (const { after, editions } of messageVersions) {
    editionIds.add(after);
    for (const edition of editions) editionIds.add(edition.messageId);
  }

  const rows = existing.concat(added);
  const timestamp = value => typeof value === 'string' ? Date.parse(value) : NaN;
  const ordered = [];
  const segment = [];
  let localTime = -Infinity;

  function appendSegment() {
    segment.sort((a, b) => a.time - b.time || a.start - b.start);
    for (const { start, end } of segment) {
      for (let index = start; index < end; index++) ordered.push(rows[index]);
    }
    segment.length = 0;
    localTime = -Infinity;
  }

  for (let start = 0; start < rows.length;) {
    const row = rows[start];
    const time = timestamp(row.createdAt);
    let dated = Number.isFinite(time);
    let end = start + 1;
    // Keep a Convoke run together, including steering messages and its response.
    while (row.runId && rows[end]?.runId === row.runId) {
      dated &&= Number.isFinite(timestamp(rows[end].createdAt));
      end++;
    }
    if (!dated) {
      appendSegment();
      for (let index = start; index < end; index++) ordered.push(rows[index]);
    } else {
      const movable = !row.runId && row.nativeSource && (!sessionId || row.nativeSource.id === sessionId) && !editionIds.has(row.id);
      // Edition anchors and local rows retain their relative order even with inconsistent dates.
      if (!movable) localTime = Math.max(localTime, time);
      segment.push({ start, end, time: movable ? time : localTime });
    }
    start = end;
  }
  appendSegment();
  return !added.length && ordered.every((message, index) => message === existing[index]) ? existing : ordered;
}

module.exports = {
  nativeProviders, nativeLabels, nativeToolResult, nativeIdPattern, digest, externalMessages,
  reconcileNativeMessages, stripCodexContext, isCodexPluginContext,
};
