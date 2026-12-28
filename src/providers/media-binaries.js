'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { createReadStream, createWriteStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

// Pin the direct release assets. Never run a helper found in the project,
// load downloader plugins, or trust a checksum obtained at download time.
const downloader = {
  'win32-x64': ['yt-dlp.exe', '4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6'],
  'win32-arm64': ['yt-dlp_arm64.exe', '3d672ebda85418e572033f6239c9f93f1c93b0db4f85460a84e62333e3e2a229'],
  darwin: ['yt-dlp_macos', '1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619'],
  'linux-x64': ['yt-dlp_linux', '57fb976d662123be366065e364f0f4a8924007c2988c7b1ca3b309201333cc7a'],
  'linux-arm64': ['yt-dlp_linux_aarch64', '13bfe554bc33a4c476a57f95484ddc3003a67d57381002ce2193005b84cbb81a'],
};
const encoder = {
  'win32-x64': '04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00',
  'darwin-arm64': 'a90e3db6a3fd35f6074b013f948b1aa45b31c6375489d39e572bea3f18336584',
  'darwin-x64': 'ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894',
  'linux-arm64': '6bb182d0d75d23028db82e9e4f723ca69b853d055698486e6984ddb2c06fb8ce',
  'linux-x64': 'e7e7fb30477f717e6f55f9180a70386c62677ef8a4d4d1a5d948f4098aa3eb99',
};

async function verified(file, digest, signal) {
  const stat = await fs.lstat(file).catch(err => { if (err.code !== 'ENOENT') throw err; });
  if (!stat?.isFile() || stat.size > 120_000_000) return false;
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file, { signal })) hash.update(bytes);
  return hash.digest('hex') === digest;
}

async function install(cache, name, asset, digest, signal) {
  const folder = path.join(cache, digest);
  const file = path.join(folder, name + (process.platform === 'win32' ? '.exe' : ''));
  if (await verified(file, digest, signal)) return file;
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const temp = path.join(folder, randomUUID());
  try {
    const response = await fetch('https://github.com/' + asset, { signal, credentials: 'omit' });
    if (!response.ok) throw new Error('GitHub returned HTTP ' + response.status);
    let size = 0;
    await pipeline(response.body, async function* (source) {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > 120_000_000) throw new Error('Unexpected helper size.');
        yield chunk;
      }
    }, createWriteStream(temp, { flags: 'wx', mode: 0o600 }), { signal });
    if (!await verified(temp, digest, signal)) throw new Error('SHA-256 verification failed.');
    await fs.chmod(temp, 0o700);
    try { await fs.rename(temp, file); }
    catch (error) {
      // Another turn may already be running the same verified executable.
      if (!await verified(file, digest, signal)) throw error;
    }
    return file;
  } catch (error) {
    signal.throwIfAborted();
    throw new Error('Could not set up ' + name + ' from GitHub. ' + error.message, { cause: error });
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function mediaBinaries(cache, signal) {
  const platform = process.platform + '-' + process.arch;
  const yt = downloader[platform] || downloader[process.platform];
  const ff = platform === 'win32-arm64' ? 'win32-x64' : platform;
  if (!yt || !encoder[ff]) throw new Error('YouTube downloads are unavailable for this platform.');
  const ytdlp = await install(cache, 'yt-dlp', 'yt-dlp/yt-dlp/releases/download/2026.12.12/' + yt[0], yt[1], signal);
  const ffmpeg = await install(cache, 'ffmpeg', 'eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-' + ff, encoder[ff], signal);
  return { ytdlp, ffmpeg };
}

module.exports = { mediaBinaries };
