'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

async function openDesktopApp(app, cwd, signal) {
  if (app === 'folder') {
    if (!path.isAbsolute(cwd) || !(await fs.stat(cwd)).isDirectory()) throw new Error('The linked folder is unavailable.');
    signal.throwIfAborted();
    const error = await require('electron').shell.openPath(cwd);
    if (error) throw new Error(error);
    return { opened: cwd };
  }
  const windows = process.platform === 'win32';
  if (!windows && process.platform !== 'darwin') throw new Error('This desktop app requires Windows or macOS.');
  if (!['calculator', 'editor'].includes(app)) throw new Error('Unsupported app.');
  const executable = windows ? path.join(process.env.SystemRoot, 'System32', app === 'calculator' ? 'calc.exe' : 'notepad.exe') : '/usr/bin/open';
  const args = windows ? [] : ['-a', app === 'calculator' ? '/System/Applications/Calculator.app' : '/System/Applications/TextEdit.app'];
  signal.throwIfAborted();
  await new Promise((resolve, reject) => {
    const child = spawn(executable, args, { detached: windows, stdio: 'ignore', shell: false });
    child.once('error', reject);
    if (windows) child.once('spawn', () => { child.unref(); resolve(); });
    else child.once('exit', code => code === 0 ? resolve() : reject(new Error('macOS could not open this app.')));
  });
  return { opened: app };
}

async function primaryDisplayImage(limit, signal) {
  const { desktopCapturer, screen } = require('electron');
  const display = screen.getPrimaryDisplay();
  const width = Math.max(1, Math.round(display.size.width * display.scaleFactor));
  const height = Math.max(1, Math.round(display.size.height * display.scaleFactor));
  const scale = Math.min(1, limit / Math.max(width, height));
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: {
    width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)),
  } });
  signal.throwIfAborted();
  const source = sources.find(item => item.display_id === String(display.id));
  if (!source || source.thumbnail.isEmpty()) throw new Error('The primary display could not be captured. Check system screen recording permissions.');
  return source.thumbnail;
}

async function viewDesktop(signal) {
  const image = await primaryDisplayImage(1440, signal);
  return image.toJPEG(75);
}

async function captureDesktop(destination, signal) {
  const image = await primaryDisplayImage(3840, signal);
  await fs.writeFile(destination, image.toPNG(), { flag: 'wx', mode: 0o600 });
  return { saved: destination };
}

module.exports = { openDesktopApp, captureDesktop, viewDesktop };
