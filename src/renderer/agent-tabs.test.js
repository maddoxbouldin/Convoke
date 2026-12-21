'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const test = require('node:test');
const vm = require('node:vm');

function setup() {
  const elements = new Map();
  const documentListeners = new Map();
  const timers = new Map();
  let timerId = 0;
  const document = {
    createElement: node,
    createElementNS: (_namespace, tag) => node(tag),
    getElementById: id => elements.get(id),
    addEventListener: (type, callback) => documentListeners.set(type, callback),
  };
  function node(tag) {
    const listeners = new Map();
    const attributes = new Map();
    let text = '';
    return {
      tag, children: [], dataset: {}, classList: { toggle() {} },
      value: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0,
      get textContent() { return text + this.children.map(child => child.textContent).join(''); },
      set textContent(value) { this.replaceChildren(); text = value; },
      get firstElementChild() { return this.children[0]; },
      setAttribute(name, value) { attributes.set(name, value); },
      getAttribute(name) { return attributes.get(name); },
      removeAttribute(name) { attributes.delete(name); },
      scrollIntoView() {}, hidePopover() {}, contains() { return false; },
      setSelectionRange() {},
      focus() { document.activeElement = this; },
      addEventListener(type, callback) { listeners.set(type, callback); },
      dispatch(type) { listeners.get(type)?.({ preventDefault() {}, stopPropagation() {} }); },
      before() {},
      remove() { this.parentElement?.children.splice(this.parentElement.children.indexOf(this), 1); },
      append(...children) { for (const child of children) this.insertBefore(child, null); },
      replaceChildren(...children) {
        for (const child of this.children) child.parentElement = null;
        this.children = [];
        text = '';
        this.append(...children);
      },
      insertBefore(child, before) {
        if (typeof child === 'string') child = { textContent: child, remove() {} };
        child.remove();
        this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
        child.parentElement = this;
      },
      querySelector(selector) {
        return this.children.find(child => child.tag === selector ||
          selector.startsWith('.') && child.className?.split(' ').includes(selector.slice(1))) ??
          this.children.map(child => child.querySelector?.(selector)).find(Boolean);
      },
      querySelectorAll(selector) { return this.children.filter(child => child.tag === selector); },
    };
  }
  for (const id of ['agent-tabs', 'agent-turn-workers', 'agent-turn-workers-menu', 'chat-panes', 'chat-deck',
    'chat-drop-zones', 'chat-pane-storage', 'main-conversation', 'chat-layout-status']) elements.set(id, node('div'));
  elements.get('agent-turn-workers').append(node('span'));
  node('div').append(elements.get('chat-drop-zones'));
  for (let index = 0; index < 3; index++) {
    const pane = node('.chat-pane');
    pane.append(node('.chat-pane-content'), node('.chat-pane-title'), node('.chat-pane-close'));
    elements.get('chat-panes').append(pane);
  }
  const browser = { label: 'Browser', panel: node('section'), icon: () => node('svg') };
  const window = {
    convokeComposerError: error => text => { error.hidden = !text; error.textContent = text; },
    convokeTabUnderline: () => () => {},
    convokeTranscriptPagination: { pageSize: 20, create: () => ({ jumpToBottom() {}, sync() {} }) },
    convokeStreamUpdates: { sameSnapshotValue: isDeepStrictEqual },
    convokeMessageActions: {
      user: ({ message }) => Object.assign(node('article'), { textContent: message.text }),
      assistant: () => node('div'),
    },
    convokeResponseStatus: { inlineLabel: () => '' },
    convokeResponseActivity: {
      metadata: () => null,
      render: ({ text }) => ({ activity: Object.assign(node('div'), { textContent: text }), leadingSteers: [] }),
    },
    ConvokeChecklist: { render: () => null },
    convokeWorkbench: { getTool: id => id === 'browser' ? browser : undefined, setDockedTools() {}, syncBrowserViewport() {} },
    matchMedia: () => ({}), addEventListener() {},
  };
  const sandbox = { window, document, crypto: require('node:crypto'), ResizeObserver: class { observe() {} }, cancelAnimationFrame() {},
    setTimeout(callback, delay) {
      const id = ++timerId;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout: id => timers.delete(id),
  };
  for (const script of ['./agent-question', './agent-tabs']) {
    vm.runInNewContext(fs.readFileSync(require.resolve(script), 'utf8'), sandbox);
  }
  const tabs = window.convokeAgentTabs;
  const rail = elements.get('agent-tabs');
  let choices;
  return {
    tabs,
    render: (conversation, state, context) => tabs.render({ conversation, state, checklistFor() {},
      updateComposerAction(button, { disabled }) { button.disabled = disabled; }, ...context,
      onContextMenu(_id, _label, _button, _event, next) { choices = next; } }),
    openMenu(id = 'main') {
      rail.children.find(button => button.dataset.agentTab === id).dispatch('contextmenu');
      return new Map(choices.map(choice => [choice.label, choice]));
    },
    visible: () => rail.children.map(button => button.dataset.agentTab),
    status: id => rail.children.find(button => button.dataset.agentTab === id)?.dataset.status,
    pane: () => elements.get('chat-panes').querySelector('.agent-conversation'),
    runTimer(delay) {
      const [id, timer] = [...timers.entries()].find(([, timer]) => timer.delay === delay) ?? [];
      if (!timer) return false;
      timers.delete(id);
      timer.callback();
      return true;
    },
    setHidden(hidden) {
      document.hidden = hidden;
      documentListeners.get('visibilitychange')?.();
    },
  };
}

const command = 'Close finished tabs';
const worker = (id, status) => ({ id, label: id, role: 'worker', status });

test('close finished tabs retains active workers, unanswered prompts, approvals, queued follow-ups, and tools', () => {
  const { tabs, render, openMenu, visible } = setup();
  const conversation = {
    id: 'chat',
    settings: { workers: [worker('idle', 'ready')] },
    runs: [{ id: 'parent', status: 'running',
      pendingQuestion: { prompt: 'Continue?', askedByAgentId: 'asker', answerPending: true },
      agents: [worker('done', 'completed'), worker('failed', 'failed'), worker('stopped', 'cancelled'),
        worker('active', 'running'), worker('queued', 'queued'), worker('planning', 'planning'),
        worker('approval', 'completed'), worker('asker', 'completed')],
      nativeWorkers: [worker('native-finished', 'completed'), worker('native-active', 'running')],
    }],
    agentChats: [
      { id: 'follow-up', runs: [{ status: 'completed' }], queuedMessages: [{ id: 'next' }] },
      { id: 'question', runs: [{ status: 'waiting_for_input' }] },
      { id: 'retry', runs: [{ status: 'failed', usageLimit: { autoContinue: true } }] },
    ],
  };
  render(conversation, { pendingApprovals: [{ conversationId: 'chat', agentId: 'approval' },
    { conversationId: 'other', agentId: 'done' }] });
  tabs.dockTool('browser', { pane: 1 });
  const before = visible();
  const close = openMenu('done').get(command);
  assert.equal(close.disabled, false);
  close.run();
  assert.deepEqual(visible(), before.filter(id => !['done', 'failed', 'stopped', 'codex/native-finished'].includes(id)));
  assert.equal(tabs.selectedAgent('chat'), 'tool/browser');
  const remaining = openMenu();
  assert.equal(remaining.get(command).disabled, true);
  remaining.get('Reopen closed tabs').run();
  assert.deepEqual([...visible()].sort(), [...before].sort());
});

test('close finished tabs rechecks whether agents resumed work while the menu was open', () => {
  const { render, openMenu, visible } = setup();
  const conversation = { id: 'chat', runs: [{ status: 'running', agents: [worker('resumed', 'completed'),
    worker('completed', 'running')] }] };
  render(conversation);
  const close = openMenu().get(command);
  assert.equal(close.disabled, false);
  conversation.runs[0].agents = [worker('resumed', 'running'), worker('completed', 'completed')];
  render(conversation);
  close.run();
  assert.deepEqual(visible(), ['main', 'resumed']);
});

const nativeWorkerId = 'worker-id';
const nativeTabId = 'codex/' + nativeWorkerId;
const assistant = (id, text) => ({ id, role: 'assistant', text });
const flush = () => new Promise(resolve => setImmediate(resolve));

function nativeConversation(extra) {
  return {
    id: 'chat',
    messages: [assistant('parent-answer', 'Parent answer')],
    runs: [{ id: 'main-turn', status: 'completed', nativeWorkers: [
      { id: nativeWorkerId, label: 'Beauvoir', status: 'completed', updatedAt: '2026-12-04T16:00:00.000Z' },
    ] }],
    ...extra,
  };
}

test('a visible native Codex worker refreshes its own transcript and status while running', async () => {
  const { tabs, render, pane, status, visible, runTimer, setHidden } = setup();
  let history = { status: 'running', messages: [assistant('one', 'Child draft')] };
  const requests = [];
  const conversation = nativeConversation({ agentChats: [{ id: nativeTabId, nativeWorkerId, label: 'Beauvoir',
    runs: [], messages: [assistant('lane-old-answer', 'Old direct reply')] }] });
  render(conversation, {}, {
    readCodexWorker(id) { requests.push(id); return history; },
    sendCodexWorkerMessage() {},
  });
  assert.deepEqual(visible(), ['main', nativeTabId]);
  tabs.openAgent(nativeTabId);
  assert.equal(pane().querySelector('textarea').getAttribute('aria-label'), 'Message Beauvoir');
  await flush();
  assert.equal(status(nativeTabId), 'running');
  assert.equal(pane().querySelector('.native-worker-progress').textContent, 'Responding…');
  assert.match(pane().textContent, /Child draft/);
  assert.doesNotMatch(pane().textContent, /Parent answer|Old direct reply/);

  history = { status: 'completed', messages: [assistant('one', 'Child final answer')] };
  assert.equal(runTimer(1000), true);
  await flush();
  assert.equal(status(nativeTabId), 'completed');
  assert.equal(pane().querySelector('.native-worker-progress').hidden, true);
  assert.match(pane().textContent, /Child final answer/);
  assert.doesNotMatch(pane().textContent, /Child draft/);
  setHidden(true);
  assert.equal(runTimer(5000), false);
  assert.deepEqual(requests, [nativeWorkerId, nativeWorkerId]);
  setHidden(false);
  await flush();
  assert.deepEqual(requests, [nativeWorkerId, nativeWorkerId, nativeWorkerId]);
  tabs.openAgent('main');
  assert.equal(runTimer(5000), false);
});

test('native Codex sends use the child ID, reconcile the receipt, and retain failed drafts', async () => {
  const { tabs, render, pane, status } = setup();
  const sends = [];
  let resolveSend;
  let rejectSend;
  let history = { status: 'completed', messages: [] };
  render(nativeConversation(), {}, {
    readCodexWorker: () => history,
    sendCodexWorkerMessage(id, text) {
      sends.push([id, text]);
      return new Promise((resolve, reject) => { resolveSend = resolve; rejectSend = reject; });
    },
  });
  tabs.openAgent(nativeTabId);
  await flush();
  const input = pane().querySelector('textarea');
  const form = pane().querySelector('form');
  input.value = '  Follow up with me  ';
  input.dispatch('input');
  form.dispatch('submit');
  assert.equal(status(nativeTabId), 'running');
  assert.deepEqual(sends, [[nativeWorkerId, 'Follow up with me']]);
  assert.equal(input.readOnly, true);
  assert.equal(pane().querySelector('.native-worker-progress').textContent, 'Sending message…');

  const receipt = { id: 'sent-1', text: 'Follow up with me', createdAt: '2026-12-04T16:01:00.000Z', status: 'running' };
  history = { status: 'running', messages: [{ ...receipt, role: 'user' }] };
  resolveSend(receipt);
  await flush();
  assert.equal(input.value, '');
  assert.equal(input.readOnly, false);
  assert.equal(pane().textContent.match(/Follow up with me/g)?.length, 1);
  assert.equal(pane().querySelector('.native-worker-progress').textContent, 'Thinking…');

  input.value = 'Keep my draft';
  input.dispatch('input');
  form.dispatch('submit');
  rejectSend(new Error('The worker is unavailable.'));
  await flush();
  assert.equal(input.value, 'Keep my draft');
  assert.equal(input.readOnly, false);
  assert.match(pane().querySelector('.error-banner').textContent, /The worker is unavailable/);
  assert.doesNotMatch(pane().querySelector('.agent-conversation-messages').textContent, /Keep my draft/);
});
