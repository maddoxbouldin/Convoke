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

test('phone questions show choices and accept only an answer to the current turn', async t => {
  const answers = [];
  const { remote, conversations } = createFixture(t, { workspace: {
    sendRemoteText({ id, text, questionRunId }) {
      answers.push({ id, text, questionRunId });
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
  assert.deepEqual((await read()).question, { runId: 'question-run', prompt: 'Which scene?', options: ['Tower', 'Creek'], recommended: 1 });
  assert.equal((await send(origin, 'first', key, { text: 'Tower', questionRunId: 'wrong-run' })).status, 409);
  assert.equal((await send(origin, 'first', key, { text: 'Creek', questionRunId: 'question-run' })).status, 202);
  assert.equal((await send(origin, 'first', key, { text: 'Creek', questionRunId: 'question-run' })).status, 409);
  assert.equal((await read()).question, undefined);
  assert.deepEqual(answers, [{ id: 'first', text: 'Creek', questionRunId: 'question-run' }]);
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

test('phone activity follows the live turn without publishing tool payloads or hidden reasoning', async t => {
  const { remote, conversations: [chat] } = createFixture(t);
  const events = [
    { type: 'assistant_commentary', agentId: 'lead', phase: 'planning', sectionId: 'plan', text: 'private-plan' },
    { type: 'provider_call_started', agentId: 'lead', phase: 'direct', callId: 'call' },
    { type: 'reasoning_delta', agentId: 'lead', callId: 'call', text: 'private-reasoning' }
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

test('phone model changes are scoped to the enabled idle chat and its safe provider catalog', async t => {
  const providers = [
    { id: 'claude', label: 'Claude', installed: true, authenticated: true, credentials: 'fixture-secret',
      models: [{ id: 'opus', label: 'Opus 5.5', defaultReasoningMode: 'medium', reasoningModes: [
        { id: 'medium', label: 'Medium', description: 'fixture-private-reasoning' }, { id: 'high', label: 'High' }
      ] }, { id: 'fable', label: 'Fable' }, { id: 'credit-flag', requiresExtraUsage: true }, { id: 'default', label: 'Provider default' }] },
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
  chat.settings = { lead: { provider: 'claude', model: 'opus', reasoningMode: 'medium' } };
  const { origin, key } = credentials(await remote.setEnabled({ id: 'first', enabled: true }));
  const route = API + '/first/model';
  const update = body => api(origin, route, key, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await api(origin, route)).status, 401);
  assert.equal((await api(origin, API + '/second/model', key)).status, 404);
  const response = await api(origin, route, key);
  const json = await response.text();
  assert.doesNotMatch(json, /fixture-|Fable|credit-flag|Provider default|Disconnected/);
  assert.deepEqual(JSON.parse(json), {
    providers: [{ id: 'claude', label: 'Claude', models: [{ id: 'opus', label: 'Opus 5.5', defaultMode: 'medium',
      modes: [{ id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }] }] }],
    selection: chat.settings.lead
  });
  const choice = { provider: 'claude', model: 'opus', reasoningMode: 'high' };
  for (const invalid of [{ ...choice, model: 'fable' }, { ...choice, reasoningMode: 'ultra' }, { ...choice, serviceTier: 'fast' }]) {
    assert.equal((await update(invalid)).status, 400);
  }
  chat.runs.push({ status: 'running', model: chat.settings.lead });
  assert.equal((await update(choice)).status, 409);
  assert.equal(writes, 0);
  chat.runs[0].status = 'completed';
  assert.deepEqual(await (await update(choice)).json(), { model: { provider: 'Claude', model: 'Opus 5.5', reasoning: 'High' } });
  assert.deepEqual(chat.settings.lead, choice);
  assert.equal(writes, 1);
});
