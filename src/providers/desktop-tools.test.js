'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { agentUrl, withDesktopTools } = require('./desktop-tools');
const { createActionApprovals } = require('../action-approvals');
const { createActivityScreenshots } = require('../activity-screenshots');
const { createPcControl } = require('../workbench/pc-control');

test('Notepad window changes require approval of the exact window for each request', { skip: process.platform !== 'win32' }, async () => {
  const target = { hwnd: '510', pid: 20, started: '100', title: 'Fixture', path: 'fixture-notepad.exe' };
  const calls = [];
  let allow = false;
  const tools = withDesktopTools(null, { conversationId: 'chat', provider: 'test', model: 'demo',
    dispatch(name, args) {
      calls.push(name);
      if (name === 'identify_notepad_window') return target;
      assert.deepEqual(args, { state: 'maximize', target });
      return { state: args.state };
    },
    approveAction(action) {
      assert.equal(action.requireUser, true);
      assert.equal(action.autoEligible, false);
      assert.match(action.details, /maximize.*Fixture.*510.*20/);
      return allow;
    } });
  await assert.rejects(tools.execute('desktop_notepad_window', { state: 'close' }));
  await assert.rejects(tools.execute('desktop_notepad_window', { state: 'maximize' }), /declined/);
  assert.deepEqual(calls, ['identify_notepad_window']);
  allow = true;
  assert.deepEqual(JSON.parse(await tools.execute('desktop_notepad_window', { state: 'maximize' })), { state: 'maximize' });
  assert.deepEqual(calls.slice(1), ['identify_notepad_window', 'desktop_notepad_window']);
});

test('browser URLs accept exact HTTP loopback URLs and reject credentials and special schemes', () => {
  for (const url of ['http://localhost:3000/', 'https://127.1:4000/app', 'http://[::1]/']) assert.equal(agentUrl(url).loopback, true);
  for (const url of ['javascript:alert(1)', 'file:///etc/hosts', 'http://pass:word@localhost', 'http://169.254.169.254/', 'http://host.internal/']) assert.throws(() => agentUrl(url));
});

test('a dispatched worker cannot view, save or act on the desktop even with an image-capable native model', async () => {
  const tools = withDesktopTools(null, { conversationId: 'chat', provider: 'codex', model: 'fixture',
    computerControl: true, supportsDesktopImages: true, sessionInfo: { desktopAllowed: true, phase: 'worker' },
    approveAction: () => assert.fail('Unexpected approval'), dispatch: () => assert.fail('Unexpected dispatch') });
  for (const name of ['desktop_view', 'desktop_capture', 'computer_start', 'computer_screenshot', 'computer_action']) {
    assert.ok(!tools.tools.some(tool => tool.name === name));
    await assert.rejects(tools.execute(name, {}), /Unknown/);
  }
  assert.ok(tools.tools.some(tool => tool.name === 'browser_read'));
});

test('full access preserves explicit approval for loopback navigation and standalone app launching', async () => {
  const approval = createActionApprovals({ change() {} });
  const agent = { id: 'agent', events: [] };
  const run = { id: 'run', status: 'running', agents: [agent], events: [] };
  const controller = new AbortController();
  const sent = [];
  const tools = withDesktopTools(null, { signal: controller.signal, conversationId: 'chat', provider: 'test', model: 'model',
    dispatch: (...args) => { sent.push(args); return 'ok'; },
    approveAction: (action, signal) => approval.request({ conversationId: 'chat', accessMode: 'full', run, agent, action, signal }) });
  const request = tools.execute('browser_visit', { url: 'http://localhost:3000' });
  const [entry] = approval.pending();
  assert.equal(entry.details, 'http://localhost:3000/');
  assert.equal(sent.length, 0);
  approval.decide({ id: entry.id, conversationId: 'chat', decision: 'deny' });
  await assert.rejects(request, /declined/);
  const second = tools.execute('desktop_open', { app: 'calculator' });
  controller.abort();
  await assert.rejects(second);
  assert.equal(sent.length, 0);
  assert.equal(approval.pending().length, 0);
});

test('only validated fixed actions reach dispatch; an approved action uses the reviewed arguments', async () => {
  const calls = [];
  const approved = [];
  const tools = withDesktopTools(null, { conversationId: 'chat', provider: 'example', model: 'demo',
    dispatch: (name, args) => { calls.push({ name, args }); return 'ok'; },
    approveAction: action => { approved.push(action); return true; } });
  await assert.rejects(tools.execute('desktop_open', { app: 'calculator', command: 'other' }));
  await assert.rejects(tools.execute('desktop_open', { app: 'shell' }));
  await assert.rejects(tools.execute('browser_click', { tab: '../other', url: 'http://localhost', label: 'Submit' }));
  const args = { tab: 'a3346a59-49a7-4bf2-b164-f1df3986b375', url: 'http://localhost:4000/', label: 'Continue' };
  await tools.execute('browser_click', args);
  assert.equal(approved.length, 1);
  assert.match(approved[0].details, /Click button: Continue/);
  assert.deepEqual(calls, [{ name: 'browser_click', args }]);
});

test('viewing a screenshot requires approval naming the native model and keeps image bytes separate from saved files', async () => {
  const image = Buffer.from([255, 216, 255, 217]);
  const cache = createActivityScreenshots();
  const events = [];
  const options = { conversationId: 'chat', provider: 'codex', model: 'example', supportsDesktopImages: true,
    retainActivityScreenshot: cache.retain, onEvent: event => events.push(event),
    dispatch: () => image, approveAction: action => {
      assert.equal(action.requireUser, true);
      assert.match(action.details, /codex \/ example/);
      return true;
    } };
  assert.equal(await withDesktopTools(null, options).execute('desktop_view', {}), image);
  const [capturing, viewed] = events;
  assert.equal(capturing.status, 'running');
  assert.equal(viewed.status, 'succeeded');
  assert.equal(capturing.activityId, viewed.activityId);
  assert.equal(Object.hasOwn(viewed, 'image'), false);
  assert.equal(cache.preview({ id: viewed.screenshotId }), `data:image/jpeg;base64,${image.toString('base64')}`);
  cache.clearConversation('chat');
  assert.equal(cache.preview({ id: viewed.screenshotId }), null);
  const textTools = withDesktopTools(null, { ...options, provider: 'text-only' });
  assert.ok(!textTools.tools.some(tool => tool.name === 'desktop_view'));
  await assert.rejects(textTools.execute('desktop_view', {}));
});

test('PC Control starts directly with full access and waits for a decision in ask and auto modes', { timeout: 5000 }, async () => {
  const controller = new AbortController();
  const events = [];
  const agent = { id: 'lead', label: 'Codex', events: [] };
  const run = { id: 'run', status: 'running', agents: [agent], events: [] };
  const approvals = createActionApprovals({ change() {} });
  let accessMode = 'ask';
  const display = { id: '8', label: 'Test display', width: 1280, height: 800, primary: true };
  let showCount = 0;
  let showStarted;
  const showing = new Promise(resolve => { showStarted = resolve; });
  let ready;
  const visible = new Promise(resolve => { ready = resolve; });
  const pc = createPcControl({ input: { listDisplays: () => [display] },
    overlay: { show() { showCount++; showStarted(); return visible; }, hide() {}, dispose() {} } });
  const tools = withDesktopTools(null, {
    signal: controller.signal, conversationId: 'chat', provider: 'codex', model: 'fixture', supportsDesktopImages: true, computerControl: pc,
    sessionInfo: { conversationId: 'chat', runId: run.id, agentId: agent.id, agentLabel: agent.label, callId: 'call', desktopAllowed: true },
    dispatch: pc.dispatch, onEvent: event => events.push(event),
    approveAction: (action, signal) => approvals.request({ conversationId: 'chat', accessMode, run, agent, action, signal }),
  });
  try {
    const input = { display: 'current', purpose: 'Open Calculator' };
    const denied = tools.execute('computer_start', input);
    await Promise.resolve();
    const [first] = approvals.pending();
    assert.equal(first.kind, 'computer_start');
    assert.equal(showCount, 0);
    approvals.decide({ id: first.id, conversationId: 'chat', decision: 'deny' });
    await assert.rejects(denied, /declined/);
    assert.equal(showCount, 0);
    assert.deepEqual(events, []);

    accessMode = 'auto';
    const accepted = tools.execute('computer_start', input);
    void accepted.catch(() => {});
    await Promise.resolve();
    const [second] = approvals.pending();
    assert.equal(second.kind, 'computer_start');
    assert.equal(showCount, 0);
    approvals.decide({ id: second.id, conversationId: 'chat', decision: 'allow' });
    await showing;
    assert.equal(pc.state(), null);
    assert.equal(showCount, 1);
    assert.equal(events[0].title, 'Starting PC Control');
    assert.equal(events[0].status, 'running');
    ready();
    assert.equal(JSON.parse(await accepted).display.id, display.id);
    assert.equal(pc.state().active, true);
    assert.equal(events[1].id, events[0].id);
    assert.equal(events[1].status, 'succeeded');
    assert.deepEqual(JSON.parse(await tools.execute('computer_stop', {})), { stopped: true });
    assert.equal(pc.state().active, false);

    accessMode = 'full';
    const direct = tools.execute('computer_start', input);
    void direct.catch(() => {});
    await Promise.resolve();
    assert.deepEqual(approvals.pending(), []);
    assert.equal(JSON.parse(await direct).display.id, display.id);
    assert.equal(showCount, 2);
    assert.equal(pc.state().active, true);
    assert.equal(run.approvals.at(-1).status, 'approved');
    assert.equal(run.approvals.at(-1).decidedBy, 'policy');
  } finally {
    controller.abort();
    ready();
    pc.dispose();
  }
});
