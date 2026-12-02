'use strict';

const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const release = 'b5907';
const archiveUrl = 'https://github.com/ggml-org/whisper.cpp/releases/download/' + release + '/whisper-bin-x64.zip';
const archiveHash = 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b';
const modelFile = 'ggml-small.en-q5_1.bin';
const modelUrl = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/' + modelFile;
const modelHash = 'bfdff4894dcb76bbf647d56263ea2a96645423f1669176f4844a1bf8e478ad30';

// The release contains additional example programs. Install only the checksum-verified
// CLI and the CPU backends used by ggml's runtime CPU feature detection.
const nativeFiles = {
  'ggml-base.dll': '8d39c07aa87336605b9f635a620dca54717a05ee469a0a8360a98548c13f79f0',
  'ggml-cpu-alderlake.dll': 'ad8f82b0844638d32ae3430164253c2959c6ced3df91dfe537bf4a4659a78192',
  'ggml-cpu-cannonlake.dll': 'ee77279108cabd969f343d59e1b276cd4865e253fd9a95ff2964a3ffc8deb1e1',
  'ggml-cpu-cascadelake.dll': '5fc36128c3fd4bdd9695a15a6fb107f0ddae8dfdfff5ebeb2c164cb86fab6c44',
  'ggml-cpu-haswell.dll': '4f73242546d21ac9d969d7f0b65b59425b6735f200a282217e4bcdb1241b7412',
  'ggml-cpu-icelake.dll': '0c81fb0c1eb667d16704db6769746452204765948e0acccf5a4ac0c24d48de87',
  'ggml-cpu-sandybridge.dll': '7359322839c10611644a5f4905ae2bf94727f0d75199f7952c0156bbc07428a4',
  'ggml-cpu-skylakex.dll': '1677c24c9dfc47e78af1a23151c39d7275198bc6195c6d3c6b303ab845527d48',
  'ggml-cpu-sse42.dll': '12750ca1f363f89aac65897eec07e263f529fd4935d0ee12922663c7904b95e2',
  'ggml-cpu-x64.dll': 'c693e520294a5c4c664676d32a5adbd4dd4afc737abd7f722299833d46807ad1',
  'ggml.dll': '854b3c776bf7b5dfe12dc64206a81fece241582d49adff87346b934e1f006361',
  'whisper-cli.exe': '5d6dfed3346283b7deda6059540903c9fcffb438bdb9691dbbef8703215e74ab',
  'whisper.dll': '9b97c86cc0980bf630c673916b2ab7a3f8f591bc8ed59361210d21d111b61e79'
};

async function matches(file, expected) {
  try {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex') === expected;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

const systemTool = name => path.join(process.env.SystemRoot || 'C:/Windows', 'System32', name);

async function download(url, file, hash) {
  await exec(process.platform === 'darwin' ? '/usr/bin/curl' : systemTool('curl.exe'), ['-q', '--fail', '--silent', '--show-error', '--location',
    '--proto', '=https', '--proto-redir', '=https', '--retry', '2', '--connect-timeout', '12',
    '--max-time', '120', '--output', file, url], { windowsHide: true, timeout: 150000 });
  if (!await matches(file, hash)) throw new Error('The Whisper download failed its SHA-256 check.');
}

async function ensureRuntime() {
  if (process.platform === 'darwin') {
    const candidates = ['/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli'];
    let executable;
    for (const file of candidates) {
      try { await fs.access(file, fs.constants.X_OK); executable = file; break; } catch { /* Try the next Homebrew prefix. */ }
    }
    if (!executable) throw new Error('Install whisper.cpp with Homebrew to use local dictation (brew install whisper-cpp).');
    const dir = path.join(os.homedir(), 'Library', 'Application Support', 'Convoke', 'Whisper');
    const model = path.join(dir, modelFile);
    if (!await matches(model, modelHash)) {
      await fs.mkdir(dir, { recursive: true });
      const temporary = await fs.mkdtemp(path.join(dir, '.install-'));
      try {
        const staged = path.join(temporary, modelFile);
        await download(modelUrl, staged, modelHash);
        await fs.rename(staged, model);
      } finally { await fs.rm(temporary, { recursive: true, force: true }); }
    }
    return { dir, model, executable };
  }
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Local dictation requires 64-bit Windows on x64.');
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const root = path.join(local, 'Convoke', 'Whisper');
  const installed = path.join(root, release + '-small.en-q5_1');
  const files = { ...nativeFiles, [modelFile]: modelHash };
  const missing = (await Promise.all(Object.entries(files).map(async ([name, hash]) =>
    await matches(path.join(installed, name), hash) ? null : name))).filter(Boolean);
  if (missing.length) {
    await fs.mkdir(installed, { recursive: true });
    const staging = await fs.mkdtemp(path.join(root, '.install-'));
    try {
      const binaries = missing.filter(file => file !== modelFile);
      if (binaries.length) {
        const zip = path.join(staging, 'runtime.zip');
        await download(archiveUrl, zip, archiveHash);
        await exec(systemTool('tar.exe'), ['-xf', zip, '-C', staging, '--strip-components', '1',
          ...binaries.map(file => 'Release/' + file)], { windowsHide: true, timeout: 30000 });
      }
      if (missing.includes(modelFile)) await download(modelUrl, path.join(staging, modelFile), modelHash);
      for (const name of missing) {
        const from = path.join(staging, name);
        const dest = path.join(installed, name);
        if (!await matches(from, files[name])) throw new Error('The extracted Whisper file failed its SHA-256 check.');
        // Another app process may have finished preparing the exact same file.
        if (!await matches(dest, files[name])) {
          try { await fs.rename(from, dest); }
          catch (err) { if (!await matches(dest, files[name])) throw err; }
        }
      }
    } finally { await fs.rm(staging, { recursive: true, force: true }); }
  }
  return { dir: installed, executable: path.join(installed, 'whisper-cli.exe'), model: path.join(installed, modelFile) };
}

module.exports = { ensureRuntime };
