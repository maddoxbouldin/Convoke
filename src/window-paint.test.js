'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { watchWindowPaint } = require('./window-paint');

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
  watchWindowPaint(owner, signals);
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
