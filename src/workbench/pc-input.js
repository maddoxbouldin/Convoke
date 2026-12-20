'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { createWindowsInput } = require('./pc-input-windows');
const { createWindowsBackend, createWindowsSession } = require('./pc-windows');
const { createMacInput } = require('./pc-input-mac');

const maxEdge = 1600;
const maxPngBytes = 3 * 1024 * 1024;
const moveFrames = 16;
const moveFrameMs = 16;
const buttonReleaseWaitMs = 800;
const modifiers = new Set(['Control', 'Shift', 'Alt', 'Meta']);
const namedKeys = new Set(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space', 'Insert', 'Home', 'End',
  'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ...modifiers]);
const buttons = new Set(['left', 'right', 'middle']);
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function describe(screenDisplay) {
  const { width, height } = screenDisplay.bounds;
  const scale = Math.min(screenDisplay.scaleFactor, maxEdge / Math.max(width, height));
  return { id: String(screenDisplay.id), label: screenDisplay.label, bounds: { ...screenDisplay.bounds },
    width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)),
    scaleFactor: screenDisplay.scaleFactor, rotation: screenDisplay.rotation };
}

function coordinate(value, size) {
  if (!Number.isSafeInteger(value) || value < 0 || value >= size) throw new Error('Choose a point inside the captured image.');
  return value;
}

function pointInRect(display, rect, x, y) {
  function map(value, from, to) {
    coordinate(value, from);
    return Math.min(to - 1, Math.floor((value + 0.5) * to / from));
  }
  return { x: rect.x + map(x, display.width, rect.width), y: rect.y + map(y, display.height, rect.height) };
}

function samePoint(a, b) {
  return a.x === b.x && a.y === b.y;
}

function interpolatePoint(start, end, progress) {
  return { x: Math.round(start.x + (end.x - start.x) * progress), y: Math.round(start.y + (end.y - start.y) * progress) };
}

function validateKeys(keys) {
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 5 || keys.some(key =>
    typeof key !== 'string' || !(namedKeys.has(key) || /^(?:[a-z0-9]|F(?:[1-9]|1[0-2]))$/i.test(key)))) {
    throw new Error('Choose one named key or a modifier shortcut.');
  }
  const normalized = keys.map(key => key.length === 1 || /^f\d+$/i.test(key) ? key.toUpperCase() : key);
  if (new Set(normalized).size !== keys.length || normalized.slice(0, -1).some(key => !modifiers.has(key))) {
    throw new Error('Put distinct modifiers before the shortcut key.');
  }
  return normalized;
}

function createPcInput({ screen, desktopCapturer, systemPreferences, platform = process.platform, nativeInput }) {
  function listDisplays() {
    const primary = String(screen.getPrimaryDisplay().id);
    return screen.getAllDisplays().map(display => ({ ...describe(display), primary: String(display.id) === primary }));
  }
  function current(id) {
    const display = listDisplays().find(item => item.id === String(id));
    if (!display) throw new Error('The selected display is no longer available.');
    return display;
  }
  function verify(display) {
    const now = current(display.id);
    if (['x', 'y', 'width', 'height'].some(key => now.bounds[key] !== display.bounds[key]) ||
        now.scaleFactor !== display.scaleFactor || now.rotation !== display.rotation) {
      throw new Error('The display layout changed. Capture a fresh screenshot.');
    }
    return now;
  }
  async function capture({ signal, displayId } = {}) {
    signal?.throwIfAborted();
    function checkPermission() {
      if (platform === 'darwin' && ['denied', 'restricted'].includes(systemPreferences?.getMediaAccessStatus('screen'))) {
        throw new Error('Enable Screen Recording for Convoke in macOS Privacy & Security.');
      }
    }
    checkPermission();
    const display = current(displayId ?? screen.getPrimaryDisplay().id);
    const { width, height } = display.bounds;
    const thumbnailSize = { width: display.width, height: display.height };
    // Electron cannot cancel enumeration while the OS screen-sharing prompt is open.
    // Release the caller immediately on stop and discard any late image.
    let abort;
    let sources;
    try {
      const pending = desktopCapturer.getSources({ types: ['screen'], thumbnailSize, fetchWindowIcons: false });
      sources = signal ? await Promise.race([pending, new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      })]) : await pending;
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
    }
    signal?.throwIfAborted();
    checkPermission();
    verify(display);
    let thumbnail = sources.find(source => source.display_id === display.id)?.thumbnail;
    if (!thumbnail || thumbnail.isEmpty()) throw new Error('Could not capture the selected display. Check screen recording permission.');
    for (let attempt = 0; attempt < 5; attempt++) {
      const image = thumbnail.toPNG({ scaleFactor: 1 });
      if (image.length < 24 || !image.subarray(0, 8).equals(pngHeader)) throw new Error('The screen capture did not return a PNG.');
      const w = image.readUInt32BE(16);
      const h = image.readUInt32BE(20);
      if (!w || !h || Math.abs(w * height - h * width) > 2 * Math.max(width, height)) {
        throw new Error('The captured image does not match the selected display.');
      }
      if (Math.max(w, h) <= maxEdge && image.length <= maxPngBytes) {
        return { image, mimeType: 'image/png', display: { ...display, width: w, height: h } };
      }
      const shrink = Math.min(0.75, maxEdge / Math.max(w, h));
      thumbnail = thumbnail.resize({ width: Math.max(1, Math.floor(w * shrink)), quality: 'best' });
    }
    throw new Error('The screen capture exceeded the image size limit.');
  }
  function pointFor(display, x, y) {
    return pointInRect(display, display.bounds, x, y);
  }
  let busy = false;
  async function act({ action, display, signal, onCursor }) {
    signal?.throwIfAborted();
    if (busy) throw new Error('Another desktop input is in progress.');
    verify(display);
    if (!Number.isInteger(display.width) || !Number.isInteger(display.height) || display.width < 1 || display.height < 1 ||
        Math.max(display.width, display.height) > maxEdge) throw new Error('Capture the selected display first.');
    if (!['win32', 'darwin'].includes(platform)) throw new Error('PC input requires Windows or macOS.');
    nativeInput ??= platform === 'win32' ? createWindowsInput() : createMacInput();
    const rect = platform === 'win32' ? screen.dipToScreenRect(null, display.bounds) : display.bounds;
    let cursor = screen.getCursorScreenPoint();
    function readCursor() {
      return platform === 'win32' ? nativeInput.getCursorPosition() : screen.getCursorScreenPoint();
    }
    function reportCursor(point) {
      cursor = platform === 'win32' ? screen.screenToDipPoint(point) : point;
      onCursor?.(cursor);
    }
    async function confirmCursor(target) {
      let actual = readCursor();
      // Posted platform input can be observed on the next OS input tick.
      for (let attempt = 0; attempt < 3 && !samePoint(actual, target); attempt++) {
        await delay(12, undefined, { signal });
        actual = readCursor();
      }
      signal?.throwIfAborted();
      if (!samePoint(actual, target)) throw new Error('The mouse pointer did not reach the requested position.');
      reportCursor(actual);
    }
    async function glideTo(target) {
      const currentPoint = readCursor();
      if (samePoint(currentPoint, target)) {
        reportCursor(currentPoint);
        return false;
      }
      // Enter at the approved display's edge before animating across it.
      const start = {
        x: Math.min(Math.max(currentPoint.x, rect.x), rect.x + rect.width - 1),
        y: Math.min(Math.max(currentPoint.y, rect.y), rect.y + rect.height - 1),
      };
      async function frame(point) {
        signal?.throwIfAborted();
        verify(display);
        nativeInput.ready('move');
        nativeInput.move(point);
        await confirmCursor(point);
      }
      const entersDisplay = !samePoint(currentPoint, start);
      if (entersDisplay) await frame(start);
      const steps = Math.min(moveFrames, Math.max(Math.abs(target.x - start.x), Math.abs(target.y - start.y)));
      // Use absolute frame times so Windows timer rounding does not accumulate across the glide.
      const firstFrameAt = performance.now() + (entersDisplay ? moveFrameMs : 0);
      for (let step = 1; step <= steps; step++) {
        const wait = firstFrameAt + (step - 1) * moveFrameMs - performance.now();
        if (wait > 0) await delay(wait, undefined, { signal });
        await frame(interpolatePoint(start, target, step / steps));
      }
      return true;
    }
    function keyboardTarget() {
      if (String(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id) !== display.id) {
        throw new Error('Move the pointer to the selected display before sending keyboard input.');
      }
      return nativeInput.keyboardTarget(rect);
    }
    busy = true;
    try {
      if (platform === 'win32' && action.type === 'move') {
        // Approval can arrive before Windows delivers the approving button's release.
        const deadline = performance.now() + buttonReleaseWaitMs;
        for (;;) {
          try {
            nativeInput.ready('move');
            break;
          } catch (error) {
            if (error.code !== 'PC_MOUSE_BUTTON_DOWN' || performance.now() >= deadline) throw error;
            await delay(24, undefined, { signal });
          }
        }
      } else {
        nativeInput.ready(action.type);
      }
      if (action.type === 'type' || action.type === 'key') {
        const target = keyboardTarget();
        if (action.type === 'key') {
          nativeInput.chord(validateKeys(action.keys));
        } else {
          if (typeof action.text !== 'string' || !action.text.length || action.text.length > 4000 || action.text.includes('\0')) {
            throw new Error('Enter between 1 and 4,000 characters, without NUL characters.');
          }
          const chars = Array.from(action.text);
          for (let offset = 0; offset < chars.length; offset += 12) {
            signal?.throwIfAborted();
            verify(display);
            if (target !== keyboardTarget()) throw new Error('The focused window changed. Text entry stopped.');
            nativeInput.ready(action.type);
            nativeInput.text(chars.slice(offset, offset + 12).join(''));
            if (offset + 12 < chars.length) await delay(10, undefined, { signal });
          }
        }
      } else {
        if (!['move', 'click', 'double_click', 'drag', 'scroll'].includes(action.type)) throw new Error('Unsupported desktop action.');
        const start = pointInRect(display, rect, action.x, action.y);
        const end = action.type === 'drag' ? pointInRect(display, rect, action.toX, action.toY) : start;
        const button = action.button ?? 'left';
        if (!buttons.has(button)) throw new Error('Choose a supported mouse button.');
        if (action.type === 'scroll' && (![action.deltaX, action.deltaY].every(n => Number.isInteger(n) && Math.abs(n) <= 20) ||
            (!action.deltaX && !action.deltaY))) throw new Error('Scroll between 1 and 20 notches.');
        if (action.type === 'move') {
          const moved = await glideTo(start);
          return { performed: action.type, cursor, moved };
        }
        nativeInput.checkPoint(start);
        if (action.type === 'drag') nativeInput.checkPoint(end);
        await glideTo(start);
        signal?.throwIfAborted();
        verify(display);
        nativeInput.ready(action.type);
        if (action.type === 'click' || action.type === 'double_click') {
          nativeInput.click(start, button, action.type === 'click' ? 1 : 2);
        } else if (action.type === 'scroll') {
          nativeInput.scroll(start, action.deltaX, action.deltaY);
        } else if (action.type === 'drag') {
          if (platform === 'darwin') nativeInput.checkPoint(start);
          let at = start;
          nativeInput.button(start, button, true, 1);
          try {
            for (let step = 1; step <= 10; step++) {
              await delay(15, undefined, { signal });
              verify(display);
              const next = interpolatePoint(start, end, step / 10);
              nativeInput.checkPoint(next);
              nativeInput.move(next, button);
              at = next;
              await confirmCursor(at);
            }
          } finally {
            nativeInput.button(at, button, false, 1);
          }
        }
      }
      return { performed: action.type, cursor };
    } finally {
      busy = false;
    }
  }
  let windowsBackend;
  function createWindowSession() {
    nativeInput ??= createWindowsInput();
    windowsBackend ??= createWindowsBackend(nativeInput.inspectWindowProcess);
    return createWindowsSession(windowsBackend, display => {
      verify(display);
      return screen.dipToScreenRect(null, display.bounds);
    }, () => nativeInput.prepareFocusRetry());
  }
  return { capture, act, listDisplays, pointFor, ...(platform === 'win32' && { createWindowSession }) };
}

module.exports = { createPcInput };
