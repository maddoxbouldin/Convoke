'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { agentUrl, withDesktopTools } = require('./desktop-tools');
const { createActionApprovals } = require('../action-approvals');
const { createActivityScreenshots } = require('../activity-screenshots');
const { createPcControl } = require('../workbench/pc-control');

test('Notepad window changes identify the exact window for each request', { skip: process.platform !== 'win32' }, async () => {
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

test('loopback navigation and desktop app launching follow the selected approval mode', async t => {
  for (const accessMode of ['ask', 'auto', 'full']) {
    await t.test(accessMode, async () => {
      const approval = createActionApprovals({ change() {} });
      const agent = { id: 'agent', events: [] };
      const run = { id: 'run', status: 'running', agents: [agent], events: [] };
      const controller = new AbortController();
      const sent = [];
      const tools = withDesktopTools(null, { signal: controller.signal, conversationId: 'chat', provider: 'test', model: 'model',
        dispatch: (name, args) => { sent.push({ name, args }); return 'ok'; },
        approveAction: (action, signal) => approval.request({ conversationId: 'chat', accessMode, run, agent, action, signal }) });
      const visit = tools.execute('browser_visit', { url: 'http://localhost:3000' });
      const open = tools.execute('desktop_open', { app: 'calculator' });
      if (accessMode === 'full') {
        assert.deepEqual(approval.pending(), []);
        assert.deepEqual(await Promise.all([visit, open]), ['"ok"', '"ok"']);
        assert.deepEqual(sent, [
          { name: 'browser_visit', args: { url: 'http://localhost:3000/' } },
          { name: 'desktop_open', args: { app: 'calculator' } },
        ]);
        assert.deepEqual(run.approvals.map(({ kind, status, decidedBy }) => ({ kind, status, decidedBy })), [
          { kind: 'browser_visit', status: 'approved', decidedBy: 'policy' },
          { kind: 'desktop_open', status: 'approved', decidedBy: 'policy' },
        ]);
        controller.abort();
        await assert.rejects(tools.execute('desktop_open', { app: 'calculator' }), { name: 'AbortError' });
        assert.equal(sent.length, 2);
      } else {
        const [browser, desktop] = approval.pending();
        assert.equal(browser.details, 'http://localhost:3000/');
        assert.equal(desktop.details, 'Open Calculator');
        assert.deepEqual(sent, []);
        approval.decide({ id: browser.id, conversationId: 'chat', decision: 'deny' });
        await assert.rejects(visit, /declined/);
        controller.abort();
        await assert.rejects(open, { name: 'AbortError' });
        assert.deepEqual(sent, []);
        assert.deepEqual(approval.pending(), []);
      }
    });
  }
});

test('ChatGPT launch uses the desktop approval boundary without screen control', async () => {
  const calls = [];
  let allow = false;
  const tools = withDesktopTools(null, { conversationId: 'chat', provider: 'codex',
    dispatch: (name, args) => calls.push({ name, args }),
    approveAction(action) {
      assert.equal(action.kind, 'desktop_open');
      assert.equal(action.details, 'Open ChatGPT');
      return allow;
    } });
  assert.ok(tools.tools.find(tool => tool.name === 'desktop_open').inputSchema.properties.app.enum.includes('chatgpt'));
  await assert.rejects(tools.execute('desktop_open', { app: 'chatgpt' }), /declined/);
  assert.deepEqual(calls, []);
  allow = true;
  await tools.execute('desktop_open', { app: 'chatgpt' });
  assert.deepEqual(calls, [{ name: 'desktop_open', args: { app: 'chatgpt' } }]);
});

test('Ask for approval allows observing an open browser tab and prompts before clicking', async () => {
  const calls = [];
  const approval = createActionApprovals({ change() {} });
  const agent = { id: 'agent', events: [] };
  const run = { id: 'run', status: 'running', agents: [agent], events: [] };
  const tools = withDesktopTools(null, { conversationId: 'chat', provider: 'example', model: 'demo',
    dispatch: (name, args) => { calls.push({ name, args }); return 'ok'; },
    approveAction: (action, signal) => approval.request({ conversationId: 'chat', accessMode: 'ask', run, agent, action, signal }) });
  await assert.rejects(tools.execute('desktop_open', { app: 'calculator', command: 'other' }));
  await assert.rejects(tools.execute('desktop_open', { app: 'shell' }));
  await assert.rejects(tools.execute('browser_click', { tab: '../other', url: 'http://localhost', label: 'Submit' }));
  assert.deepEqual(calls, []);
  assert.equal(run.approvals, undefined);

  const browser = { tab: 'a3346a59-49a7-4bf2-b164-f1df3986b375', url: 'http://localhost:4000/' };
  const scroll = { ...browser, direction: 'down' };
  const observing = [tools.execute('browser_read', browser), tools.execute('browser_scroll', scroll)];
  assert.deepEqual(approval.pending(), []);
  await Promise.all(observing);
  assert.deepEqual(calls, [
    { name: 'browser_read', args: browser },
    { name: 'browser_scroll', args: scroll },
  ]);

  const args = { ...browser, label: 'Continue' };
  const click = tools.execute('browser_click', args);
  const [entry] = approval.pending();
  assert.equal(entry.kind, 'browser_click');
  assert.match(entry.details, /Click control: Continue/);
  assert.equal(calls.length, 2);
  approval.decide({ id: entry.id, conversationId: 'chat', decision: 'allow' });
  await click;
  assert.deepEqual(calls.at(-1), { name: 'browser_click', args });
});

test('Ask for approval allows viewing or saving screenshots and keeps viewed image bytes separate from saved files', async () => {
  const image = Buffer.from([255, 216, 255, 217]);
  const cache = createActivityScreenshots();
  const events = [];
  const approval = createActionApprovals({ change() {} });
  const agent = { id: 'agent', events: [] };
  const run = { id: 'run', status: 'running', agents: [agent], events: [] };
  const cwd = path.resolve('workspace');
  const options = { conversationId: 'chat', provider: 'codex', model: 'example', supportsDesktopImages: true,
    cwd, retainActivityScreenshot: cache.retain, onEvent: event => events.push(event),
    dispatch: (name, args) => name === 'desktop_view' ? image : { saved: args.destination },
    approveAction: (action, signal) => approval.request({ conversationId: 'chat', accessMode: 'ask', run, agent, action, signal }) };

  const tools = withDesktopTools(null, options);
  const view = tools.execute('desktop_view', {});
  const save = tools.execute('desktop_capture', {});
  assert.deepEqual(approval.pending(), []);
  assert.equal(await view, image);
  assert.match(run.approvals[0].details, /codex \/ example/);
  const { saved } = JSON.parse(await save);
  assert.equal(path.dirname(saved), cwd);
  assert.match(path.basename(saved), /^Convoke screenshot [a-f\d-]{36}\.png$/);

  const [capturing, viewed] = events;
  assert.equal(events.length, 2);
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

test('browser attachment requires consent in ask and auto, and runs directly in full access', { timeout: 5000 }, async () => {
  const approval = createActionApprovals({ change() {} });
  const agent = { id: 'agent', events: [] };
  const run = { id: 'run', status: 'running', agents: [agent], events: [] };
  const calls = [];
  let accessMode = 'full';
  const tools = withDesktopTools(null, { conversationId: 'chat', provider: 'example', model: 'demo',
    dispatch: (name, args) => calls.push({ name, args }),
    approveAction: (action, signal) => approval.request({ conversationId: 'chat', accessMode, run, agent, action, signal,
      reviewCommands: accessMode === 'full', review: () => assert.fail('Unexpected review') }) });
  const args = { tab: 'a3346a59-49a7-4bf2-b164-f1df3986b375', url: 'https://example.com/upload',
    file: require('node:path').resolve('test video.mp4') };
  const execute = input => tools.execute('browser_attach_file', input);
  await assert.rejects(execute({ ...args, file: '../secret' }), /absolute local/);
  await assert.rejects(execute({ ...args, field: '-1' }), /field number/);
  for (const mode of ['ask', 'auto']) {
    accessMode = mode;
    const result = execute(args);
    const [entry] = approval.pending();
    assert.ok(entry.details.includes(args.url) && entry.details.includes(args.file));
    assert.equal(calls.length, 0);
    approval.decide({ id: entry.id, conversationId: 'chat', decision: 'deny' });
    await assert.rejects(result, /declined/);
  }
  const allowed = execute(args);
  approval.decide({ id: approval.pending()[0].id, conversationId: 'chat', decision: 'allow' });
  await allowed;
  assert.equal(calls.length, 1);

  const waiting = execute(args);
  assert.equal(approval.pending().length, 1);
  accessMode = 'full';
  approval.applyRunAccess(run.id, { accessMode, reviewCommands: true });
  await waiting;
  assert.equal(calls.length, 2);
  const start = run.events.length;
  await execute(args);
  assert.deepEqual(approval.pending(), []);
  assert.deepEqual(run.events.slice(start).map(event => event.status), ['approved']);
  assert.equal(run.approvals.at(-1).decidedBy, 'policy');
  assert.deepEqual(calls, Array(3).fill({ name: 'browser_attach_file', args }));
});
