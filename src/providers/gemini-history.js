'use strict';

const { splitSuggestion } = require('../reply-suggestion');

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { nativeIdPattern } = require('../native-conversations');

function geminiHome() {
  return path.resolve(process.env.GEMINI_CLI_HOME || os.homedir(), '.gemini');
}

async function projectPaths(home, requestedCwd) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || path.basename(home) !== '.gemini') throw new Error('Invalid Gemini profile.');
  home = await fs.realpath(home);
  const key = process.platform === 'win32' ? home.toLowerCase() : home;
  const slug = 'convoke-chats-' + createHash('sha256').update(key).digest('hex').slice(0, 16);
  const cwd = path.join(home, 'convoke', 'workspaces', slug);
  if (requestedCwd && path.relative(cwd, requestedCwd)) throw new Error('Invalid Gemini workspace.');
  const bucket = path.join(home, 'tmp', slug);
  return { home, cwd, slug, bucket, chats: path.join(bucket, 'chats') };
}

async function checkedDirectory(dir, create) {
  if (create) await fs.mkdir(dir, { mode: 0o700 }).catch(err => { if (err.code !== 'EEXIST') throw err; });
  if (!(await fs.lstat(dir)).isDirectory() || path.relative(dir, await fs.realpath(dir))) throw new Error('Invalid Gemini session directory.');
}

// Mount only this project's recording directory in the ephemeral CLI profile.
// Gemini's ProjectRegistry discovers its native project by the .project_root
// ownership marker and manages projects.json itself when the user opens the CLI.
async function mountGeminiChats(settingsDir, native) {
  const project = await projectPaths(native.home || geminiHome(), native.cwd);
  const { home, cwd, slug, bucket, chats } = project;
  for (const dir of [path.join(home, 'convoke'), path.dirname(cwd), cwd, path.dirname(bucket), bucket]) {
    await checkedDirectory(dir, !native.id);
  }
  const marker = path.join(bucket, '.project_root');
  if (!native.id) {
    await fs.writeFile(marker, cwd, { flag: 'wx', mode: 0o600 }).catch(err => { if (err.code !== 'EEXIST') throw err; });
  }
  if (!(await fs.lstat(marker)).isFile() || path.relative(cwd, (await fs.readFile(marker, 'utf8')).trim())) {
    throw new Error('Unexpected Gemini project owner.');
  }
  await checkedDirectory(chats, !native.id);
  const localBucket = path.join(settingsDir, 'tmp', slug);
  await fs.mkdir(localBucket, { recursive: true, mode: 0o700 });
  await fs.symlink(chats, path.join(localBucket, 'chats'), process.platform === 'win32' ? 'junction' : 'dir');
  return project;
}

async function conversationRows(records, id) {
  let sessionId, kind;
  const rows = new Map();
  function add(row) {
    if (row && typeof row.id === 'string' && typeof row.type === 'string') rows.set(row.id, row);
  }
  for await (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const meta = record.$set || record;
    if (typeof meta.sessionId === 'string') sessionId = meta.sessionId;
    if (typeof meta.kind === 'string') kind = meta.kind;
    if (Array.isArray(meta.messages)) {
      if (record.$set) rows.clear();
      meta.messages.forEach(add);
    }
    if (typeof record.$rewindTo === 'string') {
      let deleting = !rows.has(record.$rewindTo);
      for (const key of rows.keys()) {
        if (key === record.$rewindTo) deleting = true;
        if (deleting) rows.delete(key);
      }
    }
    const patch = record.$patch;
    if (patch) {
      for (const update of [patch, ...(Array.isArray(patch.updates) ? patch.updates : [])]) {
        if (update && rows.has(update.id) && Object.hasOwn(update, 'content')) rows.get(update.id).content = update.content;
      }
      if (Array.isArray(patch.removeIds)) for (const key of patch.removeIds) rows.delete(key);
      if (Array.isArray(patch.orderIds)) for (const key of patch.orderIds) {
        const row = rows.get(key);
        if (row) { rows.delete(key); rows.set(key, row); }
      }
    }
    add(record);
  }
  if (sessionId !== id || kind === 'subagent') return null;
  const messages = [];
  let total = 0;
  for (const row of rows.values()) {
    if (row.type !== 'user' && row.type !== 'gemini') continue;
    const content = row.content;
    const text = (typeof content === 'string' ? content : Array.isArray(content)
      ? content.map(part => typeof part === 'string' ? part : typeof part?.text === 'string' && !part.thought ? part.text : '').join('') : '').trim();
    if (!text || row.type === 'user' && /^(?:<session_context>|<hook_context>)/.test(text)) continue;
    const bytes = Buffer.byteLength(text);
    total += bytes;
    if (bytes > 256 * 1024 || total > 4 * 1024 * 1024) return null;
    messages.push({ itemId: row.id, role: row.type === 'user' ? 'user' : 'assistant',
      ...(row.type === 'user' ? { text } : splitSuggestion(text)),
      createdAt: Number.isFinite(Date.parse(row.timestamp)) ? new Date(row.timestamp).toISOString() : undefined,
      ...(row.type === 'gemini' && typeof row.model === 'string' && { model: row.model.slice(0, 300) }) });
  }
  return messages;
}

async function* recordings(chats, id) {
  await checkedDirectory(chats, false);
  for (const entry of await fs.readdir(chats, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith('session-') && entry.name.endsWith('-' + id.slice(0, 8) + '.jsonl')) {
      yield path.join(chats, entry.name);
    }
  }
}

async function confirmGeminiRecording({ chats }, id) {
  for await (const file of recordings(chats, id)) {
    const handle = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const head = Buffer.alloc(2048);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      const line = head.toString('utf8', 0, bytesRead).split('\n')[0];
      try {
        const meta = JSON.parse(line);
        if (meta.sessionId === id && meta.kind !== 'subagent') return true;
      } catch { /* A different or incomplete recording. */ }
    } finally { await handle.close(); }
  }
  return false;
}

async function readGeminiHistory({ id, home = geminiHome(), cwd: requestedCwd }, { openHistory, records }) {
  if (typeof id !== 'string' || !nativeIdPattern.test(id)) return null;
  try {
    const { home: root, cwd, chats } = await projectPaths(home, requestedCwd);
    await checkedDirectory(cwd, false);
    for await (const file of recordings(chats, id)) {
      const opened = await openHistory(file, root);
      if (!opened) continue;
      const { handle, stat } = opened;
      try {
        if (stat.size > 32 * 1024 * 1024) continue;
        const messages = await conversationRows(records(handle, { end:stat.size }), id);
        if (messages) return { nativeId: id, home: root, cwd, messages };
      } finally { await handle.close(); }
    }
  } catch { /* An unavailable or invalid native session cannot be handed off. */ }
  return null;
}

module.exports = { geminiHome, mountGeminiChats, confirmGeminiRecording, readGeminiHistory };
