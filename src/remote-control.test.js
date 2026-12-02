'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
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

function useHost(url, headers, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { headers, method }, res => {
      res.resume();
      res.once('end', () => resolve(res));
    });
    req.once('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('Timed out')));
    req.end();
  });
}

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
    chats: [{ id: 'first', title: 'First chat', updatedAt: DATE, status: 'completed' }], mode: 'lan'
  });
  assert.equal((await api(origin, API + '/second', key)).status, 404);
  assert.equal((await send(origin, 'second', key, { text: 'Denied' })).status, 404);
  const { chat: { historyVersion, ...detail } } = await (await api(origin, API + '/first', key)).json();
  assert.match(historyVersion, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(detail, {
    id: 'first', title: 'First chat', updatedAt: DATE, status: 'completed', messages: [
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

test('phone sends validate text, marshal the right lane, and abort on revocation', async t => {
  const turns = new Map();
  const { remote, conversations } = createFixture(t, { workspace: {
    sendRemoteText: ({ id, text, active, signal }) => {
      assert.ok(active());
      const { promise, resolve } = Promise.withResolvers();
      signal.addEventListener('abort', resolve, { once: true });
      turns.set(id, { text, active, signal });
      return { finished: promise };
    }
  }});
  const { origin, key } = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  await remote.setEnabled({ id: 'second', enabled: true });
  for (const body of [{ text: '' }, { text: 'x'.repeat(20_001) }, { text: 'Hi', cwd: 'injected' }]) {
    assert.equal((await send(origin, 'first', key, body)).status, 400);
  }
  assert.equal((await send(origin, 'first', key, { text: 'x'.repeat(121_000) })).status, 413);
  assert.equal((await api(origin, API + '/first/messages', key, { method: 'POST', body: 'text' })).status, 415);
  assert.equal(turns.size, 0);
  conversations[0].runs.push({ status: 'running' });
  assert.equal((await send(origin, 'first', key, { text: 'Wait' })).status, 409);
  conversations[0].runs[0].status = 'waiting_for_input';

  assert.equal((await send(origin, 'first', key, { text: ' Keep this ' })).status, 202);
  assert.equal((await send(origin, 'first', key, { text: 'Busy' })).status, 409);
  assert.equal((await send(origin, 'second', key, { text: 'Concurrent lane' })).status, 202);
  assert.equal(turns.get('first').text, 'Keep this');
  assert.equal((await (await api(origin, API + '/first', key)).json()).chat.status, 'running');

  await remote.revoke('first');
  assert.equal(turns.get('first').signal.aborted, true);
  assert.equal(turns.get('first').active(), false);
  assert.equal(turns.get('second').active(), true);
  await remote.close();
  assert.equal(turns.get('second').signal.aborted, true);
  assert.equal(turns.get('second').active(), false);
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

test('Internet mode uses a loopback-only origin and revokes access if its relay ends', async t => {
  const publicHost = 'fixture-phone.trycloudflare.com';
  let localOrigin, relayExited, relayClosed = 0, addressReads = 0;
  const changes = [];
  const { remote } = createFixture(t, { remote: {
    onChange: change => changes.push(change),
    networkAddresses: () => { addressReads++; return LAN; },
    startTunnel: async (origin, { onExit }) => {
      localOrigin = origin;
      relayExited = onExit;
      assert.equal(new URL(origin).hostname, '127.0.0.1');
      return { url: 'https://' + publicHost, close: () => { relayClosed++; } };
    },
    verifyTunnel: async (origin, readiness, signal, { initialRetryDelays }) => {
      assert.equal(origin, 'https://' + publicHost);
      assert.equal(signal.aborted, false);
      assert.deepEqual(initialRetryDelays, [200, 400, 700]);
      assert.equal(addressReads, 0);
      const pending = remote.state({ id: 'first' });
      assert.equal(pending.url, '');
      assert.equal(pending.status, 'starting');
      assert.equal(pending.stage, 'checking-route');
      assert.equal((await useHost(localOrigin + '/remote/', { Host: publicHost })).statusCode, 503);
      const response = await useHost(localOrigin + ROOM_PATH + '/ready', { Host: publicHost }, 'HEAD');
      assert.equal(response.statusCode, 204);
      assert.equal(response.headers['x-convoke-room'], readiness);
    }
  }});
  const started = await remote.setEnabled({ id: 'first', enabled: true, mode: 'internet' });
  assert.deepEqual(changes, [
    { revision: 1, status: 'starting', stage: 'listening' },
    { revision: 2, status: 'starting', stage: 'starting-relay' },
    { revision: 3, status: 'starting', stage: 'checking-route' },
    { revision: 4, status: 'ready', stage: '' }
  ]);
  assert.equal(addressReads, 2);
  assert.equal(started.status, 'ready');
  assert.equal(remote.isCurrent(started), true);
  const { origin, key } = credentials(started);
  assert.equal(origin, 'https://' + publicHost);
  assert.equal((await api(localOrigin, API, key)).status, 404);
  assert.equal((await useHost(localOrigin + API, { Host: publicHost, Authorization: 'Bearer ' + key })).statusCode, 200);
  assert.equal((await useHost(localOrigin + ROOM_PATH + '/ready', { Host: publicHost }, 'HEAD')).statusCode, 404);
  relayExited();
  assert.equal(remote.isCurrent(started), false);
  assert.equal(remote.state({ id: 'first' }).status, 'error');
  assert.equal(remote.state({ id: 'first' }).url, '');
  const next = credentials(await remote.setEnabled({ id: 'first', enabled: true, mode: 'lan' }));
  assert.notEqual(next.key, key);
  assert.equal(relayClosed, 1);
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
