'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Bound each IPC transfer while streaming an attachment of any size.
const chunkBytes = 1024 * 1024;
const idFormat = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const binaryMime = 'application/octet-stream';
const controlCharacters = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const noFollow = constants.O_NOFOLLOW ?? 0;

// Some Windows versions of libuv report a zero volume ID for path
// metadata, even when a handle to the same file reports the real ID.
function pathMatchesHandle(entry, handle) {
  const sameVolume = entry.dev === handle.dev || (process.platform === 'win32' && entry.dev === 0n);
  return entry.isFile() && handle.isFile() && entry.ino === handle.ino && sameVolume;
}

function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6))) return 'image/gif';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

async function filePrefix(handle) {
  const bytes = Buffer.alloc(12);
  let size = 0;
  while (size < bytes.length) {
    const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
    if (!bytesRead) break;
    size += bytesRead;
  }
  return bytes.subarray(0, size);
}

function mediaType(prefix) {
  return imageType(prefix) || (prefix.toString('latin1', 0, 5) === '%PDF-' ? 'application/pdf' : null);
}

async function isPlainText(handle) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  for (;;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    try {
      const text = bytesRead ? decoder.decode(chunk.subarray(0, bytesRead), { stream: true }) : decoder.decode();
      if (controlCharacters.test(text)) return false;
    } catch {
      return false;
    }
    if (!bytesRead) return true;
    position += bytesRead;
  }
}

function createAttachmentStore(dataDir) {
  const directory = path.join(dataDir, 'Attachments');
  const drafts = path.join(directory, '.drafts');
  const staged = new Map();
  let cleanupPromise;
  let closed = false;

  function file(id) {
    if (typeof id !== 'string' || !idFormat.test(id)) throw new Error('Invalid attachment.');
    return path.join(directory, id + '.blob');
  }

  async function directoryPresent(filename) {
    return (await fs.lstat(filename).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    }))?.isDirectory() === true;
  }

  async function clearUnsentFiles() {
    if (!await directoryPresent(directory) || !await directoryPresent(drafts)) return;
    for (const entry of await fs.readdir(drafts, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.part') && idFormat.test(entry.name.slice(0, -5))) {
        await fs.rm(path.join(drafts, entry.name), { force: true });
      }
    }
  }

  function cleanup() {
    cleanupPromise ??= clearUnsentFiles().catch(error => {
      cleanupPromise = undefined;
      throw error;
    });
    return cleanupPromise;
  }

  function writing(entry, operation) {
    if (entry.operation) throw new Error('This attachment is already being written.');
    const pending = operation().finally(() => { entry.operation = null; });
    entry.operation = pending;
    return pending;
  }

  async function openKnownFile(filename, flags, identity) {
    if (!await directoryPresent(directory) || path.dirname(filename) === drafts && !await directoryPresent(drafts)) {
      throw new Error('Attachment is unavailable.');
    }
    const before = await fs.lstat(filename, { bigint: true });
    if (!before.isFile() || (identity && !pathMatchesHandle(before, identity))) throw new Error('An attachment changed on disk.');
    const handle = await fs.open(filename, flags | noFollow);
    try {
      const info = await handle.stat({ bigint: true });
      // Both handle snapshots must still agree on the full identity.
      if (!pathMatchesHandle(before, info) || (identity && (info.ino !== identity.ino || info.dev !== identity.dev))) {
        throw new Error('An attachment changed on disk.');
      }
      return { handle, size: Number(info.size) };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async function appendDraft(entry, content) {
    const { handle } = await openKnownFile(entry.draft, constants.O_WRONLY | constants.O_APPEND, entry.identity);
    try { await handle.appendFile(content); }
    finally { await handle.close(); }
  }

  async function begin({ name } = {}) {
    if (closed) throw new Error('The attachment store is closed.');
    const id = randomUUID();
    const displayName = String(name || 'Attachment').replace(/.*[\\/]/, '').replace(/[\x00-\x1f\x7f]/g, '') || 'Attachment';
    const entry = { name: displayName, draft: path.join(drafts, id + '.part') };
    staged.set(id, entry);
    try {
      await writing(entry, async () => {
        await cleanupPromise;
        await fs.mkdir(directory, { recursive: true });
        if (!await directoryPresent(directory)) throw new Error('The attachment folder is unavailable.');
        await fs.mkdir(drafts, { recursive: true });
        if (!await directoryPresent(drafts)) throw new Error('The draft attachment folder is unavailable.');
        const handle = await fs.open(entry.draft, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
        try { entry.identity = await handle.stat({ bigint: true }); }
        finally { await handle.close(); }
      });
    } catch (error) {
      staged.delete(id);
      throw error;
    }
    return { id };
  }

  async function append({ id, bytes } = {}) {
    const entry = staged.get(id);
    if (closed || !entry || entry.metadata) throw new Error('This attachment is no longer being written.');
    if (!ArrayBuffer.isView(bytes) || bytes.byteLength > chunkBytes) throw new Error('Invalid attachment chunk.');
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    await writing(entry, () => appendDraft(entry, buffer));
  }

  async function finish({ id } = {}) {
    const entry = staged.get(id);
    if (closed || !entry) throw new Error('This attachment is no longer available.');
    if (entry.metadata) return entry.metadata;
    return writing(entry, async () => {
      const { handle, size } = await openKnownFile(entry.draft, constants.O_RDONLY, entry.identity);
      try {
        const media = mediaType(await filePrefix(handle));
        const mime = media || (await isPlainText(handle) ? 'text/plain' : binaryMime);
        entry.metadata = { id, name: entry.name, mime, size };
        return entry.metadata;
      } finally { await handle.close(); }
    });
  }

  async function discard({ id } = {}) {
    const entry = staged.get(id);
    if (!entry || entry.sending) return;
    staged.delete(id);
    await entry.operation?.catch(() => {});
    const filename = entry.committed ? file(id) : entry.draft;
    if (!entry.identity || !await directoryPresent(directory) || filename === entry.draft && !await directoryPresent(drafts)) return;
    const info = await fs.lstat(filename, { bigint: true }).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (info && pathMatchesHandle(info, entry.identity)) await fs.rm(filename, { force: true });
  }

  async function stage({ name, bytes } = {}) {
    if (!ArrayBuffer.isView(bytes)) throw new Error('Invalid attachment bytes.');
    const { id } = await begin({ name });
    try {
      const content = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let offset = 0; offset < content.length; offset += chunkBytes) {
        await append({ id, bytes: content.subarray(offset, offset + chunkBytes) });
      }
      return await finish({ id });
    } catch (error) {
      await discard({ id });
      throw error;
    }
  }

  async function stageSelection({ text } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.includes('\0')) throw new Error('Choose some text to add to chat.');
    const { id } = await begin({ name: 'Selection' });
    try {
      const entry = staged.get(id);
      await writing(entry, () => appendDraft(entry, text));
      entry.metadata = { id, name: entry.name, mime: 'text/plain', size: Buffer.byteLength(text), kind: 'selection' };
      return entry.metadata;
    } catch (error) {
      await discard({ id });
      throw error;
    }
  }

  async function persist(ids = []) {
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw new Error('Invalid attachment list.');
    if (closed) throw new Error('The attachment store is closed.');
    const entries = ids.map(id => staged.get(id));
    if (entries.some(entry => !entry?.metadata)) throw new Error('An attachment is no longer available. Add it again and retry.');
    if (entries.some(entry => entry.sending)) throw new Error('An attachment is already being sent.');
    if (!entries.length) return [];
    for (const entry of entries) entry.sending = true;
    const results = await Promise.allSettled(entries.map(async entry => {
      if (entry.committed) return;
      await writing(entry, async () => {
        const { handle } = await openKnownFile(entry.draft, constants.O_RDONLY, entry.identity);
        await handle.close();
        await fs.rename(entry.draft, file(entry.metadata.id));
        entry.committed = true;
      });
    }));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) {
      sendFailed(ids);
      throw failed.reason;
    }
    return entries.map(entry => entry.metadata);
  }

  function sent(ids) {
    for (const id of ids ?? []) {
      const entry = staged.get(id);
      if (entry?.committed && entry.sending) staged.delete(id);
    }
  }

  function sendFailed(ids) {
    for (const id of ids ?? []) {
      const entry = staged.get(id);
      if (entry) entry.sending = false;
    }
  }

  async function openAttachment(id) {
    const stored = file(id);
    const draft = staged.get(id);
    if (draft) {
      if (!draft.metadata) throw new Error('Attachment is unavailable.');
      await draft.operation;
    }
    const filename = draft && !draft.committed ? draft.draft : stored;
    const opened = await openKnownFile(filename, constants.O_RDONLY, draft?.identity);
    return { ...opened, ...(filename === stored && { stored }) };
  }

  async function openPreview(id, storedOnly = false) {
    const { handle, size } = storedOnly ? await openKnownFile(file(id), constants.O_RDONLY) : await openAttachment(id);
    try {
      if (storedOnly && (await handle.stat()).nlink !== 1) {
        await handle.close();
        return null;
      }
      const mime = imageType(await filePrefix(handle));
      if (mime) return { handle, size, mime };
    } catch (error) {
      await handle.close();
      throw error;
    }
    await handle.close();
    return null;
  }

  async function forProvider(attachments = [], { binaryReferences = false, pdfReferences = false } = {}) {
    const textFiles = [];
    const selections = [];
    const media = [];
    const binaryFiles = [];
    const missing = [];
    for (const item of attachments) {
      let opened;
      try {
        opened = await openAttachment(item.id);
      } catch (error) {
        if (item.current) throw error;
        missing.push(item.name);
        continue;
      }
      const { handle, size, stored } = opened;
      try {
        if (item.mime === 'text/plain') {
          const text = await handle.readFile('utf8');
          if (item.kind === 'selection') selections.push(text);
          else textFiles.push({ file: item.name, content: text });
        } else if (item.mime === binaryMime) {
          binaryFiles.push({ name: item.name, mime: binaryMime, size, ...(binaryReferences && stored && { path: stored }) });
        } else {
          const mime = mediaType(await filePrefix(handle));
          if (mime !== item.mime) throw new Error('An attachment changed on disk.');
          if (mime === 'application/pdf' && binaryReferences && pdfReferences) {
            if (!stored) throw new Error('The PDF is not saved yet.');
            binaryFiles.push({ name: item.name, mime, size, path: stored });
          } else media.push({ name: item.name, mime, base64: (await handle.readFile()).toString('base64') });
        }
      } finally {
        await handle.close();
      }
    }
    return { media, textFiles, selections, missing, ...(binaryFiles.length && { binaryFiles }) };
  }

  async function remove(ids) {
    if (!ids.length) return;
    const stats = await fs.lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!stats?.isDirectory()) return;
    await Promise.all(ids.filter(id => idFormat.test(id)).map(id => fs.rm(file(id), { force: true })));
  }

  async function close() {
    closed = true;
    await Promise.allSettled([cleanupPromise, ...[...staged.values()].map(entry => entry.operation)]);
    await clearUnsentFiles();
    staged.clear();
  }

  return { begin, append, finish, stage, stageSelection, persist, discard, sent, sendFailed, openPreview, forProvider, remove, cleanup, close };
}

function anthropicContent(prompt, media = []) {
  if (!media.length) return prompt;
  return [{ type: 'text', text: prompt }, ...media.map(({ mime, base64 }) => ({
    type: mime === 'application/pdf' ? 'document' : 'image',
    source: { type: 'base64', media_type: mime, data: base64 },
  }))];
}

function collectAttachments(current, history) {
  const files = current.map(item => ({ ...item, current: true }));
  const included = new Set(files.map(item => item.id));
  for (const message of [...history].reverse()) {
    for (const item of message.attachments ?? []) {
      if (included.has(item.id)) continue;
      files.push(item);
      included.add(item.id);
    }
  }
  return files;
}

function imageUrl({ mime, base64 }) { return `data:${mime};base64,${base64}`; }

function chatImageContent(prompt, media = []) {
  return media.length ? [{ type: 'text', text: prompt }, ...media.map(item => ({
    type: 'image_url', image_url: { url: imageUrl(item) },
  }))] : prompt;
}

function referencedAttachments(conversations) {
  const ids = new Set();
  for (const conversation of conversations) {
    for (const lane of [conversation, ...(conversation.agentChats ?? [])]) {
      for (const id of lane.alternateAttachmentIds ?? []) ids.add(id);
      for (const message of [...(lane.messages ?? []), ...(lane.queuedMessages ?? [])]) {
        for (const entry of message.attachments ?? []) ids.add(entry.id);
      }
    }
  }
  return ids;
}

module.exports = { createAttachmentStore, anthropicContent, collectAttachments, chatImageContent, imageUrl, referencedAttachments, binaryMime };
