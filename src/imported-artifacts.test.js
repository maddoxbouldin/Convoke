'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { canArchiveImportedCodexArtifact } = require('./imported-artifacts');
const { digest } = require('./native-conversations');
const { createProviderImport } = require('./provider-import');
const { createSessionStore } = require('./session-store');
const { createWorkspace } = require('./workspace');

const nativeId = '51c74330-850f-4a8b-b18a-a4dfb470b012';
const sourceTitle = 'Imported provider side chat';
const confirmedArtifact = { nativeId, sourceTitle };
const nativeSource = { providerId: 'codex', id: nativeId, key: 'provider-item' };

function importedChat(patch = {}) {
  return {
    id: 'local-chat', title: sourceTitle, titleEdited: true,
    importedFrom: { providerId: 'codex', id: digest('codex:' + nativeId) },
    nativeSessions: { codex: { id: nativeId, adopted: true } },
    runs: [], messages: [{ id: 'imported-message', role: 'user', nativeSource }], ...patch,
  };
}

test('only automatically archives an untouched or unloaded imported Codex artifact', () => {
  assert.equal(canArchiveImportedCodexArtifact(importedChat(), confirmedArtifact), true);
  assert.equal(canArchiveImportedCodexArtifact(importedChat({ messages: [] }), confirmedArtifact), true);
  assert.equal(canArchiveImportedCodexArtifact(importedChat(), { ...confirmedArtifact, nativeId: 'other' }), false);
  assert.equal(canArchiveImportedCodexArtifact(importedChat(), { nativeId }), false);
  assert.equal(canArchiveImportedCodexArtifact(importedChat({ nativeSessions: undefined }), confirmedArtifact), false);
  assert.equal(canArchiveImportedCodexArtifact(importedChat({ nativeSessions: { codex: { id: 42, adopted: true } } }), confirmedArtifact), false);
  assert.equal(canArchiveImportedCodexArtifact(importedChat({
    messages: [{ id: 'legacy-message', role: 'user' }],
  }), confirmedArtifact), false);
});

test('keeps imported artifacts with local work, user changes, or dependent chats', () => {
  for (const patch of [
    { title: 'User renamed this' }, { localTitleEdited: true }, { pinned: true }, { archivedImportedArtifact: true },
    { queuedMessages: [{ text: 'Keep my draft' }] }, { markedUnread: true },
    { messages: [{ id: 'added-locally', role: 'user' }] },
    { messages: [{ id: 'imported', nativeSource, attachments: [{ kind: 'selection' }] }] },
    { messages: [{ id: 'foreign', nativeSource: { ...nativeSource, id: 'different-provider-chat' } }] },
    { runs: [{ id: 'local-run', status: 'completed' }] }, { messageVersions: [{ editions: [{}] }] },
    { branchOf: { id: 'parent' } }, { agentChats: [{}] }, { settings: { workers: [{}] } }, { annotations: [{}] },
  ]) assert.equal(canArchiveImportedCodexArtifact(importedChat(patch), confirmedArtifact), false, Object.keys(patch).join());

  for (const context of [{ activeConversationId: 'local-chat' }, { hasChild: true }, { isShared: true }]) {
    assert.equal(canArchiveImportedCodexArtifact(importedChat(), confirmedArtifact, context), false);
  }
});

test('import cleanup archives a verified legacy attachment and preserves its main chat and the provider files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-imported-artifact-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const home = path.join(root, 'codex');
  const parentId = '51c74330-850f-4a8b-b18a-a4dfb470b013';
  fs.mkdirSync(home);
  const stateFile = path.join(home, 'state_5.sqlite');
  const index = path.join(home, 'session_index.jsonl');
  const db = new DatabaseSync(stateFile);
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, attached_thread_parent_id TEXT, title TEXT)');
  db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(nativeId, parentId, 'System-generated title');
  db.close();
  fs.writeFileSync(index, JSON.stringify({ id: nativeId, thread_name: sourceTitle }) + '\n');
  const original = fs.readFileSync(stateFile);
  const store = createSessionStore(dataDir);
  const child = importedChat({ nativeSessions: { codex: { id: nativeId, home, adopted: true } } });
  const parent = { id: 'main-chat', title: 'Original chat', titleEdited: true, runs: [], messages: [],
    nativeSessions: { codex: { id: parentId, home, adopted: true } } };
  const workspace = createWorkspace({ store, dataDir, providerImport: createProviderImport({ dataDir, homes: { codex: home } }),
    savedState: { ...store.load(), conversations: [parent, child], activeConversationId: parent.id } });

  await workspace.listProviderConversations({ providerId: 'codex' });
  const archived = store.load().conversations.find(chat => chat.id === child.id);
  assert.equal(archived.archived, true);
  assert.deepEqual(archived.messages, child.messages);
  assert.equal(store.load().activeConversationId, parent.id);
  assert.equal(store.load().conversations[0].archived, undefined);
  assert.deepEqual(fs.readFileSync(stateFile), original);

  workspace.archiveConversation({ id: child.id, archived: false });
  await workspace.listProviderConversations({ providerId: 'codex' });
  assert.equal(store.load().conversations.find(chat => chat.id === child.id).archived, false);
  await workspace.close();
});

test('legacy plugin setup is removed and genuine imported chats regain their titles and source links', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-imported-title-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const home = path.join(root, 'codex');
  fs.mkdirSync(home);
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  const pendingNativeId = '51c74330-850f-4a8b-b18a-a4dfb470b044';
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, first_user_message TEXT)');
  const add = db.prepare('INSERT INTO threads VALUES (?, ?, ?)');
  add.run(nativeId, 'Original Codex title', 'Check the wind shader');
  add.run(pendingNativeId, 'Pending transcript title', 'Check the lighting');
  db.close();
  const oldTitle = '<recommended_plugins> Here is a list of plugins that are available but…';
  const envelope = '<recommended_plugins>\nHere is a list of plugins that are available but not installed.\n' +
    'Use install_plugin if needed.\n\n## Plugins\n- `fixture`\n</recommended_plugins>\n\n' +
    '# AGENTS.md instructions for /fixture\n\n<INSTRUCTIONS>\nExample instructions.\n</INSTRUCTIONS>\n\n' +
    '<environment_context>\n<cwd>/fixture</cwd>\n</environment_context>';
  const generated = { id: 'setup', role: 'user', text: envelope, nativeSource };
  const typed = { id: 'prompt', role: 'user', text: 'Check the wind shader', nativeSource: { ...nativeSource, key: 'user' } };
  const linked = importedChat({ title: oldTitle, messages: [generated, typed],
    nativeSessions: { codex: { id: nativeId, home, adopted: true, lastMessageId: typed.id } } });
  const pending = importedChat({ id: 'pending', title: oldTitle, messages: [],
    importedFrom: { providerId: 'codex', id: digest('codex:' + pendingNativeId) },
    nativeSessions: { codex: { id: pendingNativeId, home, adopted: true, historyPending: true } } });
  const copy = importedChat({ id: 'copied', title: oldTitle, nativeSessions: undefined,
    messages: [{ id: 'original-copy', role: 'user', text: 'Inspect the lighting' }] });
  const literal = importedChat({ id: 'literal', title: oldTitle, nativeSessions: undefined,
    messages: [{ id: 'typed', role: 'user', text: envelope, explicitUserText: true }] });
  const store = createSessionStore(dataDir);
  const workspace = createWorkspace({ store, dataDir, providerImport: createProviderImport({ dataDir, homes: { codex: home } }),
    savedState: { ...store.load(), conversations: [linked, pending, copy, literal], activeConversationId: linked.id } });

  await workspace.listProviderConversations({ providerId: 'codex' });
  const repaired = store.load();
  assert.deepEqual(repaired.conversations.map(chat => [chat.id, chat.title, chat.archived]), [
    [linked.id, 'Original Codex title', undefined], [pending.id, 'Pending transcript title', undefined],
    [copy.id, 'Inspect the lighting', undefined], [literal.id, oldTitle, undefined],
  ]);
  assert.deepEqual(repaired.conversations[0].messages, [typed]);
  assert.equal(repaired.conversations[0].nativeSessions.codex.lastMessageId, typed.id);
  assert.deepEqual(repaired.conversations[1].nativeSessions, pending.nativeSessions);
  assert.deepEqual(repaired.conversations[3].messages, literal.messages);
  assert.equal(repaired.activeConversationId, linked.id);
  await workspace.close();
});
