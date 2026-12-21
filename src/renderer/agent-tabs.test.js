'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

function setup() {
  const elements = new Map();
  const document = {
    createElement: node,
    createElementNS: (_namespace, tag) => node(tag),
    getElementById: id => elements.get(id),
  };
  function node(tag) {
    const listeners = new Map();
    return {
      tag, children: [], dataset: {}, classList: { toggle() {} },
      get firstElementChild() { return this.children[0]; },
      setAttribute() {}, removeAttribute() {}, scrollIntoView() {}, hidePopover() {}, contains() { return false; },
      focus() { document.activeElement = this; },
      addEventListener(type, callback) { listeners.set(type, callback); },
      dispatch(type) { listeners.get(type)?.({ preventDefault() {}, stopPropagation() {} }); },
      before() {},
      remove() { this.parentElement?.children.splice(this.parentElement.children.indexOf(this), 1); },
      append(...children) { for (const child of children) this.insertBefore(child, null); },
      replaceChildren(...children) {
        for (const child of this.children) child.parentElement = null;
        this.children = [];
        this.append(...children);
      },
      insertBefore(child, before) {
        child.remove();
        this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
        child.parentElement = this;
      },
      querySelector(selector) { return this.children.find(child => child.tag === selector); },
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
    convokeTabUnderline: () => () => {},
    convokeTranscriptPagination: { pageSize: 20 },
    convokeWorkbench: { getTool: id => id === 'browser' ? browser : undefined, setDockedTools() {}, syncBrowserViewport() {} },
    matchMedia: () => ({}), addEventListener() {},
  };
  const sandbox = { window, document, ResizeObserver: class { observe() {} }, cancelAnimationFrame() {} };
  for (const script of ['./agent-question', './agent-tabs']) {
    vm.runInNewContext(fs.readFileSync(require.resolve(script), 'utf8'), sandbox);
  }
  const tabs = window.convokeAgentTabs;
  const rail = elements.get('agent-tabs');
  let choices;
  return {
    tabs,
    render: (conversation, state) => tabs.render({ conversation, state, onContextMenu(_id, _label, _button, _event, next) { choices = next; } }),
    openMenu(id = 'main') {
      rail.children.find(button => button.dataset.agentTab === id).dispatch('contextmenu');
      return new Map(choices.map(choice => [choice.label, choice]));
    },
    visible: () => rail.children.map(button => button.dataset.agentTab),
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
