'use strict';

const assert = require('node:assert/strict');
const { request } = require('node:http');
const { test } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { openCodexHostBridge } = require('./codex-host-bridge');
const { commandTool } = require('./command');
const { workerLaunchToolName } = require('./worker-launch-tool');

const args = { command: 'pwd', reason: 'Check the working directory' };

function authorization(bridge) {
  return 'Bearer ' + bridge.envOverrides[bridge.config.bearer_token_env_var];
}

function raw(url, { method = 'POST', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, res => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
    });
    req.once('error', reject);
    req.end(body);
  });
}

async function connect(bridge) {
  const client = new Client({ name: 'convoke-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(bridge.config.url), {
    requestInit: { headers: { Authorization: authorization(bridge) } },
  }));
  return client;
}

test('sub-agent launches are offered as safe to run together and many can be pending at once', async t => {
  const names = [workerLaunchToolName, 'other'];
  let pending = 0;
  let release;
  const all = new Promise(resolve => { release = resolve; });
  const bridge = await openCodexHostBridge({ tools: names.map(name => ({ name, inputSchema: { type: 'object' } })),
    execute: async () => { if (++pending === 24) release(); await all; return 'Done'; } });
  t.after(bridge.close);
  const client = await connect(bridge);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.annotations?.readOnlyHint), [true, undefined]);
  const results = await Promise.all(Array.from({ length: 24 }, () => client.callTool({ name: workerLaunchToolName, arguments: {} })));
  assert.equal(results.filter(result => result.isError).length, 0);
});

test('the Codex bridge advertises only current tools and dispatches validated calls through the supplied handler', async t => {
  const screenshot = { name: 'computer_screenshot', inputSchema: { type: 'object', additionalProperties: false } };
  const calls = [];
  const bridge = await openCodexHostBridge({ tools: [commandTool, screenshot], execute: async (name, input, signal) => {
    assert.equal(signal.aborted, false);
    calls.push([name, input]);
    if (name === 'computer_screenshot') return { image: Buffer.from('png bytes'), text: 'Frame metadata' };
    if (input.command === 'decline') throw new Error('Command declined. It did not run.');
    return 'Workspace';
  } });
  t.after(bridge.close);
  const client = await connect(bridge);
  t.after(() => client.close());
  const inventoryClient = await connect(bridge);
  t.after(() => inventoryClient.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name), [commandTool.name, screenshot.name]);
  assert.deepEqual(await inventoryClient.listTools(), { tools });
  assert.deepEqual(tools[0].inputSchema, commandTool.inputSchema);
  assert.equal(bridge.config.default_tools_approval_mode, 'approve');
  assert.equal(process.env[bridge.config.bearer_token_env_var], undefined);
  assert.ok(!JSON.stringify(bridge.config).includes(authorization(bridge).slice('Bearer '.length)));

  for (const name of ['toString', 'exec_command', 'convoke_tools']) {
    assert.equal((await client.callTool({ name, arguments: args })).isError, true);
  }
  assert.equal((await client.callTool({ name: commandTool.name, arguments: { command: 'pwd' } })).isError, true);
  assert.deepEqual(calls, []);
  assert.deepEqual(await client.callTool({ name: commandTool.name, arguments: args }), { content: [{ type: 'text', text: 'Workspace' }] });
  const denied = await client.callTool({ name: commandTool.name, arguments: { ...args, command: 'decline' } });
  assert.equal(denied.isError, true);
  assert.equal(denied.content[0].text, 'Command declined. It did not run.');
  assert.deepEqual(await client.callTool({ name: screenshot.name }), { content: [
    { type: 'text', text: 'Frame metadata' },
    { type: 'image', data: Buffer.from('png bytes').toString('base64'), mimeType: 'image/png' },
  ] });
  assert.deepEqual(calls, [[commandTool.name, args], [commandTool.name, { ...args, command: 'decline' }], [screenshot.name, {}]]);
});

test('the Codex bridge requires loopback host, valid bearer, the MCP path, and authenticated initialization', async t => {
  const bridge = await openCodexHostBridge({ tools: [commandTool], execute: () => assert.fail('Unexpected tool call') });
  t.after(bridge.close);
  const url = new URL(bridge.config.url);
  assert.equal(url.hostname, '127.0.0.1');
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: commandTool.name, arguments: args } });
  const headers = {
    Authorization: authorization(bridge), Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
  };

  assert.deepEqual(await Promise.all([
    raw(url, { headers: { ...headers, Authorization: 'Bearer bogus' }, body }),
    raw(url, { headers: { ...headers, Host: 'example.test' }, body }),
    raw(url, { headers: { ...headers, Origin: url.origin }, body }),
    raw(new URL('/unrelated', url), { headers, body }),
    raw(url, { method: 'GET', headers }),
    raw(url, { headers, body }),
    raw(url, { headers, body: ' '.repeat(1024 * 1024 + 1) }),
  ]), [401, 403, 403, 404, 405, 400, 413]);

  await bridge.close();
  await assert.rejects(raw(url, { headers, body }), { code: 'ECONNREFUSED' });
});

test('losing a Codex tool request or ending the turn aborts in-flight work', async t => {
  const run = new AbortController();
  const turnBridge = await openCodexHostBridge({ tools: [commandTool], signal: run.signal, execute: (_name, _input, active) => {
    reportCall(active);
    return new Promise(resolve => active.addEventListener('abort', () => resolve('Stopped'), { once: true }));
  } });
  t.after(turnBridge.close);
  const client = await connect(turnBridge);
  t.after(() => client.close());
  const callOptions = { timeout: 1000 };
  let reportCall;
  let began = new Promise(resolve => { reportCall = resolve; });
  const request = new AbortController();
  const params = { name: commandTool.name, arguments: args };
  const stopped = assert.rejects(client.callTool(params, undefined, { ...callOptions, signal: request.signal }));
  const firstTool = await began;
  const requestAborted = new Promise(resolve => firstTool.addEventListener('abort', resolve, { once: true }));
  request.abort();
  await stopped;
  await requestAborted;

  began = new Promise(resolve => { reportCall = resolve; });
  const closed = assert.rejects(client.callTool(params, undefined, callOptions));
  const secondTool = await began;
  run.abort();
  await turnBridge.close();
  assert.equal(secondTool.aborted, true);
  await closed;
  await assert.rejects(raw(turnBridge.config.url), { code: 'ECONNREFUSED' });
});
