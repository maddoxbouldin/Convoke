'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { realpath } = require('./workspace');
const { fileDiff } = require('./command-diff');

const maxPaths = 96;
const hashLimit = 1024 * 1024;
const textLimit = 64 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const observing = new Map();
const keyFor = file => process.platform === 'win32' ? file.toLowerCase() : file;

function inside(root, file) {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function candidates(root, command, declared) {
  const paths = new Map();
  function add(value) {
    if (paths.size >= maxPaths || typeof value !== 'string' || !value || value.length > 1024 ||
        /[\x00-\x1f<>|?*"]/u.test(value)) return;
    const file = path.resolve(root, value);
    const relative = path.relative(root, file);
    if (!inside(root, file) || (process.platform === 'win32' &&
        (relative.includes(':') || /(?:^|[\\/])(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|[\\/]|$)/i.test(relative)))) return;
    const key = keyFor(file);
    if (!paths.has(key)) paths.set(key, file);
  }
  if (Array.isArray(declared)) declared.slice(0, maxPaths).forEach(add);
  // These are hints only. Shell syntax and a model's declarations never
  // establish that a path exists or that the command changed it.
  for (const match of command.matchAll(/"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'|;&<>(),={}]+)/g)) {
    add(match[1] ?? match[2] ?? match[3]);
    if (paths.size >= maxPaths) break;
  }
  const directories = new Map();
  // Recursive creation may leave intermediate folders that were never named
  // directly. Check just the ancestors of bounded candidates. Never list trees.
  for (const file of paths.values()) {
    let parent = path.dirname(file);
    while (inside(root, parent) && directories.size < maxPaths) {
      const key = keyFor(parent);
      if (directories.has(key)) break;
      if (!paths.has(key)) directories.set(key, parent);
      parent = path.dirname(parent);
    }
  }
  return [
    ...Array.from(paths, ([key, file]) => ({ key, file, directoryOnly: false })),
    ...Array.from(directories, ([key, file]) => ({ key, file, directoryOnly: true }))
  ];
}

function canKeepText(relative) {
  return !relative.split(path.sep).some(part => /^(?:\.git|\.ssh|\.aws|\.gnupg|\.kube|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(?:rsa|ed25519|ecdsa)|credentials\.json|secrets?\.(?:json|ya?ml))$/i.test(part) ||
    /^\.env(?:\.|$)|\.(?:key|pem|pfx|p12)$/i.test(part));
}

async function snapshot(root, file, directoryOnly) {
  try {
    // Check ancestors even for new paths. Never inspect a target through a
    // junction or symbolic link leading out of the linked folder.
    let parent = path.dirname(file);
    let target;
    let keepText = canKeepText(path.relative(root, file));
    for (;;) {
      try {
        const resolved = await realpath(parent);
        if (path.relative(root, resolved) && !inside(root, resolved)) return;
        target = path.resolve(resolved, path.relative(parent, file));
        keepText &&= canKeepText(path.relative(root, target));
        break;
      } catch (error) {
        if (error.code !== 'ENOENT' || !inside(root, parent)) return;
        parent = path.dirname(parent);
      }
    }
    const stat = await fs.lstat(target, { bigint: true });
    if (!stat.isFile() && !stat.isDirectory()) return;
    if (directoryOnly && !stat.isDirectory()) return null;
    const item = { kind: stat.isFile() ? 'file' : 'directory', size: stat.size,
      id: stat.ino ? [stat.dev, stat.ino, stat.birthtimeNs].join('/') : null };
    if (stat.isFile() && stat.size <= BigInt(Number.MAX_SAFE_INTEGER)) {
      const handle = await fs.open(target, 'r');
      try {
        const opened = await handle.stat({ bigint: true });
        if (opened.ino !== stat.ino || opened.dev !== stat.dev || !opened.isFile()) return;
        const size = Number(stat.size);
        const block = Buffer.alloc(size <= hashLimit ? size : 64 * 1024);
        const hash = createHash('sha256');
        // Sample both ends of large files, including common appended or
        // rewritten headers/footers, without slowing down build commands.
        for (const start of size <= hashLimit ? [0] : [0, size - block.length]) {
          let offset = 0;
          while (offset < block.length) {
            const { bytesRead } = await handle.read(block, offset, block.length - offset, start + offset);
            if (!bytesRead) return;
            offset += bytesRead;
          }
          hash.update(block);
        }
        const finished = await handle.stat({ bigint: true });
        if (finished.size !== stat.size || finished.mtimeNs !== stat.mtimeNs) return;
        item.digest = hash.digest('hex');
        if (keepText && size <= textLimit && !block.includes(0)) {
          try { item.text = utf8.decode(block); } catch { /* Non-UTF-8 data still has a trustworthy digest. */ }
        }
      } finally { await handle.close(); }
    }
    return item;
  } catch (error) {
    // Missing is a known state. Other errors leave the state unknown.
    return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? null : undefined;
  }
}

function differences(rows) {
  const budget = { comparisons: 2 * 1024 * 1024, patchBytes: 64 * 1024 };
  const files = [];
  const added = [];
  const removed = [];
  for (const { path: name, before, after } of rows) {
    if (before === undefined || after === undefined) continue;
    if (before && (!after || before.kind !== after.kind)) removed.push({ name, item: before });
    if (after && (!before || before.kind !== after.kind)) added.push({ name, item: after });
    if (before?.kind === 'file' && after?.kind === 'file' && (before.size !== after.size ||
        (before.digest && after.digest ? before.digest !== after.digest : before.id !== after.id))) {
      files.push({ action: 'edited', kind: 'file', path: name, ...fileDiff(before.text, after.text, name, name, budget) });
    }
  }
  const renamed = new Set();
  for (const old of removed) {
    const matches = old.item.id ? added.filter(entry => entry.item.id === old.item.id && entry.item.kind === old.item.kind) : [];
    if (matches.length === 1 && removed.filter(entry => entry.item.id === old.item.id).length === 1) {
      renamed.add(matches[0]);
      const { name, item } = matches[0];
      files.push({ action: 'renamed', kind: old.item.kind, from: old.name, path: name,
        ...fileDiff(old.item.text, item.text, old.name, name, budget) });
    } else files.push({ action: 'deleted', kind: old.item.kind, path: old.name,
      ...fileDiff(old.item.text, null, old.name, old.name, budget) });
  }
  for (const entry of added) {
    if (!renamed.has(entry)) files.push({ action: 'created', kind: entry.item.kind, path: entry.name,
      ...fileDiff(null, entry.item.text, entry.name, entry.name, budget) });
  }
  return files;
}

async function observeFiles(cwd, command, declared) {
  let root;
  try { root = await realpath(cwd); } catch { return async () => []; }
  const rows = candidates(root, command, declared).map(candidate => ({
    ...candidate, path: path.relative(root, candidate.file).split(path.sep).join('/'), overlap: false
  }));
  for (const row of rows) {
    const others = observing.get(row.key) ?? new Set();
    for (const other of others) other.overlap = row.overlap = true;
    others.add(row);
    observing.set(row.key, others);
  }
  // Limit simultaneously open files and hashing memory.
  async function sample(field) {
    for (let start = 0; start < rows.length; start += 8) {
      await Promise.all(rows.slice(start, start + 8).map(async row => {
        if (!row.overlap) row[field] = await snapshot(root, row.file, row.directoryOnly);
      }));
    }
  }
  await sample('before');
  return async () => {
    try {
      await sample('after');
      return differences(rows.filter(row => !row.overlap));
    } finally {
      for (const row of rows) {
        const others = observing.get(row.key);
        others.delete(row);
        if (!others.size) observing.delete(row.key);
      }
    }
  };
}

module.exports = { observeFiles };
