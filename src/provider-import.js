'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const sources = {
  codex: { homeEnv: 'CODEX_HOME', roots: [['sessions', 3], ['archived_sessions', 0]], records: /"type"\s*:\s*"(?:session_meta|message|user_message|agent_message)"/ },
  claude: { homeEnv: 'CLAUDE_CONFIG_DIR', roots: [['projects', 1]], records: /"type"\s*:\s*"(?:user|assistant|custom-title|ai-title|summary)"/ },
};
const nativeIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const filenameIdPattern = /(?:^|-)([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\.jsonl$/i;
const importIdPattern = /^[a-f\d]{64}$/;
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

function idFor(providerId, nativeId) {
  return createHash('sha256').update(providerId + ':' + nativeId.toLowerCase()).digest('hex');
}

function isInside(root, file) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function directoryEntries(directory) {
  try { return await fs.readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function collectFiles(directory, depth, files) {
  const entries = await directoryEntries(directory);
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (depth > 0 && entry.isDirectory()) await collectFiles(file, depth - 1, files);
    if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(file);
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
async function* records(handle, { start = 0, end, tail = false, complete = true, matcher }) {
  const buffer = Buffer.allocUnsafe(128 * 1024);
  const decoder = new StringDecoder('utf8');
  let partial = '';
  let discard = tail;
  function parse(line) {
    if (!line || matcher && !matcher.test(line)) return undefined;
    try { return JSON.parse(line); } catch { return undefined; }
  }
  for (let offset = start; offset < end;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(end - offset, buffer.length), offset);
    if (!bytesRead) break;
    offset += bytesRead;
    const lines = decoder.write(buffer.subarray(0, bytesRead)).split('\n');
    for (const line of lines.slice(0, -1)) {
      if (!discard && partial.length + line.length <= maxRecord) {
        const record = parse(partial + line);
        if (record) yield record;
      }
      discard = false;
      partial = '';
    }
    const last = lines.at(-1);
    if (partial.length + last.length > maxRecord) {
      discard = true;
      partial = '';
    } else if (!discard) partial += last;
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

function codexMessage(record) {
  const item = record.payload;
  if (record.type === 'response_item' && item?.type === 'message') {
    const { role, content, phase } = item;
    if (role !== 'user' && (role !== 'assistant' || phase === 'commentary')) return undefined;
    const text = blockText(content, role === 'user' ? ['input_text', 'text'] : ['output_text', 'text']);
    if (!text || role === 'user' && /^(?:# AGENTS\.md instructions for |<environment_context>|<user_instructions>|Message Type: (?:NEW_TASK|MESSAGE|FINAL_ANSWER)\b)/.test(text)) return undefined;
    return { role, text, createdAt: date(record.timestamp), itemId: item.id };
  }
  if (record.type === 'event_msg' && ['user_message', 'agent_message'].includes(item?.type) && item.phase !== 'commentary') {
    const text = blockText(item.message, ['text']);
    if (text) return { role: item.type === 'user_message' ? 'user' : 'assistant', text, createdAt: date(record.timestamp), fallback: true };
  }
}

function claudeMessage(record) {
  if (record.type !== 'user' && record.type !== 'assistant' || record.isSidechain || record.isMeta ||
    record.isCompactSummary || record.isVisibleInTranscriptOnly || record.isSynthetic || record.toolUseResult ||
    record.sourceToolAssistantUUID || record.message?.role !== record.type) return undefined;
  const text = blockText(record.message.content, ['text']);
  if (!text || record.type === 'user' && /^(?:<local-command-(?:caveat|stdout|stderr)>|<command-name>)/.test(text)) return undefined;
  return { role: record.type, text, createdAt: date(record.timestamp), itemId: record.uuid,
    ...(record.type === 'assistant' && typeof record.message.model === 'string' && { model: record.message.model.slice(0, 300) }) };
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

function createProviderImport({ dataDir, cwd = process.cwd(), homes = {} }) {
  const catalog = new Map();
  const pending = new Map();
  const managed = ['provider-workspace', 'Workspaces'].map(folder => path.resolve(dataDir, folder));

  function isManaged(workdir) {
    return typeof workdir === 'string' && path.isAbsolute(workdir) && managed.some(root => isInside(root, workdir));
  }

  async function inspect(providerId, source, index) {
    const { file, home } = source;
    const opened = await openHistory(file, home);
    if (!opened) return null;
    const { handle, stat } = opened;
    const end = Math.min(stat.size, headSize);
    const matcher = sources[providerId].records;
    let nativeId = path.basename(file).match(filenameIdPattern)?.[1];
    let startedAt;
    let first;
    const titles = {};
    try {
      for await (const record of records(handle, { end, complete: end === stat.size, matcher })) {
        if (providerId === 'codex') {
          const item = record.payload;
          if (record.type === 'session_meta') {
            if (isManaged(item?.cwd) || item?.parent_thread_id || item?.source?.subagent || item?.thread_source === 'subagent' ||
              /convoke/i.test(item?.originator || '') || /You are working in Convoke\./.test(item?.base_instructions || '')) return null;
            if (typeof item?.id === 'string' && nativeIdPattern.test(item.id)) nativeId = item.id;
            startedAt = date(item?.timestamp || record.timestamp);
          }
          if (record.type === 'response_item' && item?.role === 'developer' &&
            /You are working in Convoke\./.test(blockText(item.content, ['input_text', 'text']))) return null;
        } else {
          if (record.isSidechain !== true && isManaged(record.cwd)) return null;
          if (typeof record.sessionId === 'string' && nativeIdPattern.test(record.sessionId)) nativeId ||= record.sessionId;
          Object.assign(titles, claudeTitle(record));
        }
        const message = providerId === 'codex' ? codexMessage(record) : claudeMessage(record);
        if (!first && message?.role === 'user') first = message;
      }
      if (providerId === 'claude' && end < stat.size) {
        const start = Math.max(end, stat.size - tailSize);
        for await (const record of records(handle, { start, end: stat.size, tail: true, matcher })) {
          Object.assign(titles, claudeTitle(record));
        }
      }
    } finally { await handle.close(); }
    if (!nativeIdPattern.test(nativeId || '')) return null;
    const indexed = index.get(nativeId.toLowerCase());
    const title = compact(indexed?.thread_name, 120) || titles.custom || titles.generated || compact(first?.text, 72);
    if (!title) return null;
    return { ...source, id: idFor(providerId, nativeId), inode: stat.ino, device: stat.dev,
      title, preview: compact(first?.text, 250), createdAt: startedAt || first?.createdAt || stat.mtime.toISOString(),
      updatedAt: date(indexed?.updated_at) || stat.mtime.toISOString() };
  }

  async function scan(providerId) {
    const source = sources[providerId];
    const defaultCwd = providerId === 'codex' ? path.resolve(dataDir, 'provider-workspace') : cwd;
    const homeName = homes[providerId] || process.env[source.homeEnv] || path.join(os.homedir(), '.' + providerId);
    const home = await fs.realpath(path.resolve(defaultCwd, homeName)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    const found = new Map();
    let skipped = 0;
    if (!home) { catalog.set(providerId, found); return { conversations: [], skipped }; }
    const files = [];
    for (const [name, depth] of source.roots) {
      const directory = path.join(home, name);
      const entry = await fs.lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (entry?.isDirectory()) await collectFiles(directory, depth, files);
    }
    const index = providerId === 'codex' ? await codexIndex(home) : new Map();
    for (let i = 0; i < files.length; i += 6) {
      const results = await Promise.allSettled(files.slice(i, i + 6).map(file => inspect(providerId, { file, home }, index)));
      for (const result of results) {
        if (result.status === 'rejected') { skipped += 1; continue; }
        const row = result.value;
        if (row && (!found.has(row.id) || found.get(row.id).updatedAt < row.updatedAt)) found.set(row.id, row);
      }
    }
    catalog.set(providerId, found);
    const conversations = [...found.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(({ id, title, preview, updatedAt }) => ({ id, title, preview, updatedAt }));
    return { conversations, skipped };
  }

  function validate(providerId) {
    if (typeof providerId !== 'string' || !Object.hasOwn(sources, providerId)) throw new Error('Choose Codex or Claude Code to import conversations.');
  }

  async function list(providerId) {
    validate(providerId);
    if (!pending.has(providerId)) pending.set(providerId, scan(providerId).finally(() => pending.delete(providerId)));
    return pending.get(providerId);
  }

  async function transcript(providerId, source) {
    const opened = await openHistory(source.file, source.home);
    if (!opened) return null;
    const { handle, stat } = opened;
    const messages = [];
    const itemIds = new Set();
    let bytes = 0;
    try {
      if (stat.ino !== source.inode || stat.dev !== source.device) return null;
      for await (const record of records(handle, { end: stat.size, matcher: sources[providerId].records })) {
        const message = providerId === 'codex' ? codexMessage(record) : claudeMessage(record);
        if (!message || message.itemId && itemIds.has(message.itemId)) continue;
        if (message.itemId) itemIds.add(message.itemId);
        const size = Buffer.byteLength(message.text);
        if (size > maxMessageBytes || (bytes += size) > maxTranscriptBytes) return null;
        messages.push(message);
      }
    } finally { await handle.close(); }
    const recordedRoles = new Set(messages.filter(message => !message.fallback).map(message => message.role));
    const transcript = messages.filter(message => !message.fallback || !recordedRoles.has(message.role))
      .map(({ role, text, createdAt, model }) => ({ role, text, createdAt: createdAt || source.createdAt, model }));
    if (!transcript.some(message => message.role === 'user')) return null;
    return { id: source.id, title: source.title, createdAt: source.createdAt, updatedAt: source.updatedAt, messages: transcript, bytes };
  }

  async function read(providerId, ids, importedIds) {
    validate(providerId);
    if (!Array.isArray(ids) || ids.length > maxSelection || ids.some(id => typeof id !== 'string' || !importIdPattern.test(id))) {
      throw new Error('Choose up to ' + maxSelection + ' conversations from the import list.');
    }
    const known = catalog.get(providerId);
    const conversations = [];
    const alreadyImportedIds = [];
    let skipped = 0;
    let bytes = 0;
    for (const id of new Set(ids)) {
      if (importedIds.has(id)) { alreadyImportedIds.push(id); skipped += 1; continue; }
      const row = known?.get(id);
      const item = row && await transcript(providerId, row).catch(() => null);
      if (!item || bytes + item.bytes > maxBatchBytes) { skipped += 1; continue; }
      bytes += item.bytes;
      conversations.push(item);
    }
    return { conversations, skipped, alreadyImportedIds };
  }

  return { list, read };
}

module.exports = { createProviderImport };
