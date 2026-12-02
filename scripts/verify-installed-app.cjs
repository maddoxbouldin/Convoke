const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function verifyInstalledApp(executable) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-install-check-'));
  const activePort = path.join(dataDir, 'Chromium', 'DevToolsActivePort');
  const args = ['--remote-debugging-port=0'];
  if (process.platform === 'darwin') args.push('--disable-gpu');
  const child = spawn(path.resolve(executable), args, {
    env: { ...process.env, CONVOKE_DATA_DIR: dataDir },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const exited = once(child, 'exit');
  exited.catch(() => {});

  try {
    await once(child, 'spawn');
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode) {
        throw new Error(`Convoke exited with ${child.signalCode || `code ${child.exitCode}`}.`);
      }
      try {
        const [port] = (await fs.readFile(activePort, 'utf8')).split(/\r?\n/);
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
        const targets = await response.json();
        if (targets.some(target => target.title === 'Convoke' && target.url.endsWith('/renderer/index.html'))) {
          console.log('The installed Convoke window loaded.');
          return;
        }
      } catch (error) {
        if (error.code !== 'ENOENT' && !['TimeoutError', 'TypeError'].includes(error.name)) throw error;
      }
      await delay(300);
    }
    throw new Error('The installed Convoke window did not load within 60 seconds.');
  } finally {
    const stopped = exited.then(() => true, () => true);
    child.kill();
    if (!await Promise.race([stopped, delay(2000, false, { ref: false })])) {
      child.kill('SIGKILL');
      if (!await Promise.race([stopped, delay(2000, false, { ref: false })])) {
        child.unref();
        throw new Error('Could not stop the isolated Convoke test process.');
      }
    }
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

verifyInstalledApp(process.argv[2]).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
