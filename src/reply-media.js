'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { fileURLToPath } = require('node:url');
const { scopedPath } = require('./providers/workspace');
const { hasReference } = require('./renderer/markdown');

const scheme = 'convoke-media';
const attachmentId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const previewImageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const starts = (bytes, prefix) => bytes.subarray(0, prefix.length).equals(prefix);
const formats = {
  '.png': ['image/png', bytes => starts(bytes, Buffer.from('89504e470d0a1a0a', 'hex'))],
  '.jpg': ['image/jpeg', bytes => starts(bytes, Buffer.from('ffd8ff', 'hex'))],
  '.gif': ['image/gif', bytes => /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))],
  '.webp': ['image/webp', bytes => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'],
  '.webm': ['video/webm', bytes => starts(bytes, Buffer.from('1a45dfa3', 'hex'))],
  '.mp4': ['video/mp4', bytes => bytes.toString('ascii', 4, 8) === 'ftyp'],
  '.mov': ['video/quicktime', bytes => ['ftyp', 'moov', 'mdat', 'wide'].includes(bytes.toString('ascii', 4, 8))],
};
formats['.jpeg'] = formats['.jpg'];
formats['.m4v'] = formats['.mp4'];

function localPath(reference) {
  if (typeof reference !== 'string' || !reference || reference.length > 4096 || /[\x00-\x1f]/.test(reference)) return null;
  try {
    const file = /^file:\/\//i.test(reference) ? fileURLToPath(reference) : decodeURIComponent(reference);
    // Absolute drive-letter paths are scoped just like relative workspace paths.
    const rest = process.platform === 'win32' ? file.replace(/^[a-z]:[\\/]/i, '') : file;
    return !/[:\x00-\x1f]/.test(rest) ? file : null;
  } catch { return null; }
}

function byteRange(header, size) {
  if (!header) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || !match[1] && !match[2]) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return null;
  return { start, end };
}

function createReplyMedia({ directory, openAttachment }) {
  const links = new Map();
  async function open(root, requested, format) {
    const file = await scopedPath(root, requested);
    // Check the file type before opening so device nodes and named pipes can't block a preview.
    const checked = await fs.stat(file);
    if (!checked.isFile() || !checked.size || !Number.isSafeInteger(checked.size)) return null;
    const handle = await fs.open(file, 'r');
    try {
      const stat = await handle.stat();
      const current = await scopedPath(root, requested);
      const sameFile = current === file && stat.isFile() && checked.ino === stat.ino && checked.dev === stat.dev;
      const header = Buffer.alloc(16);
      if (sameFile && stat.size > 0) {
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        if (format[1](header.subarray(0, bytesRead))) return { file, handle, size: stat.size };
      }
      await handle.close();
      return null;
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  async function resolve({ reference, ...turn } = {}) {
    const requested = localPath(reference);
    if (!requested) return null;
    const format = formats[path.extname(requested).toLowerCase()];
    if (!format) return null;
    try {
      const root = await directory({ ...turn, reference, absolutePath: path.isAbsolute(requested) });
      if (!root) return null;
      const media = await open(root, requested, format);
      if (!media) return null;
      await media.handle.close();
      const token = randomUUID();
      links.set(token, { root, requested, format });
      if (links.size > 1024) links.delete(links.keys().next().value);
      return { url: `${scheme}://file/${token}`, mime: format[0], name: path.basename(media.file) };
    } catch { return null; }
  }

  async function openAttachmentPreview(id) {
    if (typeof id !== 'string' || !attachmentId.test(id)) return null;
    const preview = await openAttachment?.(id);
    if (!preview || previewImageTypes.has(preview.mime)) return preview;
    await preview.handle.close();
    return null;
  }

  async function resolveAttachment({ id } = {}) {
    try {
      const preview = await openAttachmentPreview(id);
      if (!preview) return null;
      await preview.handle.close();
      return `${scheme}://attachment/${id}`;
    } catch { return null; }
  }

  async function serve(request) {
    let media;
    try {
      const url = new URL(request.url);
      if (url.protocol !== scheme + ':' || url.search || url.hash || !['GET', 'HEAD'].includes(request.method)) {
        return new Response(null, { status: 404 });
      }
      const token = url.pathname.slice(1);
      const entry = url.hostname === 'file' ? links.get(token) : undefined;
      if (entry) media = await open(entry.root, entry.requested, entry.format);
      else if (url.hostname === 'attachment') media = await openAttachmentPreview(token);
      if (!media) return new Response(null, { status: 404 });
      const range = request.headers.get('range');
      const selection = byteRange(range, media.size);
      if (!selection) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${media.size}` } });
      const { start, end } = selection;
      const headers = { 'Content-Type': entry?.format[0] ?? media.mime, 'Content-Length': String(end - start + 1),
        'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
      if (range) headers['Content-Range'] = `bytes ${start}-${end}/${media.size}`;
      const status = range ? 206 : 200;
      if (request.method === 'HEAD') return new Response(null, { status, headers });
      const stream = media.handle.createReadStream({ start, end, signal: request.signal });
      const result = new Response(Readable.toWeb(stream), { status, headers });
      media = null; // The stream owns the handle after it is handed to Electron.
      return result;
    } catch { return new Response(null, { status: 404 }); }
    finally { await media?.handle.close().catch(() => {}); }
  }

  return { resolve, resolveAttachment, serve };
}

module.exports = { createReplyMedia, containsReplyMediaReference: hasReference, scheme };
