'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { watchWindowPaint, watchRendererRecovery } = require('./window-paint');

function watch(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = { app: new EventEmitter(), screen: new EventEmitter(), powerMonitor: new EventEmitter() };
  const log = { probes: [], policies: [], paints: 0 };
  const contents = Object.assign(new EventEmitter(), {
    ipc: new EventEmitter(), mainFrame: {}, isDestroyed: () => false, isCrashed: () => false,
    send(channel, id) { assert.equal(channel, 'convoke:check-paint'); log.probes.push(id); },
    invalidate() { log.paints++; },
    getBackgroundThrottling: () => log.policies.at(-1) ?? true,
    setBackgroundThrottling(enabled) { log.policies.push(enabled); },
  });
  const owner = Object.assign(new EventEmitter(), {
    webContents: contents, isDestroyed: () => false, isVisible: () => true, isFocused: () => true, isMinimized: () => false,
  });
  log.events = [];
  watchWindowPaint(owner, { ...signals, report: event => log.events.push(event) });
  const reply = (id, senderFrame = contents.mainFrame) => contents.ipc.emit('convoke:painted', { senderFrame }, id);
  contents.emit('did-finish-load');
  return { owner, contents, log, signals, reply, tick: ms => t.mock.timers.tick(ms) };
}

test('a missed frame wakes the window without flooding the renderer, and restores throttling after a real frame', t => {
  const { owner, log, reply, tick } = watch(t);
  tick(100);
  const [first] = log.probes;
  reply(first, {});
  tick(1250);
  assert.deepEqual(log.policies, [false]);
  assert.equal(log.paints, 2);
  tick(4000);
  assert.equal(log.probes.length, 1);
  assert.equal(log.paints, 3);
  reply(first);
  assert.deepEqual(log.policies, [false, true]);
  tick(2000);
  assert.equal(log.probes.length, 2);
  reply(log.probes.at(-1));
  tick(1250);
  assert.equal(log.paints, 3);
  owner.emit('closed');
});

test('paint checks stop on blur, reject stale receipts and recover on resume without reloading', t => {
  const { owner, contents, signals, log, reply, tick } = watch(t);
  tick(100);
  owner.emit('blur');
  tick(5000);
  assert.deepEqual(log.policies, []);
  signals.powerMonitor.emit('resume');
  tick(100);
  reply(log.probes[0]);
  tick(1250);
  assert.deepEqual(log.policies, [false]);
  owner.emit('minimize');
  assert.deepEqual(log.policies, [false, true]);
  owner.emit('restore');
  signals.app.emit('child-process-gone', {}, { type: 'GPU' });
  signals.screen.emit('display-metrics-changed');
  const beforeClose = log.paints;
  contents.emit('render-process-gone');
  tick(5000);
  owner.emit('closed');
  signals.powerMonitor.emit('unlock-screen');
  tick(5000);
  assert.equal(log.probes.length, 2);
  assert.equal(log.paints, beforeClose);
});

test('only a sustained missed frame is logged, with recovery and GPU exit separately', t => {
  const { owner, signals, log, reply, tick } = watch(t);
  for (const ms of [100,1250,4000,4000,4000]) tick(ms);
  reply(log.probes[0]);
  signals.app.emit('child-process-gone', {}, {type:'GPU', reason:'crashed'});
  assert.deepEqual(log.events, ['paint-stalled', 'paint-resumed', 'gpu-exit']);
  owner.emit('closed');
});

const settle = () => new Promise(resolve => setImmediate(resolve));

function recovery(t) {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const state = { events:[], prompts:[], loads:0, forced:0 };
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isCrashed: () => false,
    forcefullyCrashRenderer() { state.forced++; state.exit('killed'); },
  });
  const owner = Object.assign(new EventEmitter(), {
    webContents: contents, isDestroyed: () => false,
    async loadURL(url) {
      assert.equal(url, 'file:///workspace');
      state.loads++;
      if (state.fail) throw Error('load failed');
      contents.emit('did-finish-load');
    },
  });
  watchRendererRecovery(owner, {
    rendererUrl: 'file:///workspace', stopping: () => state.stopping, onGone() {},
    report: name => state.events.push(name),
    dialog: { showMessageBox: (_, options) => new Promise(resolve => {
      state.prompts.push({ options, reload: () => resolve({response:0}) });
    }) },
  });
  contents.emit('did-finish-load');
  t.after(() => owner.emit('closed'));
  state.owner = owner;
  state.exit = reason => contents.emit('render-process-gone', {}, { reason, exitCode:2 });
  return state;
}

test('renderer recovery rearms after stability and avoids crash loops', async t => {
  const state = recovery(t);
  state.exit('oom');
  await settle();
  t.mock.timers.tick(60_000);
  state.exit('crashed');
  await settle();
  assert.equal(state.loads, 2);
  state.exit('killed');
  await settle();
  assert.equal(state.loads, 2);
  assert.equal(state.prompts.length, 1);
  state.prompts[0].reload();
  await settle();
  await settle();
  assert.equal(state.loads, 3);
});

test('failed recovery offers retry and cannot resurrect a closing window', async t => {
  const state = recovery(t);
  state.fail = true;
  state.exit('crashed');
  await settle();
  assert.ok(state.events.includes('reload-failed'));
  state.stopping = true;
  state.prompts[0].reload();
  state.exit('killed');
  await settle();
  assert.equal(state.loads, 1);
});

test('short hangs clear quietly and a stale prompt cannot kill a healthy renderer', async t => {
  const state = recovery(t);
  state.owner.emit('unresponsive');
  t.mock.timers.tick(29000);
  state.owner.emit('responsive');
  t.mock.timers.tick(5000);
  assert.equal(state.prompts.length, 0);
  state.owner.emit('unresponsive');
  t.mock.timers.tick(30000);
  assert.equal(state.forced, 0);
  state.owner.emit('responsive');
  assert.ok(state.prompts[0].options.signal.aborted);
  state.prompts[0].reload();
  await settle();
  assert.equal(state.forced, 0);
  state.owner.emit('unresponsive');
  t.mock.timers.tick(30000);
  state.prompts[1].reload();
  await settle();
  await settle();
  assert.equal(state.forced, 1);
  assert.equal(state.loads, 1);
});
