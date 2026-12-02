'use strict';

const fs = require('node:fs');
const path = require('node:path');

const idPattern = /^[a-zA-Z0-9_-]{1,100}$/;

function directory(target) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Unsafe session log directory: ' + target);
  return true;
}

function header(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(8192);
    const chunks = [];
    let length;
    while ((length = fs.readSync(fd, buffer, 0, buffer.length)) > 0) {
      const part = buffer.subarray(0, length);
      const newline = part.indexOf(10);
      if (!chunks.length) {
        // The writer places the potentially very large prompt after all ownership fields.
        const prompt = part.indexOf(',"prompt":');
        if (prompt > 0 && (newline < 0 || prompt < newline)) {
          try {
            const meta = JSON.parse(part.toString('utf8', 0, prompt) + '}');
            if (meta.conversationId && meta.runId && meta.callId) return meta;
          } catch { /* Fall back to the complete first record. */ }
        }
      }
      if (newline >= 0) {
        chunks.push(part.subarray(0, newline));
        try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
      }
      chunks.push(Buffer.from(part));
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function owned(file, provider, id, runId, callId) {
  const record = header(file);
  return record?.type === 'session_started' && record.version === 1 && record.provider === provider &&
    record.conversationId === id && record.runId === runId && record.callId === callId;
}

// Preflight every directory before unlinking anything. Never recurse through a link
// or remove unknown files, including unrelated JSONL files in a managed directory.
function prepareConversationLogRemoval(id, roots) {
  if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('Invalid conversation ID.');
  const files = new Map();
  const directories = new Set();
  const matchedRoots = {};
  for (const [provider, locations] of Object.entries(roots)) {
    for (const root of locations) {
      if (!path.isAbsolute(root)) throw new Error('The provider session root must be absolute.');
      const base = path.resolve(root);
      if (!directory(path.dirname(base)) || !directory(base)) continue;
      const chatDir = path.resolve(base, id);
      if (path.dirname(chatDir) !== base || !directory(chatDir)) continue;
      const realBase = fs.realpathSync.native(base);
      let matchedChat = false;
      for (const entry of fs.readdirSync(chatDir, { withFileTypes: true })) {
        if (!idPattern.test(entry.name)) continue;
        const runDir = path.join(chatDir, entry.name);
        if (entry.isSymbolicLink()) throw new Error('Unsafe session log directory: ' + runDir);
        if (!entry.isDirectory() || !directory(runDir)) continue;
        let matchedRun = false;
        for (const item of fs.readdirSync(runDir, { withFileTypes: true })) {
          const callId = path.basename(item.name, '.jsonl');
          if (!idPattern.test(callId) || item.name !== callId + '.jsonl' || !item.isFile() || item.isSymbolicLink()) continue;
          const file = path.join(runDir, item.name);
          if (owned(file, provider, id, entry.name, callId)) {
            files.set(file, { expected: path.join(realBase, id, entry.name, item.name), provider, runId: entry.name, callId });
            matchedRun = matchedChat = true;
          }
        }
        if (matchedRun) directories.add(runDir);
      }
      if (matchedChat) {
        directories.add(chatDir);
        (matchedRoots[provider] ??= []).push(base);
      }
    }
  }
  function purge() {
    for (const [file, { expected, provider, runId, callId }] of files) {
      try {
        if (path.relative(fs.realpathSync.native(file), expected) !== '') throw new Error('The session log location changed: ' + file);
        if (owned(file, provider, id, runId, callId)) fs.unlinkSync(file);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    for (const dir of directories) {
      try { fs.rmdirSync(dir); } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      }
    }
  }
  return { roots: matchedRoots, purge };
}

module.exports = { prepareConversationLogRemoval };
