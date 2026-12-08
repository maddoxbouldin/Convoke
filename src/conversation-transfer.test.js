'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { exportConversationTransfer, importConversationTransfer } = require('./conversation-transfer');
const { nativeTransferDestination, rebaseNativeTransferLinks } = require('./conversation-transfer-native');

const threadId = '39e1079e-2291-4e71-b061-9fb66484e685';
const attachmentId = '450c265f-35b5-432f-8555-d49df6170d93';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-conversation-transfer-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sourceHome = path.join(root, 'source-codex');
  const targetHome = path.join(root, 'target-codex');
  const relativePath = `sessions/2026/12/07/rollout-2026-12-07T00-00-00-${threadId}.jsonl`;
  const sourcePath = path.join(sourceHome, ...relativePath.split('/'));
  const sourceAttachmentDirectory = path.join(root, 'source-attachments');
  const attachmentDirectory = path.join(root, 'target-attachments');
  const attachment = attachmentId + '.blob';
  await fs.mkdir(path.dirname(sourcePath), { recursive: true });
  await fs.mkdir(sourceAttachmentDirectory);
  await fs.writeFile(sourcePath, '{"type":"session_meta","payload":{"id":"' + threadId + '"}}\n');
  await fs.writeFile(path.join(sourceAttachmentDirectory, attachment), 'Version attachment');
  const stat = await fs.stat(sourcePath, { bigint: true });
  const stamp = Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map(key => [key, String(stat[key])]));
  const project = { id: 'project', name: 'Example' };
  const chat = { id: 'saved-chat', title: 'Example chat', projectId: project.id,
    nativeSessions: { codex: { id: threadId, kind: 'codex', home: sourceHome } },
    settings: { lead: { provider: 'codex', model: 'default' }, workers: [] },
    messages: [{ id: 'current', role: 'user', text: 'Current prompt' }],
    runs: [{ id: 'turn', agents: [], events: [], usage: { totalTokens: 5 } }],
    agentChats: [{ id: 'worker', messages: [{ id: 'worker-message', text: 'Worker response' }], runs: [] }],
    messageVersions: [{ id: 'versions', editions: [{ messageId: 'old', history: { runs: [], messages: [
      { id: 'old', text: 'Earlier prompt with a file', attachments: [{ id: attachmentId }] },
    ] } }] }],
  };
  const file = { provider: 'codex', nativeId: threadId, relativePath, sourceHome, sourcePath, stamp };
  const archive = path.join(root, 'transfer.zip');
  const received = [];
  const homes = { codex: targetHome };
  const targetPath = path.join(targetHome, ...relativePath.split('/'));
  return { chat, archive, file, targetHome, targetPath, attachmentDirectory, attachment, received,
    export(moveOriginals = false, mayMove = async () => true) {
      return exportConversationTransfer(archive, { snapshot: { conversations: [chat], projects: [project] },
        attachmentDirectory: sourceAttachmentDirectory, collectNative: async () => ({ files: [file] }), moveOriginals, mayMove });
    },
    import(options = {}) {
      return importConversationTransfer(archive, {
        attachmentDirectory,
        nativeDestination: item => nativeTransferDestination(item.provider, item.relativePath, { homes, createDirectories: true }),
        rebaseLinks: (conversations, files) => rebaseNativeTransferLinks(conversations, files, { homes }),
        installConversations({ conversations, projects }) {
          assert.deepEqual(projects, [project]);
          const previous = received.length;
          for (const conversation of conversations) if (!received.some(row => row.id === conversation.id)) received.push(conversation);
          return { migrated: received.length - previous, skipped: conversations.length - (received.length - previous) };
        },
        importUnlistedCodex: async () => 0,
        ...options,
      });
    },
  };
}

test('a conversation ZIP restores native logs, linked paths, agent history, usage and earlier version attachments', async t => {
  const copy = await fixture(t);
  assert.deepEqual(await copy.export(), { conversationCount: 1, nativeSessionCount: 1, movedCount: 0, warnings: [] });
  assert.equal((await fs.stat(copy.file.sourcePath)).isFile(), true);
  const result = await copy.import();
  assert.equal(result.conversationCount, 1);
  assert.equal(result.nativeSessionCount, 1);
  assert.equal(copy.received[0].nativeSessions.codex.home, copy.targetHome);
  assert.deepEqual(copy.received[0].agentChats, copy.chat.agentChats);
  assert.deepEqual(copy.received[0].runs[0].usage, copy.chat.runs[0].usage);
  assert.equal(await fs.readFile(path.join(copy.attachmentDirectory, copy.attachment), 'utf8'), 'Version attachment');
  assert.equal(await fs.readFile(copy.targetPath, 'utf8'), await fs.readFile(copy.file.sourcePath, 'utf8'));
  assert.equal((await copy.import()).skippedCount, 1);
});

test('move export keeps in-use originals and removes only bytes validated in the finished ZIP', async t => {
  const copy = await fixture(t);
  const inUse = await copy.export(true, async () => false);
  assert.equal(inUse.movedCount, 0);
  assert.match(inUse.warnings[0], /left in place/);
  const moved = await copy.export(true);
  assert.equal(moved.movedCount, 1);
  await assert.rejects(fs.stat(copy.file.sourcePath), { code: 'ENOENT' });
  await copy.import();
  assert.match(await fs.readFile(copy.targetPath, 'utf8'), new RegExp(threadId));
});

test('a native transcript changed after ZIP verification stays at its original location', async t => {
  const copy = await fixture(t);
  const lateContent = '\nAdditional native history';
  const result = await copy.export(true, async () => {
    await fs.appendFile(copy.file.sourcePath, lateContent);
    return true;
  });
  assert.equal(result.movedCount, 0);
  assert.equal((await fs.readFile(copy.file.sourcePath, 'utf8')).endsWith(lateContent), true);
  await copy.import();
  assert.equal((await fs.readFile(copy.targetPath, 'utf8')).endsWith(lateContent), false);
});

test('ZIP import leaves an existing provider log intact and rolls back new files if saving chats fails', async t => {
  const copy = await fixture(t);
  await copy.export();
  await fs.mkdir(path.dirname(copy.targetPath), { recursive: true });
  await fs.writeFile(copy.targetPath, 'Different local transcript');
  await assert.rejects(copy.import({ installConversations() { throw new Error('Disk full'); } }), /Disk full/);
  assert.equal(await fs.readFile(copy.targetPath, 'utf8'), 'Different local transcript');
  await assert.rejects(fs.stat(path.join(copy.attachmentDirectory, copy.attachment)), { code: 'ENOENT' });
  const imported = await copy.import();
  assert.equal(imported.nativeSessionCount, 0);
  assert.match(imported.warnings[0], /existing provider/);
  assert.equal(await fs.readFile(copy.targetPath, 'utf8'), 'Different local transcript');
});
