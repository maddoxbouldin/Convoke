'use strict';

const { splitSuggestion } = require('../reply-suggestion');

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { nativeIdPattern } = require('../native-conversations');

async function readCopilotHistory({ id, home: reportedHome }, { openHistory, records }) {
  if (typeof id !== 'string' || !nativeIdPattern.test(id)) return null;
  if (reportedHome && !path.isAbsolute(reportedHome)) return null;
  const home = await fs.realpath(reportedHome || process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot')).catch(() => null);
  if (!home) return null;
  const file = path.join(home, 'session-state', id, 'events.jsonl');
  const opened = await openHistory(file, home).catch(() => null);
  if (!opened) return null;
  const { handle, stat } = opened;
  const seen = new Set();
  const messages = [];
  let cwd, started = false, visibleTurn = false, bytes = 0;
  try {
    for await (const event of records(handle, { end: stat.size })) {
      if (event.agentId || event.ephemeral || !event.data) continue;
      const data = event.data;
      if (event.type === 'session.start') {
        if (data.sessionId !== id || started) return null;
        started = true;
        if (typeof data.context?.cwd === 'string' && path.isAbsolute(data.context.cwd)) cwd = data.context.cwd;
        continue;
      }
      if (!started) return null;
      const user = event.type === 'user.message';
      if (user) visibleTurn = (!data.source || data.source === 'user') && !data.isAutopilotContinuation;
      if (!visibleTurn || !user && (event.type !== 'assistant.message' || data.toolRequests?.length ||
          data.phase && !['final_answer', 'response', 'final'].includes(data.phase))) continue;
      const text = typeof data.content === 'string' && data.content.trim();
      const itemId = (user && data.clientTurnId) || data.messageId || event.id;
      if (!text || typeof itemId !== 'string' || !itemId || itemId.length > 300 || seen.has(itemId)) continue;
      const timestamp = Date.parse(event.timestamp);
      if (!Number.isFinite(timestamp)) continue;
      const size = Buffer.byteLength(text);
      if (size > 256 * 1024 || (bytes += size) > 4 * 1024 * 1024 || messages.length >= 50000) return null;
      seen.add(itemId);
      messages.push({ itemId, role: user ? 'user' : 'assistant',
        ...(user ? { text } : splitSuggestion(text)), createdAt: new Date(timestamp).toISOString(),
        ...(!user && typeof data.model === 'string' && { model: data.model.slice(0, 300) }) });
    }
  } finally { await handle.close(); }
  return started ? { nativeId: id, home, cwd, messages } : null;
}

module.exports = { readCopilotHistory };
