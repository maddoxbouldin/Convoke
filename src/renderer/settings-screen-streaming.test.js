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
  get valueAsNumber() { return Number(this.value); }
  append(...children) { this.children.push(...children); }
  prepend(child) { this.children.unshift(child); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(name, listener) { this.listeners.set(name, listener); }
  focus() {}
  dispatch(name) {
    if (!this.disabled) return this.listeners.get(name)?.({ preventDefault() {} });
  }
  querySelector(selector) {
    const [, value] = /^option\[value="([^"]+)"\]$/.exec(selector);
    return this.children.find(child => child.tag === 'option' && child.value === value);
  }
  *descendants() {
    for (const child of this.children) {
      yield child;
      yield* child.descendants();
    }
  }
}

function openRemoteControl(convoke) {
  const container = new Element('section');
  const window = { convoke };
  vm.runInNewContext(source, {
    window,
    document: {
      getElementById: () => container,
      createElement: tag => new Element(tag),
      createElementNS: (_namespace, tag) => new Element(tag),
      addEventListener() {},
    },
    ResizeObserver: class { observe() {} },
    Option: class extends Element {
      constructor(text, value) {
        super('option');
        this.textContent = text;
        this.value = String(value);
      }
    },
  });
  window.convokeSettings.open('remote-control');
  const host = [...container.descendants()].find(node => node.id === 'settings-remote-control-body');
  return {
    find: predicate => [...host.descendants()].find(predicate),
    control: label => [...host.descendants()].find(node => node.getAttribute('aria-label') === label),
  };
}

test('developer access is opt-in, validates the chosen port and resets after closing the link', async () => {
  const writes = [];
  const page = openRemoteControl({
    getPreferences: async () => ({}),
    remoteControlWorkspaceState: async () => ({ enabled: false, revision: 1 }),
    remoteControlSetWorkspaceEnabled: async operation => {
      writes.push({ ...operation });
      return { ...operation, workspaceDesktopDefault: operation.useDesktopPermissions, revision: writes.length + 1 };
    }
  });
  await setImmediate();
  const tools = page.control('Terminal and Git on iPhone');
  const link = page.control('Allow workspace phone access');
  const port = page.control('Development server port');
  assert.equal(tools.checked, false);
  tools.checked = true;
  tools.dispatch('change');
  port.value = '22';
  link.checked = true;
  link.dispatch('change');
  await setImmediate();
  assert.equal(writes.length, 0);
  port.value = '5173';
  link.checked = true;
  link.dispatch('change');
  await setImmediate();
  assert.equal(writes[0].workbench, true);
  assert.equal(writes[0].previewPort, 5173);
  assert.equal(tools.disabled, true);
  link.checked = false;
  link.dispatch('change');
  await setImmediate();
  assert.equal(tools.checked, false);
  assert.equal(port.value, '');
});

test('Remote Control loads saved streaming preferences and retries without blocking phone access', async () => {
  let reads = 0;
  let screenStreaming = { enabled: true, fps: 10, bandwidthKbps: 4000, maxWidth: 1600, quality: 75 };
  const updates = [];
  const page = openRemoteControl({
    getPreferences: async () => {
      if (++reads === 1) throw new Error('Preferences unavailable');
      return { screenStreaming };
    },
    remoteControlWorkspaceState: async () => ({ enabled: true, workspaceDesktopDefault: false, mode: 'internet', revision: 1 }),
    updatePreferences: async ({ section, values }) => {
      assert.equal(section, 'screenStreaming');
      updates.push({ ...values });
      screenStreaming = { ...screenStreaming, ...values };
      return { screenStreaming };
    },
  });
  await setImmediate();
  assert.equal(page.control('Allow workspace phone access').disabled, false);
  assert.equal(page.control('Use desktop permissions').checked, false);
  assert.ok(page.find(node => node.textContent === 'Preferences unavailable'));
  const heading = page.find(node => node.tag === 'h3' && node.textContent === 'Screen streaming');
  assert.ok(heading);
  const retry = page.find(node => node.tag === 'button' && node.textContent === 'Try again' && !node.hidden);
  retry.dispatch('click');
  await setImmediate();
  assert.equal(reads, 2);

  const toggle = page.control('Allow view-only screen streaming');
  assert.equal(toggle.checked, true);
  assert.ok(page.find(node => node.id === toggle.getAttribute('aria-describedby')).textContent.includes('all displays'));
  assert.ok(page.find(node => node.textContent?.includes('unencrypted HTTP')));
  const form = page.find(node => node.tag === 'form');
  const [fps, bandwidth, width, quality] = [...form.descendants()].filter(node => node.tag === 'select' || node.tag === 'input');
  assert.deepEqual([fps, bandwidth, width, quality].map(node => Number(node.value)), [10, 4000, 1600, 75]);

  fps.value = '15';
  bandwidth.value = '4500';
  form.dispatch('submit');
  await setImmediate();
  assert.deepEqual(updates, [{ fps: 15, bandwidthKbps: 4500, maxWidth: 1600, quality: 75 }]);
  assert.equal(toggle.checked, true);

  toggle.checked = false;
  await toggle.dispatch('change');
  assert.deepEqual(updates[1], { enabled: false });
  assert.equal(page.control('Allow workspace phone access').checked, true);
});
