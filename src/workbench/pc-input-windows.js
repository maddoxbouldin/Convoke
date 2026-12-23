'use strict';

const path = require('node:path');
const buttonFlags = { left: [2, 4], right: [8, 16], middle: [32, 64] };
const mouseButtons = [[1, 'left mouse button'], [2, 'right mouse button'], [4, 'middle mouse button'],
  [5, 'first side mouse button'], [6, 'second side mouse button']];
const modifierKeys = [[16, 'Shift'], [17, 'Ctrl'], [18, 'Alt'], [91, 'left Windows key'], [92, 'right Windows key']];
const vk = { Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Escape: 27, Space: 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Insert: 45, Delete: 46, Meta: 91 };
const restricted = new Set(['cmd.exe', 'conhost.exe', 'openconsole.exe', 'powershell.exe', 'powershell_ise.exe',
  'pwsh.exe', 'windowsterminal.exe', 'windowsterminalpreview.exe', 'wsl.exe', 'bash.exe', 'mintty.exe',
  'wezterm-gui.exe', 'alacritty.exe', 'taskmgr.exe', 'regedit.exe', 'mmc.exe', 'consent.exe', 'credentialuibroker.exe']);

function createWindowsInput(koffi = require('koffi'), allowMainWindow = () => false) {
  const user = koffi.load('user32.dll');
  const kernel = koffi.load('kernel32.dll');
  const security = koffi.load('advapi32.dll');
  const pointType = koffi.struct({ x: 'int32', y: 'int32' });
  const fromPoint = user.func('__stdcall', 'WindowFromPoint', 'uintptr_t', [pointType]);
  const monitorAt = user.func('__stdcall', 'MonitorFromPoint', 'uintptr_t', [pointType, 'uint32']);
  const rootWindow = user.func('uintptr_t __stdcall GetAncestor(uintptr_t, uint32_t)');
  const monitorFor = user.func('uintptr_t __stdcall MonitorFromWindow(uintptr_t, uint32_t)');
  const foreground = user.func('uintptr_t __stdcall GetForegroundWindow()');
  const processId = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t *)');
  const windowClass = user.func('int __stdcall GetClassNameW(uintptr_t, void *, int)');
  const openProcess = kernel.func('uintptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)');
  const queryName = kernel.func('int __stdcall QueryFullProcessImageNameW(uintptr_t, uint32_t, void *, _Inout_ uint32_t *)');
  const processTimes = kernel.func('int __stdcall GetProcessTimes(uintptr_t, void *, void *, void *, void *)');
  const close = kernel.func('int __stdcall CloseHandle(uintptr_t)');
  const openToken = security.func('int __stdcall OpenProcessToken(uintptr_t, uint32_t, _Out_ uintptr_t *)');
  const tokenInfo = security.func('int __stdcall GetTokenInformation(uintptr_t, int, _Out_ uint32_t *, uint32_t, _Out_ uint32_t *)');
  const metrics = user.func('int __stdcall GetSystemMetrics(int)');
  const state = user.func('int16_t __stdcall GetAsyncKeyState(int)');
  const send = user.func('uint32_t __stdcall SendInput(uint32_t, const void *, int)');
  const getPhysicalCursor = user.func('int __stdcall GetPhysicalCursorPos(void *)');
  const setPhysicalCursor = user.func('int __stdcall SetPhysicalCursorPos(int, int)');
  const wide = koffi.sizeof('uintptr_t') === 8;
  const size = wide ? 40 : 28;
  const offset = wide ? 8 : 4;
  function guard(hwnd, details = false) {
    const pid = [0];
    const thread = hwnd && processId(hwnd, pid);
    if (!thread) throw new Error('Focus the target window before using desktop input.');
    const cls = Buffer.alloc(512);
    const clsLen = windowClass(hwnd, cls, 256);
    if (!clsLen) throw new Error('Windows could not verify the target window class.');
    const className = cls.toString('utf16le', 0, clsLen * 2);
    const handle = openProcess(0x1000, 0, pid[0]);
    if (!handle) throw new Error('Windows could not verify the target window.');
    const token = [0];
    try {
      const name = Buffer.alloc(65536);
      const length = [name.length / 2];
      if (!queryName(handle, 0, name, length) || !openToken(handle, 8, token)) throw new Error('Windows could not verify the target process.');
      const elevated = [0];
      if (!tokenInfo(token[0], 20, elevated, 4, [0])) throw new Error('Windows could not verify target privileges.');
      const binaryPath = name.toString('utf16le', 0, length[0] * 2).toLowerCase();
      const executable = path.win32.basename(binaryPath);
      const mainWindow = pid[0] === process.pid && allowMainWindow(hwnd);
      if (!mainWindow && (pid[0] === process.pid || binaryPath === process.execPath.toLowerCase() || executable === 'convoke.exe')) {
        throw new Error('Focus the target window outside Convoke.');
      }
      if (elevated[0] || restricted.has(executable) || (executable === 'explorer.exe' && className === '#32770') ||
          ['ConsoleWindowClass', 'CASCADIA_HOSTING_WINDOW_CLASS', 'VirtualConsoleClass'].includes(className)) {
        throw new Error('Desktop input is unavailable for terminal, Run, and privileged windows.');
      }
      if (!details) return String(hwnd) + '/' + pid[0];
      const creation = Buffer.alloc(8);
      if (!processTimes(handle, creation, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) {
        throw new Error('Windows could not verify the target process lifetime.');
      }
      return { pid: pid[0], thread, className, app: mainWindow ? 'convoke.exe' : executable, creation: creation.toString('hex') };
    } finally {
      if (token[0]) close(token[0]);
      close(handle);
    }
  }
  function mouse(flags, data = 0, x = 0, y = 0) {
    const input = Buffer.alloc(size);
    input.writeInt32LE(x, offset);
    input.writeInt32LE(y, offset + 4);
    input.writeInt32LE(data, offset + 8);
    input.writeUInt32LE(flags, offset + 12);
    return input;
  }
  function keyboard(key, scan, flags) {
    const input = Buffer.alloc(size);
    input.writeUInt32LE(1);
    input.writeUInt16LE(key, offset);
    input.writeUInt16LE(scan, offset + 2);
    input.writeUInt32LE(flags, offset + 4);
    return input;
  }
  function post(inputs, releases = []) {
    const sent = send(inputs.length, Buffer.concat(inputs), size);
    if (sent === inputs.length) return;
    if (sent && releases.length) send(releases.length, Buffer.concat(releases), size);
    throw new Error('Windows blocked desktop input. Focus the target window and check its privileges.');
  }
  function checkPoint(point) {
    const hwnd = fromPoint(point);
    guard(rootWindow(hwnd, 2) || hwnd);
  }
  function motion(point) {
    const left = metrics(76), top = metrics(77), width = metrics(78), height = metrics(79);
    if (point.x < left || point.y < top || point.x >= left + width || point.y >= top + height) {
      throw new Error('The point is outside the Windows desktop.');
    }
    const x = Math.floor((point.x - left + 0.5) * 65536 / width);
    const y = Math.floor((point.y - top + 0.5) * 65536 / height);
    return mouse(0xc001, 0, x, y);
  }
  function keyCode(key) {
    if (Object.hasOwn(vk, key)) return vk[key];
    if (/^F\d+$/.test(key)) return 111 + Number(key.slice(1));
    if (/^[A-Z0-9]$/.test(key)) return key.charCodeAt(0);
    throw new Error('Unsupported Windows shortcut key.');
  }
  return {
    inspectWindowProcess(hwnd) { return guard(hwnd, true); },
    ready(actionType) {
      const held = mouseButtons.find(([key]) => state(key) & 0x8000);
      if (held) {
        const error = new Error(`Windows reports the ${held[1]} is down. Release it before desktop input.`);
        error.code = 'PC_MOUSE_BUTTON_DOWN';
        throw error;
      }
      // A plain move sets the pointer position without sending keys or button events.
      if (actionType !== 'move') {
        const modifier = modifierKeys.find(([key]) => state(key) & 0x8000);
        if (modifier) throw new Error(`Windows reports ${modifier[1]} is down. Release it before desktop input.`);
      }
    },
    prepareFocusRetry() {
      // A background Remote turn may have no recent Windows input. A relative
      // move of (0, 0) sends no clicks or keys and leaves the pointer in place.
      this.ready('focus');
      post([mouse(1 /* MOUSEEVENTF_MOVE */)]);
    },
    checkPoint,
    getCursorPosition() {
      const point = Buffer.alloc(8);
      if (!getPhysicalCursor(point)) throw new Error('Windows could not read the mouse pointer position.');
      return { x: point.readInt32LE(0), y: point.readInt32LE(4) };
    },
    move(point, heldButton) {
      if (heldButton) {
        post([motion(point)]);
      } else if (!setPhysicalCursor(point.x, point.y)) {
        throw new Error('Windows could not move the mouse pointer.');
      }
    },
    keyboardTarget(rect) {
      const hwnd = foreground();
      const selected = monitorAt({ x: rect.x + Math.floor(rect.width / 2), y: rect.y + Math.floor(rect.height / 2) }, 0);
      if (!selected || monitorFor(hwnd, 0) !== selected) throw new Error('Focus the target window on the selected display.');
      return guard(hwnd);
    },
    button(point, button, down) {
      const event = mouse(buttonFlags[button][down ? 0 : 1]);
      if (down) {
        checkPoint(point);
        post([motion(point), event]);
      } else {
        post([event]);
      }
    },
    click(point, button, count) {
      checkPoint(point);
      const [down, up] = buttonFlags[button].map(flag => mouse(flag));
      post(count === 2 ? [motion(point), down, up, down, up] : [motion(point), down, up], [up]);
    },
    scroll(point, dx, dy) {
      checkPoint(point);
      const events = [motion(point)];
      if (dy) events.push(mouse(0x800, -dy * 120));
      if (dx) events.push(mouse(0x1000, dx * 120));
      post(events);
    },
    chord(keys) {
      const codes = keys.map(keyCode);
      const keyEvent = (code, up) => keyboard(code, 0, (up ? 2 : 0) | ((code >= 33 && code <= 40 || [45, 46, 91].includes(code)) ? 1 : 0));
      const releases = codes.slice().reverse().map(code => keyEvent(code, true));
      post([...codes.map(code => keyEvent(code, false)), ...releases], releases);
    },
    text(text) {
      const inputs = [];
      for (let i = 0; i < text.length; i++) {
        const unit = text.charCodeAt(i);
        inputs.push(keyboard(0, unit, 4), keyboard(0, unit, 6));
      }
      post(inputs);
    },
  };
}

module.exports = { createWindowsInput };
