'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { StringDecoder } = require('node:string_decoder');
const { createZstdDecompress } = require('node:zlib');
const { Worker } = require('node:worker_threads');
const { digest, stripCodexContext, isCodexPluginContext } = require('./native-conversations');

const sources = {
  codex: { homeEnv: 'CODEX_HOME', roots: [['sessions', 3], ['archived_sessions', 0]], records: /"type"\s*:\s*"(?:session_meta|turn_context|task_started|task_complete|turn_started|turn_complete|turn_aborted|message|user_message|agent_message|UserMessage)"/ },
  claude: { homeEnv: 'CLAUDE_CONFIG_DIR', roots: [['projects', 1]], records: /"type"\s*:\s*"(?:user|assistant|custom-title|ai-title|summary)"/ },
};
const uuidPattern = '[a-f\\d]{8}(?:-[a-f\\d]{4}){3}-[a-f\\d]{12}';
const nativeIdPattern = new RegExp('^' + uuidPattern + '$', 'i');
const filenameIdPattern = new RegExp('(?:^|-)(' + uuidPattern + ')\\.jsonl(?:\\.zst)?$', 'i');
// Paginated Codex sessions rotate from <thread>.jsonl to <thread>_<segment>.jsonl.
const codexFilenamePattern = new RegExp('(?:^|-)(' + uuidPattern + ')(?:_(' + uuidPattern + '))?\\.jsonl(?:\\.zst)?$', 'i');
const importIdPattern = /^[a-f\d]{64}$/;
const claudeAgentIdPattern = /^[a-z\d][a-z\d_-]{0,127}$/i;
const codexGeneratedUserKind = /^(?:agents_md|environments|additional_content|plugins)\./;
const maxSelection = 100;
const maxMessageBytes = 256 * 1024;
const maxTranscriptBytes = 4 * 1024 * 1024;
const maxBatchBytes = 8 * 1024 * 1024;
const maxRecord = 8 * 1024 * 1024;
const headSize = 512 * 1024;
const tailSize = 256 * 1024;

function date(value) {
  const time = typeof value === 'string' && Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function compact(value, length) {
  if (typeof value !== 'string') return '';
  const line = value.replace(/\s+/g, ' ').trim();
  return line.length > length ? line.slice(0, length - 1).trimEnd() + '…' : line;
}

function recordedModel(value) {
  return typeof value === 'string' && value.length <= 300 && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() || undefined : undefined;
}

function recordedEffort(value) {
  const mode = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[a-z0-9_-]{1,48}$/.test(mode) ? mode : undefined;
}

function idFor(providerId, nativeId) {
  return createHash('sha256').update(providerId + ':' + nativeId.toLowerCase()).digest('hex');
}

function projectIdFor(providerId, nativeId) {
  return createHash('sha256').update(JSON.stringify([providerId, 'project', nativeId])).digest('hex');
}

function historyVersion(file, stat) {
  return createHash('sha256').update(JSON.stringify([file, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs])).digest('hex');
}

function isInside(root, file) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function directoryEntries(directory) {
  try { return await fs.readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function compressedHistory(file) {
  return file.endsWith('.jsonl.zst');
}

function historyFile(providerId, file) {
  return file.endsWith('.jsonl') || providerId === 'codex' && compressedHistory(file);
}

async function collectFiles(directory, depth, files, matches, budget) {
  if (budget && budget.remaining <= 0) return;
  const entries = budget ? await fs.opendir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  }) : await directoryEntries(directory);
  for await (const entry of entries) {
    if (budget && budget.remaining-- <= 0) break;
    const file = path.join(directory, entry.name);
    if (depth > 0 && entry.isDirectory()) await collectFiles(file, depth - 1, files, matches, budget);
    if (entry.isFile() && matches(entry.name)) files.push(file);
  }
}

async function openHistory(file, home) {
  const before = await fs.lstat(file);
  if (!before.isFile()) return null;
  const resolved = await fs.realpath(file);
  if (path.relative(file, resolved) !== '' || !isInside(home, resolved)) return null;
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (stat.isFile() && stat.ino === before.ino && stat.dev === before.dev) return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
  return null;
}

// Read only the range requested by the caller. Oversized lines in native logs
// are often embedded media or tool output. Keep memory bounded and resume on the next line.
async function* fileChunks(handle, start, end) {
  for (let offset = start; offset < end;) {
    const buffer = Buffer.allocUnsafe(Math.min(end - offset, 128 * 1024));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) return;
    offset += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

function decodeZstd(chunks) {
  const input = Readable.from(chunks, { objectMode: false });
  const output = createZstdDecompress({ chunkSize: 128 * 1024 });
  input.on('error', error => output.destroy(error));
  output.once('close', () => input.destroy());
  return input.pipe(output);
}

async function* records(handle, { start = 0, end, tail = false, complete = true, matcher,
  compressed = false, skipLines = 0, limit = Infinity, onTruncate, onOversizedLine }) {
  const raw = fileChunks(handle, start, end);
  const chunks = compressed ? decodeZstd(raw) : raw;
  const decoder = new StringDecoder('utf8');
  let partial = '';
  let discard = tail;
  function parse(line) {
    if (!line || matcher && !matcher.test(line)) return undefined;
    try { return JSON.parse(line); } catch { return undefined; }
  }
  for await (const chunk of chunks) {
    if (!limit) { complete = false; onTruncate?.(); break; }
    let bytes = chunk.subarray(0, limit);
    const truncated = bytes.length < chunk.length;
    if (truncated) { complete = false; onTruncate?.(); }
    limit -= bytes.length;
    // Native sub-agent boundaries count physical JSONL records, including oversized or unrecognized entries.
    if (skipLines) {
      let offset = 0;
      while (skipLines && offset < bytes.length) {
        const newline = bytes.indexOf(10, offset);
        if (newline < 0) { offset = bytes.length; break; }
        offset = newline + 1;
        skipLines--;
      }
      bytes = bytes.subarray(offset);
    }
    const lines = decoder.write(bytes).split('\n');
    for (const line of lines.slice(0, -1)) {
      if (!discard) {
        if (partial.length + line.length > maxRecord) onOversizedLine?.();
        else {
          const record = parse(partial + line);
          if (record) yield record;
        }
      }
      discard = false;
      partial = '';
    }
    const last = lines.at(-1);
    if (!discard && partial.length + last.length > maxRecord) {
      onOversizedLine?.();
      discard = true;
      partial = '';
    } else if (!discard) partial += last;
    if (truncated) break;
  }
  if (complete && !discard) {
    const record = parse(partial + decoder.end());
    if (record) yield record;
  }
}

function blockText(content, types) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.filter(block => types.includes(block?.type) && typeof block.text === 'string')
    .map(block => block.text).join('\n\n').trim();
}

function codexUserContent(item) {
  const { content } = item;
  const types = ['input_text', 'text'];
  const rawText = blockText(content, types);
  if (!Array.isArray(content)) return { text: stripCodexContext(rawText), rawText };
  const kinds = item.internal_chat_message_metadata_passthrough?.content_item_kinds;
  const classified = Array.isArray(kinds) && kinds.length === content.length;
  // Older Codex builds emitted an unwrapped AGENTS.md block alongside a separate environment block.
  const hasEnvironment = content.some(block => typeof block?.text === 'string' && block.text.trimStart().startsWith('<environment_context>'));
  let explicitUserText = false;
  const blocks = [];
  for (const [index, block] of content.entries()) {
    if (!types.includes(block?.type) || typeof block.text !== 'string') continue;
    const kind = classified ? kinds[index] : undefined;
    if (typeof kind === 'string' && kind.startsWith('user.')) {
      explicitUserText ||= stripCodexContext(block.text) !== block.text;
      blocks.push(block.text);
      continue;
    }
    if (codexGeneratedUserKind.test(kind) ||
      hasEnvironment && /^# AGENTS\.md instructions for (?:\/|[a-zA-Z]:[\\/]|\\\\)/.test(block.text.trimStart()) &&
      stripCodexContext(block.text) === block.text) continue;
    const text = stripCodexContext(block.text);
    if (text.trim() && !/^Message Type: (?:NEW_TASK|MESSAGE|FINAL_ANSWER)\b/.test(text.trimStart())) blocks.push(text);
  }
  return { text: blocks.join('\n\n').trim(), rawText, explicitUserText };
}

const { splitSuggestion } = require('./reply-suggestion');

function codexMessage(record, includeCommentary = false) {
  const item = record.payload;
  if (record.type === 'response_item' && item?.type === 'message') {
    const { role, content, phase } = item;
    if (role !== 'user' && (role !== 'assistant' || phase === 'commentary' && !includeCommentary)) return undefined;
    const { text, rawText, explicitUserText } = role === 'user' ? codexUserContent(item)
      : { text: blockText(content, ['output_text', 'text']) };
    if (!text) return undefined;
    return { role, text, createdAt: date(record.timestamp), itemId: item.id,
      ...(rawText && rawText !== text && { rawText }), ...(explicitUserText && { explicitUserText }) };
  }
  if (record.type === 'event_msg' && ['user_message', 'agent_message'].includes(item?.type) &&
      (item.phase !== 'commentary' || includeCommentary)) {
    const role = item.type === 'user_message' ? 'user' : 'assistant';
    const rawText = blockText(item.message, ['text']);
    const text = role === 'user' ? stripCodexContext(rawText) : rawText;
    if (text) return { role, text, createdAt: date(record.timestamp), fallback: true,
      ...(rawText !== text && { rawText }) };
  }
}

// The completed UI item carries the user's text separately from embedded image
// bytes. It can survive the record size limit even when the raw response item cannot.
function codexCompletedUser(record, nativeId) {
  const event = record.payload;
  if (record.type !== 'event_msg' || event?.type !== 'item_completed' || event.item?.type !== 'UserMessage' ||
    event.thread_id && event.thread_id !== nativeId) return undefined;
  const text = blockText(event.item.content, ['text']);
  if (text) return { role: 'user', text, itemId: event.item.id, createdAt: date(record.timestamp),
    ...(stripCodexContext(text) !== text && { explicitUserText: true }) };
}

// Codex installs this synthetic user block at the fork boundary. Earlier items can
// belong to the parent, and subsequent blocks in the same record can be user input.
function sideBoundary(record) {
  const item = record.payload;
  const boundary = text => typeof text === 'string' && /^Side conversation boundary\.\r?\n\s*Everything before this boundary\b/.test(text);
  if (record.type === 'event_msg' && item?.type === 'user_message' && boundary(item.message)) return { record: null };
  if (record.type !== 'response_item' || item?.type !== 'message' || item.role !== 'user') return null;
  if (typeof item.content === 'string') return boundary(item.content) ? { record: null } : null;
  if (!Array.isArray(item.content)) return null;
  const metadata = item.internal_chat_message_metadata_passthrough;
  const kinds = metadata?.content_item_kinds;
  const end = item.content.findLastIndex((block, i) => !kinds?.[i]?.startsWith?.('user.') && boundary(block?.text));
  if (end < 0) return null;
  const content = item.content.slice(end + 1);
  return { record: content.length ? { ...record, payload: { ...item, content,
    ...(Array.isArray(kinds) && { internal_chat_message_metadata_passthrough: { ...metadata, content_item_kinds: kinds.slice(end + 1) } }) } } : null };
}

function claudeMessage(record, sidechain = false) {
  if (record.type !== 'user' && record.type !== 'assistant' || Boolean(record.isSidechain) !== sidechain || record.isMeta ||
    record.isCompactSummary || record.isVisibleInTranscriptOnly || record.isSynthetic || record.toolUseResult ||
    record.sourceToolAssistantUUID || record.message?.role !== record.type) return undefined;
  const text = blockText(record.message.content, ['text']);
  // A worker can use tools without writing a visible reply. Its model is still recorded.
  if (!text && !(sidechain && record.type === 'assistant') ||
      record.type === 'user' && /^(?:<local-command-(?:caveat|stdout|stderr)>|<command-name>)/.test(text)) return undefined;
  const message = { role: record.type, text, createdAt: date(record.timestamp), itemId: record.uuid };
  if (record.type === 'assistant') {
    const model = recordedModel(record.message.model);
    message.apiError = record.isApiErrorMessage === true || model === '<synthetic>';
    if (model && !message.apiError) {
      message.model = model;
      message.reasoningMode = recordedEffort(record.perTurnEffort) ?? recordedEffort(record.effort);
    }
  }
  return message;
}

async function claudeAgentAssignments(file, home, parentId) {
  const opened = await openHistory(file, home);
  if (!opened) return null;
  const assignments = new Map();
  const parentMessages = new Set();
  try {
    for await (const row of records(opened.handle, { end: opened.stat.size, matcher: sources.claude.records })) {
      if (typeof row.sessionId !== 'string' || row.sessionId.toLowerCase() !== parentId || row.isSidechain ||
          row.type !== row.message?.role) continue;
      if (typeof row.uuid === 'string' && nativeIdPattern.test(row.uuid)) parentMessages.add(row.uuid);
      if (row.isMeta || row.isSynthetic || !Array.isArray(row.message?.content)) continue;
      for (const block of row.message.content) {
        if (row.type === 'assistant' && block?.type === 'tool_use' && ['Agent', 'Task'].includes(block.name) &&
            typeof block.id === 'string' && typeof block.input?.prompt === 'string' && block.input.prompt.trim()) {
          assignments.set(block.id, { promptHash: digest(block.input.prompt.trim()), label: compact(block.input.description, 120) });
        } else if (row.type === 'user' && block?.type === 'tool_result' && row.message.content.length === 1) {
          const assignment = assignments.get(block.tool_use_id);
          const receipt = row.toolUseResult;
          if (assignment && typeof receipt?.agentId === 'string' && claudeAgentIdPattern.test(receipt.agentId)) {
            assignment.agentId = receipt.agentId;
            if (block.is_error || receipt.status === 'failed') assignment.status = 'failed';
            else if (receipt.status === 'completed') assignment.status = 'completed';
          }
        }
      }
    }
  } finally { await opened.handle.close(); }
  return { assignments: [...assignments.values()], parentMessages };
}

async function claudeAgentTranscript(file, home, parentId, id, parent, includeMessages) {
  const opened = await openHistory(file, home);
  if (!opened) return null;
  const messages = [];
  const seen = new Set();
  let bytes = 0;
  let assignment, model, updatedAt;
  const confirmed = parent.assignments.filter(item => item.agentId === id);
  const candidates = confirmed.length ? confirmed : parent.assignments.filter(item => !item.agentId);
  try {
    for await (const row of records(opened.handle, { end: opened.stat.size, matcher: sources.claude.records })) {
      if (row.isSidechain !== true || typeof row.sessionId !== 'string' || row.sessionId.toLowerCase() !== parentId ||
          row.agentId !== id || parent.parentMessages.has(row.uuid)) continue;
      const message = claudeMessage(row, true);
      if (!message || message.apiError) continue;
      if (!assignment) {
        if (message.role !== 'user') continue;
        // Forked agent transcripts may begin with the lead's prior conversation.
        // Only the recorded Agent/Task assignment starts the child's visible history.
        const hash = digest(message.text);
        const matches = candidates.filter(item => item.promptHash === hash);
        assignment = matches.length === 1 && matches[0];
        if (!assignment) continue;
      }
      if (message.model) model = message.model;
      if (message.createdAt) updatedAt = message.createdAt;
      if (!includeMessages || !message.text) continue;
      const messageId = typeof message.itemId === 'string' && nativeIdPattern.test(message.itemId) ? message.itemId :
        digest(JSON.stringify([id, message.role, message.createdAt, message.text]));
      if (seen.has(messageId)) continue;
      const size = Buffer.byteLength(message.text);
      if (size > maxMessageBytes) continue;
      bytes += size;
      while (messages.length && (bytes > maxTranscriptBytes || messages.length >= 200)) {
        const removed = messages.shift();
        bytes -= Buffer.byteLength(removed.text);
        seen.delete(removed.id);
      }
      seen.add(messageId);
      messages.push({ id: messageId, role: message.role, text: message.text,
        ...(message.createdAt && { createdAt: message.createdAt }), ...(message.model && { model: message.model }) });
    }
  } finally { await opened.handle.close(); }
  return assignment ? { id, provider: 'claude', label: assignment.label || 'Claude sub-agent', status: assignment.status || 'idle',
    ...(model && { model }), ...(updatedAt && { updatedAt }), ...(includeMessages && { messages }) } : null;
}

function claudeTitle(record) {
  if (record.type === 'custom-title') return { custom: compact(record.customTitle, 120) };
  if (record.type === 'ai-title' || record.type === 'summary') return { generated: compact(record.aiTitle || record.summary, 120) };
}

async function codexIndex(home) {
  const index = new Map();
  const opened = await openHistory(path.join(home, 'session_index.jsonl'), home).catch(() => null);
  if (!opened) return index;
  const { handle, stat } = opened;
  try {
    for await (const row of records(handle, { end: stat.size })) {
      if (typeof row.id === 'string' && nativeIdPattern.test(row.id)) index.set(row.id.toLowerCase(), row);
    }
    return index;
  } finally { await handle.close(); }
}

function absoluteDirectory(value) {
  if (typeof value !== 'string' || value.includes('\0') || !path.isAbsolute(value)) return undefined;
  if (process.platform === 'win32') {
    // Codex can record the same path with or without the Windows extended-length prefix.
    value = value.replaceAll('/', '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
  }
  return path.resolve(value);
}

function pathKey(directory) {
  return process.platform === 'win32' ? directory.toLowerCase() : directory;
}

async function readCodexState(home, read, filenamePattern = /^state_\d+\.sqlite$/) {
  const entries = await directoryEntries(home).catch(() => []);
  const files = entries.filter(entry => entry.isFile() && filenamePattern.test(entry.name))
    .sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
  for (const file of files) {
    const filename = path.join(home, file.name);
    let db;
    try {
      const resolved = await fs.realpath(filename);
      if (path.relative(filename, resolved) !== '' || !isInside(home, resolved)) continue;
      const { DatabaseSync } = require('node:sqlite');
      db = new DatabaseSync(resolved, { readOnly: true });
      db.exec('BEGIN');
      const result = read(db);
      db.exec('COMMIT');
      return result;
    } catch {
      // Older Codex state databases may not have the requested tables or columns.
    } finally { db?.close(); }
  }
  return null;
}

async function readCodexTitles(home, ids) {
  if (!ids.length) return new Map();
  return await readCodexState(home, db => {
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(column => column.name));
    const fields = ['name', 'title', 'first_user_message'].filter(key => columns.has(key));
    const titles = new Map();
    if (!fields.length) return titles;
    const rows = db.prepare('SELECT id, ' + fields.map(key => 'substr(' + key + ', 1, 512) AS ' + key).join(', ') +
      ' FROM threads WHERE id IN (SELECT value FROM json_each(?))').iterate(JSON.stringify(ids));
    for (const row of rows) {
      const title = fields.map(key => compact(row[key], 120)).find(Boolean);
      if (title) titles.set(row.id.toLowerCase(), title);
    }
    return titles;
  }) ?? new Map();
}

async function codexLinkedState(home) {
  return await readCodexState(home, db => {
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(column => column.name));
    const fields = ['rollout_path', 'attached_thread_parent_id'].filter(key => columns.has(key));
    const rows = new Map();
    if (!fields.length) return rows;
    for (const row of db.prepare('SELECT id, ' + fields.join(', ') + ' FROM threads').iterate()) {
      if (typeof row.id !== 'string') continue;
      const file = absoluteDirectory(row.rollout_path);
      const allowed = file && historyFile('codex', file) && sources.codex.roots.some(([dir]) => isInside(path.join(home, dir), file));
      rows.set(row.id.toLowerCase(), { file: allowed ? file : undefined,
        attached: nativeIdPattern.test(row.attached_thread_parent_id || '') && row.attached_thread_parent_id.toLowerCase() !== row.id.toLowerCase() });
    }
    return rows;
  }) ?? new Map();
}

async function codexAttachments(home) {
  const rows = await readCodexState(home, db => {
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(column => column.name));
    const fields = ['id', 'attached_thread_parent_id', ...['title', 'name', 'updated_at_ms', 'updated_at', 'rollout_path'].filter(key => columns.has(key))];
    return db.prepare('SELECT ' + fields.join(', ') + ' FROM threads WHERE attached_thread_parent_id IS NOT NULL').all();
  });
  const attachments = new Map();
  for (const { id, attached_thread_parent_id: parent, title, name, updated_at_ms, updated_at, rollout_path } of rows ?? []) {
    if (typeof id !== 'string' || !nativeIdPattern.test(id) ||
        typeof parent !== 'string' || !nativeIdPattern.test(parent) || id.toLowerCase() === parent.toLowerCase()) continue;
    const millis = updated_at_ms ?? (typeof updated_at === 'number' ? updated_at * 1000 : undefined);
    const updatedAt = Number.isFinite(millis) && Math.abs(millis) <= 8.64e15 ? new Date(millis).toISOString() : date(updated_at);
    attachments.set(id.toLowerCase(), { parentId: parent.toLowerCase(), title: compact(name, 120) || title,
      updatedAt, rolloutPath: absoluteDirectory(rollout_path) });
  }
  return attachments;
}

function codexWorkerStatus(status) {
  switch (status) {
    case 'inProgress': case 'in_progress': case 'running': return 'running';
    case 'completed': return 'completed';
    case 'failed': case 'errored': return 'failed';
    case 'interrupted': case 'aborted': case 'cancelled': case 'canceled': return 'cancelled';
  }
}

function codexTimestamp(value, seconds = false) {
  if (!Number.isFinite(value)) return date(value);
  const time = new Date(value * (seconds ? 1000 : 1));
  return Number.isFinite(time.getTime()) ? time.toISOString() : undefined;
}

async function codexSpawnRows(home, parentId, importId, workerId) {
  return await readCodexState(home, db => {
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(column => column.name));
    const fields = ['agent_nickname', 'agent_path', 'model', 'reasoning_effort', 'created_at_ms',
      'created_at', 'updated_at_ms', 'updated_at', 'rollout_path'].filter(field => columns.has(field));
    const where = [];
    const params = [];
    if (parentId) { where.push('edge.parent_thread_id = ?'); params.push(parentId); }
    if (workerId) { where.push('edge.child_thread_id = ?'); params.push(workerId); }
    const rows = db.prepare('SELECT edge.child_thread_id AS id, edge.parent_thread_id, edge.status' +
      fields.map(field => ', thread.' + field).join('') +
      ' FROM thread_spawn_edges AS edge LEFT JOIN threads AS thread ON thread.id = edge.child_thread_id' +
      (where.length ? ' WHERE ' + where.join(' AND ') : '')).all(...params);
    return rows.filter(row => typeof row.id === 'string' && nativeIdPattern.test(row.id) &&
      typeof row.parent_thread_id === 'string' && nativeIdPattern.test(row.parent_thread_id) &&
      row.id.toLowerCase() !== row.parent_thread_id.toLowerCase() &&
      (!importId || idFor('codex', row.parent_thread_id) === importId));
  }) ?? [];
}

function codexProjectedWorkerMessages(db, id, firstOrdinal) {
  const rows = db.prepare(`SELECT item_id, item_json, created_at_ms FROM thread_items
    WHERE thread_id = ? AND rollout_ordinal >= ? AND item_type IN ('userMessage', 'agentMessage') AND length(CAST(item_json AS BLOB)) <= ?
    ORDER BY rollout_ordinal DESC LIMIT 200`).iterate(id, firstOrdinal, maxRecord);
  const messages = [];
  let bytes = 0;
  for (const row of rows) {
    let item;
    try { item = JSON.parse(row.item_json); } catch { continue; }
    if (item?.type !== 'userMessage' && item?.type !== 'agentMessage') continue;
    const user = item.type === 'userMessage';
    const message = codexMessage({ type: 'response_item', payload: { type: 'message', role: user ? 'user' : 'assistant',
      phase: item.phase, content: user ? item.content : item.text,
      internal_chat_message_metadata_passthrough: item.internal_chat_message_metadata_passthrough } }, true);
    if (!message) continue;
    const size = Buffer.byteLength(message.text);
    if (size > maxMessageBytes) continue;
    if (bytes + size > maxTranscriptBytes) break;
    bytes += size;
    messages.push({ id: row.item_id, role: message.role, text: message.text, createdAt: codexTimestamp(row.created_at_ms) });
  }
  return messages.reverse();
}

async function codexProjectedWorkers(home, rows) {
  return await readCodexState(home, db => {
    const hasOffsets = db.prepare('PRAGMA table_info(thread_history_projection_state)').all()
      .some(column => column.name === 'next_rollout_byte_offset');
    const latestTurn = db.prepare('SELECT status, started_at, completed_at, rollout_ordinal FROM thread_turns' +
      ' WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1');
    const projection = hasOffsets && db.prepare('SELECT next_rollout_byte_offset FROM thread_history_projection_state WHERE thread_id = ?');
    const results = new Map();
    for (const { id } of rows) {
      const turn = latestTurn.get(id);
      if (!turn) continue;
      results.set(id, { status: codexWorkerStatus(turn.status), ordinal: turn.rollout_ordinal,
        updatedAt: codexTimestamp(turn.completed_at ?? turn.started_at, true),
        byteOffset: projection && projection.get(id)?.next_rollout_byte_offset });
    }
    return results;
  }, /^thread_history_\d+\.sqlite$/) ?? new Map();
}

function codexWorkerRolloutStatus(record) {
  if (record.type !== 'event_msg') return undefined;
  switch (record.payload?.type) {
    case 'task_started': case 'turn_started': return 'running';
    case 'task_complete': case 'turn_complete': return 'completed';
    case 'task_failed': case 'turn_failed': return 'failed';
    case 'task_aborted': case 'turn_aborted': return 'cancelled';
  }
}

const codexWorkerRolloutRecords = /"type"\s*:\s*"(?:session_meta|task_started|task_complete|task_aborted|task_failed|turn_started|turn_complete|turn_aborted|turn_failed|message|user_message|agent_message)"/;

async function codexWorkerRollout(home, file, id, parentId, includeMessages, cache, projected) {
  const permitted = file && historyFile('codex', file) && sources.codex.roots.some(([dir]) => isInside(path.join(home, dir), file));
  if (!permitted) return null;
  if (!includeMessages) {
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat) return null;
    const entry = cache.get(file);
    if (entry?.id === id && entry.parentId === parentId && entry.version === historyVersion(file, stat) &&
      (!entry.result.projectedComplete || projected?.status && projected.ordinal >= entry.result.firstOrdinal && projected.byteOffset === stat.size)) {
      return entry.result;
    }
  }
  const opened = await openHistory(file, home).catch(() => null);
  if (!opened) return null;
  const { handle, stat } = opened;
  const compressed = compressedHistory(file);
  try {
    let firstOrdinal;
    for await (const record of records(handle, { end: stat.size, compressed, limit: maxRecord + 1 })) {
      if (record.type !== 'session_meta') break;
      const meta = record.payload;
      const nativeParent = meta?.source?.subagent?.thread_spawn?.parent_thread_id || meta?.parent_thread_id;
      if (typeof meta?.id !== 'string' || meta.id.toLowerCase() !== id ||
        typeof nativeParent !== 'string' || nativeParent.toLowerCase() !== parentId.toLowerCase() ||
        !(meta?.source?.subagent?.thread_spawn || meta?.thread_source === 'subagent')) break;
      firstOrdinal = meta.subagent_history_start_ordinal ?? (meta.forked_from_id || meta.history_base ? undefined : 0);
      break;
    }
    if (!Number.isSafeInteger(firstOrdinal) || firstOrdinal < 0) return { invalid: true };
    function remember(result) {
      if (!includeMessages) {
        if (cache.size >= 512) cache.delete(cache.keys().next().value);
        cache.set(file, { id, parentId, version: historyVersion(file, stat), result });
      }
      return result;
    }
    // The projection covers this exact byte length. Its latest turn is already child-scoped.
    if (!includeMessages && !compressed && projected?.status && projected.ordinal >= firstOrdinal && projected.byteOffset === stat.size) {
      return remember({ firstOrdinal, projectedComplete: true });
    }
    const messages = [];
    const ids = new Set();
    let bytes = 0;
    let status;
    let updatedAt;
    for await (const record of records(handle, { end: stat.size, skipLines: firstOrdinal, matcher: codexWorkerRolloutRecords, compressed })) {
      if (record.type === 'session_meta' && record.payload?.id?.toLowerCase() !== id) return { invalid: true };
      const taskStatus = codexWorkerRolloutStatus(record);
      if (taskStatus) {
        status = taskStatus;
        updatedAt = date(record.timestamp);
      }
      if (!includeMessages) continue;
      const message = codexMessage(record, true);
      if (!message || message.itemId && ids.has(message.itemId)) continue;
      const size = Buffer.byteLength(message.text);
      if (size > maxMessageBytes) continue;
      bytes += size;
      while (messages.length && (bytes > maxTranscriptBytes || messages.length >= 200)) {
        const removed = messages.shift();
        ids.delete(removed.itemId);
        bytes -= Buffer.byteLength(removed.text);
      }
      if (message.itemId) ids.add(message.itemId);
      const { role, text, createdAt, itemId, fallback } = message;
      messages.push({ role, text, createdAt, itemId, fallback });
    }
    const recordedRoles = new Set(messages.filter(message => !message.fallback).map(message => message.role));
    return remember({ firstOrdinal, status, updatedAt, messages: messages.filter(message => !message.fallback || !recordedRoles.has(message.role))
      .map(({ role, text, createdAt, itemId }, index) => ({ id: itemId || id + '-' + index, role, text, createdAt })) });
  } finally { await handle.close(); }
}

async function codexProjectedSideMessages(home, id) {
  return await readCodexState(home, db => {
    const messages = [];
    let bytes = 0;
    const rows = db.prepare(`SELECT item_json, created_at_ms FROM thread_items
      WHERE thread_id = ? AND item_type IN ('userMessage', 'agentMessage') AND length(CAST(item_json AS BLOB)) <= ?
      ORDER BY rollout_ordinal`).iterate(id, maxRecord);
    for (const row of rows) {
      let item;
      try { item = JSON.parse(row.item_json); } catch { continue; }
      if (item?.type !== 'userMessage' && item?.type !== 'agentMessage') continue;
      const user = item.type === 'userMessage';
      let record = { type: 'response_item', payload: { type: 'message', role: user ? 'user' : 'assistant', phase: item.phase,
        content: user ? item.content : item.text } };
      const boundary = sideBoundary(record);
      if (boundary) {
        messages.length = 0;
        bytes = 0;
        record = boundary.record;
        if (!record) continue;
      }
      const message = codexMessage(record);
      if (!message) continue;
      const size = Buffer.byteLength(message.text);
      if (size > maxMessageBytes || (bytes += size) > maxTranscriptBytes) return [];
      const time = new Date(row.created_at_ms);
      messages.push({ role: message.role, text: message.text,
        ...(Number.isFinite(row.created_at_ms) && Number.isFinite(time.getTime()) && { createdAt: time.toISOString() }) });
    }
    return messages;
  }, /^thread_history_\d+\.sqlite$/) ?? [];
}

function codexProjectDatabase(home) {
  return readCodexState(home, db => {
    const projects = db.prepare('SELECT id, name FROM projects ORDER BY position').all();
    const roots = db.prepare('SELECT project_id, path FROM project_roots ORDER BY position').all();
    const assignments = db.prepare('SELECT id, project_id FROM threads WHERE project_id IS NOT NULL').all();
    let selections = [];
    try { selections = db.prepare('SELECT id, model, reasoning_effort FROM threads WHERE model IS NOT NULL').all(); }
    catch { /* Older state versions may omit model selection columns. */ }
    return { projects, roots, assignments, selections };
  });
}

async function codexDesktopState(home) {
  const opened = await openHistory(path.join(home, '.codex-global-state.json'), home).catch(() => null);
  if (!opened) return {};
  const { handle, stat } = opened;
  try {
    if (stat.size > maxRecord) return {};
    return JSON.parse(await handle.readFile('utf8')) || {};
  } catch { return {}; }
  finally { await handle.close(); }
}

async function codexProjects(home) {
  const [db, state] = await Promise.all([codexProjectDatabase(home), codexDesktopState(home)]);
  const projects = new Map();
  function addProject(id, name, roots = []) {
    if (typeof id !== 'string' || !id || projects.has(id)) return;
    const directories = roots.map(absoluteDirectory).filter(Boolean);
    const cwd = directories[0];
    projects.set(id, { id: projectIdFor('codex', id), name: compact(name, 120) || path.basename(cwd || '') || cwd || 'Codex project',
      cwd, directories, conversationCount: 0 });
  }

  const roots = new Map();
  for (const { project_id, path: directory } of db?.roots || []) {
    if (!roots.has(project_id)) roots.set(project_id, []);
    roots.get(project_id).push(directory);
  }
  for (const { id, name } of db?.projects || []) addProject(id, name, roots.get(id));

  const owner = state['electron-renderer-content-owner'];
  const aliases = state['app-server-project-id-by-legacy-project-id-by-host']?.[owner];
  const projectKey = id => projects.has(id) ? id : projects.has(aliases?.[id]) ? aliases[id] : id;
  for (const project of Object.values(state['local-projects'] || {})) {
    if (project && projectKey(project.id) === project.id) {
      addProject(project.id, project.name, Array.isArray(project.rootPaths) ? project.rootPaths : []);
    }
  }

  // Older desktop versions listed registered workspace roots as projects.
  if (!db) {
    const setting = name => state['electron-owner-value:' + name + ':' + owner] ?? state[name];
    const savedRoots = setting('electron-saved-workspace-roots');
    const labels = setting('electron-workspace-root-labels');
    for (const raw of Array.isArray(savedRoots) ? savedRoots : []) {
      const directory = absoluteDirectory(raw);
      if (!directory || [...projects.values()].some(project => project.directories.some(root => pathKey(root) === pathKey(directory)))) continue;
      addProject('root:' + pathKey(directory), labels?.[raw], [directory]);
    }
  }

  const assigned = new Map((db?.assignments || []).filter(({ id }) => typeof id === 'string')
    .map(({ id, project_id }) => [id.toLowerCase(), projectKey(project_id)]));
  const legacyAssignments = new Map(Object.entries(state['thread-project-assignments'] || {}).map(([id, entry]) => [id.toLowerCase(), entry]));
  const projectlessIds = state['projectless-thread-ids'];
  const projectless = new Set(Array.isArray(projectlessIds) ? projectlessIds.filter(id => typeof id === 'string').map(id => id.toLowerCase()) : []);
  const projectsWithAssignments = new Set(assigned.values());
  for (const [id, entry] of legacyAssignments) {
    if (!assigned.has(id) && !projectless.has(id) && entry?.projectKind === 'local') {
      projectsWithAssignments.add(projectKey(entry.projectId));
    }
  }
  function projectFor(source) {
    const id = source.nativeId.toLowerCase();
    if (assigned.has(id)) return projects.get(assigned.get(id));
    if (projectless.has(id)) return undefined;
    const legacy = legacyAssignments.get(id);
    if (legacy) return legacy.projectKind === 'local' ? projects.get(projectKey(legacy.projectId)) : undefined;
    const cwd = absoluteDirectory(source.cwd);
    if (!cwd) return undefined;

    const matches = new Map();
    let depth = -1;
    for (const [key, project] of projects) {
      for (const root of project.directories) {
        if (root.length < depth || !isInside(root, cwd)) continue;
        if (root.length > depth) {
          depth = root.length;
          matches.clear();
        }
        matches.set(key, project);
      }
    }
    if (matches.size < 2) return matches.values().next().value;
    // Desktop migrations can leave duplicate project records for the same root.
    // Use the established project only when exactly one matching record has explicit members.
    const established = [...matches].filter(([key]) => projectsWithAssignments.has(key));
    return established.length === 1 ? established[0][1] : undefined;
  }
  const selections = new Map();
  for (const { id, model, reasoning_effort } of db?.selections ?? []) {
    const selectedModel = recordedModel(model);
    if (selectedModel && typeof id === 'string') {
      const reasoningMode = recordedEffort(reasoning_effort);
      selections.set(id.toLowerCase(), { model: selectedModel, ...(reasoningMode && { reasoningMode }) });
    }
  }
  return { projectFor, selections };
}

function claudeProjects(home) {
  const root = path.join(home, 'projects');
  const projects = new Map();
  return source => {
    const parts = path.relative(root, source.file).split(path.sep);
    if (parts.length !== 2 || parts[0] === '..') return undefined;
    const bucket = parts[0];
    const key = pathKey(path.join(root, bucket));
    let project = projects.get(key);
    if (!project) {
      project = { id: projectIdFor('claude', key), name: bucket, conversationCount: 0 };
      projects.set(key, project);
    }
    const cwd = absoluteDirectory(source.cwd);
    if (cwd && (!project.cwd || pathKey(cwd.replace(/[^a-z\d-]/gi, '-')) === pathKey(bucket))) {
      project.cwd = cwd;
      project.name = path.basename(cwd) || cwd;
    }
    return project;
  };
}

function createBackgroundCodexImport(options) {
  const passes = new WeakMap();
  const requests = new Map();
  let currentWorker;
  let sequence = 0;
  let passSequence = 0;

  function stop(worker, error) {
    if (worker !== currentWorker) return;
    currentWorker = undefined;
    for (const { reject } of requests.values()) reject(error);
    requests.clear();
  }

  function startWorker() {
    const worker = new Worker(require.resolve('./provider-import-worker'), { workerData: options });
    worker.on('message', ({ requestId, result, error }) => {
      const pending = requests.get(requestId);
      if (worker !== currentWorker || !pending) return;
      requests.delete(requestId);
      if (!requests.size) worker.unref();
      if (error) pending.reject(new Error(error));
      else pending.resolve(result);
    });
    worker.once('error', error => stop(worker, error));
    worker.once('exit', () => stop(worker, new Error('The Codex history reader stopped.')));
    return worker;
  }

  function lookup(link, after, directoryCache) {
    let pass = directoryCache ? passes.get(directoryCache) : undefined;
    if (pass === undefined) {
      pass = ++passSequence;
      if (directoryCache) passes.set(directoryCache, pass);
    }
    const worker = currentWorker ??= startWorker();
    const requestId = ++sequence;
    worker.ref();
    return new Promise((resolve, reject) => {
      requests.set(requestId, { resolve, reject });
      try { worker.postMessage({ requestId, link, after, pass }); }
      catch (error) {
        requests.delete(requestId);
        if (!requests.size) worker.unref();
        reject(error);
      }
    });
  }

  async function close() {
    if (!currentWorker) return;
    const worker = currentWorker;
    stop(worker, new Error('The Codex history reader is closing.'));
    await worker.terminate();
  }

  return { lookup, close };
}

function createProviderImport({ dataDir, cwd = process.cwd(), homes = {} }) {
  const backgroundCodex = createBackgroundCodexImport({ dataDir, cwd, homes });
  const catalog = new Map();
  const linkedFiles = new Map();
  const codexSegmentCache = new Map();
  const workerStatusCache = new Map();
  let cachedSegmentBytes = 0;
  const pending = new Map();
  const managed = ['provider-workspace', 'Workspaces'].map(folder => path.resolve(dataDir, folder));

  function isManaged(workdir) {
    return typeof workdir === 'string' && path.isAbsolute(workdir) && managed.some(root => isInside(root, workdir));
  }

  async function inspect(providerId, source, index, linkedId, nativeTitles) {
    const { file, home } = source;
    const opened = await openHistory(file, home);
    if (!opened) return null;
    const { handle, stat } = opened;
    const compressed = providerId === 'codex' && compressedHistory(file);
    const end = compressed ? stat.size : Math.min(stat.size, headSize);
    let truncated = end < stat.size;
    const matcher = sources[providerId].records;
    let nativeId = providerId === 'codex' && linkedId ? undefined :
      path.basename(file).match(providerId === 'codex' ? codexFilenamePattern : filenameIdPattern)?.[1];
    let workspace;
    let startedAt;
    let first;
    let pluginText;
    let forkedFrom;
    let forkHasBaseHistory = false;
    let base;
    const titles = {};
    try {
      for await (const record of records(handle, { end, complete: end === stat.size, matcher,
        compressed, limit: compressed ? headSize : Infinity, onTruncate: () => { truncated = true; } })) {
        if (providerId === 'codex') {
          const item = record.payload;
          if (record.type === 'session_meta') {
            if (item?.attached_thread === true || item?.parent_thread_id || item?.source?.subagent || item?.thread_source === 'subagent' ||
              !linkedId && (isManaged(item?.cwd) || /convoke/i.test(item?.originator || '') ||
                /You are working in Convoke\./.test(item?.base_instructions || ''))) return null;
            if (typeof item?.id === 'string' && nativeIdPattern.test(item.id)) {
              nativeId = item.id;
              if (linkedId && nativeId.toLowerCase() !== linkedId) return null;
              if (item.history_mode === 'paginated' && nativeIdPattern.test(item.history_base?.thread_id || '')) base = item.history_base;
              if (typeof item.forked_from_id === 'string' && nativeIdPattern.test(item.forked_from_id)) {
                forkedFrom = item.forked_from_id;
                forkHasBaseHistory = item.history_mode === 'paginated' && item.history_base?.thread_id === forkedFrom &&
                  Number.isSafeInteger(item.forked_from_ordinal_exclusive) &&
                  item.history_base.end_ordinal_exclusive === item.forked_from_ordinal_exclusive;
              }
            }
            if (typeof item?.cwd === 'string' && path.isAbsolute(item.cwd)) workspace = item.cwd;
            startedAt = date(item?.timestamp || record.timestamp);
          }
          if (!linkedId && record.type === 'response_item' && item?.role === 'developer' &&
            /You are working in Convoke\./.test(blockText(item.content, ['input_text', 'text']))) return null;
        } else {
          if (!linkedId && record.isSidechain !== true && isManaged(record.cwd)) return null;
          if (!workspace && !record.isSidechain && typeof record.cwd === 'string' && path.isAbsolute(record.cwd)) workspace = record.cwd;
          if (typeof record.sessionId === 'string' && nativeIdPattern.test(record.sessionId)) nativeId ||= record.sessionId;
          Object.assign(titles, claudeTitle(record));
        }
        const message = providerId === 'codex' ? codexMessage(record) ?? codexCompletedUser(record, nativeId) : claudeMessage(record);
        if (providerId === 'codex' && !pluginText && !message?.explicitUserText && record.payload?.role === 'user') {
          const content = record.payload.content;
          const marker = Array.isArray(content) ? content.find(block => isCodexPluginContext(block?.text))?.text : content;
          if (isCodexPluginContext(marker)) pluginText = marker;
        }
        if (!first && message?.role === 'user') first = message;
      }
      if (providerId === 'claude' && end < stat.size) {
        const start = Math.max(end, stat.size - tailSize);
        for await (const record of records(handle, { start, end: stat.size, tail: true, matcher })) {
          Object.assign(titles, claudeTitle(record));
        }
      }
    } finally { await handle.close(); }
    if (!nativeIdPattern.test(nativeId || '') || linkedId && nativeId.toLowerCase() !== linkedId) return null;
    if (!linkedId && !first && !forkedFrom && !truncated) return null;
    const indexed = index.get(nativeId.toLowerCase());
    const importedPluginTitle = pluginText && !first?.explicitUserText ? compact(pluginText, 72) : '';
    const sourceTitle = [compact(indexed?.thread_name, 120), nativeTitles?.get(nativeId.toLowerCase())]
      .find(value => value && value !== importedPluginTitle);
    const title = sourceTitle || titles.custom || titles.generated || compact(first?.text, 72) ||
      (linkedId && forkedFrom ? 'Codex fork' : linkedId && (truncated || providerId === 'codex') ? 'Linked conversation' : '');
    if (!title) return null;
    return { ...source, id: idFor(providerId, nativeId), nativeId, cwd: workspace, inode: stat.ino, device: stat.dev, compressed,
      forkedFrom, forkHasBaseHistory, base,
      title, preview: compact(first?.text, 250), createdAt: startedAt || first?.createdAt || stat.mtime.toISOString(),
      updatedAt: date(indexed?.updated_at) || stat.mtime.toISOString() };
  }

  async function providerHome(providerId, reportedHome) {
    const source = sources[providerId];
    const defaultCwd = providerId === 'codex' ? path.resolve(dataDir, 'provider-workspace') : cwd;
    const homeName = reportedHome || homes[providerId] || process.env[source.homeEnv] || path.join(os.homedir(), '.' + providerId);
    return fs.realpath(path.resolve(defaultCwd, homeName)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
  }

  async function codexConversationTitles({ home: reportedHome, ids }) {
    const home = await providerHome('codex', reportedHome);
    return home ? readCodexTitles(home, ids.filter(id => typeof id === 'string' && nativeIdPattern.test(id)).map(id => id.toLowerCase())) : new Map();
  }

  async function scan(providerId) {
    const source = sources[providerId];
    const home = await providerHome(providerId);
    const found = new Map();
    const projects = new Map();
    let skipped = 0;
    if (!home) {
      catalog.set(providerId, found);
      return { conversations: [], projects: [], skipped };
    }
    const files = [];
    for (const [name, depth] of source.roots) {
      const directory = path.join(home, name);
      const entry = await fs.lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (entry?.isDirectory()) await collectFiles(directory, depth, files, file => historyFile(providerId, file));
    }
    const [index, { projectFor, selections }, attachedIds, nativeTitles] = providerId === 'codex' ?
      await Promise.all([codexIndex(home), codexProjects(home), codexAttachments(home),
        readCodexTitles(home, files.map(file => path.basename(file).match(codexFilenamePattern)?.[1]?.toLowerCase()).filter(Boolean))]) :
      [new Map(), { projectFor: claudeProjects(home) }, new Map()];
    for (let i = 0; i < files.length; i += 6) {
      const results = await Promise.allSettled(files.slice(i, i + 6).map(file => inspect(providerId, { file, home }, index, undefined, nativeTitles)));
      for (const result of results) {
        if (result.status === 'rejected') { skipped += 1; continue; }
        const row = result.value;
        if (row && !attachedIds.has(row.nativeId.toLowerCase()) &&
          (!found.has(row.id) || found.get(row.id).updatedAt < row.updatedAt)) found.set(row.id, row);
      }
    }
    const conversations = [...found.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(row => {
      const project = projectFor(row);
      Object.assign(row, selections?.get(row.nativeId.toLowerCase()));
      if (project) {
        project.conversationCount += 1;
        projects.set(project.id, project);
        row.providerProjectId = project.id;
      }
      const { id, title, preview, updatedAt, providerProjectId } = row;
      return { id, title, preview, updatedAt, ...(providerProjectId && { providerProjectId }) };
    });
    catalog.set(providerId, found);
    const projectList = [...projects.values()].map(({ id, name, cwd, conversationCount }) => ({ id, name, cwd, conversationCount }));
    return { conversations, projects: projectList, skipped };
  }

  function validate(providerId) {
    if (typeof providerId !== 'string' || !Object.hasOwn(sources, providerId)) throw new Error('Choose Codex or Claude Code to import conversations.');
  }

  async function list(providerId) {
    validate(providerId);
    if (!pending.has(providerId)) pending.set(providerId, scan(providerId).finally(() => pending.delete(providerId)));
    return pending.get(providerId);
  }

  async function transcript(providerId, source, { retainNativeIds = false, sideParent, segment, byteLimit = Infinity, verifiedClaude = false } = {}) {
    const opened = await openHistory(source.file, source.home);
    if (!opened) return null;
    const { handle, stat } = opened;
    const messages = [];
    const itemIds = new Set();
    let bytes = 0;
    let retainedFrom = 0;
    let turnSelection;
    let answered = false;
    let skippedOversizedLine = false;
    let sideIdentity = false;
    let sideReady = false;
    let sideCwd;
    try {
      if (!sideParent && (stat.ino !== source.inode || stat.dev !== source.device)) return null;
      const compressed = providerId === 'codex' && compressedHistory(source.file);
      for await (let record of records(handle, { end: compressed ? stat.size : Math.min(stat.size, byteLimit),
        limit: compressed ? byteLimit : Infinity, matcher: sources[providerId].records, compressed,
        onOversizedLine: () => { skippedOversizedLine = true; } })) {
        if (segment && record.type === 'session_meta' && record.payload?.id?.toLowerCase() !== source.nativeId.toLowerCase()) return null;
        if (sideParent) {
          if (record.type === 'session_meta') {
            const meta = record.payload;
            if (typeof meta?.id !== 'string' || meta.id.toLowerCase() !== source.id ||
              [meta.forked_from_id, meta.history_base?.thread_id].some(id => id != null && String(id).toLowerCase() !== sideParent)) return null;
            sideIdentity = true;
            sideCwd = absoluteDirectory(meta.cwd);
            sideReady = meta.history_mode === 'paginated' || !meta.forked_from_id && !meta.history_base;
          }
          if (!sideIdentity) continue;
          const boundary = sideBoundary(record);
          if (boundary) {
            messages.length = 0;
            itemIds.clear();
            bytes = 0;
            turnSelection = undefined;
            answered = false;
            sideReady = true;
            record = boundary.record;
            if (!record) continue;
          }
          if (!sideReady) continue;
        }
        if (providerId === 'codex') {
          if (record.type === 'turn_context') {
            skippedOversizedLine = false;
            const model = recordedModel(record.payload?.model);
            turnSelection = model ? { model, reasoningMode: recordedEffort(record.payload?.effort) } : undefined;
            answered = false;
          } else if (record.type === 'event_msg' && ['task_started', 'task_complete', 'turn_started', 'turn_complete', 'turn_aborted'].includes(record.payload?.type)) {
            skippedOversizedLine = false;
            turnSelection = undefined;
            answered = false;
          }
        }
        const message = providerId === 'codex' ? codexMessage(record) ??
          (skippedOversizedLine && !sideParent && codexCompletedUser(record, source.nativeId)) : claudeMessage(record);
        if (verifiedClaude && message) {
          if (typeof record.sessionId !== 'string' || record.sessionId.toLowerCase() !== source.nativeId.toLowerCase()) return null;
          if (message.apiError) continue;
        }
        if (message?.role === 'user') skippedOversizedLine = false;
        if (!message || message.itemId && itemIds.has(message.itemId)) continue;
        if (providerId === 'codex') {
          if (message.role === 'assistant') {
            Object.assign(message, turnSelection);
            answered = true;
          } else if (answered) {
            // Older rollouts may omit task boundaries between visible turns.
            turnSelection = undefined;
            answered = false;
          }
        }
        if (message.itemId) itemIds.add(message.itemId);
        const size = Buffer.byteLength(message.text);
        if (size > maxMessageBytes) {
          if (segment) continue;
          return null;
        }
        bytes += size;
        if (segment) {
          while (bytes > maxTranscriptBytes) {
            bytes -= Buffer.byteLength(messages[retainedFrom].text);
            messages[retainedFrom++] = null;
          }
          if (retainedFrom > 1024 && retainedFrom * 2 > messages.length) {
            messages.splice(0, retainedFrom);
            retainedFrom = 0;
          }
        } else if (bytes > maxTranscriptBytes) return null;
        messages.push(message);
      }
    } finally { await handle.close(); }
    if (retainedFrom) messages.splice(0, retainedFrom);
    const recordedRoles = new Set(messages.filter(message => !message.fallback).map(message => message.role));
    const visible = messages.filter(message => !message.fallback || !recordedRoles.has(message.role));
    const transcript = visible.map(({ role, text, createdAt = source.createdAt, model, reasoningMode, itemId, rawText, explicitUserText }) =>
      ({ role, ...(role === 'assistant' ? splitSuggestion(text) : { text }), createdAt, model,
        ...(reasoningMode && { reasoningMode }), ...(explicitUserText && { explicitUserText }),
        ...(retainNativeIds && { itemId, ...(!itemId && rawText && { nativeKey: digest(JSON.stringify([role, createdAt, rawText])) }) }) }));
    if (sideParent ? !sideIdentity : !segment && !(retainNativeIds && source.forkedFrom) && !transcript.some(message => message.role === 'user')) return null;
    const latest = visible.findLast(message => message.role === 'assistant' && !message.apiError);
    return { id: source.id, title: source.title, createdAt: source.createdAt, updatedAt: source.updatedAt, messages: transcript, bytes,
      ...(latest?.model && { model: latest.model, ...(latest.reasoningMode && { reasoningMode: latest.reasoningMode }) }),
      ...(sideCwd && { cwd: sideCwd }) };
  }

  async function read(providerId, ids, importedIds, { linkNative = false, providerProjectId } = {}) {
    validate(providerId);
    let project;
    if (providerProjectId !== undefined) {
      if (typeof providerProjectId !== 'string' || !importIdPattern.test(providerProjectId)) {
        throw new Error('Choose a project from the import list.');
      }
      const listing = await list(providerId);
      project = listing.projects.find(item => item.id === providerProjectId);
      if (!project) throw new Error('This project is no longer available in the provider profile.');
      ids = listing.conversations.filter(row => row.providerProjectId === providerProjectId).map(row => row.id);
    } else if (!Array.isArray(ids) || ids.length > maxSelection || ids.some(id => typeof id !== 'string' || !importIdPattern.test(id))) {
      throw new Error('Choose up to ' + maxSelection + ' conversations from the import list.');
    }
    const known = catalog.get(providerId);
    const conversations = [];
    const alreadyImportedIds = [];
    const directoryCache = new Map();
    let skipped = 0;
    let bytes = 0;
    for (const id of new Set(ids)) {
      if (importedIds.has(id)) { alreadyImportedIds.push(id); skipped += 1; continue; }
      const row = known?.get(id);
      const lazy = project && linkNative && row?.compressed;
      let item;
      if (lazy) {
        item = { id, title: row.title, createdAt: row.createdAt, updatedAt: row.updatedAt,
          messages: [], bytes: 0, historyPending: true, model: row.model, reasoningMode: row.reasoningMode };
      } else if (row && providerId === 'codex' && linkNative) {
        const opened = await openHistory(row.file, row.home).catch(() => null);
        if (opened) {
          await opened.handle.close();
          if (opened.stat.ino === row.inode && opened.stat.dev === row.device) {
            const full = await linkedCodex(row.home, row.nativeId.toLowerCase(), undefined, directoryCache);
            if (full) item = { id, title: row.title, createdAt: full.createdAt, updatedAt: full.updatedAt, messages: full.messages,
              bytes: full.bytes, model: full.model, reasoningMode: full.reasoningMode, cwd: full.cwd };
          }
        }
      } else if (row) item = await transcript(providerId, row, { retainNativeIds: linkNative }).catch(() => null);
      if (!item || !project && bytes + item.bytes > maxBatchBytes) { skipped += 1; continue; }
      bytes += item.bytes;
      const cwd = item.cwd || row.cwd;
      conversations.push({ ...item, ...(cwd && { cwd }),
        ...(linkNative && { original: { id: row.nativeId, home: row.home, cwd } }) });
    }
    return { conversations, skipped, alreadyImportedIds, ...(project && { project }) };
  }

  async function original(providerId, id) {
    validate(providerId);
    if (typeof id !== 'string' || !importIdPattern.test(id)) throw new Error('Invalid source conversation.');
    const source = catalog.get(providerId)?.get(id);
    if (source) {
      const titles = new Map([[source.nativeId.toLowerCase(), { thread_name: source.title }]]);
      const current = await inspect(providerId, { file: source.file, home: source.home }, titles).catch(() => null);
      if (current?.id === id && current.inode === source.inode && current.device === source.device) {
        return { providerId, nativeId: current.nativeId, home: current.home, ...(current.cwd && { cwd: current.cwd }) };
      }
    }
    // A restart empties the catalog, and archiving can move a genuine session.
    await list(providerId);
    const found = catalog.get(providerId)?.get(id);
    if (found) return { providerId, nativeId: found.nativeId, home: found.home, ...(found.cwd && { cwd: found.cwd }) };
    throw new Error('The original conversation is no longer available in this provider profile.');
  }

  async function searchLinkedPaths(providerId, home, matches = () => true, budget) {
    const files = [];
    for (const [name, depth] of sources[providerId].roots) {
      const directory = path.join(home, name);
      if (!(await fs.lstat(directory).catch(() => null))?.isDirectory()) continue;
      await collectFiles(directory, depth, files, file => historyFile(providerId, file) && matches(file), budget);
    }
    return files;
  }

  async function linkedDirectory(providerId, home, directoryCache) {
    const key = JSON.stringify([providerId, home]);
    if (directoryCache?.has(key)) return directoryCache.get(key);
    const lookup = Promise.all([searchLinkedPaths(providerId, home),
      providerId === 'codex' ? codexLinkedState(home) : null]).then(([files, state]) => {
      const byId = new Map();
      const pattern = providerId === 'codex' ? codexFilenamePattern : filenameIdPattern;
      for (const file of files) {
        const id = path.basename(file).match(pattern)?.[1].toLowerCase();
        if (!id) continue;
        if (!byId.has(id)) byId.set(id, []);
        byId.get(id).push(file);
      }
      return { byId, state };
    });
    directoryCache?.set(key, lookup);
    return lookup;
  }

  async function linkedPaths(providerId, home, nativeId) {
    const pattern = providerId === 'codex' ? codexFilenamePattern : filenameIdPattern;
    return searchLinkedPaths(providerId, home, file => file.match(pattern)?.[1].toLowerCase() === nativeId);
  }

  async function transferFiles({ provider, home: reportedHome, ids = [], all = false }) {
    validate(provider);
    const requested = new Set(ids.filter(id => nativeIdPattern.test(id)).map(id => id.toLowerCase()));
    const home = await providerHome(provider, reportedHome);
    if (!home) return { files: [], missing: [...requested] };
    const { byId, state } = await linkedDirectory(provider, home);
    const [names, nativeTitles, sideChats, workerRows] = provider === 'codex' ? await Promise.all([
      codexIndex(home), readCodexTitles(home, [...new Set([...byId.keys(), ...state.keys()])]), codexAttachments(home), codexSpawnRows(home),
    ]) : [new Map(), new Map(), new Map(), []];
    const children = new Map();
    const parents = new Map();
    for (const [id, parent, kind] of [
      ...[...sideChats].map(([id, row]) => [id, row.parentId, 'side']),
      ...workerRows.map(row => [row.id.toLowerCase(), row.parent_thread_id.toLowerCase(), 'worker']),
    ]) {
      parents.set(id, { parentId: parent, relationship: kind });
      if (!children.has(parent)) children.set(parent, new Set());
      children.get(parent).add(id);
    }
    const pending = new Set(all ? [...requested, ...byId.keys(), ...state.keys()] : requested);
    const files = [];
    const found = new Set();
    async function transferEntry(handle, sourcePath, nativeId) {
      const stat = await handle.stat({ bigint: true });
      return { provider, nativeId, relativePath: path.relative(home, sourcePath).split(path.sep).join('/'), sourcePath,
        sourceHome: home, stamp: Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map(field => [field, String(stat[field])])) };
    }
    for (const nativeId of pending) {
      if (!nativeIdPattern.test(nativeId)) continue;
      const paths = new Set(byId.get(nativeId));
      const canonical = state?.get(nativeId)?.file;
      if (canonical) {
        paths.add(canonical);
        if (!compressedHistory(canonical)) paths.add(canonical + '.zst');
      }
      for (const sourcePath of paths) {
        const opened = await openHistory(sourcePath, home).catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (!opened) continue;
        try {
          const file = await transferEntry(opened.handle, sourcePath, nativeId);
          let relationship = parents.get(nativeId);
          if (provider === 'codex') {
            const compressed = compressedHistory(sourcePath);
            let meta;
            for await (const record of records(opened.handle, { end: compressed ? opened.stat.size : Math.min(opened.stat.size, headSize),
              limit: compressed ? headSize : Infinity, compressed, matcher: /"type"\s*:\s*"session_meta"/ })) {
              if (record.type !== 'session_meta') continue;
              meta = record.payload;
              break;
            }
            if (typeof meta?.id !== 'string' || meta.id.toLowerCase() !== nativeId) continue;
            const base = meta.history_base?.thread_id;
            if (meta.history_mode === 'paginated' && nativeIdPattern.test(base || '')) pending.add(base.toLowerCase());
            const workerParent = meta.source?.subagent?.thread_spawn?.parent_thread_id;
            const parent = meta.parent_thread_id || workerParent || (meta.attached_thread === true && meta.forked_from_id);
            if (!relationship && nativeIdPattern.test(parent || '') && parent.toLowerCase() !== nativeId) {
              relationship = { parentId: parent.toLowerCase(), relationship: meta.attached_thread === true ? 'side' : 'worker' };
            }
          }
          const indexed = names.get(nativeId);
          const title = compact(indexed?.thread_name, 120) || nativeTitles.get(nativeId);
          const updatedAt = date(indexed?.updated_at);
          files.push({ ...file, ...(title && { title }), ...(updatedAt && { updatedAt }), ...relationship });
          found.add(nativeId);
          for (const child of children.get(nativeId) ?? []) pending.add(child);
          if (provider === 'claude') {
            const directory = path.join(path.dirname(sourcePath), nativeId, 'subagents');
            for (const entry of await directoryEntries(directory)) {
              if (!entry.isFile() || !/^agent-[a-z0-9_-]+\.(?:jsonl|meta\.json)$/i.test(entry.name)) continue;
              const filename = path.join(directory, entry.name);
              const child = await openHistory(filename, home).catch(error => {
                if (error.code === 'ENOENT') return null;
                throw error;
              });
              if (child) {
                try { files.push(await transferEntry(child.handle, filename, nativeId)); }
                finally { await child.handle.close(); }
              }
            }
          }
        } finally { await opened.handle.close(); }
      }
    }
    return { files, missing: [...pending].filter(id => !found.has(id) && (!all || requested.has(id))) };
  }

  async function linkedCodex(home, nativeId, after, directoryCache) {
    const { byId, state } = await linkedDirectory('codex', home, directoryCache);
    const current = state.get(nativeId);
    if (current?.attached) return null;
    const canonical = current?.file;
    const files = new Map();
    for (const file of byId.get(nativeId) ?? []) files.set(pathKey(file), file);
    if (canonical) {
      files.set(pathKey(canonical), canonical);
      if (!compressedHistory(canonical)) files.set(pathKey(canonical + '.zst'), canonical + '.zst');
    }
    const candidates = [];
    for (const file of [...files.values()].sort()) {
      const opened = await openHistory(file, home).catch(() => null);
      if (!opened) continue;
      await opened.handle.close();
      const stamp = historyVersion(file, opened.stat);
      const priority = !canonical ? 0 : pathKey(file) === pathKey(canonical) ? 2 : Number(pathKey(file) === pathKey(canonical + '.zst'));
      candidates.push({ file, stamp, priority });
    }
    if (!candidates.length) return null;
    const version = digest(JSON.stringify([nativeId, canonical, candidates.map(entry => entry.stamp)]));
    if (after === version) return { unchanged: true, version };

    let segments = [];
    let incomplete = false;
    for (const entry of candidates) {
      const cacheKey = nativeId + ':' + entry.stamp;
      let cached = codexSegmentCache.get(cacheKey);
      if (!cached) {
        const source = await inspect('codex', { file: entry.file, home }, new Map(), nativeId).catch(() => { incomplete = true; });
        if (!source) continue;
        cached = { source };
      }
      const name = path.basename(entry.file).match(codexFilenamePattern);
      segments.push({ ...entry, cacheKey, cached, segmentId: (name?.[2] || name?.[1])?.toLowerCase() });
    }
    if (!segments.length) return null;
    segments.sort((a, b) => a.cached.source.createdAt.localeCompare(b.cached.source.createdAt) ||
      a.priority - b.priority || a.file.localeCompare(b.file));
    const tip = segments.reduce((best, entry) => entry.priority && entry.priority >= (best?.priority ?? 0) ? entry : best, null);
    if (tip?.cached.source.base) {
      // The active ancestry can omit a discarded sibling. Never follow a history base into a different native chat.
      const chain = [tip];
      const visited = new Set([tip.segmentId]);
      let base = tip.cached.source.base;
      while (base && !visited.has(base.thread_id.toLowerCase())) {
        const parentId = base.thread_id.toLowerCase();
        const parent = segments.findLast(entry => entry.segmentId === parentId);
        if (!parent) break;
        if (Number.isSafeInteger(base.end_byte_offset) && base.end_byte_offset >= 0) parent.byteLimit = base.end_byte_offset;
        visited.add(parentId);
        chain.push(parent);
        base = parent.cached.source.base;
      }
      segments = chain.reverse();
    }
    const seen = new Map();
    const messages = [];
    let bytes = 0;
    let latest;
    let first;
    for (const entry of segments) {
      const { file, byteLimit = Infinity, cacheKey } = entry;
      let { cached } = entry;
      if (!cached.result || cached.byteLimit !== byteLimit) {
        const result = await transcript('codex', cached.source, { retainNativeIds: true, segment: true, byteLimit }).catch(() => null);
        if (!result) { incomplete = true; continue; }
        cached = { source: cached.source, result, byteLimit };
        cachedSegmentBytes += result.bytes - (codexSegmentCache.get(cacheKey)?.result.bytes ?? 0);
        codexSegmentCache.set(cacheKey, cached);
      }
      const { result, source } = cached;
      first ??= result;
      if (!latest || entry === tip || !latest.current) latest = { result, source, file, current: entry === tip };
      const occurrences = new Map();
      for (const message of result.messages) {
        const key = message.itemId || message.nativeKey || digest(JSON.stringify([message.role, message.createdAt, message.text]));
        const count = (occurrences.get(key) ?? 0) + 1;
        occurrences.set(key, count);
        if (count <= (seen.get(key) ?? 0)) continue;
        seen.set(key, count);
        messages.push(message);
        bytes += Buffer.byteLength(message.text);
      }
    }
    // Stable history is immutable between stat changes. Keep only a bounded set of parsed visible messages.
    while (codexSegmentCache.size > 256 || cachedSegmentBytes > maxBatchBytes * 4) {
      const oldest = codexSegmentCache.keys().next().value;
      cachedSegmentBytes -= codexSegmentCache.get(oldest).result?.bytes ?? 0;
      codexSegmentCache.delete(oldest);
    }
    if (!latest) return null;
    let start = 0;
    if (bytes > maxTranscriptBytes) {
      while (start < messages.length && (bytes > maxTranscriptBytes || messages[start].role !== 'user')) {
        bytes -= Buffer.byteLength(messages[start++].text);
      }
    }
    const { source, result, file } = latest;
    const answer = messages.findLast(message => message.role === 'assistant');
    return { ...result, bytes, messages: start ? messages.slice(start) : messages, version: incomplete ? undefined : version,
      model: answer?.model, reasoningMode: answer?.reasoningMode,
      createdAt: first.createdAt, home, nativeId, cwd: source.cwd, file,
      ...(source.forkHasBaseHistory && { historyBase: source.forkedFrom }) };
  }

  async function linked(providerId, { id, home: reportedHome }, { after, directoryCache, background = false } = {}) {
    if (providerId === 'copilot-cli') {
      const { readCopilotHistory } = require('./providers/copilot-history');
      return readCopilotHistory({ id, home: reportedHome || homes[providerId] }, { openHistory, records });
    }
    if (providerId === 'gemini-cli') {
      const { readGeminiHistory } = require('./providers/gemini-history');
      return readGeminiHistory({ id, home: reportedHome || homes[providerId] }, { openHistory, records });
    }
    if (providerId === 'aider-cli') {
      const root = path.resolve(dataDir, 'Native', 'Aider');
      if (typeof id !== 'string' || !nativeIdPattern.test(id) || typeof reportedHome !== 'string' ||
          !path.isAbsolute(reportedHome) || !isInside(root, reportedHome) || path.basename(reportedHome) !== id) return null;
      const file = path.join(reportedHome, '.aider.chat.history.md');
      const opened = await openHistory(file, root).catch(() => null);
      if (!opened) return null;
      await opened.handle.close();
      return { nativeId: id, home: reportedHome, cwd: reportedHome, file, messages: [] };
    }
    validate(providerId);
    if (typeof id !== 'string' || !nativeIdPattern.test(id)) throw new Error('Invalid linked session.');
    const nativeId = id.toLowerCase();
    if (background && providerId === 'codex') {
      return backgroundCodex.lookup({ id: nativeId, home: reportedHome }, after, directoryCache);
    }
    const home = await providerHome(providerId, reportedHome);
    if (!home) return null;
    if (providerId === 'codex') return linkedCodex(home, nativeId, after, directoryCache);
    const key = JSON.stringify([providerId, home, nativeId]);
    const cached = linkedFiles.get(key);
    const read = async file => {
      const source = await inspect(providerId, { file, home }, new Map(), nativeId).catch(() => null);
      if (!source) return null;
      const result = await transcript(providerId, source, { retainNativeIds: true }).catch(() => null);
      return result && { ...result, home, nativeId, cwd: source.cwd, file,
        ...(source.forkHasBaseHistory && { historyBase: source.forkedFrom }) };
    };
    if (cached) {
      const result = await read(cached);
      if (result) return result;
      linkedFiles.delete(key);
    }
    for (const file of await linkedPaths(providerId, home, nativeId, directoryCache)) {
      const result = await read(file);
      if (result) {
        linkedFiles.set(key, file);
        if (linkedFiles.size > 256) linkedFiles.delete(linkedFiles.keys().next().value);
        return result;
      }
    }
    return null;
  }

  async function claudeWorkerSessions(ids) {
    const exact = new Set(ids.slice(0, 24).filter(id => typeof id === 'string' && nativeIdPattern.test(id)).map(id => id.toLowerCase()));
    if (!exact.size) return [];
    const home = await providerHome('claude');
    if (!home) return [];
    const nativeId = filename => filename.toLowerCase().replace(/\.jsonl$/, '');
    const files = await searchLinkedPaths('claude', home, file => exact.has(nativeId(file)), { remaining: 50_000 });
    const results = [];
    for (const file of files.slice(0, exact.size * 2)) {
      const id = nativeId(path.basename(file));
      const source = await inspect('claude', { file, home }, new Map(), id).catch(() => null);
      if (!source) continue;
      const entry = await transcript('claude', source, { verifiedClaude: true, byteLimit: 2 * 1024 * 1024 }).catch(() => null);
      if (entry) results.push({ nativeId: id, messages: entry.messages });
    }
    return results;
  }

  async function claudeWorkers(parent, workerId) {
    const parentId = typeof parent?.id === 'string' && nativeIdPattern.test(parent.id) ? parent.id.toLowerCase() : undefined;
    if (!parentId && (parent?.id != null || typeof parent?.importId !== 'string' || !importIdPattern.test(parent.importId))) return [];
    if (workerId !== undefined && (typeof workerId !== 'string' || !claudeAgentIdPattern.test(workerId))) return [];
    const home = await providerHome('claude', parent.home);
    if (!home) return [];
    const files = await searchLinkedPaths('claude', home, name => {
      const id = name.slice(0, -6).toLowerCase();
      return nativeIdPattern.test(id) && (parentId ? id === parentId : idFor('claude', id) === parent.importId);
    });
    // A duplicate parent file has no unambiguous project directory.
    if (files.length !== 1) return [];
    const file = files[0];
    const nativeId = path.basename(file, '.jsonl').toLowerCase();
    const directory = path.join(path.dirname(file), nativeId, 'subagents');
    const canonical = await fs.realpath(directory).catch(() => null);
    if (!canonical || path.relative(directory, canonical) !== '' || !isInside(home, canonical)) return [];
    const source = await claudeAgentAssignments(file, home, nativeId).catch(() => null);
    if (!source?.assignments.length) return [];
    const entries = workerId ? ['agent-' + workerId + '.jsonl'] :
      (await directoryEntries(directory)).filter(entry => entry.isFile()).map(entry => entry.name);
    const results = [];
    for (const name of entries) {
      if (!name.startsWith('agent-') || !name.endsWith('.jsonl')) continue;
      const id = name.slice(6, -6);
      if (!claudeAgentIdPattern.test(id)) continue;
      const child = await claudeAgentTranscript(path.join(directory, name), home, nativeId, id,
        source, Boolean(workerId)).catch(() => null);
      if (child) results.push(child);
    }
    return results.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.id.localeCompare(b.id));
  }

  async function codexWorkers(parent, workerId) {
    const parentId = typeof parent?.id === 'string' && nativeIdPattern.test(parent.id) ? parent.id.toLowerCase() : undefined;
    const importId = parent?.importId;
    if (!parentId && (parent?.id != null || typeof importId !== 'string' || !importIdPattern.test(importId))) return [];
    if (workerId !== undefined && (typeof workerId !== 'string' || !nativeIdPattern.test(workerId))) return [];
    const home = await providerHome('codex', parent.home);
    if (!home) return [];
    const rows = await codexSpawnRows(home, parentId, parentId ? undefined : importId, workerId?.toLowerCase());
    if (!rows.length) return [];
    const projected = await codexProjectedWorkers(home, rows);
    const workers = [];
    async function worker(row) {
      const id = row.id.toLowerCase();
      const file = absoluteDirectory(row.rollout_path);
      const projection = projected.get(row.id);
      const read = target => codexWorkerRollout(home, target, id, row.parent_thread_id, Boolean(workerId), workerStatusCache, projection)
        .catch(() => ({ invalid: true }));
      let rollout = await read(file);
      if (!rollout && file && !compressedHistory(file)) rollout = await read(file + '.zst');
      const firstOrdinal = rollout?.firstOrdinal ?? 0;
      const entry = !rollout?.invalid && projection?.ordinal >= firstOrdinal ? projection : undefined;
      const model = recordedModel(row.model);
      const reasoningMode = recordedEffort(row.reasoning_effort);
      const createdAt = codexTimestamp(row.created_at_ms) ?? codexTimestamp(row.created_at, true);
      let messages = rollout?.messages ?? [];
      if (workerId && !messages.length && !rollout?.invalid) {
        messages = await readCodexState(home, db => codexProjectedWorkerMessages(db, id, firstOrdinal),
          /^thread_history_\d+\.sqlite$/) ?? [];
      }
      const leaf = typeof row.agent_path === 'string' ? row.agent_path.split('/').at(-1) : undefined;
      const label = compact(row.agent_nickname, 120) || compact(leaf, 120) || 'Codex sub-agent';
      // An open spawn edge means the same agent can be messaged again. The child's latest turn determines its status.
      const latest = entry?.status && (!rollout?.status || entry.updatedAt > rollout.updatedAt) ? entry.status : rollout?.status;
      const status = row.status === 'closed' && latest === 'running' ? 'cancelled' : latest ?? (row.status === 'closed' ? 'cancelled' : 'idle');
      const updatedAt = [entry?.updatedAt, rollout?.updatedAt, codexTimestamp(row.updated_at_ms) ?? codexTimestamp(row.updated_at, true)]
        .filter(Boolean).sort().at(-1) ?? createdAt;
      return { id, label, status, provider: 'codex', parentThreadId: row.parent_thread_id.toLowerCase(),
        ...(model && { model }), ...(reasoningMode && { reasoningMode }), ...(createdAt && { createdAt }), ...(updatedAt && { updatedAt }),
        ...(workerId && { messages }) };
    }
    for (let offset = 0; offset < rows.length; offset += 8) {
      workers.push(...await Promise.all(rows.slice(offset, offset + 8).map(worker)));
    }
    return workers.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.id.localeCompare(b.id));
  }

  async function codexAttachedImports() {
    const home = await providerHome('codex');
    const [attachments, index] = home ? await Promise.all([codexAttachments(home), codexIndex(home)]) : [new Map(), new Map()];
    const sources = new Map();
    const importedIds = new Set();
    for (const [nativeId, { parentId, title }] of attachments) {
      sources.set(nativeId, { nativeId, parentId, sourceTitle: compact(index.get(nativeId)?.thread_name, 120) || compact(title, 120) });
      importedIds.add(idFor('codex', nativeId));
    }
    return { home, nativeIds: new Set(sources.keys()), importedIds, sources };
  }

  async function codexSideRows(parent, sideId) {
    const direct = typeof parent?.id === 'string' && nativeIdPattern.test(parent.id) ? parent.id.toLowerCase() : undefined;
    if (!direct && (parent?.id != null || typeof parent?.importId !== 'string' || !importIdPattern.test(parent.importId))) return [];
    const home = await providerHome('codex', parent.home);
    if (!home) return [];
    const attachments = await codexAttachments(home);
    const matches = [...attachments].filter(([id, { parentId }]) => (!sideId || id === sideId) &&
      (direct ? parentId === direct : idFor('codex', parentId) === parent.importId));
    if (!matches.length) return [];
    const index = await codexIndex(home);
    return matches.map(([id, entry]) => {
      const indexed = index.get(id);
      const updatedAt = date(indexed?.updated_at) || entry.updatedAt;
      const title = compact(indexed?.thread_name, 120) || compact(entry.title, 120) || 'Codex side chat';
      return { home, parentId: entry.parentId, rolloutPath: entry.rolloutPath, row: { id, title, ...(updatedAt && { updatedAt }) } };
    }).sort((a, b) => (b.row.updatedAt || '').localeCompare(a.row.updatedAt || '') || a.row.id.localeCompare(b.row.id));
  }

  async function codexSideConversations(parent) {
    return (await codexSideRows(parent)).map(entry => entry.row);
  }

  async function codexSideConversation(parent, sideId) {
    if (typeof sideId !== 'string' || !nativeIdPattern.test(sideId)) return null;
    const id = sideId.toLowerCase();
    const [match] = await codexSideRows(parent, id);
    if (!match) return null;
    const { home, parentId, rolloutPath, row } = match;
    const attempted = new Set();
    const read = async file => {
      if (attempted.has(file)) return null;
      attempted.add(file);
      return transcript('codex', { file, home, id }, { sideParent: parentId }).catch(() => null);
    };
    let result;
    if (rolloutPath && historyFile('codex', rolloutPath) &&
      sources.codex.roots.some(([dir]) => isInside(path.join(home, dir), rolloutPath))) {
      result = await read(rolloutPath);
      if (!result && !compressedHistory(rolloutPath)) result = await read(rolloutPath + '.zst');
    }
    if (!result) {
      for (const file of await linkedPaths('codex', home, id)) {
        result = await read(file);
        if (result) break;
      }
    }
    const messages = result?.messages.length ? result.messages : await codexProjectedSideMessages(home, id);
    return { ...row, messages, ...(result?.cwd && { cwd: result.cwd }) };
  }

  return { list, read, original, linked, transferFiles, closeBackground: backgroundCodex.close, claudeWorkerSessions, claudeWorkers, codexWorkers, codexConversationTitles, codexAttachedImports,
    codexSideConversations, codexSideConversation };
}

module.exports = { createProviderImport };
