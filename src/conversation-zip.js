'use strict';

const { randomUUID } = require('node:crypto');
const { constants, createWriteStream, promises: fs } = require('node:fs');
const path = require('node:path');
const { compose, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { crc32 } = require('node:zlib');
const yauzl = require('yauzl');
const yazl = require('yazl');

const maxEntries = 250_000;
const reservedName = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const unsafeNameCharacters = /[\\:*?"<>|\x00-\x1f\x7f]/;

function addEntryName(names, name) {
  if (typeof name !== 'string' || Buffer.byteLength(name) > 4096 || unsafeNameCharacters.test(name) ||
      name.split('/').some(part => !part || /[. ]$/.test(part) || reservedName.test(part))) {
    throw new Error('The ZIP contains an unsafe entry name.');
  }
  const normalized = name.normalize('NFC').toLowerCase();
  if (names.has(normalized)) throw new Error('The ZIP contains duplicate entry names.');
  if (names.size >= maxEntries) throw new Error('The ZIP has too many entries to open safely.');
  names.add(normalized);
}

async function openRegularFile(filename, expected) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
  const file = await fs.open(filename, flags);
  try {
    const actual = await file.stat();
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino ||
        actual.size !== expected.size || actual.mtimeMs !== expected.mtimeMs) {
      throw new Error('An input file changed while the ZIP was being written.');
    }
    return file.createReadStream();
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function writeConversationZip(filename, entries) {
  const temporary = path.join(path.dirname(filename), '.convoke-transfer-' + randomUUID() + '.tmp');
  const zip = new yazl.ZipFile();
  const names = new Set();
  let activeFile;
  let writeError;
  zip.on('error', error => zip.outputStream.destroy(error));
  const written = pipeline(zip.outputStream, createWriteStream(temporary, { flags: 'wx', mode: 0o600, flush: true }));
  void written.catch(error => {
    writeError = error;
    activeFile?.destroy();
  });
  try {
    for await (const { name, path: source, data, compress } of entries) {
      if (writeError) throw writeError;
      addEntryName(names, name);
      const options = { mode: 0o100600, compressionLevel: compress === false ? 0 : 3 };
      if (source !== undefined && data === undefined) {
        const stats = await fs.lstat(source);
        if (!stats.isFile()) throw new Error('Only regular files can be included in the ZIP.');
        zip.addReadStreamLazy(name, { ...options, size: stats.size, mtime: stats.mtime }, callback => {
          void openRegularFile(source, stats).then(stream => {
            if (zip.outputStream.destroyed) {
              stream.destroy();
              callback(writeError || new Error('Writing the ZIP was interrupted.'));
              return;
            }
            activeFile = stream;
            stream.on('error', error => zip.outputStream.destroy(error));
            stream.once('close', () => { if (activeFile === stream) activeFile = undefined; });
            callback(null, stream);
          }, callback);
        });
      } else if (source === undefined && (typeof data === 'string' || data instanceof Uint8Array)) {
        zip.addBuffer(Buffer.isBuffer(data) ? data : Buffer.from(data), name, options);
      } else {
        throw new Error('Each ZIP entry needs one input file or a block of data.');
      }
    }
    zip.end();
    await written;
    await fs.rename(temporary, filename);
  } catch (error) {
    zip.outputStream.destroy();
    activeFile?.destroy();
    await written.catch(() => {});
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function checkedEntryStream(source, expected) {
  let checksum = 0;
  let size = 0;
  return compose(source, new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      checksum = crc32(chunk, checksum);
      callback(null, chunk);
    },
    flush(callback) {
      if (size !== expected.uncompressedSize || checksum !== expected.crc32) {
        callback(new Error('A ZIP entry failed its integrity check.'));
      } else callback();
    },
  }));
}

async function openConversationZip(filename) {
  const zip = await yauzl.openPromise(filename, { autoClose: false, lazyEntries: true, strictFileNames: true });
  const entries = new Map();
  const records = new Map();
  const names = new Set();
  const activeStreams = new Set();
  let readError;
  zip.on('error', error => { readError = error; });
  const closed = new Promise(resolve => zip.once('close', resolve));

  async function close() {
    for (const stream of activeStreams) stream.destroy();
    zip.close();
    await closed;
  }

  try {
    if (zip.entryCount > maxEntries) throw new Error('The ZIP has too many entries to open safely.');
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      addEntryName(names, name);
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      if ((mode !== 0 && mode !== 0o100000) || (entry.externalFileAttributes & 0x10)) {
        throw new Error('The ZIP may contain only regular files.');
      }
      if (entry.isEncrypted() || (entry.compressionMethod !== 0 && entry.compressionMethod !== 8)) {
        throw new Error('The ZIP uses unsupported encryption or compression.');
      }
      if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0) {
        throw new Error('The ZIP has an invalid entry size.');
      }
      entries.set(name, { size: entry.uncompressedSize, crc32: entry.crc32 });
      records.set(name, entry);
    }
  } catch (error) {
    await close();
    throw error;
  }

  async function open(name) {
    if (readError) throw readError;
    const entry = records.get(name);
    if (!entry) throw new Error('A required ZIP entry is missing.');
    const stream = checkedEntryStream(await zip.openReadStreamPromise(entry), entry);
    activeStreams.add(stream);
    stream.once('close', () => activeStreams.delete(stream));
    return stream;
  }

  return { entries, open, close };
}

module.exports = { writeConversationZip, openConversationZip };
