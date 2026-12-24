'use strict';

const path = require('node:path');
const { sourceForDisplay } = require('./display-capture');

// Capture a single OS video track. Keep canvas scaling and JPEG compression
// outside both the Electron main process and the chat renderer.
async function openMonitor({ BrowserWindow, screen, desktopCapturer, systemPreferences, display, signal }) {
  signal.throwIfAborted();
  if (process.platform === 'darwin' && ['denied', 'restricted'].includes(systemPreferences.getMediaAccessStatus('screen'))) {
    throw Object.assign(new Error(), { publicMessage: 'Allow Screen Recording for Convoke in macOS Privacy & Security.' });
  }
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  signal.throwIfAborted();
  const source = sourceForDisplay(sources, screen.getAllDisplays().map(d => String(d.id)), String(display.id));
  if (!source || !source.id.startsWith('screen:')) {
    throw Object.assign(new Error(), { publicMessage: 'Could not identify that monitor. Refresh the display list and try again.' });
  }

  const owner = new BrowserWindow({ show: false, focusable: false, skipTaskbar: true, width: 64, height: 64,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false,
      // Only one encoder can run. Reuse its isolated, in-memory session
      // instead of accumulating Chromium sessions on every monitor switch.
      backgroundThrottling: false, partition: 'convoke-monitor-stream' } });
  const contents = owner.webContents;
  const session = contents.session;
  const dispose = () => {
    session.setDisplayMediaRequestHandler(null);
    if (!owner.isDestroyed()) owner.destroy();
  };
  signal.addEventListener('abort', dispose, { once: true });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  session.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === 'display-capture'));
  session.setPermissionCheckHandler((_contents, permission) => permission === 'display-capture');
  let granted = false;
  session.setDisplayMediaRequestHandler((request, done) => {
    if (granted || signal.aborted || request.frame !== contents.mainFrame || !request.videoRequested || request.audioRequested) {
      return done(null);
    }
    granted = true;
    done({ video: source });
  });
  await owner.loadFile(path.join(__dirname, 'monitor-stream.html'));
  signal.throwIfAborted();
  await contents.executeJavaScript('startMonitor()', true);
  return async ({ fps, quality, maxWidth, bandwidthKbps }) => {
    signal.throwIfAborted();
    const settings = JSON.stringify({ fps, quality, maxWidth, bandwidthKbps });
    return contents.executeJavaScript('captureFrame(' + settings + ')');
  };
}

module.exports = { openMonitor };
