'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { sameSnapshotValue } = require('./stream-updates');

function element(tagName) {
  const listeners = new Map();
  return {
    tagName, isConnected: true, className: '', textContent: '', dataset: {}, children: [],
    classList: { add() {}, contains() { return false; } },
    setAttribute() {}, addEventListener(type, callback) { listeners.set(type, callback); },
    expand() { this.open = true; listeners.get('toggle')?.(); },
    append(...children) { this.children.push(...children); },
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
  ];
  const finished = { ...run, status: 'completed', finishedAt, events };
  const targets = [];
  const makeChatLink = ({ id, messageId }, label) => {
    targets.push([id, messageId]);
    return id === 'research' ? Object.assign(element('button'), { textContent: label }) : null;
  };
  const result = window.convokeResponseActivity.history({ run: finished, agentId: 'lead', key: 'deliveries', text: 'Done',
    formatMarkup, makeChatLink });
  const group = result.body.children.find(child => child.tagName === 'details');
  group.expand();
  assert.deepEqual(labels(group), [
    'Cross-chat messages', 'Sent a message to Research', 'Open chat', 'Queued a message to Design', 'Chat unavailable',
    'Requested a steer in Implementation', 'Chat unavailable',
  ]);
  assert.deepEqual(targets, [['research', 'sent-message'], ['design', 'queued-message'], ['implementation', 'steer-request']]);
});
