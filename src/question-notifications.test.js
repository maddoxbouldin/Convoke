'use strict';

const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const test = require('node:test');
const { createQuestionNotifications } = require('./question-notifications');

test('native alerts deduplicate live and final questions, maintain independent agents and route clicks', () => {
  const shown = [], clicks = [];
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); this.options = options; }
    show() { shown.push(this); }
    close() { this.closed = true; }
  }
  const alerts = createQuestionNotifications({ Notification, open: target => clicks.push(target) });
  const run = { id: 'turn', status: 'running', pendingQuestion: { id: 'q', prompt: 'Choose a folder?' } };
  const chat = { id: 'c', title: 'Map', runs: [run], agentChats: [{ id: 'a', label: 'Builder', runs: [structuredClone(run)] }] };
  alerts.update({ conversations: [chat] });
  alerts.update({ baseRevision: 1, conversations: [] });
  alerts.update({ baseRevision: 2, conversations: [structuredClone(chat)] });
  assert.equal(shown.length, 2);
  assert.equal(shown[0].options.silent, false);
  assert.match(shown[1].options.title, /Builder/);
  chat.messages = [{ role: 'assistant', runId: run.id, question: run.pendingQuestion }];
  run.status = 'waiting_for_input';
  delete run.pendingQuestion;
  alerts.update({ conversations: [chat] });
  assert.equal(shown.length, 2);
  shown[0].emit('click');
  shown[1].emit('click');
  assert.deepEqual(clicks, [{ id: 'c', agentId: 'main' }, { id: 'c', agentId: 'a' }]);
  chat.agentChats[0].runs[0].pendingQuestion.answerPending = true;
  alerts.update({ conversations: [chat] });
  assert.equal(shown[1].closed, true);
  shown[1].emit('click');
  assert.equal(clicks.length, 2);
  chat.agentChats[0].runs[0].pendingQuestion = { id: 'next', prompt: 'Another question?' };
  alerts.update({ conversations: [chat] });
  assert.equal(shown.length, 3);
  chat.runs.push({ id: 'delegated', status: 'running', pendingQuestion: {
    id: 'worker', prompt: 'Choose materials?', askedByAgentId: 'materials' } });
  alerts.update({ conversations: [chat] });
  shown[3].emit('click');
  assert.deepEqual(clicks.at(-1), { id: 'c', agentId: 'main', questionAgentId: 'materials' });
  alerts.update({ conversations: [] });
  assert.ok(shown.every(n => n.closed));
  alerts.update({ conversations: [chat] }, true);
  alerts.update({ conversations: [chat] });
  assert.equal(shown.length, 4);
  alerts.close();
});

test('legacy questions and delegated requests work even if native alerts fail', () => {
  const seen = [], failures = [];
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); seen.push(options); }
    show() { throw new Error('Not permitted'); }
  }
  const alerts = createQuestionNotifications({ Notification, report: (...args) => failures.push(args) });
  const chat = { id: 'c', runs: [{ id: 'old', status: 'waiting_for_input' }],
    messages: [{ runId: 'old', role: 'assistant', requiresInput: true, text: 'Which project?' }] };
  alerts.update({ conversations: [chat] });
  assert.equal(seen[0].body, 'Which project?');
  chat.runs.push({ id: 'new', status: 'running', agents: [{ id: 'a', label: 'Terrain' }],
    pendingQuestion: { id: 'ask', askedByAgentId: 'a', prompt: 'Which terrain?' } });
  alerts.update({ conversations: [chat] });
  assert.match(seen[1].title, /Terrain/);
  assert.equal(failures.length, 2);
});
