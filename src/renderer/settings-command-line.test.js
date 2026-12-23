'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { setImmediate } = require('node:timers/promises');

const source = fs.readFileSync(require.resolve('./settings'), 'utf8');

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.classList = { add() {}, toggle() {} };
  }

  get firstElementChild() { return this.children[0]; }
  append(...children) { this.children.push(...children); }
  prepend(child) { this.children.unshift(child); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  addEventListener(name, listener) { this.listeners.set(name, listener); }
  focus() {}

  click() {
    if (!this.disabled && !this.hidden) return this.listeners.get('click')?.();
  }

  *descendants() {
    for (const child of this.children) {
      yield child;
      yield* child.descendants();
    }
  }
}

function openSettings(bridge) {
  const container = new Element('section');
  const window = { convoke: bridge };
  vm.runInNewContext(source, {
    window,
    document: {
      getElementById: () => container,
      createElement: tag => new Element(tag),
      createElementNS: (namespace, tag) => new Element(tag),
      addEventListener() {},
    },
    ResizeObserver: class { observe() {} },
  });
  window.convokeSettings.open('command-line');
  const from = (element, predicate) => [...element.descendants()].find(predicate);
  const body = from(container, node => node.id === 'settings-command-line-body');
  return {
    body,
    settings: window.convokeSettings,
    find: predicate => from(body, predicate),
    button: label => from(body, node => node.tag === 'button' && node.textContent === label),
    examples: () => [...body.descendants()].filter(node => node.tag === 'code').map(node => node.textContent),
  };
}

const disabled = { enabled: false, command: '', path: '', binDir: '', onPath: false };
const launcherPath = 'C:\\Users\\Jane Doe\\Convoke\\bin\\convoke.cmd';
const installed = {
  enabled: true,
  command: `& '${launcherPath}'`,
  path: launcherPath,
  binDir: 'C:\\Users\\Jane Doe\\Convoke\\bin',
  onPath: false,
};

test('the Command Line page installs, copies the exact command, renders runnable examples, and disables', async () => {
  const updates = [];
  const copies = [];
  const page = openSettings({
    cliState: async () => disabled,
    cliSetEnabled: async ({ enabled }) => {
      updates.push(enabled);
      return enabled ? installed : disabled;
    },
    copyText: async ({ text }) => { copies.push(text); },
  });
  await setImmediate();
  assert.equal(page.button('Disable CLI').disabled, true);
  assert.equal(page.body.children[1].hidden, true);
  assert.ok(page.examples().includes('convoke remote start internet'));

  page.button('Install CLI').click();
  assert.equal(page.button('Install CLI').disabled, true);
  await setImmediate();
  assert.ok(page.button('Reinstall CLI'));
  assert.equal(page.body.children[1].hidden, false);
  assert.equal(page.find(node => node.tag === 'input').value, installed.command);
  assert.ok(page.examples().includes(installed.command + ' --resume ID'));
  assert.ok(page.examples().includes(installed.command + ' remote start internet'));
  page.button('Copy start command').click();
  await setImmediate();
  assert.deepEqual(copies, [installed.command]);

  page.button('Reinstall CLI').click();
  await setImmediate();
  page.button('Disable CLI').click();
  await setImmediate();
  assert.deepEqual(updates, [true, true, false]);
  assert.equal(page.button('Disable CLI').disabled, true);
  assert.equal(page.body.children[1].hidden, true);
});

test('Command Line reports state and installer errors and allows retrying', async () => {
  let reads = 0;
  let updates = 0;
  const page = openSettings({
    cliState: async () => {
      if (++reads === 1) throw new Error("Error invoking remote method 'cli:state': Error: State unavailable");
      return reads === 2 ? disabled : { ...installed, command: 'convoke', onPath: true };
    },
    cliSetEnabled: async () => {
      if (++updates === 1) throw new Error('Unable to write launcher');
      return { ...installed, command: 'convoke', onPath: true };
    },
  });
  await setImmediate();
  assert.ok(page.find(node => node.textContent === 'State unavailable'));
  page.button('Try again').click();
  await setImmediate();
  assert.equal(page.button('Try again').hidden, true);

  page.button('Install CLI').click();
  await setImmediate();
  assert.ok(page.find(node => node.textContent === 'Unable to write launcher'));
  page.button('Install CLI').click();
  await setImmediate();
  assert.equal(page.find(node => node.tag === 'input').value, 'convoke');
  assert.equal(page.find(node => node.className === 'settings-muted settings-cli-path-note').hidden, true);

  page.settings.close();
  page.settings.open('command-line');
  await setImmediate();
  assert.equal(reads, 3);
});
