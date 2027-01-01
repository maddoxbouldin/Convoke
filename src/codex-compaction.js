'use strict';

// Codex leaves context-compaction requests out of a thread's token total. Its
// own log records what each one used, so they are read from there.
const fs = require('node:fs');
const readline = require('node:readline');

const fields = { input_tokens: 'inputTokens', cached_input_tokens: 'cachedInputTokens',
  cache_write_input_tokens: 'cacheCreationInputTokens', output_tokens: 'outputTokens',
  reasoning_output_tokens: 'reasoningTokens', total_tokens: 'totalTokens' };

// Each compaction request in a thread's log: when it ran, its turn and usage.
async function readCompactions(file, threadId) {
  await fs.promises.access(file);
  const found = new Map();
  const input = fs.createReadStream(file, 'utf8');
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (!line.includes('"compaction_response_id"')) continue;
    let row;
    // The line being written may be only half there.
    try { row = JSON.parse(line); } catch { continue; }
    const record = row.type === 'compacted' && row.payload?.latest_token_usage_record;
    if (!record || record.response_id !== row.payload.compaction_response_id) continue;
    // A forked thread starts with its parent's history.
    if (threadId && record.thread_id !== threadId) continue;
    const usage = {};
    for (const [field, key] of Object.entries(fields)) {
      if (Number.isFinite(record.usage?.[field])) usage[key] = record.usage[field];
    }
    found.set(record.response_id, { at: row.timestamp, turnId: record.turn_id, usage });
  }
  return [...found.values()];
}

module.exports = { readCompactions };