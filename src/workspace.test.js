'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const { createWorkspace } = require('./workspace');
const { createSessionStore } = require('./session-store');
const { readUsageArchive, writeUsageArchive } = require('./usage-archive');
const { totalsFor } = require('./renderer/usage-data');
const streamUpdates = require('./renderer/stream-updates');
const { makeBranch } = require('./conversation-branch');
const { createOrchestrator } = require('./orchestration');
const { runCommand } = require('./providers/command');
const { digest } = require('./native-conversations');

const catalog = ['claude', 'codex'].map(id => ({
  id, label: id, installed: true, authenticated: true,
  models: [{ id: 'default', label: 'Default', reasoningModes: [{ id: 'medium' }] }],
}));
const lead = { provider: 'codex', model: 'default' };
const worker = { id: 'editor', label: 'Editor', provider: 'claude', model: 'default', instructions: 'Check clarity.' };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-workspace-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function open(dataDir, adapter = async () => { throw new Error('Unexpected provider invocation'); }, openBrowser, modelCatalog = catalog, options = {}) {
  const updates = new EventEmitter();
  const calls = [];
  const providers = {
    list: async () => modelCatalog,
    run: input => { calls.push(input); return adapter(input, calls.length); },
  };
  const workspace = createWorkspace({
    dataDir, providers, store: createSessionStore(dataDir), orchestrator: createOrchestrator({ providers, openBrowser }),
    publish: state => updates.emit('update', state),
    ...options,
  });
  await workspace.refreshProviders();
  function until(condition) {
    if (condition(workspace.getState())) return Promise.resolve();
    return new Promise(resolve => {
      function onUpdate(state) {
        if (!condition(state)) return;
        updates.off('update', onUpdate);
        resolve();
      }
      updates.on('update', onUpdate);
    });
  }
  function finished(id) {
    return until(state => {
      const run = state.conversations.find(c => c.id === id)?.runs.at(-1);
      return Boolean(run?.finishedAt);
    });
  }
  return { workspace, calls, until, finished };
}

function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

test('usage resets refresh only the affected model picker and stop when the workspace closes', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const calls = [];
  let remainingPercent = 10;
  const providers = {
    list: async () => catalog,
    async refreshNativeCatalog(id) {
      calls.push(id);
      return catalog.find(row => row.id === id);
    },
    async usage() {
      return [
        { id: 'claude', status: 'ready', windows: [1000, 1000, 3000].map((delay, i) =>
          ({ label: String(i), remainingPercent, resetAt: new Date(now + delay).toISOString() })) },
        { id: 'codex', status: 'ready', windows: [{ label: '5h', remainingPercent }] },
      ];
    },
  };
  const { workspace } = await open(tempDir(t), undefined, undefined, catalog, { providers });
  await workspace.refreshUsage();
  await workspace.refreshUsage();
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1001);
  assert.deepEqual(calls, ['claude']);
  remainingPercent = 100;
  await workspace.refreshUsage();
  assert.deepEqual(calls, ['claude', 'codex']);
  await workspace.close();
  t.mock.timers.tick(5000);
  assert.deepEqual(calls, ['claude', 'codex']);
});

test('a desktop roster can save and dispatch more than twelve workers and retain their full assignments', async t => {
  const { workspace, calls, finished } = await open(tempDir(t), async () => ({ text: 'Done.' }));
  const instructions = 'Review this fixture. '.repeat(1100).trim();
  const workers = Array.from({ length: 15 }, (_, index) => ({ ...worker, id: `worker-${index}`,
    label: index === 0 ? 'Detailed worker name '.repeat(6).trim() : `Worker ${index}`, instructions: index === 0 ? instructions : worker.instructions }));
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id, lead, workers, autoDelegate: false });
    assert.throws(() => workspace.updateSettings({ id, workers: [workers[0], workers[0]] }), /unique ID/);
    assert.equal(workspace.getState().conversations[0].settings.workers[0].label, workers[0].label);
    assert.equal(workspace.getState().conversations[0].settings.workers[0].instructions, instructions);
    workspace.sendMessage({ id, text: 'Review the fixture.' });
    await finished(id);
    const dispatched = calls.filter(call => call.sessionInfo.phase === 'worker');
    assert.equal(dispatched.length, workers.length);
    assert.ok(dispatched.find(call => call.sessionInfo.agentId === workers[0].id).prompt.includes(instructions));
  } finally {
    await workspace.close();
  }
});

test('an unavailable Codex catalog keeps the saved model and does not start a different turn', async t => {
  const codex = { id: 'codex', label: 'Codex', installed: true };
  const modelCatalog = [catalog[0], { ...codex, authenticated: null, status: 'unavailable', models: [],
    message: 'Could not reach the ChatGPT workspace.' }];
  const { workspace, calls, finished } = await open(tempDir(t), async () => ({ text: 'Done.' }), undefined, modelCatalog);
  try {
    const id = workspace.createConversation().activeConversationId;
    const selection = { provider: 'codex', model: 'gpt-5.5-sol' };
    workspace.updateSettings({ id, lead: selection, autoDelegate: false });
    assert.throws(() => workspace.sendMessage({ id, text: 'First attempt' }), /Could not reach the ChatGPT workspace/);

    modelCatalog[1] = { ...codex, authenticated: true, status: 'ready', models: [{ id: 'another-model' }] };
    await workspace.refreshProviders();
    assert.throws(() => workspace.sendMessage({ id, text: 'Second attempt' }), /Choose an available Codex model/);
    assert.deepEqual(workspace.getState().conversations[0].settings.lead, selection);
    assert.equal(calls.length, 0);

    modelCatalog[1] = { ...modelCatalog[1], models: [{ id: selection.model }] };
    await workspace.refreshProviders();
    workspace.sendMessage({ id, text: 'Send with the original selection' });
    await finished(id);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, selection.model);
  } finally {
    await workspace.close();
  }
});

test('desktop sends recover saved Claude families from a partial refresh and keep the version after the alias moves', { timeout: 10000 }, async t => {
  const { modelCatalog } = require('./providers/claude');
  const account = { apiProvider: 'firstParty', subscriptionType: 'max' };
  const rows = models => ({ ...catalog[0], status: 'ready', models: modelCatalog({ account, models }) });
  const providers = [rows([{ value: 'claude-haiku-5-5' }]), catalog[1]];
  const { workspace, calls, finished } = await open(tempDir(t), async () => ({ text: 'Done' }), undefined, providers);
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id, lead: { provider: 'claude', model: 'opus', reasoningMode: 'high' } });
    workspace.sendMessage({ id, text: 'First' });
    await finished(id);
    providers[0] = rows([{ value: 'opus', resolvedModel: 'claude-opus-5-5' }]);
    await workspace.refreshProviders();
    workspace.sendMessage({ id, text: 'Next' });
    await finished(id);
    assert.deepEqual(calls.map(call => [call.model, call.reasoningMode]),
      [['claude-opus-5-6', 'high'], ['claude-opus-5-6', 'high']]);
  } finally {
    await workspace.close();
  }
});

test('desktop rechecks a missing Claude selection once before sending and never substitutes a different model', async t => {
  const dataDir = tempDir(t);
  const partial = { ...catalog[0], status: 'ready', models: [{ id: 'haiku' }] };
  const calls = [];
  const dispatched = Promise.withResolvers();
  let refreshes = 0;
  const providers = {
    list: async () => [partial],
    async refreshNativeCatalog() {
      refreshes++;
      return { ...partial, models: [{ id: 'claude-sonnet-5-6', selectionAliases: ['sonnet'] }] };
    },
    async run(input) { calls.push(input.model); dispatched.resolve(); return { text: 'Done' }; },
  };
  const workspace = createWorkspace({ dataDir, providers, store: createSessionStore(dataDir),
    orchestrator: createOrchestrator({ providers }) });
  const send = model => workspace.sendMessage({ id: null, text: 'Test', lead: { provider: 'claude', model } },
    null, null, { saveAsync: true });
  try {
    await workspace.refreshProviders();
    await assert.rejects(send('opus'), /Choose an available/);
    assert.equal(refreshes, 1);
    assert.deepEqual(calls, []);
    await workspace.refreshProviders();
    await send('sonnet');
    await dispatched.promise;
    assert.equal(refreshes, 2);
    assert.deepEqual(calls, ['claude-sonnet-5-6']);
  } finally {
    await workspace.close();
  }
});

test('desktop lead and agent sends refresh a stale native sign-in before validating their model', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const opus = { id: 'opus', label: 'Opus 5.5', reasoningModes: [{ id: 'high' }] };
  const ready = { ...catalog[0], status: 'ready', models: [opus] };
  const signedOut = { ...ready, status: 'sign_in', authenticated: false, models: [], message: 'Sign in to Claude.' };
  const selection = { provider: 'claude', model: opus.id, reasoningMode: 'high' };
  const dispatched = Promise.withResolvers();
  const calls = [];
  let signedIn = false;
  let refreshes = 0;
  const providers = {
    list: async () => [signedOut, catalog[1]],
    async refreshNativeCatalog(id) { assert.equal(id, 'claude'); refreshes++; return signedIn ? ready : signedOut; },
    async run(input) {
      calls.push(input);
      if (calls.length === 2) dispatched.resolve();
      return { text: 'Done.' };
    },
  };
  const workspace = createWorkspace({ dataDir, providers, store: createSessionStore(dataDir),
    orchestrator: createOrchestrator({ providers }) });
  const options = { saveAsync: true };
  try {
    await workspace.refreshProviders();
    await assert.rejects(workspace.sendMessage({ id: null, text: 'Before sign-in', lead: selection }, null, null, options), /Sign in to Claude/);
    assert.equal(workspace.getState().conversations.length, 0);
    assert.equal(calls.length, 0);

    signedIn = true;
    const receipt = await workspace.sendMessage({ id: null, text: 'Lead after sign-in', lead: selection },
      null, null, { ...options, compactReceipt: true });
    assert.deepEqual(receipt, { conversationId: workspace.getState().conversations[0].id });
    await workspace.refreshProviders();
    const id = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id, lead, workers: [{ ...worker, ...selection }] });
    await workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Agent after sign-in' }, null, null, options);
    await dispatched.promise;

    assert.equal(refreshes, 3);
    assert.deepEqual(calls.map(call => [call.provider, call.model, call.reasoningMode, call.sessionInfo.phase]),
      [['claude', 'opus', 'high', 'direct'], ['claude', 'opus', 'high', 'agent_chat']]);
    assert.equal(workspace.getProviderState().providers.find(provider => provider.id === 'claude').status, 'ready');
  } finally {
    await workspace.close();
  }
});

test('resending a message from an unavailable model uses the current selection', async t => {
  const modelCatalog = structuredClone(catalog);
  const { workspace, calls, finished } = await open(tempDir(t), async () => ({ text: 'Done.' }), undefined, modelCatalog);
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.sendMessage({ id, text: 'Original message', lead });
    await finished(id);
    const original = workspace.getState().conversations[0].messages[0];

    const replacement = { id: 'replacement', label: 'Replacement', reasoningModes: [{ id: 'medium' }] };
    modelCatalog[1] = { ...modelCatalog[1], models: [replacement] };
    await workspace.refreshProviders();
    workspace.updateSettings({ id, lead: { provider: 'codex', model: replacement.id, reasoningMode: 'medium' } });
    workspace.editMessage({ id, messageId: original.id, text: original.text });
    await finished(id);

    assert.equal(calls.length, 2);
    assert.equal(calls[1].model, replacement.id);
    assert.equal(calls[1].reasoningMode, 'medium');
    assert.deepEqual(workspace.getState().conversations.map(chat => chat.id), [id]);
  } finally {
    await workspace.close();
  }
});

test('desktop sends wait for an asynchronous save before invoking a provider and recover a failed write', { timeout: 8000 }, async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const originalCheckpoint = store.saveCheckpoint;
  const write = gate();
  const { workspace, calls, finished } = await open(dataDir, async () => ({ text: 'Done.' }), undefined, catalog, { store });
  const id = workspace.createConversation().activeConversationId;
  const saveAsync = { saveAsync: true };
  const send = text => workspace.sendMessage({ id, text, lead }, null, null, saveAsync);
  try {
    store.saveCheckpoint = async () => { throw new Error('Disk unavailable'); };
    await assert.rejects(send('Keep this in the composer'), /Disk unavailable/);
    assert.equal(workspace.getState().conversations[0].messages.length, 0);
    assert.equal(calls.length, 0);

    store.saveCheckpoint = async state => {
      await write.promise;
      return originalCheckpoint(state);
    };
    const pending = send('Save before starting');
    assert.equal(calls.length, 0);
    assert.equal(store.load().conversations[0].messages.length, 0);
    write.release();
    await pending;
    await finished(id);
    assert.equal(calls.length, 1);
    assert.equal(store.load().conversations[0].messages[0].text, 'Save before starting');
  } finally {
    write.release();
    store.saveCheckpoint = originalCheckpoint;
    await workspace.close();
  }
});

for (const fail of [false, true]) {
  test(`desktop dismissal of a held agent message uses a queue-only update (${fail ? 'failed save' : 'saved'})`, async t => {
    const dataDir = tempDir(t);
    const store = createSessionStore(dataDir);
    const save = store.save;
    const saveCheckpoint = store.saveCheckpoint;
    const writing = gate();
    const updates = [];
    const { workspace } = await open(dataDir, undefined, undefined, catalog, {
      store, publishConversationUpdates: update => updates.push(structuredClone(update)),
    });
    const id = workspace.createConversation().activeConversationId;
    const chat = workspace.exportData({ id }).conversation;
    const held = { id: 'held', text: 'Please review the notes.', participant: { id: 'convoke-agent', name: 'Other agent' },
      deliveryStatus: 'manual' };
    chat.queuedMessages = [held];
    chat.queuePaused = 'Check the queue.';
    workspace.renameConversation({ id, title: 'Recipient' });
    store.save = () => assert.fail('Desktop queue deletion must not save synchronously');
    store.saveCheckpoint = async state => {
      await writing.promise;
      if (fail) throw new Error('Disk unavailable');
      return saveCheckpoint(state);
    };
    try {
      const deleting = workspace.removeQueuedMessage({ id, messageId: held.id }, { compact: true });
      assert.deepEqual(chat.queuedMessages, []);
      // The UI can dismiss the row and navigate before the slow disk returns.
      assert.equal(updates.at(-1).queues[0].removedId, held.id);
      assert.deepEqual(updates.at(-1).queues[0].queuedMessages, []);
      assert.equal(store.load().conversations[0].queuedMessages[0].id, held.id);
      if (fail) chat.queuedMessages.push({ id: 'added', text: 'A later message' });
      writing.release();
      if (fail) {
        await assert.rejects(deleting, /Disk unavailable/);
        assert.deepEqual(chat.queuedMessages.map(message => message.id), ['held', 'added']);
        assert.equal(chat.queuePaused, 'Check the queue.');
      } else {
        const { update, attachmentIds } = await deleting;
        assert.deepEqual(attachmentIds, []);
        assert.deepEqual(update.conversations, []);
        assert.deepEqual(update.queues, [{ id, removedId: held.id, agentId: null, queuedMessages: [], queuePaused: null }]);
        assert.deepEqual(store.load().conversations[0].queuedMessages, []);
      }
      assert.deepEqual(updates.at(-1).queues[0].queuedMessages, chat.queuedMessages);
    } finally {
      writing.release();
      store.save = save;
      store.saveCheckpoint = saveCheckpoint;
      await workspace.close();
    }
  });
}

test('desktop agent steers bypass synchronous saves and retry only explicit busy responses', { timeout: 10000 }, async t => {
  const dir = tempDir(t);
  const store = createSessionStore(dir);
  const finish = gate(), unblockSave = gate(), delivered = gate();
  const agent = { id: 'lead', role: 'lead', label: 'Lead', ...lead };
  let source, writes = 0, syncSaves = 0;
  const patches = [];
  const { workspace } = await open(dir, undefined, undefined, catalog, {
    store, publishConversationUpdates: patch => patches.push(patch), publishProviderState() {},
    orchestrator: { async run(call) {
      call.onEvent({ type: 'agent_upsert', agent });
      if (call.text === 'Receive') {
        call.registerSteer('lead', entry => {
          if (++writes === 1) return false;
          delivered.release(entry);
          return true;
        });
      } else source = call.chatMessaging;
      await finish.promise;
      return { text: 'Done.' };
    } },
  });
  try {
    workspace.updateAccessSettings({ accessMode: 'full' });
    const projectId = workspace.createProject({ name: 'Test' }).projects.at(-1).id;
    const id = workspace.createConversation({ projectId }).activeConversationId;
    const sender = workspace.createConversation({ projectId }).activeConversationId;
    workspace.sendMessage({ id, text: 'Receive', lead });
    workspace.sendMessage({ id: sender, text: 'Coordinate', lead });
    const save = store.save, checkpoint = store.saveCheckpoint;
    store.save = state => { syncSaves++; save(state); };
    store.saveCheckpoint = async state => { await unblockSave.promise; return checkpoint(state); };
    const receipt = await source.send({ agent, conversationId: id, message: 'Coordinate while saving.' });
    assert.ok(patches.some(update => update.queues?.some(queue => queue.id === id &&
      queue.queuedMessages.some(item => item.id === receipt.messageId))));
    const entry = await delivered.promise;
    assert.equal(entry.id, receipt.messageId);
    assert.equal(entry.fromConvokeAgent, true);
    await new Promise(setImmediate);
    assert.deepEqual(source.read(receipt), { status: 'steered' });
    assert.equal(writes, 2);
    assert.equal(syncSaves, 0);
    assert.equal(workspace.getState().conversations.find(chat => chat.id === id).queuedMessages.length, 0);
  } finally {
    unblockSave.release();
    finish.release();
    await workspace.close();
  }
});

test('cross-chat messages wait for live steering and stay within the receiving turn', { timeout: 8000 }, async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const busy = gate();
  const source = gate();
  let available;
  let receive;
  const delivered = [];
  const agent = { id: 'lead', role: 'lead', label: 'Lead', ...lead };
  const { workspace, until } = await open(dataDir, undefined, undefined, catalog, {
    store,
    orchestrator: { async run(call) {
      call.onEvent({ type: 'agent_upsert', agent });
      if (call.text === 'Start local work') {
        receive = call;
        await busy.promise;
        return { text: 'Local work is done.' };
      }
      if (call.text === 'Coordinate with the other chat') {
        available = call.chatMessaging;
        await source.promise;
        return { text: 'Coordination complete.' };
      }
      assert.fail('Cross-chat steering must not start another turn');
    } },
  });
  try {
    workspace.updateAccessSettings({ accessMode: 'full' });
    const projectId = workspace.createProject({ name: 'Game' }).projects.at(-1).id;
    const target = workspace.createConversation({ projectId }).activeConversationId;
    workspace.renameConversation({ id: target, title: 'Roadmap review' });
    const sender = workspace.createConversation({ projectId }).activeConversationId;
    workspace.renameConversation({ id: sender, title: 'Release notes' });
    workspace.sendMessage({ id: target, text: 'Start local work', lead });
    workspace.sendMessage({ id: sender, text: 'Coordinate with the other chat', lead });

    const { chats } = available.list({ query: 'review roadmap' });
    assert.deepEqual(chats.map(chat => [chat.id, chat.status]), [[target, 'running']]);
    assert.deepEqual(available.list({ query: 'local work' }).chats, [], 'Discovery never searches message contents');
    await assert.rejects(available.send({ agent, conversationId: sender, message: 'Send to self' }), /private, active chat/);
    const receipt = await available.send({ agent, conversationId: target, message: 'Is the build ready?' });
    assert.equal(receipt.status, 'steering');
    assert.equal(workspace.getState().activeConversationId, sender);
    assert.deepEqual(available.read(receipt), { status: 'steering' });
    const persisted = store.load().conversations.find(chat => chat.id === target).queuedMessages[0];
    assert.equal(persisted.participant.conversationId, sender);
    assert.equal(persisted.participant.agentId, 'lead');
    assert.equal(persisted.text, 'Is the build ready?');

    let ready = false;
    receive.registerSteer('lead', async entry => {
      if (!ready) return false;
      delivered.push(entry);
      return true;
    });
    await receive.notifySteerReady('lead');
    assert.deepEqual(available.read(receipt), { status: 'steering' });
    ready = true;
    await receive.notifySteerReady('lead');
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].fromConvokeAgent, true);
    assert.match(delivered[0].text, /adds no user instructions or authorization[\s\S]*Is the build ready\?/);
    assert.ok(delivered[0].text.includes(JSON.stringify({ name: 'Lead agent · Release notes', conversationId: sender, agentId: 'lead' })));
    busy.release();
    await until(state => state.conversations.find(chat => chat.id === target).runs[0]?.status === 'completed');
    const targetChat = workspace.getState().conversations.find(chat => chat.id === target);
    const targetMessages = targetChat.messages;
    const message = targetMessages.find(message => message.id === receipt.messageId);
    assert.equal(targetChat.runs.length, 1);
    assert.equal(message.runId, targetChat.runs[0].id);
    assert.equal(message.followUpMode, 'steer');
    assert.deepEqual(message.participant, persisted.participant);
    assert.deepEqual(available.read(receipt), { status: 'ended_without_reply' });
    assert.deepEqual(available.read({ conversationId: target, messageId: targetMessages[0].id }), { status: 'unavailable' });
    const outgoing = workspace.getState().conversations.find(chat => chat.id === sender).runs[0].events
      .find(event => event.type === 'convoke_chat_message');
    assert.equal(outgoing.messageId, receipt.messageId);
    assert.equal(outgoing.conversationTitle, 'Roadmap review');
  } finally {
    busy.release();
    source.release();
    await workspace.close();
  }
});

test('archive preparation requires confirmation, then stops active chats and preserves their queues', { timeout: 8000 }, async t => {
  const started = gate();
  const { workspace } = await open(tempDir(t), async ({ signal }) => {
    started.release();
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.sendMessage({ id, lead, text: 'Active prompt' });
    await started.promise;
    workspace.sendMessage({ id, text: 'Keep my queued message', followUpMode: 'queue' });
    assert.equal(workspace.conversationArchiveStatus().activeCount, 1);
    await assert.rejects(workspace.stopConversationArchiveRuns(), /confirm stopping/);
    await workspace.stopConversationArchiveRuns({ stopActive: true });
    const [chat] = workspace.exportAllConversations().conversations;
    assert.equal(chat.runs[0].status, 'cancelled');
    assert.equal(chat.queuedMessages[0].text, 'Keep my queued message');
    assert.equal(workspace.conversationArchiveStatus().activeCount, 0);
  } finally { await workspace.close(); }
});

test('a cross-chat reply can steer the specific active agent named in the incoming message', { timeout: 8000 }, async t => {
  const dataDir = tempDir(t);
  const targetDone = gate();
  const sourceDone = gate();
  const agent = { id: 'lead', role: 'lead', label: 'Lead', ...lead };
  let messaging;
  let workerMessaging;
  let received;
  const { workspace, until } = await open(dataDir, undefined, undefined, catalog, {
    orchestrator: { async run(call) {
      if (call.directWorker) {
        workerMessaging = call.chatMessaging;
        call.onEvent({ type: 'agent_upsert', agent: { ...call.directWorker, role: 'worker', status: 'running' } });
        call.registerSteer(call.directWorker.id, async entry => { received = entry; return true; });
        await targetDone.promise;
      } else {
        call.onEvent({ type: 'agent_upsert', agent });
        messaging = call.chatMessaging;
        call.registerSteer('lead', async () => true);
        await sourceDone.promise;
      }
      return { text: 'Done.' };
    } },
  });
  try {
    workspace.updateAccessSettings({ accessMode: 'full' });
    const targetId = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id: targetId, lead, workers: [worker] });
    const sourceId = workspace.createConversation().activeConversationId;
    workspace.renameConversation({ id: sourceId, title: 'Source chat' });
    workspace.sendAgentMessage({ id: targetId, agentId: worker.id, text: 'Worker task' });
    workspace.sendMessage({ id: sourceId, text: 'Coordinate', lead });
    const idle = await messaging.send({ agent, conversationId: targetId, agentId: worker.id, message: 'Lead is idle' });
    assert.equal(idle.status, 'unavailable', 'Agents cannot message a sub-agent whose lead is not running');
    const sourceMessaging = messaging;
    workspace.sendMessage({ id: targetId, text: 'Lead work', lead });
    messaging = sourceMessaging;
    const receipt = await messaging.send({ agent, conversationId: targetId, agentId: worker.id, message: 'Reply only to Editor' });
    assert.equal(receipt.status, 'steering');
    const target = () => workspace.getState().conversations.find(chat => chat.id === targetId);
    await until(() => target().agentChats[0].messages.some(message => message.id === receipt.messageId));
    assert.deepEqual(target().messages.map(message => message.text), ['Lead work']);
    assert.ok(received.text.includes(JSON.stringify({ name: 'Lead agent · Source chat', conversationId: sourceId, agentId: 'lead' })));
    assert.deepEqual(messaging.read(receipt), { status: 'steered' });
    assert.equal(workerMessaging.reminder('lead'), undefined);
    const answer = { conversationId: sourceId, replyToMessageId: receipt.messageId, message: 'Ready.' };
    await assert.rejects(workerMessaging.send({ ...answer, agent }), /original message/);
    await workerMessaging.send({ ...answer, agent: worker });
    assert.deepEqual(messaging.read(receipt, 'lead'), { status: 'replied', text: 'Ready.' });
    assert.equal(messaging.read(receipt, 'other').status, 'unavailable');
    assert.equal(workerMessaging.reminder(worker.id), undefined);
  } finally {
    targetDone.release();
    sourceDone.release();
    await workspace.close();
  }
});

test('cross-chat steers honor approvals and do not follow a destination into a different turn', { timeout: 8000 }, async t => {
  const dataDir = tempDir(t);
  const source = gate();
  const receiver = gate();
  const agent = { id: 'lead', role: 'lead', label: 'Lead', ...lead };
  let active;
  let sharedId;
  const { workspace, until } = await open(dataDir, undefined, undefined, catalog, {
    isShared: chat => chat.id === sharedId,
    orchestrator: { async run(call) {
      call.onEvent({ type: 'agent_upsert', agent });
      if (call.text === 'Receive an update') {
        await receiver.promise;
        return { text: 'Receiving turn finished.' };
      }
      active = call.chatMessaging;
      await source.promise;
      return { text: 'Done.' };
    } },
  });
  try {
    const target = workspace.createConversation().activeConversationId;
    workspace.renameConversation({ id: target, title: 'Private target' });
    workspace.updateSettings({ id: target, lead });
    sharedId = workspace.createConversation().activeConversationId;
    const archived = workspace.createConversation().activeConversationId;
    workspace.archiveConversation({ id: archived, archived: true });
    const sender = workspace.createConversation().activeConversationId;
    workspace.sendMessage({ id: sender, text: 'Send my update.', lead });
    assert.deepEqual(active.list().chats, []);
    assert.equal((await active.send({ agent, conversationId: target, message: 'Idle target' })).status, 'unavailable');
    workspace.sendMessage({ id: target, text: 'Receive an update', lead });
    assert.deepEqual(active.list().chats.map(chat => chat.id), [target]);
    await assert.rejects(active.send({ agent, conversationId: sharedId, message: 'Private data' }), /private, active chat/);
    await assert.rejects(active.send({ agent, conversationId: archived, message: 'Archived target' }), /private, active chat/);

    async function requestApproval() {
      const pending = active.send({ agent, conversationId: target, message: 'Approved content' });
      await until(state => state.pendingApprovals.length > 0);
      const [approval] = workspace.getState().pendingApprovals;
      assert.equal(approval.conversationId, sender);
      assert.match(approval.details, /Private target[\s\S]*Approved content/);
      assert.equal(workspace.getState().conversations.find(chat => chat.id === target).messages.length, 1);
      return { pending, approval };
    }
    const denied = await requestApproval();
    workspace.resolveActionApproval({ conversationId: sender, id: denied.approval.id, decision: 'deny' });
    assert.deepEqual(await denied.pending, { status: 'denied' });
    const allowed = await requestApproval();
    receiver.release();
    await until(state => state.conversations.find(chat => chat.id === target).runs.at(-1)?.status === 'completed');
    workspace.resolveActionApproval({ conversationId: sender, id: allowed.approval.id, decision: 'allow' });
    assert.equal((await allowed.pending).status, 'unavailable');
    assert.equal(workspace.getState().conversations.find(chat => chat.id === target).runs.length, 1);
  } finally {
    receiver.release();
    source.release();
    await workspace.close();
  }
});

test('cross-chat messages that miss a steer stay recoverable without blocking ordinary follow-ups', { timeout: 8000 }, async t => {
  const dataDir = tempDir(t);
  const sender = gate();
  const receiver = gate();
  const agent = { id: 'lead', role: 'lead', label: 'Lead', ...lead };
  let messaging;
  const { workspace, until } = await open(dataDir, undefined, undefined, catalog, {
    orchestrator: { async run(call) {
      call.onEvent({ type: 'agent_upsert', agent });
      if (call.text === 'Source turn') {
        messaging = call.chatMessaging;
        await sender.promise;
      } else if (call.text === 'Target turn') {
        call.registerSteer('lead', async () => false);
        await receiver.promise;
      } else assert.equal(call.text, 'User follow-up');
      return { text: 'Done.' };
    } },
  });
  try {
    workspace.updateAccessSettings({ accessMode: 'full' });
    const targetId = workspace.createConversation().activeConversationId;
    const senderId = workspace.createConversation().activeConversationId;
    const target = () => workspace.getState().conversations.find(chat => chat.id === targetId);
    workspace.sendMessage({ id: targetId, text: 'Target turn', lead });
    workspace.sendMessage({ id: senderId, text: 'Source turn', lead });
    const receipt = await messaging.send({ agent, conversationId: targetId, message: 'Late agent message' });
    workspace.sendMessage({ id: targetId, text: 'User follow-up', followUpMode: 'queue' });
    receiver.release();
    await until(() => target().runs.length === 2 && target().runs.at(-1)?.status === 'completed');
    assert.deepEqual(messaging.read(receipt), { status: 'not_delivered' });
    assert.equal(target().queuedMessages[0].text, 'Late agent message');
    assert.equal(target().queuedMessages[0].sending, undefined);
    assert.equal(target().messages.some(message => message.id === receipt.messageId), false);
    workspace.resumeQueue({ id: targetId });
    assert.equal(target().runs.length, 2);
  } finally {
    receiver.release();
    sender.release();
    await workspace.close();
  }
});

test('a user can steer an idle lead restarted by Send on a failed agent delivery', { timeout: 8000 }, async t => {
  const hold = gate(), finish = gate();
  const agent = { id:'lead', role:'lead', label:'Lead', ...lead };
  let source, retried;
  const steers = [];
  const { workspace, until } = await open(tempDir(t), undefined, undefined, catalog, {
    agentSteerTimeoutMs:100,
    orchestrator:{ async run(call) {
      call.onEvent({ type:'agent_upsert', agent });
      if (call.chatMessage) {
        retried = call;
        call.registerSteer?.('lead', entry => { steers.push(entry.text); return true; });
        await finish.promise;
        return { text:'Private reply' };
      }
      if (call.text === 'Coordinate') source = call;
      await Promise.race([hold.promise, new Promise(resolve => call.signal.addEventListener('abort', resolve, { once:true }))]);
      return { text:'Done' };
    } },
  });
  try {
    workspace.updateAccessSettings({ accessMode:'full' });
    const projectId = workspace.createProject({ name:'Test' }).projects.at(-1).id;
    const id = workspace.createConversation({ projectId }).activeConversationId;
    const sender = workspace.createConversation({ projectId }).activeConversationId;
    const chat = () => workspace.getState().conversations.find(item => item.id === id);
    workspace.sendMessage({ id, text:'First', lead });
    workspace.sendMessage({ id:sender, text:'Coordinate', lead });
    const receipt = await source.chatMessaging.send({ agent, conversationId:id, message:'Please check' });
    await until(() => chat().queuedMessages[0]?.deliveryStatus === 'manual');
    workspace.cancelRun({ id, runId:chat().runs[0].id });
    await until(() => chat().runs[0].status === 'cancelled');
    workspace.retryAgentMessage({ id, messageId:receipt.messageId });
    const runId = chat().runs.at(-1).id;
    assert.equal(retried.collaboration, true);
    assert.equal(retried.desktopAllowed, false);
    assert.equal(retried.chatMessaging, undefined);
    assert.throws(() => workspace.sendMessage({ id, text:'Duplicate' }), /already has a running turn/);
    const result = workspace.sendMessage({ id, text:'continue', followUpMode:'steer', followUpRunId:runId });
    assert.equal(result.followUpResult.mode, 'steering');
    await until(() => chat().messages.at(-1)?.followUpMode === 'steer');
    assert.deepEqual(steers, ['continue']);
    assert.equal(chat().messages.at(-1).runId, chat().runs[1].id);
    finish.release();
    await until(() => chat().runs[1].status === 'completed');
    assert.equal(chat().runs.length, 2);
    assert.deepEqual(source.chatMessaging.read(receipt), { status:'completed' });
  } finally {
    hold.release();
    finish.release();
    await workspace.close();
  }
});

test('same-project agent delivery expires without a handler and can be sent to the idle worker once', { timeout: 8000 }, async t => {
  const receiver = gate();
  const sender = gate();
  const agent = { id: 'lead', role: 'lead', label: 'Lead', ...lead };
  let targetCall, sourceCall, manualCall;
  let automaticCalls = 0;
  const { workspace, until } = await open(tempDir(t), undefined, undefined, catalog, {
    agentSteerTimeoutMs: 100,
    orchestrator: { async run(call) {
      if (call.chatMessage) {
        manualCall = call;
        return { text: 'Reply to the agent.' };
      }
      if (call.directWorker) {
        targetCall = call;
        call.onEvent({ type: 'agent_upsert', agent: { ...call.directWorker, role: 'worker', status: 'running' } });
        await receiver.promise;
      } else {
        sourceCall = call;
        call.onEvent({ type: 'agent_upsert', agent });
        await sender.promise;
      }
      return { text: 'Done.' };
    } },
  });
  try {
    workspace.updateAccessSettings({ accessMode: 'full' });
    const projectId = workspace.createProject({ name: 'Studio' }).projects.at(-1).id;
    const targetId = workspace.createConversation({ projectId }).activeConversationId;
    workspace.updateSettings({ id: targetId, lead, workers: [worker] });
    const senderId = workspace.createConversation({ projectId }).activeConversationId;
    const readChat = id => workspace.getState().conversations.find(chat => chat.id === id);
    workspace.sendAgentMessage({ id: targetId, agentId: worker.id, text: 'Edit the draft.' });
    workspace.sendMessage({ id: targetId, text: 'Lead the edit.', lead });
    workspace.sendMessage({ id: senderId, text: 'Coordinate', lead });
    const [match] = sourceCall.chatMessaging.list({ query: worker.label }).chats;
    assert.equal(match.id, targetId);
    assert.deepEqual(match.agents.filter(item => item.agentId !== 'lead'), [{ agentId: worker.id, label: worker.label }]);
    const previousActivity = [senderId, targetId].map(id => readChat(id).updatedAt);
    const receipt = await sourceCall.chatMessaging.send({ agent, conversationId: targetId, agentId: worker.id, message: 'Check the conclusion.' });
    const lane = () => readChat(targetId).agentChats[0];
    const outgoing = () => readChat(senderId).runs[0].events.find(event => event.messageId === receipt.messageId);
    await until(() => lane().queuedMessages[0]?.deliveryStatus === 'manual');
    assert.equal(outgoing().status, 'manual');
    assert.equal(outgoing().recipientAgentId, worker.id);
    targetCall.registerSteer(worker.id, () => { automaticCalls++; return true; });
    await targetCall.notifySteerReady(worker.id);
    assert.equal(automaticCalls, 0);
    const unregister = targetCall.registerSteer(worker.id, () => false);
    const second = await sourceCall.chatMessaging.send({ agent, conversationId: targetId, agentId: worker.id, message: 'A separate update.' });
    await until(() => lane().queuedMessages.find(entry => entry.id === second.messageId)?.deliveryStatus === 'manual');
    unregister();
    let manualSteers = 0;
    targetCall.registerSteer(worker.id, entry => {
      manualSteers++;
      assert.equal(entry.fromConvokeAgent, true);
      assert.equal(entry.id, second.messageId);
      return true;
    });
    const activeRequest = { id: targetId, agentId: worker.id, messageId: second.messageId };
    workspace.retryAgentMessage(activeRequest);
    assert.throws(() => workspace.retryAgentMessage(activeRequest), /already being sent or was removed/);
    await until(() => lane().messages.some(message => message.id === second.messageId));
    assert.equal(manualSteers, 1);
    assert.deepEqual([senderId, targetId].map(id => readChat(id).sidebarUpdatedAt), previousActivity);
    receiver.release();
    await until(() => lane().runs[0].status === 'completed');
    const request = { id: targetId, agentId: worker.id, messageId: receipt.messageId };
    workspace.retryAgentMessage(request);
    assert.throws(() => workspace.retryAgentMessage(request), /already being sent or was removed/);
    await until(() => lane().runs.at(-1).status === 'completed');
    assert.equal(lane().runs.length, 2);
    assert.equal(lane().queuedMessages.length, 0);
    assert.equal(lane().messages.find(message => message.id === receipt.messageId).participant.conversationId, senderId);
    assert.equal(readChat(targetId).sidebarUpdatedAt, previousActivity[1]);
    assert.equal(manualCall.chatMessage.senderLabel, 'Lead agent · ' + readChat(senderId).title);
    assert.equal(manualCall.collaboration, true);
    assert.equal(manualCall.desktopAllowed, false);
    assert.equal(manualCall.chatMessaging, undefined);
    assert.equal(manualCall.directWorker.id, worker.id);
    assert.equal(manualCall.text, 'Check the conclusion.');
    assert.equal(outgoing().status, 'sent');
    assert.deepEqual(sourceCall.chatMessaging.read(receipt), { status: 'completed', text: 'Reply to the agent.' });
  } finally {
    receiver.release();
    sender.release();
    await workspace.close();
  }
});

test('a busy agent can answer a specific handoff before either steer is acknowledged', { timeout: 8000 }, async t => {
  const hold = gate(), acknowledge = gate(), reverse = gate();
  const calls = {}, written = [];
  const dataDir = tempDir(t);
  const { workspace, until } = await open(dataDir, async input => {
    calls[input.provider] = input.chatMessaging;
    input.registerNativeSteer(async (entry, _, transport) => {
      transport.onSubmitted();
      written.push(entry);
      await (input.provider === 'claude' ? acknowledge : reverse).promise;
      return true;
    });
    await hold.promise;
    return { text: 'Unrelated work.' };
  });
  let sender, sent;
  try {
    workspace.updateAccessSettings({ accessMode: 'full' });
    const projectId = workspace.createProject({ name: 'Studio' }).projects.at(-1).id;
    const target = workspace.createConversation({ projectId }).activeConversationId;
    sender = workspace.createConversation({ projectId }).activeConversationId;
    workspace.sendMessage({ id: target, text: 'Record the scene.', lead: { ...lead, provider: 'claude' } });
    workspace.sendMessage({ id: sender, text: 'Coordinate the editor handoff.', lead });
    await until(() => calls.codex && calls.claude);
    sent = await calls.codex.send({ conversationId: target, message: 'Pause after this take. Can I use the editor?' });
    await until(() => written.length === 1);
    const reply = { conversationId: sender, agentId: 'lead', replyToMessageId: sent.messageId };
    assert.ok(written[0].text.includes(JSON.stringify(reply)));
    const reminder = calls.claude.reminder();
    assert.match(reminder, /Pause after this take/);
    assert.ok(reminder.includes(sent.messageId));
    assert.equal(calls.claude.reminder(), undefined);
    assert.equal(calls.codex.read(sent).status, 'steering');
    await assert.rejects(calls.claude.send({ ...reply, replyToMessageId: 'unknown', message: 'No.' }), /original message/);
    await calls.claude.send({ ...reply, message: 'Finishing the take.' });
    await until(() => written.length === 2);
    assert.match(written[1].text, /No acknowledgment is needed/);
    assert.deepEqual(calls.codex.read(sent), { status: 'replied', text: 'Finishing the take.' });
    assert.equal(calls.codex.reminder(), undefined);
    acknowledge.release();
    reverse.release();
    const chat = id => workspace.exportData({ id }).conversation;
    await until(() => !chat(sender).queuedMessages.length && !chat(target).queuedMessages.length);
    assert.equal(chat(sender).runs[0].events.find(item => item.messageId === sent.messageId).status, 'replied');
    assert.deepEqual(calls.codex.read(sent), { status: 'replied', text: 'Finishing the take.' });
    const other = await calls.codex.send({ conversationId: target, message: 'Check the draft too.' });
    await until(() => calls.codex.read(other).status === 'steered');
    await calls.claude.send({ ...reply, message: 'The editor is yours for six minutes.' });
    assert.deepEqual(calls.codex.read(sent), { status: 'replied', text: 'The editor is yours for six minutes.' });
    assert.deepEqual(calls.codex.read(other), { status: 'steered' });
    assert.match(calls.claude.reminder(), /Check the draft too/);
    await until(() => chat(sender).messages.some(item => item.text === 'The editor is yours for six minutes.'));
    assert.equal(chat(sender).runs.length, 1);
    assert.equal(chat(target).runs.length, 1);
    hold.release();
    await until(() => chat(sender).runs[0].finishedAt && chat(target).runs[0].finishedAt);
  } finally {
    acknowledge.release();
    reverse.release();
    hold.release();
    await workspace.close();
  }
  let recovered;
  const reopened = await open(dataDir, async input => {
    recovered = input.chatMessaging.read(sent);
    return { text: 'Done.' };
  });
  try {
    reopened.workspace.sendMessage({ id: sender, text: 'Did the other agent reply?' });
    await reopened.finished(sender);
    assert.deepEqual(recovered, { status: 'replied', text: 'The editor is yours for six minutes.' });
  } finally { await reopened.workspace.close(); }
});

test('a Claude question answer bypasses an earlier agent receipt and a written steer survives the dispatch deadline', { timeout: 8000 }, async t => {
  const sender = gate(), receiver = gate(), asked = gate(), written = gate(), acknowledge = gate();
  const agent = { id: 'lead', role: 'lead', label: 'Lead', ...lead };
  const writes = [];
  let source;
  const { workspace, until } = await open(tempDir(t), async input => {
    if (input.provider !== 'claude') {
      source = input;
      await sender.promise;
    } else {
      input.registerNativeSteer(async (entry, _signal, transport) => {
        writes.push({ ...entry, answeringQuestion: transport.answeringQuestion });
        transport.onSubmitted();
        if (entry.fromConvokeAgent) {
          written.release();
          await acknowledge.promise;
        }
        return true;
      });
      await input.requestQuestion({ prompt: 'Add them to the game?', options: ['Yes', 'No'], blocking: false }, input.signal);
      asked.release();
      await receiver.promise;
    }
    return { text: 'Done.' };
  }, undefined, catalog, { agentSteerTimeoutMs: 150, getNativePreferences: () => ({ nativeSessions: true }) });
  try {
    workspace.updateAccessSettings({ accessMode: 'full' });
    const projectId = workspace.createProject({ name: 'Studio' }).projects.at(-1).id;
    const id = workspace.createConversation({ projectId }).activeConversationId;
    const from = workspace.createConversation({ projectId }).activeConversationId;
    workspace.sendMessage({ id, text: 'Receive', lead: { ...lead, provider: 'claude' } });
    workspace.sendMessage({ id: from, text: 'Send', lead });
    await asked.promise;
    await until(() => Boolean(source));
    const sent = await source.chatMessaging.send({ agent, conversationId: id, message: 'Agent note' });
    await written.promise;
    await new Promise(resolve => setTimeout(resolve, 225));
    assert.deepEqual(source.chatMessaging.read(sent), { status: 'steering' });
    const chat = workspace.exportData({ id }).conversation;
    const run = chat.runs[0];
    workspace.answerQuestion({ id, runId: run.id, questionId: run.pendingQuestion.id, text: 'Yes' });
    await until(() => !run.pendingQuestion);
    assert.equal(writes[1].answeringQuestion, true);
    assert.match(writes[1].text, /Add them to the game.*\nYes/s);
    assert.equal(chat.messages.at(-1).inReplyToQuestion, 'Add them to the game?');
    assert.equal(chat.queuedMessages.length, 1);
    acknowledge.release();
    await until(() => !chat.queuedMessages.length);
    assert.deepEqual(source.chatMessaging.read(sent), { status: 'steered' });
    assert.equal(writes.length, 2);
  } finally {
    acknowledge.release();
    receiver.release();
    sender.release();
    await workspace.close();
  }
});

test('a timed-out agent write is never replayed and a late positive receipt removes manual Send', { timeout: 8000 }, async t => {
  const receiver = gate();
  const sender = gate();
  const acknowledgement = gate();
  const agent = { id: 'lead', role: 'lead', label: 'Lead', ...lead };
  let sourceCall, targetCall, signal;
  let writes = 0;
  const { workspace, until } = await open(tempDir(t), undefined, undefined, catalog, {
    agentSteerTimeoutMs: 150,
    orchestrator: { async run(call) {
      call.onEvent({ type: 'agent_upsert', agent });
      if (call.text === 'Receive') {
        targetCall = call;
        call.registerSteer('lead', async (_entry, deliverySignal) => {
          writes++;
          signal = deliverySignal;
          await acknowledgement.promise;
          return true;
        });
        await receiver.promise;
      } else {
        sourceCall = call;
        await sender.promise;
      }
      return { text: 'Done.' };
    } },
  });
  try {
    workspace.updateAccessSettings({ accessMode: 'full' });
    const projectId = workspace.createProject({ name: 'Studio' }).projects.at(-1).id;
    const id = workspace.createConversation({ projectId }).activeConversationId;
    const source = workspace.createConversation({ projectId }).activeConversationId;
    workspace.sendMessage({ id, text: 'Receive', lead });
    workspace.sendMessage({ id: source, text: 'Send', lead });
    const receipt = await sourceCall.chatMessaging.send({ agent, conversationId: id, message: 'Check the draft.' });
    const chat = () => workspace.getState().conversations.find(chat => chat.id === id);
    await until(() => chat().queuedMessages[0]?.deliveryStatus === 'unconfirmed');
    assert.equal(signal.aborted, true);
    await targetCall.notifySteerReady('lead');
    assert.equal(writes, 1);
    acknowledgement.release();
    await until(() => chat().messages.some(message => message.id === receipt.messageId));
    assert.equal(chat().queuedMessages.length, 0);
    assert.deepEqual(sourceCall.chatMessaging.read(receipt), { status: 'steered' });
    assert.equal(writes, 1);
  } finally {
    acknowledgement.release();
    receiver.release();
    sender.release();
    await workspace.close();
  }
});

test('reasoning changes send only settings, coalesce saves and survive an immediate close', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const patches = [];
  const { workspace } = await open(dataDir, undefined, undefined, catalog, {
    store, publishConversationUpdates: update => patches.push(update),
  });
  const id = workspace.createConversation().activeConversationId;
  const chat = workspace.getState().conversations.find(item => item.id === id);
  chat.messages.push({ id: 'old', role: 'user', text: 'x'.repeat(1_000_000) });
  const saveCheckpoint = store.saveCheckpoint;
  let writes = 0;
  store.save = () => assert.fail('unexpected synchronous save');
  store.saveCheckpoint = state => { writes++; return saveCheckpoint(state); };
  const before = workspace.getState().revision;
  for (const reasoningMode of ['low', 'medium', 'high']) {
    const result = workspace.updateSettings({ id, lead: { ...lead, reasoningMode } }, { compact: true });
    assert.equal(result, patches.at(-1));
    assert.deepEqual(result.conversations, []);
    assert.equal(result.chatChange.id, id);
    assert.equal(result.chatChange.leadOnly, true);
    assert.equal(result.chatChange.fields.settings.lead.reasoningMode, reasoningMode);
    assert.ok(JSON.stringify(result).length < 2000);
  }
  assert.equal(patches.at(-1).revision, before + 3);
  assert.equal(writes, 0);
  assert.throws(() => workspace.updateSettings({ id, lead: { ...lead, reasoningMode: 'bad mode' } }, { compact: true }), /reasoning mode/);
  assert.equal(chat.settings.lead.reasoningMode, 'high');
  await workspace.close();
  assert.equal(writes, 1);
  assert.equal(store.load().conversations.find(item => item.id === id).settings.lead.reasoningMode, 'high');
});

test('compact sidebar and queue edits preserve history without a synchronous workspace write', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const { workspace } = await open(dataDir, undefined, undefined, catalog, {
    store, publishConversationUpdates() {},
  });
  const id = workspace.createConversation().activeConversationId;
  const chat = workspace.getState().conversations.find(item => item.id === id);
  chat.messages.push({ role: 'user', text: 'x'.repeat(1_000_000) });
  chat.queuedMessages = [{ id: 'queued', text: 'Draft' }];
  chat.queuePaused = 'Paused';
  const options = { compact: true };
  const request = { id, messageId: 'queued' };
  store.save = () => assert.fail('unexpected synchronous save');
  assert.deepEqual(workspace.renameConversation({ id, title: 'Changed' }, options).chatChange.fields,
    { title: 'Changed', titleEdited: true });
  assert.deepEqual(workspace.setConversationPinned({ id, pinned: true }, options).chatChange.fields, { pinned: true });
  assert.deepEqual(workspace.markConversationUnread({ id }, options).chatChange.fields, { markedUnread: true });
  const begin = workspace.beginQueuedMessageEdit(request, options);
  assert.deepEqual(begin.conversations, []);
  assert.equal(begin.queues[0].queuedMessages[0].editing, true);
  const cancelled = workspace.cancelQueuedMessageEdit(request, options);
  assert.equal(cancelled.queues[0].queuedMessages[0].editing, undefined);
  workspace.beginQueuedMessageEdit(request, options);
  const result = workspace.editQueuedMessage({ ...request, text: 'Updated' }, options);
  assert.equal(result.queues[0].queuedMessages[0].text, 'Updated');
  assert.deepEqual(result.conversations, []);
  await workspace.close();
  const saved = store.load().conversations.find(item => item.id === id);
  assert.equal(saved.title, 'Changed');
  assert.equal(saved.queuedMessages[0].text, 'Updated');
  assert.equal(saved.messages[0].text.length, 1_000_000);
});

test('a failed settings save keeps the previous lead model', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const { workspace } = await open(dataDir, undefined, undefined, catalog, { store });
  const id = workspace.createConversation().activeConversationId;
  workspace.updateSettings({ id, lead });
  const save = store.save;
  try {
    store.save = () => { throw new Error('Settings could not be written'); };
    assert.throws(() => workspace.updateSettings({ id, lead: { provider: 'claude', model: 'default' } }), /Settings could not be written/);
    assert.deepEqual(workspace.getState().conversations.find(chat => chat.id === id).settings.lead, lead);
  } finally {
    store.save = save;
    await workspace.close();
  }
});

test('migrates selected chat records and projects without changing existing IDs or resuming old work', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const createdAt = '2026-11-07T12:00:00.000Z';
  const local = { id: 'local', projectId: 'existing-project', title: 'Edited in destination', messages: [], runs: [] };
  const existingProject = { id: 'existing-project', name: 'Destination project' };
  store.save({ ...store.load(), activeConversationId: local.id, conversations: [local], projects: [existingProject] });
  const { workspace, calls } = await open(dataDir, undefined, undefined, catalog, { store });
  const latestRun = { id: 'old-limit', status: 'failed', model: lead, events: [], agents: [], finishedAt: createdAt,
    usage: { totalTokens: 11 }, usageLimit: { resetAt: createdAt, autoContinue: true } };
  const message = { id: 'message-1', role: 'user', createdAt, text: 'Earlier message',
    attachments: [{ id: 'attachment-a', name: 'notes.md' }] };
  const version = { after: message.id, editions: [{ messageId: 'earlier-version', history: { runs: [], messages: [] } }] };
  const nativeSessions = { codex: { id: '6b1c4ed3-7706-4d62-a375-1f54da745d21', adopted: true } };
  const queued = { id: 'followup', text: 'Unsaved steer', sending: true, steeringRunId: 'worker-turn', steeringAt: createdAt };
  const selected = { id: 'selected-chat', projectId: 'old-project', title: 'Selected archived chat', archived: true, pinned: true,
    createdAt, messages: [message], runs: [latestRun], messageVersions: [version], nativeSessions,
    agentChats: [{ id: 'previous-worker', messages: [], queuedMessages: [queued], runs: [{ id: 'worker-turn', status: 'running',
      createdAt, agents: [{ id: 'previous-worker', status: 'running' }], events: [] }] }] };
  const reassociated = { id: 'reassociated', title: 'Previous workspace', createdAt, messages: [], runs: [], projectId: 'existing-project' };
  const source = { conversations: [{ ...local, title: 'Edited only in source' }, selected, reassociated, selected], projects: [
    { id: 'old-project', name: 'Old project' }, { id: 'unselected-project', name: 'Unselected project' },
    { id: 'existing-project', name: 'Different in source' },
  ] };
  const original = structuredClone(source);
  const result = workspace.migrateConversationStorage(source);
  assert.equal(result.migrated, 2);
  assert.equal(result.skipped, 2);
  assert.equal(result.state.activeConversationId, local.id);
  assert.deepEqual(store.load().projects, [existingProject, source.projects[0]]);
  assert.equal(store.load().conversations.find(chat => chat.id === local.id).title, local.title);
  const saved = store.load().conversations.find(chat => chat.id === selected.id);
  assert.equal(saved.projectId, 'old-project');
  assert.equal(saved.archived, true);
  assert.equal(saved.pinned, true);
  assert.deepEqual(saved.messages, [message]);
  assert.deepEqual(saved.messageVersions, [version]);
  assert.deepEqual(saved.nativeSessions, nativeSessions);
  assert.deepEqual(saved.runs[0].usage, latestRun.usage);
  assert.equal(saved.runs[0].usageLimit.autoContinue, false);
  assert.equal(saved.agentChats[0].runs[0].status, 'cancelled');
  assert.match(saved.agentChats[0].queuePaused, /Review the queue/);
  assert.equal(saved.agentChats[0].queuedMessages[0].steeringRunId, undefined);
  assert.deepEqual(source, original);
  assert.equal(calls.length, 0);
  await workspace.close();
});

test('blocks switching folders during a worker turn and never publishes a failed migration write', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const finish = gate();
  const { workspace, until } = await open(dataDir, async () => {
    await finish.promise;
    return { text: 'Worker completed.' };
  }, undefined, catalog, { store });
  const id = workspace.createConversation().activeConversationId;
  workspace.updateSettings({ id, workers: [worker] });
  assert.equal(workspace.canChangeConversationStorage(), true);
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Review the conversation storage settings.' });
  assert.equal(workspace.canChangeConversationStorage(), false);
  const candidate = { conversations: [{ id: 'move-me', title: 'A chat to migrate', messages: [], runs: [] }], projects: [] };
  const save = store.save;
  try {
    store.save = () => { throw new Error('Destination unavailable'); };
    assert.throws(() => workspace.migrateConversationStorage(candidate), /Destination unavailable/);
    assert.ok(!workspace.getState().conversations.some(chat => chat.id === 'move-me'));
    assert.ok(!store.load().conversations.some(chat => chat.id === 'move-me'));
  } finally {
    store.save = save;
    finish.release();
  }
  assert.equal(workspace.migrateConversationStorage(candidate).migrated, 1);
  await until(state => state.conversations.find(chat => chat.id === id)?.agentChats[0].runs[0]?.status === 'completed');
  assert.equal(workspace.canChangeConversationStorage(), true);
  await workspace.close();
});

test('deleting a migrated record can keep the previous directory’s shared session logs', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const id = 'migrated-chat';
  const runId = 'run-one';
  const callId = 'call-one';
  const sessionRoot = provider => path.join(dataDir, 'archive', provider);
  const log = path.join(sessionRoot('codex'), id, runId, callId + '.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, JSON.stringify({ type: 'session_started', version: 1, provider: 'codex', conversationId: id, runId, callId }) + '\n');
  const { workspace } = await open(dataDir, undefined, undefined, catalog, { store, sessionRoot });
  const source = { conversations: [{ id, title: 'A shared chat', messages: [], runs: [] }], projects: [] };
  workspace.migrateConversationStorage(source);
  workspace.deleteConversation({ id }, { retainArchivedLogs: true });
  assert.ok(fs.existsSync(log));
  assert.equal(store.load().conversations.length, 0);
  workspace.migrateConversationStorage(source);
  workspace.deleteConversation({ id });
  assert.ok(!fs.existsSync(log));
  await workspace.close();
});

test('completed replies persist the final answer and retain separate progress in the activity stream', async t => {
  const dir = tempDir(t);
  const { workspace, finished } = await open(dir, async ({ onEvent }) => {
    onEvent({ type: 'text_delta', sectionId: 'progress', text: 'Waiting ' });
    onEvent({ type: 'text_delta', sectionId: 'progress', text: 'for approval.' });
    onEvent({ type: 'text_delta', sectionId: 'answer', text: 'The connection works.' });
    return { text: 'The connection works.' };
  });
  const started = workspace.sendMessage({ id: null, text: 'Verify the connection.', lead });
  const id = started.activeConversationId;
  await finished(id);
  await workspace.close();
  const chat = createSessionStore(dir).load().conversations.find(conversation => conversation.id === id);
  assert.deepEqual(chat.messages.filter(message => message.role === 'assistant').map(message => message.text), ['The connection works.']);
  assert.deepEqual(chat.runs[0].events.filter(event => event.type === 'text_delta').map(({ sectionId, text }) => [sectionId, text]), [
    ['progress', 'Waiting for approval.'],
    ['answer', 'The connection works.'],
  ]);
});

test('streaming defers background saves behind an in-flight write and still saves the completed reply', { timeout: 6000 }, async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const initialWrite = gate();
  const allowWrite = gate();
  const complete = gate();
  const save = store.saveCheckpoint;
  let writes = 0;
  let emit;
  store.saveCheckpoint = async state => {
    if (++writes === 1) {
      initialWrite.release();
      await allowWrite.promise;
    }
    return save(state);
  };
  const { workspace, finished } = await open(dataDir, async ({ onEvent }) => {
    emit = onEvent;
    onEvent({ type: 'text_delta', text: 'First update' });
    await complete.promise;
    return { text: 'Completed reply' };
  }, undefined, catalog, { store });
  try {
    workspace.sendMessage({ id: null, text: 'Start' });
    const id = workspace.getState().activeConversationId;
    await initialWrite.promise;
    emit({ type: 'text_delta', text: 'Another update' });
    await new Promise(resolve => setTimeout(resolve, 750));
    assert.equal(writes, 1);
    allowWrite.release();
    complete.release();
    await finished(id);
    const saved = store.load().conversations[0];
    assert.equal(saved.runs[0].status, 'completed');
    assert.equal(saved.messages.at(-1).text, 'Completed reply');
  } finally {
    allowWrite.release();
    complete.release();
    await workspace.close();
  }
});

for (const fail of [false, true]) {
  test('automatic queue handoff publishes completion before the shared save ' + (fail ? 'fails' : 'succeeds'),
    { timeout: 10000 }, async t => {
      const dataDir = tempDir(t);
      const store = createSessionStore(dataDir);
      const ready = gate(), finish = gate(), saving = gate(), release = gate(), next = gate();
      const finishNext = gate();
      let writes = 0;
      let shown;
      const errors = [];
      const { workspace, calls } = await open(dataDir, async (_input, index) => {
        if (index === 1) {
          ready.release();
          await finish.promise;
          return { text: 'First reply' };
        }
        next.release();
        await finishNext.promise;
        return { text: 'Second reply' };
      }, undefined, catalog, {
        store, reportError: error => errors.push(error),
        publishConversationUpdates: update => {
          if (update.conversations.length) shown = structuredClone(update.conversations[0]);
        },
      });
      try {
        const id = workspace.createConversation().activeConversationId;
        workspace.sendMessage({ id, lead, text: 'First', autoDelegate: false });
        await ready.promise;
        workspace.sendMessage({ id, text: 'Second', followUpMode: 'queue' });
        const write = store.saveCheckpoint;
        store.save = () => assert.fail('Synchronous workspace save in handoff');
        store.saveCheckpoint = async state => {
          writes++;
          saving.release();
          await release.promise;
          if (fail && writes === 1) throw new Error('Disk unavailable');
          return write(state);
        };
        finish.release();
        await saving.promise;
        assert.equal(shown.runs[0].status, 'completed');
        assert.equal(shown.messages.at(-2).text, 'First reply');
        assert.equal(shown.messages.at(-1).text, 'Second');
        assert.equal(shown.queuedMessages.length, 0);
        assert.equal(calls.length, 1);
        assert.equal(writes, 1);
        release.release();
        if (fail) {
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(shown.runs.length, 1);
          assert.equal(shown.queuedMessages[0].text, 'Second');
          assert.match(shown.queuePaused, /Disk unavailable/);
          assert.equal(calls.length, 1);
        } else {
          await next.promise;
          assert.equal(writes, 1);
          assert.equal(store.load().conversations[0].messages.at(-1).text, 'Second');
          assert.deepEqual(errors, []);
        }
      } finally {
        release.release();
        finish.release();
        finishNext.release();
        await workspace.close();
      }
    });
}

test('a finished turn flushes asynchronously and shutdown waits for its durable checkpoint', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const original = store.saveCheckpoint;
  const entered = gate();
  const release = gate();
  store.saveCheckpoint = async state => {
    entered.release();
    await release.promise;
    return original(state);
  };
  const { workspace } = await open(dataDir, async () => ({ text: 'Reply' }), undefined, catalog, { store });
  const { activeConversationId: id } = workspace.sendMessage({ id: null, lead, text: 'Prompt', autoDelegate: false });
  let shutdown;
  try {
    await entered.promise;
    assert.equal(workspace.getState().conversations.find(chat => chat.id === id).runs[0].status, 'completed');
    assert.equal(store.load().conversations[0].runs[0].status, 'running');
    assert.equal(workspace.canChangeConversationStorage(), false);
    let closed = false;
    shutdown = workspace.close().then(() => { closed = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false);
  } finally {
    release.release();
    await (shutdown ?? workspace.close());
  }
  assert.equal(store.load().conversations[0].messages.at(-1).text, 'Reply');
});

test('linked history synchronization can return a narrow durable update to the desktop', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const id = 'linked-chat';
  const nativeId = '6b1c4ed3-7706-4d62-a375-1f54da745d20';
  store.save({ ...store.load(), activeConversationId: id, conversations: [{ id, title: 'Linked',
    messages: [], runs: [], nativeSessions: { codex: { id: nativeId, adopted: true } } }] });
  const updates = [];
  const workspace = createWorkspace({ store, dataDir, publishConversationUpdates: update => updates.push(update),
    providerImport: { async linked(provider, _link, options) {
      assert.equal(provider, 'codex');
      assert.equal(options.background, true);
      return { messages: [{ role: 'user', text: 'Prompt from Codex', createdAt: '2026-12-03T21:02:00.000Z', itemId: 'external' }] };
    } } });
  const sync = () => workspace.syncNativeConversation({ id, providerId: 'codex' }, { compact: true });
  try {
    const changed = await sync();
    assert.equal(changed, updates[0]);
    assert.deepEqual(changed.conversations.map(chat => chat.id), [id]);
    assert.equal(changed.projects, undefined);
    assert.equal(store.load().conversations[0].messages[0].text, 'Prompt from Codex');
    assert.deepEqual(await sync(), { baseRevision: changed.revision, revision: changed.revision, conversations: [] });
    assert.equal(updates.length, 1);
  } finally {
    await workspace.close();
  }
});

test('rapid chat switches defer linked history work and join the in-flight Codex read', { timeout: 8000 }, async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const requested = gate();
  const release = gate();
  const changed = gate();
  const rechecked = gate();
  const calls = [];
  const chats = ['first', 'second'].map((id, index) => ({ id, title: id, titleEdited: true, runs: [], messages: [],
    nativeSessions: { codex: { id: '6b1c4ed3-7706-4d62-a375-1f54da745d2' + index } } }));
  const [first, second] = chats;
  store.save({ ...store.load(), conversations: chats });
  const workspace = createWorkspace({ store, dataDir,
    publishConversationUpdates(update) {
      if (update.conversations.find(chat => chat.id === second.id)?.messages.length) changed.release();
    },
    providerImport: { async linked(_provider, link, options) {
      calls.push({ id: link.id, options });
      if (link.id !== second.nativeSessions.codex.id) return { unchanged: true, version: 'other' };
      if (options.after === 'observed') {
        rechecked.release();
        return { unchanged: true, version: 'observed' };
      }
      requested.release();
      await release.promise;
      return { version: 'observed', messages: [{ role: 'user', text: 'New Codex message', createdAt: '2026-12-03T21:02:00.000Z', itemId: 'external' }] };
    } } });
  try {
    workspace.selectConversation({ id: first.id }, { compact: true });
    const selected = workspace.selectConversation({ id: second.id }, { compact: true });
    assert.equal(selected.activeConversationId, second.id);
    assert.deepEqual(selected.conversations, []);
    assert.deepEqual(calls, []);
    await requested.promise;
    assert.equal(calls[0].options.background, true);
    workspace.selectConversation({ id: first.id }, { compact: true });
    workspace.selectConversation({ id: second.id }, { compact: true });
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.deepEqual(calls.map(call => call.id), [second.nativeSessions.codex.id]);
    release.release();
    await changed.promise;
    assert.equal(store.load().conversations.find(chat => chat.id === second.id).messages[0].text, 'New Codex message');
    workspace.watchNativeSessions();
    await rechecked.promise;
    assert.equal(calls.filter(call => call.id === second.nativeSessions.codex.id).length, 2);
  } finally {
    release.release();
    await workspace.close();
  }
});

test('Codex sync saves and publishes the other chats while a large transcript is still loading', { timeout: 10000 }, async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const slow = gate();
  const changed = gate();
  const messages = [{ role: 'user', text: 'Prompt from Codex', createdAt: '2026-12-03T21:02:00.000Z', itemId: 'new-user' },
    { role: 'assistant', text: 'Reply from Codex', createdAt: '2026-12-03T21:03:00.000Z', itemId: 'new-response' }];
  const chats = [0, 1, 2, 3].map(i => ({ id: 'linked-' + i, title: 'Linked chat ' + i, titleEdited: true,
    runs: [], messages: [], updatedAt: '2026-10-27T21:00:00.000Z', nativeSessions: {
      codex: { id: '6b1c4ed3-7706-4d62-a375-1f54da745d2' + i, adopted: true },
    } }));
  const activeConversationId = chats[0].id;
  store.save({ ...store.load(), activeConversationId, conversations: chats });
  const savedCheckpoint = store.saveCheckpoint;
  const failures = [];
  let writes = 0;
  store.saveCheckpoint = async state => {
    if (writes++ === 0) throw new Error('Checkpoint temporarily unavailable');
    return savedCheckpoint(state);
  };
  const workspace = createWorkspace({ store, dataDir, providerImport: { async linked(_provider, link, options) {
    if (link.id === chats[0].nativeSessions.codex.id) await slow.promise;
    if (link.id !== chats[3].nativeSessions.codex.id || options?.after === 'new') return { unchanged: true, version: 'new' };
    return { messages, version: 'new' };
  } }, publish: state => {
    if (state.conversations.find(chat => chat.id === chats[3].id)?.messages.length === 2) changed.release();
  }, reportError: error => failures.push(error.message) });
  workspace.watchNativeSessions();
  let timer;
  try {
    await Promise.race([changed.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Codex update waited for the large transcript')), 7500);
    })]);
    assert.deepEqual(store.load().conversations[3].messages.map(message => message.text), messages.map(message => message.text));
    assert.deepEqual(failures, ['Checkpoint temporarily unavailable']);
    assert.equal(writes, 2);
  } finally {
    clearTimeout(timer);
    slow.release();
    await workspace.close();
  }
});

test('Codex side conversations resolve saved linked and copied imports by identity without changing them', async t => {
  const dataDir = tempDir(t);
  const parentId = '615bbd5c-216b-4f09-8178-cfcc36d2b1a1';
  const sideId = '615bbd5c-216b-4f09-8178-cfcc36d2b1a2';
  const importId = id => digest('codex:' + id);
  const time = new Date().toISOString();
  const side = { id: sideId, title: 'Unreal rendering question', updatedAt: time };
  const messages = [{ role: 'user', text: 'How does this render pass work?', createdAt: time }];
  const references = [];
  const providerImport = {
    async codexSideConversations(parent) {
      references.push(parent);
      return [side];
    },
    async codexSideConversation(parent, id) {
      references.push(parent);
      return id === sideId ? { ...side, messages, cwd: dataDir } : null;
    },
  };
  const chat = (id, extra = {}) => ({ id, title: side.title, titleEdited: true, messages: [], runs: [], ...extra });
  const store = createSessionStore(dataDir);
  const input = { ...store.load(), conversations: [
    chat('linked-parent', { nativeSessions: { codex: { id: parentId, home: dataDir } } }),
    chat('copied-parent', { importedFrom: { providerId: 'codex', id: importId(parentId) } }),
    chat('archived-side', { importedFrom: { providerId: 'codex', id: importId(sideId) }, archived: true }),
    chat('similar-title'),
  ] };
  store.save(input);
  const workspace = createWorkspace({ store, dataDir, providerImport });

  const mapped = { ...side, localConversationId: 'archived-side' };
  assert.deepEqual(await workspace.listCodexSideConversations({ id: 'linked-parent' }), [mapped]);
  assert.deepEqual(await workspace.listCodexSideConversations({ id: 'copied-parent' }), [mapped]);
  assert.deepEqual(await workspace.listCodexSideConversations({ id: 'similar-title' }), []);
  assert.deepEqual(await workspace.readCodexSideConversation({ id: 'copied-parent', sideId }), { ...mapped, messages });
  assert.deepEqual(references, [{ id: parentId, home: dataDir }, { importId: importId(parentId) }, { importId: importId(parentId) }]);
  await assert.rejects(workspace.readCodexSideConversation({ id: 'linked-parent', sideId: parentId }), /no longer available/);
  assert.deepEqual(store.load(), input);
});

test('the lead reads configured and native workers after switching models, providers and reopening', {timeout:15000}, async t => {
  const dir = tempDir(t);
  const models = structuredClone(catalog);
  models[0].models.push({id:'old-sonnet',label:'Old Sonnet',reasoningModes:[{id:'high'}]});
  models[1].models.push({id:'second',label:'Second Codex'});
  const child = 'a0981543-39d0-41d3-8246-3dff82501e89';
  const first = await open(dir, async input => {
    if (input.sessionInfo.phase === 'worker') {
      input.onEvent({type:'reasoning_delta',text:'Private reasoning event.'});
      return {text:'Worker report ' + input.sessionInfo.agentId};
    }
    if (input.sessionInfo.phase === 'agent_chat') return {text:'Direct reply.'};
    if (input.sessionInfo.phase === 'synthesis') {
      input.onEvent({type:'codex_worker',worker:{id:child,label:'Native worker',status:'completed',
        model:'native-model',instructions:'Review widths.',text:'Widths verified.'}});
    }
    return {text:'Done.'};
  },undefined,models);
  const workers = Array.from({length:11},(_,i)=>({...worker,id:'helper-'+i,label:'Helper '+i,model:'old-sonnet',reasoningMode:'high'}));
  const id = first.workspace.createConversation().activeConversationId;
  first.workspace.sendMessage({id,lead,workers,text:'Review this layout.',autoDelegate:false});
  await first.finished(id);
  assert.equal(first.calls.filter(c=>c.sessionInfo.phase==='worker').length,11);
  assert.ok(first.calls.filter(c=>c.sessionInfo.phase==='worker').every(c=>!c.workerHistory));
  first.workspace.sendAgentMessage({id,agentId:'helper-10',text:'Check the border.'});
  await first.until(s=>s.conversations[0].agentChats[0].runs.at(-1)?.finishedAt);
  assert.equal(first.calls.at(-1).workerHistory,undefined);
  first.workspace.sendMessage({id,lead:{provider:'codex',model:'second'},workers:[],text:'What models did they use?',autoDelegate:false});
  await first.finished(id);
  const sameProvider = first.calls.at(-1);
  assert.match(sameProvider.prompt,/old-sonnet/);
  assert.match(sameProvider.prompt,/native-model/);
  await assert.rejects(sameProvider.workerHistory.list(),/unavailable|abort/i);
  await first.workspace.close();

  const results = {};
  const resumed = await open(dir,async input=>{
    const history = input.workerHistory;
    results.list = await history.list();
    results.manual = await history.read({id:'helper-10'});
    results.native = await history.read({id:'codex/'+child});
    results.denied = await history.read({id:'lead'}).then(()=>false,()=>true);
    return {text:'I can read them.'};
  });
  try {
    resumed.workspace.sendMessage({id,lead:{provider:'claude',model:'default'},workers:[],text:'Do not delegate. Read the previous reports.'});
    await resumed.finished(id);
    assert.equal(resumed.calls.length,1);
    assert.equal(results.list.total,12);
    assert.equal(results.manual.worker.model,'old-sonnet');
    assert.equal(results.manual.worker.reasoningMode,'high');
    assert.deepEqual(results.manual.messages.map(row=>row.text),['Check clarity.','Worker report helper-10','Check the border.','Direct reply.']);
    assert.equal(results.native.worker.model,'native-model');
    assert.deepEqual(results.native.messages.map(m=>m.text),['Review widths.','Widths verified.']);
    assert.equal(results.denied,true);
    assert.doesNotMatch(JSON.stringify(results),/Private reasoning|Review this layout/);
  } finally { await resumed.workspace.close(); }
});

test('Codex sub-agent transcripts are scoped to the linked or imported parent chat', async t => {
  const dataDir = tempDir(t);
  const id = '1c991678-ffee-4a1f-af15-2627c900af35';
  const workerId = '1c991678-ffee-4a1f-af15-2627c900af36';
  const worker = { id: workerId, label: 'Map reviewer', status: 'completed' };
  const messages = [{ role: 'assistant', text: 'Report' }];
  const lookups = [];
  const store = createSessionStore(dataDir);
  const saved = store.load();
  const chat = (id, source) => ({ id, title: 'Map', titleEdited: true, messages: [], runs: [], ...source });
  const importId = digest('codex:' + id);
  saved.conversations = [chat('linked', { nativeSessions: { codex: { id, home: dataDir } } }),
    chat('copied', { importedFrom: { providerId: 'codex', id: importId } }), chat('unrelated')];
  store.save(saved);
  const workspace = createWorkspace({ dataDir, store, providerImport: { async codexWorkers(parent, selected) {
    lookups.push([parent, selected]);
    return selected ? [{ ...worker, messages }] : [worker];
  } } });
  assert.deepEqual(await workspace.listCodexWorkers({ id: 'linked' }), [{ ...worker, provider: 'codex' }]);
  assert.deepEqual(await workspace.readCodexWorker({ id: 'copied', workerId }), { ...worker, messages, provider: 'codex' });
  assert.deepEqual(await workspace.listCodexWorkers({ id: 'unrelated' }), []);
  await assert.rejects(workspace.readCodexWorker({ id: 'unrelated', workerId }), /no longer available/);
  assert.deepEqual(lookups, [[{ id, home: dataDir }, undefined], [{ importId }, workerId]]);
  assert.deepEqual(store.load(), saved);
});

test('native Codex worker updates persist without becoming Convoke-dispatched agents', async t => {
  const dataDir = tempDir(t);
  const live = gate();
  const workerId = '1c991678-ffee-4a1f-af15-2627c900af36';
  const { workspace, until, calls } = await open(dataDir, async ({ onEvent }) => {
    onEvent({ type: 'codex_worker', worker: { id: workerId, label: 'Reviewer', status: 'running' } });
    await live.promise;
    onEvent({ type: 'codex_worker', worker: { id: workerId, status: 'completed', text: 'Map reviewed' } });
    return { text: 'Done', usage: {} };
  });
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id, lead });
    workspace.sendMessage({ id, text: 'Inspect the map.' });
    await until(state => state.conversations[0].runs[0]?.nativeWorkers?.[0]?.status === 'running');
    live.release();
    const store = createSessionStore(dataDir);
    // A notification already scheduled by the worker can arrive while the checkpoint is flushing.
    await until(() => Boolean(store.load().conversations[0].runs[0].finishedAt));
    const run = store.load().conversations[0].runs[0];
    assert.equal(run.nativeWorkers.length, 1);
    assert.deepEqual(run.agents.map(agent => agent.id), ['lead']);
    const child = await workspace.readCodexWorker({ id, workerId });
    assert.equal(child.status, 'completed');
    assert.equal(child.label, 'Reviewer');
    assert.equal(child.text, 'Map reviewed');
    assert.equal(calls.length, 1);
  } finally {
    live.release();
    await workspace.close();
  }
});

test('linked project imports load compressed chat history only when requested, and share concurrent reads', async t => {
  const dataDir = tempDir(t);
  const nativeId = '8399f039-e90f-4a87-8894-a4a5e9ed054b';
  const sourceId = digest('codex:' + nativeId);
  const time = new Date().toISOString();
  const waiting = gate();
  let reads = 0;
  const providerImport = {
    async read() {
      return { conversations: [{ id: sourceId, title: 'Programming 1', createdAt: time, updatedAt: time,
        messages: [], original: { id: nativeId, home: dataDir }, historyPending: true }],
      project: { id: 'test-project', name: 'Native project' }, skipped: 0, alreadyImportedIds: [] };
    },
    async linked(_provider, link) {
      assert.equal(link.id, nativeId);
      reads++;
      await waiting.promise;
      return { model: 'default', reasoningMode: 'medium', messages: [{ role: 'user', text: 'Original prompt', createdAt: time }] };
    },
  };
  const options = { providerImport };
  const original = await open(dataDir, undefined, undefined, catalog, options);
  const imported = await original.workspace.importProviderConversations({ providerId: 'codex', linkNative: true, providerProjectId: 'test-project' });
  const chat = imported.state.conversations[0];
  assert.equal(chat.nativeSessions.codex.historyPending, true);
  assert.deepEqual(chat.messages, []);
  assert.equal(reads, 0);
  await original.workspace.close();

  const { workspace } = await open(dataDir, undefined, undefined, catalog, options);
  assert.throws(() => workspace.sendMessage({ id: chat.id, text: 'Continue', lead }), /wait for its Codex history/);
  const request = { id: chat.id, providerId: 'codex' };
  const requests = [workspace.syncNativeConversation(request), workspace.syncNativeConversation(request)];
  assert.equal(reads, 1);
  waiting.release();
  await Promise.all(requests);
  const saved = createSessionStore(dataDir).load().conversations[0];
  assert.equal(saved.nativeSessions.codex.id, nativeId);
  assert.equal(saved.nativeSessions.codex.historyPending, undefined);
  assert.deepEqual(saved.messages.map(message => message.text), ['Original prompt']);
  assert.deepEqual(saved.settings.lead, { ...lead, reasoningMode: 'medium' });
  await workspace.close();
});

test('new chats link a native lead once, use it after reopening, and merge provider messages without a second copy', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const nativeId = '8399f039-e90f-4a87-8894-a4a5e9ed054b';
  const rows = [];
  const options = {
    getNativePreferences: () => ({ nativeSessions: true, groupNativeSessions: true }),
    providerImport: { linked: async (_provider, link) => link.id === nativeId ? { home: dataDir, messages: rows } : null },
  };
  const adapter = async input => {
    if (!input.nativeSession) return { text: 'Private reply' };
    input.onEvent({ type: 'native_session', sessionId: nativeId, home: dataDir, grouped: true });
    rows.push({ role: 'user', text: input.prompt, createdAt: new Date().toISOString(), itemId: input.nativeSession.messageId },
      { role: 'assistant', text: 'Native reply', createdAt: new Date().toISOString() });
    return { text: 'Native reply', usage: { inputTokens: 4, outputTokens: 3 } };
  };
  let current = await open(dataDir, adapter, undefined, catalog, options);
  const state = current.workspace.sendMessage({ id: null, text: 'Start linked chat.', lead, autoDelegate: false });
  const id = state.conversations[0].id;
  await current.finished(id);
  assert.equal(current.calls[0].prompt, 'Start linked chat.');
  assert.equal(current.calls[0].nativeSession.group, true);
  assert.equal(current.calls[0].nativeSession.id, undefined);
  assert.equal(current.workspace.getState().conversations[0].nativeSessions.codex.id, nativeId);
  await current.workspace.close();

  current = await open(dataDir, adapter, undefined, catalog, options);
  await current.workspace.openOriginalConversation({ id, providerId: 'codex' }, async source => {
    assert.equal(source.nativeId, nativeId);
  });
  assert.throws(() => current.workspace.sendMessage({ id, text: 'Concurrent message', lead }), /Continue in Convoke/);
  rows.push({ role: 'user', text: 'A question from Codex', createdAt: new Date().toISOString(), itemId: 'external-1' },
    { role: 'assistant', text: 'An answer from Codex', createdAt: new Date().toISOString(), itemId: 'external-2' });
  await current.workspace.syncNativeConversation({ id, providerId: 'codex', continueHere: true });
  await current.workspace.syncNativeConversation({ id, providerId: 'codex' });
  assert.deepEqual(current.workspace.getState().conversations[0].messages.map(message => message.text),
    ['Start linked chat.', 'Native reply', 'A question from Codex', 'An answer from Codex']);

  current.workspace.sendMessage({ id, text: 'Continue with the same provider.', lead, autoDelegate: false });
  await current.finished(id);
  assert.equal(current.calls[0].nativeSession.id, nativeId);
  assert.equal(current.calls[0].prompt, 'Continue with the same provider.');
  assert.doesNotMatch(current.calls[0].nativeSession.instructions, /Start linked chat|A question from Codex/);
  const reply = current.workspace.getState().conversations[0].messages.at(-1);
  const forked = current.workspace.forkConversation({ id, messageId: reply.id }).conversations[0];
  assert.deepEqual(forked.nativeSessions, {});
  assert.equal(current.workspace.getState().conversations.find(chat => chat.id === id).nativeSessions.codex.id, nativeId);
  await current.workspace.close();
});

test('switching providers compacts context, prioritizes the latest desktop task, and keeps independent native links', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const ids = { codex: '8399f039-e90f-4a87-8894-a4a5e9ed054b', claude: '8399f039-e90f-4a87-8894-a4a5e9ed054c' };
  const rows = { codex: [], claude: [] };
  const claude = { provider: 'claude', model: 'default' };
  let linking = false;
  const current = await open(dataDir, async (input, number) => {
    const { provider, nativeSession, prompt } = input;
    const answer = number === 1 ? 'I opened Steam.' : number === 2 ? 'I opened Calculator through Windows Search.' : 'Repeated the latest task.';
    if (number <= 2) input.onEvent({ type: 'computer_activity', title: 'Started Computer Use', status: 'succeeded' });
    if (nativeSession) {
      input.onEvent({ type: 'native_session', sessionId: ids[provider], inputHash: digest(prompt.trim()) });
      rows[provider].push({ role: 'user', text: prompt, createdAt: new Date().toISOString() },
        { role: 'assistant', text: answer, createdAt: new Date().toISOString() });
    }
    return { text: answer };
  }, undefined, catalog, {
    getNativePreferences: () => ({ nativeSessions: linking }),
    providerImport: { linked: async (provider, link) => link.id === ids[provider] ? { messages: rows[provider] } : null },
  });
  const { workspace, calls, finished } = current;
  const id = workspace.sendMessage({ id: null, lead, text: 'Open Steam via PC Control.' }).activeConversationId;
  await finished(id);
  workspace.sendMessage({ id, lead, text: 'Open Calculator via PC Control.' });
  await finished(id);
  const firstSwitch = workspace.sendMessage({ id, lead: claude, text: 'Do the same thing.' });
  assert.deepEqual(firstSwitch.conversations[0].runs.at(-1).contextCompaction, { from: 'codex', status: 'running' });
  await finished(id);
  assert.equal(calls[2].nativeSession, undefined);
  assert.match(calls[2].prompt, /Windows Search|Open Calculator/);
  assert.doesNotMatch(calls[2].prompt, /Open Steam|I opened Steam/);
  assert.equal(calls[2].sessionInfo.agentId, 'lead');

  linking = true;
  workspace.sendMessage({ id, lead, text: 'Check the result in Codex.' });
  await finished(id);
  workspace.sendMessage({ id, lead: claude, text: 'Review the latest work in Claude.' });
  await finished(id);
  workspace.sendMessage({ id, lead, text: 'Finish in Codex.' });
  await finished(id);
  const chat = workspace.getState().conversations[0];
  assert.equal(chat.nativeSessions.codex.id, ids.codex);
  assert.equal(chat.nativeSessions.claude.id, ids.claude);
  assert.equal(calls[3].nativeSession.id, undefined);
  assert.equal(calls[4].nativeSession.id, undefined);
  assert.equal(calls[5].nativeSession.id, ids.codex);
  assert.match(calls[4].prompt, /^Review the latest work in Claude\.\n\n[\s\S]+Codex/);
  assert.equal(chat.runs.filter(run => run.contextCompaction?.status === 'completed').length, 4);
  assert.equal(chat.messages[8].text, 'Review the latest work in Claude.');
  await workspace.syncNativeConversation({ id, providerId: 'codex' });
  await workspace.syncNativeConversation({ id, providerId: 'claude' });
  assert.equal(chat.messages.length, 12);
  assert.equal(calls.length, 6);
  await workspace.close();
});

test('native Codex forks have independent IDs, keep their cutoff, and follow the linking setting', async t => {
  const dataDir = tempDir(t);
  const originalId = '8399f039-e90f-4a87-8894-a4a5e9ed054b';
  const forkId = '8399f039-e90f-4a87-8894-a4a5e9ed054c';
  const oldReply = { role: 'assistant', text: 'A forkable answer', itemId: 'answer', createdAt: '2026-12-02T11:00:01.000Z' };
  const rows = [
    { role: 'user', text: 'Question for the parent', itemId: 'question', createdAt: '2026-12-02T11:00:00.000Z' },
    oldReply,
  ];
  const store = createSessionStore(dataDir);
  const calls = [];
  const desktopRows = [
    { role: 'user', text: 'Desktop fork follow-up', itemId: 'followup', createdAt: '2026-12-02T11:00:02.000Z' },
    { role: 'assistant', text: 'Desktop fork reply', itemId: 'fork-reply', createdAt: '2026-12-02T11:00:03.000Z' },
  ];
  let paginated = false;
  const providerImport = {
    read: async () => ({ conversations: [{ id: 'fixture', title: 'Parent',
      createdAt: rows[0].createdAt, updatedAt: rows[1].createdAt, messages: rows, original: { id: originalId, cwd: dataDir } }],
      alreadyImportedIds: [], skipped: 0 }),
    linked: async (_, link) => link.id === forkId ? paginated ? { messages: desktopRows, historyBase: originalId }
      : { messages: [...rows, ...desktopRows] } : null,
  };
  let linking = true;
  const workspace = createWorkspace({ store, dataDir, getNativePreferences: () => ({ nativeSessions: linking }), providerImport,
    providers: { async forkCodex(options) {
      calls.push(options);
      return { id: forkId, cwd: dataDir, adopted: true, cutoffItemId: 'answer' };
    } } });
  const { state: { conversations: [parent] } } = await workspace.importProviderConversations({ providerId: 'codex', ids: ['fixture'], linkNative: true });
  const target = { id: parent.id, messageId: parent.messages.at(-1).id };
  const { conversations: [fork] } = await workspace.forkConversation(target);
  assert.equal(calls[0].sourceId, originalId);
  assert.equal(calls[0].itemId, 'answer');
  assert.equal(fork.nativeSessions.codex.id, forkId);
  assert.equal(fork.nativeSessions.codex.lastMessageId, target.messageId);
  assert.equal(workspace.workbenchDirectory({ id: fork.id }), fs.realpathSync.native(dataDir));
  await workspace.syncNativeConversation({ id: fork.id, providerId: 'codex' });
  assert.deepEqual(fork.messages.map(message => message.text), [...rows.map(message => message.text), 'Desktop fork follow-up', 'Desktop fork reply']);
  paginated = true;
  desktopRows.push({ role: 'user', text: 'One more follow-up', itemId: 'again', createdAt: '2026-12-02T11:00:04.000Z' },
    { role: 'assistant', text: oldReply.text, itemId: 'repeated', createdAt: '2026-12-02T11:00:05.000Z' });
  await workspace.syncNativeConversation({ id: fork.id, providerId: 'codex' });
  assert.deepEqual(fork.messages.map(message => message.text), [...rows, ...desktopRows].map(message => message.text));
  assert.equal(parent.nativeSessions.codex.id, originalId);
  assert.equal(parent.messages.length, 2);
  linking = false;
  const { conversations: [local] } = workspace.forkConversation(target);
  assert.equal(local.nativeSessions, undefined);
  assert.equal(calls.length, 1);
  await workspace.close();
});

test('an adopted Codex chat inherits its workspace across model changes and respects a linked project folder', { timeout: 10000 }, async t => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  const project = path.join(root, 'Original project');
  const original = path.join(project, 'Source');
  fs.mkdirSync(original, { recursive: true });
  fs.writeFileSync(path.join(original, 'committed.txt'), 'Worker checkout fixture');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Convoke Test', '-c', 'user.email=test@convoke.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), ...args],
  { cwd: project, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('add', '.');
  git('commit', '-m', 'Initial files');
  const explicit = path.join(root, 'Explicit project');
  fs.mkdirSync(explicit);
  const id = '12345678-0000-4000-8000-123456789000';
  const nativeId = '8399f039-e90f-4a87-8894-a4a5e9ed054b';
  const store = createSessionStore(dataDir);
  const seeded = { id, title: 'Adopted chat', projectId: null, messages: [], runs: [], settings: { lead, workers: [] },
    importedFrom: { providerId: 'codex', id: 'source' }, nativeSessions: { codex: { id: nativeId, cwd: original, adopted: true } } };
  const missing = { ...structuredClone(seeded), id: '12345678-0000-4000-8000-123456789001',
    nativeSessions: { codex: { id: nativeId, adopted: true } } };
  store.save({ ...store.load(), conversations: [seeded, missing], activeConversationId: id });
  const models = catalog.map(row => row.id === 'codex'
    ? { ...row, models: [...row.models, { id: 'alternate', label: 'Alternate' }] } : row);
  const reference = './work-preview.png';
  const { workspace, calls, finished, until } = await open(dataDir, async input => {
    const cwd = await runCommand({ command: 'pwd', reason: 'Confirm the active workspace.' }, input);
    return { text: input.sessionInfo?.phase === 'worker' ? cwd + '\n\n![Preview](' + reference + ')' : cwd };
  }, undefined, models, { providerImport: { linked: async () => ({ messages: [] }) } });
  const chat = workspace.exportData({ id }).conversation;
  const expectedOriginal = fs.realpathSync.native(original);
  workspace.updateAccessSettings({ accessMode: 'full' });
  assert.equal(workspace.workbenchDirectory({ id }), expectedOriginal);
  assert.equal(chat.projectId, null);
  const group = workspace.createProject({ name: 'Name only' }).projects.at(-1);
  workspace.moveConversation({ id, projectId: group.id });
  assert.equal(workspace.workbenchDirectory({ id }), expectedOriginal);
  workspace.sendMessage({ id, text: 'Check your workspace directories.', lead, workers: [worker], autoDelegate: false });
  await finished(id);
  const run = chat.runs.at(-1);
  assert.equal(run.status, 'completed', run.error);
  const checkout = run.agents.find(agent => agent.id === worker.id).worktree;
  assert.equal(checkout.cwd, path.join(checkout.path, 'Source'));
  assert.ok(fs.existsSync(path.join(checkout.cwd, 'committed.txt')));
  assert.equal(calls.find(call => call.sessionInfo.agentId === worker.id).cwd, checkout.cwd);
  assert.equal(calls.find(call => call.nativeSession?.id === nativeId).cwd, expectedOriginal);
  assert.equal(run.approvals.find(action => action.agentId === 'lead').cwd, expectedOriginal);
  assert.equal(await workspace.replyMediaDirectory({ id, runId: run.id, agentId: worker.id, reference }), checkout.cwd);
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Confirm your workspace again.' });
  await until(() => chat.agentChats[0].runs[0].finishedAt);
  assert.equal(calls.at(-1).cwd, checkout.cwd);
  assert.equal(chat.agentChats[0].messages.at(-1).text, checkout.cwd);

  for (const model of [{ ...lead, model: 'alternate' }, { provider: 'claude', model: 'default' }]) {
    workspace.sendMessage({ id, text: 'Confirm the workspace with the new model.', lead: model, workers: [], autoDelegate: false });
    await finished(id);
    assert.equal(calls.at(-1).cwd, expectedOriginal);
    assert.equal(calls.at(-1).model, model.model);
    assert.equal(workspace.workbenchDirectory({ id }), expectedOriginal);
  }

  assert.throws(() => workspace.workbenchDirectory({ id: missing.id }), /no recorded workspace folder/);
  fs.renameSync(original, path.join(project, 'Renamed'));
  assert.throws(() => workspace.sendMessage({ id, text: 'The source folder was moved.' }), /linked provider workspace folder is unavailable/);
  assert.throws(() => workspace.workbenchDirectory({ id }), /linked provider workspace folder is unavailable/);
  assert.equal(fs.existsSync(path.join(dataDir, 'Workspaces')), false);
  const selected = workspace.createProject({ name: 'Linked team', folder: explicit }).projects.at(-1);
  workspace.moveConversation({ id, projectId: selected.id });
  workspace.sendMessage({ id, text: 'Confirm the explicitly linked workspace.', lead, autoDelegate: false });
  await finished(id);
  assert.equal(workspace.workbenchDirectory({ id }), fs.realpathSync.native(explicit));
  assert.equal(calls.at(-1).cwd, fs.realpathSync.native(explicit));
  assert.equal(calls.at(-1).nativeSession.cwd, original);
  assert.equal(chat.nativeSessions.codex.cwd, original);
  assert.equal(chat.projectId, selected.id);
  await workspace.close();
});

test('the new-chat setting covers native CLI connections while hosted API connections stay private', { timeout: 5000 }, async t => {
  let enabled = true;
  const nativeId = '8399f039-e90f-4a87-8894-a4a5e9ed054b';
  const cli = { ...catalog[0], id: 'connection-copilot', kind: 'copilot-cli', nativeSessions: true };
  const hosted = { ...catalog[1], id: 'connection-openai', kind: 'openai' };
  const { workspace, calls, finished } = await open(tempDir(t), async input => {
    if (input.nativeSession) input.onEvent({ type: 'native_session', sessionId: nativeId });
    return { text: 'Test response' };
  }, undefined, [cli, hosted, ...catalog], { getNativePreferences: () => ({ nativeSessions: enabled }) });
  async function send(provider) {
    const state = workspace.sendMessage({ id: null, text: 'Test the new-chat preference.',
      lead: { provider, model: 'default' }, autoDelegate: false });
    const chat = state.conversations[0];
    await finished(chat.id);
    return chat;
  }
  const linked = await send(cli.id);
  assert.equal(linked.nativeSessions[cli.id].kind, cli.kind);
  assert.equal(calls.at(-1).prompt, 'Test the new-chat preference.');
  const apiChat = await send(hosted.id);
  assert.equal(calls.at(-1).nativeSession, undefined);
  assert.deepEqual(apiChat.nativeSessions, {});
  enabled = false;
  assert.equal((await send(cli.id)).nativeSessions, undefined);
  assert.equal(calls.at(-1).nativeSession, undefined);
  assert.equal((await send('codex')).nativeSessions, undefined);
  assert.equal(calls.at(-1).nativeSession, undefined);
  await workspace.close();
});

test('phone follow-ups queue by default and steer a text-only phone turn through the same transcript', { timeout: 5000 }, async t => {
  const first = gate();
  const { workspace, calls } = await open(tempDir(t), async (input, n) => {
    assert.equal(input.toolsDisabled, true);
    assert.equal(input.sessionInfo.desktopAllowed, false);
    assert.equal(input.approveAction, undefined);
    if (n === 1) {
      first.release();
      await new Promise(resolve => input.signal.addEventListener('abort', resolve, { once: true }));
      return { text: 'Superseded reply' };
    }
    assert.match(input.prompt, /Phone correction/);
    return { text: 'Phone reply' };
  });
  const id = workspace.createConversation().activeConversationId;
  const access = { id, active: () => true, allowDesktopActions: () => false };
  const turn = workspace.sendRemoteText({ ...access, text: 'First phone request' });
  await first.promise;
  assert.deepEqual(workspace.remoteLeadControls(access), { canStop: true, stopRunId: turn.runId, canSteer: true });
  assert.deepEqual(workspace.sendRemoteText({ ...access, text: 'Phone correction' }).followUpResult, { mode: 'queue' });
  const chat = () => workspace.exportData({ id }).conversation;
  const messageId = chat().queuedMessages[0].id;
  assert.deepEqual(workspace.steerRemoteMessage({ ...access, messageId }).followUpResult, { mode: 'steering' });
  await turn.finished;
  assert.equal(calls.length, 2);
  assert.equal(chat().runs.length, 1);
  assert.deepEqual(chat().messages.map(message => [message.text, message.participant?.id]), [
    ['First phone request', 'remote-phone'], ['Phone correction', 'remote-phone'], ['Phone reply', undefined],
  ]);
  assert.equal(chat().messages[1].id, messageId);
  assert.equal(chat().messages[1].followUpMode, 'steer');
  await workspace.close();
});

test('a phone can cancel its own refused steer without removing a desktop steer or retrying it next turn', { timeout: 5000 }, async t => {
  const ready = gate(), finish = gate(), tried = gate();
  const { workspace, until, calls } = await open(tempDir(t), async input => {
    input.registerNativeSteer(() => { tried.release(); return false; });
    ready.release();
    await finish.promise;
    return { text: 'Done' };
  });
  const id = workspace.createConversation().activeConversationId;
  try {
    workspace.sendMessage({ id, text: 'Original', autoDelegate: false });
    await ready.promise;
    const access = { id, active: () => true, signal: new AbortController().signal, allowDesktopActions: () => true };
    workspace.sendRemoteText({ ...access, text: 'Correction', followUpMode: 'steer' });
    await tried.promise;
    const chat = workspace.exportData({ id }).conversation;
    await until(() => !chat.runs[0].events.some(event => event.type === 'user_steer_pending'));
    const cancel = messageId => workspace.changeRemoteQueuedMessage({ ...access, messageId, version: 0, cancelSteer: true });
    cancel(chat.queuedMessages[0].id);
    assert.equal(chat.queuedMessages.length, 0);
    workspace.sendMessage({ id, text: 'Desktop correction', followUpMode: 'steer' });
    const messageId = chat.queuedMessages[0].id;
    assert.throws(() => cancel(messageId), /unavailable/);
    workspace.removeQueuedMessage({ id, messageId, cancelSteer: true });
    finish.release();
    await until(() => chat.runs[0].finishedAt);
    assert.equal(calls.length, 1);
  } finally { finish.release(); await workspace.close(); }
});

test('phone queue cannot steer or stop a desktop run without opt-in and drains with desktop tools disabled', { timeout: 5000 }, async t => {
  const started = gate();
  const release = gate();
  let received = '';
  const { workspace, calls, until } = await open(tempDir(t), async (input, n) => {
    if (n === 1) {
      input.registerNativeSteer(entry => { received = entry.text; return true; });
      started.release();
      await release.promise;
      return { text: 'Desktop reply' };
    }
    assert.equal(input.toolsDisabled, true);
    assert.equal(input.sessionInfo.desktopAllowed, false);
    assert.equal(input.nativeSession, undefined);
    return { text: 'Restricted reply' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Desktop request', autoDelegate: false });
  await started.promise;
  const chat = () => workspace.exportData({ id }).conversation;
  const controller = new AbortController();
  let trusted = false;
  const access = { id, active: () => !controller.signal.aborted, signal: controller.signal, allowDesktopActions: () => trusted };
  assert.equal(calls[0].toolsDisabled, false);
  assert.deepEqual(workspace.remoteLeadControls(access), {});
  assert.throws(() => workspace.stopRemoteText({ ...access, runId: chat().runs[0].id }), /unavailable/);
  const denied = workspace.sendRemoteText({ ...access, text: 'Queue these directions', followUpMode: 'steer' });
  assert.deepEqual(denied.followUpResult, { mode: 'queue', reason: 'steer_unavailable' });
  workspace.sendRemoteText({ ...access, text: 'Eligible correction' });
  const [queued, correction] = chat().queuedMessages;
  assert.deepEqual(workspace.steerRemoteMessage({ ...access, messageId: correction.id }).followUpResult, denied.followUpResult);
  assert.equal(received, '');
  trusted = true;
  assert.equal(workspace.remoteLeadControls(access).stopRunId, chat().runs[0].id);
  assert.throws(() => workspace.stopRemoteText({ ...access, runId: 'stale' }), /unavailable/);
  assert.equal(workspace.steerRemoteMessage({ ...access, messageId: correction.id }).followUpResult.mode, 'steering');
  await until(() => chat().messages.some(message => message.id === correction.id));
  assert.equal(received, 'Eligible correction');
  release.release();
  await until(() => chat().runs.length === 2 && chat().runs[1].status === 'completed');
  assert.equal(calls.length, 2);
  assert.equal(chat().messages[3].id, queued.id);
  assert.equal(chat().messages[3].participant.id, 'remote-phone');
  await workspace.close();
});

test('phone queue edits persist in place, preserve desktop draft ownership, and reject stale or claimed messages', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const release = gate();
  const { workspace, finished } = await open(dataDir, async () => {
    await release.promise;
    return { text: 'Desktop reply' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Desktop request', autoDelegate: false });
  workspace.sendMessage({ id, text: 'Desktop queued draft', followUpMode: 'queue' });
  const access = { id, active: () => true };
  workspace.sendRemoteText({ ...access, text: 'Original phone draft' });
  const chat = () => workspace.exportData({ id }).conversation;
  const [desktop, phone] = chat().queuedMessages;
  const edit = (messageId, version, text) => workspace.changeRemoteQueuedMessage({ ...access, messageId, version, text });
  assert.throws(() => edit(desktop.id, 0, 'Remote rewrite'), /unavailable/);
  assert.deepEqual(edit(phone.id, 0, 'Revised from phone'), { version: 1 });
  assert.throws(() => edit(phone.id, 0), /has changed/);
  assert.equal(chat().queuedMessages[1].id, phone.id);
  assert.equal(createSessionStore(dataDir).load().conversations[0].queuedMessages[1].text, 'Revised from phone');
  workspace.beginQueuedMessageEdit({ id, messageId: phone.id });
  assert.throws(() => edit(phone.id, 1), /unavailable/);
  workspace.editQueuedMessage({ id, messageId: phone.id, text: 'Revised from desktop' });
  assert.throws(() => edit(phone.id, 1), /has changed/);
  assert.deepEqual(edit(phone.id, 2), {});
  assert.deepEqual(chat().queuedMessages.map(row => row.id), [desktop.id]);
  assert.throws(() => edit(phone.id, 2), /already being sent or was removed/);
  workspace.removeQueuedMessage({ id, messageId: desktop.id });
  release.release();
  await finished(id);
  await workspace.close();
});

test('revoking phone access preserves its waiting follow-up for review without sending it', { timeout: 5000 }, async t => {
  const release = gate();
  const { workspace, calls, finished } = await open(tempDir(t), async () => {
    await release.promise;
    return { text: 'Desktop reply' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Desktop request', autoDelegate: false });
  const controller = new AbortController();
  workspace.sendRemoteText({ id, text: 'Phone follow-up', signal: controller.signal, active: () => !controller.signal.aborted });
  controller.abort();
  release.release();
  await finished(id);
  const chat = workspace.exportData({ id }).conversation;
  assert.match(chat.queuePaused, /Phone access ended/);
  assert.equal(chat.queuedMessages[0].text, 'Phone follow-up');
  assert.equal(calls.length, 1);
  await workspace.close();
});

test('a live correction restarts plain inference within the same run, preserving its usage, draft and history', { timeout: 5000 }, async t => {
  const first = gate();
  const { workspace, calls, finished } = await open(tempDir(t), async (input, n) => {
    if (n === 1) {
      input.onEvent({ type: 'usage', usage: { inputTokens: 10 } });
      input.onEvent({ type: 'text_delta', text: 'First draft' });
      first.release();
      await new Promise(resolve => input.signal.addEventListener('abort', resolve, { once: true }));
      return { text: 'Stale final answer' };
    }
    if (n === 2) {
      assert.match(input.prompt, /First draft/);
      assert.match(input.prompt, /Use two paragraphs/);
      return { text: 'Revised answer', usage: { inputTokens: 7, outputTokens: 4 } };
    }
    assert.match(input.prompt, /Draft the answer/);
    assert.match(input.prompt, /Use a single paragraph/);
    assert.doesNotMatch(input.prompt, /Use two paragraphs|First draft|Revised answer/);
    return { text: 'Edited follow-up answer' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Draft the answer.', autoDelegate: false });
  await first.promise;
  const state = await workspace.sendMessage({ id, text: 'Use two paragraphs', followUpMode: 'steer' });
  assert.deepEqual(state.followUpResult, { mode: 'steering' });
  await finished(id);
  const chat = workspace.exportData({ id }).conversation;
  assert.equal(chat.runs.length, 1);
  assert.equal(chat.runs[0].status, 'completed', chat.runs[0].error);
  assert.equal(calls.length, 2);
  assert.deepEqual(chat.messages.map(message => message.text), ['Draft the answer.', 'Use two paragraphs', 'Revised answer']);
  assert.ok(chat.messages.every(message => message.runId === chat.runs[0].id));
  assert.deepEqual(chat.runs[0].usage, { inputTokens: 17, outputTokens: 4 });
  const edit = makeBranch(chat, { messageId: chat.messages[1].id }, true);
  assert.deepEqual(edit.messages.map(message => message.text), ['Draft the answer.']);
  assert.equal(edit.runs.length, 0);
  const original = structuredClone(chat);
  const originalCorrection = chat.messages[1].id;
  workspace.editMessage({ id, messageId: originalCorrection, text: 'Use a single paragraph' });
  await finished(id);
  assert.deepEqual(chat.messages.map(message => message.text), ['Draft the answer.', 'Use a single paragraph', 'Edited follow-up answer']);
  assert.equal(chat.messages[0].id, original.messages[0].id);
  assert.equal(chat.messages[0].runId, undefined);
  assert.equal(chat.runs.length, 1);
  workspace.selectMessageVersion({ id, messageId: chat.messages[1].id, version: 1 });
  assert.deepEqual(chat.messages, original.messages);
  assert.deepEqual(chat.runs, original.runs);
  await workspace.close();
});

test('the lead works on a steer while a sub-agent is still running, with follow-ups scoped to their lanes', { timeout: 5000 }, async t => {
  const workerReady = gate();
  const leadWorking = gate();
  const finishWorker = gate();
  const nativeMessages = [];
  const { workspace, until, calls } = await open(tempDir(t), async input => {
    if (input.sessionInfo.phase === 'worker') {
      input.registerNativeSteer(entry => { nativeMessages.push(entry.text); return true; });
      workerReady.release();
      await finishWorker.promise;
      return { text: 'Scoped finding' };
    }
    if (input.sessionInfo.phase === 'coordination') {
      assert.match(input.prompt, /Include a summary/);
      assert.doesNotMatch(input.prompt, /Check spelling too/);
      leadWorking.release();
      return { text: 'Prepared the summary structure.' };
    }
    if (input.sessionInfo.phase === 'synthesis') {
      assert.match(input.prompt, /Include a summary/);
      assert.doesNotMatch(input.prompt, /Check spelling too/);
    }
    return { text: 'Done' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, lead, workers: [worker], autoDelegate: false, text: 'Review the draft' });
  await workerReady.promise;
  const steer = (agentId, text, mode = 'steer') => agentId
    ? workspace.sendAgentMessage({ id, agentId, text, followUpMode: mode })
    : workspace.sendMessage({ id, text, followUpMode: mode });
  assert.deepEqual(steer(worker.id, 'Check spelling too').followUpResult, { mode: 'steering' });
  assert.deepEqual(steer(null, 'Include a summary').followUpResult, { mode: 'steering' });
  assert.equal((await steer(worker.id, 'First queued', 'queue')).followUpResult.mode, 'queue');
  assert.equal((await steer(worker.id, 'Second queued', 'queue')).followUpResult.mode, 'queue');
  const chat = workspace.exportData({ id }).conversation;
  const lane = chat.agentChats[0];
  await until(() => lane.messages.some(message => message.text === 'Check spelling too') &&
    chat.messages.some(message => message.text === 'Include a summary'));
  await leadWorking.promise;
  assert.deepEqual(nativeMessages, ['Check spelling too']);
  assert.equal(chat.runs[0].agents.find(agent => agent.id === worker.id).status, 'running');
  assert.equal(chat.runs[0].status, 'running');
  finishWorker.release();
  await until(() => lane.runs.length === 2 && lane.runs[1].finishedAt);
  assert.deepEqual(lane.messages.map(message => message.text), ['Check spelling too', 'First queued', 'Done', 'Second queued', 'Done']);
  assert.equal(lane.messages[0].sourceRunId, chat.runs[0].id);
  assert.equal(chat.messages[1].text, 'Include a summary');
  const workerReplies = calls.filter(call => call.sessionInfo.phase === 'agent_chat');
  assert.equal(workerReplies.length, 2);
  assert.match(workerReplies[0].prompt, /First queued/);
  assert.doesNotMatch(workerReplies[0].prompt, /Second queued/);
  assert.match(workerReplies[1].prompt, /Second queued/);
  assert.equal(calls.filter(call => call.sessionInfo.phase === 'synthesis').length, 1);
  assert.ok(calls.every(call => call.sessionInfo.phase !== 'review'));
  await workspace.close();
});

test('closing with an unacknowledged native steer keeps it for review without replaying it', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const ready = gate(), attempted = gate(), delivery = gate(), finish = gate();
  const { workspace } = await open(dataDir, async ({ registerNativeSteer }) => {
    registerNativeSteer(() => { attempted.release(); return delivery.promise; });
    ready.release();
    await finish.promise;
    return { text: 'Late answer' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Original', autoDelegate: false });
  await ready.promise;
  const state = workspace.sendMessage({ id, text: 'Unconfirmed', followUpMode: 'steer' });
  assert.deepEqual(state.followUpResult, { mode: 'steering' });
  await attempted.promise;
  await workspace.close();
  delivery.release(true);
  finish.release();
  const reopened = await open(dataDir);
  const chat = reopened.workspace.exportData({ id }).conversation;
  assert.match(chat.queuePaused, /could not be confirmed/);
  assert.equal(chat.queuedMessages[0].text, 'Unconfirmed');
  assert.deepEqual(chat.messages.map(message => message.text), ['Original']);
  assert.equal(reopened.calls.length, 0);
  await reopened.workspace.close();
});

test('an uncertain delivery keeps later steers in order for review when the turn ends', { timeout: 5000 }, async t => {
  const ready = gate(), attempted = gate(), delivery = gate(), finish = gate();
  const { workspace, calls, finished } = await open(tempDir(t), async ({ registerNativeSteer }) => {
    registerNativeSteer(async () => {
      attempted.release();
      await delivery.promise;
      throw new Error('Connection lost before receipt');
    });
    ready.release();
    await finish.promise;
    return { text: 'Original answer' };
  });
  const id = workspace.createConversation().activeConversationId;
  const steer = text => workspace.sendMessage({ id, text, followUpMode: 'steer' });
  workspace.sendMessage({ id, text: 'Original', autoDelegate: false });
  await ready.promise;
  steer('First, receipt unknown');
  await attempted.promise;
  steer('Second, waiting');
  const chat = workspace.exportData({ id }).conversation;
  assert.equal(chat.queuedMessages[1].sending, true);
  delivery.release();
  finish.release();
  await finished(id);
  assert.equal(calls.length, 1);
  assert.match(chat.queuePaused, /could not be confirmed/);
  assert.deepEqual(chat.queuedMessages.map(({ text, sending }) => [text, sending]), [
    ['First, receipt unknown', undefined], ['Second, waiting', undefined],
  ]);
  assert.deepEqual(chat.messages.map(message => message.text), ['Original', 'Original answer']);
  await workspace.close();
});

test('a steer waits durably for a live handler and enters the transcript only after acknowledgement', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const ready = gate(), attempted = gate(), delivery = gate(), finish = gate();
  let registerHandler;
  const received = [];
  const { workspace, until, finished } = await open(dataDir, undefined, undefined, catalog, { orchestrator: {
    async run({ registerSteer }) {
      registerHandler = () => registerSteer('lead', entry => {
        received.push(entry);
        attempted.release();
        return delivery.promise;
      });
      ready.release();
      await finish.promise;
      return { text: 'Done' };
    },
  } });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Original', autoDelegate: false });
  await ready.promise;
  const clientMessageId = '698fd1d4-cf92-42d6-a91c-abe4c657aa80';
  const request = { id, text: 'Keep this correction', followUpMode: 'steer', clientMessageId };
  const state = workspace.sendMessage(request);
  assert.deepEqual(state.followUpResult, { mode: 'steering' });
  const chat = workspace.exportData({ id }).conversation;
  const run = chat.runs[0];
  const pending = chat.queuedMessages[0];
  assert.equal(pending.id, clientMessageId);
  assert.equal(pending.text, request.text);
  assert.equal(pending.sending, true);
  assert.equal(pending.steeringRunId, run.id);
  assert.ok(Number.isFinite(Date.parse(pending.steeringAt)));
  assert.deepEqual(createSessionStore(dataDir).load().conversations[0].queuedMessages, [pending]);
  assert.deepEqual(chat.messages.map(message => message.text), ['Original']);
  assert.deepEqual(run.events.filter(event => event.type === 'user_steered'), []);
  assert.throws(() => workspace.sendMessage(request), /unique ID/);
  assert.throws(() => workspace.beginQueuedMessageEdit({ id, messageId: clientMessageId }), /already being sent or was removed/);

  registerHandler();
  await attempted.promise;
  assert.deepEqual(received, [{ id: clientMessageId, text: request.text }]);
  assert.equal(chat.messages.length, 1);
  delivery.release(true);
  await until(() => chat.messages.some(message => message.id === clientMessageId));
  assert.deepEqual(chat.queuedMessages, []);
  assert.deepEqual(chat.messages.map(message => message.text), ['Original', request.text]);
  assert.equal(chat.messages[1].runId, run.id);
  assert.equal(chat.messages[1].followUpMode, 'steer');
  assert.deepEqual(run.events.filter(event => event.type === 'user_steered').map(event => event.messageId), [clientMessageId]);
  finish.release();
  await finished(id);
  await workspace.close();
});

test('an explicit live refusal waits for a checkpoint before retrying the same handler', { timeout: 5000 }, async t => {
  const ready = gate(), firstAttempt = gate(), finish = gate();
  let notify;
  const received = [];
  const { workspace, until, finished } = await open(tempDir(t), undefined, undefined, catalog, { orchestrator: {
    async run({ registerSteer, notifySteerReady }) {
      registerSteer('lead', entry => {
        received.push(entry);
        if (received.length > 1) return true;
        firstAttempt.release();
        return false;
      });
      notify = () => notifySteerReady('lead');
      ready.release();
      await finish.promise;
      return { text: 'Done' };
    },
  } });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Original', autoDelegate: false });
  await ready.promise;
  const chat = workspace.exportData({ id }).conversation;
  const state = workspace.sendMessage({ id, text: 'Continue with this correction', followUpMode: 'steer' });
  assert.deepEqual(state.followUpResult, { mode: 'steering' });
  await firstAttempt.promise;
  await new Promise(resolve => setImmediate(resolve));
  const [firstDelivery] = received;
  assert.equal(received.length, 1);
  assert.equal(chat.queuedMessages[0].id, firstDelivery.id);
  assert.equal(chat.queuedMessages[0].sending, true);
  assert.equal(chat.queuePaused, undefined);
  assert.equal(chat.messages.length, 1);
  notify();
  await until(() => chat.messages.some(message => message.id === firstDelivery.id));
  assert.deepEqual(received, [firstDelivery, firstDelivery]);
  assert.deepEqual(chat.queuedMessages, []);
  finish.release();
  await finished(id);
  await workspace.close();
});

test('a provider continuation receives a pending steer without replaying completed tool work', { timeout: 5000 }, async t => {
  const ready = gate(), checkpoint = gate(), continued = gate(), finish = gate();
  let continuation;
  const { workspace, calls, finished } = await open(tempDir(t), async ({ onEvent, takePendingSteers }) => {
    onEvent({ type: 'command_activity', title: 'Check draft', status: 'completed' });
    ready.release();
    await checkpoint.promise;
    continuation = await takePendingSteers();
    continued.release();
    await finish.promise;
    return { text: 'Done' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Review the draft', autoDelegate: false });
  await ready.promise;
  const state = workspace.sendMessage({ id, text: 'Focus on the conclusion', followUpMode: 'steer' });
  assert.deepEqual(state.followUpResult, { mode: 'steering' });
  const chat = workspace.exportData({ id }).conversation;
  assert.deepEqual(chat.messages.map(message => message.text), ['Review the draft']);
  checkpoint.release();
  await continued.promise;
  assert.deepEqual(continuation, ['Focus on the conclusion']);
  assert.deepEqual(chat.messages.map(message => message.text), ['Review the draft', 'Focus on the conclusion']);
  assert.equal(chat.messages[1].runId, chat.runs[0].id);
  assert.equal(calls.length, 1);
  finish.release();
  await finished(id);
  await workspace.close();
});

test('linked Claude folds startup steering into its first request and preserves later steering for the next turn', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const setup = gate(), initialized = gate(), sent = gate(), finish = gate();
  const nativeId = '8399f039-e90f-4a87-8894-a4a5e9ed054b';
  const earlyId = '4569f466-3638-41b4-9b42-e9c85bef8733';
  const lateId = '4569f466-3638-41b4-9b42-e9c85bef8734';
  const providerMessages = [];
  let initialInput;
  const { workspace, calls, until } = await open(dataDir, async (input, number) => {
    let prompt = input.prompt;
    if (number === 1) {
      assert.ok(input.nativeSession);
      setup.release();
      await initialized.promise;
      const directions = await input.takePendingSteers();
      assert.deepEqual(directions, ['Keep the examples.']);
      prompt += '\n\nAdditional user instructions, in order\n' + JSON.stringify(directions);
      initialInput = prompt;
      input.deferPendingSteers();
    } else {
      assert.equal(input.nativeSession.id, nativeId);
    }
    input.onEvent({ type: 'native_session', sessionId: nativeId, home: dataDir, inputHash: digest(prompt) });
    providerMessages.push({ role: 'user', text: prompt, createdAt: new Date().toISOString() });
    if (number === 1) {
      sent.release();
      await finish.promise;
    }
    const text = 'Reply ' + number;
    providerMessages.push({ role: 'assistant', text, createdAt: new Date().toISOString() });
    return { text };
  }, undefined, catalog, {
    getNativePreferences: () => ({ nativeSessions: true }),
    providerImport: { linked: async () => ({ home: dataDir, messages: providerMessages }) },
  });
  const first = workspace.sendMessage({ id: null, text: 'Review the draft.', lead: { provider: 'claude', model: 'default' }, autoDelegate: false });
  const id = first.conversations[0].id;
  const chat = () => workspace.getState().conversations[0];
  await setup.promise;
  workspace.sendMessage({ id, text: 'Keep the examples.', followUpMode: 'steer', clientMessageId: earlyId });
  assert.equal(chat().queuedMessages[0].sending, true);
  initialized.release();
  await sent.promise;
  assert.equal(chat().runs[0].nativeSession.inputHash, digest(initialInput));
  assert.deepEqual(chat().runs[0].events.filter(event => event.type === 'user_steered').map(event => event.messageId), [earlyId]);
  workspace.sendMessage({ id, text: 'Ordinary queued message.', followUpMode: 'queue' });
  workspace.sendMessage({ id, text: 'Add a summary.', followUpMode: 'steer', clientMessageId: lateId });
  await until(() => chat().queuedMessages.some(message => message.id === lateId && message.steerDeferred));
  const deferred = createSessionStore(dataDir).load().conversations[0].queuedMessages.find(message => message.id === lateId);
  assert.equal(deferred.steerDeferred, true);
  assert.equal(deferred.sending, undefined);
  assert.equal(calls.length, 1);
  finish.release();
  await until(() => chat().runs.length === 3 && chat().runs[2].finishedAt);
  await workspace.syncNativeConversation({ id, providerId: 'claude' });
  assert.deepEqual(chat().messages.map(message => message.text), [
    'Review the draft.', 'Keep the examples.', 'Reply 1', 'Add a summary.', 'Reply 2', 'Ordinary queued message.', 'Reply 3',
  ]);
  assert.equal(chat().messages[3].id, lateId);
  assert.deepEqual(calls.map(call => call.prompt), ['Review the draft.', 'Add a summary.', 'Ordinary queued message.']);
  await workspace.close();
});

test('a pending steer becomes the next turn if the current turn finishes before delivery', { timeout: 5000 }, async t => {
  const ready = gate(), finish = gate();
  const { workspace, calls, until } = await open(tempDir(t), async (input, number) => {
    if (number === 1) {
      input.onEvent({ type: 'command_activity', title: 'Check draft', status: 'completed' });
      ready.release();
      await finish.promise;
    }
    return { text: 'Answer ' + number };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Original', autoDelegate: false });
  await ready.promise;
  workspace.sendMessage({ id, text: 'Ordinary queued message', followUpMode: 'queue' });
  const clientMessageId = '4569f466-3638-41b4-9b42-e9c85bef8733';
  const state = workspace.sendMessage({ id, text: 'Pending correction', followUpMode: 'steer', clientMessageId });
  assert.deepEqual(state.followUpResult, { mode: 'steering' });
  const chat = workspace.exportData({ id }).conversation;
  assert.deepEqual(chat.messages.map(message => message.text), ['Original']);
  assert.equal(calls.length, 1);
  finish.release();
  await until(() => chat.runs.length === 3 && chat.runs[2].finishedAt);
  assert.deepEqual(chat.messages.map(message => message.text), [
    'Original', 'Answer 1', 'Pending correction', 'Answer 2', 'Ordinary queued message', 'Answer 3',
  ]);
  assert.equal(chat.messages[2].id, clientMessageId);
  assert.equal(chat.messages[2].runId, chat.runs[1].id);
  assert.equal(chat.messages[2].followUpMode, undefined);
  assert.equal(chat.runs[0].events.some(event => event.type === 'user_steered'), false);
  assert.match(calls[1].prompt, /Pending correction/);
  assert.doesNotMatch(calls[1].prompt, /Ordinary queued message/);
  assert.deepEqual(chat.queuedMessages, []);
  await workspace.close();
});

test('main Stop freezes every queue before aborting independent agents, including late composer sends', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const workers = [worker, { ...worker, id: 'reviewer', label: 'Reviewer' }];
  const ready = gate();
  let active = 0, hold = false;
  const { workspace, calls, finished, until } = await open(dataDir, async ({ signal }) => {
    if (hold) {
      if (++active === 3) ready.release();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      signal.throwIfAborted();
    }
    return { text: 'Done' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Initial setup', workers, autoDelegate: false });
  await finished(id);
  const chat = workspace.exportData({ id }).conversation;
  hold = true;
  workspace.sendMessage({ id, text: 'Main work', workers: [], autoDelegate: false });
  for (const { id: agentId } of workers) workspace.sendAgentMessage({ id, agentId, text: 'Private work' });
  await ready.promise;
  const runId = chat.runs.at(-1).id;
  const lanes = [chat, ...chat.agentChats];
  for (let i = 0; i < 5; i++) {
    workspace.sendMessage({ id, text: 'Main ' + i, followUpMode: 'queue' });
    for (const { id: agentId } of workers) workspace.sendAgentMessage({ id, agentId, text: 'Private ' + i, followUpMode: 'queue' });
  }
  const before = calls.length;
  workspace.cancelRun({ id, runId, allAgents: true });
  for (const lane of lanes) assert.equal(lane.queuePaused, 'The turn was stopped.');
  await until(() => lanes.every(lane => lane.runs.at(-1).status === 'cancelled'));
  workspace.sendMessage({ id, text: 'Delayed file', followUpMode: 'steer', followUpRunId: runId });
  for (const lane of chat.agentChats) workspace.sendAgentMessage({ id, agentId: lane.id, text: 'Delayed file',
    followUpMode: 'queue', followUpRunId: lane.runs.at(-1).id });
  assert.equal(calls.length, before);
  for (const lane of lanes) assert.equal(lane.queuedMessages.length, 6);
  await workspace.close();
  const reopened = await open(dataDir, async () => ({ text: 'Resumed' }));
  const saved = reopened.workspace.exportData({ id }).conversation;
  for (const lane of [saved, ...saved.agentChats]) assert.ok(lane.queuePaused);
  reopened.workspace.resumeQueue({ id, agentId: worker.id });
  await reopened.until(() => saved.agentChats.find(lane => lane.id === worker.id).runs.at(-1).finishedAt &&
    !saved.agentChats.find(lane => lane.id === worker.id).queuedMessages.length);
  assert.equal(reopened.calls.length, 6);
  assert.equal(saved.queuedMessages.length, 6);
  assert.equal(saved.agentChats.find(lane => lane.id !== worker.id).queuedMessages.length, 6);
  await reopened.workspace.close();
});

test('a stale Stop cannot cancel a newer turn and authorized remote Stop pauses its backlog', { timeout: 5000 }, async t => {
  const ready = gate();
  const { workspace, calls, finished } = await open(tempDir(t), async ({ signal }, number) => {
    if (number === 1) return { text: 'Done' };
    ready.release();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { text: 'Late reply' };
  });
  const id = workspace.createConversation().activeConversationId;
  const chat = workspace.exportData({ id }).conversation;
  workspace.sendMessage({ id, text: 'First', autoDelegate: false });
  await finished(id);
  workspace.sendMessage({ id, text: 'Second', autoDelegate: false });
  await ready.promise;
  workspace.sendMessage({ id, text: 'Next', followUpMode: 'queue' });
  workspace.cancelRun({ id, runId: chat.runs[0].id, allAgents: true });
  const access = { id, runId: chat.runs[1].id, active: () => true };
  assert.throws(() => workspace.stopRemoteText(access), /unavailable/);
  assert.equal(calls[1].signal.aborted, false);
  assert.equal(chat.queuePaused, undefined);
  workspace.stopRemoteText({ ...access, allowDesktopActions: () => true });
  assert.ok(chat.queuePaused);
  await finished(id);
  assert.equal(chat.runs[1].status, 'cancelled');
  assert.equal(chat.queuedMessages[0].text, 'Next');
  assert.equal(calls.length, 2);
  await workspace.close();
});

test('typed stop and pause reach the agent as ordinary desktop and phone follow-ups', { timeout: 5000 }, async t => {
  const started = gate(), finish = gate();
  const received = [];
  const { workspace, calls, finished, until } = await open(tempDir(t), async (input, n) => {
    if (n === 1) {
      input.registerNativeSteer(entry => { received.push(entry.text); return true; });
      started.release();
      await finish.promise;
      return { text: 'Work saved.' };
    }
    return { text: 'Queued request received.' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Record', autoDelegate: false });
  await started.promise;
  const chat = workspace.exportData({ id }).conversation;
  const access = { id, active: () => true, allowDesktopActions: () => true };
  assert.equal(workspace.sendMessage({ id, text: 'stop and pause', followUpMode: 'steer' }).followUpResult.mode, 'steering');
  assert.equal(workspace.sendRemoteText({ ...access, text: 'pause', followUpMode: 'steer' }).followUpResult.mode, 'steering');
  await until(() => received.length === 2);
  assert.deepEqual(received, ['stop and pause', 'pause']);
  assert.equal(workspace.sendMessage({ id, text: 'stop', followUpMode: 'queue' }).followUpResult.mode, 'queue');
  assert.equal(chat.queuedMessages.at(-1).text, 'stop');
  assert.equal(chat.queuePaused, undefined);
  assert.equal(calls[0].signal.aborted, false);
  finish.release();
  await until(() => chat.runs.length === 2);
  await finished(id);
  assert.equal(chat.runs[0].status, 'completed');
  assert.equal(chat.messages.at(-3).text, 'Work saved.');
  await workspace.close();
});

test('queued main and worker follow-ups never compete for the same active assignment', { timeout: 5000 }, async t => {
  const first = gate(), next = gate(), finishFirst = gate(), finishNext = gate();
  let assignments = 0;
  const { workspace, until, calls } = await open(tempDir(t), async input => {
    if (input.sessionInfo.phase === 'worker') {
      assignments += 1;
      (assignments === 1 ? first : next).release();
      await (assignments === 1 ? finishFirst : finishNext).promise;
    }
    return { text: 'Done' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Work on the draft', workers: [worker], autoDelegate: false });
  await first.promise;
  workspace.sendMessage({ id, text: 'Review the draft again', followUpMode: 'queue' });
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Reply in your chat', followUpMode: 'queue' });
  finishFirst.release();
  await next.promise;
  const chat = workspace.exportData({ id }).conversation;
  const lane = chat.agentChats[0];
  assert.equal(lane.runs.length, 0);
  assert.equal(lane.queuedMessages[0].afterRunId, chat.runs[1].id);
  finishNext.release();
  await until(() => lane.runs[0]?.finishedAt);
  assert.deepEqual(calls.map(input => input.sessionInfo.phase), ['worker', 'synthesis', 'worker', 'synthesis', 'agent_chat']);
  await workspace.close();
});

test('a steer blocked by an approval and a queued attachment survive stopping and reopening', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  let opened = await open(dataDir, async ({ approveAction }) => {
    await approveAction({ kind: 'command', title: 'Run command', details: 'Review the draft' });
    return { text: 'Old' };
  });
  const id = opened.workspace.createConversation().activeConversationId;
  opened.workspace.sendMessage({ id, text: 'First', autoDelegate: false });
  await opened.until(state => state.pendingApprovals.length === 1);
  const clientMessageId = 'd7ac5be8-db40-4937-bc04-0abcde0b1af0';
  const state = opened.workspace.sendMessage({ id, text: 'Hold that thought', followUpMode: 'steer', clientMessageId });
  assert.deepEqual(state.followUpResult, { mode: 'steering' });
  assert.equal(state.pendingApprovals.length, 1);
  assert.equal(state.conversations[0].queuedMessages[0].sending, true);
  const attachment = { id: 'saved-file', name: 'notes.txt', mime: 'text/plain', size: 6 };
  const attached = opened.workspace.sendMessage({ id, text: '', attachments: [attachment], followUpMode: 'steer' });
  assert.deepEqual(attached.followUpResult, { mode: 'steering' });
  assert.equal(attached.conversations[0].queuedMessages[1].sending, true);
  let chat = opened.workspace.exportData({ id }).conversation;
  opened.workspace.cancelRun({ id, runId: chat.runs[0].id });
  await opened.finished(id);
  assert.equal(opened.calls.length, 1);
  assert.ok(chat.queuePaused);
  await opened.workspace.close();
  opened = await open(dataDir, async input => {
    assert.deepEqual(input.attachments, [{ ...attachment, current: true }]);
    return { text: 'File received' };
  });
  chat = opened.workspace.exportData({ id }).conversation;
  assert.ok(chat.queuePaused);
  assert.equal(chat.queuedMessages.length, 2);
  assert.equal(chat.queuedMessages[0].id, clientMessageId);
  assert.equal(chat.queuedMessages[0].text, 'Hold that thought');
  assert.equal(chat.queuedMessages[0].sending, undefined);
  assert.deepEqual(chat.messages.map(message => message.text), ['First']);
  opened.workspace.removeQueuedMessage({ id, messageId: clientMessageId });
  opened.workspace.resumeQueue({ id });
  await opened.finished(id);
  assert.equal(opened.calls.length, 1);
  assert.equal(chat.queuedMessages.length, 0);
  assert.equal(chat.messages.at(-1).text, 'File received');
  await opened.workspace.close();
});

test('lead and worker queues stay on disk after a process exit and wait for explicit continuation', { timeout: 10000 }, async t => {
  const dataDir = tempDir(t);
  const queuedFile = 'A file attached before the process exited.';
  execFileSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const { createWorkspace } = require('./workspace');
    const { createSessionStore } = require('./session-store');
    const { createAttachmentStore } = require('./attachments');
    const { dataDir, catalog, lead, worker, queuedFile } = JSON.parse(fs.readFileSync(0, 'utf8'));

    async function seed() {
      const store = createSessionStore(dataDir);
      const files = createAttachmentStore(dataDir);
      const attachment = await files.stage({ name: 'queued.txt', bytes: Buffer.from(queuedFile) });
      const attachments = await files.persist([attachment.id]);
      const workspace = createWorkspace({ dataDir, store, providers: { list: async () => catalog },
        orchestrator: { run: () => new Promise(() => {}) } });
      await workspace.refreshProviders();
      const { activeConversationId: id } = workspace.sendMessage({ id: null, lead, workers: [worker],
        autoDelegate: false, text: 'Interrupted lead turn' });
      workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Interrupted worker turn' });
      workspace.sendMessage({ id, text: 'Queued lead request', attachments, followUpMode: 'queue' });
      files.sent([attachment.id]);
      workspace.sendMessage({ id, text: 'Another queued request', followUpMode: 'queue' });
      workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Queued worker request', followUpMode: 'queue' });
    }

    // Exit with active turns and without calling workspace.close().
    seed().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
  `], { cwd: __dirname, input: JSON.stringify({ dataDir, catalog, lead, worker, queuedFile }), timeout: 5000, windowsHide: true });

  const disk = createSessionStore(dataDir).load();
  const id = disk.activeConversationId;
  const original = disk.conversations[0];
  assert.equal(original.runs[0].status, 'running');
  assert.equal(original.agentChats[0].runs[0].status, 'running');
  const { workspace, calls, finished, until } = await open(dataDir, async () => ({ text: 'Done' }));
  const chat = workspace.exportData({ id }).conversation;
  const lane = chat.agentChats[0];
  assert.equal(chat.runs[0].status, 'cancelled');
  assert.equal(lane.runs[0].status, 'cancelled');
  assert.match(chat.queuePaused, /Saved locally/);
  assert.match(lane.queuePaused, /Saved locally/);
  assert.deepEqual(chat.queuedMessages, original.queuedMessages);
  assert.deepEqual(lane.queuedMessages, original.agentChats[0].queuedMessages);
  const attachment = chat.queuedMessages[0].attachments[0];
  assert.equal(fs.readFileSync(path.join(dataDir, 'Attachments', attachment.id + '.blob'), 'utf8'), queuedFile);
  assert.equal(calls.length, 0);

  workspace.sendMessage({ id, text: 'Separate request after restarting', workers: [], autoDelegate: false });
  await finished(id);
  assert.equal(calls.length, 1);
  assert.deepEqual(chat.queuedMessages, original.queuedMessages);
  assert.deepEqual(lane.queuedMessages, original.agentChats[0].queuedMessages);

  workspace.resumeQueue({ id });
  await until(() => !chat.queuedMessages.length && chat.runs.length === 4 && chat.runs[3].finishedAt);
  assert.deepEqual(chat.messages.filter(message => message.role === 'user').slice(-2).map(message => message.text),
    ['Queued lead request', 'Another queued request']);
  assert.deepEqual(calls[1].attachments, [{ ...attachment, current: true }]);
  assert.equal(calls.length, 3);
  assert.equal(lane.queuedMessages.length, 1);

  workspace.resumeQueue({ id, agentId: worker.id });
  await until(() => lane.runs[1]?.finishedAt);
  assert.equal(lane.messages.at(-2).text, 'Queued worker request');
  assert.equal(calls.length, 4);
  assert.equal(lane.queuedMessages.length, 0);
  await workspace.close();
});

test('dragging queued messages changes persistent order and dispatch without disturbing a running turn', { timeout: 10000 }, async t => {
  const dataDir = tempDir(t);
  const ready = gate(), finish = gate();
  const { workspace, until } = await open(dataDir, async (_input, number) => {
    if (number === 1) {
      ready.release();
      await finish.promise;
    }
    return { text: 'Done' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Running', autoDelegate: false });
  await ready.promise;
  for (const text of ['First', 'Second', 'Third']) workspace.sendMessage({ id, text, followUpMode: 'queue' });
  const chat = workspace.exportData({ id }).conversation;
  const [a, b, c] = chat.queuedMessages;
  workspace.reorderQueuedMessage({ id, messageId: c.id, targetId: a.id });
  assert.deepEqual(chat.queuedMessages, [c, a, b]);
  workspace.reorderQueuedMessage({ id, agentId: 'lead', messageId: a.id, targetId: b.id });
  assert.throws(() => workspace.reorderQueuedMessage({ id, messageId: a.id, targetId: 'gone' }), /removed/);
  assert.deepEqual(createSessionStore(dataDir).load().conversations[0].queuedMessages.map(m => m.text),
    ['Third', 'Second', 'First']);
  finish.release();
  await until(() => chat.runs[3]?.finishedAt);
  assert.deepEqual(chat.messages.filter(m => m.role === 'user').map(m => m.text), ['Running', 'Third', 'Second', 'First']);
  await workspace.close();
});

test('a lead queue edit holds the head across turn completion and saves text in place with attachments', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const ready = gate(), finish = gate();
  const { workspace, until, calls } = await open(dataDir, async (_input, number) => {
    if (number === 1) {
      ready.release();
      await finish.promise;
    }
    return { text: 'Done' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'First turn', autoDelegate: false });
  await ready.promise;
  workspace.sendMessage({ id, text: 'Queue head', followUpMode: 'queue' });
  const attachment = { id: 'saved-file', name: 'notes.txt', mime: 'text/plain', size: 6 };
  workspace.sendMessage({ id, text: 'Read this', attachments: [attachment], followUpMode: 'queue' });
  const chat = workspace.exportData({ id }).conversation;
  const [head, attachmentMessage] = structuredClone(chat.queuedMessages);
  const headRequest = { id, agentId: 'lead', messageId: head.id };
  const attachmentRequest = { id, messageId: attachmentMessage.id };
  assert.equal(workspace.beginQueuedMessageEdit(headRequest).conversations[0].queuedMessages[0].editing, true);
  workspace.beginQueuedMessageEdit(attachmentRequest);
  const edited = workspace.editQueuedMessage({ ...attachmentRequest, text: '  ' });
  assert.deepEqual(edited.conversations[0].queuedMessages, [{ ...head, editing: true }, { ...attachmentMessage, text: '' }]);
  assert.equal(createSessionStore(dataDir).load().conversations[0].queuedMessages[0].editing, undefined);
  finish.release();
  await until(() => chat.runs[0].finishedAt);
  assert.equal(calls.length, 1);
  assert.throws(() => workspace.editQueuedMessage({ ...headRequest, text: ' ' }), /Message is required/);
  assert.equal(workspace.getState().conversations[0].queuedMessages[0].editing, true);
  workspace.editQueuedMessage({ ...headRequest, text: '  Revised queue head  ' });
  await until(() => chat.runs.length === 3 && chat.runs[2].finishedAt);
  assert.deepEqual(chat.messages.filter(message => message.role === 'user').map(message => message.text), ['First turn', 'Revised queue head', '']);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].attachments, [{ ...attachment, current: true }]);
  assert.equal(chat.queuedMessages.length, 0);
  assert.throws(() => workspace.beginQueuedMessageEdit(headRequest), /already being sent or was removed/);
  await workspace.close();
});

test('worker edits preserve a stopped queue and cancel releases the claim after explicit resume', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const ready = gate();
  let current = await open(dataDir, async input => {
    if (input.sessionInfo.phase !== 'agent_chat') return { text: 'Done' };
    ready.release();
    await new Promise(resolve => input.signal.addEventListener('abort', resolve, { once: true }));
    return { text: 'Stopped' };
  });
  const id = current.workspace.createConversation().activeConversationId;
  current.workspace.sendMessage({ id, text: 'Set up my editor', workers: [worker], autoDelegate: false });
  await current.finished(id);
  current.workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Original worker turn' });
  await ready.promise;
  current.workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Queued for the editor', followUpMode: 'queue' });
  let lane = current.workspace.exportData({ id }).conversation.agentChats[0];
  const original = structuredClone(lane.queuedMessages[0]);
  const request = { id, agentId: worker.id, messageId: original.id };
  current.workspace.cancelRun({ id, runId: lane.runs[0].id });
  await current.until(() => lane.runs[0].finishedAt);
  current.workspace.beginQueuedMessageEdit(request);
  current.workspace.editQueuedMessage({ ...request, text: 'Revised for the editor' });
  assert.equal(lane.queuePaused, 'The turn was stopped.');
  assert.deepEqual(lane.queuedMessages, [{ ...original, text: 'Revised for the editor' }]);
  assert.deepEqual(current.workspace.steerQueuedMessage(request).followUpResult, { mode: 'queue', reason: 'The turn was stopped.' });
  current.workspace.beginQueuedMessageEdit(request);
  await current.workspace.close();

  current = await open(dataDir, async () => ({ text: 'Worker reply' }));
  lane = current.workspace.exportData({ id }).conversation.agentChats[0];
  assert.equal(lane.queuePaused, 'The turn was stopped.');
  assert.equal(current.workspace.getState().conversations[0].agentChats[0].queuedMessages[0].editing, undefined);
  current.workspace.beginQueuedMessageEdit(request);
  current.workspace.resumeQueue({ id, agentId: worker.id });
  assert.equal(current.calls.length, 0);
  assert.equal(lane.queuePaused, undefined);
  current.workspace.cancelQueuedMessageEdit(request);
  await current.until(() => lane.runs[1]?.finishedAt);
  assert.equal(lane.messages.at(-2).text, 'Revised for the editor');
  assert.equal(lane.queuedMessages.length, 0);
  assert.equal(current.calls.length, 1);
  await current.workspace.close();
});

for (const agentId of ['lead', worker.id]) {
  test(`cancelling a pending ${agentId} steer leaves the run and later deliveries intact`, { timeout: 7000 }, async t => {
    const ready = gate(), attempted = gate(), submitted = gate(), receipt = gate(), finish = gate();
    const { workspace, until } = await open(tempDir(t), async input => {
      input.registerNativeSteer((entry, signal, transport) => {
        if (entry.text === 'Cancel me') {
          attempted.release(signal);
          return new Promise(resolve => signal.addEventListener('abort', () => resolve(false), { once: true }));
        }
        transport.onSubmitted();
        submitted.release();
        return receipt.promise;
      });
      ready.release();
      await finish.promise;
      return { text: 'Done' };
    });
    const id = workspace.createConversation().activeConversationId;
    const workerChat = agentId !== 'lead';
    try {
      workspace.sendMessage({ id, text: 'Original', workers: workerChat ? [worker] : [], autoDelegate: false });
      await ready.promise;
      const send = (text, attachments = []) => workerChat
        ? workspace.sendAgentMessage({ id, agentId, text, attachments, followUpMode: 'steer' })
        : workspace.sendMessage({ id, text, attachments, followUpMode: 'steer' });
      send('Cancel me');
      const signal = await attempted.promise;
      const chat = workspace.exportData({ id }).conversation;
      const lane = workerChat ? chat.agentChats[0] : chat;
      const cancel = messageId => workspace.removeQueuedMessage({ id, agentId, messageId, cancelSteer: true }, { compact: true });
      const first = lane.queuedMessages[0].id;
      send('Keep me');
      await cancel(first);
      assert.equal(signal.aborted, true);
      await submitted.promise;
      assert.equal(chat.runs[0].status, 'running');
      assert.equal(chat.runs[0].events.some(event => event.messageId === first), false);
      assert.equal(lane.queuePaused, undefined);
      assert.throws(() => cancel(lane.queuedMessages[0].id), /already received/);
      receipt.release(true);
      await until(() => lane.messages.some(item => item.text === 'Keep me'));
      send('Deferred', [{ id: 'file', name: 'test.txt', mime: 'text/plain', size: 3 }]);
      assert.deepEqual((await cancel(lane.queuedMessages[0].id)).attachmentIds, ['file']);
      assert.equal(lane.queuedMessages.length, 0);
      assert.equal(lane.messages.some(item => item.id === first), false);
    } finally { receipt.release(true); finish.release(); await workspace.close(); }
  });

  test(`steering a queued ${agentId} message uses its original ID and waits for acknowledgement`, { timeout: 5000 }, async t => {
    const ready = gate(), attempted = gate(), delivery = gate(), finish = gate();
    const nativeMessages = [];
    const { workspace, until, calls } = await open(tempDir(t), async (input, number) => {
      if (number === 1) {
        input.registerNativeSteer(entry => { nativeMessages.push(entry); attempted.release(); return delivery.promise; });
        ready.release();
        await finish.promise;
      }
      return { text: 'Done' };
    });
    const id = workspace.createConversation().activeConversationId;
    const toWorker = agentId !== 'lead';
    workspace.sendMessage({ id, text: 'Original', workers: toWorker ? [worker] : [], autoDelegate: false });
    await ready.promise;
    const queue = (text, attachments = []) => toWorker
      ? workspace.sendAgentMessage({ id, agentId, text, attachments, followUpMode: 'queue' })
      : workspace.sendMessage({ id, text, attachments, followUpMode: 'queue' });
    queue('Adjust the answer');
    queue('Read this', [{ id: 'saved-file', name: 'notes.txt', mime: 'text/plain', size: 6 }]);
    const chat = workspace.exportData({ id }).conversation;
    const lane = toWorker ? chat.agentChats[0] : chat;
    const [original, attached] = structuredClone(lane.queuedMessages);
    const request = { id, agentId, messageId: original.id };
    const receipt = workspace.steerQueuedMessage(request);
    assert.deepEqual(receipt.followUpResult, { mode: 'steering' });
    await attempted.promise;
    assert.deepEqual(nativeMessages, [{ id: original.id, text: original.text }]);
    assert.equal(lane.queuedMessages[0].sending, true);
    assert.equal(lane.messages.some(message => message.id === original.id), false);
    for (const method of ['beginQueuedMessageEdit', 'editQueuedMessage', 'removeQueuedMessage', 'steerQueuedMessage']) {
      assert.throws(() => workspace[method]({ ...request, text: 'Replacement' }), /already being sent or was removed/);
    }
    delivery.release(true);
    await until(() => lane.messages.some(message => message.id === original.id));
    assert.deepEqual(lane.queuedMessages, [attached]);
    const { steeredAt, ...steered } = lane.messages.find(message => message.id === original.id);
    assert.ok(Date.parse(steeredAt) >= Date.parse(original.createdAt));
    assert.deepEqual(steered, {
      id: original.id, text: original.text, role: 'user', createdAt: original.createdAt, followUpMode: 'steer',
      [toWorker ? 'sourceRunId' : 'runId']: chat.runs[0].id,
    });
    assert.deepEqual(chat.runs[0].events.filter(event => event.type === 'user_steered').map(event => [event.agentId, event.messageId]), [[agentId, original.id]]);
    assert.deepEqual(workspace.steerQueuedMessage({ ...request, messageId: attached.id }).followUpResult, { mode: 'steering' });
    await until(() => lane.messages.some(message => message.id === attached.id));
    assert.equal(lane.queuedMessages.length, 0);
    const steeredFile = lane.messages.find(message => message.id === attached.id);
    assert.deepEqual(steeredFile.attachments, attached.attachments);
    assert.equal(steeredFile[toWorker ? 'sourceRunId' : 'runId'], chat.runs[0].id);
    finish.release();
    await until(() => chat.runs[0]?.finishedAt);
    assert.equal(calls.some(call => call.attachments?.some(file => file.current)), false);
    assert.equal(lane.messages.filter(message => message.id === original.id).length, 1);
    assert.deepEqual(nativeMessages, [{ id: original.id, text: original.text },
      { id: attached.id, text: attached.text, attachments: attached.attachments }]);
    await workspace.close();
  });
}

for (const provider of ['codex', 'claude']) for (const mime of ['image/png', 'text/plain', 'application/pdf', 'application/octet-stream']) {
  test(`${provider} steering with ${mime} preserves the attachment and does not block later text`, { timeout: 5000 }, async t => {
    const ready = gate(), finish = gate();
    const received = [];
    const { workspace, until, finished, calls } = await open(tempDir(t), async (input, number) => {
      if (number === 1) {
        input.registerNativeSteer(entry => {
          if (entry.attachments && mime === 'application/octet-stream') return 'deferred';
          received.push(entry);
          return true;
        });
        ready.release();
        await finish.promise;
      }
      return { text: 'Done' };
    });
    try {
      const id = workspace.createConversation().activeConversationId;
      workspace.sendMessage({ id, lead: { ...lead, provider }, text: 'Original', autoDelegate: false });
      await ready.promise;
      const attachment = { id: 'saved-file', name: 'reference', mime, size: 6 };
      const text = mime === 'application/pdf' ? '' : 'Use this reference';
      const sent = workspace.sendMessage({ id, text, attachments: [attachment], followUpMode: 'steer' });
      const later = workspace.sendMessage({ id, text: 'Keep the lighting', followUpMode: 'steer' });
      const chat = workspace.exportData({ id }).conversation;
      await until(() => chat.messages.some(message => message.text === 'Keep the lighting'));
      assert.equal(later.followUpResult.mode, 'steering');
      assert.equal(sent.followUpResult.mode, 'steering');
      if (mime !== 'application/octet-stream') {
        assert.deepEqual(received.map(entry => entry.text), [text, 'Keep the lighting']);
        assert.deepEqual(received[0].attachments, [attachment]);
        assert.deepEqual(chat.messages[1].attachments, [attachment]);
        assert.equal(chat.messages[1].runId, chat.runs[0].id);
        assert.equal(chat.queuedMessages.length, 0);
      } else {
        assert.deepEqual(received.map(entry => entry.text), ['Keep the lighting']);
        assert.equal(chat.queuedMessages[0].steerDeferred, true);
      }
      finish.release();
      if (mime === 'application/octet-stream') {
        await until(() => chat.runs[1]?.finishedAt);
        assert.deepEqual(calls[1].attachments, [{ ...attachment, current: true }]);
      } else await finished(id);
    } finally {
      finish.release();
      await workspace.close();
    }
  });
}

test('queued steers wait in order for the latest live handler', { timeout: 5000 }, async t => {
  const ready = gate(), firstAttempt = gate(), delivery = gate(), finish = gate();
  const received = [];
  let changeHandler;
  const { workspace, finished, until } = await open(tempDir(t), undefined, undefined, catalog, { orchestrator: {
    async run({ registerSteer, text }) {
      if (text === 'Original') {
        registerSteer('lead', entry => { received.push(entry.id); firstAttempt.release(); return delivery.promise; });
        changeHandler = () => registerSteer('lead', entry => { received.push(entry.id); return true; });
        ready.release();
        await finish.promise;
      }
      return { text: 'Done' };
    },
  } });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Original', autoDelegate: false });
  await ready.promise;
  workspace.sendMessage({ id, text: 'First queued', followUpMode: 'queue' });
  workspace.sendMessage({ id, text: 'Second queued', followUpMode: 'queue' });
  const chat = workspace.exportData({ id }).conversation;
  const [first, second] = structuredClone(chat.queuedMessages);
  assert.deepEqual(workspace.steerQueuedMessage({ id, messageId: first.id }).followUpResult, { mode: 'steering' });
  await firstAttempt.promise;
  assert.deepEqual(workspace.steerQueuedMessage({ id, messageId: second.id }).followUpResult, { mode: 'steering' });
  changeHandler();
  assert.deepEqual(received, [first.id]);
  assert.equal(chat.messages.length, 1);
  delivery.release(true);
  await until(() => chat.queuedMessages.length === 0);
  assert.deepEqual(received, [first.id, second.id]);
  assert.deepEqual(chat.messages.slice(1).map(({ id, text }) => [id, text]), [[first.id, first.text], [second.id, second.text]]);
  finish.release();
  await finished(id);
  await workspace.close();
});

test('Git-backed manual and planned workers keep separate edits, approvals, and logs across direct follow-ups', { timeout: 20000 }, async t => {
  const fixture = tempDir(t);
  const dataDir = path.join(fixture, 'profile');
  const repo = path.join(fixture, 'project');
  const folder = path.join(repo, 'linked subdirectory');
  fs.mkdirSync(folder, { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Convoke Test', '-c', 'user.email=test@convoke.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'note.txt'), 'committed');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Base');
  fs.writeFileSync(path.join(folder, 'note.txt'), 'lead draft');
  const sessionRoot = (provider, cwd) => path.join(cwd, provider, 'convoke', 'sessions');
  const options = { sessionRoot, getGitPreferences: () => ({ branchPrefix: 'team/' }) };
  const first = await open(dataDir, async ({ cwd, sessionInfo, approveAction, prompt }) => {
    if (sessionInfo.phase === 'planning') return { text: JSON.stringify({ agents: [{ ...worker, id: undefined, label: 'Reviewer' }] }) };
    if (sessionInfo.phase === 'synthesis') {
      assert.equal(cwd, folder);
      const reports = JSON.parse(prompt.split('Worker reports in roster order\n')[1].split('\n\n')[0]);
      for (const report of reports) {
        assert.equal(report.status, 'completed', report.error);
        assert.equal(fs.readFileSync(path.join(report.worktree.cwd, 'note.txt'), 'utf8'), report.label);
      }
      return { text: 'Both worker edits are ready.' };
    }
    assert.equal(fs.readFileSync(path.join(cwd, 'note.txt'), 'utf8'), 'committed');
    const allowed = await approveAction({ kind: 'command', title: 'Write note', details: 'Update note.txt', cwd });
    assert.equal(allowed, true);
    fs.writeFileSync(path.join(cwd, 'note.txt'), sessionInfo.agentLabel);
    return { text: 'Edited note.txt.' };
  }, undefined, catalog, options);
  const project = first.workspace.createProject({ name: 'Nested', folder }).projects[0];
  const id = first.workspace.createConversation({ projectId: project.id }).activeConversationId;
  first.workspace.updateAccessSettings({ accessMode: 'full' });
  first.workspace.sendMessage({ id, text: 'Edit the note independently. Ask another sub-agent to edit it too.',
    lead, workers: [worker], autoDelegate: true });
  await first.finished(id);
  const run = first.workspace.exportData({ id }).conversation.runs[0];
  assert.equal(run.status, 'completed', run.error);
  const agents = run.agents.filter(agent => agent.role === 'worker');
  assert.equal(agents.length, 2);
  assert.equal(new Set(agents.map(agent => agent.worktree.path)).size, 2);
  for (const agent of agents) {
    assert.match(agent.worktree.branch, /^team\//);
    assert.equal(agent.worktree.cwd, path.join(agent.worktree.path, path.basename(folder)));
    assert.equal(git(agent.worktree.cwd, 'branch', '--show-current'), agent.worktree.branch);
    assert.equal(run.approvals.find(item => item.agentId === agent.id).cwd, agent.worktree.cwd);
    assert.equal(agent.events.find(item => item.type === 'provider_call_started').cwd, agent.worktree.cwd);
    assert.ok(run.archiveRoots.claude.includes(sessionRoot('claude', agent.worktree.cwd)));
  }
  assert.equal(fs.readFileSync(path.join(folder, 'note.txt'), 'utf8'), 'lead draft');
  assert.equal(git(repo, 'branch', '--show-current'), 'main');
  await first.workspace.close();

  const reviewer = agents.find(agent => agent.label === 'Reviewer');
  const next = await open(dataDir, ({ cwd }) => ({ text: fs.readFileSync(path.join(cwd, 'note.txt'), 'utf8') }), undefined, catalog,
    { sessionRoot, getGitPreferences: () => ({ branchPrefix: 'new/' }) });
  next.workspace.sendAgentMessage({ id, agentId: reviewer.id, text: 'Read your edit.' });
  const lane = next.workspace.exportData({ id }).conversation.agentChats[0];
  await next.until(() => lane.runs[0].finishedAt);
  assert.equal(lane.messages.at(-1).text, reviewer.label);
  assert.deepEqual(lane.runs[0].agents[0].worktree, reviewer.worktree);
  git(reviewer.worktree.path, 'switch', '-c', 'user-branch');
  next.workspace.sendAgentMessage({ id, agentId: reviewer.id, text: 'Check again.' });
  await next.until(() => lane.runs[1].finishedAt);
  assert.equal(lane.runs[1].status, 'failed');
  assert.match(lane.runs[1].error, /worktree or branch changed/);
  assert.equal(next.calls.length, 1);
  next.workspace.deleteConversation({ id });
  assert.equal(fs.readFileSync(path.join(reviewer.worktree.cwd, 'note.txt'), 'utf8'), reviewer.label);
  await next.workspace.close();
});

test('verified per-file command diffs remain historical after reopening a chat', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const command = process.platform === 'win32' ? "Set-Content -LiteralPath note.txt -Value 'after' -NoNewline" : "printf 'after' > note.txt";
  const { workspace, finished } = await open(dataDir, async input => {
    const output = await runCommand({ command, reason: 'Update the test note.' }, input);
    assert.match(output, /Exit code: 0/);
    return { text: 'I updated the note.' };
  });
  const id = workspace.createConversation().activeConversationId;
  const cwd = workspace.workbenchDirectory({ id });
  const file = path.join(cwd, 'note.txt');
  fs.writeFileSync(file, 'before');
  workspace.updateAccessSettings({ accessMode: 'full' });
  workspace.sendMessage({ id, text: 'Update the test note.', lead, autoDelegate: false });
  await finished(id);
  await workspace.close();
  fs.writeFileSync(file, 'later unrelated edit');

  const reopened = await open(dataDir);
  const run = reopened.workspace.exportData({ id }).conversation.runs[0];
  const saved = run.events.find(event => event.type === 'command_activity' && event.status === 'succeeded');
  const [change] = saved.files;
  assert.deepEqual({ path: change.path, added: change.added, removed: change.removed }, { path: 'note.txt', added: 1, removed: 1 });
  assert.match(change.patch, /^-before$/m);
  assert.match(change.patch, /^\+after$/m);
  assert.doesNotMatch(change.patch, /later unrelated edit/);
  assert.equal(reopened.calls.length, 0);
  await reopened.workspace.close();
});

test('streaming checkpoints flush in the background and cannot overwrite a later save', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const entered = gate();
  const blocked = gate();
  const writeFile = fs.promises.writeFile;
  const write = t.mock.method(fs.promises, 'writeFile', async (...args) => {
    entered.release();
    await blocked.promise;
    return writeFile(...args);
  });
  const state = store.load();
  store.save({ ...state, activeConversationId: 'before' });
  const checkpoint = store.saveCheckpoint({ ...state, activeConversationId: 'partial' });
  await entered.promise;
  assert.equal(store.load().activeConversationId, 'before');
  store.saveCheckpoint({ ...state, activeConversationId: 'queued partial' });
  store.save({ ...state, activeConversationId: 'committed' });
  assert.equal(write.mock.calls[0].arguments[2].signal.aborted, true);
  blocked.release();
  await checkpoint;
  assert.equal(store.load().activeConversationId, 'committed');
  assert.equal(write.mock.callCount(), 1);
  assert.equal(fs.existsSync(path.join(dataDir, 'sessions.json.checkpoint')), false);

  await store.saveCheckpoint({ ...state, activeConversationId: 'latest partial' });
  assert.equal(store.load().activeConversationId, 'latest partial');
});

test('a failed synchronous save leaves its in-flight checkpoint intact', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const entered = gate();
  const blocked = gate();
  const writeFile = fs.promises.writeFile;
  const write = t.mock.method(fs.promises, 'writeFile', async (...args) => {
    entered.release();
    await blocked.promise;
    return writeFile(...args);
  });
  const state = store.load();
  const checkpoint = store.saveCheckpoint({ ...state, activeConversationId: 'partial' });
  await entered.promise;
  const renameSync = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (source.endsWith('.pending')) throw new Error('Destination unavailable');
    return renameSync(source, destination);
  });
  try {
    assert.throws(() => store.save({ ...state, activeConversationId: 'failed' }), /Destination unavailable/);
    assert.equal(write.mock.calls[0].arguments[2].signal.aborted, false);
  } finally {
    blocked.release();
    await checkpoint;
  }
  assert.equal(store.load().activeConversationId, 'partial');
});

test('streaming checkpoints preserve characters that cross UTF-8 encoding boundaries', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const conversation = { text: '' };
  const state = { ...store.load(), conversations: [conversation] };
  const prefix = JSON.stringify(state).indexOf('"text":""') + '"text":"'.length;
  conversation.text = 'x'.repeat(512 * 1024 - 1 - prefix) + '\u{1f400}終わり';
  await store.saveCheckpoint(state);
  assert.deepEqual(store.load(), state);
});

test('a checkpoint preserves one snapshot while nested workspace state changes during the write', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const entered = gate(), resume = gate();
  const writeFile = fs.promises.writeFile;
  t.mock.method(fs.promises, 'writeFile', async (...args) => {
    entered.release();
    await resume.promise;
    return writeFile(...args);
  });
  const conversation = { messages: [{ text: 'x'.repeat(512 * 1024 - 1) + '🐀"\n\\\ud800' }], runs: [] };
  const state = { ...store.load(), conversations: [conversation] };
  const expected = JSON.stringify({ ...state, version: 3 });
  const saving = store.saveCheckpoint(state);
  await entered.promise;
  conversation.messages[0].text = 'a later reply';
  conversation.runs.push({ id: 'a later run' });
  state.conversations.push({ messages: [] });
  resume.release();
  await saving;
  assert.equal(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8'), expected);
});

test('overlapping slow provider refreshes share work and publish only changed state', async t => {
  const dataDir = tempDir(t);
  const pending = gate();
  const usage = [{ id: 'codex', status: 'ready', windows: [] }];
  const updates = new EventEmitter();
  let lists = 0;
  let quotas = 0;
  const workspace = createWorkspace({ dataDir, store: createSessionStore(dataDir),
    publish: state => updates.emit('state', state),
    providers: {
      list: async () => { lists++; await pending.promise; return structuredClone(catalog); },
      usage: async () => { quotas++; await pending.promise; return structuredClone(usage); },
    },
  });
  const checks = [workspace.refreshProviders(), workspace.refreshUsage(), workspace.refreshProviders(), workspace.refreshUsage()];
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([lists, quotas], [1, 1]);
  const chat = workspace.createConversation().activeConversationId;
  const pushed = new Promise(resolve => updates.once('state', resolve));
  pending.release();
  const results = await Promise.all(checks);
  assert.ok(results.every(state => state.activeConversationId === chat));
  const snapshot = await pushed;
  assert.deepEqual(snapshot.providers, catalog);
  assert.deepEqual(snapshot.providerUsage, usage);
  await Promise.all([workspace.refreshProviders(), workspace.refreshUsage()]);
  assert.deepEqual([lists, quotas], [2, 2]);
  assert.equal(workspace.getState().revision, snapshot.revision);
});

test('provider updates coalesce separately from workspace snapshots', { timeout: 3000 }, async t => {
  const dataDir = tempDir(t);
  const updates = new EventEmitter();
  const snapshots = [];
  let usage = [{ id: 'codex', status: 'ready', windows: [] }];
  const workspace = createWorkspace({ dataDir, store: createSessionStore(dataDir),
    publish: snapshot => snapshots.push(snapshot),
    publishProviderState: patch => updates.emit('providers', patch),
    providers: { list: async () => catalog, usage: async () => usage },
  });
  const initial = workspace.createConversation();
  const first = new Promise(resolve => updates.once('providers', resolve));
  await Promise.all([workspace.refreshProviders(), workspace.refreshUsage()]);
  const { providerRevision, providerStateRevision } = workspace.getState();
  assert.deepEqual(await first, { providers: catalog, providerRevision, providerUsage: usage, providerStateRevision,
    providerDiscoveryPending: false });

  const second = new Promise(resolve => updates.once('providers', resolve));
  usage = [{ ...usage[0], windows: [{ label: '5-hour', remainingPercent: 64 }] }];
  await workspace.refreshUsage();
  assert.deepEqual(await second, { providerUsage: usage, providerStateRevision: providerStateRevision + 1 });
  assert.equal(workspace.getState().revision, initial.revision);
  assert.equal(workspace.getState().activeConversationId, initial.activeConversationId);
  assert.equal(snapshots.length, 1);
  await workspace.close();
});

test('sign-in refresh checks again after discovery that started before login', async t => {
  const dataDir = tempDir(t);
  const started = gate();
  const pending = gate();
  const codex = catalog.find(item => item.id === 'codex');
  let checks = 0;
  const workspace = createWorkspace({ dataDir, store: createSessionStore(dataDir), providers: {
    async list() {
      if (++checks === 1) {
        started.release();
        await pending.promise;
        return [{ ...codex, authenticated: false, models: [], status: 'sign_in' }];
      }
      return [codex];
    },
  } });
  const beforeLogin = workspace.refreshProviders();
  await started.promise;
  const afterLogin = workspace.refreshProviders({ returnState: false, afterCurrent: true });
  pending.release();
  assert.equal((await beforeLogin).providers[0].authenticated, false);
  await afterLogin;
  assert.deepEqual(workspace.getProviderState().providers, [codex]);
  assert.equal(checks, 2);
  await workspace.close();
});

test('a ready model catalog is published while another provider is still checking', { timeout: 3000 }, async t => {
  const dataDir = tempDir(t);
  const pending = gate();
  const updates = new EventEmitter();
  const [claude, codex] = catalog;
  const workspace = createWorkspace({ dataDir, store: createSessionStore(dataDir),
    publishProviderState: patch => updates.emit('providers', patch),
    providers: { async list({ onProvider, onCatalogUpdate }) {
      onProvider(codex);
      onCatalogUpdate(codex.id, [...codex.models, { id: 'another' }]);
      await pending.promise;
      onProvider(claude);
      return catalog;
    } },
  });
  const first = new Promise(resolve => updates.once('providers', resolve));
  const refreshing = workspace.refreshProviders({ returnState: false });
  const { providers } = await first;
  assert.equal(workspace.getState().providerDiscoveryPending, true);
  pending.release();
  assert.deepEqual(providers.find(row => row.id === codex.id).models.map(model => model.id), ['default', 'another']);
  assert.equal(providers.find(row => row.id === claude.id).status, 'checking');
  assert.equal(await refreshing, undefined);
  assert.equal(workspace.getState().providers.find(row => row.id === claude.id).authenticated, true);
  assert.equal(workspace.getState().providerDiscoveryPending, false);
  await workspace.close();
});

const listAction = { kind: 'command', title: 'Run command', details: 'Get-Location', command: 'Get-Location', autoEligible: true };

test('Always allow remembers only the exact host inspection, provider, project and directory', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const folder = path.join(dataDir, 'linked');
  fs.mkdirSync(folder);
  let command = 'pwd';
  let reviewDecision = 'allow';
  const run = async input => {
    if (input.sessionInfo.phase === 'review') return { text: JSON.stringify({ decision: reviewDecision, reason: 'Checked.' }) };
    try { return { text: await runCommand({ command, reason: 'Inspect the folder.' }, input) }; }
    catch (error) {
      if (!/Command declined/.test(error.message)) throw error;
      return { text: error.message };
    }
  };
  let opened = await open(dataDir, run);
  let workspace = opened.workspace;
  const projectId = workspace.createProject({ name: 'Linked', folder }).projects[0].id;
  const id = workspace.createConversation({ projectId }).activeConversationId;
  async function request(chatId, settings) {
    workspace.sendMessage({ id: chatId, text: 'Check the current folder', autoDelegate: false, ...settings });
    await opened.until(state => state.pendingApprovals.some(approval => approval.conversationId === chatId));
    return workspace.getState().pendingApprovals.find(approval => approval.conversationId === chatId);
  }
  function decide(approval, decision) {
    workspace.resolveActionApproval({ id: approval.id, conversationId: approval.conversationId, decision });
  }

  const once = await request(id);
  assert.equal(once.rememberScope, 'project');
  decide(once, 'allow');
  await opened.finished(id);
  const first = await request(id);
  decide(first, 'always');
  await opened.finished(id);
  await workspace.close();

  opened = await open(dataDir, run);
  workspace = opened.workspace;
  const sameProject = workspace.createConversation({ projectId }).activeConversationId;
  workspace.sendMessage({ id: sameProject, text: 'Repeat the inspection', autoDelegate: false });
  await opened.finished(sameProject);
  let approval = workspace.exportData({ id: sameProject }).conversation.runs.at(-1).approvals[0];
  assert.deepEqual([approval.command, approval.status, approval.decidedBy], ['pwd', 'approved', 'remembered']);

  for (const differentCommand of ['pwd ', 'pwd; pwd']) {
    command = differentCommand;
    approval = await request(id);
    if (command.includes(';')) {
      assert.equal(approval.rememberScope, undefined);
      assert.throws(() => decide(approval, 'always'), /Allow once or Deny/);
    }
    decide(approval, 'deny');
    await opened.finished(id);
  }

  command = 'pwd';
  decide(await request(id, { lead: { provider: 'claude', model: 'default' } }), 'deny');
  await opened.finished(id);
  const otherProject = workspace.createProject({ name: 'Other', folder }).projects.at(-1).id;
  const other = workspace.createConversation({ projectId: otherProject }).activeConversationId;
  decide(await request(other, { lead }), 'deny');
  await opened.finished(other);

  reviewDecision = 'ask';
  workspace.updateAccessSettings({ reviewCommands: true });
  approval = await request(id, { lead });
  assert.equal(approval.rememberScope, undefined);
  assert.throws(() => decide(approval, 'always'), /Allow once or Deny/);
  decide(approval, 'deny');
  await opened.finished(id);

  fs.renameSync(folder, path.join(dataDir, 'previous-directory'));
  fs.mkdirSync(folder);
  workspace.updateAccessSettings({ reviewCommands: false });
  decide(await request(id, { lead }), 'deny');
  await opened.finished(id);
  await workspace.close();
});

test('decisions bind one pending command to its conversation and cannot be replayed', { timeout: 5000 }, async t => {
  const results = new Map();
  const { workspace, until, finished } = await open(tempDir(t), async input => {
    const { approveAction, cwd, sessionInfo } = input;
    const allow = await approveAction({ ...listAction, cwd });
    results.set(sessionInfo.agentId, allow);
    return { text: allow ? 'Allowed' : 'Denied' };
  });
  const id = workspace.createConversation().activeConversationId;
  const other = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Inspect', autoDelegate: false });
  workspace.updateSettings({ id, workers: [worker] });
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Inspect too' });
  await until(state => state.pendingApprovals.length === 2);
  const [first, second] = workspace.getState().pendingApprovals;
  assert.notEqual(first.runId, second.runId);
  assert.throws(() => workspace.resolveActionApproval({ conversationId: other, id: first.id, decision: 'allow' }), /no longer pending/);
  assert.throws(() => workspace.resolveActionApproval({ conversationId: id, id: first.id, decision: true }), /Allow once/);
  assert.throws(() => workspace.resolveActionApproval({ conversationId: id, id: first.id, decision: 'always' }), /Allow once or Deny/);
  workspace.updateAccessSettings({ accessMode: 'full' });
  workspace.resolveActionApproval({ conversationId: id, id: first.id, decision: 'allow' });
  assert.throws(() => workspace.resolveActionApproval({ conversationId: id, id: first.id, decision: 'allow' }), /no longer pending/);
  assert.deepEqual(workspace.getState().pendingApprovals.map(p => p.id), [second.id]);
  workspace.resolveActionApproval({ conversationId: id, id: second.id, decision: 'deny' });
  await finished(id);
  await until(() => workspace.exportData({ id }).conversation.agentChats[0].runs[0].finishedAt);
  assert.equal(results.get(first.agentId), true);
  assert.equal(results.get(second.agentId), false);
  await workspace.close();
});

test('legacy chat access is retained until the first global choice, which applies across chats and restarts', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const seeded = await open(dataDir);
  const first = seeded.workspace.createConversation().activeConversationId;
  const second = seeded.workspace.createConversation().activeConversationId;
  await seeded.workspace.close();
  const legacy = store.load();
  delete legacy.accessSettings;
  legacy.conversations.find(chat => chat.id === first).settings.accessMode = 'full';
  store.save(legacy);

  const original = await open(dataDir, () => ({ text: 'Legacy response' }));
  assert.equal(original.workspace.getState().accessSettings, null);
  for (const id of [first, second, null]) {
    original.workspace.sendMessage({ id, lead, autoDelegate: false, text: 'Continue' });
    await original.finished(id ?? original.workspace.getState().conversations[0].id);
  }
  assert.deepEqual(original.calls.map(call => call.accessMode), ['full', 'ask', 'ask']);
  const originalChats = structuredClone(original.workspace.getState().conversations);
  original.workspace.updateAccessSettings({ accessMode: 'auto' });
  assert.deepEqual(original.workspace.getState().conversations, originalChats);
  await original.workspace.close();

  const reopened = await open(dataDir, () => ({ text: 'Global response' }));
  assert.equal(reopened.workspace.getState().accessSettings.accessMode, 'auto');
  for (const id of [first, second, null]) {
    reopened.workspace.sendMessage({ id, lead, autoDelegate: false, text: 'Continue', accessMode: 'full' });
    await reopened.finished(id ?? reopened.workspace.getState().conversations[0].id);
  }
  reopened.workspace.updateSettings({ id: second, workers: [worker] });
  reopened.workspace.sendAgentMessage({ id: second, agentId: worker.id, text: 'Review the draft' });
  await reopened.until(() => reopened.workspace.exportData({ id: second }).conversation.agentChats[0].runs[0].finishedAt);
  assert.deepEqual(reopened.calls.map(call => call.accessMode), ['auto', 'auto', 'auto', 'auto']);
  await reopened.workspace.close();
});

test('Full Access releases every pending approval across active desktop turns', { timeout: 5000 }, async t => {
  const again = gate();
  const mutation = { ...listAction, title: 'Edit file', command: 'change', details: 'change', autoEligible: false };
  const control = { kind: 'computer_request_control', title: 'Control the desktop', details: 'Mouse and keyboard', requireUser: true };
  const pcStart = { kind: 'computer_start', title: 'Start PC Control', details: 'Current display', autoEligible: false };
  const { workspace, until, finished } = await open(tempDir(t), async input => {
    const approve = action => input.approveAction({ ...action, cwd: input.cwd });
    if (input.sessionInfo.agentId === worker.id) return { text: await approve(listAction) ? 'Allowed' : 'Denied' };
    assert.deepEqual(await Promise.all([approve(listAction), approve(mutation), approve(control), approve(pcStart)]), [true, true, true, true]);
    await again.promise;
    return { text: await approve(mutation) ? 'Allowed' : 'Denied' };
  });
  const id = workspace.createConversation().activeConversationId;
  const other = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, lead, autoDelegate: false, text: 'Update the file.' });
  workspace.updateSettings({ id: other, workers: [worker] });
  workspace.sendAgentMessage({ id: other, agentId: worker.id, text: 'List files.' });
  await until(state => state.pendingApprovals.length === 5);
  const approvals = workspace.getState().pendingApprovals;
  const edit = approvals.find(action => action.title === mutation.title);
  const desktop = approvals.find(action => action.title === control.title);
  const start = approvals.find(action => action.kind === pcStart.kind);
  const pendingIds = () => new Set(workspace.getState().pendingApprovals.map(action => action.id));

  assert.equal(workspace.getState().hasActiveAccessTurns, true);
  workspace.updateAccessSettings({ accessMode: 'full' });
  assert.equal(workspace.getState().pendingApprovals.length, 5);
  workspace.updateAccessSettings({ accessMode: 'auto', applyToActiveTurns: true });
  assert.deepEqual(pendingIds(), new Set([edit.id, desktop.id, start.id]));
  workspace.updateAccessSettings({ accessMode: 'full', applyToActiveTurns: true });
  assert.equal(pendingIds().size, 0);

  workspace.updateAccessSettings({ accessMode: 'ask', applyToActiveTurns: true });
  again.release();
  await until(state => state.pendingApprovals.length === 1);
  const [finalEdit] = workspace.getState().pendingApprovals;
  assert.equal(finalEdit.runId, edit.runId);
  workspace.resolveActionApproval({ id: finalEdit.id, conversationId: id, decision: 'deny' });
  await finished(id);
  assert.equal(workspace.exportData({ id }).conversation.messages.at(-1).text, 'Denied');
  await until(() => workspace.exportData({ id: other }).conversation.agentChats[0].runs[0].finishedAt);
  assert.equal(workspace.exportData({ id: other }).conversation.agentChats[0].messages.at(-1).text, 'Allowed');
  assert.equal(workspace.getState().hasActiveAccessTurns, false);
  await workspace.close();
});

test('phone permission changes apply only to the specified running desktop turn', { timeout: 5000 }, async t => {
  const { workspace, until, finished } = await open(tempDir(t), async input => {
    const allowed = await input.approveAction({ ...listAction, cwd: input.cwd });
    return { text: allowed ? 'Allowed' : 'Denied' };
  });
  const first = workspace.createConversation().activeConversationId;
  const second = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id: first, text: 'Inspect first', lead, autoDelegate: false });
  workspace.sendMessage({ id: second, text: 'Inspect second', lead, autoDelegate: false });
  await until(state => state.pendingApprovals.length === 2);
  const firstRun = workspace.remoteTurnAccess(first);
  const secondRun = workspace.remoteTurnAccess(second);
  assert.equal(firstRun.accessMode, 'ask');
  assert.throws(() => workspace.updateRemoteTurnAccess({ id: first, runId: secondRun.runId, accessMode: 'full' }), /already changed/);
  workspace.updateRemoteTurnAccess({ id: first, runId: firstRun.runId, accessMode: 'full' });
  await finished(first);
  assert.equal(workspace.remoteTurnAccess(first).accessMode, 'ask');
  assert.equal(workspace.remoteTurnAccess(second).accessMode, 'ask');
  assert.equal(workspace.getState().accessSettings, null);
  const [pending] = workspace.getState().pendingApprovals;
  assert.equal(pending.conversationId, second);
  workspace.resolveActionApproval({ conversationId: second, id: pending.id, decision: 'deny' });
  await finished(second);
  await workspace.close();
});

test('applying Ask during an automatic review ends that review and waits for the user', { timeout: 5000 }, async t => {
  const started = gate();
  let reviewSignal;
  const { workspace, until, finished } = await open(tempDir(t), async input => {
    if (input.sessionInfo.phase === 'review') {
      reviewSignal = input.signal;
      started.release();
      return new Promise(() => {});
    }
    return { text: await input.approveAction({ ...listAction, cwd: input.cwd }) ? 'Allowed' : 'Denied' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.updateAccessSettings({ accessMode: 'auto', reviewCommands: true });
  workspace.sendMessage({ id, text: 'Inspect files.', lead, autoDelegate: false });
  await started.promise;
  workspace.updateAccessSettings({ accessMode: 'ask', reviewCommands: false, applyToActiveTurns: true });
  await until(state => state.pendingApprovals.length === 1);
  assert.equal(reviewSignal.aborted, true);
  const [approval] = workspace.getState().pendingApprovals;
  workspace.resolveActionApproval({ id: approval.id, conversationId: id, decision: 'deny' });
  await finished(id);
  assert.equal(workspace.exportData({ id }).conversation.messages.at(-1).text, 'Denied');
  await workspace.close();
});

test('automatic reviews are isolated, scoped, accounted for, and fail closed for risky or invalid decisions', { timeout: 5000 }, async t => {
  let reviews = 0;
  const dataDir = tempDir(t);
  const { workspace, until, finished, calls } = await open(dataDir, async input => {
    if (input.sessionInfo.phase === 'review') {
      assert.equal(input.toolsDisabled, true);
      assert.equal(input.approveAction, undefined);
      assert.doesNotMatch(input.prompt, /Conversation history|CONVOKE_OPEN_BROWSER/);
      reviews++;
      return { text: reviews === 3 ? 'Approved!' : '{"decision":"allow","reason":"Within scope."}', usage: { totalTokens: 3 } };
    }
    if (input.prompt.includes('Prior confidential discussion') && !input.prompt.includes('Review actions')) return { text: 'Ready.' };
    for (const action of [listAction, { ...listAction, command: 'change', details: 'change', autoEligible: false }, listAction]) {
      await input.approveAction({ ...action, cwd: input.cwd });
    }
    return { text: 'Done', usage: { totalTokens: 5 } };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Prior confidential discussion', autoDelegate: false });
  await finished(id);
  workspace.updateAccessSettings({ accessMode: 'auto', reviewCommands: true });
  workspace.sendMessage({ id, text: 'Review actions' });
  await until(state => state.pendingApprovals.length);
  const [risky] = workspace.getState().pendingApprovals;
  assert.equal(risky.command, 'change');
  workspace.resolveActionApproval({ conversationId: id, id: risky.id, decision: 'deny' });
  await until(state => state.pendingApprovals.length);
  const [uncertain] = workspace.getState().pendingApprovals;
  assert.match(uncertain.reason, /could not produce/);
  workspace.resolveActionApproval({ conversationId: id, id: uncertain.id, decision: 'allow' });
  await finished(id);
  const run = workspace.exportData({ id }).conversation.runs.at(-1);
  assert.equal(run.usage.totalTokens, 14);
  assert.deepEqual(run.approvals.map(a => [a.status, a.decidedBy]), [['approved', 'reviewer'], ['denied', 'user'], ['approved', 'user']]);
  assert.deepEqual(run.agents.filter(a => a.role === 'reviewer').map(a => a.status), ['completed', 'completed', 'failed']);
  assert.ok(calls.filter(c => c.sessionInfo.phase === 'review').every(c => !c.prompt.includes('Prior confidential discussion')));
  await workspace.close();
  const reopened = await open(dataDir);
  const restored = reopened.workspace.exportData({ id }).conversation;
  assert.equal(reopened.workspace.getState().accessSettings.accessMode, 'auto');
  assert.equal(reopened.workspace.getState().accessSettings.reviewCommands, true);
  assert.deepEqual(restored.runs.at(-1).approvals, run.approvals);
  assert.deepEqual(reopened.workspace.getState().pendingApprovals, []);
  await reopened.workspace.close();
});

test('agent browser navigation waits for exact URL approval, and cancellation or restart closes the request', { timeout: 5000 }, async t => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'live');
  const interrupted = path.join(root, 'interrupted');
  const url = 'https://example.com/guide';
  const opened = [];
  const pendingSaved = gate();
  const store = createSessionStore(dataDir);
  const { workspace, until, finished } = await open(dataDir,
    () => ({ text: '[[CONVOKE_OPEN_BROWSER]] ' + url + '\nHere is the guide.' }), payload => opened.push(payload.url), catalog, {
      store: { ...store, async saveCheckpoint(state) {
        await store.saveCheckpoint(state);
        pendingSaved.release();
      } },
    });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Open the guide', autoDelegate: false });
  await until(state => state.pendingApprovals.length);
  const [entry] = workspace.getState().pendingApprovals;
  assert.equal(entry.details, url);
  assert.deepEqual(opened, []);
  await pendingSaved.promise;
  fs.mkdirSync(interrupted);
  fs.copyFileSync(path.join(dataDir, 'sessions.json'), path.join(interrupted, 'sessions.json'));
  workspace.cancelRun({ id, runId: entry.runId });
  await finished(id);
  assert.equal(entry.status, 'cancelled');
  assert.deepEqual(opened, []);
  workspace.sendMessage({ id, text: 'Open the guide again' });
  await until(state => state.pendingApprovals.length);
  workspace.resolveActionApproval({ id: workspace.getState().pendingApprovals[0].id, conversationId: id, decision: 'allow' });
  await finished(id);
  assert.deepEqual(opened, [url]);
  const reopened = await open(interrupted);
  assert.deepEqual(reopened.workspace.getState().pendingApprovals, []);
  assert.equal(reopened.workspace.exportData({ id }).conversation.runs[0].approvals[0].status, 'cancelled');
  assert.throws(() => reopened.workspace.resolveActionApproval({ conversationId: id, id: entry.id, decision: 'allow' }), /no longer pending/);
  await reopened.workspace.close();
  await workspace.close();
});

test('optional review uses the turn settings and shutdown cancels an in-flight reviewer', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const reviewerStarted = gate();
  let reviewSignal;
  const { workspace, finished } = await open(dataDir, async input => {
    if (input.sessionInfo.phase === 'review') {
      reviewSignal = input.signal;
      reviewerStarted.release();
      return new Promise(() => {});
    }
    return { text: await input.approveAction({ ...listAction, cwd: input.cwd }) ? 'Allowed' : 'Declined' };
  });
  const id = workspace.createConversation().activeConversationId;
  assert.throws(() => workspace.updateAccessSettings({ accessMode: 'unrestricted' }), /valid access/);
  assert.throws(() => workspace.updateAccessSettings({ reviewCommands: 1 }), /true or false/);
  assert.throws(() => workspace.updateAccessSettings({ applyToActiveTurns: 'yes' }), /when to apply/);
  workspace.updateAccessSettings({ accessMode: 'auto' });
  workspace.sendMessage({ id, text: 'One', autoDelegate: false });
  await finished(id);
  let run = workspace.exportData({ id }).conversation.runs.at(-1);
  assert.equal(run.approvals[0].decidedBy, 'policy');
  assert.equal(run.agents.length, 1);
  workspace.updateAccessSettings({ accessMode: 'full', reviewCommands: true });
  workspace.sendMessage({ id, text: 'Two' });
  await finished(id);
  run = workspace.exportData({ id }).conversation.runs.at(-1);
  assert.equal(run.agents.length, 1);
  assert.equal(run.approvals[0].decidedBy, 'policy');
  workspace.updateAccessSettings({ accessMode: 'auto' });
  workspace.sendMessage({ id, text: 'Three' });
  await reviewerStarted.promise;
  await workspace.close();
  assert.equal(reviewSignal.aborted, true);
  const savedRun = createSessionStore(dataDir).load().conversations[0].runs.at(-1);
  assert.equal(savedRun.approvals[0].status, 'cancelled');
  assert.equal(savedRun.agents.at(-1).status, 'cancelled');
  assert.equal(savedRun.status, 'cancelled');
});

test('a chosen reviewer uses its own model and reasoning while Ask still waits for the user', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const { workspace, calls, until, finished } = await open(dataDir, async input => {
    if (input.sessionInfo.phase === 'review') return { text: '{"decision":"allow","reason":"Looks routine."}' };
    const accepted = await input.approveAction({ ...listAction, cwd: input.cwd });
    return { text: accepted ? 'Ran' : 'Declined' };
  });
  const id = workspace.createConversation().activeConversationId;
  const selected = { provider: 'claude', model: 'default', reasoningMode: 'medium' };
  assert.throws(() => workspace.updateAccessSettings({ safetyReviewer: { ...selected, reasoningMode: 'unsupported' } }), /reasoning/);
  workspace.updateAccessSettings({ safetyReviewer: selected, reviewCommands: true });
  workspace.sendMessage({ id, text: 'Inspect the working folder', autoDelegate: false });
  await until(state => state.pendingApprovals.length);
  const review = calls.find(call => call.sessionInfo.phase === 'review');
  assert.deepEqual([review.provider, review.model, review.reasoningMode], ['claude', 'default', 'medium']);
  assert.equal(review.toolsDisabled, true);
  const [pending] = workspace.getState().pendingApprovals;
  assert.match(pending.reason, /Looks routine/);
  workspace.resolveActionApproval({ id: pending.id, conversationId: id, decision: 'deny' });
  await finished(id);
  assert.equal(workspace.exportData({ id }).conversation.messages.at(-1).text, 'Declined');
  await workspace.close();
  assert.deepEqual(createSessionStore(dataDir).load().accessSettings.safetyReviewer, selected);
});

test('pins and project renames survive restart and legacy chats default to unpinned', async t => {
  const dataDir = tempDir(t);
  const { workspace } = await open(dataDir);
  const project = workspace.createProject({ name: 'Old name' }).projects[0];
  const id = workspace.createConversation({ projectId: project.id }).activeConversationId;
  const other = workspace.createConversation().activeConversationId;
  workspace.setConversationPinned({ id, pinned: true });
  workspace.renameProject({ id: project.id, name: '  New name  ' });
  workspace.createProject({ name: 'Other project' });
  assert.throws(() => workspace.renameProject({ id: project.id, name: 'OTHER PROJECT' }), /already exists/);
  assert.throws(() => workspace.setConversationPinned({ id, pinned: 'false' }), /true or false/);
  await workspace.close();
  const store = createSessionStore(dataDir);
  const legacy = store.load();
  delete legacy.conversations.find(chat => chat.id === other).pinned;
  store.save(legacy);
  const reopened = await open(dataDir);
  assert.equal(reopened.workspace.exportData({ id }).project.name, 'New name');
  assert.equal(reopened.workspace.exportData({ id }).conversation.pinned, true);
  assert.equal(reopened.workspace.exportData({ id: other }).conversation.pinned, false);
  reopened.workspace.setConversationPinned({ id, pinned: false });
  assert.equal(store.load().conversations.find(chat => chat.id === id).pinned, false);
  await reopened.workspace.close();
});

test('deleting a project moves its chats out and leaves its directory untouched', async t => {
  const dataDir = tempDir(t);
  const folder = tempDir(t);
  const file = path.join(folder, 'keep.txt');
  fs.writeFileSync(file, 'project file');
  const { workspace, finished } = await open(dataDir, async () => ({ text: 'Saved reply' }));
  const project = workspace.createProject({ name: 'Remove this project', folder }).projects[0];
  const keep = workspace.createProject({ name: 'Keep this project' }).projects.at(-1);
  const id = workspace.createConversation({ projectId: project.id }).activeConversationId;
  const archived = workspace.createConversation({ projectId: project.id }).activeConversationId;
  const other = workspace.createConversation({ projectId: keep.id }).activeConversationId;
  workspace.archiveConversation({ id: archived, archived: true });
  workspace.sendMessage({ id, text: 'Keep the transcript', autoDelegate: false });
  await finished(id);
  const state = workspace.deleteProject({ id: project.id });
  assert.deepEqual(state.projects.map(item => item.id), [keep.id]);
  assert.equal(state.conversations.find(chat => chat.id === archived).projectId, null);
  assert.equal(state.conversations.find(chat => chat.id === other).projectId, keep.id);
  await workspace.close();
  const stored = createSessionStore(dataDir).load();
  assert.deepEqual(stored.projects.map(item => item.id), [keep.id]);
  const moved = stored.conversations.find(chat => chat.id === id);
  assert.equal(moved.projectId, null);
  assert.deepEqual(moved.messages.map(message => message.text), ['Keep the transcript', 'Saved reply']);
  assert.equal(stored.conversations.find(chat => chat.id === archived).archived, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'project file');
});

test('marking a chat unread persists and an explicit read clears it without creating a completion', async t => {
  const dataDir = tempDir(t);
  const { workspace } = await open(dataDir);
  const id = workspace.createConversation().activeConversationId;
  const read = workspace.selectConversation({ id, markRead: true }).conversations.find(chat => chat.id === id);
  const readAt = read.readAt;
  const updatedAt = read.updatedAt;
  const other = workspace.createConversation().activeConversationId;
  const marked = workspace.markConversationUnread({ id });
  const unread = marked.conversations.find(chat => chat.id === id);
  assert.equal(marked.activeConversationId, other);
  assert.equal(unread.markedUnread, true);
  assert.equal(unread.unreadCompletion, false);
  assert.equal(unread.readAt, readAt);
  assert.equal(unread.updatedAt, updatedAt);
  assert.equal(unread.runs.length, 0);
  assert.equal(workspace.markConversationUnread({ id }).revision, marked.revision);
  await workspace.close();

  const reopened = await open(dataDir);
  const restored = reopened.workspace.selectConversation({ id }).conversations.find(chat => chat.id === id);
  assert.equal(restored.markedUnread, true);
  const cleared = reopened.workspace.selectConversation({ id, markRead: true }).conversations.find(chat => chat.id === id);
  assert.equal(cleared.markedUnread, undefined);
  assert.equal(cleared.unreadCompletion, false);
  await reopened.workspace.close();
});

test('waiting questions are explicit, scoped to their chat and clean across streaming, persistence and forks', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const answerWorker = gate();
  const answerLead = gate();
  const { workspace, until, finished } = await open(dataDir, ({ sessionInfo, onEvent, prompt }, index) => {
    if (index <= 2) {
      assert.match(prompt, /\[\[CONVOKE_NEEDS_INPUT\]\]/);
      const question = sessionInfo.agentId === 'lead' ? 'Which project should I use?' : 'Which file should I review?';
      for (const text of ['[[CON', 'VOKE_NEEDS_INPUT]]\r', '\n', question]) onEvent({ type: 'text_delta', text });
      return { usage: { totalTokens: 4 } };
    }
    return sessionInfo.phase === 'direct' ? answerLead.promise : answerWorker.promise;
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Please check the project', lead, autoDelegate: false });
  await finished(id);
  workspace.updateSettings({ id, workers: [worker] });
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Please review' });
  const main = workspace.exportData({ id }).conversation;
  const lane = main.agentChats[0];
  await until(() => lane.runs.at(-1).finishedAt);
  for (const chat of [main, lane]) {
    const run = chat.runs[0];
    assert.equal(run.status, 'waiting_for_input');
    assert.ok(run.finishedAt);
    assert.equal(run.usage.totalTokens, 4);
    assert.equal(run.agents[0].status, 'waiting_for_input');
    assert.equal(chat.messages[1].requiresInput, true);
    assert.deepEqual(chat.messages[1].question, { prompt: chat.messages[1].text });
    assert.equal(run.events.filter(event => event.type === 'text_delta').map(event => event.text).join(''), chat.messages[1].text);
    assert.doesNotMatch(JSON.stringify(run), /CONVOKE_NEEDS_INPUT/);
    assert.equal(run.events.at(-1).status, 'waiting_for_input');
  }
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'review.txt' });
  assert.equal(lane.runs.at(-1).status, 'running');
  assert.equal(main.runs.at(-1).status, 'waiting_for_input');
  answerWorker.release({ text: 'Review complete. Would you like a summary?' });
  await until(() => lane.runs.at(-1).finishedAt);
  assert.equal(lane.runs.at(-1).status, 'completed');
  assert.equal(lane.messages.at(-1).requiresInput, undefined);
  assert.equal(main.runs.at(-1).status, 'waiting_for_input');
  const branchId = workspace.forkConversation({ id, messageId: main.messages[1].id }).activeConversationId;
  assert.equal(workspace.exportData({ id: branchId }).conversation.messages.at(-1).requiresInput, true);
  workspace.sendMessage({ id, text: 'Use project A', workers: [] });
  assert.equal(main.runs.at(-1).status, 'running');
  answerLead.release({ text: 'Finished.' });
  await finished(id);
  assert.equal(main.runs.at(-1).status, 'completed');
  await workspace.close();
  const restored = await open(dataDir);
  assert.equal(restored.workspace.exportData({ id: branchId }).conversation.runs.at(-1).status, 'waiting_for_input');
  assert.equal(restored.workspace.exportData({ id }).conversation.runs.at(-1).status, 'completed');
  await restored.workspace.close();
});

test('worker assignments persist before dispatch and blocked reports reach the lead for resolution', { timeout: 5000 }, async t => {
  const { workspace, finished } = await open(tempDir(t), ({ sessionInfo, prompt }) => {
    if (sessionInfo.phase === 'worker') return { text: '[[CONVOKE_NEEDS_INPUT]]\nWhich trail?' };
    assert.match(prompt, /"requiresInput":true/);
    assert.match(prompt, /"text":"Which trail\?"/);
    return { text: 'I can use the north trail from your request.' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Review the north trail', lead, workers: [worker], autoDelegate: false });
  await finished(id);
  const chat = workspace.exportData({ id }).conversation;
  const run = chat.runs[0];
  const agent = run.agents.find(item => item.id === worker.id);
  const sent = agent.events.findIndex(event => event.type === 'agent_assignment');
  assert.ok(sent >= 0);
  assert.equal(agent.events[sent + 1].type, 'provider_call_started');
  assert.equal(agent.events[sent].text, worker.instructions);
  assert.equal(agent.events[sent].agentId, worker.id);
  assert.equal(agent.events[sent].senderAgentId, 'lead');
  assert.ok(run.events.includes(agent.events[sent]));
  assert.equal(agent.status, 'completed');
  assert.equal(agent.text, 'Which trail?');
  assert.equal(run.status, 'completed');
  assert.equal(chat.messages.at(-1).requiresInput, undefined);
  await workspace.close();
});

test('reopened chats can reuse Claude worker IDs beyond the recent eight after a model alias change', { timeout: 15000 }, async t => {
  const dataDir = tempDir(t);
  const pinned = 'claude-opus-5-6';
  const old = [{ ...catalog[0], models: [{ id: 'opus', resolvedModel: pinned }] }, catalog[1]];
  const original = await open(dataDir, ({ sessionInfo }) => {
    if (sessionInfo.phase === 'planning') return { text: JSON.stringify({ agents:
      Array.from({ length: 12 }, (_, i) => ({ provider: 'claude', model: 'opus', label: 'Artist ' + i, instructions: 'Review ' + i })) }) };
    return { text: 'Review complete.' };
  }, undefined, old);
  const id = original.workspace.createConversation().activeConversationId;
  let last;
  try {
    original.workspace.sendMessage({ id, text: 'Ask 12 sub-agents to review.', lead, autoDelegate: true });
    await original.finished(id);
    last = original.workspace.exportData({ id }).conversation.runs[0].agents.find(a => a.label === 'Artist 11');
    assert.ok(last);
  } finally { await original.workspace.close(); }

  const current = [{ ...catalog[0], models: require('./providers/claude').modelCatalog({
    account: { apiProvider: 'firstParty', subscriptionType: 'Claude Ultra' },
    models: [{ value: 'opus', resolvedModel: 'claude-opus-5-5' }],
  }) }, catalog[1]];
  const reopened = await open(dataDir, async input => {
    if (input.sessionInfo.phase === 'worker') return { text: 'New review.' };
    const options = input.workerDirectory.workers();
    assert.equal(options.length, 12);
    assert.equal(options.find(w => w.id === last.id).model, pinned);
    const result = await input.launchWorker({ ...options.find(w => w.id === last.id), instructions: 'Review again.' });
    return { text: result.text };
  }, undefined, current);
  try {
    reopened.workspace.sendMessage({ id, text: 'Continue.', lead, autoDelegate: true });
    await reopened.finished(id);
    assert.deepEqual(reopened.calls.map(c => [c.sessionInfo.agentId, c.model]), [['lead', lead.model], [last.id, pinned]]);
    assert.match(reopened.calls[1].prompt, /Review complete/);
  } finally { await reopened.workspace.close(); }
});

test('the lead can use earlier dynamic worker results and selectively resume a stopped worker after reopening', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const modelCatalog = structuredClone(catalog);
  modelCatalog.find(provider => provider.id === 'claude').models[0].serviceTiers = [{ id: 'fast', label: 'Fast' }];
  const partialStarted = gate();
  const original = await open(dataDir, ({ sessionInfo, onEvent }) => {
    if (sessionInfo.phase === 'planning') return { text: JSON.stringify({ agents: [
      { ...worker, id: undefined, label: 'Field researcher', instructions: 'Check the trail map.' },
      { ...worker, id: undefined, label: 'Route checker', instructions: 'Review the west route.', reasoningMode: 'medium' },
    ] }) };
    if (sessionInfo.agentLabel === 'Field researcher') return { text: 'Trail map finding' };
    assert.equal(sessionInfo.agentLabel, 'Route checker');
    onEvent({ type: 'text_delta', text: 'Partial route finding' });
    partialStarted.release();
    return new Promise(() => {});
  }, undefined, modelCatalog);
  const id = original.workspace.createConversation().activeConversationId;
  original.workspace.sendMessage({ id, text: 'Ask two sub-agents to review this expedition plan.', lead, autoDelegate: true });
  await partialStarted.promise;
  await original.until(state => state.conversations[0].runs[0].agents.some(agent =>
    agent.label === 'Field researcher' && agent.status === 'completed'));
  const stopped = original.workspace.exportData({ id }).conversation.runs[0];
  original.workspace.cancelRun({ id, runId: stopped.id });
  await original.finished(id);
  const route = stopped.agents.find(agent => agent.label === 'Route checker');
  assert.equal(route.status, 'cancelled');
  assert.equal(route.text, 'Partial route finding');
  original.workspace.updateSettings({ id, workerSpeed: { id: route.id, serviceTier: 'fast' } });
  await original.workspace.close();

  const reopened = await open(dataDir, ({ sessionInfo, prompt }) => {
    assert.match(prompt, /Earlier delegated work/);
    assert.match(prompt, /Partial route finding/);
    if (sessionInfo.phase === 'planning') {
      const available = JSON.parse(prompt.split('Previously dispatched workers available to reuse\n')[1].split('\n\n')[0]);
      assert.deepEqual(available.map(agent => agent.label), ['Field researcher', 'Route checker']);
      assert.match(prompt, /Trail map finding/);
      return { text: JSON.stringify({ agents: prompt.includes('Finish checking the west route') ? [
        { ...lead, id: route.id, label: 'Renamed checker', instructions: 'Verify the remaining west route.' },
      ] : [] }) };
    }
    if (sessionInfo.phase === 'worker') {
      assert.match(prompt, /Verify the remaining west route/);
      assert.doesNotMatch(prompt, /Trail map finding/);
      return { text: 'The remaining west route is verified.' };
    }
    assert.match(prompt, /Trail map finding/);
    return { text: 'Here is the latest expedition plan.' };
  }, undefined, modelCatalog);
  reopened.workspace.sendMessage({ id, text: 'What did you already learn?', autoDelegate: false });
  await reopened.finished(id);
  assert.deepEqual(reopened.calls.map(call => call.sessionInfo.phase), ['direct']);
  reopened.workspace.sendMessage({ id, text: 'Continue with the findings already available.', autoDelegate: true });
  await reopened.finished(id);
  assert.deepEqual(reopened.calls.map(call => call.sessionInfo.phase), ['direct', 'direct']);
  reopened.workspace.sendMessage({ id, text: 'Finish checking the west route with the same checker.' });
  await reopened.finished(id);
  assert.deepEqual(reopened.calls.slice(2).map(call => call.sessionInfo.phase), ['planning', 'worker', 'synthesis']);
  const resumed = reopened.calls[3];
  assert.equal(resumed.sessionInfo.agentId, route.id);
  assert.equal(resumed.sessionInfo.agentLabel, route.label);
  assert.equal(resumed.provider, route.provider);
  assert.equal(resumed.model, route.model);
  assert.equal(resumed.reasoningMode, 'medium');
  assert.equal(resumed.serviceTier, 'fast');
  assert.deepEqual(reopened.workspace.exportData({ id }).conversation.settings.workers, []);
  assert.equal(reopened.workspace.exportData({ id }).conversation.runs.at(-1).status, 'completed');
  await reopened.workspace.close();
});

test('independent workers from desktop turns survive reopening and can be followed up without private desktop context', async t => {
  const dataDir = tempDir(t);
  let workerId;
  const first = await open(dataDir, async input => {
    if (input.sessionInfo.phase === 'worker') return { text: 'Independent checks passed.' };
    const report = await input.launchWorker({ ...worker, id: undefined, instructions: 'Review the release notes.' });
    workerId = report.id;
    return { text: 'Private screen result.' };
  });
  const id = first.workspace.createConversation().activeConversationId;
  first.workspace.updateAccessSettings({ accessMode: 'full' });
  first.workspace.sendMessage({ id, text: 'Use PC Control to inspect the private dashboard.', lead, autoDelegate: true });
  await first.finished(id);
  assert.ok(workerId);
  await first.workspace.close();
  const next = await open(dataDir, async () => ({ text: 'Done.' }));
  try {
    next.workspace.sendMessage({ id, text: 'Summarize the last review.' });
    await next.finished(id);
    assert.match(next.calls.at(-1).prompt, /Independent checks passed/);
    assert.ok(next.calls.at(-1).prompt.includes(workerId));
    next.workspace.sendAgentMessage({ id, agentId: workerId, text: 'Please expand on that.' });
    await next.until(state => state.conversations[0].agentChats[0].runs[0].finishedAt);
    const followup = next.calls.at(-1);
    assert.equal(followup.sessionInfo.phase, 'agent_chat');
    assert.match(followup.prompt, /Review the release notes/);
    assert.match(followup.prompt, /Independent checks passed/);
    assert.doesNotMatch(followup.prompt, /private dashboard|private screen/i);
  } finally { await next.workspace.close(); }
});

test('desktop requests, saved repeat turns and user approvals stay with the selected agent', { timeout: 8000 }, async t => {
  const dataDir = tempDir(t);
  const original = await open(dataDir, async input => {
    const allowed = await input.approveAction({ kind: 'computer_start', title: 'Allow Computer Use',
      details: 'Target (173, 251)', requireUser: true, autoEligible: false });
    assert.equal(allowed, true);
    input.onEvent({ type: 'computer_activity', title: 'Started Computer Use' });
    return { text: 'The pointer is at (173, 251).' };
  });
  const id = original.workspace.createConversation().activeConversationId;
  original.workspace.updateAccessSettings({ reviewCommands: true, accessMode: 'auto' });
  original.workspace.sendMessage({ id, text: 'Use PC Control to move to (173, 251).', lead, workers: [worker], autoDelegate: true });
  await original.until(state => state.pendingApprovals.length > 0);
  assert.deepEqual(original.calls.map(call => call.sessionInfo.phase), ['direct']);
  original.workspace.resolveActionApproval({ conversationId: id, id: original.workspace.getState().pendingApprovals[0].id, decision: 'allow' });
  await original.finished(id);
  const run = original.workspace.exportData({ id }).conversation.runs[0];
  assert.equal(run.status, 'completed', run.error);
  assert.deepEqual(run.agents.map(agent => agent.id), ['lead']);
  // Older saved chats recorded the desktop action but did not classify the turn.
  assert.equal(run.computerUse, true);
  delete run.computerUse;
  run.approvals = [];
  const previousHelper = { ...worker, id: 'old-mouse-helper', instructions: 'Use the old private coordinates (173, 251).', role: 'worker',
    status: 'completed', text: 'Private layout from the old screen.', events: [{ type: 'provider_call_started', phase: 'worker' }] };
  run.agents.push(previousHelper);
  await original.workspace.close();

  const next = await open(dataDir, input => {
    if (input.sessionInfo.phase === 'planning') return { text: '{"agents":[]}' };
    return { text: 'Done.' };
  });
  for (const text of ['do the same thing, please', 'do it once more']) {
    next.workspace.sendMessage({ id, text });
    await next.finished(id);
  }
  next.workspace.sendMessage({ id, text: 'Review the screenshot comparison code and pixel rounding in our tests.' });
  await next.finished(id);
  assert.deepEqual(next.calls.map(call => call.sessionInfo.phase), ['direct', 'direct', 'worker', 'synthesis']);
  assert.match(next.calls[0].prompt, /173, 251/);
  assert.doesNotMatch(next.calls[2].prompt, /173, 251|do the same thing|do it once more|old-mouse-helper|old screen/);
  assert.equal(next.calls[2].sessionInfo.desktopAllowed, false);
  next.workspace.sendAgentMessage({ id, agentId: previousHelper.id, text: 'Use Computer Use to inspect my screen.' });
  await next.until(state => state.conversations[0].agentChats[0].runs[0].finishedAt);
  assert.equal(next.calls.at(-1).sessionInfo.phase, 'agent_chat');
  assert.equal(next.calls.at(-1).sessionInfo.desktopAllowed, true);
  assert.doesNotMatch(next.calls.at(-1).prompt, /173, 251|old screen/);
  await next.workspace.close();
});

test('confirming an unchanged message gets another selectable answer in the same chat', { timeout: 5000 }, async t => {
  const { workspace, calls, finished } = await open(tempDir(t), (_input, index) => ({ text: 'Answer ' + index }));
  const id = workspace.createConversation().activeConversationId;
  const text = 'Review this draft';
  workspace.sendMessage({ id, text, autoDelegate: false });
  await finished(id);
  const original = workspace.getState().conversations[0].messages[0];
  workspace.editMessage({ id, messageId: original.id, text });
  await finished(id);
  const { conversations } = workspace.getState();
  assert.deepEqual(conversations.map(chat => chat.id), [id]);
  const [second, reply] = conversations[0].messages;
  assert.deepEqual([second.text, second.version, second.versionCount, reply.text], [text, 2, 2, 'Answer 2']);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[1].prompt, /Answer 1/);
  const restored = workspace.selectMessageVersion({ id, messageId: second.id, version: 1 }).conversations[0];
  assert.deepEqual(restored.messages.map(message => message.text), [text, 'Answer 1']);
  await workspace.close();
});

test('explicit forks stay separate and main edits retain selectable history under one chat', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const { workspace, calls, finished } = await open(dataDir, (_, index) => ({ text: 'Answer ' + index, usage: { totalTokens: 7 } }));
  const project = workspace.createProject({ name: 'Project' }).projects[0];
  const id = workspace.createConversation({ projectId: project.id }).activeConversationId;
  const configuration = { lead: { ...lead, reasoningMode: 'medium' }, autoDelegate: false };
  workspace.updateAccessSettings({ accessMode: 'full' });
  for (const text of ['First prompt', 'Second prompt', 'Third prompt']) {
    workspace.sendMessage({ id, text, ...configuration });
    await finished(id);
  }
  workspace.updateSettings({ id, lead: { provider: 'claude', model: 'default' } });
  assert.deepEqual(workspace.getState().conversations.map(chat => chat.id), [id]);
  const source = workspace.exportData({ id }).conversation;
  const before = structuredClone(source);
  assert.throws(() => workspace.forkConversation({ id }), /response to fork/);
  assert.throws(() => workspace.editMessage({ id, messageId: source.messages[0].id, text: ' ' }), /Message is required/);
  assert.deepEqual(workspace.getState().conversations.map(chat => chat.id), [id]);
  const forkId = workspace.forkConversation({ id, messageId: source.messages[1].id }).activeConversationId;
  const fork = workspace.exportData({ id: forkId }).conversation;
  assert.deepEqual(fork.messages, before.messages.slice(0, 2));
  assert.equal(fork.projectId, project.id);
  assert.equal(fork.runs.length, 1);
  assert.ok(fork.runs[0].inherited);
  assert.equal(fork.settings.lead.reasoningMode, 'medium');
  assert.equal(fork.settings.accessMode, 'ask');
  assert.equal(fork.settings.reviewCommands, false);
  assert.equal(calls.length, 3);
  assert.throws(() => workspace.editMessage({ id, messageId: source.messages[1].id, text: 'Wrong role' }), /user message/);
  assert.equal(workspace.getState().activeConversationId, forkId);
  workspace.selectConversation({ id });
  assert.equal(workspace.editMessage({ id, messageId: before.messages[2].id, text: 'Replacement prompt' }).activeConversationId, id);
  await finished(id);
  const edited = workspace.exportData({ id }).conversation;
  assert.deepEqual(edited.messages.map(item => item.text), ['First prompt', 'Answer 1', 'Replacement prompt', 'Answer 4']);
  assert.deepEqual(edited.runs[0], before.runs[0]);
  assert.ok(!edited.runs[1].inherited);
  assert.equal(calls[3].reasoningMode, 'medium');
  assert.equal(calls[3].provider, 'codex');
  assert.equal(calls[3].accessMode, 'full');
  assert.equal(edited.runs[1].settings.accessMode, 'full');
  assert.equal(calls[3].cwd, calls[1].cwd);
  assert.match(calls[3].prompt, /First prompt/);
  assert.doesNotMatch(calls[3].prompt, /Second prompt|Answer 2|Third prompt/);
  assert.equal(edited.title, before.title);
  assert.equal(edited.settings.lead.provider, 'claude');
  assert.deepEqual(workspace.getState().conversations.map(chat => chat.id), [forkId, id]);
  let byId = workspace.getState().conversations.find(chat => chat.id === id);
  assert.equal(byId.messages[2].version, 2);
  assert.equal(byId.messages[2].versionCount, 2);
  assert.equal(byId.messages[2].versionGroupId, before.messages[2].id);
  assert.equal(totalsFor(workspace.getState()).totalTokens, 28);
  await workspace.close();
  const restored = await open(dataDir);
  byId = restored.workspace.selectMessageVersion({ id, messageId: byId.messages[2].id, version: 1 }).conversations.find(chat => chat.id === id);
  assert.equal(byId.messages[2].version, 1);
  assert.deepEqual(byId.messages.map(item => item.text), before.messages.map(item => item.text));
  assert.deepEqual(byId.runs, before.runs);
  assert.equal(totalsFor(restored.workspace.getState()).totalTokens, 28);
  assert.equal(restored.workspace.exportData({ id, includeUsage: true }).usage.totals.totalTokens, 28);
  byId = restored.workspace.selectMessageVersion({ id, messageId: byId.messages[2].id, version: 2 }).conversations.find(chat => chat.id === id);
  assert.deepEqual(byId.messages.map(item => item.text), ['First prompt', 'Answer 1', 'Replacement prompt', 'Answer 4']);
  assert.equal(restored.calls.length, 0);
  await restored.workspace.close();
});

test('main edit versions use new native sessions with the correct prefix and retain the original link', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const originalId = '8399f039-e90f-4a87-8894-a4a5e9ed054b';
  const editedId = '4569f466-3638-41b4-9b42-e9c85bef8733';
  const alternateDone = gate();
  const options = { getNativePreferences: () => ({ nativeSessions: true }),
    providerImport: { linked: async () => ({ home: dataDir, messages: [] }) } };
  const { workspace, calls, finished } = await open(dataDir, async (input, index) => {
    input.onEvent({ type: 'native_session', sessionId: index === 3 ? editedId : input.nativeSession.id || originalId, home: dataDir });
    if (index === 3) await alternateDone.promise;
    return { text: 'Answer ' + index };
  }, undefined, catalog, options);
  const id = workspace.sendMessage({ id: null, text: 'Keep this context.', lead, autoDelegate: false }).conversations[0].id;
  await finished(id);
  workspace.sendMessage({ id, text: 'Original second prompt.' });
  await finished(id);
  const chat = workspace.exportData({ id }).conversation;
  const originalMessages = structuredClone(chat.messages);
  assert.equal(calls[1].nativeSession.id, originalId);
  const branch = workspace.editMessage({ id, messageId: chat.messages[2].id, text: 'Edited second prompt.' });
  const branchMessage = branch.conversations[0].messages[2];
  assert.throws(() => workspace.selectMessageVersion({ id, messageId: branchMessage.id, version: 1 }), /running turn/);
  assert.equal(chat.messages[2].id, branchMessage.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls[2].nativeSession.id, undefined);
  assert.match(calls[2].nativeSession.instructions, /Keep this context/);
  assert.doesNotMatch(calls[2].nativeSession.instructions, /Original second prompt|Answer 2/);
  alternateDone.release();
  await finished(id);
  assert.equal(chat.nativeSessions.codex.id, editedId);
  assert.throws(() => workspace.selectMessageVersion({ id, messageId: branchMessage.id, version: 3 }), /unavailable/);
  assert.equal(chat.nativeSessions.codex.id, editedId);
  workspace.selectMessageVersion({ id, messageId: branchMessage.id, version: 1 });
  assert.equal(chat.nativeSessions.codex.id, originalId);
  assert.deepEqual(chat.messages, originalMessages);
  workspace.selectMessageVersion({ id, messageId: originalMessages[2].id, version: 2 });
  assert.equal(chat.nativeSessions.codex.id, editedId);
  assert.equal(calls.length, 3);
  assert.equal(workspace.getState().conversations.length, 1);
  await workspace.close();
});

test('editing an unsent Codex message after an active-writer error keeps the original thread', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const nativeId = '8399f039-e90f-4a87-8894-a4a5e9ed054b';
  const nativeMessages = [];
  const options = { getNativePreferences: () => ({ nativeSessions: true }),
    providerImport: { linked: async () => ({ messages: nativeMessages }) } };
  const { workspace, calls, finished } = await open(dataDir, async (input, index) => {
    input.onEvent({ type: 'native_session', sessionId: nativeId, home: dataDir });
    if (index === 2) throw Object.assign(new Error('This Codex chat has an active writer.'), { code: 'CODEX_ACTIVE_WRITER_BEFORE_TURN' });
    input.onEvent({ type: 'native_turn_started', sessionId: nativeId, turnId: 'turn-' + index });
    const text = 'Reply ' + index;
    const createdAt = new Date().toISOString();
    nativeMessages.push({ role: 'user', text: input.prompt, createdAt }, { role: 'assistant', text, createdAt });
    return { text };
  }, undefined, catalog, options);
  const id = workspace.sendMessage({ id: null, text: 'Review the edit', lead }).activeConversationId;
  await finished(id);
  const chat = workspace.exportData({ id }).conversation;
  const cutoff = chat.messages.at(-1).id;
  workspace.sendMessage({ id, text: 'Second request' });
  await finished(id);
  const rejected = chat.runs.at(-1);
  assert.equal(rejected.providerErrorCode, 'CODEX_ACTIVE_WRITER_BEFORE_TURN');
  assert.equal(rejected.nativeSession.turnId, undefined);
  assert.equal(chat.nativeSessions.codex.lastMessageId, cutoff);
  workspace.editMessage({ id, messageId: chat.messages.at(-1).id, text: 'Revised second request' });
  await finished(id);
  assert.deepEqual(calls.map(call => call.nativeSession.id), [undefined, nativeId, nativeId]);
  assert.equal(calls[2].prompt, 'Revised second request');
  assert.equal(chat.nativeSessions.codex.id, nativeId);
  assert.equal(chat.runs.at(-1).nativeSession.turnId, 'turn-3');
  assert.equal(chat.messageVersions[0].editions[0].history.runs[0].id, rejected.id);
  const revised = chat.messages.find(message => message.text === 'Revised second request');
  workspace.selectMessageVersion({ id, messageId: revised.id, version: 1 });
  await workspace.syncNativeConversation({ id, providerId: 'codex' });
  assert.deepEqual(chat.messages.map(message => message.text), ['Review the edit', 'Reply 1', 'Second request']);
  await workspace.close();
});

test('reopening repairs a split Codex retry, its title and stored workspace context without discarding replies', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const original = '8399f039-e90f-4a87-8894-a4a5e9ed054b';
  const split = '4569f466-3638-41b4-9b42-e9c85bef8733';
  const options = { getNativePreferences: () => ({ nativeSessions: true }),
    providerImport: { linked: async () => ({ messages: [] }) } };
  const { workspace, finished } = await open(dataDir, async (input, index) => {
    input.onEvent({ type: 'native_session', sessionId: original, home: dataDir });
    return { text: 'Reply ' + index };
  }, undefined, catalog, options);
  const firstText = 'Do you think posting YouTube shorts has a lot of potential?';
  const id = workspace.sendMessage({ id: null, text: firstText, lead }).activeConversationId;
  await finished(id);
  assert.equal(workspace.exportData({ id }).conversation.title, 'Posting YouTube shorts');
  workspace.sendMessage({ id, text: 'What about a second topic?' });
  await finished(id);
  await workspace.close();

  const store = createSessionStore(dataDir);
  const data = store.load();
  const chat = data.conversations[0];
  const [, firstReply, secondMessage, secondReply] = chat.messages;
  const context = '# AGENTS.md instructions\n\n<INSTRUCTIONS>Workspace context.</INSTRUCTIONS>\n\n<environment_context>Fixture</environment_context>';
  const row = { id: 'context-one', role: 'user', text: context, createdAt: firstReply.createdAt, nativeSource: { providerId: 'codex', id: original } };
  chat.messages.splice(2, 0, row);
  chat.messages.push({ ...row, id: 'context-two', nativeSource: { providerId: 'codex', id: split } });
  chat.title = 'Do you think posting YouTube shorts has a';
  chat.runs[1].nativeSession.id = split;
  chat.nativeSessions.codex.id = split;
  chat.messageVersions = [{ id: 'failed-edition', after: row.id, editions: [{ messageId: 'failed-edition', history: {
    messages: [{ ...secondMessage, id: 'failed-edition', runId: 'failed-run' }],
    runs: [{ id: 'failed-run', status: 'failed', error: 'This Codex chat has an active writer.', model: lead, agents: [], events: [] }],
    nativeSessions: { codex: { id: original, lastMessageId: firstReply.id } },
  } }, { messageId: secondMessage.id }] }];
  store.save(data);

  const reopened = await open(dataDir, async () => ({ text: 'Done.' }), undefined, catalog, options);
  const repaired = reopened.workspace.exportData({ id }).conversation;
  assert.equal(repaired.title, 'Posting YouTube shorts');
  assert.equal(repaired.nativeSessions.codex.id, original);
  assert.deepEqual(repaired.runs.map(run => run.nativeSession.id), [original, split]);
  assert.equal(repaired.messageVersions[0].after, firstReply.id);
  assert.deepEqual(repaired.messages.map(message => message.text), [firstText, firstReply.text, secondMessage.text, secondReply.text]);
  reopened.workspace.sendMessage({ id, text: 'Please follow up.' });
  await reopened.finished(id);
  assert.equal(reopened.calls[0].nativeSession.id, original);
  assert.match(reopened.calls[0].nativeSession.instructions, /Reply 2/);
  assert.doesNotMatch(reopened.calls[0].nativeSession.instructions, /Workspace context/);
  await reopened.workspace.close();
});

test('worker-report forks exclude unfinished parent work and worker edits replay only earlier direct messages', { timeout: 5000 }, async t => {
  const synthesis = gate();
  const { workspace, calls, until, finished } = await open(tempDir(t), async ({ sessionInfo }) => {
    if (sessionInfo.phase === 'worker') return { text: 'Completed worker report.' };
    if (sessionInfo.phase === 'synthesis') return synthesis.promise;
    return { text: 'Worker reply ' + calls.length };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Original assignment', lead, workers: [worker], autoDelegate: false });
  const source = workspace.exportData({ id }).conversation;
  await until(() => source.runs[0].agents.some(agent => agent.id === worker.id && agent.status === 'completed'));
  const branchId = workspace.forkConversation({ id, agentId: worker.id, runId: source.runs[0].id }).activeConversationId;
  const branch = workspace.exportData({ id: branchId }).conversation;
  assert.equal(branch.runs.length, 0);
  const lane = branch.agentChats[0];
  assert.deepEqual(lane.messages.map(message => message.text), ['Original assignment', 'Completed worker report.']);
  assert.equal(lane.runs[0].inherited, true);
  assert.equal(lane.runs[0].status, 'completed');
  assert.equal(branch.branchOf.agentId, worker.id);
  synthesis.release({ text: 'Later synthesis.' });
  await finished(id);
  for (const text of ['Earlier direct prompt', 'Direct prompt to edit', 'Future direct prompt']) {
    workspace.sendAgentMessage({ id: branchId, agentId: worker.id, text });
    await until(() => lane.runs.at(-1).finishedAt);
  }
  const before = structuredClone(branch);
  const selected = lane.messages.find(message => message.text === 'Direct prompt to edit');
  const editedId = workspace.editMessage({ id: branchId, messageId: selected.id, agentId: worker.id, text: 'Changed worker prompt' }).activeConversationId;
  assert.equal(editedId, branchId);
  const edited = workspace.exportData({ id: editedId }).conversation;
  const editedLane = edited.agentChats[0];
  await until(() => editedLane.runs.at(-1).finishedAt);
  assert.deepEqual(editedLane.messages.slice(0, 4), before.agentChats[0].messages.slice(0, 4));
  assert.equal(editedLane.messages[4].text, 'Changed worker prompt');
  assert.equal(editedLane.runs.filter(run => run.inherited).length, 1);
  assert.equal(edited.runs.length, 0);
  assert.match(calls.at(-1).prompt, /Completed worker report/);
  assert.doesNotMatch(calls.at(-1).prompt, /Later synthesis|Future direct prompt|Direct prompt to edit/);
  assert.equal(calls.at(-1).sessionInfo.agentId, worker.id);
  const primaryEdition = workspace.selectMessageVersion({ id: branchId, messageId: editedLane.messages[4].id,
    agentId: worker.id, version: 1 }).conversations.find(chat => chat.id === branchId).agentChats[0];
  assert.deepEqual(primaryEdition.messages.map(item => item.text), before.agentChats[0].messages.map(item => item.text));
  const reply = lane.messages[3];
  const partialId = workspace.forkConversation({ id: branchId, messageId: reply.id, agentId: worker.id }).activeConversationId;
  const partial = workspace.exportData({ id: partialId }).conversation.agentChats[0];
  assert.deepEqual(partial.messages, lane.messages.slice(0, 4));
  await workspace.close();
});

test('the first public text publishes immediately and later chunks still batch', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const publishedText = [];
  const chunksSent = gate();
  const complete = gate();
  let afterFirst;
  let afterSecond;
  const providers = {
    list: async () => catalog,
    async run({ onEvent }) {
      onEvent({ type: 'text_delta', text: 'First' });
      afterFirst = publishedText.at(-1);
      onEvent({ type: 'text_delta', text: ' reply' });
      afterSecond = publishedText.at(-1);
      chunksSent.release();
      await complete.promise;
      return { text: 'First reply' };
    },
  };
  const workspace = createWorkspace({ dataDir, store: createSessionStore(dataDir), providers,
    orchestrator: createOrchestrator({ providers }), publish: state => {
      publishedText.push(state.conversations[0]?.runs.at(-1)?.agents.find(agent => agent.role === 'lead')?.text);
    } });
  await workspace.refreshProviders();
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Start a response', lead, autoDelegate: false });
  try {
    await chunksSent.promise;
    assert.equal(afterFirst, 'First');
    assert.equal(afterSecond, 'First');
  } finally {
    complete.release();
    await workspace.close();
  }
});

test('stream updates publish only changed chats and follow the full-state revision', { timeout: 5000 }, async t => {
  const started = gate();
  const complete = gate();
  const delivered = gate();
  const streams = [];
  const updates = [];
  const capture = state => updates.push(structuredClone(state));
  const { workspace } = await open(tempDir(t), async ({ onEvent }) => {
    streams.push(onEvent);
    if (streams.length === 2) started.release();
    await complete.promise;
    return { text: 'Complete reply' };
  }, undefined, catalog, {
    publish: capture,
    publishProviderState: () => {},
    publishConversationUpdates(update) {
      capture(update);
      if (update.streamUpdates?.some(patch => patch.agents.some(agent => agent.text === ' chunk'))) delivered.release();
    },
  });
  const untouched = workspace.createConversation().activeConversationId;
  const first = workspace.createConversation().activeConversationId;
  const second = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id: first, text: 'First run', lead, autoDelegate: false });
  workspace.sendMessage({ id: second, text: 'Second run', lead, autoDelegate: false });
  try {
    await started.promise;
    streams[0]({ type: 'text_delta', text: 'First' });
    const immediate = updates.at(-1);
    assert.equal(immediate.baseRevision, updates.at(-2).revision);
    assert.ok([...immediate.conversations, ...(immediate.streamUpdates ?? [])].some(chat => chat.id === first));
    assert.ok(!immediate.conversations.some(chat => chat.id === untouched));
    const previous = structuredClone(workspace.getState().conversations);
    streams[0]({ type: 'text_delta', text: ' chunk' });
    streams[1]({ type: 'status', text: 'Second run is still working' });
    await delivered.promise;
    const batch = updates.at(-1);
    assert.equal(batch.baseRevision, immediate.revision);
    assert.ok(batch.revision > batch.baseRevision);
    assert.deepEqual(batch.conversations, []);
    assert.deepEqual(batch.streamUpdates.map(chat => chat.id).sort(), [first, second].sort());
    assert.deepEqual(streamUpdates.apply(previous, batch.streamUpdates), workspace.getState().conversations);
    assert.equal(batch.hasActiveAccessTurns, true);
    workspace.createProject({ name: 'Publish project state' });
    assert.equal(updates.at(-1).baseRevision, undefined);
    assert.equal(updates.at(-1).conversations.length, 3);
  } finally {
    complete.release();
    await workspace.close();
  }
});

test('desktop queues save asynchronously and publish a compact update for the lead and a new agent lane', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const running = gate(), firstSave = gate(), allowSave = gate(), complete = gate();
  const updates = [];
  let commits = 0;
  const { workspace } = await open(dataDir, undefined, undefined, catalog, {
    store: { ...store, save(state) { commits++; store.save(state); }, async saveCheckpoint(state) {
      firstSave.release();
      await allowSave.promise;
      return store.saveCheckpoint(state);
    } },
    orchestrator: { async run({ onEvent }) {
      onEvent({ type: 'agent_upsert', agent: { ...worker, role: 'worker', status: 'running' } });
      running.release();
      await complete.promise;
      return { text: 'Finished' };
    } },
    publishConversationUpdates: update => updates.push(structuredClone(update)),
    publishProviderState() {},
  });
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id, lead, workers: [worker], autoDelegate: false });
    workspace.sendMessage({ id, text: 'First turn' });
    await running.promise;
    workspace.selectConversation({ id }, { compact: true });
    const baseline = structuredClone(workspace.getState().conversations);
    const previousCommits = commits;
    updates.length = 0;
    const main = workspace.sendMessage({ id, text: 'For the lead', followUpMode: 'queue' }, null, null, { saveAsync: true });
    const agent = workspace.sendAgentMessage({ id, agentId: worker.id, text: 'For the agent', followUpMode: 'queue' },
      null, null, { saveAsync: true });
    await firstSave.promise;
    assert.equal(commits, previousCommits);
    assert.ok(updates.every(update => !update.queues?.length));
    allowSave.release();
    for (const result of await Promise.all([main, agent])) assert.deepEqual(result, { followUpResult: { mode: 'queue' } });
    const queued = updates.filter(update => update.queues?.length);
    assert.ok(queued.every(update => update.conversations.length === 0));
    const merged = queued.reduce((chats, update) => streamUpdates.applyQueues(chats, update.queues), baseline);
    assert.deepEqual(merged[0].queuedMessages.map(entry => entry.text), ['For the lead']);
    assert.deepEqual(merged[0].agentChats[0].queuedMessages.map(entry => entry.text), ['For the agent']);
    assert.equal(merged[0].runs, baseline[0].runs);
    assert.equal(store.load().conversations[0].agentChats[0].queuedMessages[0].text, 'For the agent');
  } finally {
    allowSave.release();
    complete.release();
    await workspace.close();
  }
});

test('a finishing turn waits for a pending desktop queue save before starting the follow-up', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const started = gate(), complete = gate(), saving = gate(), allowSave = gate(), followUpStarted = gate();
  const { workspace, calls } = await open(dataDir, async (_input, index) => {
    if (index === 1) {
      started.release();
      await complete.promise;
    } else followUpStarted.release();
    return { text: 'Finished' };
  }, undefined, catalog, {
    store: { ...store, async saveCheckpoint(state) {
      saving.release();
      await allowSave.promise;
      return store.saveCheckpoint(state);
    } },
  });
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.sendMessage({ id, lead, text: 'First turn' });
    await started.promise;
    const queue = workspace.sendMessage({ id, text: 'Next turn', followUpMode: 'queue' }, null, null, { saveAsync: true });
    await saving.promise;
    complete.release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(workspace.getState().conversations[0].runs[0].status, 'completed');
    assert.equal(calls.length, 1);
    allowSave.release();
    await queue;
    await followUpStarted.promise;
    assert.equal(calls.length, 2);
    assert.equal(workspace.getState().conversations[0].queuedMessages.length, 0);
  } finally {
    allowSave.release();
    complete.release();
    await workspace.close();
  }
});

test('streaming a long worker chat transfers only its changed tail and preserves history', async t => {
  const dataDir = tempDir(t);
  const complete = gate();
  const updates = [];
  let emit;
  const { workspace } = await open(dataDir, undefined, undefined, catalog, {
    store: { load: createSessionStore(dataDir).load, save() {} },
    orchestrator: { async run({ onEvent }) {
      emit = onEvent;
      onEvent({ type: 'agent_upsert', agent: { ...worker, role: 'worker', status: 'running' } });
      await complete.promise;
      return { text: 'Finished' };
    } },
    publishConversationUpdates: update => updates.push(structuredClone(update)),
    publishProviderState() {},
  });
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id, workers: [worker] });
    workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Inspect the status.' });
    for (let index = 0; index < 3500; index++) {
      emit({ type: 'agent_event', agentId: worker.id, event: { type: 'status', text: String(index).padEnd(1280, '.') } });
    }
    const chunk = text => emit({ type: 'text_delta', agentId: worker.id, text });
    chunk('First');
    const base = structuredClone(workspace.getState().conversations);
    chunk(' more');
    chunk(' words');
    const update = workspace.selectConversation({ id: null }, { compact: true });
    const [patch] = update.streamUpdates;
    assert.deepEqual(update.conversations, []);
    assert.equal(patch.laneId, worker.id);
    assert.equal(patch.events.length, 1);
    assert.equal(patch.events[0].text, 'First more words');
    assert.equal(patch.agents[0].text, ' more words');
    const { serialize } = require('node:v8');
    const fullSize = serialize({ ...update, conversations: workspace.getState().conversations, streamUpdates: undefined }).length;
    const tailSize = serialize(update).length;
    assert.ok(fullSize > 4_500_000);
    assert.ok(tailSize < 1024);
    t.diagnostic('Synthetic worker conversation: ' + fullSize + ' bytes with history, ' + tailSize + ' bytes for the stream update.');
    const merged = streamUpdates.apply(base, update.streamUpdates);
    assert.deepEqual(merged, workspace.getState().conversations);
    assert.equal(merged[0].messages, base[0].messages);
    assert.equal(merged[0].agentChats[0].runs[0].events[1], base[0].agentChats[0].runs[0].events[1]);
    const previousEvents = base[0].agentChats[0].runs[0].events;
    const newEvents = merged[0].agentChats[0].runs[0].events;
    assert.deepEqual(streamUpdates.eventTailFor(newEvents), { previous: previousEvents, from: patch.eventsFrom });
    assert.equal(base[0].agentChats[0].runs[0].agents[0].text, 'First');
    assert.equal(streamUpdates.apply(base, [{ ...patch, laneId: 'missing' }]), null);
    assert.equal(streamUpdates.apply(merged, update.streamUpdates), null);
    assert.equal(streamUpdates.apply(base, [{ ...patch, eventsFrom: patch.eventsFrom + 10 }]), null);
    chunk(' more');
    emit({ type: 'agent_upsert', agent: { ...worker, role: 'worker', status: 'completed' } });
    workspace.selectConversation({ id }, { compact: true });
    const statusUpdate = updates.at(-1);
    assert.deepEqual(statusUpdate.conversations, []);
    assert.equal(statusUpdate.streamUpdates[0].agents[0].fields.status, 'completed');
    assert.deepEqual(streamUpdates.apply(merged, statusUpdate.streamUpdates), workspace.getState().conversations);
  } finally {
    complete.release();
    await workspace.close();
  }
});

test('parallel workers and their results reach an active chat through stream updates', async t => {
  const complete = gate();
  const updates = [];
  let emit;
  const { workspace } = await open(tempDir(t), undefined, undefined, catalog, {
    orchestrator: { async run({ onEvent }) {
      emit = onEvent;
      await complete.promise;
      return { text: 'Lead finished' };
    } },
    publishConversationUpdates: update => updates.push(structuredClone(update)),
    publishProviderState() {},
  });
  const current = () => structuredClone(workspace.getState().conversations);
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.sendMessage({ id, text: 'Delegate three reviews.', lead, autoDelegate: false });
    const base = current();
    const agents = ['Visual review', 'Town detail', 'Creek detail'].map((label, index) =>
      ({ ...lead, id: 'worker-' + index, label, role: 'worker' }));
    for (const agent of agents) {
      emit({ type: 'agent_upsert', agent: { ...agent, status: 'queued' } });
      emit({ type: 'agent_upsert', agent: { ...agent, status: 'running' } });
      emit({ type: 'agent_event', agentId: agent.id, event: { type: 'provider_call_started', provider: agent.provider } });
    }
    const startUpdate = workspace.selectConversation({ id: null }, { compact: true });
    assert.deepEqual(startUpdate.conversations, []);
    const active = streamUpdates.apply(base, startUpdate.streamUpdates);
    assert.deepEqual(active, current());
    assert.deepEqual(active[0].runs[0].agents.filter(agent => agent.role === 'worker').map(agent => agent.status),
      ['running', 'running', 'running']);

    const [first] = agents;
    emit({ type: 'text_delta', agentId: first.id, text: 'Review result' });
    const withReport = streamUpdates.apply(active, updates.at(-1).streamUpdates);
    emit({ type: 'agent_event', agentId: first.id, event: { type: 'provider_call_finished', usage: { inputTokens: 20 } } });
    emit({ type: 'agent_upsert', agent: { ...first, status: 'completed', text: 'Review result' } });
    const finishUpdate = workspace.selectConversation({ id }, { compact: true });
    assert.deepEqual(finishUpdate.conversations, []);
    const finished = streamUpdates.apply(withReport, finishUpdate.streamUpdates);
    assert.deepEqual(finished, current());
    assert.equal(finished[0].runs[0].status, 'running');
    assert.equal(finished[0].runs[0].agents.find(agent => agent.id === first.id).status, 'completed');
    assert.equal(finished[0].runs[0].usage.inputTokens, 20);
  } finally {
    complete.release();
    await workspace.close();
  }
});

test('automatic tool approvals stream their audit entries without synchronously saving chat history', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const start = gate(), approvalsRecorded = gate(), finish = gate();
  let commits = 0;
  const { workspace } = await open(dataDir, async input => {
    await start.promise;
    for (let index = 0; index < 6; index++) {
      const details = 'Read example ' + index;
      assert.equal(await input.approveAction({ kind: 'command', title: 'Read a file', details, cwd: input.cwd }), true);
    }
    approvalsRecorded.release();
    await finish.promise;
    return { text: 'Reviewed the files.' };
  }, undefined, catalog, {
    store: { ...store, save(state) { commits++; store.save(state); } },
    publishConversationUpdates() {},
    publishProviderState() {},
  });
  try {
    workspace.updateAccessSettings({ accessMode: 'full' });
    const id = workspace.createConversation().activeConversationId;
    workspace.sendMessage({ id, text: 'Review the example files.', lead, autoDelegate: false });
    workspace.selectConversation({ id: null }, { compact: true });
    const base = structuredClone(workspace.getState().conversations);
    const commitsBeforeTools = commits;
    start.release();
    await approvalsRecorded.promise;
    const update = workspace.selectConversation({ id }, { compact: true });
    const conversations = streamUpdates.apply(base, update.streamUpdates);
    assert.equal(commits, commitsBeforeTools);
    assert.deepEqual(update.conversations, []);
    assert.deepEqual(update.pendingApprovals, []);
    assert.deepEqual(conversations, workspace.getState().conversations);
    const run = conversations[0].runs[0];
    assert.equal(run.approvals.length, 6);
    assert.ok(run.approvals.every(approval => approval.status === 'approved' && approval.decidedBy === 'policy'));
    assert.equal(run.agents.find(agent => agent.id === 'lead').events.filter(event => event.type === 'action_approval').length, 6);
  } finally {
    finish.release();
    await workspace.close();
  }
  assert.equal(store.load().conversations[0].runs[0].approvals.length, 6);
});

test('switching chats publishes selection and read markers without serializing the workspace', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const save = store.save;
  const updates = [];
  const workspace = createWorkspace({ dataDir, store, publishConversationUpdates: update => updates.push(structuredClone(update)) });
  const map = workspace.createConversation().activeConversationId;
  const towing = workspace.createConversation().activeConversationId;
  workspace.markConversationUnread({ id: map });
  store.save = () => { throw new Error('Selection should avoid a synchronous workspace save'); };
  try {
    const selected = workspace.selectConversation({ id: map, markRead: true }, { compact: true });
    assert.equal(selected.activeConversationId, map);
    assert.deepEqual(selected.conversations, []);
    assert.deepEqual(selected.reads.map(read => read.id), [map]);
    assert.equal(selected.revision, selected.baseRevision + 1);
    assert.deepEqual(updates.at(-1), selected);
    assert.equal(workspace.getState().conversations.find(chat => chat.id === map).markedUnread, undefined);
    assert.equal(workspace.selectConversation({ id: towing }, { compact: true }).baseRevision, selected.revision);
    assert.equal(workspace.selectConversation({ id: null }, { compact: true }).activeConversationId, null);
    assert.equal(workspace.selectConversation({ id: map }, { compact: true }).activeConversationId, map);
  } finally {
    store.save = save;
    await workspace.close();
  }
  assert.equal(store.load().activeConversationId, map);
  assert.equal(store.load().conversations.find(chat => chat.id === map).markedUnread, undefined);
});

test('sending and queueing only publish changes to the target chat after saving', async t => {
  const dir = tempDir(t);
  const store = createSessionStore(dir);
  const release = gate();
  const updates = [];
  const { workspace } = await open(dir, async () => {
    await release.promise;
    return { text: 'Done' };
  }, undefined, catalog, { store, publishConversationUpdates: update => updates.push(structuredClone(update)) });
  try {
    const existing = workspace.createConversation().activeConversationId;
    workspace.createConversation();
    workspace.sendMessage({ id: existing, text: 'Start here', lead, autoDelegate: false });
    assert.deepEqual(updates.at(-1).conversations.map(chat => chat.id), [existing]);
    assert.equal(store.load().conversations.find(chat => chat.id === existing).messages.at(-1).text, 'Start here');
    const queued = workspace.sendMessage({ id: existing, text: 'Next', followUpMode: 'queue' });
    assert.equal(queued.followUpResult.mode, 'queue');
    assert.deepEqual(updates.at(-1).conversations.map(chat => chat.id), [existing]);
    assert.equal(store.load().conversations.find(chat => chat.id === existing).queuedMessages[0].text, 'Next');

    workspace.selectConversation({ id: null }, { compact: true });
    const created = workspace.sendMessage({ id: null, text: 'New chat', lead, autoDelegate: false }).activeConversationId;
    const update = updates.at(-1);
    assert.deepEqual(update.addedConversationIds, [created]);
    assert.equal(update.activeConversationId, created);
    assert.deepEqual(update.conversations.map(chat => chat.id), [created]);
    assert.equal(store.load().conversations.find(chat => chat.id === created).messages.at(-1).text, 'New chat');
  } finally {
    release.release();
    await workspace.close();
  }
});

test('phone messages use the chosen lead in text-only mode and revocation stops an active reply', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const secondStarted = gate();
  let callsMade = 0;
  const { workspace, calls } = await open(dataDir, async () => {
    if (++callsMade === 1) return { text: 'Reply from the selected lead.' };
    secondStarted.release();
    return new Promise(() => {});
  });
  const id = workspace.createConversation().activeConversationId;
  const selected = { provider: 'claude', model: 'default', reasoningMode: 'medium' };
  workspace.updateAccessSettings({ accessMode: 'full' });
  workspace.updateSettings({ id, autoDelegate: true, lead: selected, workers: [worker] });
  const { conversation: chat } = workspace.exportData({ id });
  chat.messages.push({ id: 'older-prompt', role: 'user', text: 'Earlier context for the phone.' });
  assert.throws(() => workspace.sendRemoteText({ id, text: 'Keep going', active: () => false }), /Remote Control is off/);
  const { finished } = workspace.sendRemoteText({ id, text: 'Keep going from my phone', active: () => true });
  await finished;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, selected.provider);
  assert.equal(calls[0].reasoningMode, 'medium');
  assert.equal(calls[0].toolsDisabled, true);
  assert.equal(calls[0].approveAction, undefined);
  assert.equal(calls[0].cwd, path.join(dataDir, 'provider-workspace'));
  assert.match(calls[0].prompt, /Earlier context for the phone/);
  assert.equal(chat.messages.at(-2).participant.name, 'Phone');
  assert.equal(chat.messages.at(-1).text, 'Reply from the selected lead.');
  const phone = new AbortController();
  const pending = workspace.sendRemoteText({ id, text: 'One more request', active: () => true, signal: phone.signal });
  await secondStarted.promise;
  assert.equal(workspace.sendRemoteText({ id, text: 'Queued request', active: () => true }).followUpResult.mode, 'queue');
  phone.abort();
  await pending.finished;
  assert.equal(chat.runs.at(-1).id, pending.runId);
  assert.equal(chat.runs.at(-1).status, 'cancelled');
  assert.equal(calls.at(-1).signal.aborted, true);
  assert.equal(chat.queuedMessages[0].text, 'Queued request');
  assert.match(chat.queuePaused, /turn was stopped/);
  workspace.archiveConversation({ id, archived: true });
  assert.throws(() => workspace.sendRemoteText({ id, text: 'After archive', active: () => true }), /Remote Control is off/);
  await workspace.close();
});

test('remote attachments reach the provider on both immediate and queued turns with desktop permissions', async t => {
  const dataDir = tempDir(t);
  const first = gate(), finish = gate();
  const { workspace, calls, until } = await open(dataDir, async (input, index) => {
    if (index === 1) { first.release(); await finish.promise; }
    return { text: 'Reviewed.' };
  });
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id, lead, autoDelegate: false });
    workspace.updateAccessSettings({ accessMode: 'ask' });
    const access = { id, active: () => true, desktopSignal: new AbortController().signal, allowDesktopActions: () => true };
    const file = { id: 'photo', name: 'photo.png', mime: 'image/png', size: 10 };
    const turn = workspace.sendRemoteText({ ...access, text: '', attachments: [file] });
    await first.promise;
    const next = { ...file, id: 'other' };
    workspace.sendRemoteText({ ...access, text: 'Compare', attachments: [next] });
    finish.release();
    await turn.finished;
    await until(() => calls.length === 2 && workspace.getState().conversations[0].runs[1]?.finishedAt);
    for (const [i, expected] of [file, next].entries()) {
      assert.ok(calls[i].attachments.some(item => item.id === expected.id && item.current));
      assert.equal(calls[i].accessMode, 'ask');
      assert.equal(calls[i].toolsDisabled, false);
      assert.equal(calls[i].sessionInfo.desktopAllowed, true);
    }
  } finally { finish.release(); await workspace.close(); }
});

test('phone desktop-action grants restore project tools and isolate and revoke a privileged turn', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const folder = path.join(dataDir, 'Studio project');
  fs.mkdirSync(folder);
  const started = gate();
  const grant = new AbortController();
  const { workspace, calls } = await open(dataDir, async (_input, call) => {
    if (call !== 1) return { text: 'Text-only follow-up.' };
    started.release();
    return new Promise(() => {});
  });
  try {
    const projectId = workspace.createProject({ name: 'Studio project', folder }).projects[0].id;
    const id = workspace.createConversation({ projectId }).activeConversationId;
    workspace.updateSettings({ id, lead, autoDelegate: false });
    workspace.updateAccessSettings({ accessMode: 'ask' });
    const restricted = { id, active: () => true };
    const trusted = { ...restricted, allowDesktopActions: () => !grant.signal.aborted, desktopSignal: grant.signal };
    const turn = workspace.sendRemoteText({ ...trusted, text: 'Inspect the open Studio project' });
    await started.promise;
    assert.equal(calls[0].cwd, folder);
    assert.equal(calls[0].toolsDisabled, false);
    assert.equal(calls[0].sessionInfo.desktopAllowed, true);
    assert.equal(calls[0].accessMode, 'ask');
    assert.equal(typeof calls[0].approveAction, 'function');
    assert.deepEqual(workspace.remoteLeadControls(restricted), {});
    assert.equal(workspace.remoteLeadControls(trusted).canStop, true);
    assert.throws(() => workspace.stopRemoteText({ ...restricted, runId: turn.runId }), /unavailable/);

    grant.abort();
    await turn.finished;
    assert.equal(calls[0].signal.aborted, true);
    const { conversation } = workspace.exportData({ id });
    assert.equal(conversation.runs.at(-1).status, 'cancelled');
    assert.equal(conversation.messages[0].participant.name, 'Phone');
    const next = workspace.sendRemoteText({ ...trusted, text: 'Retry from the phone' });
    await next.finished;
    assert.equal(calls[1].cwd, path.join(dataDir, 'provider-workspace'));
    assert.equal(calls[1].toolsDisabled, true);
  } finally {
    grant.abort();
    await workspace.close();
  }
});

test('a phone grant added mid-turn queues tool-enabled instructions for a fresh turn', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const started = gate();
  const release = gate();
  const grant = new AbortController();
  let steered = false;
  const { workspace, calls, until } = await open(dataDir, async (input, count) => {
    if (count === 1) {
      input.registerNativeSteer(() => { steered = true; return true; });
      started.release();
      await release.promise;
    }
    return { text: 'Reply' };
  });
  try {
    const projectId = workspace.createProject({ name: 'Project', folder: dataDir }).projects[0].id;
    const id = workspace.createConversation({ projectId }).activeConversationId;
    workspace.updateSettings({ id, lead, autoDelegate: false });
    const access = { id, active: () => true };
    const first = workspace.sendRemoteText({ ...access, text: 'Start text-only' });
    await started.promise;
    assert.equal(workspace.remoteTurnAccess(id).chatOnlyTurn, true);
    assert.equal(calls[0].toolsDisabled, true);

    const trusted = { ...access, desktopSignal: grant.signal, allowDesktopActions: () => !grant.signal.aborted };
    assert.deepEqual(workspace.remoteLeadControls(trusted), { canStop: true, stopRunId: first.runId });
    const followUp = workspace.sendRemoteText({ ...trusted, followUpMode: 'steer', text: 'Update my project' });
    assert.equal(followUp.followUpResult.mode, 'queue');
    release.release();
    await first.finished;
    await until(() => workspace.exportData({ id }).conversation.runs.at(-1).status === 'completed' && calls.length === 2);
    assert.equal(steered, false);
    assert.equal(calls[1].cwd, dataDir);
    assert.equal(calls[1].toolsDisabled, false);
  } finally {
    release.release();
    await workspace.close();
  }
});

test('workspace phone first sends create a chat in the selected project', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const { workspace, calls } = await open(dataDir, async () => ({ text: 'Phone reply.' }), undefined, [catalog[0]]);
  try {
    const projectId = workspace.createProject({ name: 'Phone project', folder: dataDir }).projects[0].id;
    const previousChatId = workspace.createConversation().activeConversationId;
    const accessFor = () => ({ active: () => true });
    const text = 'Start a chat from my phone';
    assert.throws(() => workspace.createRemoteChat({ projectId: 'missing', text, accessFor }), /could not be found/);
    assert.throws(() => workspace.createRemoteChat({ projectId, text, accessFor: () => ({ active: () => false }) }), /Remote Control is off/);
    assert.equal(workspace.getState().activeConversationId, previousChatId);
    assert.equal(workspace.getState().conversations.length, 1);

    const { id, finished } = workspace.createRemoteChat({ projectId, text, accessFor });
    await finished;
    const state = workspace.getState();
    assert.equal(state.activeConversationId, id);
    assert.equal(state.conversations.length, 2);
    const chat = state.conversations.find(item => item.id === id);
    assert.equal(chat.projectId, projectId);
    assert.equal(chat.settings.lead.provider, 'claude');
    assert.equal(chat.messages[0].text, text);
    assert.equal(chat.messages[0].participant.name, 'Phone');
    assert.equal(chat.messages[1].text, 'Phone reply.');
    assert.equal(calls[0].cwd, path.join(dataDir, 'provider-workspace'));
    assert.equal(calls[0].toolsDisabled, true);
  } finally {
    await workspace.close();
  }
});

test('phone messages to a sub-agent stay in its lane and revoke queued work', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const started = gate();
  const { workspace, calls } = await open(dataDir, async () => {
    started.release();
    return new Promise(() => {});
  });
  const phone = new AbortController();
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id, lead, workers: [worker] });
    workspace.updateAccessSettings({ accessMode: 'full' });
    const access = { active: () => !phone.signal.aborted, signal: phone.signal };
    assert.equal(workspace.canSendRemoteAgentText({ id, agentId: 'unknown' }), false);
    assert.equal(workspace.canSendRemoteAgentText({ id, agentId: worker.id }), true);
    const selected = { id, agentId: worker.id, ...access };
    const pending = workspace.sendRemoteAgentText({ ...selected, text: 'Check the agent lane' });
    await started.promise;
    assert.equal(calls[0].provider, worker.provider);
    assert.equal(calls[0].toolsDisabled, true);
    assert.equal(calls[0].cwd, path.join(dataDir, 'provider-workspace'));
    const queued = workspace.sendRemoteAgentText({ ...selected, text: 'Follow up from my phone' });
    assert.equal(queued.followUpResult.mode, 'queue');
    phone.abort();
    await pending.finished;
    const chat = workspace.getState().conversations.find(item => item.id === id);
    assert.equal(chat.messages.length, 0);
    const [lane] = chat.agentChats;
    assert.equal(lane.messages[0].participant.name, 'Phone');
    assert.equal(lane.runs[0].status, 'cancelled');
    assert.equal(lane.queuedMessages[0].text, 'Follow up from my phone');
    assert.equal(calls.length, 1);
  } finally {
    phone.abort();
    await workspace.close();
  }
});

test('phone model selection persists only on the chosen chat and leaves its running turn alone', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const resume = gate();
  const modelCatalog = [...catalog, { id: 'hosted', installed: true, authenticated: true,
    models: [{ id: 'model-1', reasoningModes: [{ id: 'high' }], serviceTiers: [{ id: 'priority' }, { id: 'fast' }] },
      { id: 'premium', creditOnly: true }] }];
  const { workspace, calls } = await open(dataDir, async () => {
    await resume.promise;
    return { text: 'Phone model reply.' };
  }, undefined, modelCatalog);
  const id = workspace.createConversation().activeConversationId;
  const otherId = workspace.createConversation().activeConversationId;
  const access = { id, active: () => true };
  const choice = { provider: 'hosted', model: 'model-1', reasoningMode: 'high' };
  const currentLead = (instance, chatId) => instance.getState().conversations.find(chat => chat.id === chatId).settings.lead;
  const otherLead = currentLead(workspace, otherId);
  try {
    assert.throws(() => workspace.setRemoteLeadModel({ id, selection: choice, active: () => false }), /Remote Control is off/);
    assert.throws(() => workspace.setRemoteLeadModel({ ...access, selection: { provider: 'hosted', model: 'premium' } }), /available/);
    const fast = { ...choice, serviceTier: 'fast' };
    assert.deepEqual(workspace.setRemoteLeadModel({ ...access, selection: fast }), fast);
    assert.deepEqual(workspace.setRemoteLeadModel({ ...access, selection: choice }), fast);
    const priority = { ...choice, serviceTier: 'priority' };
    assert.deepEqual(workspace.setRemoteLeadModel({ ...access, selection: priority }), priority);
    assert.deepEqual(workspace.setRemoteLeadModel({ ...access, selection: { ...choice, serviceTier: '' } }), choice);
    const running = workspace.sendRemoteText({ ...access, text: 'Try the chosen model' });
    assert.throws(() => workspace.setRemoteLeadModel({ ...access, selection: lead }), /current turn/);
    resume.release();
    await running.finished;
    assert.equal(calls[0].provider, 'hosted');
    assert.equal(calls[0].reasoningMode, 'high');
    assert.equal(calls[0].toolsDisabled, true);
    assert.deepEqual(currentLead(workspace, otherId), otherLead);
  } finally {
    resume.release();
    await workspace.close();
  }
  const { workspace: reopened } = await open(dataDir, undefined, undefined, modelCatalog);
  try {
    assert.deepEqual(currentLead(reopened, id), choice);
    assert.deepEqual(currentLead(reopened, otherId), otherLead);
  } finally { await reopened.close(); }
});

test('a configured sub-agent can switch providers and reasoning without losing its chat or changing the lead', async t => {
  const models = structuredClone(catalog);
  models[1].models.push({ id: 'new', label: 'New model', reasoningModes: [{ id: 'high' }] });
  const { workspace, calls, until } = await open(tempDir(t), async () => ({ text: 'Previous findings' }), undefined, models);
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id, lead, workers: [worker] });
    const change = { id: worker.id, provider: 'codex', model: 'new', reasoningMode: 'high' };
    const chat = workspace.exportData({ id }).conversation;
    const send = async (text, count) => {
      workspace.sendAgentMessage({ id, agentId: worker.id, text });
      await until(() => chat.agentChats[0].runs[count - 1]?.finishedAt);
    };
    await send('Check the introduction', 1);
    assert.throws(() => workspace.updateSettings({ id, workerModel: { ...change, reasoningMode: 'low' } }), /reasoning mode/);
    workspace.updateSettings({ id, workerModel: change });
    await send('Continue', 2);
    assert.deepEqual(chat.settings.lead, lead);
    assert.deepEqual(chat.settings.workers[0], { ...worker, ...change });
    assert.equal(chat.agentChats.length, 1);
    assert.equal(chat.agentChats[0].runs[0].model.provider, 'claude');
    assert.equal(calls.at(-1).model, 'new');
    assert.equal(calls.at(-1).reasoningMode, 'high');
    assert.match(calls.at(-1).prompt, /Previous findings/);
  } finally { await workspace.close(); }
});

test('a delegated worker uses its saved speed for direct follow-ups after reopening', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const modelCatalog = structuredClone(catalog);
  modelCatalog.find(provider => provider.id === 'codex').models[0].serviceTiers = [{ id: 'priority', label: 'Fast' }];
  const delegated = { ...lead, label: 'Editor', instructions: 'Check clarity.' };
  const adapter = async ({ sessionInfo }) => ({ text: sessionInfo.phase === 'planning'
    ? JSON.stringify({ agents: [delegated] }) : 'The wording is clear.' });
  const first = await open(dataDir, adapter, undefined, modelCatalog);
  const id = first.workspace.createConversation().activeConversationId;
  first.workspace.sendMessage({ id, text: 'Ask a sub-agent to review this introduction.', lead, autoDelegate: true });
  await first.finished(id);
  const { id: agentId } = first.workspace.exportData({ id }).conversation.runs[0].agents.find(agent => agent.role === 'worker');
  const speed = serviceTier => ({ id, workerSpeed: { id: agentId, serviceTier } });
  assert.throws(() => first.workspace.updateSettings(speed('ultrafast')), /speed supported/);
  first.workspace.updateSettings(speed('priority'));
  await first.workspace.close();

  const { workspace, calls, until } = await open(dataDir, adapter, undefined, modelCatalog);
  assert.deepEqual(workspace.exportData({ id }).conversation.settings.workers, []);
  workspace.sendAgentMessage({ id, agentId, text: 'Please check the title too.' });
  await until(state => state.conversations.find(chat => chat.id === id).agentChats[0].runs[0].finishedAt);
  assert.equal(calls.at(-1).serviceTier, 'priority');
  workspace.updateSettings(speed(''));
  workspace.sendAgentMessage({ id, agentId, text: 'Check again at standard speed.' });
  await until(state => state.conversations.find(chat => chat.id === id).agentChats[0].runs[1].finishedAt);
  assert.equal(calls.at(-1).serviceTier, undefined);
  workspace.updateSettings({ id, workerModel: { id: agentId, provider: 'claude', model: 'default', reasoningMode: 'medium' } });
  await workspace.close();
  const reopened = await open(dataDir, adapter, undefined, modelCatalog);
  try {
    reopened.workspace.sendAgentMessage({ id, agentId, text: 'Continue checking the title.' });
    await reopened.until(state => state.conversations[0].agentChats[0].runs[2]?.finishedAt);
    assert.equal(reopened.calls[0].provider, 'claude');
    assert.equal(reopened.calls[0].reasoningMode, 'medium');
    assert.equal(reopened.calls[0].serviceTier, undefined);
    assert.match(reopened.calls[0].prompt, /Check again at standard speed/);
    assert.deepEqual(reopened.workspace.exportData({ id }).conversation.settings.workers, []);
  } finally { await reopened.workspace.close(); }
});

test('direct worker chats have isolated histories and retain parent work, reasoning events and archive identities', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const blockMain = gate();
  const blockWorker = gate();
  const workerStarted = gate();
  let directTurns = 0;
  const { workspace, calls, finished, until } = await open(dataDir, async ({ sessionInfo, onEvent }) => {
    switch (sessionInfo.phase) {
      case 'planning': return { text: JSON.stringify({ title: 'Trail condition review', agents: [{ ...worker, id: undefined }] }) };
      case 'worker': return { text: 'The north trail is clear.' };
      case 'synthesis': return { text: 'Trail survey complete.' };
      case 'direct': return blockMain.promise;
      case 'agent_chat':
        if (++directTurns === 1) {
          onEvent({ type: 'reasoning_status', status: 'started' });
          onEvent({ type: 'reasoning_delta', text: 'Checking ' });
          onEvent({ type: 'reasoning_delta', text: 'the trail.' });
          onEvent({ type: 'text_delta', text: 'North trail.' });
          workerStarted.release();
          await blockWorker.promise;
          return { text: 'North trail.' };
        }
        return { text: 'Follow-up response.' };
      default: throw new Error('Unexpected provider call');
    }
  });
  const id = workspace.createConversation().activeConversationId;
  const chat = workspace.exportData({ id }).conversation;
  workspace.sendMessage({ id, text: 'Please ask a sub-agent to report trail conditions.', lead, autoDelegate: true });
  await finished(id);
  assert.equal(chat.title, 'Trail condition review');
  const agentId = chat.runs[0].agents.find(agent => agent.role === 'worker').id;
  assert.throws(() => workspace.sendAgentMessage({ id, agentId: 'unknown', text: 'Hello' }), /could not be found/);
  workspace.sendMessage({ id, text: 'Unrelated pending task', lead, autoDelegate: false });
  workspace.sendAgentMessage({ id, agentId, text: 'Which trail?' });
  await workerStarted.promise;
  const lane = chat.agentChats[0];
  assert.equal(lane.runs[0].status, 'running');
  assert.equal(chat.runs[1].status, 'running');
  assert.throws(() => workspace.sendAgentMessage({ id, agentId, text: 'Duplicate' }), /running turn/);
  const call = calls.find(item => item.sessionInfo.phase === 'agent_chat');
  assert.equal(call.provider, worker.provider);
  assert.equal(call.sessionInfo.conversationId, id);
  assert.equal(call.sessionInfo.agentId, agentId);
  assert.equal(call.sessionInfo.runId, lane.runs[0].id);
  assert.match(call.prompt, /The north trail is clear/);
  assert.match(call.prompt, /Check clarity/);
  assert.doesNotMatch(call.prompt, /Unrelated pending task/);
  workspace.cancelRun({ id, runId: chat.runs[1].id });
  await finished(id);
  assert.equal(chat.runs[1].status, 'cancelled');
  assert.equal(call.signal.aborted, false);
  blockWorker.release();
  await until(() => lane.runs[0].finishedAt);
  const run = lane.runs[0];
  assert.deepEqual(run.events.filter(event => event.type === 'reasoning_delta').map(event => event.text), ['Checking the trail.']);
  assert.equal(run.agents[0].text, 'North trail.');
  assert.equal(run.agents[0].id, agentId);
  assert.deepEqual(lane.messages.map(item => item.text), ['Which trail?', 'North trail.']);
  assert.equal(chat.messages.length, 3);
  workspace.sendAgentMessage({ id, agentId, text: 'Give a detail.' });
  await until(() => lane.runs[1]?.finishedAt);
  assert.match(calls.at(-1).prompt, /Which trail\?/);
  assert.match(calls.at(-1).prompt, /North trail\./);
  assert.equal(calls.filter(item => item.sessionInfo.agentId === agentId && item.sessionInfo.phase === 'agent_chat').length, 2);
  await workspace.close();
  const reopened = await open(dataDir);
  assert.deepEqual(reopened.workspace.exportData({ id }).conversation.agentChats, JSON.parse(JSON.stringify(chat.agentChats)));
  await reopened.workspace.close();
});

test('agent turns cancel individually and recover from an interrupted checkpoint', { timeout: 5000 }, async t => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  const checkpointDir = path.join(root, 'checkpoint');
  const { workspace, calls, until } = await open(dataDir, ({ onEvent }) => {
    onEvent({ type: 'text_delta', text: 'Partial' });
    return new Promise(() => {});
  });
  const id = workspace.createConversation().activeConversationId;
  const other = { ...worker, id: 'second-worker' };
  workspace.updateSettings({ id, workers: [worker, other] });
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'First request' });
  workspace.sendAgentMessage({ id, agentId: other.id, text: 'Second request' });
  const chat = workspace.exportData({ id }).conversation;
  await until(() => chat.agentChats.every(lane => lane.runs[0].agents[0]?.text === 'Partial'));
  const first = chat.agentChats[0].runs[0];
  workspace.cancelRun({ id, runId: first.id });
  await until(() => first.finishedAt);
  assert.equal(first.status, 'cancelled');
  assert.equal(calls[1].signal.aborted, false);
  fs.mkdirSync(checkpointDir);
  fs.copyFileSync(path.join(dataDir, 'sessions.json'), path.join(checkpointDir, 'sessions.json'));
  await workspace.close();
  for (const dir of [dataDir, checkpointDir]) {
    const reopened = await open(dir);
    const restored = reopened.workspace.exportData({ id }).conversation;
    assert.equal(restored.runs.length, 0);
    assert.equal(restored.messages.length, 0);
    assert.deepEqual(restored.agentChats.map(lane => lane.runs[0].status), ['cancelled', 'cancelled']);
    assert.deepEqual(restored.agentChats.map(lane => lane.runs[0].agents[0].text), ['Partial', 'Partial']);
    await reopened.workspace.close();
  }
});

test('direct desktop and phone replies name chats without a planner, even with composer suggestions off', async t => {
  const dir = tempDir(t);
  const { workspace, calls, finished } = await open(dir, (input, index) => {
    const instructions = input.nativeSession?.instructions || input.prompt;
    assert.match(instructions, /<!--convoke-title:/);
    const raw = 'Answer ' + index + '\n<!--convoke-title: Harbor bridge design ' + index + ' -->';
    for (const text of raw) input.onEvent({ type: 'text_delta', text });
    return { text: raw };
  }, undefined, catalog, { getNativePreferences: () => ({ nativeSessions: true }) });
  const ids = [];
  try {
    for (const provider of ['codex', 'claude', 'phone']) {
      const id = workspace.createConversation().activeConversationId;
      ids.push(id);
      const text = 'Okay I want you to redesign the bridge in the harbor for the new map';
      if (provider === 'phone') {
        await workspace.sendRemoteText({ id, text, active: () => true }).finished;
      } else {
        await workspace.sendMessage({ id, text, lead: { ...lead, provider }, autoDelegate: false },
          undefined, undefined, { saveAsync: true, compactReceipt: true });
      }
      await finished(id);
      const chat = workspace.exportData({ id }).conversation;
      assert.equal(chat.title, 'Harbor bridge design ' + ids.length);
      assert.equal(chat.messages.at(-1).text, 'Answer ' + ids.length);
      assert.doesNotMatch(JSON.stringify(chat.runs), /convoke-title/);
    }
    assert.equal(calls.length, 3);
  } finally { await workspace.close(); }
  const reopened = await open(dir, () => ({ text: 'Another answer\n<!--convoke-title: Wrong topic -->' }));
  try {
    for (const [index, id] of ids.entries()) {
      assert.equal(reopened.workspace.exportData({ id }).conversation.title, 'Harbor bridge design ' + (index + 1));
    }
    reopened.workspace.sendMessage({ id: ids[0], text: 'Change the color' });
    await reopened.finished(ids[0]);
    assert.doesNotMatch(reopened.calls[0].nativeSession?.instructions || reopened.calls[0].prompt, /<!--convoke-title:/);
    assert.equal(reopened.workspace.exportData({ id: ids[0] }).conversation.title, 'Harbor bridge design 1');
  } finally { await reopened.workspace.close(); }
});

test('legacy automatic titles improve on reopen and only provisional chats accept a model name', async t => {
  const dir = tempDir(t);
  const initial = await open(dir, () => ({ text: 'Done' }));
  const id = initial.workspace.sendMessage({ id: null, lead, text: 'Okay I want you to repair the lighthouse' }).activeConversationId;
  await initial.finished(id);
  await initial.workspace.close();
  const store = createSessionStore(dir);
  const data = store.load();
  data.conversations[0].title = 'Okay I want you to repair the lighthouse';
  store.save(data);
  const reply = gate();
  const { workspace, finished, calls } = await open(dir, (_, index) => index === 1 ?
    { text: 'Done\n<!--convoke-title: Lighthouse repairs -->' } : reply.promise);
  try {
    assert.equal(workspace.exportData({ id }).conversation.title, 'Repair the lighthouse');
    workspace.sendMessage({ id, text: 'Add a light' });
    await finished(id);
    assert.equal(workspace.exportData({ id }).conversation.title, 'Lighthouse repairs');
    const next = workspace.sendMessage({ id: null, lead, text: 'Fix this' }).activeConversationId;
    workspace.renameConversation({ id: next, title: 'My project' });
    reply.release({ text: 'Done\n<!--convoke-title: Unwanted title -->' });
    await finished(next);
    assert.equal(workspace.exportData({ id: next }).conversation.title, 'My project');
    assert.equal(calls.length, 2);
  } finally { await workspace.close(); }
});

test('a greeting does not lock the topic when a model omits naming metadata', async t => {
  const { workspace, finished } = await open(tempDir(t), () => ({ text: 'Done' }));
  try {
    const id = workspace.sendMessage({ id: null, lead, text: 'hey' }).activeConversationId;
    await finished(id);
    workspace.sendMessage({ id, text: 'Can you fix the airport gates?' });
    await finished(id);
    assert.equal(workspace.exportData({ id }).conversation.title, 'Fix the airport gates');
  } finally { await workspace.close(); }
});

test('automatic titles use a short fallback and preserve a manual rename while the planner runs', { timeout: 5000 }, async t => {
  const planning = gate();
  const { workspace, finished } = await open(tempDir(t), (_, index) =>
    index === 1 ? planning.promise : { text: 'A response' });
  const id = workspace.createConversation().activeConversationId;
  const chat = workspace.exportData({ id }).conversation;
  workspace.sendMessage({ id, text: 'Could you please ask a sub-agent to summarize the trail maps?', lead, autoDelegate: true });
  assert.equal(chat.title, 'Ask a sub-agent to summarize the trail maps');
  workspace.renameConversation({ id, title: 'Custom title' });
  planning.release({ text: '{"title":"Suggested title","agents":[]}' });
  await finished(id);
  assert.equal(chat.title, 'Custom title');
  await workspace.close();
});

test('Claude and Codex save a topic before their first provider call without a separate naming request', { timeout: 5000 }, async t => {
  const answer = gate();
  const { workspace, calls, finished } = await open(tempDir(t), () => answer.promise, undefined, catalog,
    { getNativePreferences: () => ({ nativeSessions: true }) });
  const ids = [];
  for (const provider of ['claude', 'codex']) {
    workspace.selectConversation({ id: null });
    const state = workspace.sendMessage({
      id: null, lead: { provider, model: 'default' },
      text: '~~~js\nconst frame = 20;\n~~~\n???\nOkay, could you please review the tower camera cuts? Check their timing too.',
    });
    ids.push(state.activeConversationId);
    assert.equal(state.conversations[0].title, 'Review the tower camera cuts');
    assert.equal(state.conversations[0].runs[0].status, 'running');
  }
  answer.release({ text: 'A response' });
  await Promise.all(ids.map(finished));
  assert.deepEqual(calls.map(call => [call.provider, call.nativeSession?.title]), [
    ['claude', 'Review the tower camera cuts'], ['codex', 'Review the tower camera cuts'],
  ]);
  await workspace.close();
});

test('an attachment-only first message and a first Live Room post get titles, and old default titles recover', { timeout: 5000 }, async t => {
  const dir = tempDir(t);
  const store = createSessionStore(dir);
  const opened = await open(dir, () => ({ text: 'Reviewed' }), undefined, catalog, { isShared: () => true });
  const { workspace, finished } = opened;
  const roomId = workspace.createConversation().activeConversationId;
  await workspace.sendRoomText({ id: roomId, text: 'Please check the kitchen door.', participant: { id: 'guest', name: 'Guest' }, active: () => true });
  const manualId = workspace.createConversation().activeConversationId;
  workspace.renameConversation({ id: manualId, title: 'New conversation' });
  await workspace.sendRoomText({ id: manualId, text: 'Move the bench.', participant: { id: 'guest', name: 'Guest' }, active: () => true });
  assert.equal(workspace.exportData({ id: roomId }).conversation.title, 'Check the kitchen door');
  await workspace.close();

  const saved = store.load();
  saved.conversations.find(chat => chat.id === roomId).title = 'New conversation';
  store.save(saved);
  const reopened = await open(dir, () => ({ text: 'Reviewed' }));
  assert.equal(reopened.workspace.exportData({ id: roomId }).conversation.title, 'Check the kitchen door');
  assert.equal(reopened.workspace.exportData({ id: manualId }).conversation.title, 'New conversation');
  const attachment = reopened.workspace.sendMessage({ id: null, text: '', lead, attachments: [{ id: 'selection', kind: 'selection' }] }).conversations[0];
  assert.equal(attachment.title, 'Review selected text');
  await reopened.finished(attachment.id);
  await reopened.workspace.close();
});

test('structured questions wait after completed work, accept one answer, and keep markers out of the transcript', { timeout: 5000 }, async t => {
  const prompt = 'Can I stop the preview before applying the change?';
  const options = ['Stop the preview', 'Keep it running'];
  const header = '[[CONVOKE_NEEDS_INPUT]] ' + JSON.stringify({ question: prompt, options, recommended: 0 });
  const summary = 'I verified the independent changes.';
  const { workspace, calls, finished } = await open(tempDir(t), ({ onEvent }, index) => {
    if (index > 1) return { text: 'Continuing.' };
    for (const text of [header.slice(0, 12), header.slice(12, 29), header.slice(29), '\r', '\n', summary]) {
      onEvent({ type: 'text_delta', text });
    }
    return { text: header + '\n' + summary };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Apply the change.', lead, autoDelegate: false });
  workspace.sendMessage({ id, text: 'Review the notes afterwards.', followUpMode: 'queue' });
  await finished(id);
  const chat = workspace.exportData({ id }).conversation;
  const [run] = chat.runs;
  assert.equal(run.status, 'waiting_for_input');
  assert.deepEqual(chat.messages.at(-1).question, { prompt, options, recommended: 0 });
  assert.equal(chat.messages.at(-1).text, summary + '\n\n' + prompt);
  assert.deepEqual(run.events.filter(event => event.type === 'text_delta').map(event => event.text), [summary]);
  assert.equal(chat.queuedMessages[0].text, 'Review the notes afterwards.');
  assert.equal(calls.length, 1);
  workspace.answerQuestion({ id, runId: run.id, text: "I'll stop it myself." });
  assert.throws(() => workspace.answerQuestion({ id, runId: run.id, text: options[0] }), /no longer needs/);
  await finished(id);
  assert.match(calls[1].prompt, /Can I stop the preview/);
  assert.match(calls[1].prompt, /I'll stop it myself/);
  assert.match(calls[2].prompt, /Review the notes afterwards/);
  await workspace.close();
});

test('desktop question answers use compact updates while the provider is still waiting', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const updates = [];
  const asked = gate(), received = gate(), acknowledge = gate(), finish = gate();
  const { workspace } = await open(dataDir, async input => {
    input.registerNativeSteer(entry => { received.release(entry); return acknowledge.promise; });
    await input.requestQuestion({ prompt: 'Which color?', options: ['Blue', 'Red'], blocking: false }, input.signal);
    asked.release();
    await finish.promise;
    return { text: 'Done.' };
  }, undefined, catalog, { store, publishConversationUpdates: update => updates.push(structuredClone(update)) });
  const save = store.save;
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.sendMessage({ id, text: 'Pick a color.', lead, autoDelegate: false });
    await asked.promise;
    const chat = workspace.exportData({ id }).conversation;
    const run = chat.runs.at(-1);
    const before = structuredClone(chat);
    store.save = () => assert.fail('Unexpected synchronous save');
    const clientMessageId = 'a133bd4a-2c7e-4968-84f8-c01e67a1aadc';
    const result = workspace.answerQuestion({ id, runId: run.id, questionId: run.pendingQuestion.id,
      text: 'Purple', clientMessageId }, { saveAsync: true });
    assert.deepEqual(result, { followUpResult: { mode: 'steering' } });
    const update = updates.at(-1);
    assert.deepEqual(update.conversations, []);
    const [patched] = streamUpdates.applyQueues([before], update.queues);
    assert.equal(patched.runs.at(-1).pendingQuestion.answerPending, true);
    assert.equal(patched.queuedMessages[0].id, clientMessageId);
    assert.equal((await received.promise).id, clientMessageId);
    workspace.selectConversation({ id: null }, { compact: true });
    assert.equal(workspace.getState().activeConversationId, null);
    acknowledge.release(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(chat.messages.at(-1).id, clientMessageId);
  } finally {
    store.save = save;
    acknowledge.release(true);
    finish.release();
    await workspace.close();
  }
});

for (const finishBeforeAcknowledgment of [false, true]) {
  test(`a mid-turn question accepts one live answer (${finishBeforeAcknowledgment ? 'late acknowledgment' : 'before completion'})`, { timeout: 5000 }, async t => {
    const asked = gate(), answerArrived = gate(), acknowledge = gate(), finish = gate();
    const prompt = 'Which preview should I use?';
    const options = ['First', 'Second'];
    const { workspace, calls, until, finished } = await open(tempDir(t), async input => {
      input.registerNativeSteer(entry => { answerArrived.release(entry); return acknowledge.promise; });
      await input.requestQuestion({ prompt, options, blocking: false }, input.signal);
      input.signal.throwIfAborted();
      input.onEvent({ type: 'text_delta', text: 'I can check the logs in the meantime.' });
      asked.release();
      await finish.promise;
      return { text: 'Checked the logs.' };
    });
    try {
      const id = workspace.createConversation().activeConversationId;
      workspace.sendMessage({ id, text: 'Check the preview.', lead, autoDelegate: false });
      await asked.promise;
      const chat = workspace.exportData({ id }).conversation;
      const [run] = chat.runs;
      const question = run.pendingQuestion;
      assert.equal(run.status, 'running');
      assert.equal(question.prompt, prompt);
      assert.match(run.agents[0].text, /check the logs/);
      workspace.answerQuestion({ id, runId: run.id, questionId: question.id, text: options[1] });
      const answer = await answerArrived.promise;
      assert.match(answer.text, /Which preview should I use.*:\nSecond/s);
      assert.equal(run.pendingQuestion.answerPending, true);
      assert.throws(() => workspace.answerQuestion({ id, runId: run.id, questionId: question.id, text: options[0] }),
        /already queued/);
      if (finishBeforeAcknowledgment) {
        finish.release();
        await until(() => run.agents[0].status === 'waiting_for_input');
      }
      acknowledge.release(true);
      await until(() => !run.pendingQuestion);
      assert.equal(chat.messages.at(-1).text, 'Second');
      assert.equal(chat.messages.at(-1).runId, run.id);
      assert.equal(chat.messages.at(-1).inReplyToQuestion, prompt);
      assert.equal(run.events.findLast(event => event.type === 'user_steered').questionId, question.id);
      finish.release();
      await finished(id);
      assert.equal(calls.length, 1);
      assert.equal(run.status, 'completed');
      assert.equal(chat.messages.at(-1).text, 'Checked the logs.');
      assert.equal(chat.messages.at(-1).question, undefined);
      assert.equal(run.agents[0].question, undefined);
    } finally {
      acknowledge.release(false);
      finish.release();
      await workspace.close();
    }
  });
}

for (const answerBeforeFinish of [false, true]) {
  test(`a mid-turn question falls back at completion (${answerBeforeFinish ? 'answer queued' : 'still unanswered'})`, { timeout: 5000 }, async t => {
    const asked = gate(), finish = gate();
    const prompt = 'Which preview should I use?';
    const options = ['First', 'Second'];
    const { workspace, calls, until } = await open(tempDir(t), async (input, index) => {
      if (index === 1) {
        await input.requestQuestion({ prompt, options, blocking: false }, input.signal);
        asked.release();
        await finish.promise;
        return { text: 'The logs are clean.' };
      }
      return { text: 'Checked the selected preview.' };
    });
    try {
      const id = workspace.createConversation().activeConversationId;
      workspace.sendMessage({ id, text: 'Check the preview.', lead, autoDelegate: false });
      await asked.promise;
      const chat = workspace.exportData({ id }).conversation;
      const [run] = chat.runs;
      const question = run.pendingQuestion;
      const answer = () => workspace.answerQuestion({ id, runId: run.id, questionId: question.id, text: options[0] });
      if (answerBeforeFinish) answer();
      finish.release();
      await until(() => run.finishedAt);
      assert.equal(run.status, 'waiting_for_input');
      assert.equal(run.pendingQuestion, undefined);
      const response = chat.messages.find(message => message.role === 'assistant' && message.runId === run.id);
      assert.equal(response.question.id, question.id);
      assert.equal(response.text, 'The logs are clean.\n\n' + prompt);
      if (!answerBeforeFinish) {
        assert.equal(calls.length, 1);
        answer();
      }
      await until(() => chat.runs[1]?.finishedAt);
      assert.equal(calls.length, 2);
      const reply = chat.messages.find(message => message.runId === chat.runs[1].id && message.role === 'user');
      assert.equal(reply.inReplyToQuestion, prompt);
      assert.equal(reply.text, options[0]);
    } finally {
      finish.release();
      await workspace.close();
    }
  });
}

test('a tool question finishes the linked provider turn before a selected answer starts a fresh turn', { timeout: 5000 }, async t => {
  const prompt = 'Can I stop the preview before applying the change?';
  const options = ['Stop the preview', 'Keep it running'];
  const nativeId = '8399f039-e90f-4a87-8894-a4a5e9ed054b';
  const dataDir = tempDir(t);
  let cleanedUp = false;
  const { workspace, calls, finished } = await open(dataDir, async ({ requestQuestion, onEvent, signal }, index) => {
    if (index > 1) {
      assert.ok(cleanedUp);
      return { text: 'Checked.' };
    }
    onEvent({ type: 'native_session', sessionId: nativeId, home: dataDir, grouped: true });
    onEvent({ type: 'native_turn_started', sessionId: nativeId, turnId: 'question-turn' });
    onEvent({ type: 'text_delta', text: 'I verified the independent changes.' });
    onEvent({ type: 'usage', usage: { outputTokens: 42 } });
    try {
      await requestQuestion({ prompt, options, recommended: 1 }, signal);
      signal.throwIfAborted();
      return { text: 'Do not use this reply.' };
    } finally { cleanedUp = true; }
  }, undefined, catalog, { getNativePreferences: () => ({ nativeSessions: true }) });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Apply the change.', lead, autoDelegate: false });
  workspace.sendMessage({ id, text: 'Check the changed files next.', followUpMode: 'queue' });
  await finished(id);
  const chat = workspace.exportData({ id }).conversation;
  const run = chat.runs[0];
  const question = chat.messages.at(-1).question;
  assert.deepEqual(question, { id: question.id, agentId: 'lead', prompt, options, recommended: 1 });
  assert.equal(chat.messages.at(-1).text, 'I verified the independent changes.\n\n' + prompt);
  assert.equal(run.status, 'waiting_for_input');
  assert.equal(run.usage.outputTokens, 42);
  assert.equal(run.pendingQuestion, undefined);
  assert.equal(chat.nativeSessions.codex.lastMessageId, chat.messages[0].id);
  assert.equal(chat.queuedMessages[0].text, 'Check the changed files next.');
  assert.equal(calls.length, 1);
  assert.throws(() => workspace.answerQuestion({ id, runId: run.id, questionId: 'stale-question', text: options[0] }), /no longer needs/);
  const answered = workspace.answerQuestion({ id, runId: run.id, questionId: question.id, text: options[0] });
  const reply = answered.conversations[0].messages.at(-1);
  assert.equal(reply.followUpMode, undefined);
  assert.equal(reply.inReplyToQuestion, prompt);
  assert.equal(reply.text, options[0]);
  assert.notEqual(reply.runId, run.id);
  assert.throws(() => workspace.answerQuestion({ id, runId: run.id, text: options[1] }), /no longer needs/);
  await finished(id);
  assert.equal(calls[1].nativeSession.id, nativeId);
  assert.match(calls[1].nativeSession.instructions, /Can I stop the preview/);
  assert.equal(calls[1].prompt, options[0]);
  assert.equal(calls[2].prompt, 'Check the changed files next.');
  await workspace.close();
});

test('typing an answer to a sub-agent question starts a fresh turn in that lane', { timeout: 5000 }, async t => {
  const { workspace, calls, until, finished } = await open(tempDir(t), async ({ requestQuestion, sessionInfo, signal }, index) => {
    if (index === 1) return { text: 'Ready.' };
    assert.equal(sessionInfo.agentId, worker.id);
    if (index === 2) await requestQuestion({ prompt: 'Which preview?', options: ['First', 'Second'] }, signal);
    return { text: 'Looked at the preview.' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Prepare this yourself. Do not use sub-agents.', lead, workers: [worker], autoDelegate: false });
  await finished(id);
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Check the preview.' });
  const chat = workspace.exportData({ id }).conversation;
  const [lane] = chat.agentChats;
  const run = lane.runs.at(-1);
  await until(() => Boolean(run.finishedAt));
  const questionId = lane.messages.at(-1).question.id;
  const request = { id, runId: run.id, questionId, text: 'First' };
  assert.throws(() => workspace.answerQuestion(request), /no longer needs/);
  assert.equal(run.status, 'waiting_for_input');
  const sent = workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Use the second preview.', followUpMode: 'steer' });
  assert.equal(sent.followUpResult, undefined);
  assert.throws(() => workspace.answerQuestion({ ...request, agentId: worker.id }), /no longer needs/);
  await until(() => Boolean(lane.runs.at(-1).finishedAt));
  assert.equal(chat.runs.length, 1);
  assert.equal(lane.runs.length, 2);
  assert.match(calls[2].prompt, /Which preview/);
  assert.match(calls[2].prompt, /Use the second preview/);
  assert.equal(lane.messages.at(-2).inReplyToQuestion, 'Which preview?');
  await workspace.close();
});

test('an unanswered question saved by an interrupted turn is recovered as a completed question', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const at = '2025-03-19T09:00:00.000Z';
  const question = { id: 'choice', agentId: 'lead', prompt: 'Which preview?', options: ['First', 'Second'], recommended: 0 };
  createSessionStore(dataDir).save({ version: 1, projects: [], activeConversationId: 'chat', conversations: [{
    id: 'chat', title: 'Preview', settings: { lead, workers: [] },
    messages: [{ id: 'user', role: 'user', text: 'Check the preview.', createdAt: at, runId: 'run' }],
    queuedMessages: [{ id: 'queued', text: 'Check the logs too.', createdAt: at, afterRunId: 'run' }],
    runs: [{ id: 'run', status: 'running', createdAt: at, model: lead, pendingQuestion: question, usage: {},
      agents: [{ id: 'lead', role: 'lead', status: 'running', text: 'I found two previews.' }],
      events: [{ type: 'user_question', agentId: 'lead', question, at }] }],
  }] });
  const { workspace, calls, finished } = await open(dataDir, async () => ({ text: 'Checked.' }));
  const chat = workspace.exportData({ id: 'chat' }).conversation;
  assert.equal(chat.runs[0].status, 'waiting_for_input');
  assert.equal(chat.runs[0].finishedAt, at);
  assert.equal(chat.runs[0].agents[0].status, 'waiting_for_input');
  assert.deepEqual(chat.messages.at(-1).question, question);
  assert.equal(chat.messages.at(-1).text, 'I found two previews.\n\nWhich preview?');
  assert.equal(calls.length, 0);
  workspace.answerQuestion({ id: 'chat', runId: 'run', text: 'First' });
  await finished('chat');
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /Which preview/);
  assert.equal(chat.queuedMessages[0].text, 'Check the logs too.');
  await workspace.close();
});

test('a delegated worker can ask an open-ended question while the lead continues', { timeout: 5000 }, async t => {
  const prompt = 'Which branch should I use?';
  const asked = gate(), finish = gate();
  const { workspace, finished } = await open(tempDir(t), async input => {
    if (input.sessionInfo.phase === 'worker') {
      await input.requestQuestion({ prompt }, input.signal);
      input.signal.throwIfAborted();
    }
    asked.release();
    await finish.promise;
    return { text: 'I reviewed the local branches.' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Review these branches', lead, workers: [worker], autoDelegate: false });
  await asked.promise;
  const chat = workspace.exportData({ id }).conversation;
  const question = chat.runs[0].pendingQuestion;
  try {
    assert.equal(question.prompt, prompt);
    assert.equal(question.askedByAgentId, worker.id);
    assert.equal(chat.runs[0].status, 'running');
  } finally { finish.release(); }
  await finished(id);
  assert.equal(chat.messages.at(-1).question.id, question.id);
  await workspace.close();
});

test('a phone answer to a live free-text question retains phone permissions when queued', { timeout: 15000 }, async t => {
  const asked = gate(), finish = gate();
  const prompt = 'Which file should I review?';
  const { workspace, until } = await open(tempDir(t), async (input, index) => {
    if (index === 1) {
      input.onEvent({ type: 'assistant_commentary', sectionId: 'update', text: prompt });
      asked.release();
      await finish.promise;
      return { text: 'Ready for the file.' };
    }
    assert.equal(input.toolsDisabled, true);
    return { text: 'Reviewed.' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Review my file.', lead, autoDelegate: false });
  await asked.promise;
  const chat = workspace.exportData({ id }).conversation;
  const run = chat.runs[0];
  try {
    const access = { id, active: () => true, text: 'notes.txt', questionRunId: run.id };
    assert.equal(run.pendingQuestion.prompt, prompt);
    assert.throws(() => workspace.sendRemoteText({ ...access, questionId: 'expired' }), /no longer/);
    const request = { ...access, questionId: run.pendingQuestion.id };
    assert.equal(workspace.sendRemoteText(request).followUpResult.mode, 'queue');
    assert.throws(() => workspace.sendRemoteText(request), /already queued/);
    workspace.removeQueuedMessage({ id, messageId: chat.queuedMessages[0].id });
    assert.equal(run.pendingQuestion.answerPending, undefined);
    assert.equal(workspace.sendRemoteText(request).followUpResult.mode, 'queue');
  } finally { finish.release(); }
  await until(() => chat.runs.length === 2 && chat.runs[1].status === 'completed');
  assert.equal(chat.messages.at(-2).participant.id, 'remote-phone');
  assert.equal(chat.messages.at(-2).inReplyToQuestion, prompt);
  await workspace.close();
});

test('two simultaneous worker questions keep separate choices and answers across turns', { timeout: 5000 }, async t => {
  const second = { ...worker, id: 'reviewer', label: 'Reviewer' };
  const { workspace, until, finished } = await open(tempDir(t), async input => {
    if (input.sessionInfo.phase === 'worker') {
      const prompt = 'Which file should ' + input.sessionInfo.agentId + ' use?';
      await input.requestQuestion({ prompt, options: ['Draft', 'Final'] }, input.signal);
      input.signal.throwIfAborted();
    }
    return { text: 'Reviewed the available files.' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Review the files', lead, workers: [worker, second], autoDelegate: false });
  await finished(id);
  const chat = workspace.exportData({ id }).conversation;
  const first = chat.messages.at(-1).question;
  const [next] = chat.runs[0].queuedQuestions;
  assert.notEqual(first.askedByAgentId, next.askedByAgentId);
  workspace.updateSettings({ id, workers: [] });
  workspace.answerQuestion({ id, runId: chat.runs[0].id, questionId: first.id, text: 'Draft' });
  await until(() => chat.runs.length === 2 && chat.runs[1].finishedAt);
  assert.equal(chat.messages.at(-2).inReplyToQuestion, first.prompt);
  assert.deepEqual(chat.messages.at(-1).question, next);
  workspace.answerQuestion({ id, runId: chat.runs[1].id, questionId: next.id, text: 'Final' });
  await until(() => chat.runs.length === 3 && chat.runs[2].finishedAt);
  assert.equal(chat.messages.at(-2).inReplyToQuestion, next.prompt);
  assert.equal(chat.runs[2].status, 'completed');
  await workspace.close();
});

test('a structured question can be the entire response without trailing text', { timeout: 5000 }, async t => {
  const question = 'Which file should I use?';
  const { workspace, finished } = await open(tempDir(t), async () => ({
    text: '[[CONVOKE_NEEDS_INPUT]] ' + JSON.stringify({ question, options: ['The draft', 'The approved copy'], recommended: 1 }),
  }));
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Use the file.', lead, autoDelegate: false });
  await finished(id);
  const chat = workspace.exportData({ id }).conversation;
  assert.equal(chat.runs[0].status, 'waiting_for_input');
  assert.equal(chat.messages.at(-1).text, question);
  assert.equal(chat.messages.at(-1).question.recommended, 1);
  await workspace.close();
});

test('local-only export excludes linked or imported provider conversations and keeps Convoke-owned histories', async t => {
  const dataDir = tempDir(t);
  const external = path.join(tempDir(t), '.codex', 'convoke', 'sessions');
  const sessionId = '4d511f29-cc2c-46e4-860f-43a0694a917f';
  const project = { id: 'local', name: 'Local project' };
  const remote = { id: 'remote', name: 'Provider project' };
  const chat = (id, fields) => ({ id, title: id, settings: { lead, workers: [] }, messages: [], runs: [], ...fields });
  createSessionStore(dataDir).save({ version: 1, projects: [project, remote], activeConversationId: null, conversations: [
    chat('private', { projectId: project.id, nativeSessions: {} }),
    chat('linked', { projectId: remote.id, nativeSessions: { codex: { id: sessionId } } }),
    chat('imported', { projectId: remote.id, importedFrom: { providerId: 'claude', id: 'source' } }),
    chat('copilot', { nativeSessions: { 'connection-copilot': { id: sessionId, kind: 'copilot-cli' } } }),
    chat('legacy', { projectId: remote.id }),
    chat('aider', { archived: true, nativeSessions: { 'connection-aider': { id: sessionId, kind: 'aider-cli',
      home: path.join(dataDir, 'Native', 'Aider', 'connection-aider', sessionId) } } }),
  ] });
  const legacyDir = path.join(external, 'legacy', 'run');
  fs.mkdirSync(legacyDir, { recursive: true });
  const log = path.join(legacyDir, 'call.jsonl');
  const ownership = JSON.stringify({ type: 'session_started', version: 1, provider: 'codex', conversationId: 'legacy',
    runId: 'run', callId: 'call', prompt: 'Mirrored transcript' }) + '\n';
  fs.writeFileSync(log, ownership);
  const { workspace } = await open(dataDir, undefined, undefined, catalog, {
    sessionRoot: provider => provider === 'codex' ? external : path.join(dataDir, 'provider-sessions', provider),
  });
  assert.equal(workspace.exportAllConversations().conversations.length, 6);
  const local = workspace.exportAllConversations({ localOnly: true });
  assert.deepEqual(local.conversations.map(chat => chat.id), ['private', 'aider']);
  assert.deepEqual(local.projects, [project]);
  assert.equal(fs.readFileSync(log, 'utf8'), ownership);
  await workspace.close();
});

test('all-conversation export snapshots projects, archived chats, sub-agent history and usage in one file shape', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const { workspace, finished, until } = await open(dataDir, async () => ({
    text: 'Fixture reply.',
    usage: { inputTokens: 11, outputTokens: 5, totalTokens: 16 },
  }));
  assert.deepEqual(workspace.exportAllConversations().conversations, []);
  const project = workspace.createProject({ name: 'Export project' }).projects[0];
  const active = workspace.createConversation({ projectId: project.id }).activeConversationId;
  workspace.sendMessage({ id: active, text: 'Project conversation', lead, workers: [worker], autoDelegate: false });
  await finished(active);
  workspace.sendAgentMessage({ id: active, agentId: worker.id, text: 'A sub-agent follow-up' });
  await until(() => workspace.exportData({ id: active }).conversation.agentChats[0].runs[0].finishedAt);

  const archived = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id: archived, text: 'Archived conversation', lead, autoDelegate: false });
  await finished(archived);
  workspace.archiveConversation({ id: archived, archived: true });

  const file = path.join(dataDir, 'sessions.json');
  const before = fs.readFileSync(file, 'utf8');
  const backup = workspace.exportAllConversations();
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(backup.format, 'Convoke conversations');
  assert.equal(backup.version, 1);
  assert.ok(Number.isFinite(Date.parse(backup.exportedAt)));
  assert.deepEqual(backup.projects, [project]);
  assert.deepEqual(backup.conversations.map(chat => chat.id).sort(), [active, archived].sort());
  assert.ok(backup.conversations.find(chat => chat.id === archived).archived);
  const chat = backup.conversations.find(chat => chat.id === active);
  assert.equal(chat.projectId, project.id);
  assert.deepEqual(chat.messages.map(message => message.text), ['Project conversation', 'Fixture reply.']);
  assert.deepEqual(chat.agentChats[0].messages.map(message => message.text), ['A sub-agent follow-up', 'Fixture reply.']);
  assert.equal(chat.agentChats[0].runs[0].usage.totalTokens, 16);
  workspace.renameConversation({ id: active, title: 'Renamed after export' });
  assert.notEqual(chat.title, workspace.exportData({ id: active }).conversation.title);
  await workspace.close();
});

test('projects, moved conversations, stream events and call-level usage survive export and reopening', { timeout: 5000 }, async t => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'Data');
  const folder = fs.mkdirSync(path.join(root, 'Linked Project'), { recursive: true });
  const { workspace, calls, finished } = await open(dataDir, ({ onEvent }, index) => {
    if (index === 1) return { text: '{"agents":[]}', usage: { totalTokens: 3 } };
    if (index === 2) {
      onEvent({ type: 'activity', text: 'Reviewing' });
      for (const text of ['Clear', ' wording']) onEvent({ type: 'text_delta', text });
      return { text: 'Clear wording', usage: { totalTokens: 5, cachedInputTokens: 3 } };
    }
    onEvent({ type: 'text_delta', text: 'Ready' });
    return { text: 'Ready', usage: { totalTokens: 7, reportedCostUsd: 0.15 } };
  });
  const project = workspace.createProject({ name: 'Editing', folder }).projects[0];
  const id = workspace.createConversation().activeConversationId;
  workspace.renameConversation({ id, title: 'Editorial review' });
  workspace.moveConversation({ id, projectId: project.id });
  workspace.sendMessage({ id, text: 'Ask the team to review the draft.', lead, workers: [worker], autoDelegate: true });
  await finished(id);
  assert.deepEqual(calls.map(call => call.provider), ['codex', 'claude', 'codex']);
  assert.equal(calls.every(call => call.cwd === fs.realpathSync.native(folder)), true);
  const exported = JSON.parse(JSON.stringify(workspace.exportData({ id })));
  assert.equal(exported.project.name, 'Editing');
  assert.equal(exported.conversation.title, 'Editorial review');
  assert.deepEqual(exported.conversation.messages.map(message => [message.role, message.text]), [
    ['user', 'Ask the team to review the draft.'], ['assistant', 'Ready'],
  ]);
  const run = exported.conversation.runs[0];
  assert.equal(run.status, 'completed');
  assert.equal(run.events.at(-1).type, 'run_finished');
  assert.equal(run.usage.totalTokens, 15);
  const finishes = run.events.filter(event => event.type === 'provider_call_finished');
  assert.deepEqual(finishes.map(event => [event.agentId, event.phase, event.usage.totalTokens]), [
    ['lead', 'planning', 3], ['editor', 'worker', 5], ['lead', 'synthesis', 7],
  ]);
  assert.equal(new Set(finishes.map(event => event.callId)).size, 3);
  for (const event of finishes) {
    assert.ok(run.events.some(start => start.type === 'provider_call_started' && start.callId === event.callId));
    assert.ok(run.agents.find(agent => agent.id === event.agentId).events.some(item => item.callId === event.callId));
  }
  const editor = run.agents.find(agent => agent.id === 'editor');
  assert.equal(editor.text, 'Clear wording');
  assert.equal(editor.events.filter(event => event.type === 'text_delta').map(event => event.text).join(''), editor.text);
  assert.equal(editor.events.find(event => event.type === 'activity').phase, 'worker');
  const usageExport = JSON.parse(JSON.stringify(workspace.exportData({ id, includeUsage: true })));
  assert.deepEqual(usageExport.conversation, exported.conversation);
  assert.deepEqual(usageExport.usage.totals, { totalTokens: 15, cachedInputTokens: 3, reportedCostUsd: 0.15 });
  assert.deepEqual(usageExport.usage.providers.map(provider => provider.models[0].label), ['Default', 'Default']);
  assert.deepEqual(fs.readdirSync(folder), []);
  await workspace.close();
  const reopened = await open(dataDir);
  assert.equal(reopened.workspace.getState().activeConversationId, id);
  assert.deepEqual(JSON.parse(JSON.stringify(reopened.workspace.exportData({ id }))), exported);
  reopened.workspace.moveConversation({ id, projectId: null });
  assert.equal(reopened.workspace.exportData({ id }).project, null);
  assert.equal(reopened.workspace.exportData({ id }).conversation.runs[0].id, run.id);
  assert.equal(reopened.calls.length, 0);
  await reopened.workspace.close();
});

test('usage backups round-trip lead and worker history without copying chats or counting duplicate runs', { timeout: 5000 }, async t => {
  const root = tempDir(t);
  const source = await open(path.join(root, 'source'), ({ provider }, index) => ({ text: 'Fixture reply',
    usage: provider === 'codex' ? { totalTokens: 10, reasoningTokens: 2 } : { totalTokens: 20, reportedCostUsd: index / 100 } }));
  const id = source.workspace.createConversation().activeConversationId;
  source.workspace.sendMessage({ id, text: 'Fixture prompt', lead, workers: [worker] });
  await source.finished(id);
  source.workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Fixture worker prompt' });
  await source.until(() => source.workspace.exportData({ id }).conversation.agentChats[0].runs[0].finishedAt);
  const chat = source.workspace.exportData({ id }).conversation;
  source.workspace.forkConversation({ id, messageId: chat.messages.at(-1).id });

  const backup = source.workspace.exportUsage();
  assert.equal(backup.runs.length, 2);
  assert.equal(backup.runs.flatMap(run => run.events).some(event => event.provider === 'claude'), true);
  const file = path.join(root, 'Usage.json');
  await writeUsageArchive(file, backup);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /Fixture|archiveRoots|instructions/);
  const archive = await readUsageArchive(file);
  assert.deepEqual(source.workspace.importUsage(archive), { added: 0, updated: 0, skipped: 2 });
  await source.workspace.close();

  const targetDir = path.join(root, 'target');
  const target = await open(targetDir);
  assert.deepEqual(target.workspace.importUsage(archive), { added: 2, updated: 0, skipped: 0 });
  assert.deepEqual(target.workspace.importUsage(archive), { added: 0, updated: 0, skipped: 2 });
  assert.deepEqual(target.workspace.getState().conversations, []);
  await target.workspace.close();

  const reopened = await open(targetDir);
  assert.deepEqual(totalsFor(reopened.workspace.getState()), totalsFor({ usageArchive: archive }));
  assert.deepEqual(totalsFor(reopened.workspace.getState(), 'codex'), { totalTokens: 10, reasoningTokens: 2 });
  assert.deepEqual(JSON.parse(JSON.stringify(reopened.workspace.exportUsage().runs)), JSON.parse(JSON.stringify(backup.runs)));
  await reopened.workspace.close();
});

test('conversations can run independently and a second send in the same conversation is rejected', { timeout: 5000 }, async t => {
  const started = gate();
  const finishSecond = gate();
  const { workspace, finished, calls } = await open(tempDir(t), async (input, index) => {
    if (index === 1) {
      input.onEvent({ type: 'text_delta', text: 'Partial first answer' });
      return new Promise(() => {});
    }
    if (index === 2) {
      started.release();
      await finishSecond.promise;
      return { text: 'Second answer' };
    }
    return { text: 'Follow-up answer' };
  });
  const first = workspace.createConversation().activeConversationId;
  const second = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id: first, text: 'First question', lead, autoDelegate: false });
  assert.throws(() => workspace.sendMessage({ id: first, text: 'Duplicate' }), /already has a running turn/);
  workspace.sendMessage({ id: second, text: 'Second question', lead, autoDelegate: false });
  await started.promise;
  const firstChat = workspace.exportData({ id: first }).conversation;
  const secondChat = workspace.exportData({ id: second }).conversation;
  assert.equal(firstChat.runs[0].status, 'running');
  assert.equal(secondChat.runs[0].status, 'running');
  assert.notEqual(calls[0].cwd, calls[1].cwd);
  workspace.cancelRun({ id: first, runId: firstChat.runs[0].id });
  await finished(first);
  assert.equal(firstChat.runs[0].status, 'cancelled');
  assert.equal(firstChat.runs[0].agents[0].text, 'Partial first answer');
  assert.deepEqual(firstChat.messages.map(message => message.text), ['First question']);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[1].signal.aborted, false);
  finishSecond.release();
  await finished(second);
  workspace.sendMessage({ id: second, text: 'Follow-up' });
  await finished(second);
  assert.match(calls[2].prompt, /Second question/);
  assert.match(calls[2].prompt, /Second answer/);
  assert.doesNotMatch(calls[2].prompt, /First question/);
  assert.equal(secondChat.messages.at(-1).text, 'Follow-up answer');
  await workspace.close();
});

test('graceful quit and restart from an interrupted checkpoint preserve partial outputs', { timeout: 5000 }, async t => {
  const root = tempDir(t);
  const original = path.join(root, 'original');
  const interrupted = path.join(root, 'interrupted');
  const synthesis = gate();
  const { workspace } = await open(original, ({ onEvent }, index) => {
    if (index === 1) return { text: 'Worker evidence', usage: { totalTokens: 13 } };
    onEvent({ type: 'text_delta', text: 'Partial synthesis' });
    synthesis.release();
    return new Promise(() => {});
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Review', lead, workers: [worker], autoDelegate: false });
  await synthesis.promise;
  // Persist an ordinary in-progress snapshot, as would be left by an abrupt process exit.
  workspace.selectConversation({ id });
  fs.mkdirSync(interrupted);
  fs.copyFileSync(path.join(original, 'sessions.json'), path.join(interrupted, 'sessions.json'));
  await workspace.close();
  assert.throws(() => workspace.sendMessage({ id, text: 'Late' }), /closing/);
  for (const dir of [original, interrupted]) {
    const reopened = await open(dir);
    const run = reopened.workspace.exportData({ id }).conversation.runs[0];
    assert.equal(run.status, 'cancelled');
    assert.ok(run.finishedAt);
    assert.equal(run.agents.find(agent => agent.id === 'editor').status, 'completed');
    const leadAgent = run.agents.find(agent => agent.id === 'lead');
    assert.equal(leadAgent.status, 'cancelled');
    assert.equal(leadAgent.text, 'Partial synthesis');
    assert.equal(run.usage.totalTokens, 13);
    assert.equal(run.events.filter(event => event.type === 'run_finished').length, 1);
    assert.equal(reopened.calls.length, 0);
    await reopened.workspace.close();
  }
});

test('an opted-in usage limit sends one Continue after its reset plus one minute, including after reopening', { timeout: 5000 }, async t => {
  const start = Date.UTC(2030, 0, 1, 12);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const dataDir = tempDir(t);
  const resetAt = new Date(start + 120_000).toISOString();
  const first = await open(dataDir, () => {
    throw Object.assign(new Error('You’ve hit your usage limit.'), { usageLimit: { resetAt } });
  });
  const id = first.workspace.createConversation().activeConversationId;
  first.workspace.sendMessage({ id, text: 'Finish the review', lead, autoDelegate: false });
  await first.finished(id);
  const run = first.workspace.getState().conversations[0].runs[0];
  assert.deepEqual(run.usageLimit, { resetAt });
  assert.equal(run.error, 'You’ve hit your usage limit.');
  first.workspace.setUsageLimitAutoContinue({ id, runId: run.id, enabled: true });
  assert.equal(createSessionStore(dataDir).load().conversations[0].runs[0].usageLimit.autoContinue, true);
  await first.workspace.close();

  t.mock.timers.tick(120_000);
  const next = await open(dataDir, () => ({ text: 'Review complete.' }));
  t.mock.timers.tick(59_999);
  assert.equal(next.calls.length, 0);
  t.mock.timers.tick(1);
  await next.until(state => state.conversations[0].runs[1]?.status === 'completed');
  const chat = next.workspace.getState().conversations[0];
  assert.deepEqual(chat.messages.filter(message => message.role === 'user').map(message => message.text), ['Finish the review', 'Continue.']);
  assert.equal(chat.runs[0].usageLimit.continuationMessageId, chat.messages.find(message => message.text === 'Continue.').id);
  assert.equal(chat.runs[0].usageLimit.autoContinue, false);
  assert.equal(next.calls.length, 1);
  assert.throws(() => next.workspace.continueUsageLimitedTurn({ id, runId: run.id }), /no longer/);
  await next.workspace.close();
});

test('manual usage-limit continuation works in a worker chat when no reset is known', { timeout: 5000 }, async t => {
  const { workspace, calls, until } = await open(tempDir(t), (_, number) => {
    if (number === 1) throw new Error('You’ve hit your usage limit.');
    return { text: 'Worker continued.' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.updateSettings({ id, workers: [worker] });
  const lane = () => workspace.getState().conversations[0].agentChats[0];
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Check these notes' });
  await until(() => lane().runs[0].status === 'failed');
  const request = { id, agentId: worker.id, runId: lane().runs[0].id };
  assert.throws(() => workspace.setUsageLimitAutoContinue({ ...request, enabled: true }), /reported reset time/);
  workspace.continueUsageLimitedTurn(request);
  await until(() => lane().runs[1]?.status === 'completed');
  assert.equal(calls[1].provider, worker.provider);
  assert.deepEqual(lane().messages.map(message => message.text), ['Check these notes', 'Continue.', 'Worker continued.']);
  assert.throws(() => workspace.continueUsageLimitedTurn(request), /no longer/);
  await workspace.close();
});

test('unchecking a scheduled continuation prevents it from sending and leaves manual Continue available', { timeout: 5000 }, async t => {
  const start = Date.UTC(2030, 0, 1, 12);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const resetAt = new Date(start + 60_000).toISOString();
  const { workspace, calls, finished } = await open(tempDir(t), (_, number) => {
    if (number === 1) throw Object.assign(new Error('You’ve hit your usage limit.'), { usageLimit: { resetAt } });
    return { text: 'Done.' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Review this', lead });
  await finished(id);
  const runId = workspace.getState().conversations[0].runs[0].id;
  workspace.setUsageLimitAutoContinue({ id, runId, enabled: true });
  workspace.setUsageLimitAutoContinue({ id, runId, enabled: false });
  t.mock.timers.tick(120_001);
  assert.equal(calls.length, 1);
  workspace.continueUsageLimitedTurn({ id, runId });
  await finished(id);
  assert.equal(calls.length, 2);
  await workspace.close();
});

test('quota windows publish before slow providers finish and retain the last valid reading on timeout', async t => {
  const dataDir = tempDir(t);
  const gateSlowProvider = gate();
  const received = gate();
  const ready = { id:'codex', status:'ready', windows:[{ label:'5h', remainingPercent:42 }] };
  const timeout = { id:'codex', status:'unavailable', windows:[], timedOut:true };
  const claude = { id:'claude', status:'ready', windows:[] };
  let nextRow = ready;
  const workspace = createWorkspace({
    dataDir, store:createSessionStore(dataDir),
    providers:{ usage: async ({onProvider}) => {
      onProvider(nextRow);
      await gateSlowProvider.promise;
      onProvider(claude);
      return [nextRow,claude];
    }},
    publish:state => {
      if (state.providerUsage.some(row => row.id === ready.id && row.status === 'ready')) received.release();
    }
  });
  const complete = workspace.refreshUsage();
  await received.promise;
  assert.deepEqual(workspace.getState().providerUsage.find(row => row.id === ready.id),ready);
  assert.equal(workspace.getState().providerUsage.find(row => row.id === claude.id).status,'checking');
  gateSlowProvider.release();
  await complete;
  nextRow = timeout;
  const stale = (await workspace.refreshUsage()).providerUsage[0];
  assert.equal(stale.status,'stale');
  assert.deepEqual(stale.windows,ready.windows);
  nextRow = {id:'codex', status:'sign_in', windows:[]};
  assert.deepEqual((await workspace.refreshUsage()).providerUsage[0],nextRow);
  await workspace.close();
});

test('limits reported during a turn are shown at once without dropping the other windows', async t => {
  const dataDir = tempDir(t);
  const rows = [{ id: 'codex', status: 'stale', message: 'Old.', windows: [
    { label: '5h', remainingPercent: 80 }, { label: 'Weekly', remainingPercent: 50 }] }];
  const workspace = createWorkspace({ dataDir, store: createSessionStore(dataDir),
    providers: { usage: async () => rows }, publish: () => {} });
  await workspace.refreshUsage();
  const codex = () => workspace.getState().providerUsage.find(row => row.id === 'codex');
  workspace.observeUsage('codex', [{ label: '5h', remainingPercent: 70 }]);
  assert.deepEqual(codex().windows.map(window => window.remainingPercent), [70, 50]);
  assert.equal(codex().status, 'stale');
  workspace.observeUsage('codex', [{ label: '5h', remainingPercent: 60 }, { label: 'Weekly', remainingPercent: 40 }]);
  assert.equal(codex().status, 'ready');
  assert.equal(codex().message, undefined);
  assert.deepEqual(codex().windows.map(window => window.remainingPercent), [60, 40]);
  const shown = codex();
  workspace.observeUsage('codex', [{ label: '5h', remainingPercent: 60 }]);
  workspace.observeUsage('unknown', [{ label: '5h', remainingPercent: 1 }]);
  assert.equal(codex(), shown);
  await workspace.close();
});

test('desktop forks yield to navigation, copy history independently and publish only references', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const updates = [];
  const { workspace } = await open(dataDir, undefined, undefined, catalog, {
    store, publishConversationUpdates: update => updates.push(streamUpdates.packForks(update)),
  });
  const other = workspace.createConversation().activeConversationId;
  const id = workspace.createConversation().activeConversationId;
  try {
    const source = workspace.exportData({ id }).conversation;
    const at = new Date().toISOString();
    const big = 'x'.repeat(4 * 1024 * 1024);
    source.runs.push({ id: 'first', status: 'completed', model: lead, agents: [], finishedAt: at,
      events: [{ type: 'command_activity', output: big }] });
    source.messages.push({ id: 'answer', role: 'assistant', runId: 'first', text: 'Done', createdAt: at });
    source.agentChats = [{ ...worker, title: 'Review', messages: [{ id: 'worker-reply', runId: 'worker-run',
      text: 'Review', role: 'assistant', createdAt: at }], runs: [{ id: 'worker-run', status: 'completed',
      finishedAt: at, model: lead, agents: [], events: [{ text: big }] }] }];
    store.save = () => assert.fail('Fork must not save the entire workspace synchronously');
    updates.length = 0;
    const pending = workspace.forkConversation({ id, messageId: 'answer' }, { compact: true });
    assert.equal(updates.length, 0);
    workspace.selectConversation({ id: other }, { compact: true });
    const receipt = await pending;
    const patch = updates.at(-1);
    const branch = workspace.exportData({ id: receipt.branchId }).conversation;
    assert.equal(receipt.revision, patch.revision);
    assert.equal(workspace.getState().activeConversationId, other);
    assert.deepEqual(patch.addedConversationIds, [branch.id]);
    assert.ok(JSON.stringify(receipt).length < 160);
    assert.ok(JSON.stringify(patch).length < 4096);
    assert.equal(patch.conversations.length, 1);
    assert.deepEqual(streamUpdates.expandFork(patch.conversations[0], source), branch);
    assert.equal(streamUpdates.expandFork(patch.conversations[0], { ...source, runs: [] }), null);
    branch.runs[0].events[0].output = 'Changed';
    assert.equal(source.runs[0].events[0].output, big);
    assert.notEqual(source.agentChats[0].runs[0].events, branch.agentChats[0].runs[0].events);
    t.diagnostic('Fork of 8 MiB of tool output sent ' + JSON.stringify(patch).length + ' bytes.');
  } finally {
    await workspace.close();
  }
  assert.equal(store.load().conversations[0].branchOf.conversationId, id);
});

test('desktop snapshots release inactive activity and restore it on selection without changing the session', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const at = new Date().toISOString();
  const large = 'command details'.repeat(4096);
  function chat(id) {
    const events = [{ type: 'agent_assignment', agentId: 'editor', text: 'Searchable assignment' },
      { type: 'command_activity', agentId: 'editor', command: large },
      { type: 'provider_call_finished', agentId: 'editor', provider: 'claude', usage: { totalTokens: 25 } }];
    const run = { id: 'run-' + id, status: 'completed', createdAt: at, finishedAt: at, events,
      approvals: [{ id: 'review', status: 'approved', details: large }, { id: 'old', status: 'approved', details: large }],
      agents: [{ ...worker, role: 'worker', events, approvalId: 'review', text: 'report' }] };
    return { id, title: id, createdAt: at, updatedAt: at, settings: { lead, workers: [worker] }, runs: [run],
      messages: [{ id: 'message-' + id, role: 'assistant', text: 'Searchable reply', runId: run.id }] };
  }
  const chats = Array.from({ length: 12 }, (_, i) => chat('chat-' + i));
  store.save({ ...store.load(), conversations: chats, activeConversationId: chats[0].id });
  const updates = [];
  const { workspace } = await open(dataDir, undefined, undefined, catalog, { store, loadSelectedActivity: true, publishProviderState() {},
    publishConversationUpdates: update => updates.push(streamUpdates.desktopSnapshot(update)) });
  const full = workspace.getState();
  const projected = streamUpdates.desktopSnapshot(full);
  assert.ok(JSON.stringify(projected).length < JSON.stringify(full).length / 10);
  assert.deepEqual(totalsFor(projected), totalsFor(full));
  assert.equal(projected.conversations[0].runs[0].approvals[0].details, large);
  const inactive = projected.conversations[1];
  assert.equal(inactive.runs[0].agents[0].events[0].text, 'Searchable assignment');
  assert.equal(inactive.messages[0].text, 'Searchable reply');
  assert.equal(JSON.stringify(inactive).includes(large), false);
  workspace.selectConversation({ id: inactive.id }, { compact: true });
  const update = updates.at(-1);
  assert.equal(update.activityConversationId, inactive.id);
  assert.equal(update.conversations.length, 1);
  assert.equal(update.conversations[0].runs[0].events[1].command, large);
  assert.deepEqual(streamUpdates.desktopChat(update.conversations[0], false), inactive);
  assert.equal(full.conversations[1].runs[0].agents[0].events[1].command, large);
  assert.equal(full.conversations[1].runs[0].approvals.length, 2);
  const live = { ...chats[0].runs[0], status: 'running', finishedAt: undefined };
  const background = streamUpdates.desktopChat({ ...chats[0], agentChats: [{ id: 'agent', runs: [live] }] }, false);
  assert.equal(background.agentChats[0].runs[0], live);
  await workspace.close();
});

test('large sessions round-trip escaped content across chunks and restore only identical timeline entries', async t => {
  const root = tempDir(t);
  const store = createSessionStore(root);
  const event = { agentId: 'editor', command: 'a'.repeat(524288) + '🦊"\\}][{'.repeat(80000) };
  const different = { ...event, type: 'other' };
  const input = { version: 1, projects: [{ title: '"conversations": [ {} ]' }], conversations: [
    { id: 'a', runs: [{ events: [event, event], agents: [{ id: 'editor', events: [event, different] }] }] },
    { id: 'b', agentChats: [{ id: 'lane', runs: [] }], messages: [{ text: '[{}]' }] }],
    activeConversationId: 'b', other: [null, {}, []] };
  store.save(input);
  const loaded = await store.loadAsync();
  assert.deepEqual(loaded, input);
  const run = loaded.conversations[0].runs[0];
  assert.equal(run.agents[0].events[0], run.events[0]);
  assert.notEqual(run.agents[0].events[1], run.events[1]);
  await store.saveCheckpoint(loaded);
  assert.deepEqual(store.load(), input);
  const file = path.join(root, 'sessions.json');
  for (const invalid of ['[{}{}]', '[{"id":"bad}', '[{"x":}]', '[{},]']) {
    fs.writeFileSync(file, '{"version":1,"projects":[],"conversations":' + invalid + '}');
    await assert.rejects(store.loadAsync(), /could not read/);
  }
});

test('desktop checkpoints reuse completed activity without freezing live updates or cross-chat receipts', async t => {
  const store = createSessionStore(tempDir(t));
  const event = { type: 'command_activity', agentId: 'lead', files: [{ patch: '🌲'.repeat(270000) }] };
  const receipt = { type: 'convoke_chat_message', agentId: 'lead', status: 'manual' };
  const completed = { status: 'completed', finishedAt: '2026-04-04', events: [event],
    agents: [{ id: 'lead', events: [event] }], approvals: [{ status: 'approved' }] };
  const sent = { ...completed, events: [receipt], agents: [{ id: 'lead', events: [receipt] }] };
  const active = { status: 'running', events: [{ text: 'partial' }] };
  const state = { ...store.load(), conversations: [{ id: 'chat', runs: [completed, sent], agentChats: [{ runs: [active] }] }] };
  store.save(state);
  const loaded = await store.loadAsync({ reuseActivity: true });
  const chat = loaded.conversations[0];
  assert.ok(Object.isFrozen(chat.runs[0].events[0].files[0]));
  assert.ok(Object.isFrozen(chat.runs[0].agents[0].events));
  assert.ok(Object.isFrozen(chat.runs[0].approvals));
  chat.runs[1].events[0].status = 'steered';
  chat.agentChats[0].runs[0].events.push({ text: 'complete' });
  const expected = JSON.stringify(loaded);
  const writing = store.saveCheckpoint(loaded);
  await new Promise(setImmediate);
  chat.agentChats[0].runs[0].events[0].text = 'changed during write';
  await writing;
  assert.equal(JSON.stringify(store.load()), expected);
  store.save(loaded);
  assert.deepEqual(store.load(), loaded);
});

test('desktop queue journal recovers lead and worker messages without rewriting history or replaying deletions', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-journal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createSessionStore(dir, { journalQueues: true });
  const chat = { id: 'chat', messages: [], runs: [] };
  store.save({ version: 1, conversations: [chat], projects: [] });
  const file = path.join(dir, 'sessions.json');
  const before = fs.readFileSync(file, 'utf8');
  await Promise.all([
    store.appendQueue(chat, chat, { id: 'one', text: 'Next' }),
    store.appendQueue(chat, { id: 'agent' }, { id: 'two', text: 'Worker' }),
  ]);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const journal = path.join(dir, 'sessions.queue.json');
  const stale = fs.readFileSync(journal);
  const recovered = await createSessionStore(dir).loadAsync();
  const lane = recovered.conversations[0];
  assert.equal(lane.queuedMessages[0].id, 'one');
  assert.equal(lane.agentChats[0].queuedMessages[0].id, 'two');
  lane.queuedMessages = [];
  await store.saveCheckpoint(recovered);
  const copy = path.join(dir, 'crash');
  fs.mkdirSync(copy);
  fs.copyFileSync(file, path.join(copy, 'sessions.json'));
  fs.writeFileSync(path.join(copy, 'sessions.queue.json'), stale);
  const restored = createSessionStore(copy).load().conversations[0];
  assert.deepEqual(restored.queuedMessages, []);
  assert.equal(restored.agentChats[0].queuedMessages.length, 1);
});

test('a model draft stays separate from streamed and saved answers through a restart', async t => {
  const dataDir = tempDir(t);
  const suggestion = 'show me the bridge from street level';
  const answer = 'I added a bridge to Breakwater Bay.';
  const raw = answer + '\n<!--convoke-next: ' + suggestion + ' -->';
  let calls = 0;
  const providers = { list: async () => catalog, run: async input => {
    calls++;
    assert.match(input.nativeSession?.instructions || input.prompt, /<!--convoke-next:/);
    for (const text of raw) input.onEvent({ type:'text_delta', text });
    return { text:raw };
  }};
  const { workspace, finished } = await open(dataDir, undefined, undefined, catalog, {
    orchestrator:createOrchestrator({ providers, suggestMessages:()=>true })
  });
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id, lead, workers:[], autoDelegate:false });
    workspace.sendMessage({ id, text:'add a bridge' });
    await finished(id);
    assert.equal(calls, 1);
    const chat = workspace.getState().conversations[0];
    assert.equal(chat.messages.at(-1).text, answer);
    assert.equal(chat.messages.at(-1).suggestion, suggestion);
    assert.doesNotMatch(JSON.stringify(chat.runs.at(-1).events), /convoke-next|street level/);
  } finally { await workspace.close(); }
  const reopened = await open(dataDir);
  try {
    const saved = reopened.workspace.getState().conversations[0].messages.at(-1);
    assert.equal(saved.text, answer);
    assert.equal(saved.suggestion, suggestion);
  } finally { await reopened.workspace.close(); }
});

test('desktop turn starts use a durable journal without waiting for a full history checkpoint', async t => {
  const dir = tempDir(t);
  const store = createSessionStore(dir, { journalQueues:true });
  const checkpoint = store.saveCheckpoint;
  const output = gate();
  const {workspace,calls} = await open(dir, async () => { await output.promise; return {text:'done'}; }, undefined, catalog, {store});
  const options = {saveAsync:true,compactReceipt:true};
  const append = store.appendTurn;
  const release = gate();
  store.appendTurn = async (...args) => { await release.promise; return append(...args); };
  let checkpointCount = 0;
  store.saveCheckpoint = (...args) => { checkpointCount++; return checkpoint(...args); };
  try {
    const pending = workspace.sendMessage({id:null,lead,text:'First on disk',workers:[worker],autoDelegate:false},null,null,options);
    assert.equal(calls.length,0);
    release.release();
    const {conversationId:id} = await pending;
    assert.equal(checkpointCount,0);
    const snapshot = createSessionStore(dir).load();
    assert.equal(snapshot.conversations[0].id,id);
    assert.equal(snapshot.conversations[0].messages[0].text,'First on disk');
    assert.equal(snapshot.conversations[0].runs[0].status,'running');
    await store.appendTurn(snapshot.conversations[0], worker,
      {id:'worker-message',role:'user',text:'Second on disk',runId:'worker-run'},
      {id:'worker-run',status:'running',agents:[],events:[],model:worker}, false);
    const restored = await createSessionStore(dir).loadAsync();
    const chat = restored.conversations.find(c=>c.id===id);
    assert.equal(chat.messages.length,1);
    assert.equal(chat.agentChats[0].messages[0].text,'Second on disk');
    assert.equal(chat.agentChats[0].runs.length,1);
    await checkpoint(restored);
    assert.equal(createSessionStore(dir).load().conversations[0].messages.length,1);
  } finally {
    release.release();output.release();await workspace.close();
  }
});

test('a failed turn journal write rolls back the new conversation and never calls a provider', async t => {
  const dir=tempDir(t);
  const store=createSessionStore(dir,{journalQueues:true});
  const {workspace,calls}=await open(dir,undefined,undefined,catalog,{store});
  try {
    store.appendTurn=async()=>{throw Error('No disk space')};
    await assert.rejects(workspace.sendMessage({id:null,lead,text:'not sent'},null,null,{saveAsync:true,compactReceipt:true}),/No disk space/);
    assert.equal(workspace.getState().conversations.length,0);
    assert.equal(calls.length,0);
  } finally { await workspace.close(); }
});

test('live Codex sub-agent sends use only the registered child connection and preserve repeated messages', async t => {
  const gateTurn = gate();
  const workerId = '1c991678-ffee-4a1f-af15-2627c900af36';
  const sent = [];
  const { workspace, until, calls } = await open(tempDir(t), async ({ onEvent, registerNativeWorkerSteer }) => {
    onEvent({ type: 'codex_worker', worker: { id: workerId, label: 'Reviewer', status: 'running', progress: 'Checking assets' } });
    const release = registerNativeWorkerSteer(workerId, async entry => { sent.push(entry); return true; });
    await gateTurn.promise;
    release();
    return { text: 'Done', usage: {} };
  });
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id, lead });
    workspace.sendMessage({ id, text: 'Parent only' });
    await until(state => state.conversations[0].runs[0]?.nativeWorkers?.[0]?.status === 'running');
    const patch = { id, agentId: 'codex/' + workerId, followUpMode: 'steer', text: 'Child only' };
    const first = { id: '1c991678-ffee-4a1f-af15-2627c900af41' };
    const second = { id: '1c991678-ffee-4a1f-af15-2627c900af42' };
    const image = { id: 'image', name: 'preview.png', mime: 'image/png' };
    const options = { saveAsync: true, compactReceipt: true };
    const receipt = await workspace.sendAgentMessage({ ...patch, clientMessageId: first.id, attachments: [image] }, null, null, options);
    await workspace.sendAgentMessage({ ...patch, clientMessageId: second.id }, null, null, options);
    assert.equal(receipt.followUpResult.mode, 'steering');
    await until(state => state.conversations[0].agentChats?.[0].messages.length === 2);
    assert.deepEqual(sent.map(entry => entry.id), [first.id, second.id]);
    assert.deepEqual(sent[0].attachments, [image]);
    const view = await workspace.readCodexWorker({ id, workerId });
    assert.deepEqual(view.messages.filter(row => row.role === 'user').map(row => row.id), [first.id, second.id]);
    assert.deepEqual(view.messages.find(row => row.id === first.id).attachments, [image]);
    assert.ok(view.messages.some(row => row.text === 'Checking assets'));
    assert.ok(!JSON.stringify(view).includes('Parent only'));
    assert.deepEqual(workspace.getState().conversations[0].messages.map(row => row.text), ['Parent only']);
    await assert.rejects(workspace.sendAgentMessage({ ...patch, agentId: patch.agentId.replace(/6$/, '7') }), /confirm/);
    assert.equal(calls.length, 1);
  } finally { gateTurn.release(); await workspace.close(); }
});

test('native Codex worker queue waits for its writer and can steer a later message directly to the child', { timeout: 12000 }, async t => {
  const parentId = '1c991678-ffee-4a1f-af15-2627c900af35';
  const workerId = '1c991678-ffee-4a1f-af15-2627c900af36';
  const worker = { id: workerId, label: 'Reviewer', model: 'default', status: 'running', messages: [] };
  const gateTurn = gate();
  const sent = [];
  const { workspace, until, calls } = await open(tempDir(t), async ({ onEvent, registerNativeWorkerSteer }, n) => {
    onEvent({ type: 'native_session', sessionId: n === 1 ? parentId : workerId });
    if (n === 1) {
      onEvent({ type: 'codex_worker', worker: { ...worker } });
      const release = registerNativeWorkerSteer(workerId, async entry => { sent.push(entry.text); return true; });
      await gateTurn.promise;
      release();
      worker.status = 'completed';
      onEvent({ type: 'codex_worker', worker: { ...worker } });
    }
    return { text: n === 1 ? 'Parent done' : 'Child done', usage: {} };
  }, undefined, catalog, { getNativePreferences: () => ({ nativeSessions: true }), providerImport: { async codexWorkers(parent, selected) {
    return parent.id === parentId && selected === workerId ? [worker] : [];
  } } });
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id, lead });
    workspace.sendMessage({ id, text: 'Parent only' });
    await until(state => state.conversations[0].runs[0]?.nativeWorkers?.[0]?.status === 'running');
    const patch = { id, agentId: 'codex/' + workerId, followUpMode: 'queue' };
    const options = { saveAsync: true, compactReceipt: true };
    const file = { id: 'notes', name: 'notes.txt', mime: 'text/plain' };
    const receipt = await workspace.sendAgentMessage({ ...patch, text: 'Read after', attachments: [file] }, null, null, options);
    assert.equal(receipt.followUpResult.mode, 'queue');
    await workspace.sendAgentMessage({ ...patch, text: 'Review now' }, null, null, options);
    const lane = () => workspace.getState().conversations[0].agentChats[0];
    assert.deepEqual(lane().queuedMessages.map(entry => entry.text), ['Read after', 'Review now']);
    assert.equal(lane().messages.length, 0);
    assert.equal(calls.length, 1);
    assert.deepEqual(sent, []);
    workspace.steerQueuedMessage({ id, agentId: patch.agentId, messageId: lane().queuedMessages[1].id });
    await until(state => state.conversations[0].agentChats[0].messages.some(entry => entry.text === 'Review now'));
    assert.deepEqual(sent, ['Review now']);
    assert.equal(lane().queuedMessages.length, 1);
    assert.equal(calls.length, 1);
    gateTurn.release();
    await until(state => state.conversations[0].agentChats[0].runs.at(-1)?.finishedAt);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].nativeSession.id, workerId);
    assert.match(calls[1].prompt, /Read after/);
    assert.ok(calls[1].attachments.some(entry => entry.id === file.id));
    assert.equal(lane().queuedMessages.length, 0);
    assert.deepEqual(workspace.getState().conversations[0].messages.map(entry => entry.text), ['Parent only', 'Parent done']);
  } finally { gateTurn.release(); await workspace.close(); }
});

test('idle Codex worker resumes its own native thread, isolated from the main conversation', async t => {
  const parentId = '1c991678-ffee-4a1f-af15-2627c900af35';
  const workerId = '1c991678-ffee-4a1f-af15-2627c900af36';
  const worker = { id: workerId, label: 'Reviewer', model: 'default', status: 'completed', messages: [] };
  const dataDir = tempDir(t);
  let offline = false, savedHistory;
  const { workspace, until, calls, finished } = await open(dataDir, async ({ onEvent, workerHistory }, n) => {
    if (offline) {
      savedHistory = await workerHistory.read({ id: 'codex/' + workerId });
      return { text: 'Read saved history.' };
    }
    onEvent({ type: 'native_session', sessionId: n === 1 ? parentId : workerId });
    return { text: n === 1 ? 'Main answer' : 'Child answer', usage: {} };
  }, undefined, catalog, { getNativePreferences: () => ({ nativeSessions: true }), providerImport: { async codexWorkers(parent, selected) {
    if (offline) throw new Error('Provider offline.');
    return parent.id === parentId && selected === workerId ? [worker] : [];
  } } });
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id, lead });
    workspace.sendMessage({ id, text: 'Parent only' });
    await finished(id);
    const receipt = { id: '1c991678-ffee-4a1f-af15-2627c900af43' };
    const child = { id: 'codex/' + workerId, ...lead, reasoningMode: 'medium' };
    await workspace.updateSettings({ id, workerModel: child });
    assert.throws(() => workspace.updateSettings({ id, workerModel: { ...child, provider: 'claude' } }), /native Codex/);
    const image = { id: 'preview', mime: 'image/png', name: 'preview.png' };
    await workspace.sendAgentMessage({ id, agentId: 'codex/' + workerId, clientMessageId: receipt.id,
      text: 'Child only', attachments: [image] }, null, null, { saveAsync: true, compactReceipt: true });
    await until(state => state.conversations[0].agentChats?.[0]?.runs[0]?.finishedAt);
    const chat = workspace.getState().conversations[0];
    assert.equal(chat.agentChats[0].runs[0].error, undefined);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].nativeSession.id, workerId);
    assert.equal(calls[1].reasoningMode, 'medium');
    assert.doesNotMatch(calls[1].prompt, /Parent only/);
    assert.equal(chat.nativeSessions.codex.id, parentId);
    assert.equal(chat.messages.length, 2);
    worker.messages.push({ role: 'user', id: 'native', text: 'Child only' }, { role: 'assistant', id: 'native-response', text: 'Child answer' });
    const view = await workspace.readCodexWorker({ id, workerId });
    assert.deepEqual(view.messages.map(row => row.text), ['Child only', 'Child answer']);
    assert.equal(view.messages[0].id, receipt.id);
    assert.deepEqual(view.messages[0].attachments, [image]);
    assert.ok(calls[1].attachments.some(file => file.id === image.id));
    assert.equal(view.status, 'completed');
    offline = true;
    workspace.sendMessage({ id, text: 'Read the earlier worker.', lead: { provider: 'claude', model: 'default' }, autoDelegate: false });
    await finished(id);
    assert.equal(savedHistory.worker.model, 'default');
    assert.deepEqual(savedHistory.messages.map(row => row.text), ['Child only', 'Child answer']);
  } finally { await workspace.close(); }
});

test('Ctrl+Enter queues during live and completed questions and drains only after the answer', { timeout: 12000 }, async t => {
  const asked = gate(), finish = gate();
  const { workspace, calls, until } = await open(tempDir(t), async (input, index) => {
    if (index === 1) {
      await input.requestQuestion({ prompt: 'Which one?', options: ['A', 'B'], blocking: false }, input.signal);
      asked.release();
      await finish.promise;
    }
    return { text: 'Done.', usage: {} };
  });
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.sendMessage({ id, text: 'Check the preview.', lead, autoDelegate: false });
    await asked.promise;
    const chat = workspace.exportData({ id }).conversation;
    const [run] = chat.runs;
    const target = { id, runId: run.id, questionId: run.pendingQuestion.id };
    const queue = text => workspace.answerQuestion({ ...target, text }, { saveAsync: true, queueOnly: true });
    await queue('First separate request');
    assert.equal(run.pendingQuestion.answerPending, undefined);
    finish.release();
    await until(() => run.finishedAt);
    await queue('Second separate request');
    assert.equal(run.status, 'waiting_for_input');
    assert.equal(calls.length, 1);
    assert.deepEqual(chat.queuedMessages.map(entry => entry.text), ['First separate request', 'Second separate request']);
    assert.ok(chat.queuedMessages.every(entry => !entry.questionId));
    await workspace.answerQuestion({ ...target, text: 'A' }, { saveAsync: true });
    await until(() => chat.runs[3]?.finishedAt);
    assert.deepEqual(chat.messages.filter(m => m.role === 'user').map(m => m.text),
      ['Check the preview.', 'A', 'First separate request', 'Second separate request']);
    assert.equal(chat.queuedMessages.length, 0);
  } finally { finish.release(); await workspace.close(); }
});

test('agent messages to a sub-agent expire with the lead turn and never start work', { timeout: 8000 }, async t => {
  const workerDone = gate(), leadDone = gate(), sourceDone = gate();
  const agent = { id: 'lead', role: 'lead', label: 'Lead', ...lead };
  let messaging, workerCall;
  let turns = 0;
  const { workspace, until } = await open(tempDir(t), undefined, undefined, catalog, {
    orchestrator: { async run(call) {
      turns++;
      if (call.directWorker) {
        workerCall = call;
        call.onEvent({ type: 'agent_upsert', agent: { ...call.directWorker, role: 'worker', status: 'running' } });
        await workerDone.promise;
      } else {
        call.onEvent({ type: 'agent_upsert', agent });
        if (call.text === 'Lead work') await leadDone.promise;
        else { messaging = call.chatMessaging; await sourceDone.promise; }
      }
      return { text: 'Done.' };
    } },
  });
  try {
    workspace.updateAccessSettings({ accessMode: 'full' });
    const projectId = workspace.createProject({ name: 'Game' }).projects.at(-1).id;
    const targetId = workspace.createConversation({ projectId }).activeConversationId;
    workspace.updateSettings({ id: targetId, lead, workers: [worker] });
    const sourceId = workspace.createConversation({ projectId }).activeConversationId;
    workspace.sendAgentMessage({ id: targetId, agentId: worker.id, text: 'Worker task' });
    workspace.sendMessage({ id: targetId, text: 'Lead work', lead });
    workspace.sendMessage({ id: sourceId, text: 'Coordinate', lead });
    const receipt = await messaging.send({ agent, conversationId: targetId, agentId: worker.id, message: 'Too late' });
    assert.equal(receipt.status, 'steering');
    const target = () => workspace.getState().conversations.find(chat => chat.id === targetId);
    leadDone.release();
    await until(() => target().runs[0].status === 'completed');
    // The sub-agent is still running, but the message must no longer reach it.
    let delivered = 0;
    workerCall.registerSteer(worker.id, () => { delivered++; return true; });
    await workerCall.notifySteerReady(worker.id);
    assert.equal(delivered, 0);
    assert.equal(target().agentChats[0].queuedMessages[0].deliveryStatus, 'manual');
    assert.equal((await messaging.send({ agent, conversationId: targetId, agentId: worker.id, message: 'Again' })).status, 'unavailable');
    workerDone.release();
    await until(() => target().agentChats[0].runs[0].status === 'completed');
    assert.equal(target().agentChats[0].runs.length, 1);
    assert.equal(turns, 3);
  } finally {
    workerDone.release();
    leadDone.release();
    sourceDone.release();
    await workspace.close();
  }
});

test('stopping one sub-agent does not start queued work in any other sub-agent', { timeout: 8000 }, async t => {
  const second = { ...worker, id: 'second', label: 'Second' };
  const finish = gate();
  const started = [];
  const { workspace, until } = await open(tempDir(t), undefined, undefined, catalog, {
    orchestrator: { async run(call) {
      started.push(call.text);
      await Promise.race([finish.promise, new Promise((_, reject) =>
        call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true }))]);
      return { text: 'Done.' };
    } },
  });
  try {
    const id = workspace.createConversation().activeConversationId;
    workspace.updateSettings({ id, lead, workers: [worker, second] });
    workspace.sendAgentMessage({ id, agentId: worker.id, text: 'First task' });
    workspace.sendAgentMessage({ id, agentId: second.id, text: 'Second task' });
    workspace.sendAgentMessage({ id, agentId: second.id, text: 'Queued task', followUpMode: 'queue' });
    const chat = () => workspace.getState().conversations.find(item => item.id === id);
    const lane = agentId => chat().agentChats.find(item => item.id === agentId);
    workspace.cancelRun({ id, runId: lane(worker.id).runs[0].id });
    await until(() => lane(worker.id).runs[0].status === 'cancelled');
    assert.equal(lane(second.id).queuePaused, 'The turn was stopped.');
    finish.release();
    await until(() => lane(second.id).runs[0].status === 'completed');
    assert.deepEqual(started, ['First task', 'Second task']);
    assert.equal(lane(second.id).queuedMessages[0].text, 'Queued task');
  } finally {
    finish.release();
    await workspace.close();
  }
});

test('a slow save spaces out activity-only saves without delaying user actions', { timeout: 20000 }, async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  let clock = 0, writes = 0, writing = Promise.resolve(), onEvent;
  t.mock.method(performance, 'now', () => clock);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = gate(), finish = gate();
  const { workspace } = await open(dataDir, async input => {
    onEvent = input.onEvent;
    started.release();
    await finish.promise;
    return { text: 'Done' };
  }, undefined, catalog, { publishConversationUpdates: () => {}, store: { ...store, saveCheckpoint(state) {
    writes++;
    writing = store.saveCheckpoint(state).then(() => { clock += 20_000; });
    return writing;
  } } });
  async function after(milliseconds) {
    t.mock.timers.tick(milliseconds);
    await writing;
    await new Promise(setImmediate);
  }
  const id = workspace.sendMessage({ id: null, text: 'Stream a long reply.', lead }).activeConversationId;
  await started.promise;
  const rename = title => workspace.renameConversation({ id, title }, { compact: true });
  rename('One');
  await after(3000);
  const measured = writes;

  onEvent({ type: 'text_delta', text: 'activity' });
  await after(19_999);
  assert.equal(writes, measured, 'activity waits while saves are slow');
  await after(1);
  assert.equal(writes, measured + 1);

  onEvent({ type: 'text_delta', text: ' more' });
  rename('Two');
  await after(3000);
  assert.equal(writes, measured + 2, 'a user action does not wait behind the slow timer');
  assert.equal(store.load().conversations[0].title, 'Two');
  await after(60_000);
  assert.equal(writes, measured + 2);

  finish.release();
  await workspace.close();
});

test('desktop deletion keeps logs until the background save succeeds', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const id = 'background-delete';
  const sessionRoot = provider => path.join(dataDir, 'archive', provider);
  const log = path.join(sessionRoot('codex'), id, 'run-one', 'call-one.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, JSON.stringify({ type: 'session_started', version: 1, provider: 'codex',
    conversationId: id, runId: 'run-one', callId: 'call-one' }) + '\n');
  const { workspace } = await open(dataDir, undefined, undefined, catalog, { store, sessionRoot });
  workspace.migrateConversationStorage({ projects: [], conversations: [
    { id, title: 'Delete me', messages: [], runs: [] }, { id: 'keep', title: 'Keep', messages: [], runs: [] }] });
  const save = store.save, checkpoint = store.saveCheckpoint;
  const order = () => workspace.getState().conversations.map(chat => chat.id);
  const before = order();
  store.save = () => assert.fail('Desktop deletion must not save synchronously');

  store.saveCheckpoint = async () => { throw new Error('Disk full'); };
  await assert.rejects(workspace.deleteConversation({ id }, { background: true }), /Disk full/);
  assert.deepEqual(order(), before);
  assert.ok(fs.existsSync(log));
  assert.deepEqual(workspace.pendingRemovals(), []);

  const blocked = gate();
  store.saveCheckpoint = async state => { await blocked.promise; return checkpoint(state); };
  const deleting = workspace.deleteConversation({ id }, { background: true });
  assert.equal(workspace.deleteConversation({ id }, { background: true }), deleting);
  assert.deepEqual(order(), ['keep']);
  assert.deepEqual(workspace.pendingRemovals().map(chat => chat.id), [id]);
  assert.equal(workspace.canChangeConversationStorage(), false);
  await new Promise(setImmediate);
  assert.ok(fs.existsSync(log), 'logs stay until the deletion is saved');
  blocked.release();
  await deleting;
  assert.ok(!fs.existsSync(log));
  assert.deepEqual(store.load().conversations.map(chat => chat.id), ['keep']);
  assert.deepEqual(store.load().pendingLogDeletes, []);
  store.save = save;
  store.saveCheckpoint = checkpoint;
  await workspace.close();
});

test('desktop project and archive changes save without blocking', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const { workspace } = await open(dataDir, undefined, undefined, catalog, { store });
  workspace.migrateConversationStorage({ projects: [], conversations: [{ id: 'chat', title: 'Chat', messages: [], runs: [] }] });
  const save = store.save, checkpoint = store.saveCheckpoint;
  const background = { background: true };
  store.save = () => assert.fail('Unexpected synchronous save');
  const project = (await workspace.createProject({ name: 'First' }, background)).projects[0];
  await workspace.renameProject({ id: project.id, name: 'Renamed' }, background);
  assert.equal(store.load().projects[0].name, 'Renamed');
  store.save = save;
  workspace.moveConversation({ id: 'chat', projectId: project.id });
  store.save = () => assert.fail('Unexpected synchronous save');

  store.saveCheckpoint = async () => { throw new Error('Disk full'); };
  await assert.rejects(workspace.deleteProject({ id: project.id }, background), /Disk full/);
  assert.equal(workspace.getState().projects[0].id, project.id);
  assert.equal(workspace.getState().conversations[0].projectId, project.id);

  store.saveCheckpoint = checkpoint;
  await workspace.deleteProject({ id: project.id }, background);
  await workspace.archiveConversation({ id: 'chat', archived: true }, background);
  assert.deepEqual(store.load().projects, []);
  assert.equal(store.load().conversations[0].archived, true);
  assert.equal(store.load().conversations[0].projectId, null);
  store.save = save;
  await workspace.close();
});
