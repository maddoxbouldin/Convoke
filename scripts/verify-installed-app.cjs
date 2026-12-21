const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

function checkWorkspace(webSocketUrl) {
  return new Promise(resolve => {
    const socket = new WebSocket(webSocketUrl);
    const timer = setTimeout(() => finish(null), 2500);

    function finish(status) {
      clearTimeout(timer);
      socket.close();
      resolve(status);
    }

    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: {
          returnByValue: true,
          expression: `(() => {
            const app = document.getElementById('app');
            const composer = document.getElementById('prompt');
            const retry = document.getElementById('startup-retry');
            if (retry && !retry.hidden) return 'failed';
            if (app && !app.inert && !document.documentElement.hasAttribute('data-startup')) {
              const visible = id => document.getElementById(id)?.getClientRects().length > 0;
              const isMac = ${process.platform === 'darwin'};
              if (window.convoke?.platform !== '${process.platform}' ||
                  typeof window.convoke.onOpenQuestion !== 'function' ||
                  typeof window.convoke.importDroppedSkills !== 'function' ||
                  !document.querySelector('.notification-question-count') ||
                  (isMac && (!visible('show-sidebar') || visible('application-menu') || visible('window-controls'))) ||
                  (!isMac && !visible('application-menu'))) return 'failed';
            }
            return app && !app.inert && !document.documentElement.hasAttribute('data-startup') &&
              composer && !composer.disabled && composer.getClientRects().length ? 'ready' : 'loading';
          })()`,
        },
      }));
    }, { once: true });
    socket.addEventListener('error', () => finish(null), { once: true });
    socket.addEventListener('message', event => {
      const response = JSON.parse(event.data);
      if (response.id === 1) finish(response.result?.result?.value);
    });
  });
}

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
        const target = targets.find(target => target.title === 'Convoke' && target.url.split('?')[0].endsWith('/renderer/index.html'));
        if (target?.webSocketDebuggerUrl) {
          const status = await checkWorkspace(target.webSocketDebuggerUrl);
          if (status === 'failed') throw new Error('The installed Convoke app showed a workspace startup error.');
          if (status === 'ready') {
            console.log('The installed Convoke workspace opened and the composer is ready.');
            return;
          }
        }
      } catch (error) {
        // Chromium briefly holds an exclusive handle while writing DevToolsActivePort on Windows.
        if (!['ENOENT','EBUSY'].includes(error.code) && !['TimeoutError', 'TypeError'].includes(error.name)) throw error;
      }
      await delay(300);
    }
    throw new Error('The installed Convoke workspace did not become interactive within 60 seconds.');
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
