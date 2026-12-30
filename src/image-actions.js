'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const extensions = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
const inlineImage = /^data:(image\/(?:png|jpeg|gif|webp));base64,/;

// The name comes from the window, so only a plain file name of the right type survives.
function fileName(name, mime) {
  const plain = String(name ?? '').split(/[\\/]/).at(-1).replace(/[<>:"|?*\x00-\x1f]/g, '').replace(/^\.+|[. ]+$/g, '').slice(0, 120);
  const stem = plain.replace(/\.(?:png|jpe?g|gif|webp)$/i, '') || 'Picture';
  const current = path.extname(plain).toLowerCase();
  // Windows reserves a few names whatever the extension.
  return (/^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(stem) ? '_' + stem : stem) +
    ((current === '.jpeg' ? '.jpg' : current) === extensions[mime] ? current : extensions[mime]);
}

// The right-click menu and drag-out for pictures. Both work from the address the
// window shows, which replyMedia resolves; no file path is taken from the window.
function createImageActions({ media, Menu, dialog, shell, nativeImage, fileIcon, temporary = os.tmpdir() }) {
  async function picture(address) {
    const inline = inlineImage.exec(address ?? '');
    if (inline) return { mime: inline[1], data: Buffer.from(address.slice(inline[0].length), 'base64') };
    return media.item(address);
  }

  async function save(owner, address, name) {
    const found = await picture(address);
    if (!found) return dialog.showErrorBox('Convoke could not save the picture', 'This picture is no longer available.');
    const suggested = fileName(found.file ? path.basename(found.file) : name, found.mime);
    const { canceled, filePath } = await dialog.showSaveDialog(owner, { defaultPath: suggested,
      filters: [{ name: 'Picture', extensions: [extensions[found.mime].slice(1)] }] });
    if (canceled || !filePath) return;
    try { await fs.writeFile(filePath, found.data ?? await fs.readFile(found.file)); }
    catch (error) { dialog.showErrorBox('Convoke could not save the picture', error.message); }
  }

  async function popup(owner, { srcURL, altText, x, y, menuSourceType }) {
    // Chromium leaves out very long inline addresses; copying still works then.
    const found = srcURL ? await picture(srcURL) : null;
    if (owner.isDestroyed?.()) return;
    Menu.buildFromTemplate([
      { label: 'Copy image', click: () => owner.webContents.copyImageAt(x, y) },
      ...(found ? [{ label: 'Save image as…', click: () => save(owner, srcURL, altText) }] : []),
      ...(found?.file ? [{ label: process.platform === 'darwin' ? 'Show in Finder' : 'Open containing folder',
        click: () => shell.showItemInFolder(found.file) }] : []),
    ]).popup({ window: owner, sourceType: menuSourceType });
  }

  function menu(owner, params) {
    const { mediaType, srcURL, hasImageContents } = params;
    if (mediaType !== 'image' || hasImageContents === false) return false;
    if (srcURL && !srcURL.startsWith('convoke-media:') && !inlineImage.test(srcURL)) return false;
    void popup(owner, params).catch(error => console.error('Could not open the picture menu:', error));
    return true;
  }

  async function drag(owner, { url, name } = {}) {
    if (typeof url !== 'string' || !url.startsWith('convoke-media:')) return false;
    const found = await media.item(url);
    if (!found) return false;
    let { file } = found;
    if (!file) {
      const folder = path.join(temporary, 'convoke-drag', createHash('sha256').update(url).digest('hex').slice(0, 16));
      await fs.mkdir(folder, { recursive: true });
      file = path.join(folder, fileName(name, found.mime));
      await fs.writeFile(file, found.data);
    }
    // The system needs a non-empty picture to show under the pointer. Only PNG
    // and JPEG files can make one, so other types show their file icon.
    const preview = nativeImage.createFromPath(file);
    owner.webContents.startDrag({ file, icon: preview.isEmpty() ? await fileIcon(file)
      : preview.resize({ width: Math.min(128, preview.getSize().width) }) });
    return true;
  }

  return { menu, drag };
}

module.exports = { createImageActions, fileName };
