'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const pendingRestoreFrame = Symbol('pending restore frame');

function createWindowsBackend(inspectProcess, koffi = require('koffi')) {
  const user = koffi.load('user32.dll');
  const dwm = koffi.load('dwmapi.dll');
  const callback = koffi.proto('__stdcall', null, 'int', ['uintptr_t', 'intptr_t']);
  const enumerate = user.func('__stdcall', 'EnumWindows', 'int', [koffi.pointer(callback), 'intptr_t']);
  const visible = user.func('int __stdcall IsWindowVisible(uintptr_t)');
  const enabled = user.func('int __stdcall IsWindowEnabled(uintptr_t)');
  const iconic = user.func('int __stdcall IsIconic(uintptr_t)');
  const foreground = user.func('uintptr_t __stdcall GetForegroundWindow()');
  const setForeground = user.func('int __stdcall SetForegroundWindow(uintptr_t)');
  const placement = user.func('int __stdcall GetWindowPlacement(uintptr_t, void *)');
  const monitorFor = user.func('uintptr_t __stdcall MonitorFromWindow(uintptr_t, uint32_t)');
  const monitorInfo = user.func('int __stdcall GetMonitorInfoW(uintptr_t, void *)');
  const threadDesktop = user.func('uintptr_t __stdcall GetThreadDesktop(uint32_t)');
  const objectInfo = user.func('int __stdcall GetUserObjectInformationW(uintptr_t, int, void *, uint32_t, void *)');
  const related = user.func('uintptr_t __stdcall GetWindow(uintptr_t, uint32_t)');
  const style = user.func('int32_t __stdcall GetWindowLongW(uintptr_t, int)');
  const titleText = user.func('int __stdcall GetWindowTextW(uintptr_t, void *, int)');
  const attribute = dwm.func('int32_t __stdcall DwmGetWindowAttribute(uintptr_t, uint32_t, void *, uint32_t)');
  const show = user.func('int __stdcall ShowWindowAsync(uintptr_t, int)');

  function fits(rect, bounds, offset = 0, dx = 0, dy = 0) {
    const left = bounds.readInt32LE(offset) + dx, top = bounds.readInt32LE(offset + 4) + dy;
    const right = bounds.readInt32LE(offset + 8) + dx, bottom = bounds.readInt32LE(offset + 12) + dy;
    return right > left && bottom > top && left >= rect.x && top >= rect.y &&
      right <= rect.x + rect.width && bottom <= rect.y + rect.height;
  }

  function onDisplay(hwnd, rect, minimized) {
    if (!minimized) {
      // Physical DWM bounds exclude the invisible resize borders of maximized windows.
      const frame = Buffer.alloc(16);
      return attribute(hwnd, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */, frame, 16) === 0 && fits(rect, frame);
    }
    // Windows uses the pre-minimize rectangle for MonitorFromWindow. The iconic DWM frame
    // can be parked offscreen. Verify the monitor and the normal placement before restoring.
    const monitor = monitorFor(hwnd, 0 /* MONITOR_DEFAULTTONULL */);
    const info = Buffer.alloc(40); // MONITORINFO
    info.writeUInt32LE(info.length);
    if (!monitor || !monitorInfo(monitor, info) || info.readInt32LE(4) !== rect.x ||
        info.readInt32LE(8) !== rect.y || info.readInt32LE(12) !== rect.x + rect.width ||
        info.readInt32LE(16) !== rect.y + rect.height) return false;
    const normal = Buffer.alloc(44); // WINDOWPLACEMENT, rcNormalPosition at byte 28
    normal.writeUInt32LE(normal.length);
    // Normal placement for a top-level non-tool window is in workspace coordinates.
    const dx = info.readInt32LE(20) - rect.x, dy = info.readInt32LE(24) - rect.y;
    if (!placement(hwnd, normal)) return false;
    // A maximized app can have an old normal rectangle off the edge of the
    // screen. Windows restores it maximized on its pre-minimize monitor,
    // already verified above. activate() still verifies the actual DWM frame.
    const restoresMaximized = normal.readUInt32LE(8) === 2 /* SW_SHOWMINIMIZED */ &&
      (normal.readUInt32LE(4) & 2 /* WPF_RESTORETOMAXIMIZED */) !== 0;
    return restoresMaximized || fits(rect, normal, 28, dx, dy);
  }

  function available(hwnd) {
    if (!visible(hwnd) || (style(hwnd, -16) & 0x40000000 /* WS_CHILD */) ||
        (style(hwnd, -20) & (0x80 /* WS_EX_TOOLWINDOW */ | 0x08000000 /* WS_EX_NOACTIVATE */))) return false;
    const cloaked = Buffer.alloc(4);
    return attribute(hwnd, 14 /* DWMWA_CLOAKED */, cloaked, 4) === 0 && !cloaked.readUInt32LE();
  }

  function identity(hwnd) {
    let processInfo;
    try { processInfo = inspectProcess(hwnd); } catch { return null; }
    const desktop = threadDesktop(processInfo.thread);
    const receivingInput = Buffer.alloc(4);
    if (!desktop || !objectInfo(desktop, 6 /* UOI_IO */, receivingInput, 4, null) || !receivingInput.readInt32LE()) return null;
    const buffer = Buffer.alloc(65536);
    const length = titleText(hwnd, buffer, buffer.length / 2);
    if (!length) return null;
    const title = buffer.toString('utf16le', 0, length * 2);
    if (processInfo.app === 'electron.exe' && /^Convoke\b/i.test(title)) return null;
    return { ...processInfo, title };
  }

  return {
    handles() {
      const result = [];
      // EnumWindows invokes this callback synchronously in desktop Z order.
      if (!enumerate(hwnd => { result.push(hwnd); return 1; }, 0)) throw new Error('Windows could not list desktop windows.');
      return result;
    },
    candidate(hwnd, rect, waitForFrame = false) {
      if (!available(hwnd) || related(hwnd, 4 /* GW_OWNER */) || !(style(hwnd, -16) & 0x20000 /* WS_MINIMIZEBOX */)) return null;
      // A modal disables its owner. Keep the project window as the identity,
      // but focus its enabled dialog after verifying both on the same display.
      if (!enabled(hwnd)) {
        const popup = related(hwnd, 6 /* GW_ENABLEDPOPUP */);
        if (!popup || popup === hwnd || related(popup, 4) !== hwnd || !enabled(popup) ||
            !available(popup) || iconic(hwnd) || iconic(popup) ||
            !onDisplay(hwnd, rect, false) || !onDisplay(popup, rect, false)) return null;
        const owner = identity(hwnd), dialog = identity(popup);
        if (!owner || !dialog || owner.pid !== dialog.pid || owner.creation !== dialog.creation) return null;
        return { ...owner, popup, dialog, minimized: false, focused: foreground() === popup };
      }
      const minimized = Boolean(iconic(hwnd));
      if (!onDisplay(hwnd, rect, minimized)) return waitForFrame ? pendingRestoreFrame : null;
      const target = identity(hwnd);
      return target && { ...target, minimized, focused: !minimized && foreground() === hwnd };
    },
    identity,
    minimized: hwnd => Boolean(iconic(hwnd)),
    requestMinimize: hwnd => Boolean(show(hwnd, 7 /* SW_SHOWMINNOACTIVE */)),
    requestRestore: hwnd => Boolean(show(hwnd, 9 /* SW_RESTORE */)),
    requestFocus: hwnd => Boolean(setForeground(hwnd)),
  };
}

function sameWindow(original, current) {
  return current && ['pid', 'thread', 'className', 'app', 'creation', 'title'].every(key => original[key] === current[key]);
}

function applicationKey(value) {
  return value.normalize('NFKC').toLowerCase().replace(/\.exe$/, '').replace(/[^\p{L}\p{N}]/gu, '');
}

const unrealNames = new Set(['unreal', 'unrealengine', 'unrealengineeditor', 'unrealeditor', 'ue4editor', 'ue5editor']);
const unrealExecutables = new Set(['unrealeditor', 'ue4editor', 'ue5editor']);

function createWindowsSession(backend, rectForDisplay, prepareFocusRetry) {
  // The map belongs to one approved lease. Each new list invalidates its previous targets.
  const targets = new Map();
  function register(hwnd, target, display, rect) {
    const id = randomUUID();
    const item = { id, title: target.title.slice(0, 256), app: target.app };
    if (target.dialog) item.dialogTitle = target.dialog.title.slice(0, 256);
    targets.set(id, { hwnd, target, item, displayId: display.id, rect });
    return item;
  }
  function list({ display, signal }) {
    signal?.throwIfAborted();
    targets.clear();
    const rect = rectForDisplay(display);
    const windows = [];
    for (const hwnd of backend.handles()) {
      const target = backend.candidate(hwnd, rect);
      if (!target) continue;
      const item = register(hwnd, target, display, rect);
      windows.push({ ...item, minimized: target.minimized, focused: target.focused });
    }
    return { windows };
  }

  function resolveApplication({ application, displays, signal }) {
    signal?.throwIfAborted();
    const key = applicationKey(application);
    if (!key) throw new Error('Enter an application name, executable, or window title.');
    const executable = /\.exe$/i.test(application);
    const unreal = !executable && unrealNames.has(key);
    const allowTitleMatch = !executable && !unreal;
    targets.clear();
    const monitors = displays.map(display => ({ display, rect: rectForDisplay(display) }));
    const exact = [], partial = [];
    for (const hwnd of backend.handles()) {
      for (const { display, rect } of monitors) {
        signal?.throwIfAborted();
        const target = backend.candidate(hwnd, rect);
        if (!target) continue;
        const app = applicationKey(target.app), title = applicationKey(target.title);
        const match = { hwnd, target, display, rect };
        if (app === key || unreal && unrealExecutables.has(app) || allowTitleMatch && title === key) exact.push(match);
        else if (allowTitleMatch && key.length >= 3 && title.includes(key)) partial.push(match);
      }
    }
    const matches = exact.length ? exact : partial;
    if (matches.length > 1) throw new Error('More than one eligible window matches that application. Use its exact window title.');
    if (!matches.length) throw new Error('That application has no eligible open window on a single display. Open or move its window, then try again.');
    const { hwnd, target, display, rect } = matches[0];
    return { ...register(hwnd, target, display, rect), displayId: display.id };
  }
  function takeTarget(id, display, signal) {
    signal?.throwIfAborted();
    const entry = targets.get(id);
    if (!entry || entry.displayId !== display.id) throw new Error('List eligible windows on the approved display and use a current window ID.');
    targets.delete(id);
    return entry;
  }
  function current(entry, display, waitForFrame = false) {
    const rect = rectForDisplay(display);
    if (['x', 'y', 'width', 'height'].every(key => entry.rect[key] === rect[key])) {
      const target = backend.candidate(entry.hwnd, rect, waitForFrame);
      if (target === pendingRestoreFrame) return null;
      if (sameWindow(entry.target, target) && entry.target.popup === target.popup &&
          (!target.dialog || sameWindow(entry.target.dialog, target.dialog))) return target;
    }
    throw new Error('That window changed or is no longer eligible. List windows again.');
  }
  async function minimize({ id, display, signal }) {
    const entry = takeTarget(id, display, signal);
    const { hwnd, target, item } = entry;
    const state = current(entry, display);
    if (state.dialog) throw new Error('This window has a blocking dialog. Activate it and inspect the dialog first.');
    if (state.minimized) return { ...item, minimized: true };
    if (!backend.requestMinimize(hwnd)) throw new Error('Windows declined the minimize request.');
    // Windows acknowledges a queued request before it actually changes the window state.
    for (let attempt = 0; attempt <= 40; attempt++) {
      signal?.throwIfAborted();
      if (backend.minimized(hwnd)) {
        if (!sameWindow(target, backend.identity(hwnd))) throw new Error('The selected window changed before minimization could be verified.');
        return { ...item, minimized: true };
      }
      if (attempt < 40) await delay(25, undefined, { signal });
    }
    throw new Error('Windows did not confirm that the selected window was minimized.');
  }
  async function activate({ id, display, signal }) {
    const entry = takeTarget(id, display, signal);
    function readState(waitForFrame = false) {
      signal?.throwIfAborted();
      return current(entry, display, waitForFrame);
    }
    async function observeUntil(predicate, waitForFrame = false) {
      for (let attempt = 0; attempt <= 40; attempt++) {
        const state = readState(waitForFrame);
        if (state && predicate(state)) return;
        if (attempt < 40) await delay(25, undefined, { signal });
      }
    }
    let state = readState();
    const wasMinimized = state.minimized;
    if (wasMinimized) {
      // IsIconic, placement and DWM can change between calls during a restore.
      // Wait for consistent geometry, then revalidate before requesting focus.
      if (backend.requestRestore(entry.hwnd)) await observeUntil(window => !window.minimized, true);
      state = readState();
    }
    if (!state.minimized && !state.focused) {
      const target = state.popup ?? entry.hwnd;
      let requested = backend.requestFocus(target);
      if (!requested && prepareFocusRetry) {
        // Never retry a stale target or redirect to a new modal after approval.
        state = readState();
        if (!state.minimized && !state.focused) {
          prepareFocusRetry();
          state = readState();
          if (!state.minimized && !state.focused) requested = backend.requestFocus(target);
        }
      }
      if (requested) await observeUntil(window => window.minimized || window.focused);
      state = readState();
    }
    return { ...entry.item, visible: !state.minimized, focused: state.focused, restored: wasMinimized && !state.minimized };
  }
  return { list, resolveApplication, minimize, activate };
}

module.exports = { createWindowsBackend, createWindowsSession };
