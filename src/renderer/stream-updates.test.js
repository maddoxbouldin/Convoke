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

test('an old turn sends only what its collapsed view shows', () => {
  const delta = (type, sectionId, text) => ({ type, agentId: 'lead', callId: 'call', sectionId, text, model: 'm' });
  const filler = commands(3000);
  const written = [delta('assistant_commentary_delta', 'a', 'Looking '), delta('assistant_commentary_delta', 'a', 'around.'),
    delta('assistant_commentary_delta', 'b', 'Here it is: ![shot](sh'), delta('assistant_commentary_delta', 'b', 'ot.png)'),
    delta('text_delta', 't', 'All '), delta('text_delta', 't', 'done.')];
  const source = chat([...written, ...filler]);
  const events = desktopChat(source, true).runs[0].events;
  assert.deepEqual(events.filter(event => event.type === 'text_delta').map(event => event.text), ['All done.']);
  // Commentary without a picture is only counted; commentary with one is whole.
  assert.deepEqual(events.filter(event => event.type === 'assistant_commentary_delta').map(event => event.text),
    ['…', 'Here it is: ![shot](shot.png)']);
  assert.equal(events.find(event => event.type === 'text_delta').model, undefined);
  assert.equal(source.runs[0].events[4].text, 'All ');

  // A steered turn shows its commentary and the progress note after the steer.
  const steered = chat([{ type: 'user_steer_pending', agentId: 'lead', messageId: 'm1' },
    { type: 'reasoning_delta', agentId: 'lead', provider: 'claude', sectionId: 'r', text: 'Checking that.' },
    delta('assistant_commentary_delta', 'a', 'Looking around.'),
    { type: 'reasoning_delta', agentId: 'lead', provider: 'claude', sectionId: 's', text: 'Hidden later thought.' },
    { type: 'user_steered', agentId: 'lead', messageId: 'm1' }, ...filler]);
  const shown = desktopChat(steered, true).runs[0].events;
  assert.deepEqual(shown.filter(event => event.text).map(event => event.text), ['Checking that.', 'Looking around.']);
});