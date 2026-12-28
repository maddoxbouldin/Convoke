'use strict';

const fs = require('node:fs/promises');
const { win32 } = require('node:path');
const { fileURLToPath } = require('node:url');
const { fileTarget } = require('./renderer/markdown');

const windowsDeviceName = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?: *\.|$)/i;

function windowsLocalPath(reference) {
  if (typeof reference !== 'string' || !reference || reference.length > 32767 || /[\x00-\x1f\x7f]/.test(reference)) return null;
  reference = fileTarget(reference);
  if (/^file:\/\/(?:localhost)?\/[a-z]:\//i.test(reference)) {
    try {
      const url = new URL(reference);
      if (url.hostname || url.search || url.hash) return null;
      reference = fileURLToPath(url, { windows: true });
    } catch { return null; }
  }
  const filename = reference.replace(/^\/(?=[a-z]:[\\/])/i, '');
  if (!/^[a-z]:[\\/]/i.test(filename) || /[:*?"<>|\x00-\x1f\x7f]/.test(filename.slice(2))) return null;
  const normalized = win32.normalize(filename);
  if (normalized.slice(3).split('\\').some(part => /[. ]$/.test(part) || windowsDeviceName.test(part))) return null;
  return normalized;
}

function decodeLocalPath(reference, requested) {
  if (/^file:/i.test(reference) || !/%[\da-f]{2}/i.test(requested) || /%(?:2f|5c)/i.test(requested)) return null;
  try { return windowsLocalPath(decodeURIComponent(requested)); }
  catch { return null; }
}

async function openLocalLink(reference, shell) {
  const requested = process.platform === 'win32' && windowsLocalPath(reference);
  if (!requested) {
    if (typeof reference === 'string' && !/^(?:\/?[a-z]:|file:)/i.test(reference)) {
      throw new Error('The linked file or folder could not be found in this chat’s workspace.');
    }
    throw new Error('This link needs an absolute Windows drive path.');
  }
  let target = await fs.realpath(requested).catch(() => null);
  if (!target) {
    const decoded = decodeLocalPath(reference, requested);
    if (decoded) target = await fs.realpath(decoded).catch(() => null);
  }
  if (!target || !windowsLocalPath(target)) throw new Error('The linked file or folder could not be found.');
  const info = await fs.stat(target).catch(() => null);
  if (info?.isDirectory()) {
    // The trailing separator keeps the shell request directory-only if the entry changes.
    const error = await shell.openPath(target.endsWith('\\') ? target : target + '\\');
    if (error) throw new Error(error);
  } else if (info?.isFile()) {
    shell.showItemInFolder(target);
  } else {
    throw new Error('The linked file or folder could not be found.');
  }
}

module.exports = { openLocalLink, windowsLocalPath };
