'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

function element() {
  return {
    className: '', textContent: '', dataset: {}, children: [],
    classList: { add() {}, contains() { return false; } },
    setAttribute() {}, addEventListener() {},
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

test('renders a steer while a live command is still running', () => {
  const result = window.convokeResponseActivity.render({ run, agentId: 'lead', key: 'live', live: true, text: '',
    steers: [steer], formatMarkup });
  assert.ok(labels(result.activity).includes('Running a command'));
  assert.ok(labels(result.activity).includes(steer.text));
});

test('reconstructs activity and the steer in a finished turn with an interrupted command', () => {
  const finished = { ...run, status: 'cancelled', finishedAt, agents: [{ id: 'lead', status: 'cancelled' }],
    events: [command, { type: 'provider_call_finished', agentId: 'lead', callId: 'call', status: 'cancelled', at: finishedAt }] };
  const result = window.convokeResponseActivity.history({ run: finished, agentId: 'lead', key: 'history', text: 'Done',
    steers: [steer], formatMarkup });
  assert.ok(labels(result.body).includes('Interrupted'));
  assert.ok(labels(result.body).includes(steer.text));
});
