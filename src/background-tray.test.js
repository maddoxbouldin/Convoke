'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createBackgroundTray } = require('./background-tray');

function fixture(state) {
  const calls = [];
  let menu, close;
  class Tray {
    constructor() { if (state.noTray) throw new Error('unavailable'); this.handlers = {}; state.tray = this; }
    setToolTip() {}
    setContextMenu(value) { menu = value; }
    on(name, handler) { this.handlers[name] = handler; }
    displayBalloon() { calls.push('balloon'); }
    destroy() {}
  }
  const background = createBackgroundTray({ Tray, Menu: { buildFromTemplate: items => items }, icon: 'icon',
    isBusy: () => state.busy, isEnding: () => state.ending,
    show: () => calls.push('show'), reload: () => calls.push('reload'), quit: () => calls.push('quit') });
  background.attach({ on: (_name, handler) => { close = handler; }, hide: () => calls.push('hide') });
  return { calls, menu: () => menu, close() {
    let prevented = false;
    close({ preventDefault() { prevented = true; } });
    return prevented;
  } };
}

test('closing while agents work hides the window and explains once', () => {
  const view = fixture({ busy: true });
  assert.equal(view.close(), true);
  assert.equal(view.close(), true);
  assert.deepEqual(view.calls, ['hide', 'balloon', 'hide']);
});

test('closing an idle or quitting app is not blocked', () => {
  assert.equal(fixture({ busy: false }).close(), false);
  assert.equal(fixture({ busy: true, ending: true }).close(), false);
});

test('a missing tray never leaves an unreachable window', t => {
  t.mock.method(console, 'warn', () => {});
  assert.equal(fixture({ busy: true, noTray: true }).close(), false);
});

test('the tray reopens, reloads and quits', () => {
  const state = { busy: true };
  const view = fixture(state);
  state.tray.handlers.click();
  for (const item of view.menu()) item.click?.();
  assert.deepEqual(view.calls, ['show', 'show', 'reload', 'quit']);
});
