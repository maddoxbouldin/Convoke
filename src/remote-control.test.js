'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createReplyMedia } = require('./reply-media');
const { createAttachmentStore } = require('./attachments');
const { test } = require('node:test');
const { createRemoteControl } = require('./remote-control');
const { ROOM_PATH } = require('./live-room-internet');

const API = '/remote/api/chats';
const LAN = [{ address: '127.0.0.1', label: 'Fixture local network' }];
const DATE = '2026-12-01T12:00:00.000Z';

function createFixture(t, options = {}) {
  const conversations = [
    { id: 'first', title: 'First chat', updatedAt: DATE, cwd: 'private-folder', runs: [], messages: [] },
    { id: 'second', title: 'Second chat', updatedAt: DATE, runs: [], messages: [] },
    { id: 'archived', title: 'Archived chat', updatedAt: DATE, archived: true, runs: [], messages: [] }
  ];
  const remote = createRemoteControl({
    workspace: {
      getState: () => ({ conversations, pendingApprovals: ['private-approval'] }),
      sendRemoteText: ({ id, text, active, signal }) => {
        assert.ok(active());
        assert.ok(!signal.aborted);
        conversations.find(chat => chat.id === id).messages.push({ role: 'user', text, createdAt: DATE });
        return { finished: Promise.resolve() };
      },
      ...options.workspace
    },
    networkAddresses: () => LAN,
    ...options.remote
  });
  t.after(() => remote.close());
  return { remote, conversations };
}

function credentials(state) {
  const url = new URL(state.url);
  const fragment = new URLSearchParams(url.hash.slice(1));
  return { origin: url.origin, key: fragment.get('key'), chat: fragment.get('chat') };
}

function api(origin, route, key, options = {}) {
  const headers = new Headers(options.headers);
  if (key) headers.set('Authorization', 'Bearer ' + key);
  return fetch(origin + route, { ...options, headers, signal: AbortSignal.timeout(3000) });
}

function send(origin, id, key, body) {
  return api(origin, API + '/' + id + '/messages', key, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
}

test('phone streams large files intact and discards unfinished uploads', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-stream-'));
  const attachmentStore = createAttachmentStore(root);
  t.after(async () => { await attachmentStore.close(); await fs.rm(root, { recursive: true, force: true }); });
  const received = [];
  const { remote } = createFixture(t, {
    remote: { attachmentStore },
    workspace: { sendRemoteText(payload) { received.push(payload); return {}; } }
  });
  const { origin, key } = credentials(await remote.setWorkspaceEnabled({ enabled: true }));
  const source = await fs.readFile(path.join(__dirname, 'remote/app.js'), 'utf8');
  let lostAck = false, checked = false;
  const request = require('node:vm').runInNewContext(
    source.slice(source.indexOf('async function request('), source.indexOf('function selectChat(')) + '\nsendWithReceipt',
    { token: key, crypto: require('node:crypto').webcrypto, fetch: async (url, options) => {
      const response = await fetch(origin + url, options);
      if (url.endsWith('/messages')) {
        await response.text();
        throw new Error('Connection lost after message was saved');
      }
      if (!lostAck && url.endsWith('/0/1048576')) {
        await response.text();
        lostAck = true;
        throw new Error('Connection lost after chunk was saved');
      }
      return response;
    }, Uint8Array, AbortController, setTimeout, clearTimeout }
  );
  const data = Buffer.alloc(17 * 1024 * 1024 + 13, 0);
  data.write('tail', data.length - 4);
  const attachments = [new File([data], 'large.mp4', { type: 'video/mp4' }), new File(['note'], 'note.txt')];
  const result = await request('/chats/first/messages', { text: 'Watch this', attachments }, () => { checked = true; });
  assert.equal(checked, true);
  assert.equal(received.length, 1);
  assert.equal(lostAck, true);
  assert.equal(received[0]?.text, 'Watch this');
  assert.equal(result.status, 202, JSON.stringify(result.data));
  const [large, note] = received[0].attachments;
  assert.equal(note.name, 'note.txt');
  assert.deepEqual(await fs.readFile(path.join(root, 'Attachments', large.id + '.blob')), data);

  const start = await api(origin, API + '/uploads', key, {
    method: 'POST', body: JSON.stringify([{ name: 'partial', size: 2 ** 34 }])
  });
  const { key: upload } = await start.json();
  assert.equal((await send(origin, 'first', key, { text: '', upload })).status, 400);
  const route = API + '/uploads/' + upload;
  assert.equal((await api(origin, route + '/0/1', key, { method: 'POST' })).status, 409);
  assert.equal((await api(origin, route + '/0/0', key, { method: 'POST', body: Buffer.alloc(1024 * 1024) })).status, 200);
  assert.equal((await api(origin, route, key, { method: 'DELETE' })).status, 200);
  assert.deepEqual(await fs.readdir(path.join(root, 'Attachments', '.drafts')), []);
  assert.equal(received.length, 1);
});

test('phone uploads persist desktop attachments and inherit the selected link permissions', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-phone-upload-'));
  const attachmentStore = createAttachmentStore(root);
  t.after(async () => { await attachmentStore.close(); await fs.rm(root, { recursive: true, force: true }); });
  const received = [];
  const record = payload => { received.push(payload); return {}; };
  const { remote, conversations } = createFixture(t, {
    remote: { attachmentStore, openConversation() {} },
    workspace: {
      sendRemoteText: record, sendRemoteAgentText: record, canSendRemoteAgentText: () => true,
      createRemoteChat({ accessFor, ...body }) {
        const id = 'created';
        conversations.push({ id, title: 'New', messages: [], runs: [] });
        record({ ...body, ...accessFor(id) });
        return { id };
      },
    },
  });
  const { origin, key } = credentials(await remote.setWorkspaceEnabled({ enabled: true, useDesktopPermissions: true }));
  const file = { name: 'notes.txt', base64: Buffer.from('From phone').toString('base64') };
  const body = { text: '', attachments: [file, { ...file, name: 'other.txt' }] };
  for (const invalid of [{ ...file, id: 'desktop-file' }, { ...file, name: '../x' }, { ...file, base64: '====' }]) {
    assert.equal((await send(origin, 'first', key, { text: 'bad', attachments: [invalid] })).status, 400);
  }
  assert.equal((await send(origin, 'first', key, { text: '', attachments: Array(5).fill(file) })).status, 400);
  assert.equal((await send(origin, 'first', key, body)).status, 202);
  const post = (route, payload) => api(origin, API + route, key, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.equal((await post('/first/agents/worker/messages', body)).status, 202);
  const draft = { ...body, projectId: null, clientMessageId: 'retry' };
  const deliveryId = 'c'.repeat(32);
  const creation = await post('', { ...draft, deliveryId });
  assert.equal(creation.status, 201);
  const receipt = await (await api(origin, API + '/receipts/' + deliveryId, key, { method: 'POST' })).json();
  assert.equal(receipt.status, 201);
  assert.equal(receipt.data.chat.id, (await creation.json()).chat.id);
  assert.equal((await post('', draft)).status, 201);
  assert.equal((await post('', { ...draft, attachments: [file] })).status, 409);
  assert.equal(received.length, 3);
  for (const item of received) {
    assert.equal(item.allowDesktopActions(), true);
    assert.equal(item.desktopSignal.aborted, false);
    assert.deepEqual(item.attachments.map(file => file.name), ['notes.txt', 'other.txt']);
    const data = await attachmentStore.forProvider(item.attachments);
    assert.equal(data.textFiles[0].content, 'From phone');
  }
  remote.setWorkspaceChatActions({ id: 'first', enabled: false });
  assert.equal(received[0].desktopSignal.aborted, true);
  assert.equal((await send(origin, 'first', key, body)).status, 202);
  assert.equal(received.at(-1).allowDesktopActions(), false);
  assert.equal(received[2].allowDesktopActions(), true);
  await remote.setWorkspaceEnabled({ enabled: false });
  assert.equal(received[2].desktopSignal.aborted, true);
});

test('Remote recovers a lost send response without posting twice, including after an offline check', async t => {
  let dispatched = 0;
  const { remote } = createFixture(t, { workspace: {
    sendRemoteText() { dispatched++; return { followUpResult: { mode: 'queue' } }; },
    canSendRemoteAgentText: () => true,
    sendRemoteAgentText() { dispatched++; return {}; }
  } });
  const { origin, key } = credentials(await remote.setWorkspaceEnabled({ enabled: true }));
  const source = await fs.readFile(path.join(__dirname, 'remote/app.js'), 'utf8');
  let posts = 0, checks = 0, checking = 0;
  const sendWithReceipt = require('node:vm').runInNewContext(
    source.slice(source.indexOf('async function request('), source.indexOf('function selectChat(')) + '\nsendWithReceipt',
    { token: key, crypto: require('node:crypto').webcrypto, Uint8Array, AbortController, setTimeout, clearTimeout,
      fetch: async (url, options) => {
        if (url.includes('/receipts/')) {
          if (++checks === 1) throw new Error('Still offline');
          return fetch(origin + url, options);
        }
        posts++;
        const response = await fetch(origin + url, options);
        await response.text();
        throw new Error('Lost confirmation');
      } }
  );
  const lead = await sendWithReceipt('/chats/first/messages', { text: 'same message' }, () => checking++);
  assert.equal(lead.status, 202);
  assert.equal(lead.data.accepted, true);
  assert.equal(lead.data.followUpResult.mode, 'queue');
  const worker = await sendWithReceipt('/chats/first/agents/worker/messages', { text: 'same message' }, () => checking++);
  assert.equal(worker.status, 202);
  assert.equal(checking, 2);
  assert.equal(checks, 3);
  assert.equal(posts, 2);
  assert.equal(dispatched, 2);
});

test('delivery checks distinguish pending, accepted and absent sends and fence late arrivals', async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let count = 0;
  const { remote } = createFixture(t, { workspace: {
    async sendRemoteText() { count++; started.resolve(); await finish.promise; return {}; }
  } });
  const { origin, key } = credentials(await remote.setWorkspaceEnabled({ enabled: true }));
  const deliveryId = 'a'.repeat(32);
  const check = id => api(origin, API + '/receipts/' + id, key, { method: 'POST' }).then(r => r.json());
  const body = { text: 'hello', deliveryId };
  const pending = send(origin, 'first', key, body);
  await started.promise;
  assert.deepEqual(await check(deliveryId), { pending: true });
  assert.equal((await send(origin, 'first', key, body)).status, 409);
  finish.resolve();
  assert.equal((await pending).status, 202);
  assert.deepEqual(await check(deliveryId), { status: 202, data: { accepted: true } });
  const absent = 'b'.repeat(32);
  assert.equal((await check(absent)).data.notDelivered, true);
  assert.equal((await send(origin, 'first', key, { ...body, deliveryId: absent })).status, 409);
  assert.equal((await api(origin, API + '/receipts/' + deliveryId, null, { method: 'POST' })).status, 401);
  assert.equal(count, 1);
});

function useHost(url, headers, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    if (body) headers = { ...headers, 'Content-Length': Buffer.byteLength(body) };
    const req = http.request(url, { headers, method }, res => {
      res.resume();
      res.once('end', () => resolve(res));
    });
    req.once('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('Timed out')));
    req.end(body);
  });
}

test('developer routes require explicit HTTPS workspace consent, Full access and the current chat grant', async t => {
  const host = 'fixture.trycloudflare.com';
  const calls = [], closed = [];
  let local, accessMode = 'full';
  const tools = () => ({ run(args) { calls.push(args); return { status: 'ok' }; }, close(id) { closed.push(id); } });
  const { remote } = createFixture(t, {
    workspace: { workbenchDirectory: () => process.cwd(), remoteTurnAccess: () => ({ accessMode }) },
    remote: { terminalFactory: tools, gitFactory: tools,
      startTunnel: async origin => { local = origin; return { url: 'https://' + host, close() {} }; },
      verifyTunnel: async () => {}, liveUpdatesFactory: () => ({ register: () => true, close() {} }) }
  });
  const base = { enabled: true, mode: 'internet', useDesktopPermissions: true };
  await assert.rejects(remote.setWorkspaceEnabled({ ...base, mode: 'lan', workbench: true }));
  await assert.rejects(remote.setWorkspaceEnabled({ ...base, workbench: true, previewPort: 22 }));
  let { key } = credentials(await remote.setWorkspaceEnabled(base));
  const post = async (resource, token = key) => (await useHost(local + API + resource,
    { Host: host, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, 'POST',
    JSON.stringify({ clientID: 'a'.repeat(36), action: 'status', input: {}, cwd: 'never' }))).statusCode;
  const terminal = '/first/workbench/terminal', git = '/first/workbench/git';
  assert.equal(await post(terminal), 403);
  const options = { ...base, workbench: true, previewPort: 5173 };
  await remote.setWorkspaceEnabled(options);
  assert.equal(await post(git), 403);
  const old = key;
  key = credentials(await remote.setWorkspaceEnabled({ ...options, replaceLink: true })).key;
  assert.notEqual(old, key);
  assert.equal(await post(terminal, old), 401);
  assert.equal(await post('/live-activity', old), 401);
  assert.equal(await post('/live-activity'), 200);
  assert.equal(await post('/archived/workbench/terminal'), 403);
  accessMode = 'ask';
  assert.equal(await post(git), 403);
  accessMode = 'full';
  assert.equal(await post(terminal), 200);
  assert.equal(await post(git), 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cwd, process.cwd());
  assert.equal(calls[0].previewPort, 5173);
  remote.setWorkspaceChatActions({ id: 'first', enabled: false });
  assert.ok(calls[1].signal.aborted);
  assert.ok(closed.includes('first'));
  assert.equal(await post(terminal), 403);
  assert.equal(await post(git), 403);
  await remote.setWorkspaceEnabled({ enabled: false });
  assert.equal(closed.at(-1), undefined);
});

test('phone access prefers system Wi-Fi order, filters loopback, and keeps adapter selection available', async t => {
  t.mock.method(os, 'networkInterfaces', () => ({
    'vEthernet (WSL)': [{ address: '172.19.96.1' }],
    'Wi-Fi 2': [{ address: '10.0.0.180' }],
    'Wi-Fi': [{ address: '10.0.0.152' }],
    'Loopback Pseudo-Interface': [{ address: '127.0.0.1' }],
    Bluetooth: [{ address: '169.254.133.198' }],
  }));
  const { remote } = createFixture(t, { remote: { networkAddresses: undefined } });
  for (const state of [remote.state(), remote.workspaceState()]) {
    assert.deepEqual(state.addresses.map(({ address }) => address), ['10.0.0.180', '10.0.0.152', '172.19.96.1', '169.254.133.198']);
    assert.match(state.lanHelp, /Same Wi-Fi/);
  }
  await assert.rejects(remote.setEnabled({ id: 'first', enabled: true, address: '127.0.0.1' }), /available local network/);
});

test('phone access binds the explicitly selected LAN address without trying earlier choices', async t => {
  const networkAddresses = () => [{ address: '192.0.2.1', label: 'Alternate adapter' }, ...LAN];
  const { remote } = createFixture(t, { remote: { networkAddresses } });
  const state = await remote.setEnabled({ id: 'first', enabled: true, address: LAN[0].address });
  const { origin, key } = credentials(state);
  assert.equal(new URL(origin).hostname, LAN[0].address);
  assert.ok(Number(new URL(origin).port) >= 49152);
  assert.equal((await api(origin, API, key)).status, 200);
});

test('phone approvals require separate desktop opt-in and stay scoped to the enabled chat', async t => {
  const decisions = [];
  const modes = [];
  const approval = { id: 'approval-first', conversationId: 'first', agentLabel: 'Lead', title: 'Run command', command: 'fixture command' };
  const { remote, conversations } = createFixture(t, { workspace: {
    getState: () => ({ conversations, pendingApprovals: [approval, { ...approval, id: 'approval-second', conversationId: 'second' }] }),
    remoteTurnAccess: id => ({ accessMode: 'ask', runId: 'run-' + id }),
    resolveActionApproval: payload => decisions.push(payload),
    updateRemoteTurnAccess: payload => modes.push(payload),
  } });
  await remote.setEnabled({ id: 'second', enabled: true });
  const state = await remote.setEnabled({ id: 'first', enabled: true });
  const { origin, key } = credentials(state);
  const settings = async id => (await (await api(origin, `${API}/${id}`, key)).json()).chat.permissions;
  const decision = (id, resource, body) => api(origin, `${API}/${id}/${resource}`, key, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.deepEqual(await settings('first'), { accessMode: 'ask', granted: false, approvals: [] });
  assert.equal((await decision('first','approvals',{ id:'approval-first', decision:'allow' })).status, 403);

  await remote.setEnabled({ id: 'first', enabled: true, phoneApprovals: true });
  const { runId, approvals } = await settings('first');
  assert.equal(runId, 'run-first');
  assert.deepEqual(approvals.map(row => [row.id, row.details]), [['approval-first','fixture command']]);
  assert.equal((await settings('second')).granted, false);
  assert.equal((await decision('second','permissions',{ runId:'run-second', accessMode:'full' })).status, 403);
  assert.equal((await decision('first','approvals',{ id:'approval-first', decision:'always' })).status, 400);
  assert.equal((await decision('first','approvals',{ id:'approval-first', decision:'allow' })).status, 200);
  assert.equal((await decision('first','permissions',{ runId:'run-first', accessMode:'auto' })).status, 200);
  assert.deepEqual(decisions, [{ conversationId:'first', id:'approval-first', decision:'allow' }]);
  assert.deepEqual(modes, [{ id:'first', runId:'run-first', accessMode:'auto' }]);
  await remote.setEnabled({ id: 'first', enabled: true, phoneApprovals: false });
  assert.equal((await decision('first','approvals',{ id:'approval-first', decision:'deny' })).status, 403);
});

test('a newly enabled phone grant distinguishes a still chat-only turn from the next desktop turn', async t => {
  let access = { accessMode: 'full', chatOnlyTurn: true };
  const { remote } = createFixture(t, { workspace: { remoteTurnAccess: () => access } });
  const { origin, key } = credentials(await remote.setWorkspaceEnabled({ enabled: true, useDesktopPermissions: true }));
  const read = async () => (await (await api(origin, API + '/first', key)).json()).chat.permissions;
  assert.deepEqual(await read(), { granted: true, accessMode: 'full', chatOnlyTurn: true, approvals: [] });
  access = { accessMode: 'full', runId: 'next' };
  assert.deepEqual(await read(), { granted: true, accessMode: 'full', runId: 'next', approvals: [] });
});

test('phone project tools use only the desktop grant active when the message arrived', async t => {
  const requests = new Map();
  function record({ text, ...access }) {
    requests.set(text, access);
    return {};
  }
  const { remote } = createFixture(t, { workspace: {
    sendRemoteText: record,
    canSendRemoteAgentText: () => true,
    sendRemoteAgentText: record,
  } });
  const link = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  await remote.setEnabled({ id: 'second', enabled: true });
  const workspaceLink = credentials(await remote.setWorkspaceEnabled({ enabled: true }));
  async function post({ origin, key }, id, text) {
    assert.equal((await send(origin, id, key, { text })).status, 202);
    return requests.get(text);
  }
  const before = await post(link, 'first', 'Before opt-in');
  assert.equal(before.desktopSignal, undefined);
  assert.equal(before.allowDesktopActions(), false);
  assert.equal((await send(link.origin, 'first', link.key, { text: 'Escalate', phoneApprovals: true })).status, 400);

  await remote.setEnabled({ id: 'first', enabled: true, phoneApprovals: true });
  const allowed = await post(link, 'first', 'With opt-in');
  assert.equal(allowed.allowDesktopActions(), true);
  assert.equal(allowed.desktopSignal.aborted, false);
  assert.equal(before.allowDesktopActions(), false);
  for (const access of [await post(link, 'second', 'Other chat'), await post(workspaceLink, 'first', 'Unprivileged workspace invite')]) {
    assert.equal(access.allowDesktopActions(), false);
    assert.equal(access.desktopSignal, undefined);
  }
  const workspaceBefore = requests.get('Unprivileged workspace invite');
  const workspaceOptIn = remote.setWorkspaceChatActions({ id: 'first', enabled: true });
  assert.equal(workspaceOptIn.workspaceDesktopActions, true);
  assert.equal(remote.workspaceChatActionsState('second').workspaceDesktopActions, false);
  const workspaceAllowed = await post(workspaceLink, 'first', 'Workspace opt-in');
  assert.equal(workspaceAllowed.allowDesktopActions(), true);
  assert.equal(workspaceBefore.allowDesktopActions(), false);
  assert.notEqual(workspaceAllowed.desktopSignal, allowed.desktopSignal);
  assert.equal((await post(workspaceLink, 'second', 'Other workspace chat')).allowDesktopActions(), false);

  await remote.setWorkspaceEnabled({ enabled: false });
  assert.ok(remote.workspaceChatActionsState('first').workspaceRevision > workspaceOptIn.workspaceRevision);
  assert.equal(workspaceAllowed.desktopSignal.aborted, true);
  assert.equal(allowed.allowDesktopActions(), true);
  const reopenedWorkspace = credentials(await remote.setWorkspaceEnabled({ enabled: true }));
  assert.equal((await post(reopenedWorkspace, 'first', 'Reopened workspace link')).allowDesktopActions(), false);
  const worker = await api(link.origin, API + '/first/agents/worker/messages', link.key, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Worker with opt-in' }),
  });
  assert.equal(worker.status, 202);
  assert.equal(requests.get('Worker with opt-in').desktopSignal, allowed.desktopSignal);

  await remote.setEnabled({ id: 'first', enabled: true, phoneApprovals: false });
  assert.equal(allowed.allowDesktopActions(), false);
  assert.equal(allowed.desktopSignal.aborted, true);
  assert.equal(allowed.signal.aborted, false);
  assert.equal(allowed.active(), true);

  await remote.setEnabled({ id: 'first', enabled: true, phoneApprovals: true });
  const renewed = await post(link, 'first', 'New grant');
  assert.equal(renewed.allowDesktopActions(), true);
  assert.notEqual(renewed.desktopSignal, allowed.desktopSignal);
  assert.equal(allowed.allowDesktopActions(), false);
  await remote.revoke('first');
  assert.equal(renewed.active(), false);
  assert.equal(renewed.desktopSignal.aborted, true);
  assert.equal(renewed.signal.aborted, true);
});

test('phone invites expose only enabled, active conversations and safe transcript fields', async t => {
  const { remote, conversations } = createFixture(t);
  const first = conversations[0];
  first.messages.push(
    { id: 'u1', role: 'user', text: 'Question', createdAt: DATE, attachments: ['private-file'] },
    { id: 'tool1', role: 'tool', text: 'private-tool-output' },
    { id: 'a1', role: 'assistant', text: 'Answer', createdAt: DATE, metadata: 'private-provider' }
  );
  first.runs.push({ status: 'completed', agents: [{ text: 'private-agent-log' }] });

  assert.equal(remote.state().status, 'off');
  await assert.rejects(remote.setEnabled({ id: 'archived', enabled: true }), /active saved conversation/);
  await assert.rejects(remote.setEnabled({ id: 'first', enabled: true, address: '0.0.0.0' }), /available local network/);
  const initial = await remote.setEnabled({ id: 'first', enabled: true });
  assert.equal(initial.status, 'ready');
  assert.equal(remote.isCurrent(initial), true);
  const { origin, key, chat } = credentials(initial);
  assert.equal(chat, 'first');
  assert.match(key, /^[a-z0-9_-]{43}$/i);
  assert.equal(new URL(initial.url).search, '');

  assert.equal((await api(origin, API)).status, 401);
  assert.equal((await api(origin, API + '?key=' + key)).status, 401);
  assert.equal((await api(origin, API, 'x'.repeat(43))).status, 401);
  assert.equal((await api(origin, API, key, { headers: { Origin: 'https://untrusted.example' } })).status, 404);
  assert.equal((await useHost(origin + API, { Host: 'untrusted.example', Authorization: 'Bearer ' + key })).statusCode, 404);
  const page = await api(origin, '/remote/');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('Cache-Control'), 'no-store');
  assert.match(page.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  assert.ok(!(await page.text()).includes(key));

  assert.deepEqual(await (await api(origin, API, key)).json(), {
    chats: [{ id: 'first', title: 'First chat', updatedAt: DATE, status: 'completed', sidebarStatus: 'completed' }], mode: 'lan'
  });
  assert.equal((await api(origin, API + '/second', key)).status, 404);
  assert.equal((await send(origin, 'second', key, { text: 'Denied' })).status, 404);
  const { chat: { historyVersion, ...detail } } = await (await api(origin, API + '/first', key)).json();
  assert.match(historyVersion, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(detail, {
    id: 'first', title: 'First chat', updatedAt: DATE, status: 'completed', sidebarStatus: 'completed', messages: [
      { id: 'u1', role: 'user', text: 'Question', createdAt: DATE },
      { id: 'a1', role: 'assistant', text: 'Answer', createdAt: DATE }
    ]
  });

  const second = await remote.setEnabled({ id: 'second', enabled: true });
  assert.equal(second.enabledCount, 2);
  assert.equal(remote.isCurrent(initial), false);
  assert.deepEqual(credentials(second), { origin, key, chat: 'second' });
  first.archived = true;
  assert.equal((await api(origin, API + '/first', key)).status, 404);
  await remote.revoke('first');
  first.archived = false;
  assert.equal((await api(origin, API + '/first', key)).status, 404);
  assert.equal(remote.state({ id: 'second' }).enabledCount, 1);

  await remote.setEnabled({ id: 'second', enabled: false });
  assert.equal(remote.state().status, 'off');
  await assert.rejects(api(origin, API, key));
  const next = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  assert.notEqual(next.key, key);
  assert.equal((await api(next.origin, API, key)).status, 401);
});

test('workspace pairing lists current chats and opens the desktop only on an authorized tap', async t => {
  const opened = [];
  const { remote, conversations } = createFixture(t, {
    remote: { openConversation: id => opened.push(id) },
    workspace: { remoteTurnAccess: () => ({ accessMode: 'ask', runId: 'private-run' }) }
  });
  const shared = credentials(await remote.setEnabled({ id: 'first', enabled: true, phoneApprovals: true }));
  assert.equal(remote.workspaceState().enabled, false);
  const start = await remote.setWorkspaceEnabled({ enabled: true });
  const { origin, key, chat } = credentials(start);
  assert.equal(remote.isCurrent(start), true);
  assert.equal(start.scope, 'workspace');
  assert.equal(start.enabledCount, 2);
  assert.equal(chat, null);
  assert.notEqual(key, shared.key);
  assert.equal((await api(origin, API, shared.key)).status, 401);
  assert.equal((await api(shared.origin, API, key)).status, 401);
  assert.equal((await api(shared.origin, API + '/second', shared.key)).status, 404);
  const list = async () => (await (await api(origin, API, key)).json());
  const post = (id, bearer = key, options = {}) => api(origin, API + '/' + id + '/open', bearer, { method: 'POST', ...options });
  conversations.push({ id: 'third', title: 'New', cwd: 'private-new-path', messages: [], runs: [] });
  assert.deepEqual((await list()).chats.map(row => row.id), ['first', 'second', 'third']);
  assert.equal((await list()).scope, 'workspace');
  assert.doesNotMatch(JSON.stringify(await list()), /private-|archived/);
  const detail = await (await api(origin, API + '/first', key)).json();
  assert.deepEqual(detail.chat.permissions, { granted: false, accessMode: 'ask', approvals: [] });
  assert.equal((await api(origin, API + '/first/permissions', key, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runId: 'private-run', accessMode: 'full' }) })).status, 403);
  assert.equal((await api(shared.origin, API + '/first/open', shared.key, { method: 'POST' })).status, 404);
  assert.equal((await api(origin, API + '/third/open', key)).status, 404);
  assert.equal((await post('third', '')).status, 401);
  assert.equal((await post('third', key, { headers: { Origin: 'https://untrusted.example' } })).status, 404);
  assert.equal((await post('third', key, { body: 'extra' })).status, 400);
  assert.equal((await post('archived')).status, 404);
  assert.equal((await post('missing')).status, 404);
  assert.deepEqual(opened, []);
  assert.deepEqual(await (await post('third')).json(), { accepted: true });
  assert.deepEqual(opened, ['third']);

  conversations[2].archived = false;
  conversations[0].archived = true;
  assert.equal((await post('first')).status, 404);
  assert.deepEqual((await list()).chats.map(row => row.id), ['second', 'archived', 'third']);
  conversations[0].archived = false;
  await remote.setWorkspaceEnabled({ enabled: false });
  assert.equal(remote.workspaceState().url, '');
  assert.equal(remote.isCurrent(start), false);
  assert.equal((await api(shared.origin, API + '/first', shared.key)).status, 200);
  const next = credentials(await remote.setWorkspaceEnabled({ enabled: true }));
  assert.notEqual(next.key, key);
  assert.equal((await api(next.origin, API, key)).status, 401);
});

test('only workspace links can pick a project and create a phone chat on the first message', async t => {
  const projects = [{ id: 'project-1', name: 'Demo', folder: 'private-path', importedFrom: 'private-provider' }];
  const opened = [], runs = [];
  const { remote, conversations } = createFixture(t, {
    remote: { openConversation: id => opened.push(id) },
    workspace: {
      getState: () => ({ projects, conversations }),
      createRemoteChat({ projectId, text, accessFor }) {
        const id = 'created-' + runs.length;
        const access = accessFor(id);
        if (text === 'provider failure') throw Object.assign(new Error('private-key'), { code: 'REMOTE_PROVIDER_UNAVAILABLE' });
        conversations.push({ id, projectId, title: text, runs: [], messages: [] });
        assert.equal(access.active(), true);
        assert.equal(access.allowDesktopActions(), false);
        runs.push({ projectId, text, access });
        return { id, finished: once(access.signal, 'abort') };
      },
    },
  });
  const chat = credentials(await remote.setEnabled({ enabled: true, id: 'first' }));
  const workspace = credentials(await remote.setWorkspaceEnabled({ enabled: true }));
  const create = (payload, { origin, key } = workspace) => api(origin, API, key, {
    method: 'POST', body: JSON.stringify(payload), headers: { 'Content-Type': 'application/json' }
  });
  const { projects: listed } = await (await api(workspace.origin, API, workspace.key)).json();
  assert.deepEqual(listed, [{ id: 'project-1', name: 'Demo' }]);
  assert.equal((await (await api(chat.origin, API, chat.key)).json()).projects, undefined);
  const body = { projectId: 'project-1', text: ' First message ', clientMessageId: 'phone-draft-1' };
  assert.equal((await create(body, chat)).status, 404);
  assert.equal((await create(body, { ...workspace, key: '' })).status, 401);
  for (const invalid of [{ ...body, folder: 'private-folder' }, { ...body, projectId: 'missing' },
    { ...body, clientMessageId: '/invalid' }, { text: 'missing project' }, { ...body, text: '   ' }]) {
    assert.equal((await create(invalid)).status, 400);
  }
  const unavailable = await create({ ...body, text: 'provider failure' });
  assert.equal(unavailable.status, 503);
  assert.doesNotMatch(await unavailable.text(), /private-key/);
  assert.deepEqual(opened, []);
  const success = await Promise.all([create(body), create(body)]);
  assert.deepEqual(success.map(r => r.status), [201, 201]);
  const results = await Promise.all(success.map(r => r.json()));
  assert.deepEqual(results[0], { chat: { id: 'created-0', title: 'First message', updatedAt: '', status: 'running', sidebarStatus: 'running' } });
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(opened, ['created-0']);
  assert.equal((await create({ ...body, text: 'different' })).status, 409);
  projects.length = 0;
  assert.equal((await create({ ...body, clientMessageId: 'new' })).status, 400);
  assert.equal((await create({ projectId: null, text: 'No project' })).status, 201);
  assert.deepEqual(runs.map(({ projectId, text }) => [projectId, text]), [['project-1', 'First message'], [null, 'No project']]);
  assert.equal((await api(chat.origin, API + '/created-0', chat.key)).status, 404);
  await remote.setWorkspaceEnabled({ enabled: false });
  assert.ok(runs.every(({ access }) => access.signal.aborted && !access.active()));
});

test('phones can rename their chat, use desktop dictation, and select a model for a workspace draft', async t => {
  const model = { provider: 'claude', model: 'opus', reasoningMode: 'high', serviceTier: 'fast' };
  const providers = [{ id: 'claude', installed: true, models: [{ id: 'opus', reasoningModes: [{ id: 'high' }],
    serviceTiers: [{ id: 'fast', label: 'Fast' }] }] }];
  const recordings = [];
  const { remote, conversations } = createFixture(t, {
    remote: {
      openConversation: () => {},
      transcribePhoneAudio: async (wav, { signal }) => {
        assert.equal(signal.aborted, false);
        recordings.push(wav);
        return { text: ' A phone transcript. ' };
      },
    },
    workspace: {
      getState: () => ({ conversations, providers }),
      renameConversation: ({ id, title }) => { conversations.find(chat => chat.id === id).title = title.trim(); },
      createRemoteChat: ({ selection, accessFor }) => {
        assert.deepEqual(selection, model);
        const id = 'new-chat';
        conversations.push({ id, title: 'New chat', runs: [], messages: [] });
        assert.equal(accessFor(id).active(), true);
        return { id, finished: Promise.resolve() };
      },
    },
  });
  const chat = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  const workspace = credentials(await remote.setWorkspaceEnabled({ enabled: true }));
  const post = (link, suffix, body, type = 'application/json') => api(link.origin, API + suffix, link.key,
    { method: 'POST', headers: { 'Content-Type': type }, body: type === 'application/json' ? JSON.stringify(body) : body });

  assert.equal((await api(chat.origin, API + '/models', chat.key)).status, 404);
  assert.equal((await api(workspace.origin, API + '/models')).status, 401);
  const { providers: draftCatalog } = await (await api(workspace.origin, API + '/models', workspace.key)).json();
  assert.equal(draftCatalog[0].models[0].id, 'opus');
  assert.deepEqual(draftCatalog[0].models[0].serviceTiers, [{ id: 'fast', label: 'Fast' }]);
  assert.equal((await post(workspace, '', { text: 'Hello', projectId: null, selection: { ...model, serviceTier: 'ultrafast' } })).status, 400);
  assert.equal((await post(workspace, '', { text: 'Hello', projectId: null, selection: { ...model, reasoningMode: 'invalid' } })).status, 400);
  assert.equal((await post(workspace, '', { text: 'Hello', projectId: null, selection: model })).status, 201);

  assert.equal((await post(chat, '/second/rename', { title: 'Blocked' })).status, 404);
  assert.deepEqual(await (await post(chat, '/first/rename', { title: ' My phone chat ' })).json(), { title: 'My phone chat' });
  assert.equal(conversations[0].title, 'My phone chat');
  const wav = Buffer.from('fixture audio bytes');
  assert.equal((await post(chat, '/dictation', wav, 'audio/wav')).status, 404);
  assert.equal((await post(chat, '/first/dictation', { wav: 'invalid' })).status, 415);
  assert.deepEqual(await (await post(chat, '/first/dictation', wav, 'audio/wav')).json(), { text: 'A phone transcript.' });
  assert.deepEqual(await (await post(workspace, '/dictation', wav, 'audio/wav')).json(), { text: 'A phone transcript.' });
  assert.deepEqual(recordings, [wav, wav]);
});

test('workspace pairing supports an empty library and revokes its own turns independently', async t => {
  const turns = new Map();
  const { remote, conversations } = createFixture(t, { workspace: { sendRemoteText: ({ text, signal, active }) => {
    turns.set(text, { signal, active });
    return { finished: once(signal, 'abort') };
  } } });
  const previous = conversations.splice(0);
  const workspaceLink = await remote.setWorkspaceEnabled({ enabled: true });
  const { origin, key } = credentials(workspaceLink);
  assert.equal(workspaceLink.enabledCount, 0);
  assert.deepEqual((await (await api(origin, API, key)).json()).chats, []);
  conversations.push(...previous);
  const shared = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  assert.equal((await send(shared.origin, 'first', shared.key, { text: 'chat turn' })).status, 202);
  assert.equal((await send(origin, 'second', key, { text: 'workspace turn' })).status, 202);
  await remote.setWorkspaceEnabled({ enabled: false });
  assert.equal(turns.get('workspace turn').signal.aborted, true);
  assert.equal(turns.get('workspace turn').active(), false);
  assert.equal(turns.get('chat turn').active(), true);
  const again = credentials(await remote.setWorkspaceEnabled({ enabled: true }));
  await remote.setEnabled({ id: 'first', enabled: false });
  assert.equal(turns.get('chat turn').signal.aborted, true);
  assert.equal((await send(again.origin, 'second', again.key, { text: 'after reconnect' })).status, 202);
  conversations[1].archived = true;
  await remote.revoke('second');
  assert.equal(turns.get('after reconnect').signal.aborted, true);
  assert.equal(remote.workspaceState().status, 'ready');
});

test('phone questions show choices and accept only an answer to the current turn', async t => {
  const answers = [];
  const { remote, conversations } = createFixture(t, { workspace: {
    sendRemoteText({ id, text, questionRunId, questionId }) {
      answers.push({ id, text, questionRunId, questionId });
      conversations[0].runs.push({ id: 'next-run', status: 'running' });
      return { finished: Promise.resolve() };
    },
  } });
  const question = { id: 'question-secret', prompt: 'Which scene?', options: ['Tower', 'Creek'], recommended: 1, private: 'internal' };
  conversations[0].runs.push({ id: 'question-run', status: 'waiting_for_input' });
  conversations[0].messages.push({ id: 'assistant-reply', role: 'assistant', runId: 'question-run', text: question.prompt, question });
  const state = await remote.setEnabled({ id: 'first', enabled: true });
  const { origin, key } = credentials(state);
  const read = async () => (await (await api(origin, `${API}/first`, key)).json()).chat;
  assert.deepEqual((await read()).question, { runId: 'question-run', questionId: 'question-secret', prompt: 'Which scene?',
    options: ['Tower', 'Creek'], recommended: 1 });
  assert.equal((await send(origin, 'first', key, { text: 'Tower', questionRunId: 'wrong-run' })).status, 409);
  assert.equal((await send(origin, 'first', key, { text: 'Creek', questionRunId: 'question-run', questionId: 'question-secret' })).status, 202);
  assert.equal((await send(origin, 'first', key, { text: 'Creek', questionRunId: 'question-run' })).status, 409);
  assert.equal((await read()).question, undefined);
  assert.deepEqual(answers, [{ id: 'first', text: 'Creek', questionRunId: 'question-run', questionId: 'question-secret' }]);
  const running = conversations[0].runs.at(-1);
  running.pendingQuestion = { id: 'live-question', prompt: 'What time is the showing?' };
  assert.deepEqual((await read()).question, { runId: 'next-run', questionId: 'live-question', prompt: 'What time is the showing?' });
  assert.equal((await read()).sidebarStatus, 'waiting_for_input');
  assert.equal((await send(origin, 'first', key, { text: '4 pm', questionRunId: 'next-run', questionId: 'expired-question' })).status, 409);
  running.pendingQuestion.answerPending = true;
  assert.equal((await read()).question.answerPending, true);
  assert.equal((await send(origin, 'first', key, { text: '4 pm', questionRunId: 'next-run', questionId: 'live-question' })).status, 409);
});

test('phone appearance is returned only on the authenticated chat list', async t => {
  const appearance = { theme: 'dark' };
  let appearanceReads = 0;
  const { remote } = createFixture(t, { remote: {
    getAppearance: () => { appearanceReads++; return appearance; }
  }});
  const { origin, key } = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  const markdown = await api(origin, '/remote/markdown.js');
  assert.equal(markdown.status, 200);
  assert.match(markdown.headers.get('Content-Type'), /^text\/javascript/);
  assert.equal((await api(origin, '/remote/workbench-pane.js')).status, 404);
  assert.equal((await api(origin, API)).status, 401);
  assert.equal(appearanceReads, 0);
  assert.deepEqual((await (await api(origin, API, key)).json()).appearance, appearance);
  assert.equal(appearanceReads, 1);
});

test('phone status reads send only bounded public lead text and reuse unchanged transcript history', async t => {
  const providers = [{ id: 'fixture', label: 'Fixture provider', token: 'private-key', models: [
    { id: 'chosen', label: 'Configured model' },
    { id: 'active', label: 'Running model', reasoningModes: [{ id: 'high', label: 'High', detail: 'private-detail' }] }
  ] }];
  const { remote, conversations } = createFixture(t, { workspace: { getState: () => ({ conversations, providers }) } });
  const [first] = conversations;
  first.settings = { lead: { provider: 'fixture', model: 'chosen' }, accessMode: 'full' };
  first.messages.push({ id: 'question', role: 'user', text: 'Question', createdAt: DATE });
  const run = { status: 'running', model: { provider: 'fixture', model: 'active', reasoningMode: 'high' }, agents: [
    { id: 'worker', role: 'worker', status: 'running', text: 'private-worker' },
    { id: 'lead', role: 'lead', status: 'running', text: '', error: 'private-provider-error', events: [
      { type: 'reasoning_delta', text: 'private-reasoning' }, { type: 'tool_output', text: 'private-tool' }
    ] }
  ] };
  first.runs.push({ status: 'completed', agents: [{ id: 'lead', role: 'lead', status: 'completed', text: 'private-old-run' }] }, run);
  const { origin, key } = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  await remote.setEnabled({ id: 'second', enabled: true });
  const getDetail = async version => {
    const response = await api(origin, API + '/first', key, { headers: version ? { 'X-Convoke-History': version } : {} });
    assert.equal(response.status, 200);
    return (await response.json()).chat;
  };

  const initial = await getDetail();
  assert.equal(initial.status, 'running');
  assert.equal(initial.pendingText, undefined);
  assert.deepEqual(initial.model, { provider: 'Fixture provider', model: 'Running model', reasoning: 'High' });
  assert.equal(initial.messages[0].text, 'Question');
  run.agents[1].text = 'Partial reply ' + 'x'.repeat(40_000);
  const partial = await getDetail(initial.historyVersion);
  assert.equal(partial.historyVersion, initial.historyVersion);
  assert.equal(partial.messages, undefined);
  assert.equal(partial.pendingText.length, 16_000);
  assert.match(partial.pendingText, /^Partial reply /);
  assert.doesNotMatch(JSON.stringify(partial), /private-|accessMode/);

  run.status = 'completed';
  first.messages.push({ id: 'answer', role: 'assistant', text: 'Final reply', createdAt: DATE });
  const complete = await getDetail(initial.historyVersion);
  assert.notEqual(complete.historyVersion, initial.historyVersion);
  assert.equal(complete.pendingText, undefined);
  assert.equal(complete.messages.at(-1).text, 'Final reply');
  assert.equal(complete.model.model, 'Configured model');

  first.messages.at(-1).text = 'Updated reply';
  const updated = await getDetail(complete.historyVersion);
  assert.notEqual(updated.historyVersion, complete.historyVersion);
  assert.equal(updated.messages.at(-1).text, 'Updated reply');

  await remote.revoke('first');
  assert.equal((await api(origin, API + '/first', key, { headers: { 'X-Convoke-History': complete.historyVersion } })).status, 404);
});

test('phone PC activity distinguishes captures and errors without revealing display data', () => {
  const { phoneTurn } = require('./phone-activity');
  const titles = ['Could not capture the desktop', 'Viewed a desktop screenshot', 'Could not activate the window', 'private-title'];
  const events = titles.map((title, i) => ({ type: 'computer_activity', id: 'activity-' + i, title, status: 'failed',
    screenshotId: 'private-shot', error: 'private-error', displayName: 'private-display' }));
  const result = phoneTurn({ id: 'run', status: 'completed', events });
  assert.deepEqual(result.events.map(event => event.title), [...titles.slice(0, 3), 'Used the computer']);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
});

test('phone activity follows the live turn without publishing tool payloads or hidden reasoning', async t => {
  const { remote, conversations: [chat] } = createFixture(t);
  const events = [
    { type: 'assistant_commentary', agentId: 'lead', phase: 'planning', sectionId: 'plan', text: 'private-plan' },
    { type: 'provider_call_started', agentId: 'lead', phase: 'direct', callId: 'call' }
  ];
  const lead = { id: 'lead', role: 'lead', status: 'running', text: '' };
  const run = { status: 'running', events, agents: [lead], approvals: [] };
  chat.runs.push(run);
  const { origin, key } = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  const getDetail = async () => {
    const response = await api(origin, API + '/first', key);
    assert.equal(response.status, 200);
    const data = await response.text();
    assert.doesNotMatch(data, /private-/);
    return JSON.parse(data).chat;
  };

  events.push({ type: 'status', agentId: 'lead', callId: 'call', text: 'private-provider-status' });
  assert.equal((await getDetail()).activity, 'Preparing a reply…');
  events.push({ type: 'status', agentId: 'lead', callId: 'call', code: 'codex_workspace_routing_retry', text: 'private-retry-details' });
  assert.equal((await getDetail()).activity, 'Reconnecting to your ChatGPT workspace…');
  events.push({ type: 'status', agentId: 'lead', callId: 'call', code: 'codex_workspace_connected' });
  assert.equal((await getDetail()).activity, 'Preparing a reply…');
  events.push({ type: 'reasoning_delta', agentId: 'lead', callId: 'call', text: 'private-reasoning' });
  assert.equal((await getDetail()).activity, 'Thinking…');
  events.push({ type: 'assistant_commentary_delta', agentId: 'lead', callId: 'call', sectionId: 'update', text: 'I will ' });
  events.push({ type: 'assistant_commentary_delta', agentId: 'lead', callId: 'call', sectionId: 'update', text: 'check the setup.' });
  assert.equal((await getDetail()).pendingUpdate, 'I will check the setup.');
  events.push({ type: 'assistant_commentary', agentId: 'lead', callId: 'call', sectionId: 'update', text: 'Checking the setup.' });
  events.push({ type: 'command_activity', agentId: 'lead', callId: 'call', commandId: 'command', status: 'running', command: 'private-command' });
  const command = await getDetail();
  assert.equal(command.activity, 'Running a command…');
  assert.equal(command.pendingUpdate, 'Checking the setup.');
  events.push({ type: 'command_activity', agentId: 'lead', callId: 'call', commandId: 'command', status: 'succeeded' });
  events.push({ type: 'web_search_activity', agentId: 'lead', callId: 'call', searchId: 'search', status: 'running', query: 'private-query' });
  assert.equal((await getDetail()).activity, 'Searching the web…');
  run.approvals.push({ agentId: 'worker', status: 'pending', details: 'private-approval' });
  assert.equal((await getDetail()).activity, 'Waiting for your approval in Convoke…');
  run.approvals[0].status = 'approved';
  events.push({ type: 'web_search_activity', agentId: 'lead', callId: 'call', searchId: 'search', status: 'succeeded' });
  events.push({ type: 'mcp_tool_activity', agentId: 'lead', callId: 'call', activityId: 'mcp', status: 'running', server: 'private-server' });
  assert.equal((await getDetail()).activity, 'Using an MCP tool…');
  events.push({ type: 'mcp_tool_activity', agentId: 'lead', callId: 'call', activityId: 'mcp', status: 'succeeded' });
  lead.text = 'The setup works.';
  events.push({ type: 'text_delta', agentId: 'lead', text: lead.text });
  const streaming = await getDetail();
  assert.equal(streaming.activity, 'Streaming a response…');
  assert.equal(streaming.pendingText, lead.text);

  run.status = 'waiting_for_input';
  assert.equal((await getDetail()).activity, 'Waiting for your reply…');
  run.status = 'failed';
  run.error = 'private-error';
  assert.match((await getDetail()).activity, /^The turn failed/);
  run.status = 'completed';
  const complete = await getDetail();
  assert.equal(complete.activity, undefined);
  assert.equal(complete.pendingUpdate, undefined);
  assert.equal(complete.pendingText, undefined);
});

test('phone timelines preserve the public event order, checklist and completed turn history', async t => {
  const { remote, conversations: [chat, unshared] } = createFixture(t);
  const events = [
    { type: 'provider_call_started', agentId: 'lead', at: DATE, phase: 'direct', callId: 'private-call-id', cwd: 'private-cwd' },
    { type: 'assistant_commentary', agentId: 'lead', phase: 'planning', text: 'private-planning' },
    { type: 'assistant_commentary_delta', agentId: 'lead', sectionId: 'one', text: 'Checking ' },
    { type: 'assistant_commentary_delta', agentId: 'lead', sectionId: 'one', text: 'the files.' },
    { type: 'command_activity', agentId: 'lead', commandId: 'private-tool-id', status: 'running', command: 'private-shell' },
    { type: 'command_activity', agentId: 'lead', commandId: 'private-tool-id', status: 'succeeded', exitCode: 0,
      lastLine: 'private-result', files: [{ path: 'C:\\private-folder\\readme.md', action: 'edited', added: 3, removed: 0, patch: 'private-diff' }] },
    { type: 'workspace_file', agentId: 'lead', path: '/private-directory/notes.txt' },
    { type: 'reasoning_delta', agentId: 'lead', sectionId: 'thinking', text: 'private-first-thought' },
    { type: 'reasoning_delta', agentId: 'lead', sectionId: 'thinking', text: 'private-second-thought' },
    { type: 'reasoning_status', agentId: 'lead', sectionId: 'thinking', status: 'completed', text: 'private-reasoning' },
    { type: 'assistant_commentary', agentId: 'worker', text: 'private-worker-update' },
    { type: 'provider_call_finished', agentId: 'worker', callId: 'private-worker', usage: { totalTokens: 55 } },
    { type: 'native_worker_usage', workerId: 'private-child', tokens: 15 },
    { type: 'assistant_commentary', agentId: 'lead', sectionId: 'two', text: 'Checking the result.' },
    { type: 'checklist', agentId: 'lead', items: [{ status: 'pending', text: 'Earlier task' }] },
    { type: 'checklist', agentId: 'lead', items: [{ status: 'in_progress', text: 'Check the result', extra: 'private-extra' }] },
    { type: 'text_delta', agentId: 'lead', text: 'Everything passed.' },
    { type: 'usage', agentId: 'lead', usage: { inputTokens: 120, outputTokens: 20, secret: 'private-use' } }
  ];
  const run = { id: 'turn', status: 'running', createdAt: DATE, model: { provider: 'codex', model: 'test', instructions: 'private-model' },
    agents: [{ id: 'lead', role: 'lead', status: 'running', provider: 'codex', text: 'Everything passed.' }], events };
  chat.runs.push(run);
  unshared.runs.push(run);
  chat.messages.push({ id: 'prompt', role: 'user', runId: 'turn', text: 'Start the tests.' },
    { id: 'steer', role: 'user', runId: 'turn', followUpMode: 'steer', text: 'Check progress.' });
  const { origin, key } = credentials(await remote.setEnabled({ id: chat.id, enabled: true }));
  const route = API + '/' + chat.id;
  const read = async version => {
    const response = await api(origin, route, key, { headers: version ? { 'X-Convoke-History': version } : {} });
    assert.equal(response.status, 200);
    const json = await response.text();
    assert.doesNotMatch(json, /private-/);
    return JSON.parse(json).chat;
  };
  assert.equal((await api(origin, route)).status, 401);
  assert.equal((await api(origin, API + '/' + unshared.id, key)).status, 404);
  const active = await read();
  assert.equal(active.turn.id, 'turn');
  assert.equal(active.turn.agentId, 'lead');
  assert.equal(active.turn.tokenTotals.main, 140);
  assert.equal(active.turn.tokenTotals.workers, 70);
  assert.deepEqual(active.turn.modelDisplay, { provider: 'codex', model: 'test', reasoning: '' });
  assert.deepEqual(active.turn.events.map(event => event.type), ['provider_call_started', 'assistant_commentary_delta',
    'command_activity', 'command_activity', 'workspace_file', 'reasoning_status', 'reasoning_status',
    'assistant_commentary', 'text_delta', 'usage', 'checklist']);
  assert.equal(active.turn.events[1].text, 'Checking the files.');
  assert.equal(active.turn.events[2].commandId, active.turn.events[3].commandId);
  assert.deepEqual(active.turn.events[3].files, [{ action: 'edited', path: 'readme.md', kind: 'file', added: 3, removed: 0 }]);
  assert.equal(active.turn.events[4].path, 'notes.txt');
  assert.deepEqual(active.turn.events.at(-2).usage, { inputTokens: 120, outputTokens: 20 });
  assert.deepEqual(active.turn.events.at(-1).items, [{ status: 'in_progress', text: 'Check the result' }]);
  assert.equal(active.messages[1].followUpMode, 'steer');

  const next = await read(active.historyVersion);
  assert.equal(next.messages, undefined);
  assert.deepEqual(next.turn, active.turn);
  run.status = 'completed';
  run.finishedAt = '2026-12-01T12:00:05.000Z';
  run.agents[0].status = 'completed';
  chat.messages.push({ id: 'answer', role: 'assistant', runId: 'turn', text: 'Everything passed.' });
  const completed = await read(next.historyVersion);
  assert.equal(completed.turn, undefined);
  assert.equal(completed.messages.at(-1).runId, 'turn');
  assert.equal(completed.turns.turn.finishedAt, run.finishedAt);
  assert.deepEqual(completed.turns.turn.events, active.turn.events);
  assert.deepEqual(completed.turns.turn.tokenTotals, active.turn.tokenTotals);
  const unchanged = await read(completed.historyVersion);
  assert.equal(unchanged.messages, undefined);
  assert.equal(unchanged.turns, undefined);

  chat.runs.push({ id: 'failed', status: 'failed', createdAt: DATE, finishedAt: DATE, error: 'private-error', events: [],
    usage: { totalTokens: 17 } });
  const failed = await read(completed.historyVersion);
  assert.equal(failed.turn.status, 'failed');
  assert.deepEqual(failed.turn.tokenTotals, { main: 17, workers: 0, mainApproximate: false, workersApproximate: false });
});

test('remote completion clears activity before the send job settles and shows a real successor', async t => {
  const job = Promise.withResolvers();
  t.after(job.resolve);
  const { remote, conversations } = createFixture(t, { workspace: {
    sendRemoteText() {
      conversations[0].runs.push({ id: 'run1', status: 'running' });
      return { runId: 'run1', finished: job.promise };
    },
  } });
  const { origin, key } = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  const read = async () => (await (await api(origin, API + '/first', key)).json()).chat;
  assert.equal((await send(origin, 'first', key, { text: 'Hi' })).status, 202);
  assert.equal((await read()).status, 'running');
  const chat = conversations[0];
  chat.runs[0].status = 'completed';
  chat.messages.push({ role: 'assistant', runId: 'run1', text: 'Done', createdAt: DATE });
  const done = await read();
  assert.equal(done.status, 'completed');
  assert.notEqual(done.sidebarStatus, 'running');
  assert.equal(done.activity, undefined);
  assert.equal(done.queue, undefined);
  chat.runs.push({ id: 'run2', status: 'running' });
  job.resolve();
  assert.equal((await read()).status, 'running');
});

test('phone sends validate text, marshal the right lane, and abort on revocation', async t => {
  const turns = new Map();
  const followUps = [];
  const { remote, conversations } = createFixture(t, { workspace: {
    sendRemoteText: ({ id, text, active, signal, followUpMode, allowDesktopActions }) => {
      assert.ok(active());
      if (turns.has(id) || conversations.find(chat => chat.id === id).runs.some(run => run.status === 'running')) {
        followUps.push([id, text, followUpMode, allowDesktopActions()]);
        return { followUpResult: { mode: 'queue' } };
      }
      const { promise, resolve } = Promise.withResolvers();
      signal.addEventListener('abort', resolve, { once: true });
      conversations.find(chat => chat.id === id).runs.push({ id: 'run-' + id, status: 'running' });
      turns.set(id, { text, active, signal });
      return { finished: promise };
    }
  }});
  const { origin, key } = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  await remote.setEnabled({ id: 'second', enabled: true });
  for (const body of [{ text: '' }, { text: 'x'.repeat(20_001) }, { text: 'Hi', cwd: 'injected' }, { text: 'Hi', followUpMode: 'full' }]) {
    assert.equal((await send(origin, 'first', key, body)).status, 400);
  }
  assert.equal((await send(origin, 'first', key, { text: 'x'.repeat(121_000) })).status, 413);
  assert.equal((await api(origin, API + '/first/messages', key, { method: 'POST', body: 'text' })).status, 415);
  assert.equal(turns.size, 0);
  conversations[0].runs.push({ status: 'running' });
  const queued = await send(origin, 'first', key, { text: 'Wait' });
  assert.equal(queued.status, 202);
  assert.deepEqual(await queued.json(), { accepted: true, followUpResult: { mode: 'queue' } });
  conversations[0].runs[0].status = 'waiting_for_input';

  assert.equal((await send(origin, 'first', key, { text: ' Keep this ' })).status, 202);
  assert.equal((await send(origin, 'first', key, { text: 'Busy', followUpMode: 'steer' })).status, 202);
  assert.equal((await send(origin, 'second', key, { text: 'Concurrent lane' })).status, 202);
  assert.equal(turns.get('first').text, 'Keep this');
  assert.deepEqual(followUps, [['first', 'Wait', 'queue', false], ['first', 'Busy', 'steer', false]]);
  assert.equal((await (await api(origin, API + '/first', key)).json()).chat.status, 'running');

  await remote.revoke('first');
  assert.equal(turns.get('first').signal.aborted, true);
  assert.equal(turns.get('first').active(), false);
  assert.equal(turns.get('second').active(), true);
  await remote.close();
  assert.equal(turns.get('second').signal.aborted, true);
  assert.equal(turns.get('second').active(), false);
});

test('phone follow-up actions publish only phone queue entries and require the enabled chat and exact running turn', async t => {
  const steered = [];
  const stopped = [];
  const { remote, conversations } = createFixture(t, { workspace: {
    remoteLeadControls: ({ allowDesktopActions }) => allowDesktopActions() ? { canSteer: true, canStop: true, stopRunId: 'running-turn' } : {},
    stopRemoteText: ({ id, runId, allowDesktopActions }) => {
      if (!allowDesktopActions() || runId !== 'running-turn') throw new Error('Private cancellation details');
      stopped.push([id, runId]);
    },
    steerRemoteMessage: ({ id, messageId, allowDesktopActions }) => {
      steered.push([id, messageId, allowDesktopActions()]);
      if (messageId !== 'phone-entry') throw new Error('Private queue details');
      return { followUpResult: allowDesktopActions() ? { mode: 'steering' } : { mode: 'queue', reason: 'steer_unavailable' } };
    }
  }});
  conversations[0].runs = [{ id: 'running-turn', status: 'running' }];
  conversations[0].queuedMessages = [
    { id: 'desktop-entry', text: 'private draft' },
    { id: 'phone-entry', text: 'Phone follow-up', participant: { id: 'remote-phone' }, attachments: ['private path'] },
  ];
  const { origin, key } = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  const state = async () => (await (await api(origin, `${API}/first`, key)).json()).chat;
  const action = (chat, path, options = {}) => api(origin, `${API}/${chat}/${path}`, key, { method: 'POST', ...options });
  assert.deepEqual((await state()).queue, [{ id: 'phone-entry', text: 'Phone follow-up', steering: false, version: 0 }]);
  assert.equal((await state()).canStop, undefined);
  assert.equal((await action('second', 'queue/phone-entry/steer')).status, 404);
  assert.equal((await action('first', 'queue/phone-entry/steer', { body: 'unsafe options' })).status, 400);
  assert.equal((await action('first', 'queue/desktop-entry/steer')).status, 409);
  assert.match((await (await action('first', 'queue/phone-entry/steer')).json()).followUpResult.reason, /still queued/);
  assert.equal((await action('first', 'stop', { headers: { 'X-Convoke-Run': 'running-turn' } })).status, 409);

  await remote.setEnabled({ id: 'first', enabled: true, phoneApprovals: true });
  assert.equal((await state()).canSteer, true);
  assert.equal((await state()).stopRunId, 'running-turn');
  assert.deepEqual((await (await action('first', 'queue/phone-entry/steer')).json()).followUpResult, { mode: 'steering' });
  assert.equal((await action('first', 'stop')).status, 400);
  assert.equal((await action('first', 'stop', { headers: { 'X-Convoke-Run': 'stale-turn' } })).status, 409);
  assert.equal((await action('first', 'stop', { headers: { 'X-Convoke-Run': 'running-turn' } })).status, 202);
  assert.deepEqual(stopped, [['first', 'running-turn']]);
  assert.deepEqual(steered, [['first', 'desktop-entry', false], ['first', 'phone-entry', false], ['first', 'phone-entry', true]]);
});

test('phone queue edits and removals stay in the enabled chat and require the current queue version', async t => {
  const { remote, conversations } = createFixture(t, { workspace: {
    changeRemoteQueuedMessage: ({ id, messageId, version, text, active }) => {
      assert.ok(active());
      const chat = conversations.find(row => row.id === id);
      const entry = chat.queuedMessages?.find(row => row.id === messageId && row.participant?.id === 'remote-phone');
      if (!entry || (entry.editRevision ?? 0) !== version) throw new Error('Private queue details');
      if (text === undefined) { chat.queuedMessages = []; return {}; }
      entry.text = text;
      entry.editRevision = version + 1;
      return { version: entry.editRevision };
    }
  }});
  conversations[0].queuedMessages = [{ id: 'phone-draft', text: 'First draft', participant: { id: 'remote-phone' } }];
  const { origin, key } = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  const action = (chat, route, body, bearer = key) => api(origin, `${API}/${chat}/queue/phone-draft/${route}`, bearer, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  assert.equal((await action('second', 'remove', { version: 0 })).status, 404);
  assert.equal((await action('first', 'remove', { version: 0 }, '')).status, 401);
  assert.equal((await action('first', 'edit', { version: 0, text: 'Updated', full: true })).status, 400);
  assert.equal((await action('first', 'remove', { version: -1 })).status, 400);
  const saved = await action('first', 'edit', { version: 0, text: '  Updated message  ' });
  assert.deepEqual(await saved.json(), { accepted: true, version: 1 });
  const { chat } = await (await api(origin, `${API}/first`, key)).json();
  assert.deepEqual(chat.queue, [{ id: 'phone-draft', text: 'Updated message', steering: false, version: 1 }]);
  const stale = await action('first', 'remove', { version: 0 });
  assert.equal(stale.status, 409);
  assert.doesNotMatch(JSON.stringify(await stale.json()), /Private queue details/);
  assert.equal((await action('first', 'remove', { version: 1 })).status, 200);
  assert.equal(conversations[0].queuedMessages.length, 0);
});

test('phone sends have a bounded rate and hide provider internals', async t => {
  const { remote } = createFixture(t, { workspace: {
    sendRemoteText: ({ text }) => {
      if (text === 'failure') {
        throw Object.assign(new Error('private-provider-key'), { code: 'REMOTE_PROVIDER_UNAVAILABLE' });
      }
      return { finished: Promise.resolve() };
    }
  }});
  const { origin, key } = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  const failure = await send(origin, 'first', key, { text: 'failure' });
  assert.equal(failure.status, 503);
  assert.match((await failure.json()).error, /model is unavailable/);
  for (let count = 0; count < 11; count++) {
    assert.equal((await send(origin, 'first', key, { text: 'Continue' })).status, 202);
  }
  assert.equal((await send(origin, 'first', key, { text: 'Limited' })).status, 429);
});

test('Internet mode renews a stopped relay while preserving the loopback session and phone turns', { timeout: 5000 }, async t => {
  const hosts = ['fixture-phone.trycloudflare.com', 'fixture-renewed.trycloudflare.com'];
  const renewed = Promise.withResolvers();
  const turn = Promise.withResolvers();
  t.after(turn.resolve);
  let localOrigin, relayExited, phoneSignal, relayClosed = 0, addressReads = 0, launches = 0;
  const changes = [];
  const { remote } = createFixture(t, { workspace: {
    sendRemoteText({ signal }) { phoneSignal = signal; return { finished: turn.promise }; },
  }, remote: {
    reconnectDelays: [1],
    onChange(change) {
      changes.push(change);
      if (launches === 2 && change.status === 'ready') renewed.resolve();
    },
    networkAddresses: () => { addressReads++; return LAN; },
    startTunnel: async (origin, { onExit, retryProvisioning, keepConnected }) => {
      if (localOrigin) assert.equal(origin, localOrigin);
      localOrigin = origin;
      relayExited = onExit;
      assert.equal(retryProvisioning, true);
      assert.equal(keepConnected, true);
      assert.equal(new URL(origin).hostname, '127.0.0.1');
      return { url: 'https://' + hosts[launches++], close: () => { relayClosed++; } };
    },
    verifyTunnel: async (origin, readiness, signal, { initialRetryDelays }) => {
      const publicHost = hosts[launches - 1];
      assert.equal(origin, 'https://' + publicHost);
      assert.equal(signal.aborted, false);
      assert.deepEqual(initialRetryDelays, [200, 400, 700]);
      if (launches === 1) assert.equal(addressReads, 0);
      const pending = remote.state({ id: 'first' });
      assert.equal(pending.url, '');
      assert.equal(pending.status, launches === 1 ? 'starting' : 'reconnecting');
      if (launches === 1) assert.equal(pending.stage, 'checking-route');
      assert.equal((await useHost(localOrigin + '/remote/', { Host: publicHost })).statusCode, 503);
      const response = await useHost(localOrigin + ROOM_PATH + '/ready', { Host: publicHost }, 'HEAD');
      assert.equal(response.statusCode, 204);
      assert.equal(response.headers['x-convoke-room'], readiness);
    }
  }});
  const started = await remote.setEnabled({ id: 'first', enabled: true, mode: 'internet' });
  assert.deepEqual(changes, [
    { scope: 'chat', revision: 1, status: 'starting', stage: 'listening' },
    { scope: 'chat', revision: 2, status: 'starting', stage: 'starting-relay' },
    { scope: 'chat', revision: 3, status: 'starting', stage: 'checking-route' },
    { scope: 'chat', revision: 4, status: 'ready', stage: '' }
  ]);
  assert.equal(addressReads, 2);
  assert.equal(started.status, 'ready');
  assert.equal(remote.isCurrent(started), true);
  const { origin, key } = credentials(started);
  const publicHost = hosts[0];
  assert.equal(origin, 'https://' + publicHost);
  assert.equal((await api(localOrigin, API, key)).status, 404);
  const denied = await useHost(localOrigin + API, { Host: publicHost });
  assert.equal(denied.statusCode, 401);
  assert.equal(denied.headers['x-convoke-phone'], '1');
  assert.equal((await useHost(localOrigin + API, { Host: publicHost, Authorization: 'Bearer ' + key })).statusCode, 200);
  assert.equal((await useHost(localOrigin + ROOM_PATH + '/ready', { Host: publicHost }, 'HEAD')).statusCode, 204);
  const sent = await useHost(localOrigin + API + '/first/messages', { Host: publicHost, Authorization: 'Bearer ' + key,
    'Content-Type': 'application/json' }, 'POST', JSON.stringify({ text: 'Keep running' }));
  assert.equal(sent.statusCode, 202);
  relayExited();
  assert.equal(remote.isCurrent(started), false);
  assert.equal(remote.state({ id: 'first' }).status, 'reconnecting');
  assert.equal(remote.state({ id: 'first' }).url, '');
  await renewed.promise;
  const next = remote.state({ id: 'first' });
  assert.equal(next.linkRenewed, true);
  assert.equal(phoneSignal.aborted, false);
  assert.deepEqual(credentials(next), { origin: 'https://' + hosts[1], key, chat: 'first' });
  assert.equal((await useHost(localOrigin + API, { Host: publicHost, Authorization: 'Bearer ' + key })).statusCode, 404);
  assert.equal((await useHost(localOrigin + API, { Host: hosts[1], Authorization: 'Bearer ' + key })).statusCode, 200);
  assert.equal(relayClosed, 1);
});

test('a temporary Internet route failure keeps the pairing URL and recovers without a new relay', { timeout: 5000 }, async t => {
  const unavailable = Promise.withResolvers();
  const recovered = Promise.withResolvers();
  let online = false;
  let launches = 0;
  const { remote } = createFixture(t, { remote: {
    relayCheckInterval: 10,
    startTunnel: async () => { launches++; return { url: 'https://retained.trycloudflare.com', close() {} }; },
    verifyTunnel: async () => {},
    probeTunnel: async () => online,
    onChange(state) {
      if (state.status === 'reconnecting') unavailable.resolve();
      if (online && state.status === 'ready') recovered.resolve();
    },
  } });
  const paired = await remote.setWorkspaceEnabled({ enabled: true, mode: 'internet' });
  await unavailable.promise;
  const reconnecting = remote.workspaceState();
  assert.equal(reconnecting.status, 'reconnecting');
  assert.equal(reconnecting.url, paired.url);
  online = true;
  await recovered.promise;
  assert.equal(remote.workspaceState().url, paired.url);
  assert.equal(remote.workspaceState().linkRenewed, undefined);
  assert.equal(launches, 1);
});

test('slow Internet DNS stays on one verified relay and reports progress without blocking Settings', async t => {
  const { waitForRoute } = require('./live-room-internet');
  const release = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const stages = [];
  let elapsed = 0, checks = 0, launches = 0;
  const { remote } = createFixture(t, { remote: {
    onChange(change) {
      stages.push(change.stage);
      if (change.status === 'ready') ready.resolve();
    },
    startTunnel: async () => {
      launches++;
      return { url: 'https://slow-dns.trycloudflare.com', close() {} };
    },
    verifyTunnel: (origin, nonce, signal, options) => waitForRoute(origin, nonce, signal, {
      ...options,
      now: () => elapsed,
      wait: async ms => { elapsed += ms; },
      async probe(url, token, abort, failed) {
        assert.equal(url, origin);
        assert.equal(token, nonce);
        assert.equal(abort, signal);
        checks++;
        if (elapsed < 14 * 60_000) { failed('ENOTFOUND'); return false; }
        await release.promise;
        return true;
      },
    }),
  } });
  const pending = await remote.setWorkspaceEnabled({ enabled: true, mode: 'internet', useDesktopPermissions: true });
  assert.equal(pending.status, 'starting');
  assert.equal(pending.stage, 'waiting-dns');
  assert.equal(pending.url, '');
  release.resolve();
  await ready.promise;
  assert.equal(launches, 1);
  assert.equal(stages.filter(s => s === 'waiting-dns').length, 1);
  assert.ok(elapsed >= 14 * 60_000 && checks < 150);
  assert.equal(remote.workspaceState().workspaceDesktopDefault, true);
  assert.match(remote.workspaceState().url, /^https:\/\/slow-dns\.trycloudflare\.com\/remote\/#key=/);
});

test('phone startup replaces a relay that exits before verification and closes the old one', async t => {
  let launches = 0, closed = 0, exit;
  const { remote } = createFixture(t, { remote: {
    reconnectDelays: [1],
    startTunnel: async (_url, { onExit }) => {
      exit = onExit;
      return { url: 'https://fixture-' + ++launches + '.trycloudflare.com', close() { closed++; } };
    },
    verifyTunnel: async (_url, _token, signal) => {
      if (launches === 1) exit();
      signal.throwIfAborted();
    }
  } });
  const snapshot = await remote.setEnabled({ id: 'first', mode: 'internet', enabled: true });
  assert.equal(snapshot.status, 'ready');
  assert.equal(closed, 1);
  assert.equal(launches, 2);
  assert.match(snapshot.url, /^https:\/\/fixture-2\./);
});

test('disabling phone access during background publication cancels the probe and discards the link', async t => {
  let closed = 0;
  const { remote } = createFixture(t, { remote: {
    startTunnel: async () => ({ url: 'https://dns-test.trycloudflare.com', close() { closed++; } }),
    verifyTunnel: async (_url, _token, signal, { onWaiting }) => {
      onWaiting('waiting-dns');
      await once(signal, 'abort');
      signal.throwIfAborted();
    },
  } });
  const pending = await remote.setWorkspaceEnabled({ mode: 'internet', enabled: true });
  assert.equal(pending.url, '');
  assert.equal(pending.stage, 'waiting-dns');
  const stopped = await remote.setWorkspaceEnabled({ enabled: false });
  assert.equal(stopped.status, 'off');
  assert.equal(stopped.url, '');
  assert.equal(closed, 1);
});

test('a workspace route failure can be retried without interrupting existing per-chat access', async t => {
  let checks = 0;
  const { remote } = createFixture(t, { remote: {
    startTunnel: async () => ({ url: 'https://workspace-fixture.trycloudflare.com', close() {} }),
    verifyTunnel: async () => { if (++checks === 1) throw new Error('private internal route diagnostic'); },
  } });
  const chatState = await remote.setEnabled({ id: 'first', enabled: true });
  const failed = await remote.setWorkspaceEnabled({ enabled: true, mode: 'internet' });
  assert.equal(failed.status, 'error');
  assert.equal(failed.url, '');
  assert.match(failed.error, /could not reach the new HTTPS phone link/i);
  assert.doesNotMatch(failed.error, /private/);
  const retried = await remote.setWorkspaceEnabled({ enabled: true, mode: 'internet' });
  assert.equal(retried.status, 'ready');
  assert.equal(retried.scope, 'workspace');
  assert.equal(remote.isCurrent(chatState), true);
  assert.equal(remote.isCurrent(failed), false);
  const { origin, key } = credentials(chatState);
  assert.equal((await api(origin, API, key)).status, 200);
});

test('cancelling Internet startup aborts route verification without exposing a link', async t => {
  const checkingRoute = Promise.withResolvers();
  const changes = [];
  let relayClosed = 0;
  const { remote } = createFixture(t, { remote: {
    onChange: change => changes.push(change),
    startTunnel: async () => ({
      url: 'https://fixture-cancel.trycloudflare.com', close: () => { relayClosed++; }
    }),
    verifyTunnel: async (_origin, _readiness, signal) => {
      checkingRoute.resolve(signal);
      await once(signal, 'abort');
      signal.throwIfAborted();
    }
  }});

  const starting = remote.setEnabled({ id: 'first', enabled: true, mode: 'internet' });
  const signal = await checkingRoute.promise;
  const stopped = await remote.setEnabled({ id: 'first', enabled: false });
  assert.equal(stopped.status, 'off');
  assert.equal(stopped.url, '');
  assert.equal(signal.aborted, true);
  assert.equal(relayClosed, 1);
  assert.deepEqual(await starting, stopped);
  assert.equal(changes.some(change => change.status === 'ready'), false);
});

test('phone Agents lists the entire roster and can open and message agents beyond the first hundred', async t => {
  const lastId = 'worker-104';
  const longLabel = 'Field test reviewer and quality assurance specialist '.repeat(3).trim();
  const messages = [];
  const { remote, conversations: [chat] } = createFixture(t, { workspace: {
    canSendRemoteAgentText: ({ id, agentId }) => id === 'first' && agentId === lastId,
    sendRemoteAgentText: ({ id, agentId, text }) => { messages.push({ id, agentId, text }); return {}; },
  } });
  chat.settings = { workers: Array.from({ length: 105 }, (_, index) => ({
    id: 'worker-' + index, label: index === 104 ? longLabel : 'Worker ' + index, provider: 'claude', model: 'opus',
  })) };
  const { origin, key } = credentials(await remote.setEnabled({ id: chat.id, enabled: true }));
  const route = `${API}/${chat.id}`;
  const response = await api(origin, route, key, { headers: { 'X-Convoke-Agent': lastId } });
  assert.equal(response.status, 200);
  const { chat: detail } = await response.json();
  assert.equal(detail.agents.length, 105);
  assert.equal(detail.agents.at(-1).id, lastId);
  assert.equal(detail.agents.at(-1).label, longLabel);
  assert.equal(detail.agent.id, lastId);
  assert.equal(detail.agent.canSend, true);

  const sent = await api(origin, `${route}/agents/${lastId}/messages`, key, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Follow up' }) });
  assert.equal(sent.status, 202);
  assert.deepEqual(messages, [{ id: chat.id, agentId: lastId, text: 'Follow up' }]);
});

test('phone Agents exposes scoped model and status, with only the selected worker’s public output', async t => {
  const providers = [{ id: 'claude', label: 'Claude', models: [
    { id: 'opus', label: 'Opus 5.5', reasoningModes: [{ id: 'medium', label: 'Medium' }] }
  ] }];
  const { remote, conversations } = createFixture(t, { workspace: { getState: () => ({ conversations, providers }) } });
  const [chat, other] = conversations;
  const worker = { id: 'worker', role: 'worker', status: 'running', label: 'Visual review',
    provider: 'claude', model: 'opus', reasoningMode: 'medium', text: 'Working report',
    instructions: 'private-old-assignment', worktree: { cwd: 'private-worktree' }, error: 'private-worker-error' };
  const run = { status: 'running', createdAt: DATE, agents: [worker, {
    id: 'reviewer', role: 'reviewer', provider: 'claude', label: 'private-reviewer', text: 'private-review'
  }], events: [
    { agentId: 'worker', type: 'agent_assignment', senderAgentId: 'lead', text: 'Review the visuals' },
    { agentId: 'worker', type: 'provider_call_started', phase: 'worker' },
    { agentId: 'worker', type: 'assistant_commentary', text: 'Reading the screenshots' },
    { agentId: 'worker', type: 'command_activity', command: 'private-command', status: 'running' }
  ] };
  chat.runs.push(run);
  other.runs.push({ agents: [{ ...worker, id: 'other-worker', label: 'Other chat', text: 'private-other' }] });
  const { origin, key } = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  const route = API + '/first';
  const read = async id => {
    const response = await api(origin, route, key, { headers: id ? { 'X-Convoke-Agent': id } : {} });
    assert.equal(response.status, 200);
    const json = await response.text();
    assert.doesNotMatch(json, /private-/);
    return JSON.parse(json).chat;
  };
  const list = await read();
  assert.deepEqual(list.agents, [{ id: 'worker', label: 'Visual review', status: 'running',
    model: { provider: 'Claude', model: 'Opus 5.5', reasoning: 'Medium' } }]);
  assert.equal(list.agent, undefined);
  assert.equal((await read('other-worker')).agent, undefined);
  assert.equal((await read('reviewer')).agent, undefined);
  assert.equal((await api(origin, API + '/second', key, { headers: { 'X-Convoke-Agent': 'other-worker' } })).status, 404);
  const live = await read('worker');
  assert.deepEqual(live.agent, { id: 'worker', assignment: 'Review the visuals', text: 'Working report',
    update: 'Reading the screenshots', activity: 'Running a command…' });

  worker.status = 'completed';
  worker.text = 'Completed visual report';
  run.status = 'completed';
  const completed = await read('worker');
  assert.equal(completed.agents[0].status, 'completed');
  assert.equal(completed.agent.text, 'Completed visual report');
  assert.equal(completed.agent.activity, undefined);

  const direct = { ...worker, status: 'running', text: 'New direct reply', instructions: 'Latest direct assignment' };
  chat.agentChats = [{ ...direct, runs: [{ id: 'direct', status: 'running', createdAt: DATE,
    agents: [direct], events: [] }], messages: [] }];
  const directReply = await read('worker');
  assert.equal(directReply.agents[0].status, 'running');
  assert.equal(directReply.agent.text, 'New direct reply');
});

test('selected phone agent timelines cache direct history and retain their delegated report', async t => {
  const { remote, conversations: [chat] } = createFixture(t);
  const worker = { id: 'worker', role: 'worker', provider: 'claude', label: 'Builder', model: 'test', status: 'completed' };
  const direct = { id: 'direct-turn', status: 'completed', finishedAt: DATE, agents: [worker], events: [
    { type: 'assistant_commentary', agentId: 'worker', text: 'Checking the report.' },
    { type: 'command_activity', agentId: 'worker', status: 'succeeded', command: 'private-command' }
  ] };
  chat.agentChats = [{ ...worker, runs: [direct], messages: [{ id: 'agent-answer', runId: direct.id, role: 'assistant', text: 'The report is done.' }] }];
  chat.runs.push({ id: 'delegated-turn', status: 'running', createdAt: DATE, agents: [{ ...worker, status: 'running', text: 'Working on the mockup.' }],
    events: [{ type: 'assistant_commentary', agentId: 'worker', text: 'Reviewing the mockup.' },
      { type: 'assistant_commentary', agentId: 'other-worker', text: 'private-other-agent' }] });
  const { origin, key } = credentials(await remote.setEnabled({ id: chat.id, enabled: true }));
  const read = async version => {
    const headers = { 'X-Convoke-Agent': worker.id, ...(version && { 'X-Convoke-Agent-History': version }) };
    const response = await api(origin, API + '/' + chat.id, key, { headers });
    const data = await response.text();
    assert.doesNotMatch(data, /private-/);
    return JSON.parse(data).chat;
  };
  const active = await read();
  assert.equal(active.turn.events.length, 0);
  assert.equal(active.agent.turn.id, 'delegated-turn');
  assert.equal(active.agent.turn.agentId, worker.id);
  assert.equal(active.agent.turn.events[0].text, 'Reviewing the mockup.');
  assert.equal(active.agent.messages[0].runId, 'direct-turn');
  assert.equal(active.agent.turns['direct-turn'].events[0].text, 'Checking the report.');
  const unchanged = await read(active.agent.historyVersion);
  assert.equal(unchanged.agent.messages, undefined);
  assert.equal(unchanged.agent.turns, undefined);
  assert.deepEqual(unchanged.agent.turn, active.agent.turn);

  chat.agentChats = [];
  chat.runs[0].status = 'completed';
  chat.runs[0].agents[0].status = 'completed';
  const finished = await read();
  assert.equal(finished.agent.turn.id, 'delegated-turn');
  assert.equal(finished.agent.turn.status, 'completed');
});

test('phone model changes are scoped to the enabled idle chat and its safe provider catalog', async t => {
  const providers = [
    { id: 'claude', label: 'Claude', installed: true, authenticated: true, credentials: 'fixture-secret',
      models: [{ id: 'opus', label: 'Opus 5.5', defaultReasoningMode: 'medium', reasoningModes: [
        { id: 'medium', label: 'Medium', description: 'fixture-private-reasoning' }, { id: 'high', label: 'High' }
      ], defaultServiceTier: 'priority', serviceTiers: [
        { id: 'priority', label: 'Fast', detail: 'fixture-private-tier' }, { id: 'fixture-unavailable' }
      ] }, { id: 'fable', label: 'Fable 5.2' }, { id: 'credit-flag', resolvedModel: 'claude-fable-5-1', requiresExtraUsage: true },
        { id: 'claude-fable-5-1' }, { id: 'default', label: 'Provider default' }] },
    { id: 'external', label: 'Disconnected', installed: true, authenticated: false, models: [{ id: 'unavailable' }] },
  ];
  let writes = 0;
  const { remote, conversations } = createFixture(t, { workspace: {
    getState: () => ({ conversations, providers }),
    setRemoteLeadModel: ({ id, selection, active }) => {
      assert.equal(id, 'first');
      assert.ok(active());
      writes++;
      conversations[0].settings.lead = selection;
      return selection;
    }
  } });
  const [chat] = conversations;
  chat.settings = { lead: { provider: 'claude', model: 'opus', reasoningMode: 'medium', serviceTier: 'priority' } };
  const { origin, key } = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  const route = API + '/first/model';
  const update = body => api(origin, route, key, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await api(origin, route)).status, 401);
  assert.equal((await api(origin, API + '/second/model', key)).status, 404);
  const response = await api(origin, route, key);
  const json = await response.text();
  assert.doesNotMatch(json, /fixture-|claude-fable-5-1|credit-flag|Provider default|Disconnected/);
  assert.deepEqual(JSON.parse(json), {
    providers: [{ id: 'claude', label: 'Claude', models: [{ id: 'opus', label: 'Opus 5.5', defaultMode: 'medium',
      serviceTiers: [{ id: 'priority', label: 'Fast' }], defaultServiceTier: 'priority',
      modes: [{ id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }] },
      { id: 'fable', label: 'Fable 5.2', defaultMode: '', modes: [] }] }],
    selection: chat.settings.lead
  });
  const choice = { provider: 'claude', model: 'fable', reasoningMode: '' };
  for (const invalid of [{ ...choice, model: 'claude-fable-5-1' }, { ...choice, reasoningMode: 'ultra' }, { ...choice, serviceTier: 'fast' }]) {
    assert.equal((await update(invalid)).status, 400);
  }
  chat.runs.push({ status: 'running', model: chat.settings.lead });
  assert.equal((await update(choice)).status, 409);
  assert.equal(writes, 0);
  chat.runs[0].status = 'completed';
  const previous = chat.settings.lead;
  assert.equal((await update({ ...previous, serviceTier: null })).status, 400);
  assert.equal((await update({ ...previous, serviceTier: 'fast' })).status, 400);
  assert.equal((await update({ ...previous, serviceTier: '' })).status, 200);
  assert.equal(chat.settings.lead.serviceTier, '');
  assert.equal((await update(previous)).status, 200);
  assert.equal(chat.settings.lead.serviceTier, 'priority');
  assert.deepEqual(await (await update(choice)).json(), { model: { provider: 'Claude', model: 'Fable 5.2', reasoning: '' } });
  assert.deepEqual(chat.settings.lead, choice);
  assert.equal(writes, 3);
});

test('phone files stream only a signed artifact of a still-shared message, with native image and video ranges', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-phone-files-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const folder = path.join(temp, 'project');
  const outside = path.join(temp, 'elsewhere');
  await fs.mkdir(folder);
  await fs.mkdir(outside);
  const png = Buffer.from('89504e470d0a1a0a012345', 'hex');
  await Promise.all([
    fs.writeFile(path.join(folder, 'still.png'), png), fs.writeFile(path.join(folder, 'clip.mp4'), '0000ftypisomVideo'),
    fs.writeFile(path.join(folder, 'source.blend'), 'BLENDER'), fs.writeFile(path.join(folder, 'setup.exe'), 'Installer'),
    fs.writeFile(path.join(folder, 'fake.png'), 'not an image'), fs.writeFile(path.join(outside, 'other.blend'), 'private'),
    fs.symlink(outside, path.join(folder, 'junction'), process.platform === 'win32' ? 'junction' : 'dir'),
  ]);
  const hidden = path.join(folder, '.private');
  await fs.mkdir(hidden);
  await Promise.all([
    fs.writeFile(path.join(hidden, 'hidden.txt'), 'private'),
    fs.symlink(hidden, path.join(folder, 'alias'), process.platform === 'win32' ? 'junction' : 'dir'),
    fs.link(path.join(outside, 'other.blend'), path.join(folder, 'hardlink.blend')),
  ]);
  const store = createAttachmentStore(temp);
  t.after(() => store.close());
  const attachment = await store.stage({ name: 'my image.png', bytes: png });
  await store.persist([attachment.id]);
  store.sent([attachment.id]);
  const media = createReplyMedia({ directory: () => folder });
  const { remote, conversations } = createFixture(t, { remote: {
    openPhoneFile: media.openPhoneFile, openPhoneImage: id => store.openPreview(id, true),
  } });
  const source = ['still.png', 'clip.mp4', 'source.blend', 'setup.exe', 'fake.png', 'junction/other.blend', 'output/',
    'alias/hidden.txt', 'hardlink.blend', '.env', 'a.pem'];
  conversations[0].messages = [{ id: 'upload', role: 'user', text: '', attachments: [attachment] }, {
    id: 'reply', role: 'assistant', text: source.map(name => '[File](<' + name + '>)').join('\n') + '\n`[Code](secret.zip)`'
  }];
  const { origin, key } = credentials(await remote.setEnabled({ enabled: true, id: 'first' }));
  await remote.setEnabled({ enabled: true, id: 'second' });
  const getMessages = async () => (await (await api(origin, API + '/first', key)).json()).chat.messages;
  const liveRun = { id: 'visual-run', status: 'running', pendingQuestion: {
    id: 'visual-question', prompt: 'Does `still.png` look good? [File](setup.exe)', options: ['Yes', 'No'],
  } };
  conversations[0].runs.push(liveRun);
  const details = (await (await api(origin, API + '/first', key)).json()).chat;
  assert.equal(details.question.artifacts.length, 1);
  const liveImage = details.question.artifacts[0];
  assert.equal(liveImage.name, 'still.png');
  assert.deepEqual(Buffer.from(await (await api(origin, liveImage.url)).arrayBuffer()), png);
  liveRun.pendingQuestion.id = 'replacement';
  assert.equal((await api(origin, liveImage.url)).status, 404);
  conversations[0].runs.pop();
  const [upload, reply] = await getMessages();
  assert.equal(upload.artifacts[0].name, 'my image.png');
  assert.equal(upload.artifacts[0].url.includes(attachment.id), false);
  assert.deepEqual(Buffer.from(await (await api(origin, upload.artifacts[0].url)).arrayBuffer()), png);
  const files = Object.fromEntries(reply.artifacts.map(item => [item.reference, item]));
  assert.deepEqual(Object.keys(files), source.slice(0, -2));
  assert.equal(files['output/'].kind, 'folder');
  assert.equal(files['output/'].url, undefined);
  const asset = files['still.png'].url;
  assert.ok(!asset.includes('still.png') && !asset.includes(key));
  assert.match((await api(origin, '/remote/')).headers.get('content-security-policy'), /media-src 'self'/);
  assert.equal((await api(origin, asset, undefined, { method: 'HEAD' })).headers.get('content-type'), 'image/png');
  const video = await api(origin, files['clip.mp4'].url, undefined, { headers: { Range: 'bytes=4-7' } });
  assert.equal(video.status, 206);
  assert.equal(video.headers.get('content-range'), 'bytes 4-7/17');
  assert.equal(await video.text(), 'ftyp');
  assert.equal((await api(origin, asset, undefined, { headers: { Range: 'bytes=100-200' } })).status, 416);
  for (const [name, text] of [['source.blend', 'BLENDER'], ['setup.exe', 'Installer']]) {
    const response = await api(origin, files[name].url);
    assert.match(response.headers.get('content-disposition'), /^attachment/);
    assert.equal(await response.text(), text);
  }
  assert.equal((await api(origin, files['fake.png'].url)).status, 404);
  assert.equal((await api(origin, files['junction/other.blend'].url)).status, 404);
  assert.equal((await api(origin, files['alias/hidden.txt'].url)).status, 404);
  assert.equal((await api(origin, files['hardlink.blend'].url)).status, 404);
  assert.equal((await api(origin, asset.replace('/first/', '/second/'), key)).status, 404);
  assert.equal((await api(origin, asset + 'x', key)).status, 404);
  conversations[0].messages[1].text = '[Replaced](other.png)';
  assert.equal((await api(origin, asset)).status, 404);
  conversations[0].messages[1].text = '[Again](still.png)';
  await remote.setEnabled({ enabled: false, id: 'first' });
  assert.equal((await api(origin, asset)).status, 404);
  await remote.setEnabled({ enabled: true, id: 'first' });
  assert.equal((await api(origin, asset)).status, 404);
  const replacement = (await getMessages())[1].artifacts[0].url;
  assert.notEqual(asset, replacement);
  assert.deepEqual(Buffer.from(await (await api(origin, replacement)).arrayBuffer()), png);
});

test('phone worker messages target an authorized lane, queue while busy and stop with its grant', async t => {
  const messages = [{ role: 'user', text: 'Worker question', attachments: [{ path: 'private' }] }];
  const deliveries = [];
  const { remote, conversations } = createFixture(t, { workspace: {
    canSendRemoteAgentText: ({ id, agentId }) => id === 'first' && agentId === 'worker',
    sendRemoteAgentText: ({ id, agentId, text, active, signal }) => {
      deliveries.push({ id, agentId, text, active, signal });
      return deliveries.length === 1 ? { finished: once(signal, 'abort') } : { followUpResult: { mode: 'queue' } };
    },
  } });
  conversations[0].agentChats = [{ id: 'worker', label: 'Research', provider: 'test', messages, runs: [] }];
  const { origin, key } = credentials(await remote.setEnabled({ enabled: true, id: 'first' }));
  const read = async () => (await (await api(origin, API + '/first', key, { headers: { 'X-Convoke-Agent': 'worker' } })).json()).chat;
  const post = (chat, agent, body) => api(origin, API + '/' + chat + '/agents/' + agent + '/messages', key, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const chosen = await read();
  assert.equal(chosen.agent.canSend, true);
  assert.deepEqual(chosen.agent.messages, [{ id: '0', role: 'user', text: 'Worker question', createdAt: '' }]);
  assert.equal((await post('second', 'worker', { text: 'unauthorized chat' })).status, 404);
  assert.equal((await post('first', 'reviewer', { text: 'unknown lane' })).status, 409);
  assert.equal((await post('first', 'worker', { text: 'Hello', cwd: 'private' })).status, 400);
  assert.equal((await post('first', 'worker', { text: ' Hello ' })).status, 202);
  assert.equal((await read()).agents[0].status, 'running');
  assert.deepEqual(await (await post('first', 'worker', { text: 'Follow-up' })).json(), { accepted: true, followUpResult: { mode: 'queue' } });
  assert.deepEqual(deliveries.map(item => [item.id, item.agentId, item.text]), [['first', 'worker', 'Hello'], ['first', 'worker', 'Follow-up']]);
  assert.ok(deliveries[0].active());
  await remote.setEnabled({ enabled: false, id: 'first' });
  assert.ok(deliveries.every(item => item.signal.aborted && !item.active()));
});

test('workspace pairing confirms authenticated discovery once and replacement invalidates previous credentials', async t => {
  const { remote } = createFixture(t);
  const options = { enabled: true, mode: 'lan', useDesktopPermissions: false };
  const initial = await remote.setWorkspaceEnabled(options);
  const first = credentials(initial);
  assert.equal((await api(first.origin, API, 'x'.repeat(43))).status, 401);
  assert.equal(remote.workspaceState().pairedAt, undefined);
  const response = await api(first.origin, API, first.key);
  assert.equal((await response.json()).chats.length, 2);
  const paired = remote.workspaceState();
  assert.ok(paired.pairedAt);
  await api(first.origin, API, first.key);
  assert.equal(remote.workspaceState().revision, paired.revision);
  const replacement = await remote.setWorkspaceEnabled({ ...options, replaceLink: true });
  assert.equal(replacement.pairedAt, undefined);
  assert.equal(replacement.workspaceDesktopDefault, false);
  const next = credentials(replacement);
  assert.notEqual(next.key, first.key);
  assert.equal((await api(next.origin, API, first.key)).status, 401);
  assert.equal((await api(next.origin, API, next.key)).status, 200);
  assert.ok(remote.workspaceState().pairedAt);
  await remote.setWorkspaceEnabled({ enabled: false });
  assert.equal(remote.workspaceState().pairedAt, undefined);
  await assert.rejects(remote.setWorkspaceEnabled({ ...options, replaceLink: true }), /Enable workspace/);
});

test('Tailscale validates device names, restores only the same device and revokes saved access', async t => {
  const {tailOrigin} = require('./tailscale');
  const device = host => tailOrigin({BackendState:'Running', Self:{DNSName:host}});
  assert.throws(() => device('mac.tail.ts.net.invalid'));
  let origin = device('mac.tail.ts.net.');
  let saved;
  let closed = 0;
  const options = {remote:{
    privateStore:{read:()=>saved, save:value=>{saved=value;}, clear:()=>{saved=undefined;}},
    startPrivate:async local=>{
      assert.equal(new URL(local).hostname,'127.0.0.1');
      return {origin, close(){closed++;}};
    },
    verifyTunnel:async url=>assert.equal(url,origin.origin)
  }};
  const enable = {mode:'tailscale',enabled:true,remember:true};
  const a=createFixture(t,options).remote;
  const first=await a.setWorkspaceEnabled({...enable,useDesktopPermissions:true});
  assert.equal(credentials(first).origin,'https://mac.tail.ts.net:8443');
  await a.close();
  assert.equal(closed,1);
  const b=createFixture(t,options).remote;
  const restored=await b.setWorkspaceEnabled(enable);
  assert.equal(restored.url,first.url);
  assert.equal(restored.workspaceDesktopDefault,false);
  const rotated=await b.setWorkspaceEnabled({...enable,replaceLink:true});
  assert.notEqual(rotated.url,first.url);
  await b.close();
  origin=device('other.tail.ts.net.');
  const c=createFixture(t,options).remote;
  const changed=await c.setWorkspaceEnabled(enable);
  assert.notEqual(credentials(changed).key,credentials(rotated).key);
  await c.setWorkspaceEnabled({enabled:false});
  assert.equal(saved,undefined);
  assert.equal(closed,4);
});

test('remembered private access recovers on startup and Serve exit without changing the pairing', async t => {
  const {tailOrigin, TailscaleError} = require('./tailscale');
  const origin = new URL('https://pc.tail.ts.net:8443');
  let saved = {origin:origin.origin, key:'T'.repeat(43)};
  let starts = 0, closes = 0, probes = 0, exit;
  const {remote} = createFixture(t, {remote:{
    privateStore:{read:()=>saved, save:value=>{saved=value;}, clear:()=>{saved=undefined;}},
    reconnectDelays:[5],
    startPrivate:async (_, signal, onExit) => {
      if (++starts === 1) tailOrigin({BackendState:'Starting'});
      exit = onExit;
      return {origin,close(){closes++;}};
    },
    verifyTunnel:async () => { if (++probes === 1) throw Error('offline'); }
  }});
  const initial = await remote.setWorkspaceEnabled({enabled:true,mode:'tailscale',remember:true});
  assert.equal(initial.status,'reconnecting');
  assert.equal(initial.url,'');
  await waitForPrivate(remote, () => starts >= 3);
  const ready = remote.workspaceState();
  assert.equal(credentials(ready).key, 'T'.repeat(43));
  assert.equal(ready.workspaceDesktopDefault,false);
  const staleExit = exit;
  exit(new TailscaleError('stopped',true));
  await waitForPrivate(remote, () => starts >= 4);
  staleExit(new Error('late exit'));
  assert.equal(remote.workspaceState().url,ready.url);
  assert.equal(closes,2);
  await remote.setWorkspaceEnabled({enabled:false});
  assert.equal(saved,undefined);
  assert.equal(closes,3);
});

async function waitForPrivate(remote, condition) {
  for (let i = 0; i < 200; i++) {
    if (condition() && remote.workspaceState().status === 'ready') return;
    await new Promise(resolve => setTimeout(resolve,10));
  }
  assert.fail('Private connection did not recover');
}

test('a silent private route outage recovers and disabling access cancels pending retries', async t => {
  const {TailscaleError} = require('./tailscale');
  let saved, starts = 0, checks = 0, exit;
  const {remote} = createFixture(t,{remote:{
    privateStore:{read:()=>saved,save:value=>{saved=value;},clear:()=>{saved=undefined;}},
    reconnectDelays:[30],relayCheckInterval:5,
    startPrivate:async (_, signal, onExit) => {
      starts++;
      exit = onExit;
      return {origin:new URL('https://pc.tail.ts.net:8443'),close(){}};
    },
    verifyTunnel:async()=>{},
    probeTunnel:async()=> ++checks > 3
  }});
  const initial=await remote.setWorkspaceEnabled({enabled:true,mode:'tailscale',remember:true});
  await waitForPrivate(remote, () => starts > 1);
  assert.equal(remote.workspaceState().url,initial.url);
  exit(new TailscaleError('stopped',true));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(remote.workspaceState().status,'reconnecting');
  await remote.setWorkspaceEnabled({enabled:false});
  await new Promise(resolve => setTimeout(resolve,60));
  assert.equal(remote.workspaceState().status,'off');
  assert.equal(starts,2);
  assert.equal(saved,undefined);
});

test('a different private host cannot inherit an active pairing during recovery', async t => {
  const {TailscaleError} = require('./tailscale');
  let saved, exit, origin = new URL('https://pc.tail.ts.net:8443');
  const failure = Promise.withResolvers();
  const {remote} = createFixture(t,{remote:{
    privateStore:{read:()=>saved,save:value=>{saved=value;}},
    reconnectDelays:[1],
    startPrivate:async (_, signal, onExit) => {
      exit = onExit;
      return {origin,close(){}};
    },
    verifyTunnel:async()=>{},
    onChange:state=>{if (state.status==='error') failure.resolve();}
  }});
  await remote.setWorkspaceEnabled({enabled:true,mode:'tailscale',remember:true});
  const previous = saved;
  origin = new URL('https://laptop.other.ts.net:8443');
  exit(new TailscaleError('stopped',true));
  await Promise.race([failure.promise, new Promise((_,reject) =>
    setTimeout(() => reject(Error('Missing host change error')),2000).unref())]);
  assert.equal(remote.workspaceState().url,'');
  assert.match(remote.workspaceState().error,/address changed/);
  assert.equal(saved,previous);
});

test('turning off a private link cancels outstanding verification without saving access', async t => {
  const verifying = Promise.withResolvers();
  let saves = 0, closes = 0;
  const {remote} = createFixture(t,{remote:{
    privateStore:{read:()=>null,save(){saves++;},clear(){}},
    startPrivate:async()=>({origin:new URL('https://pc.tail.ts.net:8443'),close(){closes++;}}),
    verifyTunnel:async(_,nonce,signal)=>{
      verifying.resolve();
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    }
  }});
  const starting = remote.setWorkspaceEnabled({enabled:true,mode:'tailscale',remember:true});
  await verifying.promise;
  await remote.setWorkspaceEnabled({enabled:false});
  assert.equal((await starting).status,'off');
  assert.equal(saves,0);
  assert.equal(closes,1);
});

test('remembered access still reports required Tailscale setup instead of retrying it', async t => {
  const {tailOrigin} = require('./tailscale');
  const {remote} = createFixture(t,{remote:{
    privateStore:{read:()=>null}, startPrivate:async()=>tailOrigin({BackendState:'NeedsLogin'})
  }});
  const state=await remote.setWorkspaceEnabled({enabled:true,mode:'tailscale',remember:true});
  assert.equal(state.status,'error');
  assert.match(state.error,/Sign in/);
  assert.equal(state.url,'');
});

test('Tailscale fails closed if the HTTPS readiness probe fails',async t=>{
  const {remote}=createFixture(t,{remote:{
    startPrivate:async()=>({origin:new URL('https://mac.tail.ts.net:8443'),close(){}}),
    verifyTunnel:async()=>{throw Error('offline');}
  }});
  const state=await remote.setWorkspaceEnabled({enabled:true,mode:'tailscale'});
  assert.equal(state.status,'error');
  assert.equal(state.url,'');
});

test('Serve setup interrupts the probe, exposes only the official setup link and clears on retry', async t => {
  const {serveError} = require('./tailscale');
  const url = 'https://login.tailscale.com/f/serve?node=test123';
  const notice = 'Serve is not enabled on your tailnet.\nTo enable, visit:\n';
  assert.equal(serveError(notice + url.replace('.com/', '.com.invalid/') + '\n'), undefined);
  assert.equal(serveError(notice + url + '&other=1\n'), undefined);
  let attempts = 0;
  const {remote} = createFixture(t, {remote: {
    startPrivate: async (_, signal, onExit) => {
      if (++attempts === 1) setImmediate(() => onExit(serveError(notice + url + '\r\n')));
      return {origin: new URL('https://pc.tail.ts.net:8443'), close() {}};
    },
    verifyTunnel: async (_, readiness, signal) => {
      if (attempts === 1) await new Promise((resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), {once:true}));
    }
  }});
  const start = () => remote.setWorkspaceEnabled({enabled:true,mode:'tailscale'});
  const failed = await start();
  assert.equal(failed.setupUrl, url);
  assert.match(failed.error, /Serve is disabled/);
  assert.equal(failed.url, '');
  const ready = await start();
  assert.equal(ready.status, 'ready');
  assert.equal(ready.setupUrl, undefined);
});

test('phone transcripts carry model drafts only on assistant messages', async t => {
  const {remote,conversations} = createFixture(t);
  const suggestion = 'show me the bridge from street level';
  conversations[0].messages = [{role:'user',text:'add a bridge',suggestion},
    {role:'assistant',text:'Added the bridge.',suggestion}];
  const {origin,key} = credentials(await remote.setEnabled({enabled:true,id:'first'}));
  const {chat} = await (await api(origin, API + '/first', key)).json();
  assert.equal(chat.messages[0].suggestion,undefined);
  assert.equal(chat.messages[1].suggestion,suggestion);
});
