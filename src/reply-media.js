'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { fileURLToPath } = require('node:url');
const { scopedPath } = require('./providers/workspace');
const { hasReference, portableFileExtensions, fileTarget } = require('./renderer/markdown');

const scheme = 'convoke-media';
const attachmentId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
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
const rasterFormats = ['.png', '.jpg', '.gif', '.webp'].map(extension => formats[extension]);
const previewImageTypes = new Set(rasterFormats.map(([mime]) => mime));

function acceptedFormats(format) {
  if (!format) return [];
  // Some image exporters save a supported raster format under the wrong extension.
  return rasterFormats.includes(format) ? rasterFormats : [format];
}

function localPath(reference, anyPlatform = false) {
  if (typeof reference !== 'string' || !reference || reference.length > 4096 || /[\x00-\x1f]/.test(reference)) return null;
  try {
    if (/^file:\/\/(?!\/|localhost\/)/i.test(reference)) return null;
    const uri = /^file:\/\//i.test(reference);
    const winUri = /^file:\/\/(?:localhost)?\/[a-z]:[\\/]/i.test(reference);
    const decoded = uri ? fileURLToPath(reference, anyPlatform ? { windows: winUri } : undefined)
      : decodeURIComponent(reference.replace(/%(?![a-f\d]{2})/gi, '%25'));
    const windows = anyPlatform || process.platform === 'win32';
    const file = windows ? decoded.replace(/^\/(?=[a-z]:[\\/])/i, '') : decoded;
    if (/^[\\/]{2}/.test(file)) return null;
    // Absolute drive-letter paths are scoped just like relative workspace paths.
    const rest = windows ? file.replace(/^[a-z]:[\\/]/i, '') : file;
    return !/[:\x00-\x1f]/.test(rest) ? file : null;
  } catch { return null; }
}

function phoneReference(reference) {
  const requested = localPath(reference, true);
  if (!requested || requested.split(/[\\/]/).some(part => part.startsWith('.') && part !== '.')) return null;
  const name = requested.split(/[\\/]/).filter(Boolean).at(-1) ?? '';
  const ext = path.extname(name).toLowerCase();
  const format = formats[ext];
  const kind = format ? format[0].split('/')[0] : portableFileExtensions.has(ext) ? 'file'
    : !ext || /[\\/]$/.test(requested) ? 'folder' : null;
  return kind && { name, kind };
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

// Replies sometimes link a file with spaces where its name has hyphens or
// underscores. The one file that differs only that way, or in case, is meant.
const looseName = name => name.replace(/[ _-]+/g, '').toLowerCase();

async function linkedFile(root, requested) {
  try { return await scopedPath(root, requested); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const folder = await scopedPath(root, path.dirname(requested));
    const wanted = looseName(path.basename(requested));
    const matches = (await fs.readdir(folder)).filter(name => looseName(name) === wanted);
    if (matches.length !== 1) throw error;
    return scopedPath(root, path.join(folder, matches[0]));
  }
}

function createReplyMedia({ directory, viewedLocation, openAttachment }) {
  const links = new Map();
  function link(root, requested, format, name) {
    const token = randomUUID();
    links.set(token, { root, requested, format });
    if (links.size > 1024) links.delete(links.keys().next().value);
    return { url: `${scheme}://file/${token}`, mime: format[0], name };
  }
  async function location(reference, turn, desktopPreview = false) {
    const requested = localPath(desktopPreview && typeof reference === 'string' ? fileTarget(reference) : reference);
    const result = await directory({ ...turn, reference, absolutePath: Boolean(requested && path.isAbsolute(requested)),
      previewPath: desktopPreview ? requested : null,
      ...(!requested && { archivedOnly: true }) });
    return typeof result === 'string' ? requested && { root: result, requested } : result;
  }

  async function open(root, requested, allowedFormats, forPhone = false) {
    // The phone gets only the exact file it was sent.
    const find = forPhone ? scopedPath : linkedFile;
    const file = await find(root, requested);
    if (forPhone) {
      const relative = path.relative(await fs.realpath(root), file);
      if (!phoneReference(relative) || path.extname(file).toLowerCase() !== path.extname(requested).toLowerCase()) return null;
    }
    // Check the file type before opening so device nodes and named pipes can't block a preview.
    const checked = await fs.stat(file, { bigint: true });
    if (!checked.isFile() || (forPhone && checked.nlink !== 1n)) return null;
    const handle = await fs.open(file, 'r');
    try {
      const stat = await handle.stat({ bigint: true });
      const current = await find(root, requested);
      const size = Number(stat.size);
      // A Windows path stat can omit the volume ID even though the handle stat reports it.
      const sameDevice = checked.dev === stat.dev || (process.platform === 'win32' && checked.dev === 0n);
      const sameFile = current === file && stat.isFile() && Number.isSafeInteger(size) &&
        checked.ino === stat.ino && sameDevice && (!forPhone || stat.nlink === 1n);
      if (sameFile && !allowedFormats.length) return { file, handle, size };
      if (sameFile && size > 0) {
        const header = Buffer.alloc(16);
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        const signature = header.subarray(0, bytesRead);
        const format = allowedFormats.find(([, matches]) => matches(signature));
        if (format) return { file, handle, size, format };
      }
      await handle.close();
      return null;
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  // Revealing an item locally needs no preview or remote download permission.
  async function desktopItem({ reference, ...turn }) {
    const destination = await location(reference, turn, true);
    if (!destination) return null;
    const file = await linkedFile(destination.root, destination.requested);
    const stat = await fs.stat(file);
    return stat.isFile() || stat.isDirectory() ? file : null;
  }

  async function openPhoneFile({ reference, ...turn }) {
    const info = phoneReference(reference);
    if (!info || info.kind === 'folder') return null;
    const destination = await location(reference, turn);
    if (!destination) return null;
    const format = formats[path.extname(info.name).toLowerCase()];
    const media = await open(destination.root, destination.requested, acceptedFormats(format), true);
    if (!media) return null;
    const { file, handle, size } = media;
    return { file, handle, size, mime: media.format?.[0] ?? 'application/octet-stream' };
  }

  // A picture an agent opened is named by the exact path its activity recorded,
  // which is a file path and not Markdown to be decoded.
  async function resolveViewed({ reference, runId, agentId }) {
    if (typeof reference !== 'string' || !formats[path.extname(reference).toLowerCase()]?.[0].startsWith('image/')) return null;
    try {
      const destination = await viewedLocation?.({ runId, agentId, reference });
      if (!destination) return null;
      const media = await open(destination.root, destination.requested, rasterFormats);
      if (!media) return null;
      await media.handle.close();
      return link(destination.root, destination.requested, media.format, path.basename(reference));
    } catch { return null; }
  }

  async function resolve({ reference, viewed, ...turn } = {}) {
    if (viewed === true) return resolveViewed({ reference, ...turn });
    const original = typeof reference === 'string' && localPath(fileTarget(reference), true);
    if (!original) return null;
    const name = original.split(/[\\/]/).at(-1);
    const format = formats[path.extname(name).toLowerCase()];
    if (!format) return null;
    try {
      const destination = await location(reference, turn, true);
      if (!destination) return null;
      const { root, requested } = destination;
      const media = await open(root, requested, acceptedFormats(format));
      if (!media) return null;
      await media.handle.close();
      return link(root, requested, media.format, name);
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

  // Saving and dragging a picture start from the address the window was given,
  // so they reach only what it can already show.
  async function item(address) {
    let media;
    try {
      const url = new URL(address);
      if (url.protocol !== scheme + ':' || url.search || url.hash) return null;
      const token = url.pathname.slice(1);
      const entry = url.hostname === 'file' ? links.get(token) : undefined;
      if (entry) media = await open(entry.root, entry.requested, [entry.format]);
      else if (url.hostname === 'attachment') media = await openAttachmentPreview(token);
      if (!media) return null;
      // Attachments are kept in private storage, so only their contents leave it.
      return { mime: entry?.format[0] ?? media.mime, ...(entry ? { file: media.file } : { data: await media.handle.readFile() }) };
    } catch { return null; }
    finally { await media?.handle.close().catch(() => {}); }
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
      if (entry) media = await open(entry.root, entry.requested, [entry.format]);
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

  return { resolve, resolveAttachment, item, serve, openPhoneFile, desktopItem };
}

module.exports = { createReplyMedia, containsReplyMediaReference: hasReference, scheme, phoneReference, byteRange };
