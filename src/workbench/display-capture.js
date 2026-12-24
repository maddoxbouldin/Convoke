'use strict';

const { setTimeout: delay } = require('node:timers/promises');

function layout(screen) {
  return screen.getAllDisplays().map(({ id, bounds, scaleFactor, rotation }) =>
    [String(id), bounds.x, bounds.y, bounds.width, bounds.height, scaleFactor, rotation]);
}

// Electron can return a real image with display_id === '' on Windows. Source
// order and screen:NN:0 are not monitor IDs. Match by elimination only if
// every other monitor is accounted for by exactly one identified source.
function sourceForDisplay(sources, ids, target) {
  const remaining = new Set(ids);
  if (remaining.size !== ids.length || !remaining.has(target)) return;
  const identified = sources.filter(source => String(source.display_id ?? '') === target);
  if (identified.length) return identified.length === 1 ? identified[0] : undefined;
  if (sources.length !== ids.length) return;
  let anonymous;
  for (const source of sources) {
    const id = String(source.display_id ?? '');
    if (id) {
      if (!remaining.delete(id)) return;
    } else {
      if (anonymous || source.id?.startsWith('window:')) return;
      anonymous = source;
    }
  }
  if (remaining.size === 1 && remaining.has(target)) return anonymous;
}

async function enumerate(desktopCapturer, thumbnailSize, signal, timeoutMs) {
  // Electron cannot cancel enumeration or a pending OS prompt. Stop waiting
  // immediately on revocation and never publish late results.
  signal?.throwIfAborted();
  let timer, abort;
  try {
    const pending = desktopCapturer.getSources({ types: ['screen'], thumbnailSize, fetchWindowIcons: false });
    return await Promise.race([pending, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Screen capture timed out. Check that the desktop is awake and unlocked.')), timeoutMs);
      abort = () => reject(signal.reason);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    })]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

async function captureDisplay({ screen, desktopCapturer, systemPreferences, platform = process.platform,
  display, thumbnailSize, signal, timeoutMs = platform === 'darwin' ? 60_000 : 8000 }) {
  signal?.throwIfAborted();
  const initial = layout(screen);
  const target = String(display.id);
  const ids = initial.map(([id]) => id);
  const { x, y, width, height } = display.bounds;
  const expected = [target, x, y, width, height, display.scaleFactor, display.rotation];
  function verify() {
    signal?.throwIfAborted();
    if (platform === 'darwin' && ['denied', 'restricted'].includes(systemPreferences?.getMediaAccessStatus('screen'))) {
      throw new Error('Enable Screen Recording for Convoke in macOS Privacy & Security.');
    }
    const now = layout(screen);
    if (!initial.some(row => row.every((value, i) => value === expected[i])) ||
        now.length !== initial.length || now.some((row, j) => row.some((value, i) => value !== initial[j][i]))) {
      throw new Error('The display layout changed. Capture a fresh screenshot.');
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    verify();
    const sources = await enumerate(desktopCapturer, thumbnailSize, signal, timeoutMs);
    verify();
    const source = sourceForDisplay(sources, ids, target);
    const image = source?.thumbnail;
    if (image && !image.isEmpty()) {
      const size = image.getSize?.();
      if (size && (!size.width || !size.height ||
          Math.abs(size.width * height - size.height * width) > 2 * Math.max(width, height))) {
        throw new Error('The captured image does not match the selected display.');
      }
      return image;
    }
    if (attempt) {
      if (sources.length && !source) throw new Error('Could not identify the selected display among the capture sources. Refresh the display list and select the monitor again.');
      throw new Error('The selected display returned no image. Check that the desktop is awake and unlocked.');
    }
    await delay(100, undefined, { signal });
  }
}

module.exports = { captureDisplay, sourceForDisplay };
