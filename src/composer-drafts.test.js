'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createComposerDrafts } = require('./composer-drafts');

const lead = { conversationId: 'chat-a', agentId: null };
const worker = { conversationId: 'chat-a', agentId: 'agent-a' };
const fresh = { conversationId: null, agentId: null };
const blankChat = { id: 'chat-a', agentChats: [{ id: 'agent-a' }] };

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-composer-drafts-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { reopen: () => createComposerDrafts(directory), directory };
}

test('drafts survive reopening and stay scoped to each chat, worker, and profile', async t => {
  const { reopen, directory } = await fixture(t);
  const other = await fixture(t);
  const drafts = reopen();
  await Promise.all([
    drafts.save(lead, 'first lead text'),
    drafts.save(lead, 'latest lead text'),
    drafts.save(worker, 'worker text'),
    drafts.save(fresh, 'new chat text'),
  ]);
  await drafts.flush();

  const restarted = reopen();
  assert.deepEqual(await restarted.restore(() => [blankChat]), [
    { ...lead, text: 'latest lead text' },
    { ...worker, text: 'worker text' },
    { ...fresh, text: 'new chat text' },
  ]);
  assert.deepEqual(await other.reopen().restore(() => [blankChat]), []);
  await restarted.removeConversation('chat-a');
  assert.deepEqual(await reopen().restore(() => []), [{ ...fresh, text: 'new chat text' }]);
  await restarted.save(fresh, '');
  await assert.rejects(fs.stat(path.join(directory, 'composer-drafts.json')), { code: 'ENOENT' });
});

test('an interrupted send restores its draft unless a newer draft exists', async t => {
  const { reopen } = await fixture(t);
  const drafts = reopen();
  await drafts.save(lead, 'lead send');
  await drafts.beginSend(lead, 'lead-send-id', 'lead send');
  await drafts.save(worker, 'worker send');
  await drafts.beginSend(worker, 'worker-send-id', 'worker send');
  await drafts.save(worker, 'new text in worker lane');

  assert.deepEqual(await reopen().restore(() => [blankChat]), [
    { ...lead, text: 'lead send' },
    { ...worker, text: 'new text in worker lane' },
  ]);
});

test('drafts for conversations in an unmounted folder survive opening another folder', async t => {
  const { reopen } = await fixture(t);
  const drafts = reopen();
  await drafts.save(lead, 'draft in original conversation storage');
  await drafts.save(fresh, 'new chat draft');
  assert.deepEqual(await reopen().restore(() => [], { retainMissing: true }), [{ ...fresh, text: 'new chat draft' }]);
  assert.deepEqual(await reopen().restore(() => [blankChat], { retainMissing: true }), [
    { ...lead, text: 'draft in original conversation storage' },
    { ...fresh, text: 'new chat draft' },
  ]);
});

test('committed and queued sends do not reappear after an interrupted acknowledgement', async t => {
  const { reopen } = await fixture(t);
  const drafts = reopen();
  await drafts.beginSend(lead, 'queued-id', 'lead send');
  await drafts.beginSend(worker, 'delivered-id', 'worker send');
  await drafts.beginSend(fresh, 'new-message-id', 'new chat send');
  await drafts.save(worker, 'new worker draft');

  const chats = [{
    id: 'chat-a',
    queuedMessages: [{ id: 'queued-id' }],
    agentChats: [{ id: 'agent-a', messages: [{ id: 'delivered-id' }] }],
  }, { id: 'new-chat', messages: [{ id: 'new-message-id' }] }];
  assert.deepEqual(await reopen().restore(() => chats), [{ ...worker, text: 'new worker draft' }]);
});

test('send acknowledgement and failure preserve only the appropriate text', async t => {
  const { reopen } = await fixture(t);
  const drafts = reopen();
  await drafts.beginSend(lead, 'lead-id', 'accepted');
  await drafts.finishSend(lead, 'lead-id', true);
  await drafts.beginSend(worker, 'worker-id', 'retry text');
  await drafts.finishSend(worker, 'worker-id', false);
  await drafts.beginSend(fresh, 'fresh-id', 'stale text');
  await drafts.save(fresh, 'newer text');
  await drafts.finishSend(fresh, 'fresh-id', false);

  assert.deepEqual(await reopen().restore(() => [blankChat]), [
    { ...worker, text: 'retry text' },
    { ...fresh, text: 'newer text' },
  ]);
});
