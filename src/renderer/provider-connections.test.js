'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { setImmediate } = require('node:timers/promises');

const source = fs.readFileSync(require.resolve('./provider-connections'), 'utf8');

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.value = this.textContent = this.className = '';
    this.listeners = {};
    this.classList = { add() {}, toggle() {} };
  }
  append(...children) {
    for (const child of children) {
      this.children.push(child);
      child.parentElement = this;
    }
  }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  get childElementCount() { return this.children.length; }
  replaceWith(other) {
    other.parentElement = this.parentElement;
    this.parentElement.children[this.parentElement.children.indexOf(this)] = other;
  }
  reset() { for (const field of this.querySelectorAll('input')) field.value = field.defaultValue; }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  dispatch(name = 'click') {
    assert.ok(!this.disabled);
    this.listeners[name]({ preventDefault() {} });
  }
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatch('close'); }
  focus() {}
  scrollIntoView() {}
  *descendants() {
    for (const child of this.children) { yield child; yield* child.descendants(); }
  }
  querySelectorAll(selector) {
    return [...this.descendants()].filter(child => selector.split(', ').some(q =>
      q === child.tag || child.className.split(' ').includes(q.slice(1)) ||
      q === '[aria-pressed="true"]' && child.attributes['aria-pressed'] === 'true'));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  text(value) { return [...this.descendants()].find(node => node.textContent === value); }
}

function response(connected = true) {
  const provider = { kind:'opencode-cli', freeai:{ connected }, installed:true,
    models:[{ id:'other/model' }, ...(connected ? [{ id:'freeai/auto/coding:free' }] : [])] };
  return { provider, state:{ providers:[provider] } };
}

async function setup(overrides, preferred = 'freeai', providers = []) {
  const dialog = new Element('dialog');
  const window = {
    convoke:{
      providerOptions:async () => [{ kind:'opencode-cli', label:'OpenCode CLI', managed:true, freeaiTokenAvailable:true }],
      providerCliInstalled:async () => true,
      ...overrides,
    },
    convokePickers:{ providerIcon:() => 'brand-opencode', providerReady:row => row.installed, modelOptions:row => row.models },
  };
  vm.runInNewContext(source, {
    FormData: class {
      constructor(form) { return form.querySelectorAll('input, select').map(item => [item.name, item.value]); }
    },
    window, document:{
      getElementById:() => dialog,
      createElement:tag => new Element(tag),
      createElementNS:(_, tag) => new Element(tag),
      createDocumentFragment:() => new Element('fragment'),
    },
  });
  window.convokeProviderConnections.render({ providers });
  await window.convokeProviderConnections.open(preferred);
  await setImmediate();
  return dialog;
}

test('OpenAI reconnect targets the existing ID and shows one Disconnect for old same-key duplicates', async () => {
  const provider = { kind:'openai', id:'connection-one', label:'OpenAI API', installed:true, models:[{id:'gpt-6.2-sol'}] };
  const providers = [provider, { ...provider, id:'connection-two', duplicateOf:provider.id }];
  let request;
  const dialog = await setup({
    providerOptions:async () => [{kind:'openai', label:'OpenAI API', needsKey:true}],
    connectProvider:async payload => { request = { ...payload }; return { provider, state:{providers} }; },
  }, 'openai', providers);
  assert.equal(dialog.querySelectorAll('.cvpc-connection').length, 1);
  const target = dialog.querySelector('.cvpc-key-target');
  assert.equal(target.children[0].value, provider.id);
  target.value = target.children[0].value;
  const key = dialog.querySelector('.fields').querySelector('input');
  key.value = 'test-only';
  dialog.querySelector('form').dispatch('submit');
  await setImmediate();
  assert.deepEqual(request, {kind:'openai', connectionId:provider.id, apiKey:'test-only'});
  assert.equal(key.value, '');
  assert.ok(dialog.text('OpenAI API connected.'));
  assert.equal(dialog.querySelectorAll('button').filter(b => b.textContent === 'Disconnect').length, 1);
});

test('FreeAI is searchable under OpenCode, installs it once and disconnects only FreeAI', async () => {
  const calls = [];
  const dialog = await setup({
    providerCliInstalled:async () => false,
    installProviderCli:async ({ kind }) => calls.push(kind),
    connectProvider:async input => { calls.push({ ...input }); return response(input.freeai); },
  }, null);
  assert.deepEqual(dialog.querySelectorAll('.cvpc-option').map(row => row.dataset.kind), ['opencode-cli', 'freeai']);
  const search = dialog.querySelector('.cvpc-search');
  search.value = 'freeai.com';
  search.dispatch('input');
  assert.equal(dialog.querySelectorAll('.cvpc-option').length, 1);
  dialog.querySelector('.cvpc-child').dispatch();
  await setImmediate();
  dialog.text('Use saved token').dispatch();
  await setImmediate();
  assert.ok(dialog.text('1 model available'));
  dialog.text('Disconnect FreeAI').dispatch();
  await setImmediate();
  assert.deepEqual(calls, ['opencode-cli', { kind:'opencode-cli', freeai:true }, { kind:'opencode-cli', freeai:false }]);
  assert.ok(dialog.text('FreeAI disconnected.'));
});

test('browser sign-in shows the approval code until the matching connection replies', async () => {
  const login = Promise.withResolvers();
  const dialog = await setup({
    startFreeAiLogin:async () => ({ code:'TEST-CODE' }),
    finishFreeAiLogin:({ code }) => { assert.equal(code, 'TEST-CODE'); return login.promise; },
  });
  dialog.text('Connect in browser').dispatch();
  await setImmediate();
  assert.ok(dialog.text('TEST-CODE'));
  login.resolve(response());
  await setImmediate();
  assert.ok(dialog.text('Connected'));
  assert.ok(!dialog.text('TEST-CODE'));
});

test('closing during startup or cancelling during approval drops late browser responses', async () => {
  for (const closeEarly of [true, false]) {
    const start = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const cancelled = [];
    let waiting = false;
    const dialog = await setup({
      startFreeAiLogin:() => start.promise,
      finishFreeAiLogin:() => { waiting = true; return finish.promise; },
      cancelFreeAiLogin:async ({ code }) => cancelled.push(code),
    });
    dialog.text('Connect in browser').dispatch();
    if (closeEarly) {
      dialog.close();
      assert.deepEqual(cancelled, [undefined]);
    }
    start.resolve({ code:'TEST-CODE' });
    await setImmediate();
    if (!closeEarly) dialog.text('Cancel').dispatch();
    finish.resolve(response());
    await setImmediate();
    assert.deepEqual(cancelled, [closeEarly ? undefined : 'TEST-CODE']);
    assert.equal(waiting, !closeEarly);
    assert.ok(!dialog.text('Connected'));
    assert.ok(!dialog.text('TEST-CODE'));
  }
});

test('manual FreeAI credentials are masked, cleared and redacted on connection failure', async () => {
  let page;
  let request;
  const dialog = await setup({
    openExternal:async ({ url }) => { page = url; },
    connectProvider:async input => { request = { ...input }; throw new Error('Invalid token ' + input.apiKey); },
  });
  dialog.text('Create token ↗').dispatch();
  assert.equal(page, 'https://www.freeai.com/settings/api');
  const input = dialog.querySelector('.fields').querySelector('input');
  assert.equal(input.type, 'password');
  input.value = '  example-only  ';
  dialog.querySelector('form').dispatch('submit');
  await setImmediate();
  assert.equal(input.value, '');
  assert.deepEqual(request, { kind:'opencode-cli', freeai:true, apiKey:'example-only' });
  assert.ok(dialog.text('Invalid token [redacted]'));
});

test('another connected OpenCode model cannot make a failed FreeAI request look successful', async () => {
  const result = response();
  result.provider.models = [{ id:'other/model' }];
  result.provider.freeai.message = 'FreeAI needs a new token.';
  const dialog = await setup({ connectProvider:async () => result });
  dialog.text('Use saved token').dispatch();
  await setImmediate();
  assert.ok(dialog.text('Needs attention'));
  assert.ok(dialog.text('FreeAI needs a new token.'));
  assert.ok(!dialog.querySelector('.cvpc-child').text('Connected'));
  assert.ok(!dialog.querySelector('.cvpc-form').text('Connected'));
  assert.ok(dialog.text('Disconnect FreeAI'));
});
