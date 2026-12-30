'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { sameSnapshotValue } = require('./stream-updates');
const { label: responseStatus, inlineLabel } = require('./response-status');

test('visible answers have no redundant streaming or finishing line and keep real tool status', () => {
  const run = { status: 'running', events: [{ type: 'provider_call_started', phase: 'direct' },
    { type: 'text_delta', text: 'Done.' }] };
  assert.equal(inlineLabel(run, 'lead', 'running', 'Done.'), '');
  assert.equal(inlineLabel(run, 'lead', 'running', ''), 'Streaming a response…');
  run.events.push({ type: 'command_activity', status: 'running' });
  assert.equal(inlineLabel(run, 'lead', 'running', 'Done.'), 'Running a command…');
  run.events.push({ type: 'provider_call_finished', status: 'completed' });
  assert.equal(inlineLabel(run, 'lead', 'running', 'Done.'), '');
});

test('the lead shows follow-up work while a sub-agent is running', () => {
  const run = { status: 'running', agents: [{ id: 'lead', role: 'lead', status: 'running' },
    { id: 'worker', role: 'worker', status: 'running' }], events: [] };
  assert.equal(responseStatus(run), 'Waiting for 1 sub-agent…');
  run.events.push({ type: 'provider_call_started', agentId: 'lead', phase: 'coordination', callId: 'follow-up' });
  assert.equal(responseStatus(run), 'Working on your follow-up…');
  run.events.push({ type: 'provider_call_finished', agentId: 'lead', callId: 'follow-up', status: 'completed' });
  assert.equal(responseStatus(run), 'Waiting for 1 sub-agent…');
});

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
    prepend(...children) { this.children.unshift(...children); },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    focus() {},
    get childElementCount() { return this.children.length; },
    get firstElementChild() { return this.children[0]; },
  };
}

const window = {
  convokeTokenTotals: require("./token-totals"),
  convokeStreamingText: { forTurn: () => (_key, markup) => markup },
  convokeMessageActions: { user: ({ message }) => Object.assign(element(), { textContent: message.text }) },
};
const questionDocument = { createElement: element, body: {} };
vm.runInNewContext(fs.readFileSync(require.resolve('./response-activity'), 'utf8'), {
  window, markdown: require('./markdown'), document: { createElement: element, createElementNS: element },
});
vm.runInNewContext(fs.readFileSync(require.resolve('./agent-question'), 'utf8'), {
  window, document: questionDocument,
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

test('collapsed thoughts do not read or format summary fragments when loading long chats', () => {
  let reads = 0;
  const formatted = [];
  const events = Array.from({ length: 5000 }, (_, index) => ({
    type: 'reasoning_delta', at: startedAt, sectionId: 'a', provider: 'claude',
    get text() { reads++; return index === 0 ? 'Checking' : ' a'; },
  }));
  events.push({ type: 'reasoning_status', sectionId: 'a', status: 'completed', at: finishedAt });
  const options = { run: { ...run, events, status: 'completed', finishedAt }, key: 'long-summary',
    agentId: 'lead', text: 'Done', steers: [], formatMarkup(value) { formatted.push(value); return formatMarkup(value); } };
  const activity = window.convokeResponseActivity;
  assert.ok(activity.historyInfo(options).hasWork);
  const { body } = activity.history(options);
  const thought = body.firstElementChild;
  assert.equal(thought.tagName, 'details');
  assert.equal(thought.open, false);
  assert.equal(thought.firstElementChild.tagName, 'summary');
  assert.deepEqual(labels(body), ['Thought for 2s']);
  assert.equal(reads, 0);
  assert.deepEqual(formatted, []);
  thought.expand();
  assert.equal(reads, 5000);
  assert.deepEqual(formatted, ['Checking' + ' a'.repeat(4999)]);
  thought.open = false;
  thought.dispatch('toggle');
  thought.expand();
  assert.equal(formatted.length, 1);
  assert.equal(reads, 5000);
  assert.equal(activity.history({ ...options, key: 'other-turn' }).body.firstElementChild.open, false);
  assert.equal(reads, 5000);
});

test('status-only thoughts use plain timing labels in live and archived turns', () => {
  const events = [{ type: 'reasoning_status', status: 'started', sectionId: 'a', text: 'Thinking…', at: startedAt }];
  const options = { run: { ...run, events }, key: 'status-only', agentId: 'lead', text: '', steers: [],
    formatMarkup: assert.fail };
  const activity = window.convokeResponseActivity;
  const thinking = activity.render({ ...options, live: true }).activity.firstElementChild;
  assert.equal(thinking.tagName, 'p');
  assert.equal(thinking.getAttribute('role'), 'status');
  assert.equal(thinking.dataset.active, '');
  assert.deepEqual(labels(thinking), ['Thinking']);

  events.push({ type: 'reasoning_status', status: 'completed', sectionId: 'a', at: finishedAt });
  const finished = [activity.render({ ...options, live: true }).activity,
    activity.history({ ...options, run: { ...options.run, status: 'completed', finishedAt } }).body];
  for (const container of finished) {
    const thought = container.firstElementChild;
    assert.equal(thought.tagName, 'p');
    assert.equal(thought.getAttribute('role'), undefined);
    assert.equal(thought.dataset.active, undefined);
    assert.deepEqual(labels(thought), ['Thought for 2s']);
  }
});

test('Codex step details are lazy and keep their position and open state when a summary arrives late', () => {
  const events = [{ type: 'reasoning_status', status: 'started', sectionId: 'step', at: startedAt, provider: 'codex', callId: 'call' }];
  const options = { run: { ...run, events }, key: 'codex-steps', agentId: 'lead', text: '', steers: [], formatMarkup };
  const activity = window.convokeResponseActivity;
  const thinking = activity.render({ ...options, live:true }).activity.firstElementChild;
  assert.equal(thinking.tagName, 'details');
  assert.equal(thinking.open, false);
  assert.deepEqual(labels(thinking), ['Thinking']);
  thinking.expand();
  assert.deepEqual(labels(thinking), ['Thinking', 'Waiting for a Codex summary…']);
  events.push({ type:'reasoning_status', status:'completed', sectionId:'step', at:finishedAt, callId:'call' },
    { ...command, status:'succeeded' });
  const history = () => activity.history({ ...options, run: { ...options.run, status:'completed', finishedAt } }).body;
  const step = history().firstElementChild;
  assert.equal(step.open, true);
  assert.deepEqual(labels(step), ['Thought for 2s', 'Next activity', 'Get-Location']);
  events.push({ type:'reasoning_delta', text:'Reviewing the folder.', sectionId:'step', callId:'call' });
  assert.equal(history().children.length, 2);
  assert.deepEqual(labels(history().firstElementChild), ['Thought for 2s', 'Reviewing the folder.']);
});

test('Codex dropdowns identify public progress and keep unrelated calls and replies out', () => {
  const activity = window.convokeResponseActivity;
  const step = { type:'reasoning_status', status:'started', sectionId:'step', at:startedAt, callId:'a' };
  const update = { type:'assistant_commentary', text:'Checking the change.', callId:'a' };
  const inspect = (key, next) => {
    const task = { ...run, model:{ provider:'codex' }, status:'completed', finishedAt, events:[step, next] };
    const row = activity.history({ run:task, agentId:'lead', key, text:'Done.', formatMarkup }).body.firstElementChild;
    row.expand();
    return labels(row);
  };
  assert.deepEqual(inspect('codex-progress', update), ['Thought', 'Codex progress update', update.text]);
  for (const next of [{ ...update, callId:'b' }, { ...update, type:'text_delta', text:'Done.' }]) {
    assert.deepEqual(inspect('codex-isolated-' + next.type, next), ['Thought', 'Codex didn’t send a summary for this step.']);
  }
});

test('live thoughts gain a collapsed disclosure when a summary arrives and update while open', () => {
  const events = [{ type: 'reasoning_status', status: 'started', sectionId: 'a', at: startedAt }];
  const formatted = [];
  const options = { run: { ...run, events }, key: 'live-summary', agentId: 'lead', text: '', steers: [], live: true,
    formatMarkup(value) { formatted.push(value); return formatMarkup(value); } };
  const renderThought = () => window.convokeResponseActivity.render(options).activity.firstElementChild;
  assert.equal(renderThought().tagName, 'p');

  const delta = { type: 'reasoning_delta', sectionId: 'a', text: 'Checking' };
  events.push(delta);
  const disclosure = renderThought();
  assert.equal(disclosure.tagName, 'details');
  assert.equal(disclosure.open, false);
  assert.equal(disclosure.firstElementChild.tagName, 'summary');
  assert.deepEqual(labels(disclosure), ['Thinking']);
  delta.text = 'Checking the settings.';
  assert.deepEqual(labels(renderThought()), ['Thinking']);
  assert.deepEqual(formatted, []);

  const open = renderThought();
  open.expand();
  assert.deepEqual(labels(open), ['Thinking', 'Checking the settings.']);
  delta.text += ' Found them.';
  assert.deepEqual(labels(renderThought()), ['Thinking', 'Checking the settings. Found them.']);
  events.push({ type: 'reasoning_status', status: 'completed', sectionId: 'a', at: finishedAt });
  assert.deepEqual(labels(renderThought()), ['Thought for 2s', 'Checking the settings. Found them.']);
});

test('Claude display updates stay in the chat between tools, without becoming the answer', () => {
  const part = { type: 'reasoning_delta', provider: 'claude', displaySummary: true,
    phase: 'direct', sectionId: 'block', text: 'Checking ' };
  const events = [command, part];
  const options = { run: { ...run, events }, key: 'claude-update', agentId: 'lead', live: true,
    formatMarkup, formatAnswer: value => formatMarkup('reply: ' + value) };
  const activity = window.convokeResponseActivity;
  assert.deepEqual(labels(activity.render(options).activity), ['Activity', 'Checking']);
  events.push({ ...part, text: 'the account.' },
    { type: 'reasoning_status', sectionId: part.sectionId, status: 'completed' },
    { ...command, commandId: 'next' }, { type: 'text_delta', text: 'Done.' });
  options.text = 'Done.';
  const view = activity.render(options).activity;
  assert.deepEqual(labels(view), ['Activity', 'Checking the account.', 'Activity', 'reply: Done.']);
  assert.equal(view.children[1].title, 'Claude progress summary');
  const archived = { ...options, live: false, run: { ...options.run, status: 'completed' } };
  assert.deepEqual(labels(activity.render(archived).activity), ['reply: Done.']);
  assert.ok(labels(activity.history(archived).body).includes('Checking the account.'));
});

test('Claude keeps the opening and concrete next step visible, with deliberation under Thought', () => {
  const intro = 'I’m thinking the refusal is probably because the folder sits under AppData.';
  const internal = ['I’m weighing whether making copies is acceptable.', 'I’m weighing whether the avatar should change. I’ll ask later.'];
  const next = 'Next I’ll set up the folder and ask the question without blocking.';
  const reply = 'Please share the new folder while that runs.';
  const part = { type: 'reasoning_delta', provider: 'claude', displaySummary: true, sectionId: 'a' };
  const events = [{ ...part, text: [intro, ...internal, next].join('\n\n') },
    { type: 'reasoning_status', status: 'completed', sectionId: 'a' }, { type: 'text_delta', text: reply }];
  const view = window.convokeResponseActivity.render({ run: { ...run, events }, agentId: 'lead',
    key: 'claude-mixed-summary', live: true, text: reply, formatMarkup }).activity;
  assert.deepEqual(labels(view), [intro, 'Thought', next, reply]);
  view.children[1].expand();
  assert.deepEqual(labels(view), [intro, 'Thought', internal.join('\n\n'), next, reply]);
});

test('Claude does not restart the opening allowance after a tool or expose partial deliberation', () => {
  const part = { type: 'reasoning_delta', provider: 'claude', displaySummary: true };
  const events = [{ type: 'assistant_commentary', text: 'Checking your project.' }, command,
    { ...part, sectionId: 'a', text: "I'll check" }];
  const render = () => labels(window.convokeResponseActivity.render({ run: { ...run, events }, agentId: 'lead',
    key: 'claude-stream-filter', live: true, formatMarkup }).activity);
  assert.deepEqual(render(), ['Checking your project.', 'Thinking']);
  events.push({ ...part, sectionId: 'a', text: ' whether I should change the folder.' },
    { type: 'reasoning_status', status: 'completed', sectionId: 'a' },
    { ...part, sectionId: 'b', text: 'I’m considering the options.' },
    { ...part, sectionId: 'c', text: 'Create the API key under your own account.' },
    { type: 'reasoning_status', status: 'completed', sectionId: 'c' });
  assert.deepEqual(render(), ['Checking your project.', 'Activity', 'Create the API key under your own account.']);
  events.push({ type: 'text_delta', text: 'I’m weighing the options you asked me to compare.' });
  assert.equal(render().at(-1), 'I’m weighing the options you asked me to compare.');
});

test('a matching Claude answer is shown only once in the live transcript', () => {
  const text = 'The files are ready.';
  const events = [{ type: 'reasoning_delta', provider: 'claude', displaySummary: true, text },
    { type: 'text_delta', text }];
  const { activity } = window.convokeResponseActivity.render({ run: { ...run, events },
    agentId: 'lead', key: 'claude-duplicate', live: true, text, formatMarkup });
  assert.deepEqual(labels(activity), ['Thought', text]);
});

test('older Claude stream and snapshot summaries render inline for sub-agents, keeping internal phases collapsed', () => {
  const part = { type: 'reasoning_delta', provider: 'claude', agentId: 'worker', phase: 'worker',
    sectionId: '["msg",0]', text: 'Checking files.' };
  const options = { key: 'worker-update', agentId: 'worker', live: true, formatMarkup };
  const render = patch => labels(window.convokeResponseActivity.render({ ...options,
    run: { ...run, events: [{ ...part, ...patch }] } }).activity);
  assert.deepEqual(render({}), ['Checking files.']);
  assert.deepEqual(render({ sectionId: '["msg","uuid",0,"thinking"]' }), ['Checking files.']);
  for (const patch of [{ phase: 'planning' }, { phase: 'review' }, { provider: 'codex' },
    { displaySummary: false }, { sectionId: '["msg","uuid",0,"redacted_thinking"]' }]) {
    assert.deepEqual(render(patch), ['Thinking']);
  }
});

test('live and archived progress use the reply media renderer for ordinary image links', () => {
  const text = '[Here’s the garage marker preview](WreckHunters/GarageOwner/GarageOwner.png).';
  const update = { type: 'assistant_commentary_delta', agentId: 'lead', sectionId: 'update', text };
  const options = { run: { ...run, events: [update] }, key: 'preview', agentId: 'lead', steers: [],
    formatMarkup, formatAnswer: value => formatMarkup('preview: ' + value) };
  const live = window.convokeResponseActivity.render({ ...options, live: true });
  const archived = window.convokeResponseActivity.history({ ...options, text: 'Done' });
  for (const view of [live.activity, archived.body]) assert.deepEqual(labels(view), ['preview: ' + text]);
});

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

test('Cancel reaches only the pending steer, including inside a running timeline', async () => {
  const removed = [];
  const window = { convoke: { removeQueuedMessage: request => removed.push(request) },
    convokeStreamingText: { forTurn: () => (_key, markup) => markup } };
  const context = { window, markdown: require('./markdown'), document: { createElement: element, createElementNS: element } };
  for (const file of ['./message-actions', './follow-up-queue', './response-activity']) {
    vm.runInNewContext(fs.readFileSync(require.resolve(file), 'utf8'), context);
  }
  const queue = window.convokeFollowUpQueue;
  const lane = { id: 'main-chat', queuedMessages: [{ ...steer, sending: true }] };
  const { byRun, pending } = queue.timelineSteers(lane);
  const active = { ...run, events: [command, { type: 'user_steer_pending', messageId: steer.id, at: steeredAt }] };
  queue.anchorPendingSteers(active, byRun, pending);
  const { activity } = window.convokeResponseActivity.render({ run: active, key: 'cancel', agentId: 'lead',
    live: true, text: '', steers: byRun.get(run.id), formatMarkup });
  const find = node => node.className === 'message-cancel-steer' ? node : node.children.map(find).find(Boolean);
  const button = find(activity);
  assert.equal(button.textContent, 'Cancel');
  await button.dispatch('click');
  assert.deepEqual({ ...removed[0] }, { id: lane.id, agentId: 'lead', messageId: steer.id, cancelSteer: true });
  lane.queuedMessages[0].steerSubmitted = true;
  const waiting = queue.steeringMessage(queue.timelineSteers(lane).pending.get(steer.id), 'submitted');
  assert.equal(find(waiting), undefined);
  assert.ok(labels(waiting).includes('Steering…'));
});

test('each delivered steer reopens one Claude display summary even across tools and in completed chats', () => {
  const next = { ...steer, id: 'next', text: 'Check again.' };
  const part = { type: 'reasoning_delta', provider: 'claude', displaySummary: true, agentId: 'lead' };
  const events = [
    { type: 'assistant_commentary', text: 'Starting.', sectionId: 'initial' },
    { type: 'user_steer_pending', messageId: steer.id },
    command,
    { ...part, sectionId: 'a', text: 'The other ' },
    { ...part, sectionId: 'a', text: 'folder is empty.\n\nI’m weighing alternatives.' },
    { ...part, sectionId: 'b', text: 'Another aside.' },
    { type: 'user_steer_pending', messageId: next.id },
    { ...part, sectionId: 'c', displaySummary: false, text: 'Not a display summary.' },
    { ...part, sectionId: 'd', text: 'Still empty.' },
  ];
  const options = { run: { ...run, events }, key: 'after-steer', agentId: 'lead', steers: [steer, next], formatMarkup };
  const view = window.convokeResponseActivity;
  const visible = labels(view.render({ ...options, live: true }).activity);
  assert.deepEqual(visible.filter(label => !['Activity', 'Thought', 'Thinking'].includes(label)),
    ['Starting.', steer.text, 'The other folder is empty.', next.text, 'Still empty.']);
  const finished = { ...options, run: { ...options.run, status: 'completed', finishedAt }, text: 'Done.' };
  assert.deepEqual(labels(view.render(finished).activity),
    ['Starting.', 'The other folder is empty.', 'Still empty.', 'Done.']);
  const history = labels(view.history({ ...finished, omitTranscript: true }).body);
  assert.ok(!history.includes('Still empty.') && !history.includes('The other folder is empty.'));
  assert.ok(history.indexOf(steer.text) !== -1 && history.indexOf(steer.text) < history.indexOf(next.text));
});

test('pending steers, ordinary answers and repeated answer text do not expose an extra summary', () => {
  const events = [{ type: 'assistant_commentary', text: 'Starting.', sectionId: 'intro' },
    { type: 'user_steer_pending', messageId: steer.id },
    { type: 'reasoning_delta', provider: 'claude', displaySummary: true, sectionId: 'a', text: 'A separate thought.' }];
  const options = { run: { ...run, events }, key: 'pending-steer', agentId: 'lead', live: true, formatMarkup };
  const render = (message, text = '') => labels(window.convokeResponseActivity.render({ ...options, steers: [message], text }).activity);
  assert.ok(!render({ ...steer, deliveryStatus: 'Steering…' }).includes('A separate thought.'));
  assert.equal(render(steer, 'A separate thought.').filter(t => t === 'A separate thought.').length, 1);
  events.splice(2, 0, { type: 'assistant_commentary', text: 'Got it.', sectionId: 'answer' });
  assert.ok(!render(steer).includes('A separate thought.'));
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

test('a completed turn keeps the steer inside work history and the preview outside it', () => {
  const before = 'Checking the map.', photo = '[Daytime town](docs/v2/lead/town.jpg)';
  const events = [
    { type: 'assistant_commentary', sectionId: 'before', agentId: 'lead', at: startedAt, text: before },
    { type: 'user_steer_pending', agentId: 'lead', messageId: steer.id, at: steeredAt },
    { type: 'assistant_commentary', sectionId: 'after', agentId: 'lead', at: finishedAt, text: photo },
  ];
  const options = { run: { ...run, status: 'completed', finishedAt, events }, agentId: 'lead', key: 'closed', steers: [steer], formatMarkup };
  const activity = window.convokeResponseActivity;
  assert.deepEqual(labels(activity.render({ ...options, text: 'Done' }).activity), [before, photo, 'Done']);
  assert.deepEqual(labels(activity.history({ ...options, text: 'Done', omitTranscript: true }).body), [steer.text]);
  const final = 'Done. [The map](docs/v2/lead/town.jpg)';
  assert.deepEqual(labels(activity.render({ ...options, text: final }).activity), [before, final]);
  assert.deepEqual(labels(activity.render({ ...options, steers: [], text: 'Done' }).activity), [photo, 'Done']);
});

test('a saved answer that joins two streamed replies shows both, with its steer in work history', () => {
  const events = [
    { type: 'text_delta', sectionId: 'a', agentId: 'lead', at: startedAt, text: 'First reply.' },
    { type: 'user_steer_pending', agentId: 'lead', messageId: steer.id, at: steeredAt },
    { type: 'text_delta', sectionId: 'b', agentId: 'lead', at: finishedAt, text: 'Next reply.' },
  ];
  const options = { run: { ...run, status: 'completed', finishedAt, events }, agentId: 'lead', key: 'joined', steers: [steer],
    text: 'First reply.\n\nNext reply.', formatMarkup };
  const result = window.convokeResponseActivity.render(options);
  assert.deepEqual(labels(result.activity), ['First reply.', 'Next reply.']);
  assert.deepEqual(labels(window.convokeResponseActivity.history({ ...options, omitTranscript: true }).body), [steer.text]);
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
    { ...message, status: 'steered', conversationId: 'design', conversationTitle: 'Design', messageId: 'accepted' },
    { ...message, status: 'replied', conversationId: 'design', conversationTitle: 'Design', messageId: 'answered' },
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
    'Sent to Design', 'Chat unavailable', 'Received a reply from Design', 'Chat unavailable',
  ]);
  assert.deepEqual(targets, [
    ['research', undefined, 'sent-message'], ['design', undefined, 'queued-message'], ['implementation', undefined, 'steer-request'],
    ['implementation', 'worker', 'retained-message'], ['review', undefined, 'unconfirmed-message'],
    ['design', undefined, 'accepted'], ['design', undefined, 'answered'],
  ]);
});

function createQueue(options) {
  function queueElement(tagName) {
    const row = element(tagName);
    row.classList.toggle = () => {};
    row.matches = () => false;
    row.contains = node => row === node || row.children.some(child => child.contains?.(node));
    row.focus = () => { document.activeElement = row; };
    row.closest = () => ({ querySelector: selector => selector === '.composer textarea' ? composer : null });
    row.querySelector = selector => {
      assert.equal(selector, 'button[aria-disabled="false"]:not([hidden])');
      function find(node) {
        if (node.tagName === 'button' && !node.hidden && node.getAttribute('aria-disabled') === 'false') return node;
        return node.children?.map(find).find(Boolean);
      }
      return find(row);
    };
    row.insertBefore = (child, next) => {
      child.parentNode = row;
      row.children.splice(next ? row.children.indexOf(next) : row.children.length, 0, child);
    };
    row.remove = () => {
      row.parentNode.children.splice(row.parentNode.children.indexOf(row), 1);
      row.parentNode = null;
    };
    row.moveBefore = (child, next) => {
      child.remove();
      row.insertBefore(child, next);
    };
    return row;
  }
  const document = { createElement: queueElement, createElementNS: queueElement };
  const composer = queueElement('textarea');
  const queueWindow = { convokeMessageActions: {
    crossChatSender: participant => participant?.id === 'convoke-agent' ? participant.name : '',
  } };
  vm.runInNewContext(fs.readFileSync(require.resolve('./follow-up-queue'), 'utf8'), { window: queueWindow, document });
  const queue = queueWindow.convokeFollowUpQueue.create(options);
  return { queue, document, composer, list: queue.box.children[1], followUps: queueWindow.convokeFollowUpQueue };
}

test('rapid composer sends appear in submission order and dispatch serially through failures', async () => {
  const { followUps } = createQueue({});
  const group = { entries: new Map() };
  const receipt = Promise.withResolvers();
  const dispatched = [];
  const initial = { id: 'first', after: 'history', text: 'First', deliveryStatus: 'Sending…' };
  const steering = { id: 'second', after: 'history', text: 'Second', deliveryStatus: 'Steering…' };
  const third = { id: 'third', after: 'history', text: 'Third', deliveryStatus: 'Steering…' };
  const first = followUps.enqueueComposerSend(group, initial, () => {
    dispatched.push(initial.id);
    return receipt.promise;
  });
  const second = followUps.enqueueComposerSend(group, steering, () => dispatched.push(steering.id));
  const last = followUps.enqueueComposerSend(group, third, () => dispatched.push(third.id));

  const lane = { messages: [{ id: 'history' }] };
  assert.deepEqual(Array.from(followUps.pendingComposerMessages(lane, group)), [initial, steering, third]);
  assert.deepEqual(Array.from(followUps.pendingComposerMessages(lane)), []);
  await Promise.resolve();
  assert.deepEqual(dispatched, ['first']);
  assert.deepEqual(Array.from(followUps.pendingComposerMessages({ ...lane, queuedMessages: [{ id: 'second' }] }, group)), [initial, third]);
  lane.messages.push({ id: 'first' });
  assert.deepEqual(Array.from(followUps.pendingComposerMessages(lane, group)), [steering, third]);
  lane.messages.pop();
  receipt.reject(new Error('Send failed'));
  await assert.rejects(first, /Send failed/);
  await Promise.all([second, last]);
  assert.deepEqual(dispatched, ['first', 'second', 'third']);
  assert.equal(group.entries.size, 0);
});

test('queued sends appear before persistence, stay in their own chat, and reconcile by ID', () => {
  const { queue, list, followUps } = createQueue({});
  const old = { id: 'older', text: 'Before' };
  const lane = { queuedMessages: [old], messages: [] };
  const pending = followUps.pendingIds(lane, new Map());
  const finish = followUps.stage('chat', 'next', 'After', 0);
  const paint = key => queue.render(followUps.visibleMessages(key, lane, pending));
  paint('chat');
  assert.equal(list.children.length, 2);
  const row = list.children[1];
  assert.equal(row.children[1].textContent, 'Saving…');
  assert.equal(row.children[2].children[1].getAttribute('aria-disabled'), 'true');
  assert.equal(followUps.visibleMessages('other', lane, pending).length, 1);
  lane.queuedMessages.push({ id: 'next', text: 'After' });
  paint('chat');
  assert.equal(list.children.length, 2);
  finish();
  paint('chat');
  assert.equal(list.children[1], row);
  assert.equal(row.children[1].hidden, true);
  const cancel = followUps.stage('chat', 'failed', '', 2);
  paint('chat');
  assert.equal(list.children.length, 3);
  lane.messages.push({ id: 'failed' });
  paint('chat');
  assert.equal(list.children.length, 2);
  cancel();
  paint('chat');
  assert.equal(list.children.length, 2);
});

const heldMessage = { id: 'retained', text: 'Review both changes.\nCheck the build.', deliveryStatus: 'manual',
  participant: { id: 'convoke-agent', name: 'Research' } };

test('shows Send under a held agent message and preserves it when sending fails', async () => {
  const receipt = Promise.withResolvers();
  const sent = [];
  const errors = [];
  const { queue, list } = createQueue({
    onRetry: id => { sent.push(id); return receipt.promise; },
    onRemove: assert.fail,
    onError: error => errors.push(error.message),
  });
  const message = heldMessage;
  const older = { ...message, id: 'old', deliveryStatus: undefined };
  queue.render([message, older]);
  const [held, old] = list.children;
  const [preview, status, actions] = held.children;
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
  await actions.children[1].dispatch('click');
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

test('dismisses a held agent message immediately and keeps it hidden through stale snapshots', async () => {
  const receipt = Promise.withResolvers();
  const removed = [];
  const { queue, list, document } = createQueue({
    onRemove: id => { removed.push(id); return receipt.promise; },
    onRetry: assert.fail,
    onError: assert.fail,
  });
  const next = { id: 'next', text: 'Share the results.' };
  queue.render([heldMessage, next]);
  const [held, remaining] = list.children;
  const send = held.children[0].children[1].children[2];
  const remove = held.children[2].children[1];
  remove.focus();

  const dismiss = remove.dispatch('click');
  assert.deepEqual(removed, [heldMessage.id]);
  assert.deepEqual(list.children, [remaining]);
  assert.equal(document.activeElement, remaining.children[2].children[1]);
  queue.render([structuredClone(heldMessage), next]);
  assert.deepEqual(list.children, [remaining]);
  await remove.dispatch('click');
  await send.dispatch('click');
  assert.deepEqual(removed, [heldMessage.id]);

  receipt.resolve();
  await dismiss;
  assert.deepEqual(list.children, [remaining]);
});

test('restores the newest queue state after dismiss fails and leaves focus in the composer', async () => {
  const receipt = Promise.withResolvers();
  const errors = [];
  const { queue, list, document, composer } = createQueue({
    onRemove: () => receipt.promise,
    onRetry: assert.fail,
    onError: error => errors.push(error.message),
  });
  queue.render([heldMessage]);
  const remove = list.children[0].children[2].children[1];
  remove.focus();
  const dismiss = remove.dispatch('click');
  assert.equal(queue.box.hidden, true);
  assert.equal(document.activeElement, composer);
  queue.render([{ ...heldMessage, deliveryStatus: 'unconfirmed' }]);
  assert.equal(queue.box.hidden, true);

  receipt.reject(new Error('Could not save the queue'));
  await dismiss;
  assert.deepEqual(errors, ['Could not save the queue']);
  assert.equal(queue.box.hidden, false);
  assert.equal(document.activeElement, composer);
  assert.equal(list.children[0].children[1].textContent, 'Delivery unconfirmed');
  assert.equal(list.children[0].children[2].children[1].getAttribute('aria-disabled'), 'false');
});

test('a visual question keeps its preview, worker identity and answer actions across updates', async () => {
  const host = element('div');
  const update = window.convokeAgentQuestion.create(host);
  const question = { id: 'visual', prompt: 'Is `renders/preview.png` right?', askedByAgentId: 'artist', options: ['Yes', 'No'] };
  const lane = { id: 'chat', runs: [{ ...run, id: 'run', pendingQuestion: question }] };
  const calls = [], answers = [];
  const options = { id: 'chat', lane, onError: assert.fail, onAnswer: payload => answers.push({ ...payload }),
    formatReplyMarkup(text, turn) { calls.push([text, { ...turn }]); return element('img'); } };
  update(options);
  update(options);
  const card = host.firstElementChild;
  assert.equal(card.firstElementChild.firstElementChild.tagName, 'img');
  lane.runs[0].status = 'waiting_for_input';
  lane.messages = [{ role: 'assistant', runId: 'run', question }];
  update(options);
  assert.equal(host.firstElementChild, card);
  assert.deepEqual(calls, [[question.prompt, { id: 'chat', runId: 'run', agentId: 'artist' }]]);
  card.children[1].firstElementChild.dispatch('click');
  await Promise.resolve();
  assert.deepEqual(answers, [{ runId: 'run', questionId: 'visual', text: 'Yes' }]);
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

test('shows and submits an open-ended question from a legacy waiting worker turn', () => {
  const host = element('div');
  const answer = [];
  const lane = { agentId: 'worker', runs: [{ id: 'worker-turn', status: 'waiting_for_input' }], messages: [{
    role: 'assistant', runId: 'worker-turn', requiresInput: true, text: 'I prepared the drafts.\n\nWhich folder should I use?\n\nI can continue after that.',
  }] };
  assert.equal(window.convokeAgentQuestion.unanswered(lane).question.prompt, 'Which folder should I use?');
  window.convokeAgentQuestion.create(host)({ id: 'chat', lane, onAnswer: payload => answer.push({ ...payload }), onError: assert.fail });
  const [prompt, form] = host.firstElementChild.children;
  assert.equal(prompt.textContent, 'Which folder should I use?');
  assert.equal(form.hidden, false);
  form.firstElementChild.value = 'Drafts';
  form.dispatch('submit');
  assert.deepEqual(answer, [{ runId: 'worker-turn', questionId: undefined, text: 'Drafts' }]);
});

test('identifies the sub-agent asking a question through the main turn', () => {
  const host = element('div');
  const question = { id: 'question', prompt: 'Which map should I open?', askedByAgentId: 'worker' };
  const lane = { runs: [{ ...run, id: 'lead-turn', pendingQuestion: question }] };
  window.convokeAgentQuestion.create(host)({ id: 'chat', lane, describeAsker: id => id === 'worker' ? 'Researcher' : '',
    onAnswer: assert.fail, onError: assert.fail });
  assert.deepEqual(labels(host.firstElementChild), ['From Researcher', question.prompt, 'Send']);
});

function questionComposerInput() {
  const form = element('form');
  const input = element('textarea');
  const attributes = new Map();
  const classes = new Set();
  let banner;
  form.classList = { add: name => classes.add(name), remove: name => classes.delete(name) };
  Object.assign(input, { form, value: 'Existing draft', selectionStart: 1, selectionEnd: 4, selectionDirection: 'backward',
    scrollTop: 8, scrollLeft: 0,
    setSelectionRange(start, end, direction) { Object.assign(this, { selectionStart: start, selectionEnd: end, selectionDirection: direction }); },
    before(node) { banner = node; },
    setAttribute: (name, value) => attributes.set(name, value),
    getAttribute: name => attributes.get(name) ?? null,
    removeAttribute: name => attributes.delete(name),
    focus() { questionDocument.activeElement = this; },
  });
  return { input, classes, get banner() { return banner; } };
}

test('uses the normal composer for Other and restores its draft on cancel, chat switch, and submit', async () => {
  const fixture = questionComposerInput();
  const { input, classes } = fixture;
  const host = element('div');
  const composer = window.convokeAgentQuestion.createComposer({ input, canOpen: () => true, onChange() {} });
  const update = window.convokeAgentQuestion.create(host, composer);
  const question = { id: 'composer-question', prompt: 'Where should I save it?', options: ['Home'] };
  const lane = { runs: [{ ...run, id: 'composer-run', pendingQuestion: question }] };
  const answers = [];
  const receipt = Promise.withResolvers();
  const actions = { onAnswer: payload => { answers.push({ ...payload }); return receipt.promise; }, onError: assert.fail };
  const { banner } = fixture;
  const open = () => host.firstElementChild.children[1].children[1].dispatch('click');
  const key = name => {
    const event = { key: name, preventDefault() { this.defaultPrevented = true; } };
    composer.handleKey(event, candidate => candidate.key === 'Enter');
    return event.defaultPrevented;
  };
  const checkDraft = () => {
    assert.equal(composer.active, false);
    assert.equal(input.value, 'Existing draft');
    assert.deepEqual([input.selectionStart, input.selectionEnd, input.selectionDirection], [1, 4, 'backward']);
    assert.equal(input.scrollTop, 8);
    assert.equal(banner.hidden, true);
    assert.equal(classes.has('composer-answering'), false);
  };

  update({ ...actions, id: 'chat', lane });
  open();
  assert.equal(questionDocument.activeElement, input);
  assert.equal(banner.firstElementChild.textContent, 'Answering a question');
  assert.equal(classes.has('composer-answering'), true);
  assert.equal(input.value, '');
  input.value = 'Discard this answer';
  assert.equal(key('Escape'), true);
  checkDraft();

  open();
  input.value = 'Do not copy to the next chat';
  update({ ...actions, id: 'another-chat' });
  checkDraft();

  update({ ...actions, id: 'chat', lane });
  open();
  input.value = '  On the desktop  ';
  assert.equal(key('Enter'), true);
  checkDraft();
  assert.deepEqual(answers, [{ runId: 'composer-run', questionId: 'composer-question', text: 'On the desktop' }]);
  assert.equal(host.hidden, true);
  update({ ...actions, id: 'chat', lane });
  assert.equal(host.hidden, true);
  receipt.resolve();
  await receipt.promise;
  assert.equal(host.hidden, true);

  lane.runs[0].pendingQuestion = { ...question, id: 'retry' };
  let failure;
  update({ id: 'chat', lane, onAnswer: async () => { throw Error('Offline'); }, onError: error => { failure = error; } });
  open();
  input.value = 'Try this answer';
  const retry = composer.submit();
  assert.equal(host.hidden, true);
  await retry;
  assert.equal(failure.message, 'Offline');
  assert.equal(host.hidden, false);
  open();
  assert.equal(input.value, 'Try this answer');
  key('Escape');
  checkDraft();
  delete questionDocument.activeElement;
});

test('finishes dictation in the answer composer before sending its text and attachments', async () => {
  const { input } = questionComposerInput();
  const host = element('div');
  const answers = [];
  const uploads = [];
  const files = new Map([[undefined, [{ id: 'regular-file' }]]]);
  const answerFiles = [{ id: 'answer-file' }];
  const receipt = Promise.withResolvers();
  let capturing = true;
  const voice = {
    get busy() { return capturing; },
    get state() { return capturing ? 'recording' : 'idle'; },
    async finish() {
      await receipt.promise;
      if (capturing) input.value = 'Use the attached plan';
      capturing = false;
    },
    cancel() { capturing = false; },
  };
  const attachments = {
    visible: () => files.get(composer.attachmentKey) ?? [],
    beginSend(ids) {
      uploads.push([...ids]);
      return sent => uploads.push(sent);
    },
    discard: key => files.delete(key),
  };
  const composer = window.convokeAgentQuestion.createComposer({ input, canOpen: () => true, onChange() {},
    getDictation: () => voice, getAttachments: () => attachments });
  const update = window.convokeAgentQuestion.create(host, composer);
  const question = { id: 'dictated-question', prompt: 'Which plan?', options: ['First'] };
  const lane = { runs: [{ ...run, id: 'dictated-run', pendingQuestion: question }] };
  update({ id: 'chat', lane, onAnswer: payload => answers.push({ ...payload }), onError: assert.fail });
  host.firstElementChild.children[1].children[1].dispatch('click');
  assert.deepEqual(attachments.visible(), []);
  files.set(composer.attachmentKey, answerFiles);

  const sending = composer.submit();
  assert.equal(composer.transcribing, true);
  assert.deepEqual(answers, []);
  receipt.resolve();
  await sending;

  assert.deepEqual(answers, [{ runId: 'dictated-run', questionId: 'dictated-question', text: 'Use the attached plan', attachments: answerFiles }]);
  assert.deepEqual(uploads, [['answer-file'], true]);
  assert.equal(input.value, 'Existing draft');
  assert.deepEqual(attachments.visible(), [{ id: 'regular-file' }]);
  delete questionDocument.activeElement;
});

test('cancels answer dictation when leaving a question and discards its attachments', async () => {
  const { input } = questionComposerInput();
  const host = element('div');
  const receipt = Promise.withResolvers();
  const discarded = [];
  let cancelled = false;
  const voice = { busy: true, state: 'transcribing', finish: () => receipt.promise, cancel() { cancelled = true; } };
  const composer = window.convokeAgentQuestion.createComposer({ input, canOpen: () => true, onChange() {},
    getDictation: () => voice, getAttachments: () => ({ discard: key => discarded.push(key) }) });
  const update = window.convokeAgentQuestion.create(host, composer);
  const question = { id: 'cancelled-question', prompt: 'Where?', options: ['Home'] };
  update({ id: 'chat', lane: { runs: [{ ...run, id: 'cancelled-run', pendingQuestion: question }] }, onAnswer: assert.fail, onError: assert.fail });
  host.firstElementChild.children[1].children[1].dispatch('click');
  const originalKey = composer.attachmentKey;
  const sending = composer.submit();
  update({ id: 'next-chat' });
  assert.equal(cancelled, true);
  assert.deepEqual(discarded, [originalKey]);
  receipt.resolve();
  await sending;
  assert.equal(input.value, 'Existing draft');
  delete questionDocument.activeElement;
});

test('model dividers ignore identical display labels but preserve real model and provider changes', () => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('./pickers'), 'utf8'), context);
  const { modelChanged } = context.window.convokePickers;
  const opus = { provider: 'claude', model: 'opus', label: 'Opus 5.6' };
  const label = selection => selection.label;
  assert.equal(modelChanged(null, opus, label), false);
  assert.equal(modelChanged(opus, { ...opus, model: 'claude-opus-5-6' }, label), false);
  assert.equal(modelChanged(opus, { ...opus, model: 'default', label: ' Opus  5.6 ' }, label), false);
  assert.equal(modelChanged(opus, { ...opus, model: 'sonnet', label: 'Sonnet 5.5' }, label), true);
  assert.equal(modelChanged(opus, { ...opus, provider: 'other' }, label), true);
});

test('provider footer uses live connections, never cached usage or placeholder providers', () => {
  const footer = element('footer');
  const context = {
    window: { convokeUsageData: {}, addEventListener() {}, setInterval() {} },
    document: { getElementById: () => footer, createElement: element, createElementNS: (_, tag) => element(tag) },
  };
  for (const script of ['./pickers', './usage']) {
    vm.runInNewContext(fs.readFileSync(require.resolve(script), 'utf8'), context);
  }
  const render = providers => {
    context.window.convokeUsage.render({ providers, providerUsage: [{ id: 'claude' }, { id: 'codex' }] });
    return footer.children.find(item => item.className === 'cvu-footer-cards');
  };
  const ready = id => ({ id, installed: true, authenticated: true, status: 'ready' });
  assert.equal(render([]).hidden, true);
  const claude = ready('claude');
  const codex = ready('codex');
  const ag = { ...ready('ag'), kind: 'antigravity', label: 'Google Antigravity' };
  const cards = render([ag, codex, claude]);
  assert.equal(cards.hidden, false);
  assert.deepEqual(cards.children.map(item => item.children[1].textContent), ['Claude', 'Codex', 'Google Antigravity']);
  const iconClass = cards.children[2].children[0].getAttribute('class');
  assert.ok(!cards.children[2].className.split(' ').includes(iconClass));
  render([{ ...claude, authenticated: false }, { ...codex, status: 'stale' }, ag]);
  assert.deepEqual(cards.children.map(item => item.children[1].textContent), ['Google Antigravity']);
  render([{ ...ag, status: 'checking' }, { ...codex, installed: false }]);
  assert.equal(cards.hidden, true);
  assert.equal(cards.children.length, 0);
});

test('ordinary composer replies target only the current unanswered question', () => {
  const { composerReply, create } = window.convokeAgentQuestion;
  const lane = { runs: [{ id: 'turn', status: 'running', pendingQuestion: { id: 'q', prompt: 'Continue?' } }] };
  assert.deepEqual({ ...composerReply(lane, 'Go ahead') }, { runId: 'turn', questionId: 'q' });
  assert.equal(composerReply(lane, ''), undefined);
  lane.runs[0].pendingQuestion.answerPending = true;
  assert.equal(composerReply(lane, 'More'), undefined);
  const host = element('div');
  create(host, {})({ id: 'chat', lane, onAnswer: assert.fail });
  assert.equal(host.hidden, true);
  lane.runs.push({ id: 'next', status: 'running' });
  assert.equal(composerReply(lane, 'More'), undefined);
});

test('inline slash commands complete and run without submitting or replacing the draft', async () => {
  const make = tag => Object.assign(element(tag), { scrollIntoView() {}, removeAttribute() {} });
  const input = Object.assign(make('textarea'), new EventTarget());
  const events = new EventTarget();
  input.addEventListener = events.addEventListener.bind(events);
  input.dispatchEvent = events.dispatchEvent.bind(events);
  input.setSelectionRange = (start, end) => { input.selectionStart = start; input.selectionEnd = end; };
  const form = make('form');
  const document = { activeElement: input, createElement: make, createElementNS: (_, tag) => make(tag) };
  const window = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('./slash-commands'), 'utf8'), { document, window, Event });
  let runs = 0;
  window.convokeSlashCommands.attach({ form, input, commands: () => [
    { id: 'reasoning', label: '/reasoning', items: () => [{ id: 'high', label: 'High', run: () => runs++ }] },
  ] });
  function type(value, caret = value.length) {
    input.value = value;
    input.setSelectionRange(caret, caret);
    input.dispatchEvent(new Event('input'));
  }
  const key = key => !input.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key }));
  type('Keep this /rea');
  assert.ok(key('Tab'));
  assert.equal(input.value, 'Keep this /reasoning ');
  assert.ok(key('Enter'));
  assert.equal(input.value, 'Keep this');
  assert.equal(runs, 1);
  type('Before /rea after', 11);
  assert.ok(key('Tab'));
  assert.ok(key('Escape'));
  assert.equal(input.value, 'Before /rea after');
  assert.ok(key('Enter'));
  assert.ok(key('Tab'));
  assert.equal(input.value, 'Before after');
  assert.equal(input.selectionStart, 6);
  type('First line\nNext /reasoning high');
  assert.ok(key('Enter'));
  assert.equal(input.value, 'First line\nNext');
  assert.equal(runs, 3);
  for (const text of ['https://example.org/rea', 'file /usr/rea', 'Keep /unknown']) {
    type(text);
    assert.equal(key('Enter'), false);
    assert.equal(input.value, text);
  }
});

test('token badges use provisional counts until OpenCode reports its cumulative total', () => {
  const window = { convokeTokenTotals: require('./token-totals') };
  const document = {createElement:()=>({dataset:{},setAttribute(){},append(child){this.child=child;}})};
  vm.runInNewContext(fs.readFileSync(require.resolve('./response-activity'),'utf8'),{document,window});
  const run = {events:[]};
  const label = (type,usage) => {
    run.events.push({type,usage,callId:'one'});
    return window.convokeResponseActivity.metadata({run,agentId:'lead',key:'one',text:'',live:type!=='provider_call_finished'}).child.textContent;
  };
  assert.equal(label('usage',{estimatedTokens:15}),'~15 tokens');
  assert.equal(label('usage',{totalTokens:40,estimatedTokens:5}),'~45 tokens');
  assert.equal(label('provider_call_finished',{totalTokens:51}),'51 tokens');
});

test('API badge replaces streaming estimates with cumulative receipts and separates subscription costs', () => {
  const lookup = id => ({ kind: id === 'api' ? 'openai' : id });
  const main = { agentId: 'lead', callId: 'one', provider: 'api', model: 'gpt-6.2-sol' };
  const run = { status: 'running', agents: [{ id: 'lead', text: 'a'.repeat(400) }], events: [
    { ...main, type: 'provider_call_started' }, { ...main, type: 'usage', usage: { estimatedTokens: 1000 } },
  ] };
  const badge = () => window.convokeResponseActivity.metadata({ run, key: 'api', live: run.status === 'running',
    totals: window.convokeTokenTotals.turn(run, lookup) }).children[1];
  assert.equal(badge().textContent, '~$0.0030');
  run.agents[0].text = 'a'.repeat(800);
  assert.equal(badge().textContent, '~$0.0040');
  run.events.push({ ...main, type: 'usage', usage: { inputTokens: 10000, cachedInputTokens: 10000, outputTokens: 200 } });
  assert.equal(badge().textContent, '~$0.0030');
  run.events.push({ ...main, type: 'provider_call_finished', usage: { totalTokens: 12000, estimatedCostUsd: 0.07 } },
    { type: 'provider_call_finished', agentId: 'subscription', provider: 'codex', usage: { totalTokens: 200, estimatedCostUsd: 15 } },
    { type: 'provider_call_finished', agentId: 'sub', provider: 'openrouter', usage: { totalTokens: 100, reportedCostUsd: 0.03 } });
  run.status = 'completed';
  assert.equal(badge().textContent, '~$0.1000');
  const worker = id => window.convokeResponseActivity.metadata({ run, key: id, agentId: id, lookupProvider: lookup }).children[1];
  assert.equal(worker('subscription'), undefined);
  assert.equal(worker('sub').textContent, '$0.0300');
  run.events.push({ ...main, type: 'provider_call_finished', callId: 'second', model: 'unknown', usage: { totalTokens: 5 } });
  assert.equal(badge().textContent, '~$0.1000+');
});

test('OpenRouter badge uses advertised rates until the actual charge arrives', () => {
  const { modelRow } = require('../providers/hosted-catalog');
  const model = modelRow('openrouter', { id: 'vendor/model', pricing: { prompt: '0.000002', completion: '0.00001' } });
  const lookup = () => ({ kind: 'openrouter', models: [model] });
  const event = { provider: 'connection-one', model: model.id, callId: 'one' };
  const run = { status: 'running', events: [{ ...event, type: 'usage', usage: { estimatedTokens: 1000 } }] };
  const cost = () => window.convokeResponseActivity.metadata({ run, key: 'router', text: 'a'.repeat(400),
    live: run.status === 'running', lookupProvider: lookup }).children[1];
  assert.equal(cost().textContent, '~$0.0030');
  run.events.push({ ...event, type: 'provider_call_finished', usage: { totalTokens: 1130, reportedCostUsd: 0.0022 } });
  run.status = 'completed';
  assert.equal(cost().textContent, '$0.0022');
  assert.match(cost().title, /Reported API cost/);
});

test('turn badge resets between replies and counts each main and worker call once', () => {
  const receipt = (agentId, totalTokens, phase) => ({ type: 'provider_call_finished', agentId, callId: 'same', phase, usage: { totalTokens } });
  const first = { id: 'one', events: [receipt('lead', 1000, 'planning'), receipt('worker', 300)], usage: { totalTokens: 1300 } };
  const run = { id: 'two', status: 'running', events: [
    receipt('lead', 100), { type: 'usage', agentId: 'worker', callId: 'same', usage: { totalTokens: 40 } },
    { type: 'native_worker_usage', workerId: 'child', tokens: 2 },
    { type: 'native_worker_usage', workerId: 'child', tokens: 35 },
  ], nativeWorkers: [{ id: 'child', text: 'Already included.' }] };
  const { turn } = window.convokeTokenTotals;
  assert.equal(turn(first).main, 1000);
  assert.equal(turn(first).workers, 300);
  assert.equal(turn({ status: 'running', events: [] }), null);
  const badge = () => window.convokeResponseActivity.metadata({
    run, key: 'two', agentId: 'lead', totals: turn(run),
  }).firstElementChild;
  assert.equal(badge().textContent, '~175 tokens');
  run.events.push(receipt('worker', 60));
  assert.equal(badge().textContent, '195 tokens');
  assert.equal(badge().title, '195 tokens total | 100 tokens main agent | 95 tokens subagents');
  assert.equal(badge().getAttribute('aria-label'), badge().title);
  assert.equal(turn(first).workers, 300);
  const sub = window.convokeResponseActivity.metadata({ run, key: 'worker', agentId: 'worker' }).firstElementChild;
  assert.equal(sub.textContent, '60 tokens');
});

test('missing native worker usage stays approximate and is replaced by the receipt', () => {
  const run = { agents: [{ id: 'lead', usage: { totalTokens: 20 } }, { id: 'a', usage: { totalTokens: 25 } }],
    usage: { totalTokens: 45 }, nativeWorkers: [{ id: 'native', text: 'abcdefgh' }] };
  const badge = () => window.convokeResponseActivity.metadata({ run, agentId: 'lead', key: 'mixed' }).firstElementChild;
  assert.equal(badge().textContent, '~47 tokens');
  run.events = [{ type: 'native_worker_usage', workerId: 'native', tokens: 100 }];
  assert.equal(badge().textContent, '145 tokens');
});

test('only Ctrl+Enter queues a separate message while a live or completed question is unanswered', () => {
  const { queueShortcut } = window.convokeAgentQuestion;
  const event = { key: 'Enter', ctrlKey: true };
  const question = { id: 'q', prompt: 'Continue?' };
  const run = { id: 'turn', status: 'running', pendingQuestion: question };
  const lane = { runs: [run], messages: [{ role: 'assistant', runId: run.id, question }] };
  for (const status of ['running', 'waiting_for_input']) {
    run.status = status;
    assert.deepEqual({ ...queueShortcut(event, lane) }, { runId: 'turn', questionId: 'q', queueOnly: true });
    for (const modifiers of [{ ctrlKey: false }, { shiftKey: true }, { isComposing: true }, { repeat: true }, { defaultPrevented: true }]) {
      assert.equal(queueShortcut({ ...event, ...modifiers }, lane), undefined);
    }
  }
  run.status = 'completed';
  assert.equal(queueShortcut(event, lane), undefined);
});

test('a picture an agent read appears as a viewed image and loads only when opened', async () => {
  const requests = [], galleries = [];
  const window = { convokeStreamingText: { forTurn: () => (_key, markup) => markup },
    convoke: { replyMedia: async query => { requests.push(query); return { url: 'convoke-media://file/one' }; } },
    convokeReplyMedia: { register: (_row, images) => galleries.push(images) } };
  vm.runInNewContext(fs.readFileSync(require.resolve('./response-activity'), 'utf8'), {
    window, markdown: require('./markdown'), document: { createElement: element, createElementNS: element },
  });
  const read = (file, tool = 'Read') => ({ type: 'workspace_file', tool, agentId: 'lead', path: file });
  const run = { id: 'viewed-run', status: 'running', agents: [{ id: 'lead', role: 'lead' }],
    events: [read('C:\\work\\notes.txt'), read('C:\\work\\r2.png')] };
  const { activity } = window.convokeResponseActivity.render({ run, agentId: 'lead', key: 'viewed', live: true,
    formatMarkup: text => element(text) });
  const all = node => [node, ...node.children.flatMap(all)];
  // While a turn is live, consecutive steps sit inside one "Activity" row.
  all(activity).find(node => node.tagName === 'details' && node.children[0].children.some(child => child.textContent === 'Activity')).expand();
  const viewed = all(activity).find(node => node.tagName === 'details' &&
    node.children[0].children.some(child => child.textContent === 'Viewed r2.png'));
  assert.ok(labels(activity).includes('Read notes.txt'));
  assert.equal(galleries[0][0].name, 'r2.png');
  assert.equal(requests.length, 0);
  viewed.expand();
  await new Promise(setImmediate);
  assert.equal(JSON.stringify(requests),
    JSON.stringify([{ runId: 'viewed-run', agentId: 'lead', reference: 'C:\\work\\r2.png', viewed: true }]));
  assert.equal(all(viewed).find(node => node.tagName === 'img').src, 'convoke-media://file/one');
});
