'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { withDesktopTools } = require('../providers/desktop-tools');
const { createPcControl } = require('./pc-control');

const display = { id: '27', label: 'Secondary display', width: 1400, height: 780, primary: true };
const image = Buffer.from('fixture screenshot');

function fixture(inputOverrides, options) {
  const calls = [];
  const input = {
    listDisplays: () => [display],
    async capture(options) { calls.push(['capture', options.displayId]); return { image, mimeType: 'image/png', display: this.listDisplays().find(item => item.id === options.displayId) }; },
    async act({ action }) { calls.push(['input', action]); return { performed: action.type, cursor: { x: 12, y: 8 } }; },
    ...inputOverrides,
  };
  const overlay = { show: async options => calls.push(['show', options]), update: options => calls.push(['cursor', options]),
    withCapture: capture => capture(),
    hide: () => calls.push(['hide']), dispose: () => calls.push(['dispose']) };
  const service = createPcControl({ input, overlay, ...options });
  function connection({ approved = true, images = true, local = true, id = 'lead', pointerOnly = false, desktopTurnSignal } = {}) {
    const turn = new AbortController();
    const events = [];
    const sessionInfo = { desktopAllowed: local, desktopPointerOnly: pointerOnly, conversationId: 'chat', agentId: id,
      agentLabel: 'Reviewer', runId: 'run', callId: 'call' };
    const tools = withDesktopTools(null, { dispatch: service.dispatch, signal: turn.signal, conversationId: 'chat', provider: 'openai',
      model: 'vision', supportsDesktopImages: images, computerControl: true, onEvent: event => events.push(event),
      sessionInfo, desktopTurnSignal, approveAction: entry => { calls.push(['approval', entry]); return approved; } });
    return { tools, turn, events, context: { sessionInfo, sessionSignal: turn.signal, desktopTurnSignal, supportsDesktopImages: images } };
  }
  return { calls, connection, service };
}

const start = tools => tools.execute('computer_start', { display: 'primary', purpose: 'Check a software window.' });
const click = (tools, frameId) => tools.execute('computer_action', { action: { type: 'click', x: 60, y: 70 }, ...(frameId && { frameId }) });
function frameId(frame) {
  const match = /^frameId: ([a-f\d]+)$/m.exec(frame.text);
  assert.ok(match);
  return match[1];
}

test('desktop use respects the approval policy, isolates agents, and keeps screenshot bytes and typed values out of activity', async () => {
  const { service, calls, connection } = fixture();
  const denied = connection({ approved: false });
  await assert.rejects(start(denied.tools), /declined/);
  assert.deepEqual(calls.map(([name]) => name), ['approval']);
  assert.equal(calls[0][1].autoEligible, false);
  assert.match(calls[0][1].details, /openai \/ vision/);
  const active = connection();
  const worker = connection({ id: 'worker' });
  await assert.rejects(click(active.tools), /permission/);
  await start(active.tools);
  assert.equal(calls.at(-1)[1].agentName, null);
  assert.equal(calls.at(-1)[1].modelName, 'vision');
  await assert.rejects(click(worker.tools), /permission/);
  await assert.rejects(start(worker.tools), /already/);
  const frame = await active.tools.execute('computer_screenshot', {});
  assert.equal(frame.image, image);
  assert.match(frame.text, /1400 × 780/);
  await click(active.tools, frameId(frame));
  const next = await active.tools.execute('computer_screenshot', {});
  await active.tools.execute('computer_action', { frameId: frameId(next), action: { type: 'type', text: 'Unlogged typed value' } });
  assert.deepEqual(active.events.map(event => event.title), ['Computer input did not complete', 'Starting PC Control', 'Started Computer Use',
    'Capturing the desktop', 'Viewed a desktop screenshot', 'Clicked the display', 'Capturing the desktop', 'Viewed a desktop screenshot', 'Typed text']);
  assert.equal(active.events[1].id, active.events[2].id);
  assert.equal(active.events[3].activityId, active.events[4].activityId);
  assert.doesNotMatch(JSON.stringify(active.events), /fixture screenshot|Unlogged typed value/);
  active.turn.abort();
  assert.equal(calls.at(-1)[0], 'hide');
  await start(worker.tools);
  assert.equal(calls.at(-1)[1].agentName, 'Reviewer');
  assert.equal(JSON.parse(await worker.tools.execute('computer_stop', {})).stopped, true);
  service.dispose();
});

test('the current display is preferred and the visible status counts only verified changes', { skip: process.platform !== 'win32' }, async () => {
  const extra = { ...display, id: '35', label: 'Convoke monitor', primary: false };
  const states = [];
  let action = 0;
  const { calls, connection, service } = fixture({
    listDisplays: () => [display, extra],
    async act({ onCursor }) {
      onCursor({ x: 4, y: 8 });
      return { performed: 'move', moved: Boolean(action++), cursor: { x: 6, y: 8 } };
    },
    createWindowSession: () => ({
      async list({ display }) { assert.equal(display.id, extra.id); return { windows: [{ id: 'fixture', title: 'Editor' }] }; },
      async minimize({ id, display }) {
        assert.equal(display.id, extra.id);
        assert.equal(id, 'fixture');
        return { minimized: true };
      },
    }),
  }, { currentDisplay: () => 35, onChange: state => states.push(state) });
  const { tools } = connection();
  const displays = JSON.parse(await tools.execute('computer_displays', {}));
  assert.equal(displays.find(item => item.current).label, extra.label);
  await tools.execute('computer_start', { display: 'current', purpose: 'Check a software window.' });
  assert.equal(calls.find(([kind]) => kind === 'show')[1].displayId, '35');
  await assert.rejects(tools.execute('computer_minimize_window', { windowId: 'fixture' }), /List the windows/);
  for (const moved of [false, true]) {
    const id = frameId(await tools.execute('computer_screenshot', {}));
    const result = JSON.parse(await tools.execute('computer_action', { frameId: id, action: { type: 'move', x: 10, y: 20 } }));
    assert.equal(result.moved, moved);
    assert.deepEqual(result.verifiedPosition, { x: 10, y: 20 });
  }
  assert.ok(calls.some(([kind, details]) => kind === 'cursor' && details.cursor.x === 4));
  await tools.execute('computer_windows', {});
  const beforeMinimize = frameId(await tools.execute('computer_screenshot', {}));
  await tools.execute('computer_minimize_window', { windowId: 'fixture' });
  await assert.rejects(click(tools, beforeMinimize), /frameId/);
  service.stop();
  assert.deepEqual(states.at(-1), { active: false, agentName: null, modelName: 'vision', displayName: extra.label, movements: 1, minimized: 1 });
  service.dispose();
});

test('application targeting approves the exact window on its monitor before focusing it and starting the overlay', { skip: process.platform !== 'win32' }, async () => {
  const secondary = { ...display, id: '84', label: 'Unreal monitor', primary: false };
  const window = { id: 'target', displayId: secondary.id, title: 'Wendigo - Unreal Editor', app: 'UnrealEditor.exe' };
  const { calls, connection, service } = fixture({ listDisplays: () => [display, secondary], createWindowSession: () => ({
    resolveApplication({ application, displays }) {
      assert.deepEqual(displays, [display, secondary]);
      if (application !== 'Unreal Engine') throw new Error('No eligible window');
      return window;
    },
    activate({ id, display: approved }) {
      assert.equal(id, window.id);
      assert.equal(approved.id, secondary.id);
      calls.push(['focus', approved.id]);
      return { ...window, focused: true, visible: true };
    },
  }) }, { currentDisplay: () => display.id });
  const args = { application: 'Unreal Engine', purpose: 'Check the Unreal viewport.' };
  const denied = connection({ approved: false });
  await assert.rejects(denied.tools.execute('computer_start', args), /declined/);
  assert.deepEqual(calls.map(([name]) => name), ['approval']);
  assert.match(calls[0][1].title, /UnrealEditor\.exe.*Unreal monitor/);
  assert.match(calls[0][1].details, /Wendigo - Unreal Editor/);
  const { tools } = connection();
  await assert.rejects(tools.execute('computer_start', { ...args, application: 'Missing' }), /No eligible window/);
  await assert.rejects(tools.execute('computer_start', { ...args, display: 'current' }), /Choose one application or display/);
  assert.equal(calls.length, 1);
  const started = JSON.parse(await tools.execute('computer_start', args));
  assert.deepEqual(calls.map(([name]) => name), ['approval', 'approval', 'focus', 'show']);
  assert.equal(started.display.id, secondary.id);
  assert.equal(started.application.focused, true);
  assert.equal(calls.at(-1)[1].displayId, secondary.id);
  await tools.execute('computer_screenshot', {});
  assert.deepEqual(calls.at(-1), ['capture', secondary.id]);
  service.dispose();
});

test('a named application must be visible before PC Control starts and unconfirmed focus is reported', { skip: process.platform !== 'win32' }, async () => {
  const target = { id: 'target', displayId: display.id, title: 'Target', app: 'editor.exe' };
  let visible = false;
  const { calls, connection, service } = fixture({ createWindowSession: () => ({
    resolveApplication: () => target,
    activate: () => ({ ...target, visible, focused: false }),
  }) });
  const { tools } = connection();
  const startTarget = () => tools.execute('computer_start', { application: 'Target', purpose: 'Check the editor.' });
  await assert.rejects(startTarget(), /did not restore the selected application/);
  assert.equal(service.state()?.active ?? false, false);
  assert.ok(!calls.some(([name]) => name === 'show'));
  visible = true;
  const started = JSON.parse(await startTarget());
  assert.equal(started.application.focused, false);
  assert.match(started.focusNotice, /select the named window before interacting/);
  service.dispose();
});

test('emergency stop cancels in-flight input, keeps other agents out until it settles, and revokes the turn', async () => {
  let release;
  const { service, calls, connection } = fixture({ async act({ signal }) {
    await new Promise(resolve => { release = resolve; });
    signal.throwIfAborted();
  } });
  const turn = new AbortController();
  const active = connection({ desktopTurnSignal: turn.signal });
  const waiting = connection({ id: 'worker' });
  await start(active.tools);
  const pending = click(active.tools, frameId(await active.tools.execute('computer_screenshot', {})));
  service.stop();
  assert.equal(calls.at(-1)[0], 'hide');
  await assert.rejects(start(waiting.tools), /already/);
  release();
  await assert.rejects(pending, /You stopped Computer Use/);
  await assert.rejects(start(active.tools), /stopped for this turn/);
  const replacement = connection({ desktopTurnSignal: turn.signal });
  await assert.rejects(start(replacement.tools), /stopped for this turn/);
  await start(waiting.tools);
  service.dispose();
});

test('unavailable display fails in activity before requesting permission or opening the overlay', async () => {
  const { connection, calls } = fixture();
  const { tools, events } = connection();
  await assert.rejects(tools.execute('computer_start', { display: '999', purpose: 'Check a window.' }), /unavailable/);
  assert.deepEqual(calls, []);
  assert.equal(events.at(-1).title, 'PC Control could not start');
  assert.equal(events.at(-1).status, 'failed');
});

test('remote lanes do not expose computer tools and text-only connections cannot capture a screen', async () => {
  const { service, connection, calls } = fixture();
  const remote = connection({ local: false });
  assert.ok(!remote.tools.tools.some(tool => tool.name.startsWith('computer_')));
  await assert.rejects(start(remote.tools), /Unknown/);
  const textOnly = connection({ images: false });
  assert.ok(!textOnly.tools.tools.some(tool => ['computer_action', 'computer_screenshot'].includes(tool.name)));
  if (process.platform === 'win32') {
    assert.ok(textOnly.tools.tools.some(tool => tool.name === 'computer_activate_window'));
    await start(textOnly.tools);
    await assert.rejects(service.dispatch('computer_action', { action: { type: 'click', x: 60, y: 70 } }, textOnly.context), /cannot inspect/);
  } else await assert.rejects(start(textOnly.tools), /image-capable model/);
  await assert.rejects(textOnly.tools.execute('computer_screenshot', {}), /Unknown/);
  assert.ok(!calls.some(([name]) => name === 'capture'));
  await assert.rejects(click(textOnly.tools), /Unknown/);
  assert.ok(!calls.some(([name]) => name === 'input'));
  service.dispose();
});

test('visual actions require an image from this lease after the last input, including a partial failure', async () => {
  let failCapture = false;
  let failInput = false;
  const { connection, service, calls } = fixture({
    async capture() {
      if (failCapture) throw new Error('Screen recording unavailable');
      return { image, display, mimeType: 'image/png' };
    },
    async act({ action }) {
      calls.push(['input', action.type]);
      if (failInput) throw new Error('Gesture interrupted');
      return { performed: action.type };
    },
  });
  const { tools } = connection();
  await start(tools);
  for (const type of ['move', 'click', 'double_click', 'drag', 'scroll', 'type', 'key']) {
    await assert.rejects(tools.execute('computer_action', { action: { type } }), /computer_screenshot/);
  }
  await assert.rejects(click(tools, 'guessed'), /computer_screenshot/);
  assert.ok(!calls.some(([kind]) => kind === 'input'));
  const first = frameId(await tools.execute('computer_screenshot', {}));
  failCapture = true;
  await assert.rejects(tools.execute('computer_screenshot', {}), /recording unavailable/);
  await assert.rejects(click(tools, first), /computer_screenshot/);
  failCapture = false;
  const second = frameId(await tools.execute('computer_screenshot', {}));
  assert.notEqual(first, second);
  await assert.rejects(click(tools, first), /computer_screenshot/);
  await click(tools, second);
  await assert.rejects(click(tools, second), /computer_screenshot/);
  const third = frameId(await tools.execute('computer_screenshot', {}));
  failInput = true;
  await assert.rejects(click(tools, third), /interrupted/);
  await assert.rejects(click(tools, third), /computer_screenshot/);
  const fourth = frameId(await tools.execute('computer_screenshot', {}));
  await tools.execute('computer_stop', {});
  await start(tools);
  await assert.rejects(click(tools, fourth), /computer_screenshot/);
  assert.deepEqual(calls.filter(([kind]) => kind === 'input'), [['input', 'click'], ['input', 'click']]);
  service.dispose();
});

test('pointer-only approval permits coordinate moves without capture and cannot be used for other input', async () => {
  for (const images of [true, false]) {
    const { service, connection, calls } = fixture();
    const { tools, context } = connection({ images, pointerOnly: true });
    const request = { display: 'current', purpose: 'Move the pointer to (60, 70).', mode: 'visual' };
    const started = JSON.parse(await tools.execute('computer_start', request));
    assert.equal(started.mode, 'pointer_only');
    const approval = calls.find(([name]) => name === 'approval')[1];
    assert.equal(approval.autoEligible, false);
    assert.match(approval.title, /pointer movement/);
    assert.match(approval.details, /Screenshots are disabled/);
    const unavailable = ['computer_screenshot', 'computer_windows', 'computer_activate_window', 'computer_minimize_window',
      'desktop_view', 'desktop_capture'];
    assert.ok(!tools.tools.some(tool => unavailable.includes(tool.name)));
    await assert.rejects(tools.execute('computer_screenshot', {}), /Unknown/);
    await assert.rejects(click(tools), /pointer movement only.*request normal PC Control/);
    for (const operation of unavailable.filter(name => name.startsWith('computer_'))) {
      await assert.rejects(service.dispatch(operation, {}, context), /pointer movement only/);
    }
    await assert.rejects(tools.execute('computer_start', request), /already/);
    const action = { type: 'move', x: 60, y: 70 };
    await tools.execute('computer_action', { action });
    await tools.execute('computer_stop', {});
    const restarted = JSON.parse(await tools.execute('computer_start', request));
    assert.equal(restarted.mode, 'pointer_only');
    await assert.rejects(click(tools), /pointer movement only/);
    assert.deepEqual(calls.filter(([kind]) => kind === 'input' || kind === 'capture'), [['input', action]]);
    service.dispose();
  }
});


test('an ordinary desktop request receives standard approval despite a model asking for pointer-only mode', async () => {
  const { service, connection, calls } = fixture();
  const { tools } = connection();
  const started = JSON.parse(await tools.execute('computer_start',
    { display: 'current', purpose: 'Move the pointer to (60, 70).', mode: 'pointer_only' }));
  assert.equal(started.mode, 'visual');
  const approval = calls.find(([name]) => name === 'approval')[1];
  assert.match(approval.title, /Allow Computer Use/);
  assert.match(approval.details, /mouse and keyboard/);
  assert.match(approval.details, /Screenshots can be sent/);
  assert.equal(approval.autoEligible, false);
  if (process.platform === 'win32') assert.match(approval.details, /list, activate, and minimize eligible windows/);
  await assert.rejects(click(tools), /computer_screenshot/);
  await click(tools, frameId(await tools.execute('computer_screenshot', {})));
  assert.equal(calls.filter(([name]) => name === 'approval').length, 1);
  assert.ok(calls.some(([name]) => name === 'input'));
  service.dispose();
});

test('activation reports verified focus and restore outcomes, invalidates visual input, and stays on the approved display', { skip: process.platform !== 'win32' }, async () => {
  const window = { id: 'fixture', app: 'fixture-editor.exe', title: 'Editor', minimized: true, focused: false };
  const outcomes = [
    { visible: true, focused: true, restored: true },
    { visible: true, focused: false, restored: true },
    { visible: false, focused: false, restored: false },
  ];
  let attempts = 0;
  const { connection, service, calls } = fixture({ createWindowSession: () => ({
    async list({ display: approved }) {
      assert.equal(approved.id, display.id);
      return { windows: [window] };
    },
    async activate({ display: approved, id, signal }) {
      assert.equal(approved.id, display.id);
      assert.equal(id, window.id);
      assert.equal(signal.aborted, false);
      return { id: window.id, app: window.app, title: window.title, ...outcomes[attempts++] };
    },
  }) });
  const { tools, events } = connection();
  const activate = () => tools.execute('computer_activate_window', { windowId: window.id });
  await start(tools);
  await assert.rejects(activate(), /List the windows/);
  const listed = JSON.parse(await tools.execute('computer_windows', {}));
  assert.deepEqual(listed.windows, [window]);
  const previousFrame = frameId(await tools.execute('computer_screenshot', {}));
  for (const outcome of outcomes) {
    await tools.execute('computer_windows', {});
    assert.deepEqual(JSON.parse(await activate()), { id: window.id, app: window.app, title: window.title, ...outcome });
  }
  await assert.rejects(click(tools, previousFrame), /computer_screenshot/);
  const activity = events.filter(event => event.app === window.app);
  assert.deepEqual(activity.map(({ title, status }) => [title, status]), [
    ['Restored and focused a window', 'succeeded'],
    ['Restored a window, focus unconfirmed', 'succeeded'],
    ['Could not activate the window', 'failed'],
  ]);
  assert.deepEqual(activity.map(({ visible, focused, restored }) => ({ visible, focused, restored })), outcomes);
  assert.equal(calls.filter(([name]) => name === 'approval').length, 1);
  assert.ok(!calls.some(([name]) => name === 'input'));
  service.dispose();
});
