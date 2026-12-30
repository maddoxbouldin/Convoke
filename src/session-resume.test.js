'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkspace } = require('./workspace');
const { createSessionStore } = require('./session-store');
const { createOrchestrator } = require('./orchestration');
const { failureMarker, crashMarker, markerAllowed } = require('./session-resume');

const catalog = [{ id: 'codex', label: 'Codex', installed: true, authenticated: true,
  models: [{ id: 'default', label: 'Default', reasoningModes: [{ id: 'medium' }] }] }];
const lead = { provider: 'codex', model: 'default' };
const both = { sessionTracking: true, crashRecovery: true };

// Workspaces close before their folders go, since closing saves.
const cleanups = new WeakMap();
function cleanup(t) {
  if (!cleanups.has(t)) {
    const made = { workspaces: [], dirs: [] };
    cleanups.set(t, made);
    t.after(async () => {
      for (const workspace of made.workspaces) await workspace.close();
      for (const dir of made.dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
  }
  return cleanups.get(t);
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-resume-test-'));
  cleanup(t).dirs.push(dir);
  return dir;
}

// A turn that works until Convoke stops it.
const working = input => new Promise((resolve, reject) => {
  input.onEvent({ type: 'text_delta', text: 'Halfway there.' });
  input.signal.addEventListener('abort', () => reject(new Error('Run stopped.')), { once: true });
});
const done = async () => ({ text: 'Finished.' });

async function open(t, dataDir, adapter, settings, options = {}) {
  const calls = [];
  const providers = { list: async () => catalog, run: input => { calls.push(input); return adapter(input, calls.length); } };
  const workspace = createWorkspace({ dataDir, providers, store: createSessionStore(dataDir),
    orchestrator: createOrchestrator({ providers }), getSessionPreferences: () => settings, restartDelays: [0, 0, 0],
    connectionCheckDelay: 5, ...options });
  cleanup(t).workspaces.push(workspace);
  await workspace.refreshProviders();
  const chat = () => workspace.getState().conversations[0];
  const asked = () => chat().messages.filter(message => message.role === 'user').map(message => message.text);
  return { workspace, calls, chat, asked };
}

async function until(condition) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Timed out');
}

const settle = () => new Promise(resolve => setTimeout(resolve, 100));
const send = (workspace, text = 'Build the thing') => workspace.sendMessage({ id: null, text, lead });

test('reopening Convoke continues the agents that quitting stopped', async t => {
  const dataDir = tempDir(t);
  const first = await open(t, dataDir, working, both);
  send(first.workspace);
  await until(() => first.calls.length === 1);
  await first.workspace.close();

  const second = await open(t, dataDir, done, both);
  await until(() => second.chat().runs.length === 2 && second.chat().runs[1].status === 'completed');
  assert.deepEqual(second.asked(), ['Build the thing', 'Continue.']);
  assert.match(JSON.stringify(second.calls[0]), /Halfway there\./);
  await second.workspace.close();

  // Nothing is left waiting, so the next start stays quiet.
  const third = await open(t, dataDir, done, both);
  await settle();
  assert.equal(third.calls.length, 0);
});

test('nothing continues with the toggles off, or after the person pressed Stop', async t => {
  const off = tempDir(t);
  const first = await open(t, off, working, { sessionTracking: false, crashRecovery: true });
  send(first.workspace);
  await until(() => first.calls.length === 1);
  await first.workspace.close();
  const second = await open(t, off, done, both);
  await settle();
  assert.equal(second.calls.length, 0);

  const stopped = tempDir(t);
  const third = await open(t, stopped, working, both);
  send(third.workspace);
  await until(() => third.calls.length === 1);
  third.workspace.cancelRun({ id: third.chat().id, runId: third.chat().runs[0].id });
  await third.workspace.close();
  const fourth = await open(t, stopped, done, both);
  await settle();
  assert.equal(fourth.calls.length, 0);
});

test('a turn cut off by a crash continues at the next start', async t => {
  const dataDir = tempDir(t);
  const first = await open(t, dataDir, working, both);
  send(first.workspace);
  await until(() => first.calls.length === 1);
  await first.workspace.flush();
  // What a killed app leaves behind: a copy of the data taken mid-turn.
  const crashed = tempDir(t);
  fs.cpSync(dataDir, crashed, { recursive: true });

  const second = await open(t, crashed, done, { sessionTracking: false, crashRecovery: true });
  await until(() => second.chat().runs.length === 2 && second.chat().runs[1].status === 'completed');
  assert.deepEqual(second.asked(), ['Build the thing', 'Continue.']);
  assert.equal(second.chat().runs[1].recovery, 1);
});

test('a failed agent is restarted a limited number of times', async t => {
  const exit = async () => { throw new Error('Local CLI exited (1).'); };
  const once = await open(t, tempDir(t), (input, count) => count === 1 ? exit() : done(), both);
  send(once.workspace);
  await until(() => once.chat().runs.length === 2 && once.chat().runs[1].status === 'completed');
  assert.deepEqual(once.asked(), ['Build the thing', 'Continue.']);

  const always = await open(t, tempDir(t), exit, both);
  send(always.workspace);
  await until(() => always.calls.length === 4 && always.chat().runs.at(-1).finishedAt);
  await settle();
  assert.equal(always.calls.length, 4);

  for (const [message, settings] of [['Please sign in to Codex.', both], ['Local CLI exited (1).', { sessionTracking: true, crashRecovery: false }]]) {
    const quiet = await open(t, tempDir(t), async () => { throw new Error(message); }, settings);
    send(quiet.workspace);
    await until(() => quiet.chat()?.runs[0]?.finishedAt);
    await settle();
    assert.equal(quiet.calls.length, 1, message);
  }
});

test('restarts count afresh once a restarted turn was healthy', () => {
  const now = Date.now();
  const recent = { createdAt: new Date(now - 1000).toISOString(), recovery: 3 };
  const long = { createdAt: new Date(now - 3_600_000).toISOString(), recovery: 3 };
  assert.equal(failureMarker(recent, 'fetch failed', { now }), undefined);
  assert.equal(crashMarker(recent, now), undefined);
  assert.equal(failureMarker(long, 'fetch failed', { now }).attempt, 1);
  assert.equal(failureMarker(long, 'Invalid API key', { now }), undefined);
});

const dropped = async () => { throw new Error('API Error: Connection dropped (ECONNRESET). Check your network.'); };

test('a turn that lost the connection waits until it is back, then continues', async t => {
  let online = false, checks = 0;
  const run = await open(t, tempDir(t), (input, count) => count === 1 ? dropped() : done(), { ...both, reconnect: true },
    { checkConnection: async () => { checks++; return online; } });
  send(run.workspace);
  await until(() => checks >= 3);
  assert.equal(run.calls.length, 1, 'nothing is retried while offline');
  assert.equal(run.chat().runs[0].resume.reason, 'offline');
  assert.equal(run.workspace.hasPendingWork(), true);
  online = true;
  await until(() => run.chat().runs.length === 2 && run.chat().runs[1].status === 'completed');
  assert.deepEqual(run.asked(), ['Build the thing', 'Continue.']);
  assert.equal(run.workspace.hasPendingWork(), false);
});

test('waiting for the connection survives a restart, and Stop all ends it', async t => {
  const offline = { checkConnection: async () => false };
  const dataDir = tempDir(t);
  const first = await open(t, dataDir, dropped, { ...both, reconnect: true }, offline);
  send(first.workspace);
  await until(() => first.chat()?.runs[0]?.finishedAt);
  await first.workspace.close();
  const second = await open(t, dataDir, done, { ...both, reconnect: true });
  await until(() => second.chat().runs.length === 2 && second.chat().runs[1].status === 'completed');

  const stopped = await open(t, tempDir(t), dropped, { ...both, reconnect: true }, offline);
  send(stopped.workspace);
  await until(() => stopped.chat()?.runs[0]?.finishedAt);
  stopped.workspace.stopAllTurns();
  await settle();
  assert.equal(stopped.chat().runs[0].resume, undefined);
  assert.equal(stopped.workspace.hasPendingWork(), false);
});

test('with Reconnect off a dropped connection is an ordinary failure', async t => {
  let checks = 0;
  const always = await open(t, tempDir(t), dropped, { ...both, reconnect: false }, { checkConnection: async () => { checks++; return true; } });
  send(always.workspace);
  await until(() => always.calls.length === 4 && always.chat().runs.at(-1).finishedAt);
  await settle();
  assert.equal(always.calls.length, 4);
  assert.equal(checks, 0);
});

test('a connection that keeps failing stops being retried', async t => {
  const always = await open(t, tempDir(t), dropped, { ...both, reconnect: true });
  send(always.workspace);
  await until(() => always.calls.length === 4 && always.chat().runs.at(-1).finishedAt);
  await settle();
  assert.equal(always.calls.length, 4);
});

test('lost connections, busy services and real problems are told apart', () => {
  const now = Date.now();
  const run = { createdAt: new Date(now).toISOString() };
  const reason = message => failureMarker(run, message, { now, reconnect: true })?.reason;
  for (const message of ['API Error: Connection error.', 'Unable to connect to API (ENOTFOUND)', 'fetch failed', 'terminated',
    'Could not reach the provider endpoint.', 'The provider stopped sending data.', 'workspace routing discovery failed',
    'Codex timed out connecting to your ChatGPT workspace. The message was not sent.', 'stream disconnected before completion',
    'The operation was aborted due to timeout']) assert.equal(reason(message), 'offline', message);
  for (const message of ['API Error: 529 Overloaded', 'Provider returned HTTP 503. Check the endpoint and model compatibility.',
    'Provider returned HTTP 429. Check rate limits or account credit.', 'Local CLI exited (1).']) {
    assert.equal(reason(message), 'failure', message);
  }
  for (const message of ['API Error: 401 authentication_error', 'Your credit balance is too low', 'Model context length exceeded.']) {
    assert.equal(reason(message), undefined, message);
  }
  // A busy service gets longer waits and more tries than a crash.
  const tired = { ...run, recovery: 3 };
  assert.equal(failureMarker(tired, 'API Error: 529 Overloaded', { now }).notBefore, now + 900_000);
  assert.equal(failureMarker(tired, 'Local CLI exited (1).', { now }), undefined);
  // Work done before the drop starts the count again.
  assert.equal(failureMarker({ ...run, recovery: 6 }, 'fetch failed', { now, reconnect: true }), undefined);
  assert.equal(failureMarker({ ...run, recovery: 6 }, 'fetch failed', { now, reconnect: true, progressed: true }).attempt, 1);
  assert.equal(markerAllowed({ reason: 'offline', since: now - 25 * 3_600_000 }, { reconnect: true }), false);
});

test('the tray lists chats with agents at work ahead of the others', async t => {
  const run = await open(t, tempDir(t), (input, count) => count === 1 ? done() : working(input), both);
  send(run.workspace, 'Finished one');
  await until(() => run.chat()?.runs[0]?.finishedAt);
  send(run.workspace, 'Busy one');
  await until(() => run.calls.length === 2);
  const { active, recent } = run.workspace.trayChats();
  assert.deepEqual(active.map(chat => [chat.title, chat.state]), [['Busy one', 'running']]);
  assert.deepEqual(recent.map(chat => [chat.title, chat.state]), [['Finished one', '']]);
});

test('stopping all agents stops every chat and leaves nothing to continue', async t => {
  const dataDir = tempDir(t);
  const first = await open(t, dataDir, working, both);
  send(first.workspace, 'One');
  send(first.workspace, 'Two');
  await until(() => first.calls.length === 2);
  first.workspace.stopAllTurns();
  await until(() => first.workspace.getState().conversations.every(chat => chat.runs[0].status === 'cancelled'));
  await first.workspace.close();
  const second = await open(t, dataDir, done, both);
  await settle();
  assert.equal(second.calls.length, 0);
});

test('queued follow-ups and sub-agent chats carry on too', async t => {
  const queued = tempDir(t);
  const first = await open(t, queued, working, both);
  send(first.workspace);
  await until(() => first.calls.length === 1);
  first.workspace.sendMessage({ id: first.chat().id, text: 'Then test it', followUpMode: 'queue' });
  await first.workspace.close();
  const second = await open(t, queued, done, both);
  await until(() => second.chat().runs.length === 3 && second.chat().runs[2].status === 'completed');
  assert.deepEqual(second.asked(), ['Build the thing', 'Continue.', 'Then test it']);

  const delegated = tempDir(t);
  const third = await open(t, delegated, done, both);
  send(third.workspace);
  await until(() => third.chat()?.runs[0]?.finishedAt);
  const id = third.chat().id;
  third.workspace.updateSettings({ id, workers: [{ id: 'editor', label: 'Editor', provider: 'codex', model: 'default' }] });
  await third.workspace.close();
  const fourth = await open(t, delegated, working, both);
  fourth.workspace.sendAgentMessage({ id, agentId: 'editor', text: 'Edit the page' });
  await until(() => fourth.calls.length === 1);
  await fourth.workspace.close();
  const fifth = await open(t, delegated, done, both);
  const lane = () => fifth.chat().agentChats.find(chat => chat.id === 'editor');
  await until(() => lane().runs.length === 2 && lane().runs[1].status === 'completed');
  assert.deepEqual(lane().messages.filter(message => message.role === 'user').map(message => message.text), ['Edit the page', 'Continue.']);
});
