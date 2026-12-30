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
    isEnding: () => state.ending,
    show: () => calls.push('show'), newChat: () => calls.push('new chat'), openSettings: () => calls.push('settings'),
    stopAgents: () => calls.push('stop'), reload: () => calls.push('reload'), quit: () => calls.push('quit') });
  background.attach({ on: (_name, handler) => { close = handler; }, hide: () => calls.push('hide') });
  return { calls, menu: () => menu, close() {
    let prevented = false;
    close({ preventDefault() { prevented = true; } });
    return prevented;
  } };
}

test('closing the window hides it in the tray and explains once', () => {
  const view = fixture({});
  assert.equal(view.close(), true);
  assert.equal(view.close(), true);
  assert.deepEqual(view.calls, ['hide', 'balloon', 'hide']);
});

test('quitting is not blocked', () => {
  assert.equal(fixture({ ending: true }).close(), false);
});

test('a missing tray never leaves an unreachable window', t => {
  t.mock.method(console, 'warn', () => {});
  assert.equal(fixture({ noTray: true }).close(), false);
});

test('clicking the tray reopens, and its menu acts and fully quits', () => {
  const state = {};
  const view = fixture(state);
  state.tray.handlers.click();
  for (const item of view.menu()) item.click?.();
  assert.deepEqual(view.calls, ['show', 'show', 'new chat', 'settings', 'stop', 'reload', 'quit']);
  assert.equal(view.menu().at(-1).label, 'Fully quit Convoke');
});
