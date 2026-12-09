'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { sameSnapshotValue } = require('./stream-updates');

function element(tagName) {
  const listeners = new Map();
  const attributes = new Map();
  return {
    tagName, isConnected: true, className: '', textContent: '', value: '', dataset: {}, children: [],
    classList: { add() {}, contains() { return false; } },
    setAttribute(name, value) { attributes.set(name, value); },
    getAttribute(name) { return attributes.get(name); },
    addEventListener(type, callback) { listeners.set(type, callback); },
    dispatch(type) { return listeners.get(type)?.({ preventDefault() {} }); },
    expand() { this.open = true; listeners.get('toggle')?.(); },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    focus() {},
    get childElementCount() { return this.children.length; },
    get firstElementChild() { return this.children[0]; },
  };
}

const window = {
  convokeStreamingText: { forTurn: () => (_key, markup) => markup },
  convokeMessageActions: { user: ({ message }) => Object.assign(element(), { textContent: message.text }) },
};
vm.runInNewContext(fs.readFileSync(require.resolve('./response-activity'), 'utf8'), {
  window, document: { createElement: element, createElementNS: element },
});
vm.runInNewContext(fs.readFileSync(require.resolve('./agent-question'), 'utf8'), {
  window, document: { createElement: element, body: {} },
});

function labels(node) {
  return [node.textContent, ...node.children.flatMap(labels)].filter(Boolean);
}

const startedAt = '2026-10-08T13:00:00.000Z';
const steeredAt = '2026-10-08T13:00:01.000Z';
const finishedAt = '2026-10-08T13:00:02.000Z';
const command = { type: 'command_activity', agentId: 'lead', callId: 'call', commandId: 'command',
  at: startedAt, status: 'running', command: 'Get-Location' };
const run = { status: 'running', createdAt: startedAt, agents: [{ id: 'lead', status: 'running' }], events: [command] };
const steer = { id: 'steer', role: 'user', text: 'Check the other folder too.', createdAt: steeredAt };
const formatMarkup = text => Object.assign(element(), { textContent: text });

test('keeps the same transcript rows through equivalent workspace snapshots and detects changed activity', () => {
  const initial = { ...run, events: [{ ...command, lastLine: 'Finished\n'.repeat(2000), files: [{ path: 'app.js', added: 3 }] }] };
  const snapshot = structuredClone(initial);
  assert.ok(sameSnapshotValue(initial, snapshot));
  snapshot.events[0].files[0].added = 4;
  assert.equal(sameSnapshotValue(initial, snapshot), false);
  snapshot.events[0].files[0].added = 3;
  snapshot.events[0].lastLine += 'Updated';
  assert.equal(sameSnapshotValue(initial, snapshot), false);
});

test('renders a steer while a live command is still running', () => {
  const result = window.convokeResponseActivity.render({ run, agentId: 'lead', key: 'live', live: true, text: '',
    steers: [steer], formatMarkup });
  assert.ok(labels(result.activity).includes(steer.text));
  const group = result.activity.children.find(child => child.tagName === 'details');
  assert.equal(group.children.length, 1);
  group.expand();
  assert.ok(labels(group).includes('Running a command'));
  group.expand();
  assert.equal(group.children.length, 2);
});

test('reconstructs activity and the steer in a finished turn with an interrupted command', () => {
  const finished = { ...run, status: 'cancelled', finishedAt, agents: [{ id: 'lead', status: 'cancelled' }],
    events: [command, { type: 'provider_call_finished', agentId: 'lead', callId: 'call', status: 'cancelled', at: finishedAt }] };
  const result = window.convokeResponseActivity.history({ run: finished, agentId: 'lead', key: 'history', text: 'Done',
    steers: [steer], formatMarkup });
  assert.ok(labels(result.body).includes('Interrupted'));
  assert.ok(labels(result.body).includes(steer.text));
});

test('records cross-chat delivery status and destination in the source turn', () => {
  const message = { type: 'convoke_chat_message', agentId: 'lead', at: steeredAt, text: 'Private message content' };
  const events = [
    { ...message, status: 'sent', conversationId: 'research', conversationTitle: 'Research', messageId: 'sent-message' },
    { ...message, status: 'queued', conversationId: 'design', conversationTitle: 'Design', messageId: 'queued-message' },
    { ...message, status: 'steering', conversationId: 'implementation', conversationTitle: 'Implementation', messageId: 'steer-request' },
    { ...message, status: 'manual', conversationId: 'implementation', conversationTitle: 'Implementation',
      recipientAgentId: 'worker', messageId: 'retained-message' },
    { ...message, status: 'unconfirmed', conversationId: 'review', conversationTitle: 'Review', messageId: 'unconfirmed-message' },
  ];
  const finished = { ...run, status: 'completed', finishedAt, events };
  const targets = [];
  const makeChatLink = ({ id, agentId, messageId }, label) => {
    targets.push([id, agentId, messageId]);
    return id === 'research' ? Object.assign(element('button'), { textContent: label }) : null;
  };
  const result = window.convokeResponseActivity.history({ run: finished, agentId: 'lead', key: 'deliveries', text: 'Done',
    formatMarkup, makeChatLink });
  const group = result.body.children.find(child => child.tagName === 'details');
  group.expand();
  assert.deepEqual(labels(group), [
    'Cross-chat messages', 'Sent a message to Research', 'Open chat', 'Queued a message to Design', 'Chat unavailable',
    'Requested a steer in Implementation', 'Chat unavailable', 'Message awaiting Send in Implementation', 'Chat unavailable',
    'Message delivery unconfirmed in Review', 'Chat unavailable',
  ]);
  assert.deepEqual(targets, [
    ['research', undefined, 'sent-message'], ['design', undefined, 'queued-message'], ['implementation', undefined, 'steer-request'],
    ['implementation', 'worker', 'retained-message'], ['review', undefined, 'unconfirmed-message'],
  ]);
});

test('shows Send under a held agent message and preserves it when sending fails', async () => {
  function queueElement(tagName) {
    const row = element(tagName);
    row.classList.toggle = () => {};
    row.matches = () => false;
    row.contains = () => false;
    row.insertBefore = (child, next) => {
      child.parentNode = row;
      row.children.splice(next ? row.children.indexOf(next) : row.children.length, 0, child);
    };
    row.remove = () => row.parentNode.children.splice(row.parentNode.children.indexOf(row), 1);
    return row;
  }
  const queueWindow = { convokeMessageActions: {
    crossChatSender: participant => participant?.id === 'convoke-agent' ? participant.name : '',
  } };
  vm.runInNewContext(fs.readFileSync(require.resolve('./follow-up-queue'), 'utf8'), {
    window: queueWindow, document: { createElement: queueElement, createElementNS: queueElement },
  });
  const receipt = Promise.withResolvers();
  const sent = [];
  const errors = [];
  const queue = queueWindow.convokeFollowUpQueue.create({
    onRetry: id => { sent.push(id); return receipt.promise; },
    onError: error => errors.push(error.message),
  });
  const message = { id: 'retained', text: 'Review both changes.\nCheck the build.', deliveryStatus: 'manual',
    participant: { id: 'convoke-agent', name: 'Research' } };
  const older = { ...message, id: 'old', deliveryStatus: undefined };
  queue.render([message, older]);
  const [, list] = queue.box.children;
  const [held, old] = list.children;
  const [preview, status] = held.children;
  const [, description] = preview.children;
  const [, body, send] = description.children;
  assert.equal(held.dataset.messageId, message.id);
  assert.equal(body.textContent, message.text);
  assert.equal(send.textContent, 'Send');
  assert.equal(send.hidden, false);
  assert.equal(old.children[0].children[1].children[2].hidden, true);

  const submit = send.dispatch('click');
  assert.equal(send.getAttribute('aria-disabled'), 'true');
  assert.equal(status.textContent, 'Sending…');
  await send.dispatch('click');
  assert.deepEqual(sent, ['retained']);
  const failure = new Error('The provider is unavailable');
  receipt.reject(failure);
  await submit;
  assert.deepEqual(errors, [failure.message]);
  assert.equal(send.getAttribute('aria-disabled'), 'false');
  assert.equal(status.textContent, 'Not delivered');

  queue.render([{ ...message, deliveryStatus: 'unconfirmed' }, older]);
  assert.equal(status.textContent, 'Delivery unconfirmed');
  assert.equal(send.hidden, false);
  queue.render([older]);
  assert.deepEqual(list.children, [old]);
});

test('keeps the custom answer and controls when a live question becomes an end-of-turn question', async () => {
  const host = element('div');
  const update = window.convokeAgentQuestion.create(host);
  const question = { id: 'question', prompt: 'Which plan should I use?', options: ['First plan', 'Second plan'], recommended: 1 };
  const live = { ...run, id: 'run', pendingQuestion: question };
  const waiting = { ...run, id: 'run', status: 'waiting_for_input' };
  const message = { role: 'assistant', runId: 'run', question: structuredClone(question) };
  const answers = [];
  const receipt = Promise.withResolvers();
  const actions = {
    id: 'chat',
    onAnswer: payload => {
      answers.push({ ...payload });
      return receipt.promise;
    },
    onError: assert.fail,
  };

  update({ ...actions, lane: { runs: [live] } });
  assert.equal(host.hidden, false);
  const card = host.firstElementChild;
  const [prompt, choices, form, status] = card.children;
  const [first, second, other] = choices.children;
  assert.equal(prompt.textContent, question.prompt);
  assert.equal(second.getAttribute('aria-description'), 'Recommended');
  assert.equal(form.hidden, true);
  other.dispatch('click');
  const [input] = form.children;
  input.value = '  Use both plans  ';
  input.dispatch('input');

  update({ ...actions, lane: { runs: [waiting], messages: [message] } });
  assert.equal(host.firstElementChild, card);
  assert.equal(form.hidden, false);
  assert.equal(input.value, '  Use both plans  ');
  form.dispatch('submit');
  assert.equal(first.disabled, true);
  assert.equal(status.textContent, 'Sending answer…');
  first.dispatch('click');
  assert.deepEqual(answers, [{ runId: 'run', questionId: 'question', text: 'Use both plans' }]);

  receipt.resolve();
  await receipt.promise;
  update({ ...actions, lane: { runs: [{ ...waiting, status: 'completed' }], messages: [message] } });
  assert.equal(host.hidden, true);
  assert.equal(host.children.length, 0);
});

test('shows provider-queued answers and disables all question controls', () => {
  const host = element('div');
  const update = window.convokeAgentQuestion.create(host);
  const question = { id: 'question', prompt: 'Which plan should I use?', options: ['First plan', 'Second plan'] };
  const lane = { runs: [{ ...run, id: 'run', pendingQuestion: { ...question, answerPending: true } }] };
  const actions = { id: 'chat', onAnswer: assert.fail, onError: assert.fail };

  update({ ...actions, lane });
  const card = host.firstElementChild;
  const [, choices, form, status] = card.children;
  for (const choice of choices.children) {
    assert.equal(choice.disabled, true);
    choice.dispatch('click');
  }
  assert.equal(form.firstElementChild.disabled, true);
  assert.equal(status.hidden, false);
  assert.equal(status.textContent, 'Answer queued…');

  update({ ...actions, lane: structuredClone(lane), archived: true });
  assert.equal(host.hidden, true);
});
