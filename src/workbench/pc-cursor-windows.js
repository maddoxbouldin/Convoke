'use strict';

const { fork } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const schemeLock = 'Local\\Convoke.PcControl.Cursor';
const cursorFile = path.join(__dirname, '../renderer/pc-agent-cursor.cur');
const arrowRole = 32512;
// OCR_NORMAL, IBEAM, WAIT, CROSS, UP, the sizing/move cursors, NO, HAND and APPSTARTING.
const standardRoles = [arrowRole, 32513, 32514, 32515, 32516, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650];
const optionalRoles = [32651, 32671, 32672]; // Help, pin, person (Windows version dependent).

function cursorResource(file, size) {
  // Standard .cur directory. Windows takes the selected PNG prefixed by its 4-byte hotspot.
  const count = file.readUInt16LE(4);
  let entry;
  for (let index = 0; index < count; index++) {
    entry = 6 + index * 16;
    if ((file[entry] || 256) >= size) break;
  }
  const offset = file.readUInt32LE(entry + 12);
  const length = file.readUInt32LE(entry + 8);
  return Buffer.concat([file.subarray(entry + 4, entry + 8), file.subarray(offset, offset + length)]);
}

function fitCursorSize(originalExtent, measureArtwork) {
  const target = Math.round(originalExtent * 1.2);
  let size = target;
  let bestSize = size;
  let bestError = Infinity;
  let undersized = 0;
  let oversized = 0;
  // Rasterization and the point at which we switch artwork resolutions can round differently.
  for (let attempt = 0; attempt < 6; attempt++) {
    const extent = measureArtwork(size);
    const difference = target - extent;
    const error = Math.abs(difference);
    if (!error) return size;
    if (error < bestError || (error === bestError && size < bestSize)) {
      bestError = error;
      bestSize = size;
    }
    if (difference > 0) undersized = size;
    else oversized = size;
    if (undersized && oversized) {
      if (oversized - undersized <= 1) break;
      size = Math.floor((undersized + oversized) / 2);
    } else {
      const estimate = Math.round(size * target / extent);
      size = estimate === size ? size + Math.sign(difference) : estimate;
    }
  }
  return bestSize;
}

function cursorExtent(onBlack, onWhite, width, height, minimumOpacity) {
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  // Transparent pixels keep the full 255-level difference between the backgrounds.
  // Inverted monochrome pixels also count because their difference is negative.
  const backgroundLimit = 255 - minimumOpacity;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const black = onBlack[y * width + x];
      const white = onWhite[y * width + x];
      if (((white >>> 16) & 255) - ((black >>> 16) & 255) > backgroundLimit
        && ((white >>> 8) & 255) - ((black >>> 8) & 255) > backgroundLimit
        && (white & 255) - (black & 255) > backgroundLimit) continue;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }
  }
  if (right < 0) throw new Error('The Windows pointer has no visible pixels to measure.');
  return Math.max(right - left + 1, bottom - top + 1);
}

function windowsCursorMeasurement(koffi, user) {
  const gdi = koffi.load('gdi32.dll');
  const iconInfoType = koffi.struct({
    icon: 'int', hotspotX: 'uint32_t', hotspotY: 'uint32_t', mask: 'uintptr_t', color: 'uintptr_t',
  });
  const bitmapType = koffi.struct({
    type: 'int', width: 'int', height: 'int', rowBytes: 'int', planes: 'uint16_t', bitsPerPixel: 'uint16_t', bits: 'void *',
  });
  const getIconInfo = user.func('__stdcall', 'GetIconInfo', 'int', ['uintptr_t', koffi.out(koffi.pointer(iconInfoType))]);
  const getObject = gdi.func('__stdcall', 'GetObjectW', 'int', ['uintptr_t', 'int', koffi.out(koffi.pointer(bitmapType))]);
  const drawIcon = user.func('int __stdcall DrawIconEx(uintptr_t, int, int, uintptr_t, int, int, uint32_t, uintptr_t, uint32_t)');
  const createDC = gdi.func('uintptr_t __stdcall CreateCompatibleDC(uintptr_t)');
  const createDib = gdi.func('uintptr_t __stdcall CreateDIBSection(uintptr_t, const void *, uint32_t, _Out_ void **, uintptr_t, uint32_t)');
  const selectObject = gdi.func('uintptr_t __stdcall SelectObject(uintptr_t, uintptr_t)');
  const deleteDC = gdi.func('int __stdcall DeleteDC(uintptr_t)');
  const deleteObject = gdi.func('int __stdcall DeleteObject(uintptr_t)');
  const flush = gdi.func('int __stdcall GdiFlush()');

  return function measureCursor(handle, minimumOpacity = 1) {
    const info = {};
    if (!handle || !getIconInfo(handle, info)) throw new Error('Windows could not read the pointer.');
    const bitmap = {};
    try {
      if (!getObject(info.color || info.mask, koffi.sizeof(bitmapType), bitmap)) {
        throw new Error('Windows could not read the pointer bitmap.');
      }
    } finally {
      if (info.mask) deleteObject(info.mask);
      if (info.color) deleteObject(info.color);
    }

    const { width } = bitmap;
    // Monochrome cursor masks stack the AND and XOR images vertically.
    const height = info.color ? bitmap.height : bitmap.height / 2;
    const header = Buffer.alloc(40); // BITMAPINFOHEADER, 32-bit top-down BI_RGB.
    header.writeUInt32LE(header.length, 0);
    header.writeInt32LE(width, 4);
    header.writeInt32LE(-height, 8);
    header.writeUInt16LE(1, 12);
    header.writeUInt16LE(32, 14);
    const dc = createDC(0);
    if (!dc) throw new Error('Windows could not prepare to measure the pointer.');
    let dib;
    try {
      const address = [null];
      dib = createDib(dc, header, 0, address, 0, 0);
      if (!dib || !selectObject(dc, dib)) throw new Error('Windows could not prepare the pointer bitmap.');
      const backgroundPixels = new Uint32Array(width * height);
      // Both backgrounds reveal transparent padding, solid pixels and inverted monochrome pixels.
      const [onBlack, onWhite] = [0, 0xffffff].map(background => {
        backgroundPixels.fill(0xff000000 + background);
        koffi.encode(address[0], 'uint32_t', backgroundPixels, backgroundPixels.length);
        if (!drawIcon(dc, 0, 0, handle, 0, 0, 0, 0, 3) || !flush()) {
          throw new Error('Windows could not draw the pointer for measurement.');
        }
        // Copy the raster into managed memory so Electron does not need an external ArrayBuffer.
        return koffi.decode(address[0], 'uint32_t', backgroundPixels.length);
      });
      return cursorExtent(onBlack, onWhite, width, height, minimumOpacity);
    } finally {
      deleteDC(dc);
      if (dib) deleteObject(dib);
    }
  };
}

function windowsCursorApi() {
  const koffi = require('koffi');
  const user = koffi.load('user32.dll');
  const kernel = koffi.load('kernel32.dll');
  const createSemaphore = kernel.func('uintptr_t __stdcall CreateSemaphoreW(void *, int32_t, int32_t, str16)');
  const openSemaphore = kernel.func('uintptr_t __stdcall OpenSemaphoreW(uint32_t, int, str16)');
  const wait = kernel.func('uint32_t __stdcall WaitForSingleObject(uintptr_t, uint32_t)');
  const close = kernel.func('int __stdcall CloseHandle(uintptr_t)');
  const createCursor = user.func('uintptr_t __stdcall CreateIconFromResourceEx(const void *, uint32_t, int, uint32_t, int, int, uint32_t)');
  const setCursor = user.func('int __stdcall SetSystemCursor(uintptr_t, uint32_t)');
  const destroyCursor = user.func('int __stdcall DestroyCursor(uintptr_t)');
  const loadCursor = user.func('uintptr_t __stdcall LoadCursorW(uintptr_t, uintptr_t)');
  const systemParameters = user.func('int __stdcall SystemParametersInfoW(uint32_t, uint32_t, void *, uint32_t)');
  const measureCursor = windowsCursorMeasurement(koffi, user);
  function createArtwork(bits, size) {
    const handle = createCursor(bits, bits.length, 0, 0x30000, size, size, 0);
    if (!handle) throw new Error('Windows could not load the PC Control pointer artwork.');
    return handle;
  }
  return {
    claim() {
      const handle = createSemaphore(null, 1, 1, schemeLock);
      if (!handle) throw new Error('Windows could not reserve the PC Control pointer.');
      if (wait(handle, 0) !== 0) {
        close(handle);
        throw new Error('Another Convoke session is using the Windows pointer.');
      }
      // Both processes hold a reference. The reservation disappears only after both have
      // closed their handles, including when Windows closes the handles of a crashed process.
      return handle;
    },
    join: () => openSemaphore(0x100000, 0, schemeLock),
    close,
    prepare() {
      // Load the configured Arrow before replacing any role. Its physical bitmap includes the
      // user's cursor-size setting, even when the pointer currently shows a different role.
      const originalExtent = measureCursor(loadCursor(0, arrowRole));
      const file = fs.readFileSync(cursorFile);
      const size = fitCursorSize(originalExtent, candidate => {
        const handle = createArtwork(cursorResource(file, candidate), candidate);
        try {
          return measureCursor(handle, 128); // Fit the arrow silhouette without counting the soft glow.
        } finally {
          destroyCursor(handle);
        }
      });
      // Windows scales the artwork and its hotspot together using the same square canvas.
      return { bits: cursorResource(file, size), size };
    },
    install({ bits, size }) {
      for (const role of [...standardRoles, ...optionalRoles]) {
        // SetSystemCursor consumes the handle on success. Never give it a shared cursor.
        const handle = createArtwork(bits, size);
        if (!setCursor(handle, role)) {
          destroyCursor(handle);
          if (standardRoles.includes(role)) throw new Error('Windows could not apply the PC Control pointer.');
        }
      }
    },
    // SPI_SETCURSORS reloads the user's configured scheme, including animated and large
    // cursors. Flags zero makes no change to their profile or registry.
    restore: () => Boolean(systemParameters(0x0057, 0, null, 0)),
  };
}

function forkGuard() {
  return fork(__filename, ['--cursor-guard'], {
    env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, ELECTRON_RUN_AS_NODE: '1' },
    execArgv: [], detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
}

function runGuard(channel, api) {
  const lock = api.join();
  if (!lock) {
    channel.disconnect();
    return;
  }
  let armed = false;
  let closed = false;
  function finish() {
    if (closed) return;
    if (armed && !api.restore()) {
      // The interactive desktop can be temporarily unavailable during a session switch.
      setTimeout(finish, 250);
      return;
    }
    closed = true;
    api.close(lock);
    if (channel.connected) channel.disconnect();
  }
  channel.once('disconnect', finish);
  channel.on('message', message => {
    if (closed) return;
    if (message === 'arm') {
      armed = true;
      channel.send('armed', error => { if (error) finish(); });
    } else if (message === 'restored') {
      armed = false;
      finish();
    }
  });
  channel.send('ready', error => { if (error) finish(); });
}

function createWindowsCursor({ onLost, native = windowsCursorApi(), spawnGuard = forkGuard }) {
  let child;
  let lock;
  let dirty = false;
  let stopped = false;
  let shutdownTimeout;
  let rejectOpening;
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  function release() {
    if (lock) native.close(lock);
    lock = null;
    resolveClosed();
  }
  function restore() {
    if (dirty && native.restore()) dirty = false;
  }
  function childClosed() {
    clearTimeout(shutdownTimeout);
    child = null;
    if (!stopped) {
      stopped = true;
      rejectOpening?.(new Error('The Windows pointer recovery process closed.'));
      onLost();
    }
    // The main process also owns recovery if the guard itself crashes.
    function recover() {
      restore();
      if (dirty) setTimeout(recover, 250);
      else release();
    }
    recover();
  }
  function tell(message) {
    if (child?.connected) child.send(message, error => {
      if (error && child?.connected) child.disconnect();
    });
  }
  function stop() {
    if (stopped) return closed;
    stopped = true;
    rejectOpening?.(new Error('Computer control stopped while preparing its Windows pointer.'));
    restore();
    if (child?.connected) {
      if (dirty) child.disconnect(); // Independent retry if the desktop is temporarily unavailable.
      else {
        tell('restored');
        // We have already restored the scheme. A hung guard must not hold up subsequent leases.
        shutdownTimeout = setTimeout(() => child?.kill(), 1500);
        shutdownTimeout.unref();
      }
    } else if (!child) release();
    return closed;
  }
  async function start() {
    if (stopped) throw new Error('Computer control stopped before preparing its Windows pointer.');
    let timeout;
    try {
      lock = native.claim();
      const artwork = native.prepare();
      child = spawnGuard();
      child.once('error', () => {
        rejectOpening?.(new Error('The Windows pointer recovery process could not start.'));
      });
      child.once('close', childClosed);
      child.once('disconnect', () => {
        if (!stopped) {
          stop();
          onLost();
        }
      });
      await new Promise((resolve, reject) => {
        rejectOpening = reject;
        timeout = setTimeout(() => reject(new Error('The Windows pointer recovery process did not respond.')), 4000);
        child.on('message', message => {
          if (stopped) return;
          if (message === 'ready') tell('arm');
          if (message === 'armed') resolve();
        });
      });
      if (stopped) throw new Error('Computer control stopped while preparing its Windows pointer.');
      dirty = true; // Every exit, including failure partway through the role list, must roll back.
      native.install(artwork);
    } catch (error) {
      stop();
      throw error;
    } finally {
      clearTimeout(timeout);
      rejectOpening = null;
    }
  }
  return { start, stop };
}

if (require.main === module && process.argv[2] === '--cursor-guard' && process.send) {
  runGuard(process, windowsCursorApi());
}

module.exports = { createWindowsCursor, runGuard, fitCursorSize, cursorExtent };
