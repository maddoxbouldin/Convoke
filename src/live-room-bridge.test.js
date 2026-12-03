'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { createLiveRoomBridge, publicTranscript } = require('./live-room-bridge');
const { createSessionStore } = require('./session-store');
const { createWorkspace } = require('./workspace');
const { createOrchestrator } = require('./orchestration');

const selection = { provider: 'codex', model: 'fixture-lead' };
const catalog = [{ id: 'codex', installed: true, authenticated: true, models: [{ id: 'fixture-lead', isDefault: true }] }];
const apiLead = { provider: 'connection-api', model: 'fixture-api-lead' };
const guestCatalog = ['claude', 'connection-api'].map(id => ({ id, installed: true, authenticated: true, models: [{ id: 'fixture-worker' }] }));

async function until(predicate) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const result = predicate();
    if (result) return result;
    await delay(15);
  }
  assert.fail('Timed out waiting for Live Room state');
}

test('drafts produce no saved chat until a valid first send', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-new-draft-'));
  const store = createSessionStore(dataDir);
  const providers = { list: async () => catalog, run: async () => ({ text: 'Fixture reply' }) };
  const workspace = createWorkspace({ store, dataDir, providers, orchestrator: createOrchestrator({ providers }) });
  t.after(async () => { await workspace.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  const project = workspace.createProject({ name: 'Draft project' }).projects[0];
  workspace.selectConversation({ id: null });
  workspace.selectConversation({ id: null });
  assert.equal(store.load().conversations.length, 0);
  assert.throws(() => workspace.sendMessage({ id: null, projectId: project.id, text: 'draft', lead: selection }));
  assert.equal(store.load().conversations.length, 0);
  await workspace.refreshProviders();
  const started = workspace.sendMessage({ id: null, projectId: project.id, text: 'First sent message', lead: selection, autoDelegate: false });
  assert.equal(started.conversations.length, 1);
  assert.equal(started.conversations[0].projectId, project.id);
  assert.equal(started.conversations[0].id, started.activeConversationId);
  assert.equal(store.load().conversations[0].messages[0].text, 'First sent message');
  await until(() => workspace.getState().conversations[0].messages.length === 2);
});

test('a real TCP project room preserves subscription ownership and saves approved text-only API results', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-live-room-bridge-'));
  const calls = [];
  const guestCalls = [];
  const errors = [];
  const providers = { list: async () => [...catalog, { id: apiLead.provider, installed: true, authenticated: true, models: [{ id: apiLead.model }] }],
    run: async options => { calls.push(options); return { text: 'Host fixture answer' }; } };
  let host;
  const workspace = createWorkspace({ store: createSessionStore(dataDir), dataDir, providers,
    orchestrator: createOrchestrator({ providers, getInstructions: () => 'PERSONAL INSTRUCTIONS' }),
    isShared: chat => host?.isShared(chat), publish: () => host?.refreshSoon() });
  host = createLiveRoomBridge({ workspace, providers, dataDir, publish() {}, notifyError: message => errors.push(message) });
  const guest = createLiveRoomBridge({ dataDir, workspace: { getState: () => ({ providers: guestCatalog }) },
    providers: { run: async options => { guestCalls.push(options); return { text: 'Guest fixture answer' }; } },
    publish() {}, notifyError: message => errors.push(message), confirm: request => request.name === 'Host' });
  t.after(async () => { host.leave(); guest.leave(); await workspace.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  const project = workspace.createProject({ name: 'Shared project' }).projects[0];
  const unshared = workspace.createConversation().activeConversationId;
  await workspace.refreshProviders();
  workspace.updateAccessSettings({ accessMode: 'full' });
  workspace.updateSettings({ id: unshared, lead: selection });
  const { invite } = await host.host({ name: 'Host', scope: { type: 'project', id: project.id }, address: '127.0.0.1' });
  const member = await guest.join({ name: 'Guest', invite });
  assert.deepEqual(member.transcript.chats, []);
  await guest.send({ chatId: null, text: 'Open a shared chat' });
  const chat = await until(() => guest.state().transcript.chats.find(row => row.messages.some(message => message.content === 'Open a shared chat')));
  assert.equal(chat.messages[0].author, 'Guest');
  assert.equal(calls.length, 0);
  await host.send({ chatId: chat.id, text: 'Host starts a turn' });
  await until(() => guest.state().transcript.chats[0].messages.at(-1).content === 'Host fixture answer');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, 'codex');
  assert.equal(calls[0].accessMode, 'ask');
  assert.equal(calls[0].toolsDisabled, true);
  assert.equal(calls[0].approveAction, undefined);
  assert.doesNotMatch(calls[0].prompt, /PERSONAL INSTRUCTIONS/);
  await assert.rejects(guest.send({ chatId: unshared, text: 'Private chat' }), /outside the shared room/);

  workspace.updateSettings({ id: chat.id, lead: apiLead });
  await guest.send({ chatId: chat.id, text: 'Ask an API model' });
  await until(() => guest.state().transcript.chats[0].messages.filter(message => message.content === 'Host fixture answer').length === 2);
  assert.equal(calls[1].provider, apiLead.provider);

  assert.throws(() => guest.contribute({ models: [{ providerId: 'claude', model: 'fixture-worker' }] }), /API key or a local model/);
  assert.throws(() => host.requestWorker({ providerId: 'codex' }), /API key or a local model/);
  guest.contribute({ models: [{ providerId: 'connection-api', model: 'fixture-worker' }] });
  const peer = await until(() => host.state().peers.find(person => person.id === member.selfId && person.models.length));
  await host.requestWorker({ peerId: peer.id, chatId: chat.id, providerId: 'connection-api', model: 'fixture-worker', prompt: 'Give a second answer' });
  const stored = workspace.getState().conversations.find(entry => entry.id === chat.id);
  const response = stored.messages.at(-1);
  assert.equal(response.text, 'Guest fixture answer');
  assert.equal(response.participant.model, 'fixture-worker');
  assert.equal(guestCalls.length, 1);
  assert.equal(guestCalls[0].toolsDisabled, true);
  assert.match(guestCalls[0].prompt, /Host fixture answer/);
  await until(() => guest.state().transcript.chats[0].messages.at(-1).content === 'Guest fixture answer');
  assert.deepEqual(errors, []);
});

test('room snapshots contain only chat text and the visible author', () => {
  const state = { conversations: [
    { id: 'shared', title: 'Shared', projectId: 'p', cwd: 'private path', messages: [{ role: 'user', text: 'Hello', attachments: ['private'], participant: { name: 'Morgan', id: 'private' } }] },
    { id: 'unshared', title: 'Other', projectId: 'q', messages: [] },
    { id: 'archived', title: 'Archived', projectId: 'p', archived: true, messages: [] },
  ] };
  assert.deepEqual(publicTranscript(state, { type: 'project', id: 'p' }), { chats: [{ id: 'shared', title: 'Shared', messages: [{ role: 'user', content: 'Hello', author: 'Morgan' }] }] });
});
