'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChecklistFeed } = require('./claude-checklist');

function fixture() {
  const events = [];
  const observe = createChecklistFeed(event => events.push(event.items));
  function call(id, name, input, parent) {
    observe({ type: 'assistant', parent_tool_use_id: parent,
      message: { content: [{ type: 'tool_use', id, name, input }] } });
  }
  function reply(id, output, error = false) {
    observe({ type: 'user', tool_use_result: output,
      message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: error }] } });
  }
  return { call, reply, events, observe };
}

test('Claude checklist follows acknowledged changes, matching parallel creates by their real IDs', () => {
  const { call, reply, events } = fixture();
  call('a', 'TaskCreate', { subject: 'Review draft' });
  call('b', 'TaskCreate', { subject: 'Read notes' });
  assert.deepEqual(events, []);
  reply('b', { task: { id: '7', subject: 'Read notes' } });
  reply('a', { task: { id: '12', subject: 'Review draft' } });
  call('c', 'TaskUpdate', { task_id: '7', status: 'in_progress' });
  reply('c', { success: true });
  call('d', 'TaskUpdate', { id: '12', status: 'completed' });
  reply('d', { success: false });
  assert.deepEqual(events.at(-1), [
    { id: '7', text: 'Read notes', status: 'in_progress' },
    { id: '12', text: 'Review draft', status: 'pending' },
  ]);
  call('e', 'TaskUpdate', { taskId: '7', status: 'completed', subject: 'Read the notes' });
  reply('e', { success: true });
  call('f', 'TaskUpdate', { taskId: '12', status: 'deleted' });
  reply('f', { success: true });
  assert.deepEqual(events.at(-1), [{ id: '7', text: 'Read the notes', status: 'completed' }]);
  assert.equal(events[0][0].status, 'pending');
  call('g', 'TaskUpdate', { taskId: '7', status: 'deleted' });
  reply('g', { success: true });
  assert.deepEqual(events.at(-1), []);
});

test('Claude checklist ignores model prose, background notifications, nested tools and unconfirmed requests', () => {
  const { call, reply, events, observe } = fixture();
  observe({ type: 'assistant', message: { content: [{ type: 'text', text: '- [x] Looks done' }] } });
  observe({ type: 'system', subtype: 'task_notification', status: 'completed' });
  call('a', 'TaskCreate', { subject: 'Nested' }, 'parent');
  reply('a', { task: { id: '1', subject: 'Nested' } });
  call('b', 'TaskCreate', { subject: 'Failed' });
  reply('b', {}, true);
  call('c', 'TaskCreate', { subject: 'Missing ID' });
  reply('c', {});
  assert.deepEqual(events, []);
});

test('only the most recently confirmed active task gets dots, even when revisiting earlier tasks', () => {
  const { call, reply, events } = fixture();
  for (const id of ['1', '2', '3']) {
    call(id, 'TaskCreate', { subject: 'Task ' + id });
    reply(id, { task: { id } });
  }
  function update(taskId, status = 'in_progress', success = true) {
    call('change', 'TaskUpdate', { taskId, status });
    reply('change', { success });
    return events.at(-1).map(item => item.status);
  }
  update(1, 'completed');
  update('3');
  const old = events.at(-1);
  assert.deepEqual(update('2'), ['completed', 'in_progress', 'pending']);
  assert.equal(old[2].status, 'in_progress');
  assert.deepEqual(update('3', 'in_progress', false), ['completed', 'in_progress', 'pending']);
  assert.deepEqual(update('2', 'completed'), ['completed', 'completed', 'pending']);
  assert.deepEqual(update('3'), ['completed', 'completed', 'in_progress']);
});

test('legacy TodoWrite reports successful replacements and clears', () => {
  const { call, reply, events } = fixture();
  const todos = [{ content: 'Inspect fixtures', status: 'completed' }, { content: 'Run tests', status: 'in_progress' }];
  call('a', 'TodoWrite', { todos });
  reply('a', { newTodos: todos });
  assert.deepEqual(events[0], [
    { id: '1', text: 'Inspect fixtures', status: 'completed' },
    { id: '2', text: 'Run tests', status: 'in_progress' },
  ]);
  call('b', 'TodoWrite', { todos: [] });
  reply('b', {}, true);
  assert.equal(events.length, 1);
  call('c', 'TodoWrite', { todos: [] });
  reply('c', {});
  assert.deepEqual(events.at(-1), []);
});

test('tasks started by one reply stay active together until a later reply moves on', () => {
  const { call, reply, events, observe } = fixture();
  for (const id of ['1', '2', '3']) {
    call(id, 'TaskCreate', { subject: 'Task ' + id });
    reply(id, { task: { id } });
  }
  function start(message, taskId) {
    observe({ type: 'assistant', message: { id: message, content: [
      { type: 'tool_use', id: 'start-' + taskId, name: 'TaskUpdate', input: { taskId, status: 'in_progress' } }] } });
    reply('start-' + taskId, { success: true });
    return events.at(-1).map(item => item.status);
  }
  start('together', '1');
  assert.deepEqual(start('together', '2'), ['in_progress', 'in_progress', 'pending']);
  assert.deepEqual(start('later', '3'), ['pending', 'pending', 'in_progress']);
});
