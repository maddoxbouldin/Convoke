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
    popUpContextMenu(value) { this.popped = value; }
    on(name, handler) { this.handlers[name] = handler; }
    displayBalloon() { calls.push('balloon'); }
    destroy() {}
  }
  const background = createBackgroundTray({ Tray, Menu: { buildFromTemplate: items => items }, icon: 'icon',
    isEnding: () => state.ending, openChat: id => calls.push('open ' + id), chats: state.chats,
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

test('double-clicking the tray reopens, and its menu acts and fully quits', () => {
  const state = {};
  const view = fixture(state);
  state.tray.handlers['double-click']();
  for (const item of view.menu()) item.click?.();
  assert.deepEqual(view.calls, ['show', 'show', 'new chat', 'settings', 'stop', 'reload', 'quit']);
  assert.equal(view.menu().at(-1).label, 'Fully quit Convoke');
});

test('clicking the tray lists what is running, then recent chats, and opens the one picked', () => {
  const state = { chats: () => ({ active: [{ id: 'a', title: 'Fix the map & lights', state: 'running' },
    { id: 'b', title: 'Release', state: 'offline' }], recent: [{ id: 'c', title: 'x'.repeat(80), state: '' }] }) };
  const view = fixture(state);
  state.tray.handlers.click();
  const items = state.tray.popped;
  assert.deepEqual(items.map(item => item.label ?? '-'), ['Running', '● Fix the map && lights  —  running',
    '● Release  —  waiting for internet', '-', 'Recent', 'x'.repeat(59) + '…', '-', 'Open Convoke', 'New chat']);
  items[1].click();
  items[5].click();
  assert.deepEqual(view.calls, ['open a', 'open c']);
});

test('the tray says when nothing is running', () => {
  const state = {};
  fixture(state);
  state.tray.handlers.click();
  assert.deepEqual(state.tray.popped.slice(0, 2).map(item => item.label), ['Running', 'Nothing is running']);
});
