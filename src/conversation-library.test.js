'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSessionStore } = require('./session-store');
const { createWorkspace } = require('./workspace');
const { createOrchestrator } = require('./orchestration');
const { archiveProviders } = require('./provider-archive');
const { prepareConversationLogRemoval } = require('./conversation-logs');

function setup(t, answer = async () => ({ text: 'Done' }), extraProviders = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-library-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'Data');
  const sessionRoot = provider => path.join(root, '.' + provider, 'convoke', 'sessions');
  const catalog = ['claude', 'codex', ...extraProviders].map(id => ({ id, installed: true, authenticated: true, models: [{ id: 'model' }] }));
  const providers = archiveProviders({ providers: { list: async () => catalog, run: answer }, sessionRoot });
  const store = createSessionStore(dataDir);
  const workspace = createWorkspace({ store, dataDir, providers, sessionRoot, orchestrator: createOrchestrator({ providers }) });
  return { root, dataDir, store, sessionRoot, workspace };
}

async function waitFor(predicate) {
  for (let i = 0; i < 180; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Turn did not finish');
}

const lead = { provider: 'codex', model: 'model' };
const worker = { id: 'editor', label: 'Editor', instructions: 'Review wording', provider: 'claude', model: 'model' };

test('connected provider turns are persisted and permanent deletion removes their managed logs', async t => {
  const provider = 'connection-fixture';
  const { workspace, sessionRoot, store } = setup(t, undefined, [provider]);
  await workspace.refreshProviders();
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, lead: { provider, model: 'model' }, text: 'External model', autoDelegate: false });
  const run = workspace.exportData({ id }).conversation.runs[0];
  await waitFor(() => run.finishedAt);
  assert.equal(run.status, 'completed');
  assert.equal(run.archiveRoots[provider], sessionRoot(provider));
  const call = run.events.find(event => event.type === 'provider_call_started');
  const file = path.join(sessionRoot(provider), id, run.id, call.callId + '.jsonl');
  assert.ok(fs.existsSync(file));
  assert.equal(store.load().conversations[0].settings.lead.provider, provider);
  workspace.deleteConversation({ id });
  assert.ok(!fs.existsSync(file));
  await workspace.close();
});

test('archive and restore keep history and provider files, permanent delete removes only owned logs', async t => {
  const { dataDir, store, sessionRoot, workspace } = setup(t);
  await workspace.refreshProviders();
  const otherId = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id: otherId, text: 'Other task', lead, autoDelegate: false });
  const other = workspace.exportData({ id: otherId }).conversation;
  await waitFor(() => other.runs[0].finishedAt);
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Main task', lead, autoDelegate: false, workers: [worker] });
  const chat = workspace.exportData({ id }).conversation;
  await waitFor(() => chat.runs[0].finishedAt);
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Worker task' });
  await waitFor(() => chat.agentChats[0].runs[0].finishedAt);
  const protectedDir = workspace.workbenchDirectory({ id });
  const workFile = path.join(protectedDir, 'my-project.txt');
  fs.writeFileSync(workFile, 'Unrelated project file');
  const logs = [chat.runs[0], chat.agentChats[0].runs[0]].flatMap(run => run.events
    .filter(event => event.type === 'provider_call_started')
    .map(call => path.join(sessionRoot(call.provider), id, run.id, call.callId + '.jsonl')));
  assert.equal(logs.length, 3);
  const foreign = path.join(path.dirname(logs[0]), 'foreign.jsonl');
  fs.writeFileSync(foreign, JSON.stringify({ type: 'session_started', version: 1, provider: 'claude', conversationId: otherId }) + '\n');
  const unknown = path.join(path.dirname(logs[0]), 'notes.txt');
  fs.writeFileSync(unknown, 'Keep');
  assert.equal(workspace.archiveConversation({ id, archived: true }).activeConversationId, otherId);
  assert.ok(logs.every(file => fs.existsSync(file)));
  assert.equal(store.load().conversations.find(item => item.id === id).archived, true);
  workspace.selectConversation({ id });
  assert.throws(() => workspace.sendMessage({ id, text: 'Archived' }), /Restore/);
  assert.throws(() => workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Archived' }), /Restore/);
  workspace.archiveConversation({ id, archived: false });
  assert.equal(chat.messages.at(-1).text, 'Done');
  const otherCall = other.runs[0].events.find(event => event.type === 'provider_call_started');
  const otherLog = path.join(sessionRoot(otherCall.provider), otherId, other.runs[0].id, otherCall.callId + '.jsonl');
  workspace.deleteConversation({ id });
  assert.equal(store.load().activeConversationId, otherId);
  assert.deepEqual(store.load().conversations.map(item => item.id), [otherId]);
  assert.ok(logs.every(file => !fs.existsSync(file)));
  for (const preserved of [foreign, unknown, otherLog, workFile, path.join(dataDir, 'sessions.json')]) assert.ok(fs.existsSync(preserved));
  await workspace.close();
});

test('active turns prevent archive and deletion, and explicit read state survives updates and reopens', async t => {
  let finish;
  const { workspace, store } = setup(t, () => new Promise(resolve => { finish = resolve; }));
  await workspace.refreshProviders();
  const id = workspace.createConversation().activeConversationId;
  const chat = workspace.exportData({ id }).conversation;
  workspace.selectConversation({ id, markRead: true });
  workspace.updateSettings({ id, workers: [worker] });
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'First turn' });
  await waitFor(() => finish);
  assert.throws(() => workspace.deleteConversation({ id }), /running turn/);
  assert.throws(() => workspace.archiveConversation({ id, archived: true }), /running turn/);
  finish({ text: 'First reply' });
  await waitFor(() => chat.agentChats[0].runs[0].finishedAt);
  assert.equal(chat.unreadCompletion, true);
  workspace.selectConversation({ id });
  assert.equal(chat.unreadCompletion, true);
  workspace.selectConversation({ id, markRead: true });
  assert.ok(chat.readAt);
  assert.equal(store.load().conversations[0].unreadCompletion, false);
  finish = undefined;
  workspace.sendMessage({ id, text: 'Second turn', lead, workers: [], autoDelegate: false });
  await waitFor(() => finish);
  finish({ text: 'Main reply' });
  await waitFor(() => chat.runs[0].finishedAt);
  await workspace.close();
  assert.equal(store.load().conversations[0].unreadCompletion, true);
});

test('unsafe session ids and linked run directories never traverse outside the managed root', t => {
  const { root, sessionRoot } = setup(t);
  const roots = { claude: [sessionRoot('claude')] };
  assert.throws(() => prepareConversationLogRemoval('../other', roots), /Invalid/);
  const chat = path.join(sessionRoot('claude'), 'chat');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(chat, { recursive: true });
  fs.mkdirSync(outside);
  const file = path.join(outside, 'call.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'session_started', version: 1, provider: 'claude', conversationId: 'chat', runId: 'run', callId: 'call' }) + '\n');
  fs.symlinkSync(outside, path.join(chat, 'run'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => prepareConversationLogRemoval('chat', roots), /Unsafe/);
  assert.ok(fs.existsSync(file));
});

test('an index save failure preserves both provider files, live selection and the original persisted record', async t => {
  const { workspace, store, sessionRoot } = setup(t);
  await workspace.refreshProviders();
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Check both providers', lead, workers: [worker], autoDelegate: false });
  const run = workspace.exportData({ id }).conversation.runs[0];
  await waitFor(() => run.finishedAt);
  const original = store.load();
  const files = run.events.filter(event => event.type === 'provider_call_started').map(call => {
    const file = path.join(sessionRoot(call.provider), id, run.id, call.callId + '.jsonl');
    return [file, fs.readFileSync(file)];
  });
  const save = store.save;
  store.save = () => { throw new Error('Simulated full index volume'); };
  assert.throws(() => workspace.deleteConversation({ id }), /full index volume/);
  assert.deepEqual(store.load(), original);
  assert.equal(workspace.getState().activeConversationId, id);
  assert.equal(workspace.exportData({ id }).conversation.runs[0].id, run.id);
  for (const [file, contents] of files) assert.deepEqual(fs.readFileSync(file), contents);
  store.save = save;
  workspace.deleteConversation({ id });
  assert.ok(files.every(([file]) => !fs.existsSync(file)));
  await workspace.close();
});

test('a committed deletion with an interrupted log purge safely resumes on reopen', async t => {
  const { workspace, store, sessionRoot, dataDir } = setup(t);
  await workspace.refreshProviders();
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Save a local log', lead, autoDelegate: false });
  const run = workspace.exportData({ id }).conversation.runs[0];
  await waitFor(() => run.finishedAt);
  const call = run.events.find(event => event.type === 'provider_call_started');
  const target = path.join(sessionRoot(call.provider), id, run.id, call.callId + '.jsonl');
  const unrelated = path.join(path.dirname(target), 'notes.txt');
  fs.writeFileSync(unrelated, 'Keep');
  const unlink = fs.unlinkSync;
  try {
    fs.unlinkSync = file => {
      if (file === target) throw new Error('Simulated locked provider file');
      return unlink(file);
    };
    assert.throws(() => workspace.deleteConversation({ id }), /locked provider file/);
  } finally { fs.unlinkSync = unlink; }
  assert.ok(fs.existsSync(target));
  assert.deepEqual(store.load().conversations, []);
  assert.equal(store.load().pendingLogDeletes[0].id, id);
  await workspace.close();
  const reopened = createWorkspace({ store, dataDir, sessionRoot });
  assert.deepEqual(store.load().pendingLogDeletes, []);
  assert.ok(!fs.existsSync(target));
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'Keep');
  await reopened.close();
});
