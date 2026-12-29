'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { desktopChat } = require('./stream-updates');

function chat(events, status = 'completed') {
  return { id: 'chat', messages: [], runs: [{ id: 'run', status, finishedAt: status === 'running' ? undefined : 'then',
    events, agents: [{ id: 'lead', role: 'lead', events: [] }] }] };
}

function commands(count) {
  return Array.from({ length: count }, (_value, index) => [
    { type: 'command_activity', agentId: 'lead', callId: 'call', commandId: index, status: 'running', command: 'build ' + index },
    { type: 'command_activity', agentId: 'lead', callId: 'call', commandId: index, status: 'succeeded', command: 'build ' + index,
      files: index ? undefined : [{ action: 'edited', path: 'a.js', added: 1, removed: 0, patch: '@@ big' }] },
    { type: 'usage', agentId: 'lead', callId: 'call', context: index + 1 },
  ]).flat();
}

test('a huge finished turn reaches the window without its bulk, and can be opened', () => {
  const source = chat(commands(3000));
  const run = desktopChat(source, true).runs[0];
  assert.deepEqual(run.activityDeferred, { id: 'chat', runId: 'run' });
  assert.ok(run.events.length < 10);
  assert.equal(run.events.findLast(event => event.type === 'usage').context, 3000);
  const changed = run.events.find(event => event.files);
  assert.equal(changed.command, undefined);
  assert.deepEqual(changed.files, [{ action: 'edited', path: 'a.js', added: 1, removed: 0 }]);
  const opened = desktopChat(source, true, id => id === 'run').runs[0];
  assert.equal(opened.activityDeferred, undefined);
  assert.equal(opened.events, source.runs[0].events);
  assert.equal(source.runs[0].events.length, 9000);
});

test('short and unopened chats are handled as before', () => {
  const short = chat(commands(3));
  assert.equal(desktopChat(short, true).runs[0].events, short.runs[0].events);
  const closed = desktopChat(chat(commands(3000)), false).runs[0];
  assert.equal(closed.activityDeferred, undefined);
  assert.equal(closed.events.length, 0);
});

test('a running turn keeps every event position for stream patches', () => {
  const source = chat(commands(50), 'running');
  const run = desktopChat(source, true).runs[0];
  assert.equal(run.events.length, source.runs[0].events.length);
  assert.equal(run.events[0].command, undefined);
  assert.equal(run.events[1].command, 'build 0');
  assert.equal(source.runs[0].events[0].command, 'build 0');
});
