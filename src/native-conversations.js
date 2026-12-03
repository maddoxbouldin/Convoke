'use strict';

const { createHash } = require('node:crypto');

const nativeProviders = new Set(['codex', 'claude', 'copilot-cli', 'gemini-cli', 'aider-cli']);
const nativeLabels = {
  codex: 'Codex', claude: 'Claude Code', 'copilot-cli': 'GitHub Copilot CLI', 'gemini-cli': 'Gemini CLI', 'aider-cli': 'Aider',
};
const nativeToolResult = '[Convoke tool result]';
const nativeIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const digest = text => createHash('sha256').update(text).digest('hex');

function localNativeMessage(message, runs, sessionId) {
  if (!message.createdAt || message.role !== 'user') return false;
  const fingerprint = digest(message.text.trim());
  const timestamp = Date.parse(message.createdAt);
  return runs.some(run => {
    if (run.inherited || run.nativeSession?.id !== sessionId) return false;
    if (message.itemId === run.id) return true;
    const start = Date.parse(run.createdAt);
    const end = Date.parse(run.finishedAt ?? run.createdAt);
    if (timestamp < start - 1500 || timestamp > end + 1500) return false;
    return run.nativeSession.inputHash === fingerprint || run.nativeSession.steerHashes?.includes(fingerprint);
  });
}

function externalMessages(chat, providerId, sessionId, messages) {
  const existing = new Set(chat.messages.filter(message => message.nativeSource?.id === sessionId)
    .map(message => message.nativeSource.key));
  const found = [];
  let localTurn = true;
  const occurrences = new Map();
  for (const message of messages) {
    if (localTurn && message.role === 'user' && message.text.startsWith(nativeToolResult + '\n')) continue;
    if (message.role === 'user') localTurn = localNativeMessage(message, chat.runs, sessionId);
    if (localTurn) continue;
    const base = message.itemId || digest(JSON.stringify([message.role, message.createdAt, message.text]));
    const count = occurrences.get(base) ?? 0;
    occurrences.set(base, count + 1);
    const key = count ? base + ':' + count : base;
    if (existing.has(key)) continue;
    existing.add(key);
    found.push({ ...message, nativeSource: { providerId, id: sessionId, key,
      ...(message.itemId && { itemId: message.itemId }) } });
  }
  return found;
}

module.exports = { nativeProviders, nativeLabels, nativeToolResult, nativeIdPattern, digest, externalMessages };
