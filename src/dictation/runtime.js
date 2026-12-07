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
const releaseUrl = 'https://github.com/ggml-org/whisper.cpp/releases/download/' + release + '/';
const modelsUrl = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/';
const localModels = {
  tiny: { label: 'Whisper Tiny', description: 'Fastest, with lower accuracy.', sizeBytes: 32_166_155,
    file: 'ggml-tiny.en-q5_1.bin', hash: 'c77c5766f1cef09b6b7d47f21b546cbddd4157886b3b5d6d4f709e91e66c7c2b' },
  base: { label: 'Whisper Base', description: 'Fast, with better accuracy than Tiny.', sizeBytes: 59_721_011,
    file: 'ggml-base.en-q5_1.bin', hash: '4baf70dd0d7c4247ba2b81fafd9c01005ac77c2f9ef064e00dcf195d0e2fdd2f' },
  small: { label: 'Whisper Small', description: 'Balances speed and accuracy.', sizeBytes: 190_098_681,
    file: 'ggml-small.en-q5_1.bin', hash: 'bfdff4894dcb76bbf647d56263ea2a96645423f1669176f4844a1bf8e478ad30' },
  medium: { label: 'Whisper Medium', description: 'Higher accuracy, slower on CPU.', sizeBytes: 539_225_533, minFreeMiB: 2048,
    file: 'ggml-medium.en-q5_0.bin', hash: '76733e26ad8fe1c7a5bf7531a9d41917b2adc0f20f2e4f5531688a8c6cd88eb0' },
  turbo: { label: 'Whisper Turbo', description: 'High accuracy with GPU acceleration.', sizeBytes: 574_041_195, minFreeMiB: 2048,
    file: 'ggml-large-v3-turbo-q5_0.bin', hash: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2' },
  'large-v3': { label: 'Whisper Large v3', description: 'Largest model. Runs best with a GPU.', sizeBytes: 1_081_140_203, minFreeMiB: 3584,
    file: 'ggml-large-v3-q5_0.bin', hash: 'd75795ecff3f83b5faa89d1900604ad8c780abd5739fae406de19f23ecd98ad1' },
};
const localModelIds = Object.freeze(Object.keys(localModels));
const cpuOrder = ['small', 'base', 'tiny', 'medium', 'turbo', 'large-v3'];
const gpuOrder = ['turbo', 'large-v3', 'medium'];
const cpuArchive = { file: 'whisper-bin-x64.zip', hash: 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b' };
const cudaArchive = { file: 'whisper-bin-win-cuda-12.4.0-x64.zip', hash: '34f872ce724ca1ff0a4afca481853e5ee74250f8cb22153e499f953562846039' };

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

const cudaFiles = {
  'cublas64_12.dll': 'e40202fe4223c1cd2d2dce7beec59e1ed61c7801bd827309183be9b50e358f4c',
  'cublasLt64_12.dll': '2a896460bef60ed57ef32b0875812f355a6984e671d638bb632f5e8c1d7a831f',
  'cudart64_12.dll': 'd28e42265da7462162a54da6b7a99ea4fa2caf8139d862bb500db875d0b32dfc',
  'ggml-base.dll': 'b54a7ed111effca72ed1b9b06b826a246441539f05c54077c2358d32201ac25c',
  'ggml-cpu-haswell.dll': '8204e9a317921f307ae72bf66a7b1551fb67c9bcfa3e771f7fbfcffe97c6859c',
  'ggml-cpu-x64.dll': '62e8f400b01dcaba5a4ec263dff7d225a290d2b6c487fbb8f180c8788bd409b8',
  'ggml-cuda.dll': '8d3577a656c3cee098d59f607feb979f88b92512a7c07d58c928db40a92fcdff',
  'ggml.dll': '2f78d9b76139cec82e8b6e039e5e79167bd3f51382fd69032969b8b0d701fffe',
  'whisper-cli.exe': '93c50a282a7d332d4f832d37333f9dbdf3c8e9291ba1c1029a37ead035961e0c',
  'whisper.dll': 'c7d9775804955884e1a12bb2cdefb92d66150e5ddd15fee9d665737cc380c842',
};

// Remember verified files while they still have the same filesystem identity.
const verified = new Map();
async function matches(file, expected, expectedSize) {
  try {
    const info = await fs.stat(file, { bigint: true });
    if (!info.isFile() || expectedSize !== undefined && info.size !== BigInt(expectedSize)) return false;
    const fingerprint = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    const previous = verified.get(file);
    if (previous?.fingerprint === fingerprint && previous.expected === expected) return previous.result;
    const result = (async () => {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      return hash.digest('hex') === expected;
    })();
    verified.set(file, { fingerprint, expected, result });
    return await result;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    verified.delete(file);
    throw error;
  }
}

const systemTool = name => path.join(process.env.SystemRoot || 'C:/Windows', 'System32', name);

async function download(url, file, hash, seconds = 120) {
  await exec(process.platform === 'darwin' ? '/usr/bin/curl' : systemTool('curl.exe'), ['-q', '--fail', '--silent', '--show-error', '--location',
    '--proto', '=https', '--proto-redir', '=https', '--retry', '2', '--connect-timeout', '12',
    '--max-time', String(seconds), '--output', file, url], { windowsHide: true, timeout: (seconds + 30) * 1000 });
  if (!await matches(file, hash)) throw new Error('The Whisper download failed its SHA-256 check.');
}

async function cudaDevices() {
  try {
    const { stdout } = await exec(systemTool('nvidia-smi.exe'), [
      '--query-gpu=index,compute_cap,memory.total,memory.free', '--format=csv,noheader,nounits',
    ], { windowsHide: true, timeout: 2000 });
    return stdout.trim().split(/\r?\n/).map(line => {
      const [index, capability, memory, free] = line.split(',').map(Number);
      return { index, capability, memory, free };
    }).filter(({ index, capability, memory, free }) =>
      Number.isInteger(index) && index >= 0 && capability >= 7 && memory >= 3072 && Number.isFinite(free));
  } catch { /* Use the CPU runtime on machines without a compatible NVIDIA driver. */ }
  return [];
}

async function acceleratorReady(runtime) {
  // Leave space for the encoder and temporary buffers to avoid spilling into shared memory.
  return runtime.device == null || (await cudaDevices()).some(device =>
    device.index === runtime.device && device.free >= runtime.minFreeMiB);
}

function whisperDirectory() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Convoke', 'Whisper');
  }
  if (process.platform === 'win32' && process.arch === 'x64') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Convoke', 'Whisper');
  }
}

function windowsRuntime(root, accelerated) {
  return {
    dir: path.join(root, release + (accelerated ? '-cuda-large-v3-turbo-q5_0' : '-small.en-q5_1')),
    files: accelerated ? cudaFiles : nativeFiles,
    archive: accelerated ? cudaArchive : cpuArchive,
  };
}

function modelEntry(id, installed) {
  const { label, description, sizeBytes } = localModels[id];
  return { id, label, description, sizeBytes, installed };
}

async function findModel(root, id) {
  const spec = localModels[id];
  const locations = [path.join(root, 'models')];
  if (process.platform === 'darwin') locations.push(root);
  if (process.platform === 'win32' && (id === 'small' || id === 'turbo')) {
    locations.push(windowsRuntime(root, id === 'turbo').dir);
  }
  for (const dir of locations) {
    const file = path.join(dir, spec.file);
    if (await matches(file, spec.hash, spec.sizeBytes)) return file;
  }
  return null;
}

async function listLocalModels() {
  const root = whisperDirectory();
  if (!root) return localModelIds.map(id => modelEntry(id, false));
  // Read only one set of weights at a time on new launches.
  const models = [];
  for (const id of localModelIds) models.push(modelEntry(id, Boolean(await findModel(root, id))));
  return models;
}

async function macExecutable() {
  for (const file of ['/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli']) {
    try { await fs.access(file, fs.constants.X_OK); return file; } catch { /* Try the next Homebrew prefix. */ }
  }
}

async function missingFiles({ dir, files }) {
  const availability = await Promise.all(Object.entries(files).map(async ([name, hash]) =>
    await matches(path.join(dir, name), hash) ? null : name));
  return availability.filter(Boolean);
}

async function publishFile(source, target, hash) {
  if (await matches(target, hash)) return;
  try { await fs.rename(source, target); }
  catch (error) {
    // Release and preview can download the same files independently.
    if (!await matches(target, hash)) throw error;
  }
}

const runtimeDownloads = new Map();
function downloadWindowsRuntime(root, accelerated) {
  const runtime = windowsRuntime(root, accelerated);
  if (runtimeDownloads.has(runtime.dir)) return runtimeDownloads.get(runtime.dir);
  const job = (async () => {
    const missing = await missingFiles(runtime);
    if (!missing.length) return;
    await fs.mkdir(runtime.dir, { recursive: true });
    const staging = await fs.mkdtemp(path.join(root, '.install-'));
    try {
      const zip = path.join(staging, 'runtime.zip');
      await download(releaseUrl + runtime.archive.file, zip, runtime.archive.hash, accelerated ? 900 : 120);
      await exec(systemTool('tar.exe'), ['-xf', zip, '-C', staging, '--strip-components', '1',
        ...missing.map(file => 'Release/' + file)], { windowsHide: true, timeout: accelerated ? 120000 : 30000 });
      for (const name of missing) {
        const from = path.join(staging, name);
        if (!await matches(from, runtime.files[name])) throw new Error('The extracted Whisper file failed its SHA-256 check.');
        await publishFile(from, path.join(runtime.dir, name), runtime.files[name]);
      }
    } finally { await fs.rm(staging, { recursive: true, force: true }); }
  })().finally(() => runtimeDownloads.delete(runtime.dir));
  runtimeDownloads.set(runtime.dir, job);
  return job;
}

const modelDownloads = new Map();
async function downloadLocalModel(id) {
  if (typeof id !== 'string' || !Object.hasOwn(localModels, id)) throw new Error('Unknown Whisper model.');
  if (modelDownloads.has(id)) return modelDownloads.get(id);
  const root = whisperDirectory();
  if (!root) throw new Error('Local dictation requires macOS or 64-bit Windows on x64.');
  const spec = localModels[id];
  const job = (async () => {
    if (process.platform === 'win32') {
      await downloadWindowsRuntime(root, false);
      // CUDA is optional. The CPU runtime remains available if setup fails.
      if (spec.minFreeMiB && (await cudaDevices()).some(device => device.memory >= spec.minFreeMiB)) {
        try { await downloadWindowsRuntime(root, true); } catch { /* Continue with the verified CPU runtime. */ }
      }
    }
    if (!await findModel(root, id)) {
      const modelsDir = path.join(root, 'models');
      await fs.mkdir(modelsDir, { recursive: true });
      const staging = await fs.mkdtemp(path.join(root, '.install-'));
      try {
        const staged = path.join(staging, spec.file);
        await download(modelsUrl + spec.file, staged, spec.hash, Math.max(120, Math.ceil(spec.sizeBytes / 1_000_000)));
        await publishFile(staged, path.join(modelsDir, spec.file), spec.hash);
      } finally { await fs.rm(staging, { recursive: true, force: true }); }
    }
    return modelEntry(id, true);
  })().finally(() => modelDownloads.delete(id));
  modelDownloads.set(id, job);
  return job;
}

async function ensureRuntime({ modelId = 'auto', cpuOnly = false, installedOnly = false } = {}) {
  if (modelId !== 'auto' && !Object.hasOwn(localModels, modelId)) throw new Error('Unknown Whisper model.');
  const root = whisperDirectory();
  if (!root) {
    if (installedOnly) return null;
    throw new Error('Local dictation requires macOS or 64-bit Windows on x64.');
  }
  const mac = process.platform === 'darwin';
  const executable = mac ? await macExecutable() : null;
  if (mac && !executable) {
    if (installedOnly) return null;
    throw new Error('Install whisper.cpp with Homebrew to use local dictation (brew install whisper-cpp).');
  }

  const gpu = mac ? { dir: root } : windowsRuntime(root, true);
  const cpu = mac ? { dir: root } : windowsRuntime(root, false);
  if (!cpuOnly && (modelId === 'auto' || localModels[modelId].minFreeMiB)) {
    const devices = mac ? [] : await cudaDevices();
    const gpuReady = mac ? process.arch === 'arm64' : devices.some(device => device.free >= 2048) && !(await missingFiles(gpu)).length;
    if (gpuReady) {
      for (const id of modelId === 'auto' ? gpuOrder : [modelId]) {
        const { minFreeMiB } = localModels[id];
        const device = devices.find(candidate => candidate.free >= minFreeMiB)?.index;
        if (!mac && device == null) continue;
        const model = await findModel(root, id);
        if (model) return { dir: gpu.dir, model, executable: executable ?? path.join(gpu.dir, 'whisper-cli.exe'),
          modelId: id, accelerated: true, device, minFreeMiB };
      }
    }
  }

  for (const id of modelId === 'auto' ? cpuOrder : [modelId]) {
    const model = await findModel(root, id);
    if (!model) continue;
    // The prior Turbo package also includes a CPU backend. Reuse it when those are the only binaries present.
    const runtime = mac || !(await missingFiles(cpu)).length ? cpu : !(await missingFiles(gpu)).length ? gpu : null;
    if (!runtime) {
      if (installedOnly) return null;
      throw new Error('The Whisper runtime is missing. Download a Whisper model in Settings → Personalization → Dictation.');
    }
    return { dir: runtime.dir, model, executable: executable ?? path.join(runtime.dir, 'whisper-cli.exe'), modelId: id, accelerated: false };
  }
  if (installedOnly) return null;
  throw new Error(modelId === 'auto' ? 'Download a Whisper model in Settings → Personalization → Dictation.'
    : 'Download ' + localModels[modelId].label + ' in Settings → Personalization → Dictation.');
}

module.exports = { ensureRuntime, acceleratorReady, listLocalModels, downloadLocalModel, localModelIds };
