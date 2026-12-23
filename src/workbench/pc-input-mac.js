'use strict';

const keyCodes = {
  A: 0, S: 1, D: 2, F: 3, H: 4, G: 5, Z: 6, X: 7, C: 8, V: 9, B: 11, Q: 12, W: 13, E: 14,
  R: 15, Y: 16, T: 17, 1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, 9: 25, 7: 26, 8: 28, 0: 29,
  O: 31, U: 32, I: 34, P: 35, Enter: 36, L: 37, J: 38, K: 40, N: 45, M: 46, Tab: 48, Space: 49,
  Backspace: 51, Escape: 53, Meta: 55, Shift: 56, Alt: 58, Control: 59, F1: 122, F2: 120, F3: 99,
  F4: 118, F5: 96, F6: 97, F7: 98, F8: 100, F9: 101, F10: 109, F11: 103, F12: 111, Insert: 114,
  Home: 115, PageUp: 116, Delete: 117, End: 119, PageDown: 121, ArrowLeft: 123, ArrowRight: 124, ArrowDown: 125, ArrowUp: 126,
};
const modifierFlags = { Shift: 1 << 17, Control: 1 << 18, Alt: 1 << 19, Meta: 1 << 20 };
const mouseButtons = { left: [0, 1, 2, 6], right: [1, 3, 4, 7], middle: [2, 25, 26, 27] };
const restrictedApps = /\/(?:Terminal|iTerm2?|Ghostty|Warp|Alacritty|WezTerm|kitty|SecurityAgent|loginwindow|Convoke)\.app\//i;

function createMacInput(allowMainWindow = () => false) {
  const koffi = require('koffi');
  const framework = name => koffi.load('/System/Library/Frameworks/' + name + '.framework/' + name);
  const cg = framework('CoreGraphics');
  const cf = framework('CoreFoundation');
  const ax = framework('ApplicationServices');
  const proc = koffi.load('/usr/lib/libproc.dylib');
  const cgPoint = koffi.struct({ x: 'double', y: 'double' });
  const mouseEvent = cg.func('CGEventCreateMouseEvent', 'void *', ['void *', 'uint32', cgPoint, 'uint32']);
  const setLocation = cg.func('CGEventSetLocation', 'void', ['void *', cgPoint]);
  const createKey = cg.func('void *CGEventCreateKeyboardEvent(void *, uint16_t, bool)');
  const setText = cg.func('void CGEventKeyboardSetUnicodeString(void *, size_t, const void *)');
  const setFlags = cg.func('void CGEventSetFlags(void *, uint64_t)');
  const stateFlags = cg.func('uint64_t CGEventSourceFlagsState(int32_t)');
  const buttonDown = cg.func('bool CGEventSourceButtonState(int32_t, uint32_t)');
  const setInteger = cg.func('void CGEventSetIntegerValueField(void *, uint32_t, int64_t)');
  const wheel = cg.func('void *CGEventCreateScrollWheelEvent2(void *, uint32_t, uint32_t, int32_t, int32_t, int32_t)');
  const post = cg.func('void CGEventPost(uint32_t, void *)');
  const canPost = cg.func('bool CGPreflightPostEventAccess()');
  const release = cf.func('void CFRelease(void *)');
  const hash = cf.func('uintptr_t CFHash(void *)');
  const string = cf.func('void *CFStringCreateWithCString(void *, const char *, uint32_t)');
  const trusted = ax.func('bool AXIsProcessTrusted()');
  const systemWide = ax.func('void *AXUIElementCreateSystemWide()');
  const setTimeout = ax.func('int AXUIElementSetMessagingTimeout(void *, float)');
  const atPoint = ax.func('int AXUIElementCopyElementAtPosition(void *, float, float, _Out_ void **)');
  const copyAttr = ax.func('int AXUIElementCopyAttributeValue(void *, void *, _Out_ void **)');
  const getPid = ax.func('int AXUIElementGetPid(void *, _Out_ int32_t *)');
  const value = ax.func('bool AXValueGetValue(void *, uint32_t, void *)');
  const pidPath = proc.func('int proc_pidpath(int, void *, uint32_t)');
  function withElements(fn) {
    const owned = [];
    function keep(ref) {
      if (!ref) throw new Error('macOS could not verify the target window.');
      owned.push(ref);
      return ref;
    }
    function attribute(obj, name) {
      const key = keep(string(null, name, 0x08000100));
      const out = [null];
      if (copyAttr(obj, key, out)) throw new Error('Focus the target window on the selected display.');
      return keep(out[0]);
    }
    try {
      const sys = keep(systemWide());
      setTimeout(sys, 0.35);
      return fn(sys, keep, attribute);
    } finally {
      for (const ref of owned.reverse()) release(ref);
    }
  }
  function guard(element) {
    const pid = [0];
    const path = Buffer.alloc(4096);
    if (getPid(element, pid) || !pidPath(pid[0], path, path.length)) throw new Error('macOS could not verify the target application.');
    const binaryPath = path.toString('utf8').split('\0', 1)[0];
    if (pid[0] === process.pid ? !allowMainWindow() : binaryPath === process.execPath || restrictedApps.test(binaryPath)) {
      throw new Error('Focus a target window outside Convoke, terminal, and security applications.');
    }
    return pid[0];
  }
  function emit(event, configure) {
    if (!event) throw new Error('macOS could not create the requested input event.');
    try {
      configure?.(event);
      post(0, event);
    } finally { release(event); }
  }
  function checkPoint(p) {
    withElements((sys, keep) => {
      const out = [null];
      if (atPoint(sys, p.x, p.y, out)) throw new Error('macOS could not verify the target at that point.');
      guard(keep(out[0]));
    });
  }
  function button(p, which, down, count) {
    const [number, press, lift] = mouseButtons[which];
    emit(mouseEvent(null, down ? press : lift, p, number), e => setInteger(e, 1, count));
  }
  function key(name, down, flags) {
    emit(createKey(null, keyCodes[name], down), e => setFlags(e, flags));
  }
  return {
    ready() {
      if (!trusted() || !canPost()) throw new Error('Enable Accessibility access for Convoke in macOS Privacy & Security.');
      if (Number(stateFlags(1)) & 0x1e0000 || [0, 1, 2].some(n => buttonDown(1, n))) {
        throw new Error('Release your mouse buttons and modifier keys before desktop input.');
      }
    },
    checkPoint,
    keyboardTarget(rect) {
      return withElements((sys, keep, attribute) => {
        const app = attribute(sys, 'AXFocusedApplication');
        const pid = guard(app);
        const win = attribute(app, 'AXFocusedWindow');
        const origin = Buffer.alloc(16);
        const size = Buffer.alloc(16);
        if (!value(attribute(win, 'AXPosition'), 1, origin) || !value(attribute(win, 'AXSize'), 2, size)) {
          throw new Error('macOS could not identify the display containing the focused window.');
        }
        const x = origin.readDoubleLE() + size.readDoubleLE() / 2;
        const y = origin.readDoubleLE(8) + size.readDoubleLE(8) / 2;
        if (!(x >= rect.x && y >= rect.y && x < rect.x + rect.width && y < rect.y + rect.height)) {
          throw new Error('Focus the target window on the selected display.');
        }
        return pid + '/' + hash(win);
      });
    },
    move(p, which) {
      const info = mouseButtons[which || 'left'];
      emit(mouseEvent(null, which ? info[3] : 5, p, info[0]));
    },
    button,
    click(p, which, count) {
      checkPoint(p);
      for (let i = 1; i <= count; i++) {
        button(p, which, true, i);
        button(p, which, false, i);
      }
    },
    scroll(p, dx, dy) {
      checkPoint(p);
      emit(wheel(null, 1, 2, -dy, -dx, 0), e => setLocation(e, p));
    },
    chord(keys) {
      const held = [];
      let flags = 0;
      try {
        for (const name of keys) {
          if (!Object.hasOwn(keyCodes, name)) throw new Error('Unsupported macOS shortcut key.');
          flags |= modifierFlags[name] || 0;
          key(name, true, flags);
          held.push(name);
        }
      } finally {
        for (const name of held.reverse()) {
          flags &= ~(modifierFlags[name] || 0);
          key(name, false, flags);
        }
      }
    },
    text(text) {
      const bytes = Buffer.from(text, 'utf16le');
      for (const down of [true, false]) {
        emit(createKey(null, 0, down), e => { setFlags(e, 0); setText(e, text.length, bytes); });
      }
    },
  };
}

module.exports = { createMacInput };
