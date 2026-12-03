'use strict';

const path = require('node:path');
const { createWindowsCursor } = require('./pc-cursor-windows');

const presentationChannel = 'pc-overlay:presentation';
const paintedChannel = 'pc-overlay:painted';
const stopChannel = 'pc-overlay:stop';
const surfaces = ['banner', 'effects', 'stop'];
const overlayFile = path.join(__dirname, '../renderer/pc-overlay.html');
const shortcutOptions = [
  { accelerator: 'CommandOrControl+Alt+Escape', keys: 'Alt+Escape', keyLabel: 'Alt+Esc' },
  { accelerator: 'CommandOrControl+Shift+Alt+X', keys: 'Shift+Alt+X', keyLabel: 'Shift+Alt+X' },
];

let dwmFlush;
async function flushWindowsDesktop() {
  dwmFlush ??= require('koffi').load('dwmapi.dll').func('int32_t __stdcall DwmFlush()');
  await new Promise((resolve, reject) => dwmFlush.async((error, status) => {
    if (error || status < 0) reject(error || new Error('Windows could not prepare the display for capture.'));
    else resolve();
  }));
}

function createPcOverlay({ BrowserWindow, ipcMain, screen, globalShortcut, onStop, getAppearance = () => null,
  platform = process.platform, flushDesktop = flushWindowsDesktop, createSystemCursor = createWindowsCursor }) {
  const mac = platform === 'darwin';
  const shortcutLabel = option => `${mac ? '⌘' : 'Ctrl+'}${option.keyLabel}`;
  let active;
  let disposed = false;
  let captures = 0;
  let cursorCleanup = Promise.resolve();

  function findDisplay(displayId) {
    if (displayId == null) return screen.getPrimaryDisplay();
    const display = screen.getAllDisplays().find(candidate => String(candidate.id) === String(displayId));
    if (!display) throw new Error('The selected display is no longer available.');
    return display;
  }

  function requestStop(reason) {
    const view = active;
    if (!view || view.stopping) return;
    view.stopping = true;
    Promise.resolve().then(() => {
      if (active === view) return onStop(reason);
    }).catch(error => {
      view.stopping = false;
      console.error('Could not stop computer control:', error);
    });
  }

  function receiveStop(event) {
    const contents = active?.windows.get('stop')?.webContents;
    if (contents && !contents.isDestroyed() && event.sender === contents && event.senderFrame === contents.mainFrame) {
      requestStop('overlay-button');
    }
  }

  function receivePainted(event) {
    const contents = active?.windows.get('effects')?.webContents;
    if (contents && event.sender === contents && event.senderFrame === contents.mainFrame) active.confirmPaint?.(true);
  }

  function registerShortcut(view) {
    for (const option of shortcutOptions) {
      if (globalShortcut?.register(option.accelerator, () => {
        if (active === view) requestStop('overlay-shortcut');
      })) return option;
    }
    return null;
  }

  function layout(display) {
    const area = display.bounds;
    const margin = Math.min(13, Math.floor(Math.min(area.width, area.height) / 8));
    const width = Math.min(452, area.width - 2 * margin);
    const height = Math.min(52, area.height - 2 * margin);
    const banner = { x: area.x + Math.floor((area.width - width) / 2), y: area.y + margin, width, height };
    const stopWidth = Math.min(94, Math.floor(width * 0.27));
    const padding = Math.min(7, Math.floor(height / 5));
    const stop = {
      x: banner.x + width - stopWidth - padding,
      y: banner.y + padding,
      width: stopWidth,
      height: height - 2 * padding,
    };
    return { effects: display.bounds, banner, stop };
  }

  function makeWindow(surface, bounds, onUnavailable) {
    const window = new BrowserWindow({
      ...bounds,
      title: 'Convoke computer control',
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      roundedCorners: false,
      enableLargerThanScreen: true,
      movable: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      webPreferences: {
        preload: path.join(__dirname, '../renderer/pc-overlay-preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        navigateOnDragDrop: false,
      },
    });
    // Electron initially fits the window to the work area, which excludes the taskbar.
    window.setBounds(bounds);
    window.setAlwaysOnTop(true, 'screen-saver');
    // Capture-based desktop viewers should see who is controlling the pointer.
    // On Windows the exclusion is applied only for Convoke's own snapshots.
    if (platform !== 'win32' || captures > 0) window.setContentProtection(true);
    if (surface !== 'stop') window.setIgnoreMouseEvents(true);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.on('render-process-gone', onUnavailable);
    window.on('closed', onUnavailable);
    return window;
  }

  function send(window, presentation, appearance) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send(presentationChannel, appearance ? { ...presentation, appearance } : presentation);
    }
  }

  function sendCursor(view, appearance) {
    if (platform === 'win32') {
      send(view.windows.get('effects'), { modelName: view.modelName, agentName: view.agentName, cursor: null, nativeCursor: true }, appearance);
      return;
    }
    const { bounds } = view.display;
    const point = view.cursor ?? screen.getCursorScreenPoint();
    const inside = Number.isFinite(point.x) && Number.isFinite(point.y) &&
      point.x >= bounds.x && point.x < bounds.x + bounds.width &&
      point.y >= bounds.y && point.y < bounds.y + bounds.height;
    let cursor = inside ? { x: point.x - bounds.x, y: point.y - bounds.y } : null;
    if (!cursor && !view.cursor) cursor = { x: Math.floor(bounds.width / 2), y: Math.floor(bounds.height / 2) };
    send(view.windows.get('effects'), { modelName: view.modelName, agentName: view.agentName, cursor }, appearance);
  }

  function sendBanner(view, window, target) {
    const { modelName, agentName, display } = view;
    const displayName = display.label || (display.id === screen.getPrimaryDisplay().id ? 'Primary display' : 'Approved display');
    send(window, { modelName, agentName, displayName, target }, view.appearance);
  }

  function sendPresentation(view) {
    if (!view.ready || view.stopping) return;
    const shortcut = view.shortcut && {
      keys: `${mac ? 'Meta' : 'Control'}+${view.shortcut.keys}`,
      label: shortcutLabel(view.shortcut),
    };
    sendCursor(view, view.appearance);
    send(view.windows.get('stop'), { shortcut }, view.appearance);
    sendBanner(view, view.windows.get('banner'), true);
    for (const mirror of view.mirrors.values()) {
      if (mirror.ready) sendBanner(view, mirror.window, false);
    }
  }

  function refreshAppearance() {
    const view = active;
    if (!view || view.stopping) return;
    const appearance = getAppearance();
    const previous = view.appearance;
    if (appearance?.theme === previous?.theme && appearance?.backgroundColor === previous?.backgroundColor &&
        appearance?.foregroundColor === previous?.foregroundColor) return;
    view.appearance = appearance;
    sendPresentation(view);
  }

  async function addMirror(view, display) {
    const id = String(display.id);
    if (String(view.display.id) === id || view.mirrors.has(id)) return;
    const mirror = { window: null, ready: false };
    const stillAttached = () => active === view && view.mirrors.get(id) === mirror;
    mirror.window = makeWindow('banner', layout(display).banner, () => {
      if (stillAttached()) requestStop('overlay-unavailable');
    });
    view.mirrors.set(id, mirror);
    try {
      await mirror.window.loadFile(overlayFile, { query: { surface: 'banner' } });
    } catch (error) {
      if (stillAttached()) throw error;
      return;
    }
    if (!stillAttached() || view.stopping) return;
    mirror.ready = true;
    if (view.ready) {
      sendBanner(view, mirror.window, false);
      mirror.window.showInactive();
    }
  }

  function removeMirror(view, display) {
    const id = String(display.id);
    const mirror = view.mirrors.get(id);
    if (!mirror) return;
    view.mirrors.delete(id);
    if (!mirror.window.isDestroyed()) mirror.window.destroy();
  }

  function moveToDisplay(view, display) {
    view.display = display;
    const positions = layout(display);
    for (const [surface, window] of view.windows) {
      if (!window.isDestroyed()) window.setBounds(positions[surface]);
    }
  }

  function displayRemoved(_event, display) {
    if (!active) return;
    if (String(active.display.id) === String(display.id)) requestStop('display-removed');
    else removeMirror(active, display);
  }

  function mirrorWhenActive(view, display) {
    addMirror(view, display).catch(() => {
      if (active === view) requestStop('overlay-unavailable');
    });
  }

  function displayAdded(_event, display) {
    if (active && !active.stopping) mirrorWhenActive(active, display);
  }

  function displayMetricsChanged(_event, display) {
    if (!active || active.stopping) return;
    if (String(active.display.id) === String(display.id)) {
      moveToDisplay(active, display);
      sendPresentation(active);
    } else {
      const mirror = active.mirrors.get(String(display.id));
      if (mirror && !mirror.window.isDestroyed()) mirror.window.setBounds(layout(display).banner);
    }
  }

  function hide() {
    const view = active;
    if (!view) return;
    active = undefined;
    if (view.systemCursor) cursorCleanup = view.systemCursor.stop();
    view.confirmPaint?.(false);
    if (view.shortcut) globalShortcut.unregister(view.shortcut.accelerator);
    for (const window of view.windows.values()) {
      if (!window.isDestroyed()) window.destroy();
    }
    for (const { window } of view.mirrors.values()) {
      if (!window.isDestroyed()) window.destroy();
    }
  }

  async function show({ displayId, modelName, agentName, cursor = null } = {}) {
    if (disposed) throw new Error('Computer control overlay is closed.');
    if (active) throw new Error('Computer control overlay is already visible.');
    const display = findDisplay(displayId);
    const view = { display, modelName, agentName, cursor, appearance: getAppearance(), windows: new Map(), mirrors: new Map(),
      shortcut: null, ready: false, stopping: false };
    active = view;
    try {
      view.shortcut = registerShortcut(view);
      if (!view.shortcut) {
        throw new Error(`PC Control could not register a stop shortcut. Free ${shortcutOptions.map(shortcutLabel).join(' or ')} and try again.`);
      }
      const positions = layout(display);
      const controlledLoads = surfaces.map(surface => {
        const window = makeWindow(surface, positions[surface], () => {
          if (active === view) requestStop('overlay-unavailable');
        });
        view.windows.set(surface, window);
        return window.loadFile(overlayFile, { query: { surface } });
      });
      await Promise.all([...controlledLoads, ...screen.getAllDisplays().map(display => addMirror(view, display))]);
      if (active !== view || view.stopping) throw new Error('Computer control stopped while opening the overlay.');
      view.ready = true;
      const painted = new Promise(resolve => { view.confirmPaint = resolve; });
      const timeout = setTimeout(() => view.confirmPaint(false), 4000);
      try {
        sendPresentation(view);
        for (const window of view.windows.values()) window.showInactive();
        for (const mirror of view.mirrors.values()) {
          if (mirror.ready) mirror.window.showInactive();
        }
        if (!await painted || active !== view || view.stopping) throw new Error('The computer control border and cursor could not be displayed.');
        if (platform === 'win32') {
          await cursorCleanup;
          if (active !== view || view.stopping) throw new Error('Computer control stopped before preparing its Windows pointer.');
          view.systemCursor = createSystemCursor({ onLost: () => {
            if (active === view) requestStop('overlay-unavailable');
          } });
          await view.systemCursor.start();
          if (active !== view || view.stopping) throw new Error('Computer control stopped while preparing its Windows pointer.');
        }
      } finally {
        clearTimeout(timeout);
        delete view.confirmPaint;
      }
    } catch (error) {
      if (active === view) hide();
      throw error;
    }
  }

  function update({ displayId, modelName, agentName, cursor } = {}) {
    if (!active || active.stopping) return;
    const view = active;
    const displayChanged = displayId != null && String(displayId) !== String(view.display.id);
    if (displayChanged) {
      const previous = view.display;
      const display = findDisplay(displayId);
      removeMirror(view, display);
      moveToDisplay(view, display);
      mirrorWhenActive(view, previous);
    }
    const namesChanged = (modelName !== undefined && modelName !== view.modelName) ||
      (agentName !== undefined && agentName !== view.agentName);
    if (modelName !== undefined) view.modelName = modelName;
    if (agentName !== undefined) view.agentName = agentName;
    if (cursor !== undefined) view.cursor = cursor;
    if (displayChanged || namesChanged) sendPresentation(view);
    else if (platform !== 'win32' && view.ready && cursor !== undefined) sendCursor(view);
  }

  function protectWindows(enabled) {
    if (!active) return;
    for (const window of active.windows.values()) {
      if (!window.isDestroyed()) window.setContentProtection(enabled);
    }
    for (const { window } of active.mirrors.values()) {
      if (!window.isDestroyed()) window.setContentProtection(enabled);
    }
  }

  async function withCapture(capture, signal) {
    signal?.throwIfAborted();
    if (platform !== 'win32') return capture();
    // Count overlapping captures, including ones started before a lease opens.
    // An aborted capture cannot publish an image and must release its exclusion.
    captures++;
    let released = false;
    function release() {
      if (released) return;
      released = true;
      if (--captures === 0) protectWindows(false);
    }
    try {
      signal?.addEventListener('abort', release, { once: true });
      if (captures === 1) protectWindows(true);
      if (active) await flushDesktop();
      signal?.throwIfAborted();
      const frame = await capture();
      signal?.throwIfAborted();
      return frame;
    } finally {
      signal?.removeEventListener('abort', release);
      release();
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    hide();
    ipcMain.removeListener(stopChannel, receiveStop);
    ipcMain.removeListener(paintedChannel, receivePainted);
    screen.removeListener('display-added', displayAdded);
    screen.removeListener('display-removed', displayRemoved);
    screen.removeListener('display-metrics-changed', displayMetricsChanged);
  }

  ipcMain.on(stopChannel, receiveStop);
  ipcMain.on(paintedChannel, receivePainted);
  screen.on('display-added', displayAdded);
  screen.on('display-removed', displayRemoved);
  screen.on('display-metrics-changed', displayMetricsChanged);
  return { show, update, refreshAppearance, hide, withCapture, dispose };
}

module.exports = { createPcOverlay };
