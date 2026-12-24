'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRemoteControl } = require('./remote-control');
const { createScreenStreaming, frameInterval } = require('./screen-stream');
const { sourceForDisplay } = require('./workbench/display-capture');

async function setup(t, customOpen) {
  const displays = [
    { id: 812, bounds: { x: -1080, y: 0, width: 1080, height: 1920 }, scaleFactor: 1, rotation: 90, label: 'Panel' },
    { id: 127, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2, rotation: 0, label: 'Panel' },
  ];
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => displays, getPrimaryDisplay: () => displays[1],
  });
  const power = Object.assign(new EventEmitter(), { getSystemIdleState: () => 'active' });
  const opens = [], frames = [];
  let config = { enabled: true, fps: 10, bandwidthKbps: 2200, quality: 70, maxWidth: 1280 };
  const screens = createScreenStreaming({ screen, powerMonitor: power, settings: () => config,
    open: async (display, settings, signal) => {
      opens.push({ display, signal });
      if (customOpen) return customOpen(signal);
      return async options => {
        frames.push(options);
        return Buffer.from([255, 216, display.id % 256, options.quality, 255, 217]);
      };
    },
  });
  const remote = createRemoteControl({ screens,
    workspace: { getState: () => ({ conversations: [{ id: 'first', runs: [], messages: [] }] }) },
    networkAddresses: () => [{ address: '127.0.0.1' }],
  });
  t.after(async () => { screens.close(); await remote.close(); });
  const full = await remote.setWorkspaceEnabled({ enabled: true, useDesktopPermissions: false });
  const chat = await remote.setEnabled({ enabled: true, id: 'first', phoneApprovals: true });
  const get = (id = '', state = full, headers = {}) => {
    const url = new URL(state.url);
    const key = new URLSearchParams(url.hash.slice(1)).get('key');
    return fetch(url.origin + '/remote/api/chats/screens' + (id ? '/' + id : ''), {
      headers: { Authorization: 'Bearer ' + key, ...headers }, signal: AbortSignal.timeout(5000),
    });
  };
  const list = async () => (await (await get()).json()).displays;
  return { remote, screen, power, opens, frames, displays, get, list, chat, full,
    update(patch) { config = { ...config, ...patch }; screens.refresh(); } };
}

async function readFrame(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  const reader = response.body.getReader();
  const { value } = await reader.read();
  const bytes = Buffer.from(value);
  assert.equal(bytes.readUInt32BE(), 6);
  return { reader, selected: bytes[6], quality: bytes[7] };
}

test('only explicit streaming on authenticated workspace links exposes monitor data', async t => {
  const { get, list, chat, full, opens, update } = await setup(t);
  assert.equal((await get('', full, { Authorization: 'Bearer incorrect' })).status, 401);
  assert.equal((await get('', full, { Origin: 'https://other.invalid' })).status, 404);
  assert.equal((await get('', chat)).status, 404);
  const items = await list();
  assert.equal(items.length, 2);
  assert.deepEqual(items.map(d => [d.width, d.height, d.primary]), [[1080,1920,false],[3840,2160,true]]);
  assert.notEqual(items[0].label, items[1].label);
  assert.equal((await get(items[0].id, chat)).status, 404);
  assert.equal((await get('unknown')).status, 409);
  update({ enabled: false });
  assert.equal((await get()).status, 403);
  assert.equal((await get(items[0].id)).status, 403);
  assert.equal(opens.length, 0);
});

test('monitor changes release capture, new settings apply and revoked links stop streams', async t => {
  const { get, list, opens, update, remote, frames } = await setup(t);
  const [left, right] = await list();
  const first = await readFrame(await get(left.id));
  assert.equal(first.selected, 812 % 256);
  const second = await readFrame(await get(right.id));
  assert.equal(second.selected, 127);
  assert.equal(remote.workspaceState().sharedDisplay, right.label);
  assert.ok(opens[0].signal.aborted);
  while (!(await first.reader.read()).done) { /* drain frames sent before the switch */ }
  update({ quality: 47, fps: 5, maxWidth: 850 });
  while (frames.at(-1).quality !== 47) assert.ok(!(await second.reader.read()).done);
  assert.equal(frames.at(-1).maxWidth, 850);
  update({ enabled: false });
  assert.ok(opens[1].signal.aborted);
  assert.equal(remote.workspaceState().sharedDisplay, undefined);
  update({ enabled: true });
  await readFrame(await get(right.id));
  await remote.setWorkspaceEnabled({ enabled: false });
  assert.ok(opens[2].signal.aborted);
});

test('screen locks, suspension and monitor removal invalidate captures without falling back to another display', async t => {
  const { power, screen, displays, get, opens, list } = await setup(t);
  const [left] = await list();
  for (const [stop, resume] of [['lock-screen','unlock-screen'],['suspend','resume']]) {
    await readFrame(await get(left.id));
    power.emit(stop);
    assert.ok(opens.at(-1).signal.aborted);
    assert.equal((await get(left.id)).status, 503);
    power.emit(resume);
  }
  await readFrame(await get(left.id));
  displays[0].id = 52;
  screen.emit('display-removed');
  assert.ok(opens.at(-1).signal.aborted);
  assert.equal((await get(left.id)).status, 409);
  assert.notEqual((await list())[0].id, left.id);
});

test('a late encoder result cannot send a single frame after disabling', async t => {
  const { promise, resolve } = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { list, get, update, opens } = await setup(t, () => async () => { started.resolve(); return promise; });
  const pending = get((await list())[0].id);
  await started.promise;
  update({ enabled: false });
  resolve(Buffer.from([1, 2, 3]));
  await assert.rejects(pending);
  assert.ok(opens[0].signal.aborted);
});

test('capture errors do not disclose local paths', async t => {
  const { list, get, opens } = await setup(t, () => { throw Error('secret-path'); });
  const response = await get((await list())[0].id);
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /secret-path/);
  assert.ok(opens[0].signal.aborted);
});

test('bandwidth and FPS both limit frame rate and ambiguous monitor sources are never guessed', () => {
  const limits = { fps: 10, bandwidthKbps: 1000 };
  assert.equal(frameInterval(limits, 12496), 100);
  assert.equal(frameInterval(limits, 62496), 500);
  const anonymous = { id: 'screen:1:0', display_id: '' };
  const secondary = { id: 'screen:2:0', display_id: '127' };
  assert.equal(sourceForDisplay([anonymous, secondary], ['127', '812'], '812'), anonymous);
  assert.equal(sourceForDisplay([anonymous, anonymous], ['127', '812'], '812'), undefined);
});
