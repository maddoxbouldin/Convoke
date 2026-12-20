'use strict';

const { spawn, execFile } = require('node:child_process');
const execFileAsync = require('node:util').promisify(execFile);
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
  if (!['calculator', 'editor', 'chatgpt'].includes(app)) throw new Error('Unsupported app.');
  let executable;
  let args;
  if (windows) {
    const system = path.join(process.env.SystemRoot, 'System32');
    if (app === 'chatgpt') {
      signal.throwIfAborted();
      // A Store app can be installed even when it has no open window.
      const { stdout } = await execFileAsync(path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command',
          "Get-StartApps -Name ChatGPT | Where-Object Name -eq 'ChatGPT' | Select-Object -ExpandProperty AppID"],
        { signal, windowsHide: true, timeout: 15000 });
      const id = stdout.trim();
      if (!/^OpenAI\.(?:ChatGPT(?:-Desktop)?|Codex)_2p2nqsd0c76g0![a-z0-9.]+$/i.test(id)) {
        throw new Error('Could not identify a unique ChatGPT Store app in the Windows Start menu.');
      }
      executable = path.join(process.env.SystemRoot, 'explorer.exe');
      args = ['shell:AppsFolder\\' + id];
    } else {
      executable = path.join(system, app === 'calculator' ? 'calc.exe' : 'notepad.exe');
      args = [];
    }
  } else {
    const applications = { chatgpt: 'ChatGPT', calculator: '/System/Applications/Calculator.app', editor: '/System/Applications/TextEdit.app' };
    executable = '/usr/bin/open';
    args = ['-a', applications[app]];
  }
  signal.throwIfAborted();
  await new Promise((resolve, reject) => {
    const child = spawn(executable, args, { detached: windows, stdio: 'ignore', shell: false });
    child.once('error', reject);
    if (windows) child.once('spawn', () => { child.unref(); resolve(); });
    else child.once('exit', code => code === 0 ? resolve() : reject(new Error('macOS could not open this app.')));
  });
  return windows && app === 'chatgpt' ? { requested: 'ChatGPT' } : { opened: app };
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
