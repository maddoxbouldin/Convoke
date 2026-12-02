'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createProviders } = require('./index');
const codex = require('./codex');
const claude = require('./claude');
const { streamTurn } = require('./hosted-http');
const { modelRow } = require('./hosted-catalog');

test('the Claude CLI Haiku alias exposes visual control with its pinned image model and respects explicit text-only metadata', () => {
  const row = { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku' };
  for (const [metadata, expected] of [[{}, true], [{ inputModalities: ['text', 'image'] }, true],
      [{ inputModalities: ['text'] }, false], [{ supportsImageInput: false }, false]]) {
    const [model] = claude.modelCatalog({ models: [{ ...row, ...metadata }] });
    assert.equal(model.id, 'haiku');
    assert.equal(model.resolvedModel, 'claude-haiku-5-5');
    assert.equal(model.supportsImageInput, expected);
  }
  assert.deepEqual(claude.modelCatalog({ models: [{ value: 'haiku' }] }), []);
});

test('turns wait for their selected catalog, reject removed models and cancel during discovery', { timeout: 5000 }, async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-provider-selection-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const cli = path.join(dataDir, 'fixture.cjs');
  await fs.writeFile(cli, '', { mode: 0o700 });
  for (const key of ['CONVOKE_CODEX_PATH', 'CONVOKE_CLAUDE_PATH']) {
    const previous = process.env[key];
    process.env[key] = cli;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  const catalog = id => ({ authenticated: true, models: [{ id, reasoningModes: [], isDefault: true }] });
  const unrelated = Promise.withResolvers();
  const updated = Promise.withResolvers();
  let refreshing = false;
  t.mock.method(codex, 'discover', async () => refreshing ? updated.promise : catalog('original'));
  t.mock.method(claude, 'discover', async () => unrelated.promise);
  const dispatch = t.mock.method(codex, 'run', async (_cli, { model }) => ({ text: model, usage: {} }));
  const providers = createProviders({ dataDir });
  const initial = providers.list({ refresh: true });
  const turn = { provider: 'codex', model: 'original', prompt: 'Fixture', toolsDisabled: true };
  assert.equal((await providers.run(turn)).text, 'original');
  unrelated.resolve(catalog('unrelated'));
  await initial;

  refreshing = true;
  const refresh = providers.list({ refresh: true });
  const controller = new AbortController();
  const stopped = providers.run({ ...turn, signal: controller.signal });
  const removed = providers.run(turn);
  controller.abort();
  await assert.rejects(stopped, { name: 'AbortError' });
  updated.resolve(catalog('replacement'));
  await assert.rejects(removed, /no longer available/);
  await refresh;
  assert.equal((await providers.run({ ...turn, model: 'default' })).text, 'replacement');
  assert.equal(dispatch.mock.callCount(), 2);
});

test('managed HTTP vision turns deliver the current screenshot once alongside original attachments', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-vision-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const provider = 'fixture';
  const selected = modelRow('compatible', { id: 'model', architecture: { input_modalities: ['text', 'image'] } });
  const bodies = [];
  const calls = [];
  const screenshot = Buffer.from('private image pixels');
  const attachment = { name: 'Original.jpg', mime: 'image/jpeg', base64: 'YWJj' };
  const metadata = 'frameId: fixture14\nDisplay 14 · 1280 x 800';
  t.mock.method(global, 'fetch', async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    const replies = ['[[CONVOKE_MCP]]\n{"name":"computer_start","input":{"display":"primary","purpose":"Open the dialog"}}',
      '[[CONVOKE_MCP]]\n{"name":"computer_screenshot","input":{}}',
      '[[CONVOKE_MCP]]\n{"name":"computer_action","input":{"frameId":"fixture14","action":{"type":"move","x":17,"y":28}}}',
      '[[CONVOKE_MCP]]\n{"name":"computer_stop","input":{}}', 'Done'];
    const choice = { delta: { content: replies[bodies.length - 1] }, finish_reason: 'stop' };
    return new Response('data: ' + JSON.stringify({ choices: [choice] }) + '\n\ndata: [DONE]\n\n');
  });
  const providers = createProviders({ dataDir, connections: {
    get: async () => ({ kind: 'compatible', authenticated: true, models: [selected] }),
    run: options => streamTurn({ kind: 'compatible', baseUrl: 'https://example.invalid/v1' }, options),
  }, computerControl: true, desktopDispatch: (name, input, context) => {
    calls.push([name, input]);
    assert.equal(context.sessionInfo.agentLabel, 'Mock agent');
    assert.ok(context.sessionSignal instanceof AbortSignal);
    if (name === 'computer_prepare') return { id: '14', label: 'Mock display' };
    if (name === 'computer_screenshot') return { image: screenshot, mimeType: 'image/png', text: metadata };
    if (name === 'computer_action') return { status: 'Pointer at (17,28)' };
    return {};
  }, attachmentStore: { forProvider: () => ({ media: [attachment], textFiles: [], missing: [] }) } });
  const visible = [];
  const result = await providers.run({ provider, model: selected.id, prompt: 'Open the dialog.', onEvent: event => visible.push(event),
    sessionInfo: { conversationId: 'chat', phase: 'agent_chat', desktopAllowed: true, agentLabel: 'Mock agent' }, approveAction: () => true,
    attachments: [{ mime: 'image/jpeg', name: attachment.name, current: true }] });
  assert.equal(result.text, 'Done');
  assert.deepEqual(calls.map(([name]) => name), ['computer_prepare', 'computer_start', 'computer_screenshot', 'computer_action', 'computer_stop']);
  assert.deepEqual(calls[3][1], { frameId: 'fixture14', action: { type: 'move', x: 17, y: 28 } });
  const content = bodies.map(body => body.messages[0].content);
  const original = 'data:image/jpeg;base64,' + attachment.base64;
  const png = screenshot.toString('base64');
  assert.deepEqual(content.map(parts => parts.slice(1).map(part => part.image_url.url)), [[original], [original], [original, 'data:image/png;base64,' + png], [original], [original]]);
  assert.match(content[0][0].text, /call computer_screenshot and inspect the returned image/);
  assert.match(content[0][0].text, /Do not call another agent, model or external tool/);
  assert.match(content[2][0].text, /frameId: fixture14/);
  assert.match(content[3][0].text, /Pointer at \(17,28\)/);
  assert.ok(content.every(parts => !parts[0].text.includes(png) && !parts[0].text.includes('"type":"Buffer"')));
  assert.ok(!JSON.stringify(visible).includes(png));
});

test('text-only adapters expose the Computer Use tools authorized by the local interactive turn', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-computer-scope-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const providers = createProviders({ dataDir, computerControl: true, desktopDispatch: () => assert.fail('No tool call expected'), connections: {
    get: async () => ({ kind: 'aider-cli', authenticated: true, models: [{ id: 'fixture', supportsImageInput: true }] }),
    run: async ({ prompt }) => ({ text: prompt }),
  } });
  const turn = { provider: 'fixture', model: 'fixture', prompt: 'Hello', approveAction: () => true };
  for (const phase of ['direct', 'worker', 'synthesis', 'agent_chat', 'review', 'planning', 'live-room-worker']) {
    const interactive = ['direct', 'synthesis', 'agent_chat'].includes(phase);
    for (const desktopPointerOnly of [false, true]) {
      const sessionInfo = { conversationId: 'chat', desktopAllowed: true, desktopPointerOnly, phase };
      const { text } = await providers.run({ ...turn, sessionInfo });
      assert.equal(text.includes('"name":"computer_start"'), interactive);
      assert.equal(text.includes('"name":"computer_action"'), interactive && desktopPointerOnly);
      assert.equal(text.includes('"name":"computer_activate_window"'), process.platform === 'win32' && interactive && !desktopPointerOnly);
      if (phase === 'worker') {
        assert.doesNotMatch(text, /"name":"desktop_/);
        assert.match(text, /"name":"browser_read"/);
      }
      assert.ok(!text.includes('"name":"computer_screenshot"'));
    }
  }
  for (const options of [{}, { desktopAllowed: false }, { desktopAllowed: true, toolsDisabled: true }]) {
    const { text } = await providers.run({ ...turn, toolsDisabled: options.toolsDisabled,
      sessionInfo: { conversationId: 'chat', phase: 'direct', desktopAllowed: options.desktopAllowed, desktopPointerOnly: true } });
    assert.ok(!text.includes('"name":"computer_action"'));
  }
});

test('text-only connections decline screenshot requests before capture even if a bridge lists them', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-text-tools-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  for (const [kind, supportsImageInput] of [['gemini-cli', true], ['cohere', true], ['openai', false], ['compatible', undefined]]) {
    const turns = [];
    const providers = createProviders({ dataDir, connections: {
      get: async () => ({ kind, authenticated: true, models: [{ id: 'fixture', supportsImageInput }] }),
      run: async options => {
        turns.push(options);
        return { text: turns.length === 1 ? '[[CONVOKE_MCP]]\n{"name":"computer_screenshot","input":{}}' : 'Finished' };
      },
    }, mcp: { forTurn: () => ({ tools: [{ name: 'computer_screenshot' }], execute: () => assert.fail('Unexpected screenshot capture'), close() {} }) } });
    await providers.run({ provider: 'fixture', model: 'fixture', prompt: 'Fixture' });
    assert.equal(turns[1].media, undefined);
    assert.match(turns[1].prompt, /cannot receive screenshot images/);
    assert.doesNotMatch(turns[1].prompt, /secret|private image pixels|"Buffer"|cHJpdmF0ZSBpbWFnZSBwaXhlbHM=/);
  }
});
