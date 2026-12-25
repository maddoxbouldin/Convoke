'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const test = require('node:test');
const vm = require('node:vm');
const { insertTranscript } = require('./dictation');
const { summarize } = require('./token-totals');

test('pending steers stay at the latest dispatch boundary while other messages remain below the turn', () => {
  const window = { convokeMessageActions: { crossChatSender: () => false } };
  vm.runInNewContext(fs.readFileSync(require.resolve('./follow-up-queue'), 'utf8'), { window });
  const { timelineSteers, anchorPendingSteers } = window.convokeFollowUpQueue;
  const lane = { queuedMessages: [{ id: 'a', sending: true, text: 'now', createdAt: 'old' },
    { id: 'b', sending: true }, { id: 'c', steerDeferred: true }] };
  const run = { id: 'run', status: 'running', events: [
    { type: 'user_steer_pending', messageId: 'a', at: 'first' },
    { type: 'user_steer_pending', messageId: 'c' },
    { type: 'user_steer_pending', messageId: 'a', at: 'second' },
    { type: 'assistant_commentary_delta', text: 'Next' },
  ] };
  const { byRun, pending } = timelineSteers(lane);
  const tail = anchorPendingSteers(run, byRun, pending);
  assert.deepEqual([...tail.keys()], ['b', 'c']);
  assert.equal(pending.size, 3);
  assert.equal(byRun.get(run.id).length, 1);
  assert.equal(byRun.get(run.id)[0].createdAt, 'second');
  assert.equal(byRun.get(run.id)[0].deliveryStatus, 'Steering…');
  const child = timelineSteers(lane, [], 'chat', 'worker');
  anchorPendingSteers(run, child.byRun, child.pending);
  assert.deepEqual({ ...child.byRun.get(run.id)[0].cancelTarget },
    { id: 'chat', agentId: 'worker', messageId: 'a', cancelSteer: true });
  lane.queuedMessages[0].steerSubmitted = true;
  const sent = timelineSteers(lane, [], 'chat');
  anchorPendingSteers(run, sent.byRun, sent.pending);
  assert.equal(sent.byRun.get(run.id)[0].cancelTarget, undefined);
  assert.equal(sent.byRun.get(run.id)[0].deliveryStatus, 'Awaiting confirmation…');
  lane.messages = [{ id: 'a', runId: run.id, followUpMode: 'steer' }];
  const accepted = timelineSteers(lane);
  anchorPendingSteers(run, accepted.byRun, accepted.pending);
  assert.equal(accepted.byRun.get(run.id).length, 1);
  assert.equal(accepted.byRun.get(run.id)[0].deliveryStatus, undefined);
});

function setup() {
  const elements = new Map();
  const documentListeners = new Map();
  const timers = new Map();
  const savedDrafts = [];
  const dictationFinishes = [];
  const activities = [];
  const assistantActions = [];
  const liveWork = [];
  let timerId = 0;
  let followUpMode = 'steer';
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
      tag, children: [], dataset: {}, classList: { add() {}, toggle() {} },
      value: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0,
      selectionStart: 0, selectionEnd: 0, selectionDirection: 'none',
      get textContent() { return text + this.children.map(child => child.textContent).join(''); },
      set textContent(value) { this.replaceChildren(); text = value; },
      get firstElementChild() { return this.children[0]; },
      get form() { return this.closest('form'); },
      setAttribute(name, value) { attributes.set(name, value); },
      getAttribute(name) { return attributes.get(name); },
      removeAttribute(name) { attributes.delete(name); },
      scrollIntoView() {}, hidePopover() {}, contains() { return false; },
      matches(selector) { return this.tag === selector || selector.startsWith('.') && this.className?.split(' ').includes(selector.slice(1)); },
      closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector); },
      setSelectionRange(start, end, direction = 'none') {
        this.selectionStart = start;
        this.selectionEnd = end;
        this.selectionDirection = direction;
      },
      setRangeText(value, start, end) {
        this.value = this.value.slice(0, start) + value + this.value.slice(end);
        this.setSelectionRange(start + value.length, start + value.length);
      },
      focus() { document.activeElement = this; },
      addEventListener(type, callback) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(callback);
      },
      removeEventListener(type, callback) { listeners.get(type)?.delete(callback); },
      dispatchEvent(event) { for (const callback of listeners.get(event.type) ?? []) callback(event); },
      dispatch(type, extra) {
        this.dispatchEvent({ type, currentTarget: this, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra });
      },
      click() { this.dispatch('click'); },
      before(...children) { for (const child of children) this.parentElement?.insertBefore(child, this); },
      after(...children) {
        const next = this.parentElement?.children[this.parentElement.children.indexOf(this) + 1];
        for (const child of children) this.parentElement?.insertBefore(child, next);
      },
      remove() {
        this.parentElement?.children.splice(this.parentElement.children.indexOf(this), 1);
        this.parentElement = null;
      },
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
    convoke: {
      async saveComposerDraft(draft) { savedDrafts.push({ ...draft }); },
      async beginAttachment() { return { id: 'attachment-1' }; },
      async finishAttachment({ id }) { return { id, name: 'notes.txt', mime: 'text/plain' }; },
    },
    convokeComposerError: error => text => { error.hidden = !text; error.textContent = text; },
    convokeTabUnderline: () => () => {},
    convokeTranscriptPagination: { pageSize: 20, create: () => ({
      jumpToBottom() {}, sync() {}, cancel() {}, replace(container, nodes) { container.replaceChildren(...nodes); },
    }) },
    convokeStreamUpdates: { sameSnapshotValue: isDeepStrictEqual },
    convokeMessageActions: {
      user: ({ message }) => Object.assign(node('article'), { textContent: message.text }),
      assistant: options => { assistantActions.push(options); return node('div'); },
      timestamp: () => null,
      crossChatSender: () => null,
    },
    convokeResponseStatus: { inlineLabel: () => '', label: (_run, _agentId, status) => status },
    convokeResponseActivity: {
      completedAnswer: (_run, _agentId, text) => text,
      metadata: () => null,
      render(options) {
        activities.push(options);
        return { activity: Object.assign(node('div'), { textContent: options.text }), leadingSteers: [] };
      },
    },
    convokeConversationWork: {
      create: () => ({}),
      renderLive(record) { liveWork.push(record); return node('div'); },
    },
    convokeSlashCommands: { attach: () => ({ dismiss() {}, refresh() {} }) },
    convokeSuggestions: { update() {} },
    convokeAppShortcuts: {
      composerShortcut: (event, busy) => event.key === 'Enter' && (busy && event.ctrlKey
        ? followUpMode === 'queue' ? 'steer' : 'queue' : followUpMode),
    },
    convokeDictation: {
      insertTranscript,
      attach({ button, key, onState, onTranscript }) {
        let recording = false;
        const start = () => {
          recording = true;
          onState('recording');
        };
        button.addEventListener('click', start);
        return {
          get busy() { return recording; },
          get recording() { return recording; },
          refresh() {},
          dispose() { button.removeEventListener('click', start); },
          async finish({ append }) {
            dictationFinishes.push({ key: key(), append });
            recording = false;
            onTranscript('Dictated follow-up', key());
            onState('idle');
          },
        };
      },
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
  for (const script of ['./agent-question', './attachments', './composer-history', './follow-up-queue', './agent-tabs']) {
    vm.runInNewContext(fs.readFileSync(require.resolve(script), 'utf8'), sandbox);
  }
  const tabs = window.convokeAgentTabs;
  const rail = elements.get('agent-tabs');
  let choices;
  return {
    tabs, savedDrafts, dictationFinishes, activities, assistantActions, liveWork,
    setFollowUpMode: mode => { followUpMode = mode; },
    render: (conversation, state, context) => tabs.render({ conversation, state, checklistFor() {},
      describeAgentModel() { return ''; }, providerIcon: () => node('svg'),
      getFollowUpMode: () => followUpMode,
      composerSendLabel: busy => busy ? followUpMode === 'queue' ? 'Queue follow-up' : 'Steer current response' : 'Send message',
      updateComposerAction(button, { disabled, label, stopTurn }) {
        button.disabled = disabled;
        button.type = stopTurn ? 'button' : 'submit';
        button.setAttribute('aria-label', label);
      }, ...context,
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

test('redispatch preserves each managed worker assignment, report, activity, steer, and usage', () => {
  const { tabs, render, pane, activities, assistantActions, liveWork } = setup();
  const at = seconds => new Date(Date.UTC(2026, 11, 4, 16, 0, seconds)).toISOString();
  const event = (type, seconds, fields) => ({ type, agentId: 'reader', at: at(seconds), ...fields });
  const assignment = (seconds, text) => event('agent_assignment', seconds, { senderAgentId: 'lead', text });
  const steer = (id, seconds) => ({ id, role: 'user', sourceRunId: 'managed-turn', followUpMode: 'steer', text: id, createdAt: at(seconds) });
  const run = { id: 'managed-turn', status: 'running', createdAt: at(0) };
  const agent = { ...worker('reader', 'completed'), text: 'First report', usage: { totalTokens: 50 } };
  const firstEvents = [assignment(1, 'First assignment'), event('provider_call_started', 2, { callId: 'first' }),
    event('user_steered', 3, { messageId: 'first-steer' }),
    event('command_activity', 4, { callId: 'first', command: 'Get-Location' }),
    event('provider_call_finished', 5, { callId: 'first', usage: { totalTokens: 50 } })];
  const forks = [];
  function show(events, agent, messages) {
    render({ id: 'chat', runs: [{ ...run, events, agents: [agent] }], agentChats: [{ id: 'reader', messages }] }, {},
      { onFork: (...args) => forks.push(args) });
  }
  const firstSteer = steer('first-steer', 3);
  show(firstEvents, agent, [firstSteer]);
  tabs.openAgent('reader');
  const transcript = () => pane().querySelector('.agent-conversation-messages').children;
  assert.deepEqual(transcript().map(row => row.textContent.includes('First assignment')), [true, false]);
  const firstKey = activities.at(-1).key;

  const resumed = [...firstEvents, event('agent_report', 6, { text: 'First report' }), assignment(7, 'Second assignment'),
    event('provider_call_started', 8, { callId: 'second' })];
  show(resumed, { ...agent, status: 'running', text: '' }, [firstSteer]);
  const starting = activities.at(-1);
  assert.equal(summarize(starting.run, starting.agentId, starting.live, starting.text), null);
  assert.equal(liveWork.at(-1).run.createdAt, at(7));
  assert.deepEqual(Array.from(liveWork.at(-1).run.events, event => event.type), ['agent_assignment', 'provider_call_started']);

  const nextEvents = [...resumed, event('user_steered', 9, { messageId: 'second-steer' }),
    event('command_activity', 10, { callId: 'second', command: 'Get-Date' }),
    event('usage', 11, { callId: 'second', usage: { totalTokens: 60, outputTokens: 10 } })];
  // Its receipt identifies the second dispatch even though the steer was composed earlier.
  const steers = [firstSteer, steer('second-steer', 4)];
  show(nextEvents, { ...agent, status: 'running', text: 'Second draft', usage: { totalTokens: 110 } }, steers);
  assert.deepEqual(transcript().map(row => row.dataset.runId), ['managed-turn', 'managed-turn', 'managed-turn', 'managed-turn']);
  assert.deepEqual(transcript().map(row => row.dataset.eventType), ['agent_assignment', undefined, 'agent_assignment', undefined]);
  for (const [index, text] of ['First assignment', 'First report', 'Second assignment', 'Second draft'].entries()) {
    assert.ok(transcript()[index].textContent.includes(text));
  }
  const [first, second] = activities.slice(-2);
  assert.equal(first.key, firstKey);
  assert.notEqual(first.key, second.key);
  assert.equal(first.live, false);
  assert.equal(second.live, true);
  assert.deepEqual([first, second].map(frame => frame.run.events.find(event => event.type === 'command_activity').command),
    ['Get-Location', 'Get-Date']);
  assert.deepEqual([first, second].map(frame => Array.from(frame.steers, steer => steer.id)), [['first-steer'], ['second-steer']]);
  assert.deepEqual([first, second].map(frame => summarize(frame.run, frame.agentId, frame.live, frame.text).main), [50, 60]);
  assert.equal(assistantActions.at(-1).onFork, null);

  show([...nextEvents, event('provider_call_finished', 12, { callId: 'second', usage: { totalTokens: 70 } })],
    { ...agent, text: 'Second report', usage: { totalTokens: 120 } }, steers);
  assert.deepEqual(activities.slice(-2).map(frame => summarize(frame.run, frame.agentId, frame.live, frame.text).main), [50, 70]);
  const [previousActions, currentActions] = assistantActions.slice(-2);
  assert.equal(previousActions.text, 'First report');
  assert.equal(currentActions.text, 'Second report');
  assert.notEqual(previousActions.key, currentActions.key);
  currentActions.onFork();
  assert.deepEqual(forks, [['reader', undefined, 'managed-turn']]);
});

const nativeWorkerId = '0193a4cd-3c3a-7064-9011-26bc7bba2912';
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

test('the child model button opens the picker with its saved selection and leaves the draft intact', async () => {
  const { tabs, render, pane } = setup();
  let picked;
  const selection = { provider: 'codex', model: 'worker-model', reasoningMode: 'high' };
  const conversation = nativeConversation({ settings: { workerModels: { [nativeTabId]: selection } } });
  render(conversation, {}, { readCodexWorker: () => ({ messages: [] }),
    openWorkerModel: (_button, _menu, id, model) => { picked = { id, model: { ...model } }; } });
  tabs.openAgent(nativeTabId);
  await flush();
  const input = pane().querySelector('textarea');
  input.value = 'Unsent';
  const button = pane().querySelector('.agent-composer-model');
  assert.equal(button.type, 'button');
  button.dispatch('click');
  assert.equal(picked.id, nativeTabId);
  assert.deepEqual(picked.model, { ...selection, id: nativeTabId, serviceTier: undefined });
  assert.equal(input.value, 'Unsent');
});

test('a visible native Codex worker refreshes its own transcript and status while running', async () => {
  const { tabs, render, pane, status, visible, runTimer, setHidden } = setup();
  let history = { status: 'running', messages: [assistant('one', 'Child draft')] };
  const requests = [];
  const conversation = nativeConversation({ agentChats: [{ id: nativeTabId, nativeWorkerId, label: 'Beauvoir',
    runs: [], messages: [assistant('lane-old-answer', 'Old direct reply')] }] });
  render(conversation, {}, {
    readCodexWorker(id) { requests.push(id); return history; },
    onSend() {},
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

test('native Codex sends reconcile the child message and restore a failed draft with its attachment', async () => {
  const { tabs, render, pane, status, savedDrafts } = setup();
  const sends = [];
  let resolveSend;
  let rejectSend;
  let history = { status: 'completed', messages: [] };
  const conversation = nativeConversation();
  const context = {
    readCodexWorker: () => history,
    onSend(id, text, attachmentIds, mode, messageId, draft, reply) {
      sends.push({ id, text, attachmentIds: Array.from(attachmentIds), mode, messageId, draft, reply });
      return new Promise((resolve, reject) => { resolveSend = resolve; rejectSend = reject; });
    },
  };
  render(conversation, {}, context);
  tabs.openAgent(nativeTabId);
  await flush();
  const input = pane().querySelector('textarea');
  const form = pane().querySelector('form');
  input.value = '  Follow up with me  ';
  input.dispatch('input');
  form.dispatch('submit');
  await flush();
  assert.equal(status(nativeTabId), 'running');
  assert.equal(status('main'), 'completed');
  assert.equal(sends.length, 1);
  const { messageId, ...first } = sends[0];
  assert.ok(messageId);
  assert.deepEqual(first, { id: nativeTabId, text: 'Follow up with me', attachmentIds: [], mode: 'steer', draft: '  Follow up with me  ', reply: undefined });
  assert.equal(input.value, '');
  assert.equal(input.readOnly, false);
  assert.equal(pane().querySelector('.native-worker-progress').textContent, 'Sending message…');

  const receipt = { id: messageId, text: 'Follow up with me', createdAt: '2026-12-04T16:01:00.000Z', status: 'running' };
  history = { status: 'running', messages: [{ ...receipt, role: 'user' }] };
  resolveSend({});
  await flush();
  assert.equal(input.value, '');
  assert.equal(pane().textContent.match(/Follow up with me/g)?.length, 1);
  assert.equal(pane().querySelector('.native-worker-progress').textContent, 'Thinking…');

  const attach = pane().querySelector('.add-attachment');
  const picker = pane().querySelector('input');
  assert.equal(attach.getAttribute('aria-label'), 'Add files');
  let pickerOpened = false;
  picker.addEventListener('click', () => { pickerOpened = true; });
  attach.click();
  assert.equal(pickerOpened, true);
  picker.files = [{ name: 'notes.txt', size: 0 }];
  picker.dispatch('change');
  await flush();
  assert.equal(pane().querySelector('.attachment-name').textContent, 'notes.txt');

  input.value = 'Keep my draft';
  input.dispatch('input');
  form.dispatch('submit');
  await flush();
  assert.equal(sends.length, 2);
  assert.equal(sends[1].id, nativeTabId);
  assert.deepEqual(sends[1].attachmentIds, ['attachment-1']);
  rejectSend(new Error('The worker is unavailable.'));
  await flush();
  assert.equal(input.value, 'Keep my draft');
  assert.equal(input.readOnly, false);
  assert.equal(pane().querySelector('.attachment-name').textContent, 'notes.txt');
  assert.match(pane().querySelector('.error-banner').textContent, /The worker is unavailable/);
  assert.doesNotMatch(pane().querySelector('.agent-conversation-messages').textContent, /Keep my draft/);
  assert.deepEqual(savedDrafts.at(-1), { conversationId: 'chat', agentId: nativeTabId, text: 'Keep my draft' });
  render({ id: 'other-chat' });
  assert.equal(pane(), undefined);
  render(conversation, {}, context);
  await flush();
  assert.equal(pane().querySelector('textarea').value, 'Keep my draft');
  assert.equal(pane().querySelector('.attachment-name').textContent, 'notes.txt');
});

test('a new model on a running child queues the next prompt instead of steering the old model', async () => {
  const { tabs, render, pane, setFollowUpMode } = setup();
  const sends = [];
  const conversation = nativeConversation({ settings: { workerModels: {
    [nativeTabId]: { provider: 'codex', model: 'new-model', reasoningMode: 'high' },
  } } });
  conversation.runs[0].nativeWorkers[0].model = 'old-model';
  setFollowUpMode('steer');
  render(conversation, {}, {
    describeAgentModel: selection => selection.model,
    readCodexWorker: () => ({ status: 'running', messages: [] }),
    onSend(id, text, files, mode) { sends.push({ id, text, mode }); return { followUpResult: { mode } }; },
  });
  tabs.openAgent(nativeTabId);
  await flush();
  assert.equal(pane().querySelector('.agent-composer-model-name').textContent, 'Next turn · new-model');
  const input = pane().querySelector('textarea');
  input.value = 'Continue here';
  input.dispatch('input');
  pane().querySelector('form').dispatch('submit');
  await flush();
  assert.deepEqual(sends, [{ id: nativeTabId, text: 'Continue here', mode: 'queue' }]);
});

test('a running native Codex child queues dictation and can steer with the alternate send shortcut', async () => {
  const { tabs, render, pane, setFollowUpMode, dictationFinishes } = setup();
  const sends = [];
  const conversation = nativeConversation();
  const context = {
    readCodexWorker: () => ({ status: 'running', messages: [] }),
    onSend(id, text, _attachments, mode, messageId) {
      sends.push({ id, text, mode, messageId });
      if (mode === 'queue') {
        conversation.agentChats = [{ id: nativeTabId, nativeWorkerId, label: 'Beauvoir', runs: [],
          queuedMessages: [{ id: messageId, text }] }];
        render(conversation, {}, context);
      }
      return { followUpResult: { mode } };
    },
  };
  setFollowUpMode('queue');
  render(conversation, {}, context);
  tabs.openAgent(nativeTabId);
  await flush();
  const input = pane().querySelector('textarea');
  const form = pane().querySelector('form');
  const mic = pane().querySelector('.dictation-button');
  assert.equal(input.placeholder, 'Queue a follow-up…');
  assert.equal(mic.hidden, false);
  assert.equal(mic.disabled, false);
  mic.click();
  form.dispatch('submit');
  await flush();
  assert.equal(sends.length, 1);
  assert.deepEqual(dictationFinishes, [{ key: JSON.stringify(['chat', nativeTabId]), append: true }]);
  assert.deepEqual(sends.map(({ id, text, mode }) => [id, text, mode]), [[nativeTabId, 'Dictated follow-up', 'queue']]);
  assert.equal(pane().querySelector('.composer-queue-text').textContent, 'Dictated follow-up');
  assert.doesNotMatch(pane().querySelector('.agent-conversation-messages').textContent, /Dictated follow-up/);

  input.value = 'Steer the child now';
  input.dispatch('input');
  input.dispatch('keydown', { key: 'Enter', ctrlKey: true });
  await flush();
  assert.deepEqual(sends.map(({ id, text, mode }) => [id, text, mode]), [
    [nativeTabId, 'Dictated follow-up', 'queue'],
    [nativeTabId, 'Steer the child now', 'steer'],
  ]);
});
