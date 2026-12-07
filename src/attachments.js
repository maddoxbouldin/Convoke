'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const maxFileBytes = 5 * 1024 * 1024;
// Bound the raw buffers kept in the main process while files are staged.
const draftMemoryLimit = 48 * 1024 * 1024;
const draftFileLimit = 96;
// Preserve room in the provider payload by limiting automatic history carryover.
const historyFileBudget = 8;
const historyBytesBudget = 16 * 1024 * 1024;
const maxTextBytes = 512 * 1024;
const maxSelectionBytes = 32 * 1024;
const idFormat = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const binaryMime = 'application/octet-stream';
const utf8 = new TextDecoder('utf-8', { fatal: true });

function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6))) return 'image/gif';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function plainText(bytes) {
  if (bytes.length > maxTextBytes) return null;
  try {
    const text = utf8.decode(bytes);
    return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ? null : text;
  } catch { return null; }
}

function attachmentType(bytes) {
  const image = imageType(bytes);
  if (image) return image;
  if (bytes.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  return plainText(bytes) === null ? binaryMime : 'text/plain';
}

function createAttachmentStore(dataDir) {
  const directory = path.join(dataDir, 'Attachments');
  const staged = new Map();
  let draftBytes = 0;

  function file(id) {
    if (typeof id !== 'string' || !idFormat.test(id)) throw new Error('Invalid attachment.');
    return path.join(directory, id + '.blob');
  }

  async function discard({ id } = {}) {
    const entry = staged.get(id);
    if (!entry) return;
    if (entry.commit) {
      await entry.commit;
      if (staged.get(id) !== entry) return;
      await remove([id]);
    }
    staged.delete(id);
    draftBytes -= entry.bytes.length;
  }

  function checkDraftRoom(size) {
    if (staged.size >= draftFileLimit || draftBytes + size > draftMemoryLimit) {
      throw new Error('Up to 48 MB and 96 files can be open across all drafts. Send or remove attachments and try again.');
    }
  }

  function storeDraft(content, name, mime, kind) {
    const metadata = { id: randomUUID(), name, mime, size: content.length, ...(kind && { kind }) };
    staged.set(metadata.id, { metadata, bytes: content });
    draftBytes += content.length;
    return metadata;
  }

  function stage({ name, bytes } = {}) {
    if (!ArrayBuffer.isView(bytes) || bytes.byteLength > maxFileBytes) throw new Error('Attachments can be up to 5 MB each.');
    const displayName = String(name || 'Attachment').replace(/.*[\\/]/, '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 180) || 'Attachment';
    checkDraftRoom(bytes.byteLength);
    const content = Buffer.from(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    return storeDraft(content, displayName, attachmentType(content));
  }

  function stageSelection({ text } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.includes('\0')) throw new Error('Choose some text to add to chat.');
    const size = Buffer.byteLength(text);
    if (size > maxSelectionBytes) throw new Error('Select up to 32 KB of text at a time.');
    checkDraftRoom(size);
    return storeDraft(Buffer.from(text), 'Selection', 'text/plain', 'selection');
  }

  async function persist(ids = []) {
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw new Error('Invalid attachment list.');
    const entries = ids.map(id => staged.get(id));
    if (entries.some(entry => !entry)) throw new Error('An attachment is no longer available. Add it again and retry.');
    if (!entries.length) return [];
    await fs.mkdir(directory, { recursive: true });
    if (!(await fs.lstat(directory)).isDirectory()) throw new Error('The attachment folder is unavailable.');
    await Promise.all(entries.map(entry => {
      entry.commit ??= fs.writeFile(file(entry.metadata.id), entry.bytes, { flag: 'wx' }).catch(error => {
        entry.commit = null;
        throw error;
      });
      return entry.commit;
    }));
    return entries.map(entry => entry.metadata);
  }

  function sent(ids) {
    for (const id of ids ?? []) {
      const entry = staged.get(id);
      if (!entry?.commit) continue;
      staged.delete(id);
      draftBytes -= entry.bytes.length;
    }
  }

  async function read(id) {
    const draft = staged.get(id);
    if (draft) return draft.bytes;
    const filename = file(id);
    if (!(await fs.lstat(directory)).isDirectory() || !(await fs.lstat(filename)).isFile()) throw new Error('Attachment is unavailable.');
    const handle = await fs.open(filename, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxFileBytes) throw new Error('Attachment is unavailable.');
      const bytes = Buffer.alloc(info.size);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length);
      if (bytesRead !== bytes.length) throw new Error('Attachment is incomplete.');
      return bytes;
    } finally { await handle.close(); }
  }

  async function preview({ id } = {}) {
    const bytes = await read(id);
    const mime = imageType(bytes);
    return mime ? `data:${mime};base64,${bytes.toString('base64')}` : null;
  }

  async function forProvider(attachments = [], { binaryReferences = false } = {}) {
    const textFiles = [];
    const selections = [];
    const media = [];
    const binaryFiles = [];
    const missing = [];
    let textBudget = 72_000;
    for (const item of attachments) {
      let bytes;
      try {
        bytes = await read(item.id);
        if (item.kind === 'selection' && bytes.length > maxSelectionBytes) {
          throw new Error('The selection changed on disk. Add it again and retry.');
        }
      } catch (error) {
        if (item.current) throw error;
        missing.push(item.name);
        continue;
      }
      if (item.mime === 'text/plain') {
        const text = new TextDecoder().decode(bytes);
        if (item.kind === 'selection') {
          selections.push(text);
          continue;
        }
        const size = Math.min(textBudget, 32_000);
        textBudget -= Math.min(text.length, size);
        textFiles.push({ file: item.name, content: text.slice(0, size), ...(text.length > size && { truncated: true }) });
      } else if (item.mime === binaryMime) {
        const draft = staged.get(item.id);
        if (binaryReferences && draft?.commit) await draft.commit;
        const reference = binaryReferences && (!draft || draft.commit) ? file(item.id) : undefined;
        binaryFiles.push({ name: item.name, mime: binaryMime, size: bytes.length, ...(reference && { path: reference }) });
      } else {
        const mime = attachmentType(bytes);
        if (mime !== item.mime) throw new Error('An attachment changed on disk.');
        media.push({ name: item.name, mime, base64: bytes.toString('base64') });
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

  return { stage, stageSelection, persist, discard, sent, preview, forProvider, remove };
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
  let size = files.reduce((sum, item) => sum + item.size, 0);
  const included = new Set(files.map(item => item.id));
  for (const message of [...history].reverse()) {
    for (const item of message.attachments ?? []) {
      if (files.length >= historyFileBudget) return files;
      if (included.has(item.id) || size + item.size > historyBytesBudget) continue;
      files.push(item);
      size += item.size;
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
