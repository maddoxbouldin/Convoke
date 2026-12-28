'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

// Exercise the picker as a cached menu, with the same lazy disclosure and
// click handlers used in the composer and agent dialog.
function element(tag) {
  const events = new Map(), attrs = new Map();
  const item = {
    tag, className: '', children: [], value: '', textContent: '', dataset: {},
    classList: { add(name) { item.className += ' ' + name; }, toggle() {} },
    get firstChild() { return this.children[0]; },
    append(...children) { this.children.push(...children.flatMap(child => child.tag === 'fragment' ? child.children : [child])); },
    replaceChildren(...children) { this.children = []; this.append(...children); },
    setAttribute(name, value) { attrs.set(name, value); },
    toggleAttribute(name, present) { if (present) attrs.set(name, ''); else attrs.delete(name); },
    getAttribute(name) { return attrs.get(name); },
    addEventListener(type, fn) { events.set(type, fn); },
    dispatchEvent(event) { events.get(event.type)?.(event); },
    click() { this.dispatchEvent(new Event('click')); },
    closest() { return null; }, focus() {},
    matches(selector) {
      const [, classes, name, value] = /^([.\w-]*)(?:\[([\w-]+)(?:="([^"]+)")?\])?$/.exec(selector);
      return classes.split('.').filter(Boolean).every(token => this.className.split(' ').includes(token))
        && (!name || (attrs.has(name) && (value == null || attrs.get(name) === value)));
    },
    querySelectorAll(selector) {
      return this.children.flatMap(child => [child, ...child.querySelectorAll(selector)]).filter(child => child.matches(selector));
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0]; },
  };
  return item;
}

function picker() {
  const window = {};
  const document = { createElement: element, createElementNS: (_, tag) => element(tag), createDocumentFragment: () => element('fragment') };
  vm.runInNewContext(fs.readFileSync(require.resolve('./pickers'), 'utf8'), {
    window, document, Event, performance: { now: () => 0 }, AbortController,
    MutationObserver: class { observe() {} disconnect() {} }, requestAnimationFrame() {}, cancelAnimationFrame() {},
  });
  return window.convokePickers;
}

const auto = { id: 'freeai/auto/coding:free', label: 'Auto Coding', featured: true };
const catalog = Array.from({ length: 12 }, (_, n) => ({ id: 'freeai/org-' + n + '/coder:free', label: 'Coder ' + n }));
const provider = {
  id: 'opencode-connection', kind: 'opencode-cli', installed: true, freeai: { connected: true },
  models: [{ id: 'opencode/native', featured: true }, { id: 'other/regular' }, auto, ...catalog, auto],
};

test('a cached Claude picker keeps both 5.6 choices and effort selected across partial refreshes', () => {
  const { modelCatalog } = require('../providers/claude');
  const host = element('div');
  const menu = picker();
  const account = { apiProvider: 'firstParty', subscriptionType: 'Max' };
  const selection = { provider: 'claude', model: 'claude-opus-5-6', reasoningMode: 'high' };
  const opus = { value: 'opus', displayName: 'Claude Opus 5.6', resolvedModel: selection.model, supportedEffortLevels: ['high'] };
  let chosen;
  for (const models of [[opus], [{ value: 'claude-haiku-5-5' }], [{ ...opus, value: selection.model }, opus]]) {
    const item = { id: 'claude', installed: true, authenticated: true, models: modelCatalog({ account, models }) };
    menu.render(host, { providers: [item], selection, onSelect(value) { chosen = value; } }, { opening: true });
    const labels = host.querySelectorAll('.cvp-name').map(node => node.textContent);
    assert.deepEqual(labels.filter(label => label.endsWith('5.6')), ['Opus 5.6', 'Sonnet 5.6']);
    const active = host.querySelector('.cvp-mode[aria-pressed="true"]');
    assert.equal(active.textContent, 'High');
    active.click();
    assert.deepEqual({ ...chosen }, selection);
  }
});

test('a missing saved connection can be reselected directly without routing the draft to Codex', () => {
  const api = { id:'connection-new', kind:'openai', label:'OpenAI API', installed:true, authenticated:true,
    models:[{ id:'gpt-6.2-sol', reasoningModes:['high'] }] };
  const providers = [{ ...api, id:'codex', kind:'codex', label:'Codex' }, api,
    { ...api, id:'connection-duplicate', duplicateOf:api.id }];
  for (const warm of [false, true]) {
    const menu = picker();
    const host = Object.assign(element('div'), { hidden:true, isConnected:true });
    let picked;
    const selection = { provider:'connection-missing', model:'gpt-6.2-sol', reasoningMode:'high' };
    const options = { selection, providers, onSelect(value) { picked = value; } };
    if (warm) assert.ok(menu.prepare(host, options));
    host.hidden = false;
    menu.render(host, options, {opening:true});
    assert.equal(picked, undefined);
    assert.equal(host.querySelectorAll('.cvp-recover').length, 1);
    const repair = host.querySelector('.cvp-recover');
    assert.match(repair.textContent, /Use OpenAI API/);
    repair.click();
    assert.deepEqual({ ...picked }, { ...selection, provider:api.id });
    menu.render(host, { ...options, selection:picked }, {opening:true});
    assert.equal(host.querySelectorAll('.cvp-recover').length, 0);
    assert.equal(host.querySelector('.cvp-mode[aria-pressed="true"]').textContent, 'High');
  }
});

test('FreeAI has one lazy OpenCode section, independent search and complete nested dispatch IDs', () => {
  const host = element('div');
  let chosen;
  const menu = picker();
  const options = { providers: [provider], onSelect(value) { chosen = value; } };
  menu.render(host, options);
  const labels = () => host.querySelectorAll('.cvp-name').map(node => node.textContent);
  const [more, free] = host.querySelectorAll('.cvp-more');
  assert.equal(free.textContent, 'FreeAI');
  assert.equal(free.querySelector('.cvp-catalog-count').textContent, '13');
  assert.deepEqual(labels(), ['opencode/native']);
  more.click();
  assert.deepEqual(labels(), ['opencode/native', 'other/regular']);
  free.click();
  assert.equal(labels().filter(name => name === 'Auto Coding').length, 1);
  const search = host.querySelector('.cvp-model-search');
  search.value = 'missing';
  search.dispatchEvent(new Event('input'));
  assert.equal(host.querySelector('.cvp-empty').textContent, 'No matching models');
  search.value = 'ORG-10 CoDer';
  search.dispatchEvent(new Event('input'));
  assert.deepEqual(labels(), ['opencode/native', 'other/regular', 'Coder 10']);
  const enter = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter' });
  search.dispatchEvent(enter);
  assert.equal(enter.defaultPrevented, true);
  assert.deepEqual({ ...chosen }, { provider: provider.id, model: catalog[10].id, reasoningMode: '' });
  menu.render(host, options, { opening: true });
  assert.equal(search.value, '');
});

test('a prepared worker menu opens directly to the selected FreeAI model and its reasoning settings', () => {
  const menu = picker();
  const host = Object.assign(element('div'), { hidden: true, isConnected: true });
  let next;
  const model = { id: 'freeai/team/model:free', label: 'Team', reasoningModes: ['low', 'high'] };
  const options = {
    providers: [{ ...provider, models: [...catalog, model] }],
    selection: { provider: provider.id, model: model.id, reasoningMode: 'high' },
    onSelect(value) { next = value; },
  };
  assert.ok(menu.prepare(host, options));
  host.hidden = false;
  menu.render(host, options, { opening: true });
  assert.equal(host.querySelector('[data-current-section]').getAttribute('aria-expanded'), 'true');
  assert.equal(host.querySelector('.cvp-name').textContent, 'Team');
  assert.equal(host.querySelector('.cvp-mode[aria-pressed="true"]').textContent, 'High');
  host.querySelector('.cvp-mode').click();
  assert.deepEqual({ ...next }, { ...options.selection, reasoningMode: 'low' });
  menu.render(host, { ...options, onlyProvider: 'codex' }, { opening: true });
  assert.equal(host.querySelector('.cvp-provider'), undefined);
});
