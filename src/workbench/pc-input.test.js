'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPcInput } = require('./pc-input');

function thumbnail(width, height, bytes = 32) {
  const png = Buffer.alloc(bytes);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
  png.write('IHDR', 12);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return {
    isEmpty: () => false, toPNG: () => png,
    resize: options => thumbnail(options.width, Math.round(options.width * height / width)),
  };
}

function fixture(overrides = {}) {
  const primary = { id: 10, label: 'Internal', bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 1, rotation: 0 };
  const second = { id: 20, label: 'External', bounds: { x: -1280, y: -100, width: 1280, height: 720 }, scaleFactor: 2, rotation: 0 };
  const platform = overrides.platform ?? 'win32';
  let position = platform === 'win32' ? { x: -1280, y: 40 } : { x: -640, y: 20 };
  const events = [];
  const screen = {
    getAllDisplays: () => [primary, second], getPrimaryDisplay: () => primary,
    getCursorScreenPoint: () => platform === 'win32' ? screen.screenToDipPoint(position) : position,
    getDisplayNearestPoint: () => second,
    dipToScreenRect: () => ({ x: -2560, y: -200, width: 2560, height: 1440 }),
    screenToDipPoint: p => p.x < 0 ? { x: Math.floor(p.x / 2), y: Math.floor(p.y / 2) } : p,
  };
  const desktopCapturer = {
    getSources: async options => {
      events.push(['capture', options]);
      return [{ display_id: '10', thumbnail: thumbnail(1000, 625) }, { display_id: '20', thumbnail: thumbnail(800, 450) }];
    },
  };
  const nativeInput = {
    ready() {}, checkPoint(p) { events.push(['check', p]); }, keyboardTarget: () => 'window-1',
    getCursorPosition: () => ({ ...position }),
    move(p, button) { position = p; events.push(['move', p, button]); },
    button(p, button, down) { events.push([down ? 'down' : 'up', p, button]); },
    chord(keys) { events.push(['chord', keys]); }, text(text) { events.push(['text', text]); },
    click(p, button, count) { events.push(['click', p, button, count]); },
    scroll(p, dx, dy) { events.push(['scroll', p, dx, dy]); },
  };
  const input = createPcInput({ screen, desktopCapturer, platform, nativeInput, ...overrides });
  return { input, screen, second, events, nativeInput, desktopCapturer };
}

test('discover displays without capture and map the actual selected frame through a negative, scaled desktop', async () => {
  const { input, events } = fixture();
  const displays = input.listDisplays();
  assert.deepEqual(displays.map(d => [d.id, d.primary, d.width, d.height]), [['10', true, 1280, 800], ['20', false, 1600, 900]]);
  assert.deepEqual(events, []);
  const shot = await input.capture({ displayId: '20' });
  assert.equal(shot.image.readUInt32BE(16), 800);
  assert.equal(shot.mimeType, 'image/png');
  assert.equal(shot.display.width, 800);
  assert.equal(shot.display.height, 450);
  assert.deepEqual(events[0][1], { types: ['screen'], thumbnailSize: { width: 1600, height: 900 }, fetchWindowIcons: false });
  const frames = [];
  const result = await input.act({ display: shot.display, action: { type: 'double_click', button: 'right', x: 400, y: 225 },
    onCursor: cursor => frames.push({ cursor, at: performance.now(), clicked: events.at(-1)[0] === 'click' }) });
  const physical = { x: -1279, y: 521 };
  assert.deepEqual(events[1], ['check', physical]);
  assert.equal(frames.length, 16);
  assert.ok(frames.at(-1).at - frames[0].at >= 200);
  assert.ok(frames.every(frame => !frame.clicked));
  assert.ok(events.slice(2, -1).every(([type, , button]) => type === 'move' && button === undefined));
  assert.deepEqual(events.slice(-2), [['move', physical, undefined], ['click', physical, 'right', 2]]);
  assert.deepEqual(result, { performed: 'double_click', cursor: { x: -640, y: 260 } });
  assert.deepEqual(frames.at(-1).cursor, result.cursor);
  events.length = 0;
  await input.act({ display: shot.display, action: { type: 'click', x: 400, y: 225 } });
  assert.deepEqual(events, [['check', physical], ['click', physical, 'left', 1]]);
});

test('downsizing a large PNG returns the dimensions of the bytes actually sent', async () => {
  const { input, desktopCapturer } = fixture();
  desktopCapturer.getSources = async () => [{ display_id: '20', thumbnail: thumbnail(1600, 900, 4 * 1024 * 1024) }];
  const shot = await input.capture({ displayId: '20' });
  assert.equal(shot.display.width, 1200);
  assert.equal(shot.display.height, 675);
});

test('Windows captures a single display even when Electron leaves display_id blank', async () => {
  const { input, screen, desktopCapturer } = fixture();
  screen.getAllDisplays = () => [screen.getPrimaryDisplay()];
  const frame = thumbnail(1280, 800);
  for (const display_id of ['', undefined, '10', 10]) {
    desktopCapturer.getSources = async () => [{ id: 'screen:0:0', display_id, thumbnail: frame }];
    const shot = await input.capture();
    assert.equal(shot.display.id, '10');
    assert.equal(shot.image, frame.toPNG());
  }
  desktopCapturer.getSources = async () => [{ display_id: '77', thumbnail: frame }];
  await assert.rejects(input.capture(), /identify the selected display/);
});

test('anonymous screens never use source order or similar dimensions to guess a monitor', async () => {
  const { input, desktopCapturer } = fixture();
  const other = { id: 'screen:1:0', thumbnail: thumbnail(1280, 800) };
  const target = { id: 'screen:0:0', display_id: '', thumbnail: thumbnail(800, 450) };
  desktopCapturer.getSources = async () => [target, { ...other, display_id: '10' }];
  const shot = await input.capture({ displayId: '20' });
  assert.equal(shot.image, target.thumbnail.toPNG());
  for (const sources of [[target], [other, target], [{ ...other, display_id: '55' }, target],
    [{ ...target, display_id: '20' }, { ...other, display_id: '20' }]]) {
    desktopCapturer.getSources = async () => sources;
    await assert.rejects(input.capture({ displayId: '20' }), /identify the selected display/);
  }
});

test('capture retries an empty thumbnail once and explicitly distinguishes failure from denial', async () => {
  const { input, desktopCapturer } = fixture();
  let calls = 0;
  desktopCapturer.getSources = async () => [{ display_id: '20', thumbnail: ++calls === 1
    ? { isEmpty: () => true } : thumbnail(1600, 900) }];
  assert.equal((await input.capture({ displayId: '20' })).display.width, 1600);
  assert.equal(calls, 2);
  desktopCapturer.getSources = async () => { calls++; return []; };
  await assert.rejects(input.capture(), /returned no image/);
  assert.equal(calls, 4);
  desktopCapturer.getSources = async () => { calls++; throw new Error('Capture denied by OS'); };
  await assert.rejects(input.capture(), /denied by OS/);
  assert.equal(calls, 5);
});

test('capture is bounded and a hot-plug invalidates even a valid anonymous frame', async () => {
  const { screen, desktopCapturer, input, second } = fixture();
  const primary = screen.getPrimaryDisplay();
  screen.getAllDisplays = () => [primary];
  const { captureDisplay } = require('./display-capture');
  desktopCapturer.getSources = () => new Promise(() => {});
  await assert.rejects(captureDisplay({ screen, desktopCapturer, display: primary, timeoutMs: 20 }), /timed out/);
  desktopCapturer.getSources = async () => {
    screen.getAllDisplays = () => [primary, second];
    return [{ display_id: '', thumbnail: thumbnail(1280, 800) }];
  };
  await assert.rejects(input.capture(), /layout changed/);
});

test('reject unavailable, changed, unauthorized, and canceled captures', async () => {
  const { input, desktopCapturer, second, events } = fixture();
  await assert.rejects(input.capture({ displayId: '5' }), /no longer available/);
  assert.deepEqual(events, []);
  const denied = fixture({ platform: 'darwin', systemPreferences: { getMediaAccessStatus: () => 'denied' } });
  await assert.rejects(denied.input.capture(), /Screen Recording/);
  assert.deepEqual(denied.events, []);
  desktopCapturer.getSources = async () => { second.rotation = 90; return []; };
  await assert.rejects(input.capture({ displayId: '20' }), /layout changed/);
  const controller = new AbortController();
  desktopCapturer.getSources = async () => { controller.abort(); return []; };
  await assert.rejects(input.capture({ signal: controller.signal }), { name: 'AbortError' });
  desktopCapturer.getSources = async () => [{ display_id: '10', thumbnail: thumbnail(1000, 625) }];
  await assert.rejects(input.capture({ displayId: '20' }), /selected display/);
});

test('invalid bounds, action values and stale coordinates never produce mouse events', async () => {
  const { input, events, second } = fixture();
  const display = input.listDisplays()[1];
  for (const action of [
    { type: 'click', x: 1600, y: 0 }, { type: 'click', x: -1, y: 0 }, { type: 'click', x: 0.1, y: 0 },
    { type: 'drag', x: 0, y: 0, toX: 12, toY: NaN }, { type: 'scroll', x: 0, y: 0, deltaX: 0, deltaY: 21 },
    { type: 'scroll', x: 0, y: 0, deltaX: 0, deltaY: 0 }, { type: 'click', x: 0, y: 0, button: '__proto__' },
    { type: 'run', command: 'untrusted' }, { type: 'type', text: '\0' }, { type: 'key', keys: ['A', 'Enter'] },
  ]) await assert.rejects(input.act({ action, display }));
  second.bounds.x++;
  await assert.rejects(input.act({ action: { type: 'move', x: 0, y: 0 }, display }), /layout changed/);
  assert.deepEqual(events, []);
});

test('Windows cursor frames arrive over time and report observed positions on a scaled secondary display', async () => {
  const { input, screen, events, nativeInput } = fixture();
  nativeInput.move({ x: 600, y: 300 });
  events.length = 0;
  const display = input.listDisplays()[1];
  const action = { type: 'move', x: 400, y: 225 };
  const frames = [];
  const result = await input.act({ display, action, onCursor: cursor => frames.push({ cursor, at: performance.now() }) });
  assert.equal(frames.length, 17);
  assert.ok(frames.at(-1).at - frames[0].at >= 200);
  assert.deepEqual(events[0], ['move', { x: -1, y: 300 }, undefined]);
  assert.ok(events.every(([event, { x, y }]) => event === 'move' && x >= -2560 && x < 0 && y >= -200 && y < 1240));
  assert.deepEqual(frames.map(frame => frame.cursor), events.map(event => screen.screenToDipPoint(event[1])));
  assert.deepEqual(result, { performed: 'move', cursor: frames.at(-1).cursor, moved: true });
  events.length = 0;
  const existing = await Promise.race([
    input.act({ display, action }),
    new Promise(resolve => setImmediate(() => resolve('still moving'))),
  ]);
  assert.deepEqual(existing, { ...result, moved: false });
  assert.deepEqual(events, []);
});

test('a paused or unresponsive Windows pointer never reports a completed move', async () => {
  const { input, events, nativeInput } = fixture();
  const display = input.listDisplays()[1];
  const action = { type: 'move', x: 400, y: 225 };
  const controller = new AbortController();
  const frames = [];
  await assert.rejects(input.act({ display, action, signal: controller.signal, onCursor: cursor => {
    frames.push(cursor);
    if (frames.length === 3) controller.abort();
  } }), { name: 'AbortError' });
  assert.equal(events.length, 3);

  events.length = 0;
  frames.length = 0;
  nativeInput.move = point => events.push(point);
  await assert.rejects(input.act({ display, action, onCursor: cursor => frames.push(cursor) }), /did not reach/);
  assert.equal(events.length, 1);
  assert.deepEqual(frames, []);
});

test('protected mouse targets stay blocked and keyboard input follows the verified foreground monitor', async () => {
  const { input, screen, nativeInput, events } = fixture();
  const display = input.listDisplays()[1];
  nativeInput.checkPoint = () => { throw new Error('focus outside Convoke'); };
  await assert.rejects(input.act({ display, action: { type: 'click', x: 0, y: 0 } }), /outside Convoke/);
  screen.getDisplayNearestPoint = () => ({ id: 10 });
  nativeInput.keyboardTarget = () => { throw new Error('Focus the target window on the selected display.'); };
  await assert.rejects(input.act({ display, action: { type: 'key', keys: ['Enter'] } }), /selected display/);
  assert.deepEqual(events, []);
  nativeInput.keyboardTarget = () => 'approved-window';
  await input.act({ display, action: { type: 'key', keys: ['Enter'] } });
  assert.deepEqual(events, [['chord', ['Enter']]]);
});

test('stopping during a click glide leaves the buttons untouched', async () => {
  const { input, events } = fixture();
  const display = input.listDisplays()[1];
  const controller = new AbortController();
  let frames = 0;
  await assert.rejects(input.act({ display, signal: controller.signal, action: { type: 'click', x: 400, y: 225 },
    onCursor: () => { if (++frames === 3) controller.abort(); } }), { name: 'AbortError' });
  assert.equal(frames, 3);
  assert.deepEqual(events.map(event => event[0]), ['check', 'move', 'move', 'move']);
});

test('typing preserves Unicode and stops when the foreground window changes', async () => {
  const { input, nativeInput, events } = fixture();
  const display = input.listDisplays()[1];
  const text = '$("literal")' + '😀'.repeat(16);
  await input.act({ display, action: { type: 'type', text } });
  assert.equal(events.splice(0).map(event => event[1]).join(''), text);
  let probes = 0;
  nativeInput.keyboardTarget = () => ++probes <= 2 ? 'first' : 'second';
  await assert.rejects(input.act({ display, action: { type: 'type', text } }), /focused window changed/);
  assert.deepEqual(events, [['text', '$("literal")']]);
});

test('an interrupted drag releases the held button before another action can start', async () => {
  const { input, events, nativeInput } = fixture();
  const display = input.listDisplays()[1];
  const controller = new AbortController();
  const { button } = nativeInput;
  let pressed;
  const holding = new Promise(resolve => { pressed = resolve; });
  nativeInput.button = (point, which, down) => {
    button(point, which, down);
    if (down) pressed();
  };
  const drag = input.act({ display, signal: controller.signal, action: { type: 'drag', x: 10, y: 10, toX: 20, toY: 20 } });
  await assert.rejects(input.act({ display, action: { type: 'move', x: 0, y: 0 } }), /already|in progress/);
  await holding;
  controller.abort();
  await assert.rejects(drag, { name: 'AbortError' });
  assert.deepEqual(events.filter(e => ['down','up'].includes(e[0])).map(e => e[0]), ['down','up']);
  await input.act({ display, action: { type: 'key', keys: ['Control', 'a'] } });
  assert.deepEqual(events.at(-1), ['chord', ['Control','A']]);
});

test('macOS coordinates use Quartz points at Retina scale', async () => {
  const { input, events, screen } = fixture({ platform: 'darwin' });
  screen.dipToScreenRect = () => { throw new Error('Windows-only conversion'); };
  await input.act({ display: input.listDisplays()[1], action: { type: 'scroll', x: 2, y: 50, deltaX: 2, deltaY: -3 } });
  assert.deepEqual(events.at(-1), ['scroll', { x: -1278, y: -60 }, 2, -3]);
});

test('macOS verifies the drag target again after the mouse glides to it', async () => {
  const { input, events, nativeInput } = fixture({ platform: 'darwin' });
  let targetChanged = false;
  nativeInput.checkPoint = () => {
    if (targetChanged) throw new Error('The target changed to a protected window.');
  };
  await assert.rejects(input.act({ display: input.listDisplays()[1], action: { type: 'drag', x: 10, y: 10, toX: 20, toY: 20 },
    onCursor: () => { targetChanged = true; } }), /protected window/);
  assert.ok(events.length > 1);
  assert.ok(events.every(([event]) => event === 'move'));
});

test('Windows native entry points resolve without posting input', { skip: process.platform !== 'win32' }, () => {
  const api = require('./pc-input-windows').createWindowsInput();
  assert.equal(typeof api.click, 'function');
  assert.equal(typeof api.getCursorPosition, 'function');
});

test('Windows ignores stale modifier state only for pure pointer moves and reports held physical buttons', () => {
  const states = new Map([[1, 1], [17, -32768]]);
  const fake = { sizeof: () => 8, struct: () => ({}), load: () => ({ func: signature =>
    String(signature).includes('GetAsyncKeyState') ? key => states.get(key) ?? 0 : undefined }) };
  const native = require('./pc-input-windows').createWindowsInput(fake);
  native.ready('move');
  for (const type of ['click', 'double_click', 'drag', 'scroll', 'type', 'key']) {
    assert.throws(() => native.ready(type), /Ctrl is down/);
  }
  states.set(17, 1);
  native.ready('click');
  for (const [key, label] of [[1, 'left'], [2, 'right'], [4, 'middle'], [5, 'first side'], [6, 'second side']]) {
    states.set(key, -32767);
    assert.throws(() => native.ready('move'), error => error.code === 'PC_MOUSE_BUTTON_DOWN' && error.message.includes(label));
    states.delete(key);
  }
});

test('moves wait for an approving button release and stop immediately if a button is pressed during motion', async () => {
  const { input, events, nativeInput } = fixture();
  const display = input.listDisplays()[1];
  const pressed = Object.assign(new Error('left mouse button is down'), { code: 'PC_MOUSE_BUTTON_DOWN' });
  let checks = 0;
  nativeInput.ready = type => {
    assert.equal(type, 'move');
    if (++checks <= 2 || events.length >= 2) throw pressed;
  };
  await assert.rejects(input.act({ display, action: { type: 'move', x: 400, y: 200 } }), /left mouse button/);
  assert.equal(checks, 6);
  assert.equal(events.length, 2);
  assert.ok(events.every(([event]) => event === 'move'));

  events.length = 0;
  nativeInput.ready = () => { throw pressed; };
  const controller = new AbortController();
  const pending = input.act({ display, signal: controller.signal, action: { type: 'move', x: 100, y: 50 } });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(events, []);
});

test('stopping releases a pending screen recording prompt without sharing its late result', async () => {
  const { input, desktopCapturer } = fixture();
  let finish;
  desktopCapturer.getSources = () => new Promise(resolve => { finish = resolve; });
  const controller = new AbortController();
  const pending = input.capture({ signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  finish([]);
});

test('Windows serializes Unicode, shortcuts and physical clicks only after verifying the target', () => {
  const packets = [];
  let executable = 'C:\\Windows\\System32\\notepad.exe';
  let elevated = 0;
  let cursor = { x: 0, y: 0 };
  const functions = {
    WindowFromPoint: () => 77, GetAncestor: () => 77, GetWindowThreadProcessId: (_, pid) => { pid[0] = 100000; return 1; },
    GetClassNameW: (_, buffer) => { buffer.write('Notepad', 0, 'utf16le'); return 'Notepad'.length; },
    OpenProcess: () => 99, CloseHandle: () => 1,
    QueryFullProcessImageNameW: (_, flags, buffer, length) => {
      buffer.write(executable, 0, 'utf16le'); length[0] = executable.length; return 1;
    },
    OpenProcessToken: (_, access, token) => { token[0] = 88; return 1; },
    GetTokenInformation: (_, type, result) => { result[0] = elevated; return 1; },
    GetSystemMetrics: id => ({ 76: -1920, 77: 0, 78: 3840, 79: 1080 })[id],
    GetAsyncKeyState: () => 0,
    SendInput: (count, input, size) => { packets.push({ count, input, size }); return count; },
    GetPhysicalCursorPos: point => { point.writeInt32LE(cursor.x, 0); point.writeInt32LE(cursor.y, 4); return 1; },
    SetPhysicalCursorPos: (x, y) => { cursor = { x, y }; return 1; },
  };
  const fake = { sizeof: () => 8, struct: () => ({}), load: () => ({ func: (signature, name) =>
    functions[name || signature.match(/__stdcall (\w+)/)[1]] }) };
  const api = require('./pc-input-windows').createWindowsInput(fake);
  api.move({ x: -101, y: 200 });
  assert.deepEqual(api.getCursorPosition(), { x: -101, y: 200 });
  assert.deepEqual(packets, []);
  api.prepareFocusRetry();
  const zeroMove = Buffer.alloc(40);
  zeroMove.writeUInt32LE(1, 20);
  assert.deepEqual(packets.pop(), { count: 1, input: zeroMove, size: 40 });
  api.click({ x: -100, y: 200 }, 'left', 2);
  let packet = packets.pop();
  assert.equal(packet.count, 5);
  assert.equal(packet.size, 40);
  const flags = Array.from({ length: packet.count }, (_, i) => packet.input.readUInt32LE(i * packet.size + 20));
  assert.deepEqual(flags, [0xc001, 2, 4, 2, 4]);
  assert.equal(packet.input.readInt32LE(8), Math.floor(1820.5 * 65536 / 3840));
  api.chord(['Control', 'A']);
  packet = packets.pop();
  assert.deepEqual(Array.from({ length: packet.count }, (_, i) => [packet.input.readUInt16LE(i * 40 + 8),
    packet.input.readUInt32LE(i * 40 + 12)]), [[17,0], [65,0], [65,2], [17,2]]);
  api.text('😀');
  packet = packets.pop();
  assert.deepEqual(Array.from({ length: packet.count }, (_, i) => [packet.input.readUInt16LE(i * 40 + 10),
    packet.input.readUInt32LE(i * 40 + 12)]), [[0xd83d,4], [0xd83d,6], [0xde00,4], [0xde00,6]]);
  elevated = 1;
  assert.throws(() => api.click({ x: 0, y: 0 }, 'left', 1), /privileged/);
  elevated = 0;
  executable = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  assert.throws(() => api.click({ x: 0, y: 0 }, 'left', 1), /terminal/);
  executable = process.execPath;
  assert.throws(() => api.click({ x: 0, y: 0 }, 'left', 1), /outside Convoke/);
  assert.deepEqual(packets, []);
});
