'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWindowsInput } = require('./pc-input-windows');
const { createWindowsBackend, createWindowsSession } = require('./pc-windows');

const display = { id: 'selected' };
const rect = { x: -1600, y: -80, width: 1600, height: 900 };

function fixture(allowMainWindow) {
  const windows = new Map(), requests = [], restores = [], focuses = [], titlesRead = [];
  const desktop = { foreground: 0, active: true };
  const monitors = new Map([[1, { bounds: [-1600, -80, 0, 820], work: [-1600, -80, 0, 780] }],
    [2, { bounds: [0, 0, 1600, 900], work: [0, 0, 1600, 860] }]]);
  function add(handle, overrides = {}) {
    const target = { pid: handle + 10000, thread: handle + 20000, app: 'editor.exe', creation: 100,
      title: 'Document ' + handle, className: 'Editor', frame: [-1500, 0, -100, 700], style: 0x20000, ...overrides };
    windows.set(handle, target);
    return target;
  }
  function wide(buffer, value) { return buffer.write(value, 'utf16le') / 2; }
  function writeRect(out, coordinates, offset) {
    coordinates.forEach((n, i) => out.writeInt32LE(n, offset + i * 4));
  }
  const functions = {
    EnumWindows: visit => { for (const handle of windows.keys()) visit(handle); return 1; },
    IsWindowVisible: h => windows.has(h) && !windows.get(h).hidden,
    IsWindowEnabled: h => !windows.get(h).disabled, IsIconic: h => Boolean(windows.get(h)?.minimized),
    GetForegroundWindow: () => desktop.foreground,
    MonitorFromPoint: () => 1,
    WindowFromPoint: () => desktop.foreground,
    GetAncestor: h => h,
    SetForegroundWindow: h => {
      focuses.push(h);
      const w = windows.get(h);
      if (w.denyFocus) return 0;
      if (!w.ignoreFocus) setTimeout(() => { desktop.foreground = h; }, 5);
      return 1;
    },
    MonitorFromWindow: (h, flags) => { assert.equal(flags, 0); return windows.get(h).monitor ?? 1; },
    GetMonitorInfoW: (m, out) => {
      assert.equal(out.readUInt32LE(), 40);
      const monitor = monitors.get(m);
      if (!monitor) return 0;
      writeRect(out, monitor.bounds, 4);
      writeRect(out, monitor.work, 20);
      return 1;
    },
    GetWindowPlacement: (h, out) => {
      assert.equal(out.readUInt32LE(), 44);
      const w = windows.get(h);
      if (w.placementUnavailable) return 0;
      out.writeUInt32LE(w.placementFlags || 0, 4);
      out.writeUInt32LE(w.showCmd || 0, 8);
      writeRect(out, w.normal || w.frame, 28);
      return 1;
    },
    GetThreadDesktop: thread => [...windows.values()].find(w => w.thread === thread)?.desktop ?? 1,
    GetUserObjectInformationW: (desk, flag, out) => {
      assert.equal(flag, 6);
      out.writeInt32LE(Number(desktop.active && desk === 1));
      return 1;
    },
    GetWindow: (h, relation) => (relation === 6 ? windows.get(h).popup : windows.get(h).owner) || 0,
    GetWindowLongW: (h, index) => index === -16 ? windows.get(h).style : windows.get(h).extended || 0,
    DwmGetWindowAttribute: (h, id, out) => {
      const w = windows.get(h);
      if (id === 14) out.writeUInt32LE(w.cloaked || 0);
      else if (id === 9) {
        if (w.parkedFrames > 0) {
          w.parkedFrames--;
          writeRect(out, [-32000, -32000, -31980, -31980], 0);
        } else writeRect(out, w.frame, 0);
      }
      return w.frameUnavailable ? -1 : 0;
    },
    GetWindowThreadProcessId: (h, pid) => { pid[0] = windows.get(h).pid; return windows.get(h).thread; },
    GetClassNameW: (h, out) => wide(out, windows.get(h).className),
    OpenProcess: (access, inherit, pid) => [...windows.values()].find(w => w.pid === pid),
    QueryFullProcessImageNameW: (w, flags, out, size) => { size[0] = wide(out, w.app); return 1; },
    OpenProcessToken: (w, access, token) => { token[0] = w; return 1; },
    GetTokenInformation: (w, type, value) => { value[0] = w.elevated || 0; return 1; },
    GetProcessTimes: (w, out) => { out.writeUInt32LE(w.creation); return 1; }, CloseHandle: () => 1,
    GetWindowTextW: (h, out) => { titlesRead.push(h); return wide(out, windows.get(h).title); },
    ShowWindowAsync: (h, mode) => {
      assert.ok([7, 9].includes(mode));
      (mode === 7 ? requests : restores).push(h);
      const target = windows.get(h);
      if (target.declined) return 0;
      if (!target.ignored) setTimeout(() => {
        target.minimized = mode === 7;
        if (mode === 9 && target.afterRestore) Object.assign(target, target.afterRestore);
      }, 5);
      return 1;
    },
  };
  const koffi = { proto() {}, pointer() {}, struct() {}, sizeof: () => 8, load: () => ({
    func: (signature, name) => functions[name || signature.match(/__stdcall (\w+)/)[1]],
  }) };
  const input = createWindowsInput(koffi, allowMainWindow);
  const backend = createWindowsBackend(input.inspectWindowProcess, koffi);
  return { session: createWindowsSession(backend, () => ({ ...rect })), backend, add, requests, restores,
    focuses, titlesRead, windows, desktop, monitors, input };
}

test('the running Convoke main window supports discovery, focus and input until a user approval is pending', async () => {
  for (const app of ['Convoke.exe', 'electron.exe']) {
    let pending = false;
    const f = fixture(hwnd => hwnd === 1 && !pending);
    f.add(1, { app, pid: process.pid, title: 'Convoke' });
    f.add(2, { app, pid: process.pid, title: 'Convoke computer control' });
    f.add(3, { app: 'Convoke.exe', title: 'Other copy' });
    const [item] = f.session.list({ display }).windows;
    assert.equal(item.app, 'convoke.exe');
    const target = f.session.resolveApplication({ application: 'Convoke', displays: [display] });
    await f.session.activate({ display, id: target.id });
    assert.equal(f.desktop.foreground, 1);
    assert.ok(f.input.keyboardTarget(rect));
    f.input.checkPoint({ x: -100, y: 200 });
    pending = true;
    assert.throws(() => f.input.keyboardTarget(rect), /outside Convoke/);
    assert.throws(() => f.input.checkPoint({ x: -100, y: 200 }), /outside Convoke/);
    assert.deepEqual(f.session.list({ display }).windows, []);
    pending = false;
    f.desktop.foreground = 2;
    assert.throws(() => f.input.keyboardTarget(rect), /outside Convoke/);
  }
});

test('discovery lists only eligible windows on the selected monitor and checks privilege before reading titles', () => {
  const f = fixture();
  f.add(1);
  const excluded = [{ hidden: true }, { disabled: true }, { minimized: true, monitor: 2 }, { owner: 1 },
    { extended: 0x80 }, { extended: 0x08000000 }, { style: 0x40020000 }, { style: 0 }, { cloaked: 1 },
    { frameUnavailable: true }, { frame: [-100, 0, 1, 100] }, { frame: [0, 0, 100, 100] },
    { className: 'ConsoleWindowClass' }, { app: 'pwsh.exe' }, { elevated: 1 }, { app: 'Convoke.exe' },
    { pid: process.pid }, { app: 'explorer.exe', className: '#32770' }, { desktop: 2 }, { desktop: 0 },
    { minimized: true, monitor: 0 }, { minimized: true, placementUnavailable: true }];
  excluded.forEach((properties, i) => f.add(i + 2, properties));
  f.add(90, { app: 'electron.exe', title: 'Convoke computer control' });
  const { windows } = f.session.list({ display });
  assert.equal(windows.length, 1);
  assert.deepEqual(Object.keys(windows[0]).sort(), ['app', 'focused', 'id', 'minimized', 'title']);
  assert.deepEqual([windows[0].app, windows[0].title], ['editor.exe', 'Document 1']);
  assert.match(windows[0].id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(f.titlesRead, [1, 90]);
});

test('a blocked Studio project activates its own verified modal and retries a background focus denial once', async () => {
  const f = fixture();
  const app = 'RobloxStudioBeta.exe';
  const project = f.add(1, { app, title: 'Everything Is a Weapon! - Roblox Studio', disabled: true, popup: 2 });
  const dialog = f.add(2, { app, pid: project.pid, owner: 1, title: 'Manage audience', style: 0, denyFocus: true });
  f.add(3, { app, title: 'Other project - Roblox Studio' });
  let retries = 0;
  const session = createWindowsSession(f.backend, () => rect, () => { retries++; dialog.denyFocus = false; });
  const resolve = application => session.resolveApplication({ application, displays: [display] });
  assert.throws(() => resolve('Roblox Studio'), /More than one/);
  const target = resolve('Everything Is a Weapon!');
  assert.equal(target.dialogTitle, dialog.title);
  assert.equal(session.list({ display }).windows.length, 2);
  await assert.rejects(session.minimize({ display, id: resolve(project.title).id }), /blocking dialog/);
  const result = await session.activate({ display, id: resolve(project.title).id });
  assert.equal(result.focused, true);
  assert.equal(result.dialogTitle, dialog.title);
  assert.deepEqual(f.focuses, [2, 2]);
  assert.equal(retries, 1);
  assert.deepEqual(f.requests, []);
});

test('a modal cannot switch process, display, owner or identity after approval', async () => {
  for (const change of [{ pid: 777 }, { owner: 3 }, { hidden: true }, { cloaked: 1 },
    { disabled: true }, { frame: [-100, 0, 100, 100] }, { title: 'New prompt' }]) {
    const f = fixture();
    const owner = f.add(1, { disabled: true, popup: 2 });
    const dialog = f.add(2, { pid: owner.pid, owner: 1, style: 0 });
    const [{ id }] = f.session.list({ display }).windows;
    Object.assign(dialog, change);
    await assert.rejects(f.session.activate({ display, id }), /changed or is no longer eligible/);
    assert.deepEqual(f.focuses, []);
  }
});

test('a focus retry cannot target a different window or loop after a denial', async () => {
  const f = fixture();
  const window = f.add(1, { denyFocus: true });
  let changed = false;
  const session = createWindowsSession(f.backend, () => rect, () => { if (changed) window.title = 'Replacement'; });
  const activate = () => session.activate({ display, id: session.list({ display }).windows[0].id });
  assert.equal((await activate()).focused, false);
  assert.deepEqual(f.focuses, [1, 1]);
  changed = true;
  await assert.rejects(activate(), /changed or is no longer eligible/);
  assert.deepEqual(f.focuses, [1, 1, 1]);
});

test('application targeting finds Unreal on its actual display and rejects ambiguous and ineligible windows', async () => {
  const f = fixture();
  const secondary = { id: 'secondary' };
  const secondaryRect = { x: 0, y: 0, width: 1600, height: 900 };
  const session = createWindowsSession(f.backend, item => item.id === secondary.id ? secondaryRect : rect);
  const target = f.add(2, { app: 'UnrealEditor.exe', title: 'Wendigo - Unreal Editor', frame: [20, 30, 1500, 820], monitor: 2 });
  f.add(3, { app: 'UnrealEditor.exe', title: 'Restricted - Unreal Editor', elevated: 1 });
  f.add(4, { app: 'editor.exe', title: 'Unreal Engine notes' });
  const resolve = application => session.resolveApplication({ application, displays: [display, secondary] });
  const match = resolve('Unreal Engine');
  assert.equal(match.displayId, secondary.id);
  assert.equal(match.title, target.title);
  assert.equal(match.app, target.app.toLowerCase());
  assert.deepEqual(f.focuses, []);
  await assert.rejects(session.activate({ id: match.id, display }), /current window ID/);
  assert.equal((await session.activate({ id: match.id, display: secondary })).focused, true);
  assert.deepEqual(f.focuses, [2]);
  const beforeMove = resolve('UnrealEditor.exe');
  target.frame = [-150, 30, 1500, 820];
  await assert.rejects(session.activate({ id: beforeMove.id, display: secondary }), /changed or is no longer eligible/);
  assert.throws(() => resolve('Unreal Engine'), /no eligible open window/);
  assert.deepEqual(f.focuses, [2]);
  target.frame = [20, 30, 1500, 820];
  f.add(5, { app: 'UnrealEditor.exe', title: 'Second Project - Unreal Editor' });
  assert.throws(() => resolve('Unreal Editor'), /More than one eligible window/);
  assert.equal(resolve('Second Project - Unreal Editor').displayId, display.id);
  assert.throws(() => resolve('Calculator'), /no eligible open window/);
});

test('unfocused windows minimize independently, returning success only after each selected target becomes iconic', async () => {
  const f = fixture();
  const first = f.add(11), second = f.add(12);
  const { windows } = f.session.list({ display });
  for (const item of windows) {
    const result = await f.session.minimize({ display, id: item.id });
    assert.deepEqual(result, { id: item.id, app: item.app, title: item.title, minimized: true });
    const isFirst = item.id === windows[0].id;
    assert.equal(first.minimized, true);
    assert.equal(Boolean(second.minimized), !isFirst);
    await assert.rejects(f.session.minimize({ display, id: item.id }), /current window ID/);
  }
  assert.deepEqual(f.requests, [11, 12]);
});

test('stale, replaced, moved and unauthorized windows never receive a minimize request', async () => {
  for (const change of [{ pid: 77 }, { thread: 95 }, { creation: 101 }, { className: 'Viewer' }, { title: 'New tab' },
    { app: 'other.exe' }, { elevated: 1 }, { cloaked: 1 }, { frame: [-200, 10, 40, 30] }]) {
    const f = fixture(), target = f.add(40);
    const [{ id }] = f.session.list({ display }).windows;
    Object.assign(target, change);
    await assert.rejects(f.session.minimize({ display, id }), /changed or is no longer eligible/);
    assert.deepEqual(f.requests, []);
  }
  const f = fixture();
  f.add(1);
  let currentRect = rect;
  const session = createWindowsSession(f.backend, () => currentRect);
  const [{ id }] = session.list({ display }).windows;
  await assert.rejects(f.session.minimize({ display, id }), /current window ID/);
  await assert.rejects(session.minimize({ display: { id: 'other' }, id }), /current window ID/);
  currentRect = { ...rect, x: -1601 };
  await assert.rejects(session.minimize({ display, id }), /changed/);
  const [old] = session.list({ display }).windows;
  session.list({ display });
  await assert.rejects(session.minimize({ display, id: old.id }), /current window ID/);
  await assert.rejects(session.minimize({ display, id: '1' }), /current window ID/);
  assert.deepEqual(f.requests, []);
});

test('refused, canceled, unverified and replaced minimize targets cannot produce a success result', async () => {
  const f = fixture();
  const target = f.add(31, { declined: true });
  const args = () => ({ display, id: f.session.list({ display }).windows[0].id });
  await assert.rejects(f.session.minimize(args()), /declined/);
  target.declined = false;
  target.ignored = true;
  await assert.rejects(f.session.minimize(args()), /did not confirm/);
  const controller = new AbortController();
  const pending = f.session.minimize({ ...args(), signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  target.ignored = false;
  const replaced = f.session.minimize(args());
  target.creation++;
  await assert.rejects(replaced, /changed before minimization could be verified/);
});

test('minimized windows use their actual restore monitor and normal workspace bounds on a negative-origin display', () => {
  const f = fixture();
  f.monitors.get(1).work = [-1560, -50, 0, 820]; // Left and top app bars shift workspace coordinates.
  const parked = [-32000, -32000, -31980, -31980];
  f.add(1, { minimized: true, frame: parked, normal: [-1640, -110, -40, 790] });
  f.add(2, { minimized: true, frame: parked, normal: [-1600, -80, -10, 500] }); // Extends past the right edge.
  f.add(3, { minimized: true, frame: parked, normal: [-1000, -80, -800, 500], monitor: 2 });
  f.add(4);
  f.desktop.foreground = 4;
  const items = f.session.list({ display }).windows;
  assert.deepEqual(items.map(({ title, minimized, focused }) => ({ title, minimized, focused })), [
    { title: 'Document 1', minimized: true, focused: false },
    { title: 'Document 4', minimized: false, focused: true },
  ]);
});

test('minimized maximized windows use the pre-minimize monitor, then recheck the restored frame', async () => {
  const f = fixture();
  const placement = { minimized: true, normal: [-1000, 20, 600, 900], placementFlags: 2, showCmd: 2 };
  f.add(1, placement);
  f.add(2, { ...placement, monitor: 2 });
  f.add(3, { ...placement, showCmd: 1 });
  f.add(4, { ...placement, afterRestore: { frame: [20, 0, 300, 600] } });
  const items = f.session.list({ display }).windows;
  assert.deepEqual(items.map(w => w.title), ['Document 1', 'Document 4']);
  assert.equal((await f.session.activate({ display, id: items[0].id })).focused, true);
  await assert.rejects(f.session.activate({ display, id: items[1].id }), /no longer eligible/);
  assert.deepEqual(f.focuses, [1]);
});

test('activation restores and verifies the selected window, or only focuses an already visible target', async () => {
  const f = fixture();
  f.add(1, { minimized: true, afterRestore: { parkedFrames: 2 } });
  f.add(2);
  const [first, second] = f.session.list({ display }).windows;
  const activated = await f.session.activate({ display, id: first.id });
  assert.deepEqual(activated, { id: first.id, app: first.app, title: first.title, visible: true, focused: true, restored: true });
  const switched = await f.session.activate({ display, id: second.id });
  assert.deepEqual(switched, { id: second.id, app: second.app, title: second.title, visible: true, focused: true, restored: false });
  const current = f.session.list({ display }).windows[1];
  assert.equal(current.focused, true);
  assert.equal((await f.session.activate({ display, id: current.id })).focused, true);
  assert.deepEqual(f.restores, [1]);
  assert.deepEqual(f.focuses, [1, 2]);
});

test('restoration and foreground are verified separately when Windows declines or ignores a request', async () => {
  const f = fixture(), w = f.add(1, { minimized: true, declined: true });
  async function state() {
    const { id } = f.session.list({ display }).windows[0];
    const { visible, focused, restored } = await f.session.activate({ display, id });
    return { visible, focused, restored };
  }
  assert.deepEqual(await state(), { visible: false, focused: false, restored: false });
  Object.assign(w, { declined: false, ignored: true });
  assert.deepEqual(await state(), { visible: false, focused: false, restored: false });
  assert.deepEqual(f.focuses, []);
  Object.assign(w, { ignored: false, denyFocus: true });
  assert.deepEqual(await state(), { visible: true, focused: false, restored: true });
  Object.assign(w, { denyFocus: false, ignoreFocus: true });
  assert.deepEqual(await state(), { visible: true, focused: false, restored: false });
});

test('activation uses current one-time session IDs and rechecks eligibility before restore and before focus', async () => {
  const f = fixture(), w = f.add(1, { minimized: true });
  const list = () => f.session.list({ display }).windows[0];
  const stale = list(), current = list();
  for (const id of ['1', stale.id]) await assert.rejects(f.session.activate({ display, id }), /current window ID/);
  await assert.rejects(createWindowsSession(f.backend, () => rect).activate({ display, id: current.id }), /current window ID/);
  await assert.rejects(f.session.activate({ display: { id: 'other' }, id: current.id }), /current window ID/);
  for (const change of [{ title: 'Replaced' }, { pid: 900 }, { creation: 101 }, { desktop: 2 }, { monitor: 2 },
    { elevated: 1 }, { app: 'pwsh.exe' }, { app: 'Convoke.exe' }, { cloaked: 1 }]) {
    const previous = { ...w }, { id } = list();
    Object.assign(w, change);
    await assert.rejects(f.session.activate({ display, id }), /changed or is no longer eligible/);
    await assert.rejects(f.session.activate({ display, id }), /current window ID/);
    for (const key of Object.keys(change)) delete w[key];
    Object.assign(w, previous);
  }
  assert.deepEqual(f.restores, []);
  assert.deepEqual(f.focuses, []);
  w.afterRestore = { frame: [-200, 10, 40, 600] };
  await assert.rejects(f.session.activate({ display, id: list().id }), /changed or is no longer eligible/);
  assert.deepEqual(f.restores, [1]);
  assert.deepEqual(f.focuses, []);
});

test('changing the input desktop or aborting a pending restore prevents subsequent foreground requests', async () => {
  const f = fixture(), w = f.add(1, { minimized: true, ignored: true });
  function args() { return { display, id: f.session.list({ display }).windows[0].id }; }
  const switched = f.session.activate(args());
  f.desktop.active = false;
  await assert.rejects(switched, /changed or is no longer eligible/);
  f.desktop.active = true;
  const controller = new AbortController();
  const stopped = f.session.activate({ ...args(), signal: controller.signal });
  controller.abort();
  await assert.rejects(stopped, { name: 'AbortError' });
  assert.deepEqual(f.focuses, []);
  assert.equal(w.minimized, true);
});
