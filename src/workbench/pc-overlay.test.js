'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createPcOverlay } = require('./pc-overlay');
const { createWindowsCursor, runGuard, fitCursorSize, cursorExtent } = require('./pc-cursor-windows');

const primary = { id: 1, label: 'Main monitor', bounds: { x: 0, y: 0, width: 1920, height: 1080 } };
const secondary = { id: 2, label: 'Side monitor', bounds: { x: -1600, y: 80, width: 1600, height: 900 } };

function fixture(displays = [primary, secondary], { onLoad, autoPaint = true, cursor = { x: 100, y: 80 }, getAppearance,
  platform = 'win32', createSystemCursor = () => ({ start() {}, stop() {} }), canRegister = () => true } = {}) {
  const windows = [];
  const shortcuts = new Map();
  const stops = [];
  const shown = [];
  const ipcMain = new EventEmitter();
  const screen = Object.assign(new EventEmitter(), { getPrimaryDisplay: () => primary, getAllDisplays: () => displays,
    getCursorScreenPoint: () => cursor });
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.messages = [];
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => this.destroyed,
        mainFrame: {},
        send: (_channel, message) => this.messages.push(message),
        setWindowOpenHandler() {},
      });
      windows.push(this);
    }

    async loadFile(_file, { query }) { this.surface = query.surface; await onLoad?.(this); }
    setBounds(bounds) { this.bounds = bounds; }
    setAlwaysOnTop(enabled, level) { this.priority = { enabled, level }; }
    setContentProtection(value) { this.protected = value; }
    setIgnoreMouseEvents(value) { this.ignoresMouse = value; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
    showInactive() {
      this.visible = true;
      shown.push(this);
      if (this.surface === 'effects' && autoPaint) {
        ipcMain.emit('pc-overlay:painted', { sender: this.webContents, senderFrame: this.webContents.mainFrame });
      }
    }
  }
  const globalShortcut = {
    register(accelerator, callback) {
      if (!canRegister(accelerator)) return false;
      shortcuts.set(accelerator, callback);
      return true;
    },
    unregister(accelerator) { shortcuts.delete(accelerator); },
  };
  const overlay = createPcOverlay({ BrowserWindow, ipcMain, screen, globalShortcut, getAppearance, platform, createSystemCursor, flushDesktop: async () => {}, onStop: reason => {
    stops.push(reason);
    overlay.hide();
  } });
  return { overlay, windows, shortcuts, stops, shown, ipcMain, screen };
}

test('an active Windows overlay shows compact banners and leaves the pointer to Windows on every display', async () => {
  const { overlay, windows, shown, ipcMain, stops } = fixture();
  assert.equal(windows.length, 0);
  await overlay.show({ displayId: '2', modelName: 'GPT-5.5', agentName: 'Reviewer' });
  const [target, effects, stop, mirror] = shown;
  assert.deepEqual(effects.bounds, secondary.bounds);
  for (const window of shown) {
    assert.equal(window.options.transparent, true);
    assert.equal(window.options.backgroundColor, '#00000000');
    assert.deepEqual(window.priority, { enabled: true, level: 'screen-saver' });
  }
  assert.equal(effects.ignoresMouse, true);
  assert.deepEqual(effects.messages.at(-1), { modelName: 'GPT-5.5', agentName: 'Reviewer', cursor: null, nativeCursor: true });
  assert.deepEqual(target.bounds, { x: -1026, y: 93, width: 452, height: 52 });
  assert.deepEqual(stop.bounds, { x: -675, y: 100, width: 94, height: 38 });
  assert.deepEqual(mirror.bounds, { x: 734, y: 13, width: 452, height: 52 });
  assert.equal(target.ignoresMouse, true);
  assert.equal(mirror.ignoresMouse, true);
  assert.equal(stop.ignoresMouse, undefined);
  assert.deepEqual(target.messages.at(-1), { modelName: 'GPT-5.5', agentName: 'Reviewer', displayName: 'Side monitor', target: true });
  assert.deepEqual(mirror.messages.at(-1), { ...target.messages.at(-1), target: false });

  overlay.update({ displayId: '2', cursor: { x: -11, y: 979 } });
  assert.equal(effects.messages.length, 1);
  assert.equal(mirror.messages.length, 1);
  overlay.update({ cursor: { x: 96, y: 140 } });
  assert.equal(effects.messages.at(-1).cursor, null);

  ipcMain.emit('pc-overlay:stop', { sender: mirror.webContents, senderFrame: mirror.webContents.mainFrame });
  ipcMain.emit('pc-overlay:stop', { sender: stop.webContents, senderFrame: {} });
  await Promise.resolve();
  assert.deepEqual(stops, []);
  ipcMain.emit('pc-overlay:stop', { sender: stop.webContents, senderFrame: stop.webContents.mainFrame });
  await Promise.resolve();
  assert.deepEqual(stops, ['overlay-button']);
  assert.ok(windows.every(window => window.destroyed));
  overlay.dispose();
});

test('overlay surfaces follow the effective theme without resolving it during pointer movement', async () => {
  let appearance = { theme: 'light', backgroundColor: '#e8f5fa', foregroundColor: '#16333f' };
  let reads = 0;
  const { overlay, shown, screen } = fixture([primary], { platform: 'darwin', getAppearance: () => { reads++; return { ...appearance }; } });
  overlay.refreshAppearance();
  assert.equal(reads, 0);
  await overlay.show({ modelName: 'GPT-5.5' });
  assert.equal(reads, 1);
  for (const window of shown) assert.deepEqual(window.messages.at(-1).appearance, appearance);

  const [banner, effects, stop] = shown;
  overlay.update({ cursor: { x: 120, y: 85 } });
  assert.equal(reads, 1);
  assert.equal(Object.hasOwn(effects.messages.at(-1), 'appearance'), false);
  assert.equal(banner.messages.length, 1);
  assert.equal(stop.messages.length, 1);

  appearance = { theme: 'dark', backgroundColor: '#111f2b', foregroundColor: '#d9f3fc' };
  overlay.refreshAppearance();
  for (const window of shown) assert.deepEqual(window.messages.at(-1).appearance, appearance);
  assert.deepEqual(effects.messages.at(-1).cursor, { x: 120, y: 85 });
  const counts = shown.map(window => window.messages.length);
  overlay.refreshAppearance();
  assert.deepEqual(shown.map(window => window.messages.length), counts);

  screen.emit('display-added', {}, secondary);
  await new Promise(resolve => setImmediate(resolve));
  const mirror = shown.at(-1);
  assert.equal(mirror.messages.at(-1).target, false);
  assert.deepEqual(mirror.messages.at(-1).appearance, appearance);
  overlay.dispose();
});

test('a session waits for its own border renderer and starts the visual cursor at the local pointer', async () => {
  const { overlay, shown, ipcMain } = fixture([primary], { platform: 'darwin', autoPaint: false });
  let started = false;
  const opening = overlay.show({ displayId: primary.id }).then(() => { started = true; });
  await new Promise(resolve => setImmediate(resolve));
  const [banner, effects] = shown;
  assert.deepEqual(effects.messages.at(-1).cursor, { x: 100, y: 80 });
  for (const [sender, senderFrame] of [[banner.webContents, banner.webContents.mainFrame], [effects.webContents, {}]]) {
    ipcMain.emit('pc-overlay:painted', { sender, senderFrame });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started, false);
  ipcMain.emit('pc-overlay:painted', { sender: effects.webContents, senderFrame: effects.webContents.mainFrame });
  await opening;
  assert.equal(started, true);
  overlay.dispose();
});

test('model snapshots exclude indicators only until the last current capture completes or aborts', async () => {
  const { overlay, windows } = fixture();
  await overlay.show();
  assert.ok(windows.every(window => !window.protected));
  let finish;
  const controller = new AbortController();
  const held = overlay.withCapture(() => new Promise(resolve => { finish = resolve; }), controller.signal);
  assert.equal(await overlay.withCapture(async () => {
    assert.ok(windows.every(window => window.protected));
    return 'snapshot';
  }), 'snapshot');
  assert.ok(windows.every(window => window.protected));
  controller.abort();
  assert.ok(windows.every(window => !window.protected));
  finish();
  await assert.rejects(held, { name: 'AbortError' });
  await assert.rejects(overlay.withCapture(async () => { throw new Error('capture failed'); }), /capture failed/);
  assert.ok(windows.every(window => !window.protected));
  const active = windows.slice();
  await overlay.withCapture(async () => {
    overlay.hide();
    assert.ok(active.every(window => window.destroyed));
    await overlay.show();
    assert.ok(windows.slice(active.length).every(window => window.protected));
  });
  assert.ok(windows.slice(active.length).every(window => !window.protected));
  assert.ok(active.every(window => window.destroyed && window.protected));
  overlay.dispose();
});

test('mirrored banners follow display changes and removing the approved display stops the overlay', async () => {
  const { overlay, windows, screen, stops, shortcuts } = fixture();
  await overlay.show({ displayId: primary.id, modelName: 'GPT-5.5' });
  const resized = { ...secondary, bounds: { ...secondary.bounds, width: 1000 } };
  screen.emit('display-metrics-changed', {}, resized);
  assert.deepEqual(windows[3].bounds, { x: -1326, y: 93, width: 452, height: 52 });
  screen.emit('display-removed', {}, resized);
  assert.equal(windows[3].destroyed, true);
  screen.emit('display-added', {}, secondary);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(windows[4].visible, true);
  assert.equal(windows[4].messages.at(-1).displayName, 'Main monitor');
  assert.equal(windows[4].messages.at(-1).agentName, undefined);
  assert.deepEqual(stops, []);

  screen.emit('display-removed', {}, primary);
  await Promise.resolve();
  assert.deepEqual(stops, ['display-removed']);
  assert.ok(windows.every(window => window.destroyed));
  assert.equal(shortcuts.size, 0);
  overlay.dispose();
});

test('an overlay stopped while loading never shows blank or stale windows', async () => {
  let finishLoad;
  const waiting = new Promise(resolve => { finishLoad = resolve; });
  const { overlay, windows, shown, stops, shortcuts } = fixture([primary, secondary], { onLoad: () => waiting });
  const opening = overlay.show({ displayId: secondary.id, modelName: 'GPT-5.5' });
  shortcuts.values().next().value();
  await Promise.resolve();
  finishLoad();
  await assert.rejects(opening, /stopped while opening/);
  assert.deepEqual(stops, ['overlay-shortcut']);
  assert.deepEqual(shown, []);
  assert.ok(windows.every(window => window.destroyed));
  overlay.dispose();
});

test('an overlay requires a global stop shortcut and uses the alternate when the first is busy', async () => {
  const attempts = [];
  const fallback = 'CommandOrControl+Shift+Alt+X';
  let fallbackAvailable = false;
  const { overlay, shortcuts, windows, stops } = fixture([primary], { canRegister(accelerator) {
    attempts.push(accelerator);
    return fallbackAvailable && accelerator === fallback;
  } });
  await assert.rejects(overlay.show(), /could not register a stop shortcut.*Ctrl\+Alt\+Esc or Ctrl\+Shift\+Alt\+X/);
  assert.deepEqual(attempts, ['CommandOrControl+Alt+Escape', fallback]);
  assert.equal(windows.length, 0);
  assert.equal(shortcuts.size, 0);

  fallbackAvailable = true;
  await overlay.show();
  assert.deepEqual([...shortcuts.keys()], [fallback]);
  assert.deepEqual(windows.find(window => window.surface === 'stop').messages.at(-1).shortcut,
    { keys: 'Control+Shift+Alt+X', label: 'Ctrl+Shift+Alt+X' });
  shortcuts.get(fallback)();
  await Promise.resolve();
  assert.deepEqual(stops, ['overlay-shortcut']);
  assert.equal(shortcuts.size, 0);
  overlay.dispose();
});

test('Windows installs its cursor after the border paints and restores it on renderer loss', async () => {
  const calls = [];
  const { overlay, ipcMain, shown, stops } = fixture([primary], { autoPaint: false, createSystemCursor: () => ({
    start() { calls.push('install'); }, stop() { calls.push('restore'); },
  }) });
  const opening = overlay.show();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, []);
  const effects = shown.find(window => window.surface === 'effects').webContents;
  ipcMain.emit('pc-overlay:painted', { sender: effects, senderFrame: effects.mainFrame });
  await opening;
  assert.deepEqual(calls, ['install']);
  effects.emit('render-process-gone');
  await Promise.resolve();
  overlay.dispose();
  assert.deepEqual(calls, ['install', 'restore']);
  assert.deepEqual(stops, ['overlay-unavailable']);
});

test('the Convoke cursor fits 120 percent of the configured arrow’s visible edge', () => {
  for (const [original, target] of [[19, 23], [150, 180]]) {
    const measure = size => Math.round(size * 0.75); // The artwork excludes transparent padding.
    const fitted = fitCursorSize(original, measure);
    assert.equal(measure(fitted), target);
  }
});

test('cursor fitting keeps the closest measured size when rasterization skips a pixel', () => {
  const measure = size => size + (size >= 23 ? 1 : 0);
  assert.equal(measure(fitCursorSize(19, measure)), 22);
});

test('cursor extent counts the outline and inverted pixels while excluding a soft glow from the fit', () => {
  const onBlack = [0, 0x442a11, 0x202024, 0xfffefa, 0xffffff, 0x442a11, 0];
  const onWhite = [0xffffff, 0xffe5cc, 0x202024, 0xfffefa, 0, 0xffe5cc, 0xffffff];
  assert.equal(cursorExtent(onBlack, onWhite, 7, 1, 1), 5);
  assert.equal(cursorExtent(onBlack, onWhite, 7, 1, 128), 3);
});

// Both ends use fake operating-system calls; running npm test never changes the desktop pointer.
function cursorFixture({ installError, prepareError } = {}) {
  const calls = [];
  const messages = [];
  const artwork = { size: 24 };
  const child = Object.assign(new EventEmitter(), {
    connected: true,
    send(message) {
      messages.push(message);
      if (message === 'restored') setImmediate(() => this.emit('close'));
    },
  });
  const lease = createWindowsCursor({
    native: {
      claim() { calls.push('reserve'); return 7; },
      close(handle) { assert.equal(handle, 7); calls.push('release'); },
      prepare() { calls.push('measure'); if (prepareError) throw prepareError; return artwork; },
      install(prepared) { assert.equal(prepared, artwork); calls.push('install'); if (installError) throw installError; },
      restore() { calls.push('restore'); return true; },
    },
    spawnGuard: () => child, onLost: () => calls.push('lost'),
  });
  return { lease, child, calls, messages };
}

test('a native cursor lease must arm crash recovery before any Windows role is replaced', async () => {
  const { lease, child, calls, messages } = cursorFixture();
  const opening = lease.start();
  child.emit('message', 'ready');
  assert.deepEqual(messages, ['arm']);
  assert.deepEqual(calls, ['reserve', 'measure']);
  child.emit('message', 'armed');
  await opening;
  const closed = lease.stop();
  assert.deepEqual(calls, ['reserve', 'measure', 'install', 'restore']);
  assert.deepEqual(messages, ['arm', 'restored']);
  await closed;
  await lease.stop();
  assert.deepEqual(calls, ['reserve', 'measure', 'install', 'restore', 'release']);
});

test('cancelling a pending guard handshake never installs a late native cursor', async () => {
  const { lease, child, calls } = cursorFixture();
  const opening = lease.start();
  const closed = lease.stop();
  child.emit('message', 'ready');
  child.emit('message', 'armed');
  await assert.rejects(opening, /stopped/);
  await closed;
  assert.deepEqual(calls, ['reserve', 'measure', 'release']);
});

test('a failure to measure the original cursor releases the reservation without changing cursor roles', async () => {
  const { lease, calls, messages } = cursorFixture({ prepareError: new Error('measurement failed') });
  await assert.rejects(lease.start(), /measurement failed/);
  await lease.stop();
  assert.deepEqual(calls, ['reserve', 'measure', 'release']);
  assert.deepEqual(messages, []);
});

test('a partially applied cursor scheme is restored when Windows rejects installation', async () => {
  const { lease, child, calls } = cursorFixture({ installError: new Error('role failed') });
  const opening = lease.start();
  child.emit('message', 'ready');
  child.emit('message', 'armed');
  await assert.rejects(opening, /role failed/);
  await lease.stop();
  assert.deepEqual(calls, ['reserve', 'measure', 'install', 'restore', 'release']);
});

test('a crashed restoration process revokes the lease and the main process restores the pointer', async () => {
  const { lease, child, calls } = cursorFixture();
  const opening = lease.start();
  child.emit('message', 'ready');
  child.emit('message', 'armed');
  await opening;
  child.emit('close');
  await lease.stop();
  assert.deepEqual(calls, ['reserve', 'measure', 'install', 'lost', 'restore', 'release']);
});

test('the independent guard restores after a main-process crash and disarms after normal cleanup', () => {
  for (const [messages, expectedRestores] of [[[], 0], [['arm'], 1], [['arm', 'restored'], 0]]) {
    const replies = [];
    const calls = [];
    const channel = Object.assign(new EventEmitter(), { connected: true, send: message => replies.push(message),
      disconnect() { this.connected = false; this.emit('disconnect'); } });
    runGuard(channel, { join: () => 7, close: handle => calls.push(handle), restore: () => { calls.push('restore'); return true; } });
    assert.deepEqual(replies, ['ready']);
    for (const message of messages) channel.emit('message', message);
    if (channel.connected) channel.disconnect();
    assert.equal(calls.filter(item => item === 'restore').length, expectedRestores);
    assert.equal(calls.filter(item => item === 7).length, 1);
  }
});
