'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const realpath = require('node:util').promisify(require('node:fs').realpath.native);

const tools = [
  { type: 'function', name: 'list_directory', description: 'List a directory relative to the linked working folder.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } },
  { type: 'function', name: 'read_text', description: 'Read UTF-8 text from the linked folder, up to 32 KiB at a time. offset is a byte offset.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer', minimum: 0 } },
      required: ['path'], additionalProperties: false } }
];

async function scopedPath(root, input) {
  const base = await realpath(root);
  function checkInside(candidate) {
    const relative = path.relative(base, candidate);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new Error('This path is outside the linked folder.');
    }
  }
  const requested = path.resolve(base, input);
  checkInside(requested);
  const file = await realpath(requested);
  checkInside(file);
  return file;
}

async function readWorkspace(root, name, args, onRead) {
  if (!tools.some(t => t.name === name)) throw new Error('Unknown workspace tool.');
  const input = args?.path;
  if (typeof input !== 'string' || path.isAbsolute(input) || /[:\x00]/.test(input)) {
    throw new Error('Use a relative path inside the linked folder.');
  }
  const file = await scopedPath(root, input);
  if (name === 'list_directory') {
    const result = [];
    const dir = await fs.opendir(file);
    for await (const entry of dir) {
      if (result.length >= 400) { result.push('… additional entries omitted'); break; }
      result.push(entry.name + (entry.isDirectory() ? '/' : ''));
    }
    return result.sort().join('\n') || '(empty directory)';
  }
  const offset = args.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid file offset.');
  if (!(await fs.stat(file)).isFile()) throw new Error('Choose a regular text file.');
  const handle = await fs.open(file, 'r');
  try {
    const block = Buffer.alloc(32768);
    const { bytesRead } = await handle.read(block, 0, block.length, offset);
    const data = block.subarray(0, bytesRead);
    if (data.includes(0)) throw new Error('This file is binary.');
    const more = offset + bytesRead < (await handle.stat()).size;
    onRead?.(file);
    return data.toString('utf8') + (more ? `\n[Continue at byte ${offset + bytesRead}.]` : '');
  } finally { await handle.close(); }
}

module.exports = { tools, readWorkspace, realpath, scopedPath };
