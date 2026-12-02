const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const packaged = process.argv[2] === '--windows-package';
const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
const executable = packaged ? path.join(root, 'Windows', 'Convoke-win32-' + arch, 'Convoke.exe') : require('electron');
if (!existsSync(executable)) {
  console.error(packaged ? 'Run npm run package:windows before opening the packaged preview.' : 'Run npm ci before opening the preview.');
  process.exitCode = 1;
} else {
  const appData = process.env.LOCALAPPDATA || (process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support') : process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'));
  const env = { ...process.env, CONVOKE_DATA_DIR: process.env.CONVOKE_DATA_DIR || path.join(appData, 'Convoke', 'Preview', 'Data') };
  const args = packaged ? process.argv.slice(3) : [root, ...process.argv.slice(2)];
  const child = spawn(executable, args, { cwd: root, env, stdio: 'inherit' });
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 1; });
}
