'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { run, restoreNativeTitles, browserSignIn } = require('./codex');
const { forkNativeThread } = require('./codex-session');
const { createMcpService } = require('../mcp');
const { createPreferences } = require('../preferences');

const id = '01910000-0000-7000-8000-000000000001';

test('Codex browser sign-in opens only the expected origin and waits for the matching login', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-codex-browser-login-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const cli = path.join(cwd, 'fixture.cjs');
  const good = 'https://auth.openai.com/oauth/authorize?state=fixture';
  const unrelated = 'https://auth.openai.com.example.invalid/oauth/authorize';
  await fs.writeFile(cli, `
    const fs = require('node:fs');
    const send = object => console.log(JSON.stringify(object));
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const request = JSON.parse(line);
      if (request.method === 'initialize') send({ id: request.id, result: {} });
      if (request.method !== 'account/login/start') return;
      if (request.params.type !== 'chatgpt') process.exit(1);
      send({ method: 'account/login/completed', params: { loginId: 'unrelated', success: false } });
      const url = fs.readFileSync('url', 'utf8');
      send({ id: request.id, result: { type: 'chatgpt', loginId: 'fixture', authUrl: url } });
      const watch = setInterval(() => {
        if (!fs.existsSync('browser-opened')) return;
        clearInterval(watch);
        send({ method: 'account/login/completed', params: { loginId: 'fixture', success: true } });
      }, 15);
      process.stdin.on('end', () => clearInterval(watch));
    });
  `);
  const command = { file: process.execPath, prefix: [cli], asNode: true };
  const opened = [];
  const openExternal = async url => {
    opened.push(url);
    await fs.writeFile(path.join(cwd, 'browser-opened'), '');
  };
  await fs.writeFile(path.join(cwd, 'url'), good);
  assert.equal(await browserSignIn(command, { cwd, openExternal, signal: AbortSignal.timeout(5000) }), true);
  await fs.writeFile(path.join(cwd, 'url'), unrelated);
  await assert.rejects(browserSignIn(command, { cwd, openExternal, signal: AbortSignal.timeout(5000) }), /unexpected sign-in destination/);
  assert.deepEqual(opened, [good]);
});

function server() {
  const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
  const { join } = require('node:path');
  const originalCwd = join(process.cwd(), 'existing-project');
  const { id, mode, sdkClient, sdkTransport } = require('./mode.json');
  writeFileSync('launch-args.json', JSON.stringify(process.argv.slice(2)));
  const needsFreshServer = mode === 'routing-fresh' && !existsSync('routing-attempted');
  if (needsFreshServer) writeFileSync('routing-attempted', '');
  const missingAccount = mode === 'signed-out' || (mode === 'auth-refresh' && !existsSync('auth-attempted'));
  if (missingAccount) writeFileSync('auth-attempted', '');
  let bridge;
  let accountReads = 0;
  const accountRequested = Promise.withResolvers();
  const configRequested = Promise.withResolvers();
  const send = object => console.log(JSON.stringify(object));
  const emit = (method, params) => send({ method, params: { threadId: id, turnId: 'turn', ...params } });
  require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
    const msg = JSON.parse(line);
    appendFileSync('requests.jsonl', line + '\n');
    const reply = result => send({ id: msg.id, result });
    const error = message => send({ id: msg.id, error: { code: -32601, message } });
    const thread = { id, ephemeral: false, projectId: msg.params?.projectId, status: { type: 'idle' } };
    const permissions = { approvalPolicy: 'never', sandbox: { type: 'readOnly' }, model: 'codex-model' };
    if (msg.method === 'initialize') return reply({ codexHome: process.cwd() });
    if (msg.method === 'initialized') return;
    if (msg.method === 'account/read') {
      if (mode === 'parallel-preflight') {
        accountRequested.resolve();
        await configRequested.promise;
      }
      accountReads++;
      if (mode === 'routing-timeout' || needsFreshServer || (mode === 'routing-retry' && accountReads === 1)) {
        return error('workspace routing discovery timed out');
      }
      return reply({ account: missingAccount ? null : { type: 'chatgpt' }, requiresOpenaiAuth: true });
    }
    if (msg.method === 'config/read') {
      if (mode === 'sound-disabled') return reply({ config: { apps: { connector_openai_audiogen: { enabled: false } } } });
      if (mode === 'sound') return reply({ config: { apps: {
        [msg.params.cwd === originalCwd ? 'projectConnector' : 'profileConnector']: { enabled: true },
      } } });
      if (mode === 'parallel-preflight') {
        configRequested.resolve();
        await accountRequested.promise;
      }
      return reply({ config: {
        mcp_servers: { [msg.params.cwd === originalCwd ? 'projectTool' : 'other']: { enabled: true } },
      } });
    }
    if (msg.method === 'plugin/list') return reply({ marketplaces: [] });
    if (msg.method === 'skills/list') return reply({ data: [{ skills: [
      { enabled: true, name: 'video-tool:video-understanding', path: 'video/SKILL.md' },
      { enabled: false, name: 'disabled', path: 'disabled/SKILL.md' },
      { enabled: true, name: 'one:ambiguous', path: 'one/SKILL.md' },
      { enabled: true, name: 'two:ambiguous', path: 'two/SKILL.md' },
    ] }] });
    if (msg.method === 'project/create') return mode === 'no-project' ? error('Unknown method') : reply({ project: { id: 'project' } });
    if (msg.method === 'thread/start') {
      if (mode === 'invalid-thread-id') thread.id = '';
      if (mode === 'compaction') {
        thread.path = join(process.cwd(), 'rollout.jsonl');
        const row = (turn, total) => JSON.stringify({ type: 'compacted', payload: { compaction_response_id: turn,
          latest_token_usage_record: { response_id: turn, thread_id: id, turn_id: turn,
            usage: { input_tokens: total - 10, output_tokens: 10, total_tokens: total } } } });
        writeFileSync(thread.path, row('earlier', 900) + '\n' + row('turn', 110) + '\n');
      }
      return reply({ thread: { ...thread, ephemeral: mode === 'forced-ephemeral' || msg.params.ephemeral }, ...permissions });
    }
    if (msg.method === 'thread/name/set') return mode === 'no-archive' ? error('Cannot name') : reply({});
    if (msg.method === 'thread/archive') return mode === 'no-archive' ? error('Cannot archive') : reply({});
    if (msg.method === 'thread/read') {
      if (mode === 'restored-titles') {
        const threadId = msg.params.threadId;
        if (threadId.endsWith('3')) return error('Thread not indexed');
        return reply({ thread: { ...thread, id: threadId, name: threadId.endsWith('2') ? 'Current title' : null,
          status: { type: threadId.endsWith('4') ? 'active' : 'notLoaded' } } });
      }
      return reply({ thread: { ...thread, cwd: originalCwd } });
    }
    if (mode === 'native-worker-steer' && msg.method === 'thread/turns/list' && msg.params.threadId !== id) {
      return reply({ data: [{ id: 'worker-turn', status: msg.params.threadId.endsWith('11') ? 'inProgress' : 'completed' }] });
    }
    if (msg.method === 'thread/turns/list' && mode.startsWith('dropped')) {
      return reply({ data: [{ id: mode === 'dropped-reused' ? 'another' : 'turn', status: 'interrupted' }] });
    }
    if (msg.method === 'thread/turns/list') return reply({ data: [{ status: mode === 'busy' ? 'inProgress' : 'completed' }] });
    if (msg.method === 'thread/resume') {
      if (mode === 'writer-resume') return error(`thread ${id} already has an active writer`);
      bridge = Object.values(msg.params.config.mcp_servers).find(entry => entry.url);
      if (mode === 'wrong-id') thread.id = '01910000-0000-7000-8000-000000000002';
      if (mode === 'wrong-policy') permissions.sandbox.type = 'workspaceWrite';
      return reply({ thread, ...permissions });
    }
    if (mode === 'native-worker-steer' && msg.method === 'turn/steer') {
      if (msg.params.clientUserMessageId === 'wrong-receipt') return reply({ turnId: 'turn' });
      reply({ turnId: 'worker-turn' });
      return emit('turn/completed', { turn: { id: 'turn', status: 'completed', items: [
        { id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'Main answer.' },
      ] } });
    }
    if (msg.method === 'turn/steer') return reply({ turnId: 'turn' });
    if (msg.method === 'turn/start') {
      if (mode === 'no-turn-id') return reply({ turn: {} });
      if (mode === 'turn-error') return error('Cannot start turn');
      if (mode === 'turn-routing-timeout') return error('workspace routing discovery timed out');
      if (mode === 'writer-start') return error(`thread-store conflict: thread ${id} already has an active writer`);
      // These notifications may arrive alongside the turn/start receipt.
      if (mode === 'cost') {
        reply({ turn: { id: 'turn' } });
        const first = { inputTokens: 200000, cachedInputTokens: 100000, outputTokens: 1000 };
        const last = { inputTokens: 300000, cachedInputTokens: 200000, outputTokens: 1000 };
        const total = { inputTokens: 500000, cachedInputTokens: 300000, outputTokens: 2000 };
        emit('thread/tokenUsage/updated', { tokenUsage: { total: first, last: first } });
        emit('thread/tokenUsage/updated', { tokenUsage: { total, last } });
        emit('thread/tokenUsage/updated', { tokenUsage: { total, last } });
        return emit('turn/completed', { turn: { id: 'turn', status: 'completed', items: [
          { id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'Done.' },
        ] } });
      }
      if (mode === 'follow-up-command') {
        const command = process.platform === 'win32' ? 'Start-Sleep -Seconds 60' : 'sleep 60';
        send({ id: 101, method: 'item/tool/call', params: { threadId: id, turnId: 'turn', tool: 'run_command',
          arguments: { command, reason: 'A long build.' } } });
        return reply({ turn: { id: 'turn' } });
      }
      if (mode === 'live-limits') {
        reply({ turn: { id: 'turn' } });
        emit('account/rateLimits/updated', { rateLimits: { limitId: 'codex',
          primary: { usedPercent: 25, windowDurationMins: 300 }, secondary: { usedPercent: 40 } } });
        emit('account/rateLimits/updated', { rateLimits: { limitId: 'other',
          primary: { usedPercent: 90, windowDurationMins: 300 } } });
        return emit('turn/completed', { turn: { id: 'turn', status: 'completed', items: [
          { id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'Done.' },
        ] } });
      }
      if (mode === 'summary-snapshot') {
        const item = { type:'reasoning', id:'step', summary:[], content:['private fixture'] };
        emit('item/started', { item });
        emit('item/reasoning/summaryTextDelta', { itemId:'step', summaryIndex:0, delta:'Checking' });
        emit('item/completed', { item });
        reply({ turn: { id:'turn' } });
        return emit('turn/completed', { turn: { id:'turn', status:'completed', items:[
          { ...item, summary:['Checking the tests.', 'Reviewing results.'] },
          { id:'final', type:'agentMessage', phase:'final_answer', text:'Done.' },
        ] } });
      }
      if (mode === 'steer-during-tool') {
        send({ id: 102, method: 'item/tool/call', params: { threadId: id, turnId: 'turn', tool: 'new_tool', arguments: {} } });
        return reply({ turn: { id: 'turn' } });
      }
      if (mode === 'resume') emit('item/agentMessage/delta', { itemId: 'old', turnId: 'old-turn', delta: 'Do not replay' });
      emit('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 56 }, last: { totalTokens: 6 } } });
      if (mode === 'native-worker-steer') {
        reply({ turn: { id: 'turn' } });
        const prefix = id.slice(0, -2);
        for (const [suffix, parent] of [['13', prefix + '99'], ['11', id], ['12', id]]) {
          emit('thread/started', { thread: { id: prefix + suffix, parentThreadId: parent } });
        }
        emit('turn/started', { threadId: prefix + '11', turn: { id: 'worker-turn', status: 'inProgress' } });
        return;
      }
      if (mode === 'native-workers') {
        const first = '01910000-0000-7000-8000-000000000011';
        const second = '01910000-0000-7000-8000-000000000012';
        const unrelated = '01910000-0000-7000-8000-000000000013';
        const third = '01910000-0000-7000-8000-000000000014';
        const started = { id: 'start-child', type: 'subAgentActivity', kind: 'started', agentThreadId: first, agentPath: '/root/Galileo' };
        emit('thread/started', { thread: { id: unrelated, parentThreadId: unrelated, agentNickname: 'Other chat' } });
        emit('item/started', { turnId: 'old-turn', item: { ...started, agentThreadId: unrelated } });
        emit('item/started', { item: started });
        emit('thread/started', { thread: { id: first, parentThreadId: id, agentNickname: 'Galileo', model: 'gpt-6-luna', reasoningEffort: 'low' } });
        reply({ turn: { id: 'turn' } });
        emit('item/completed', { item: started });
        const spawned = { id: 'spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', senderThreadId: id,
          receiverThreadIds: [second], prompt: 'Review the map.', model: 'gpt-6.2-sol', agentsStates: { [second]: { status: 'pendingInit' } } };
        emit('item/completed', { item: spawned });
        emit('item/completed', { item: { ...spawned, id: 'follow-up', tool: 'sendInput',
          prompt: 'Review the updated map.', agentsStates: {} } });
        for (const threadId of [first, unrelated]) {
          emit('thread/tokenUsage/updated', { threadId, tokenUsage: { total: { totalTokens: 90 }, last: { totalTokens: 10 } } });
          emit('thread/tokenUsage/updated', { threadId, tokenUsage: { total: { totalTokens: 120 }, last: { totalTokens: 30 } } });
        }
        emit('item/completed', { threadId: first, turnId: 'child-turn', item: { id: 'child-commentary', type: 'agentMessage',
          phase: 'commentary', text: 'Working on the map.' } });
        emit('item/completed', { threadId: first, turnId: 'child-turn', item: { id: 'child-answer', type: 'agentMessage',
          phase: 'final_answer', text: 'The map layout is ready.' } });
        emit('turn/completed', { threadId: first, turn: { id: 'child-turn', status: 'completed' } });
        const waited = { ...spawned, id: 'wait', tool: 'wait', agentsStates: { [second]: { status: 'errored', message: 'Review failed.' } } };
        emit('item/completed', { item: waited });
        const snapshot = { id: 'recovered', type: 'subAgentActivity', kind: 'completed', agentThreadId: third, agentPath: '/root/Curie' };
        return emit('turn/completed', { turn: { id: 'turn', status: 'completed', items: [started, spawned, waited, snapshot,
          { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Main answer.' }] } });
      }
      reply({ turn: { id: 'turn' } });
      if (mode === 'compaction') {
        emit('item/completed', { item: { id: 'shrink', type: 'contextCompaction' } });
        return emit('turn/completed', { turn: { id: 'turn', status: 'completed', items: [
          { id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'Done.' },
        ] } });
      }
      if (mode.startsWith('dropped')) return setTimeout(() => process.exit(1), 30);
      if (mode === 'failed-turn') {
        return emit('turn/completed', { turn: { id: 'turn', status: 'failed', error: { message: 'Failed during turn.' } } });
      }
      if (mode === 'viewed-image') {
        writeFileSync(join(process.cwd(), 'r2.png'), '');
        for (const path of [join(process.cwd(), 'r2.png'), join(process.cwd(), 'missing.png')]) {
          emit('item/completed', { item: { id: path, type: 'imageView', path } });
        }
        return emit('turn/completed', { turn: { id: 'turn', status: 'completed',
          items: [{ id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Looked.' }] } });
      }
      if (mode === 'generated-image') {
        const saved = { id: 'ig-output', type: 'imageGeneration', status: 'completed', result: 'inline-bytes',
          savedPath: join(process.cwd(), 'generated_images', id, 'ig-output.png') };
        emit('item/started', { item: { ...saved, status: 'in_progress' } });
        emit('item/completed', { item: saved });
        emit('item/completed', { turnId: 'old-turn', item: { ...saved, savedPath: join(process.cwd(), 'generated_images', id, 'previous.png') } });
        const outside = { ...saved, savedPath: join(process.cwd(), 'other-private.png') };
        return emit('turn/completed', { turn: { id: 'turn', status: 'completed', items: [saved, outside,
          { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Created the image.' }] } });
      }
      if (mode === 'segmented-reply' || mode === 'unphased-reply' || mode === 'snapshot-reply') {
        const items = [
          { id: 'progress', type: 'agentMessage', phase: 'commentary', text: 'Checking the connection.' },
          { id: 'approval', type: 'agentMessage', text: 'Waiting for approval.' },
          { id: 'answer', type: 'agentMessage', ...(mode !== 'unphased-reply' && { phase: 'final_answer' }),
            text: 'The server is configured.\n\nThe connection passed its test.' },
        ];
        if (mode === 'segmented-reply') items.splice(2, 0, { id: 'draft', type: 'agentMessage', phase: 'final_answer', text: 'First draft.' });
        for (const item of items) {
          if (mode === 'snapshot-reply' && item.id === 'answer') continue;
          emit('item/started', { item: { ...item, text: '' } });
          emit('item/agentMessage/delta', { itemId: item.id, delta: item.text.slice(0, 14) });
          emit('item/completed', { item });
        }
        return emit('turn/completed', { turn: { id: 'turn', status: 'completed', ...(mode === 'snapshot-reply' && { items }) } });
      }
      if (mode === 'adopted-write') {
        const { Client } = require(sdkClient);
        const { StreamableHTTPClientTransport } = require(sdkTransport);
        const client = new Client({ name: 'codex-fixture', version: '1' });
        const transport = new StreamableHTTPClientTransport(new URL(bridge.url), {
          requestInit: { headers: { Authorization: 'Bearer ' + process.env[bridge.bearer_token_env_var] } },
        });
        await client.connect(transport);
        const callTool = (name, args) => client.callTool({ name, arguments: args });
        const command = process.platform === 'win32'
          ? "Set-Content -LiteralPath proof.txt -Value 'Bridge wrote this' -NoNewline"
          : "printf '%s' 'Bridge wrote this' > proof.txt";
        const write = await callTool('run_command', { command, reason: 'Apply the requested change.', filePaths: ['proof.txt'] });
        const managed = await callTool('new_tool', { value: 7 });
        const read = await callTool('read_text', { path: 'workspace-only.txt' });
        appendFileSync('bridge-results.json', JSON.stringify({ write, managed, read }));
        await client.close();
      }
      if (mode === 'write' || mode === 'write-resume') {
        const command = process.platform === 'win32'
          ? "Set-Content -LiteralPath proof.txt -Value 'Convoke host wrote this' -NoNewline"
          : "printf '%s' 'Convoke host wrote this' > proof.txt";
        const args = { command, reason: 'Verify a requested write in the temporary working folder.', filePaths: ['proof.txt'] };
        const routed = mode === 'write-resume'
          ? { tool: 'convoke_tools', arguments: { name: 'run_command', arguments: args } }
          : { tool: 'run_command', arguments: args };
        send({ id: 102, method: 'item/tool/call', params: { threadId: id, turnId: 'turn', ...routed } });
        return;
      }
      if (mode === 'screen-resume') {
        return send({ id: 101, method: 'item/tool/call', params: { threadId: id, turnId: 'turn', tool: 'convoke_tools',
          arguments: { name: 'computer_screenshot', arguments: {} } } });
      }
      if (mode === 'resume') {
        send({ id: 100, method: 'item/tool/call', params: { threadId: id, turnId: 'turn', tool: 'convoke_tools', arguments: { name: 'run_command', arguments: {} } } });
        send({ id: 101, method: 'item/tool/call', params: { threadId: id, turnId: 'turn', tool: 'convoke_tools', arguments: { name: 'new_tool', arguments: { value: 7 } } } });
        return;
      }
      if (mode === 'skill-start' || mode === 'skill-resume') {
        const argumentsForSkill = { id: 'draft-review' };
        const request = mode === 'skill-resume'
          ? { tool: 'convoke_tools', arguments: { name: 'read_convoke_skill', arguments: argumentsForSkill } }
          : { tool: 'read_convoke_skill', arguments: argumentsForSkill };
        return send({ id: 101, method: 'item/tool/call', params: { threadId: id, turnId: 'turn', ...request } });
      }
    } else if (msg.id !== 101 && msg.id !== 102) return;
    if (mode === 'follow-up-command' && msg.id === 101) {
      const commandId = /commandId (\S+?)\./.exec(msg.result.contentItems[0].text)[1];
      return send({ id: 102, method: 'item/tool/call', params: { threadId: id, turnId: 'turn', tool: 'check_command',
        arguments: { commandId, stop: true } } });
    }
    emit('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 60 }, last: { totalTokens: 4 } } });
    emit('item/completed', { item: { type: 'agentMessage', phase: 'final_answer', id: 'a', text: 'Answer' } });
    emit('turn/completed', { turn: { id: 'turn', status: 'completed' } });
  });
}

test('Codex prices individual requests and ignores duplicate usage notifications', async t => {
  const f = await setup(t, 'cost', undefined, { model: 'gpt-6.3-astra' });
  const { usage } = await f.invoke();
  assert.equal(usage.estimatedCostUsd, 0.88 + 1.82);
  assert.equal(usage.reportedCostUsd, undefined);
});

async function setup(t, mode, nativeSession, overrides = {}) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-native-codex-'));
  // A command the test stopped can hold the folder for a moment on Windows.
  t.after(() => fs.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const fixture = path.join(cwd, 'stdio.cjs');
  await fs.writeFile(fixture, '(' + server.toString() + ')()');
  await fs.writeFile(path.join(cwd, 'mode.json'), JSON.stringify({ id, mode,
    sdkClient: require.resolve('@modelcontextprotocol/sdk/client/index.js'),
    sdkTransport: require.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js') }));
  const events = [];
  const options = { cwd, privateCwd: cwd, model: 'codex-model', prompt: 'Current message', nativeSession,
    accessMode: 'ask', onEvent: event => events.push(event), signal: AbortSignal.timeout(10000),
    mcp: { tools: [{ type: 'function', name: 'new_tool', description: 'A new tool.', inputSchema: { type: 'object' } }],
      execute: async (name, args) => { assert.equal(name, 'new_tool'); assert.deepEqual(args, { value: 7 }); return 'Seven'; } },
    ...overrides,
  };
  const command = { file: process.execPath, prefix: [fixture] };
  return { cwd, events, command, invoke: () => run(command, options),
    requests: async () => (await fs.readFile(path.join(cwd, 'requests.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)) };
}

test('Codex counts the compaction request its thread total leaves out', async t => {
  const f = await setup(t, 'compaction', undefined, { logNativeUsage: true });
  const result = await f.invoke();
  assert.equal(result.usage.totalTokens, 166);
  assert.equal(f.events.findLast(event => event.type === 'usage').usage.totalTokens, 166);
});

test('Codex gets a running command back for a follow-up and can stop it', async t => {
  const commandJobs = require('./command').createCommandJobs({ graceMs: 100 });
  commandJobs.interrupt();
  const f = await setup(t, 'follow-up-command', undefined, { accessMode: 'full', commandJobs, approveAction: async () => true });
  await f.invoke();
  const requests = await f.requests();
  const answer = id => requests.find(row => row.id === id && row.result).result.contentItems[0].text;
  assert.match(answer(101), /handed this call back early/);
  assert.match(answer(102), /Stopped the command/);
});

test('Codex passes on complete limit windows reported during a turn', async t => {
  const seen = [];
  const f = await setup(t, 'live-limits', undefined, { onRateLimits: windows => seen.push(windows) });
  await f.invoke();
  assert.deepEqual(seen, [[{ label: '5h', remainingPercent: 75, windowMinutes: 300 }]]);
});

test('Codex requests public summaries and collects the final turn snapshot without replaying deltas', async t => {
  for (const session of [undefined, { id }]) {
    const f = await setup(t, 'summary-snapshot', session);
    assert.equal((await f.invoke()).text, 'Done.');
    const requests = await f.requests();
    assert.equal(requests.find(r => r.method === 'turn/start').params.summary, 'detailed');
    assert.equal(requests.find(r => r.method === (session ? 'thread/resume' : 'thread/start')).params.config.model_reasoning_summary, 'detailed');
    assert.equal(f.events.filter(e => e.type === 'reasoning_delta').map(e => e.text).join(''), 'Checking the tests.\n\nReviewing results.');
    assert.equal(JSON.stringify(f.events).includes('private fixture'), false);
  }
});

test('Codex restores blank titles using local metadata calls without changing existing titles', async t => {
  const { command, cwd, requests } = await setup(t, 'restored-titles');
  const sessions = [1, 2, 3, 4].map(suffix => ({ nativeId: id.slice(0, -1) + suffix, title: ' Imported\nTitle ' }));
  assert.deepEqual(await restoreNativeTitles(command, { cwd, home: cwd, sessions }), { updated: 1, unavailable: 2 });
  assert.deepEqual((await requests()).map(row => row.method), [
    'initialize', 'initialized', 'thread/read', 'thread/name/set', 'thread/read', 'thread/read', 'thread/read',
  ]);
  assert.deepEqual((await requests()).find(row => row.method === 'thread/name/set').params,
    { threadId: id, name: 'Imported Title' });
  await fs.unlink(path.join(cwd, 'requests.jsonl'));
  assert.deepEqual(await restoreNativeTitles(command, { cwd, home: path.dirname(cwd), sessions }), { updated: 0, unavailable: 4 });
  assert.deepEqual((await requests()).map(row => row.method), ['initialize', 'initialized']);
});

test('Codex creates, groups, and names new durable sessions with the exact user input', async t => {
  const f = await setup(t, 'start', { group: true, title: 'A chat', instructions: 'Convoke context.', messageId: 'message-id' },
    { logNativeUsage: true });
  const result = await f.invoke();
  assert.equal(result.text, 'Answer');
  assert.equal(result.nativeUsage, undefined);
  assert.deepEqual(f.events.find(e => e.type === 'native_session'), { type: 'native_session', sessionId: id, grouped: true, home: f.cwd });
  assert.deepEqual(f.events.filter(e => e.type.startsWith('native_')).map(e => [e.type, e.sessionId, e.turnId]), [
    ['native_session', id, undefined], ['native_turn_started', id, 'turn'],
  ]);
  const requests = await f.requests();
  const get = method => requests.find(r => r.method === method).params;
  assert.deepEqual(get('project/create').roots, []);
  assert.equal(get('project/create').name, 'Convo');
  assert.ok(!requests.some(row => row.method === 'thread/archive'));
  assert.equal(get('thread/start').ephemeral, false);
  assert.equal(get('thread/start').projectId, 'project');
  assert.equal(get('thread/start').sandbox, 'read-only');
  assert.equal(get('thread/start').approvalPolicy, 'never');
  assert.equal(get('thread/start').config.mcp_servers.other.enabled, false);
  assert.ok(get('thread/start').developerInstructions.includes('Convoke context.'));
  assert.equal(get('thread/name/set').name, 'A chat');
  assert.equal(get('turn/start').clientUserMessageId, 'message-id');
  assert.equal(get('turn/start').input[0].text, 'Current message');
});

test('Codex archives only the unlinked usage thread and retains both server receipts', async t => {
  const name = 'Convoke worker · Review · 01234567';
  const f = await setup(t, 'start', undefined, { logNativeUsage: true, usageLogName: name });
  const nativeUsage = { sessionId: id, turnId: 'turn' };
  assert.deepEqual(await f.invoke(), { text: 'Answer', usage: { totalTokens: 60 }, nativeUsage });
  assert.deepEqual(f.events.filter(event => event.type.startsWith('native_')), [{ type: 'native_usage_session', ...nativeUsage }]);
  const requests = await f.requests();
  assert.equal(requests.find(row => row.method === 'thread/start').params.ephemeral, false);
  assert.equal(requests.find(row => row.method === 'turn/start').params.threadId, id);
  assert.deepEqual(requests.find(row => row.method === 'thread/name/set').params, { threadId: id, name });
  assert.deepEqual(requests.filter(row => row.method === 'thread/archive').map(row => row.params), [{ threadId: id }]);
  assert.equal(requests.at(-1).method, 'thread/archive');
  assert.ok(requests.every(row => !['project/create', 'thread/resume'].includes(row.method)));
});

test('unsupported Codex log naming and archiving never replay a worker or lose the result', async t => {
  const f = await setup(t, 'no-archive', undefined, { logNativeUsage: true });
  assert.deepEqual(await f.invoke(), { text: 'Answer', usage: { totalTokens: 60 }, nativeUsage: { sessionId: id, turnId: 'turn' } });
  assert.equal((await f.requests()).filter(row => row.method === 'turn/start').length, 1);
  assert.ok(f.events.some(event => event.code === 'codex_usage_archive_failed'));
});

test('interrupted usage cleanup only archives the original single-turn thread', async t => {
  for (const mode of ['dropped', 'dropped-reused']) {
    const f = await setup(t, mode, undefined, { logNativeUsage: true });
    await assert.rejects(f.invoke(), /Local CLI exited/);
    const requests = await f.requests();
    assert.equal(requests.filter(row => row.method === 'turn/start').length, 1);
    assert.deepEqual(requests.filter(row => row.method === 'thread/archive').map(row => row.params),
      mode === 'dropped' ? [{ threadId: id }] : []);
  }
});

test('Codex keeps unlinked calls ephemeral by default, including probes', async t => {
  for (const overrides of [{}, { toolsDisabled: true }, { logNativeUsage: 'true' }]) {
    const f = await setup(t, 'start', undefined, overrides);
    assert.deepEqual(await f.invoke(), { text: 'Answer', usage: { totalTokens: 60 } });
    assert.equal((await f.requests()).find(row => row.method === 'thread/start').params.ephemeral, true);
    assert.ok(!(await f.requests()).some(row => ['thread/name/set', 'thread/archive'].includes(row.method)));
    assert.ok(f.events.every(event => !event.type.startsWith('native_')));
  }
});

test('Codex attaches native usage to a failed turn only after both IDs are confirmed', async t => {
  for (const mode of ['forced-ephemeral', 'invalid-thread-id', 'no-turn-id', 'failed-turn']) {
    const f = await setup(t, mode, undefined, { logNativeUsage: true });
    const nativeUsage = mode === 'failed-turn' ? { sessionId: id, turnId: 'turn' } : undefined;
    await assert.rejects(f.invoke(), error => {
      assert.deepEqual(error.nativeUsage, nativeUsage);
      assert.match(error.message, mode === 'failed-turn' ? /Failed during turn/ :
        mode === 'no-turn-id' ? /confirm the new turn/ : /confirm a persistent thread/);
      return true;
    });
    assert.deepEqual(f.events.filter(event => event.type.startsWith('native_')),
      nativeUsage ? [{ type: 'native_usage_session', ...nativeUsage }] : []);
    assert.equal((await f.requests()).some(row => row.method === 'turn/start'), ['no-turn-id', 'failed-turn'].includes(mode));
    assert.equal((await f.requests()).some(row => row.method === 'thread/archive'), mode === 'failed-turn');
  }
});

test('Codex steers an image and then text into the same turn while an early tool call is pending', async t => {
  const ready = Promise.withResolvers();
  const toolStarted = Promise.withResolvers();
  const finishTool = Promise.withResolvers();
  const f = await setup(t, 'steer-during-tool', undefined, {
    registerNativeSteer(handler) { ready.resolve(handler); },
    mcp: { tools: [{ name: 'new_tool' }], execute() {
      toolStarted.resolve();
      return finishTool.promise;
    } },
  });
  const answer = f.invoke();
  try {
    const [steer] = await Promise.race([Promise.all([ready.promise, toolStarted.promise]), answer.then(() => {
      throw new Error('Codex finished before accepting steering.');
    })]);
    const images = [{ mime: 'image/png', base64: 'cG5n' }];
    assert.equal(await steer({ id: 'image-message', text: 'Use this reference.', images }), true);
    assert.equal(await steer({ id: 'text-message', text: 'Keep the frame.' }), true);
    const requests = await f.requests();
    assert.equal(requests.filter(row => row.method === 'turn/start').length, 1);
    assert.deepEqual(requests.filter(row => row.method === 'turn/steer').map(row => row.params), [
      { threadId: id, expectedTurnId: 'turn', clientUserMessageId: 'image-message', input: [
        { type: 'text', text: 'Use this reference.', text_elements: [] }, { type: 'image', url: 'data:image/png;base64,cG5n' },
      ] },
      { threadId: id, expectedTurnId: 'turn', clientUserMessageId: 'text-message', input: [
        { type: 'text', text: 'Keep the frame.', text_elements: [] },
      ] },
    ]);
  } finally {
    finishTool.resolve('Finished');
    await answer;
  }
});

test('Settings lists enabled Codex skills without exposing paths or creating a thread', async t => {
  const f = await setup(t, 'sound');
  const entries = await require('./codex').profileSkills(f.command, { cwd: f.cwd, signal: AbortSignal.timeout(5000) });
  assert.deepEqual(entries.map(item => item.name), ['one:ambiguous', 'two:ambiguous', 'video-tool:video-understanding']);
  assert.ok(entries.every(item => !('path' in item)));
  const methods = (await f.requests()).map(item => item.method);
  assert.ok(methods.includes('plugin/list') && methods.indexOf('plugin/list') < methods.indexOf('skills/list'));
  assert.ok(!methods.some(method => /^(thread|turn)\//.test(method)));
});

test('Full access inherits enabled Codex plugins and passes only unambiguous user-selected skills', async t => {
  for (const native of [undefined, { group: false }, { id }, { id, adopted: true }]) {
    const f = await setup(t, 'sound', native, { nativeSkills: true, accessMode: 'full', videoUnderstanding: true,
      prompt: 'Prior history: $one:ambiguous', skillText: '$video-understanding $disabled $ambiguous $video-tool:video-understanding' });
    await f.invoke();
    const requests = await f.requests();
    const { params } = requests.find(row => ['thread/start', 'thread/resume'].includes(row.method));
    assert.equal(params.config.features.plugins, undefined);
    assert.equal(params.config.features.remote_plugin, undefined);
    assert.equal(params.config.apps, undefined);
    assert.equal(params.config.features.apps, undefined);
    assert.match(params.developerInstructions, /video_understanding\.get_metadata/);
    assert.ok(requests.find(row => row.method === 'plugin/list'));
    const input = requests.find(row => row.method === 'turn/start').params.input;
    assert.deepEqual(input.filter(item => item.type === 'skill'),
      [{ type: 'skill', name: 'video-tool:video-understanding', path: 'video/SKILL.md' }]);
  }
});

test('Codex media settings preserve profile and project restrictions independently', () => {
  const { mediaConfig } = require('./codex-session');
  const video = 'connector_openai_video_tool';
  const sound = 'connector_openai_audiogen';
  const profile = mediaConfig({ apps: { [sound]: { enabled: false }, extra: { enabled: true } } }, true, true);
  assert.equal(profile.settings[video].enabled, true);
  assert.equal(profile.settings[sound].enabled, false);
  assert.equal(profile.settings.extra.enabled, false);
  for (const config of [{ features: { apps: false } }, { apps: { [video]: { enabled: false } } }]) {
    const project = mediaConfig(config, false, true, profile.settings);
    assert.equal(project.apps, false);
    assert.equal(project.settings[video].enabled, false);
  }
});

test('Codex enables only Sound on new, resumed and adopted chats', async t => {
  for (const native of [undefined, { group: false }, { id }, { id, adopted: true }]) {
    const f = await setup(t, 'sound', native);
    await f.invoke();
    const { params } = (await f.requests()).find(row => ['thread/start', 'thread/resume'].includes(row.method));
    assert.equal(params.config.features.apps, true);
    assert.equal(params.config.features.plugins, false);
    assert.deepEqual(params.config.apps, {
      _default: { enabled: false }, connector_openai_audiogen: { enabled: true },
      profileConnector: { enabled: false }, ...(native?.adopted && { projectConnector: { enabled: false } }),
    });
    assert.match(params.developerInstructions, /sound\.generate_audio/);
    if (!native?.id) assert.ok(params.dynamicTools.some(tool => tool.name === 'sound_files'));
  }
});

test('Codex respects disabled Sound, restricted chat and planning sessions', async t => {
  for (const [mode, options] of [['sound-disabled', {}], ['start', { toolsDisabled: true }], ['start', { soundGeneration: false }]]) {
    const f = await setup(t, mode, undefined, options);
    await f.invoke();
    const { params } = (await f.requests()).find(row => row.method === 'thread/start');
    assert.equal(params.config.features.apps, false);
    assert.doesNotMatch(params.developerInstructions, /sound\.generate_audio/);
    if (mode === 'start') assert.ok(!params.dynamicTools.some(tool => tool.name === 'sound_files'));
  }
});

test('Sound downloads a matching pair once, keeps signed links private and rejects invalid or partial files', async t => {
  const { createSoundFiles } = require('./codex-sound');
  const privateCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-sound-'));
  t.after(() => fs.rm(privateCwd, { recursive: true, force: true }));
  const events = [], requests = [];
  const audio = createSoundFiles({ privateCwd, onEvent: event => events.push(event) }, async (url, options) => {
    requests.push(options.redirect);
    return new Response('data');
  });
  const wav = { type: 'resource_link', mimeType: 'audio/wav', uri: 'sediment://wav', size: 4,
    name: 'sound-1s-123456abcdef.wav', _meta: { 'openai/downloadUrl': 'https://sdmnt1.oaiusercontent.com/private' } };
  const dat = { ...wav, mimeType: 'application/octet-stream', uri: 'sediment://dat', name: wav.name.replace('.wav', '.dat') };
  const item = { type: 'mcpToolCall', server: 'codex_apps', tool: 'sound.generate_audio', id: 'first', status: 'completed',
    result: { content: [wav, dat] } };
  audio.observe({ ...item, server: 'unrelated' }, true);
  assert.equal(events.length, 0);
  audio.observe(item, false);
  audio.observe(item, true);
  audio.observe(item, true);
  const result = await audio.saved();
  assert.equal(result.failed, false);
  assert.deepEqual(result.paths.map(file => path.basename(file)), [wav.name, dat.name]);
  assert.deepEqual(requests, ['error', 'error']);
  assert.deepEqual(events.map(e => e.status), ['running', 'completed']);
  const links = await audio.links('');
  assert.equal(links.length, 1);
  assert.match(links[0], /Download WAV/);
  assert.deepEqual(await audio.links(links[0]), []);
  assert.equal((await audio.links(wav.name)).length, 1);
  assert.doesNotMatch(JSON.stringify({ events, links, result }), /sdmnt1|sediment:/);
  audio.observe({ ...item, id: 'second', result: { content: [
    { ...wav, uri: 'sediment://short', name: 'sound-2s-123456abcdef.wav', size: 10 },
    { ...wav, uri: 'sediment://outside', name: '../outside.wav' },
    { ...wav, uri: 'sediment://other', _meta: { 'openai/downloadUrl': 'https://sdmnt1.oaiusercontent.com.example.org/bad' } },
  ] } }, true);
  assert.equal((await audio.saved()).failed, true);
  assert.equal(requests.length, 3);
  assert.deepEqual((await fs.readdir(path.dirname(result.paths[0]))).sort(), [dat.name, wav.name]);
});

test('Codex enables native image generation for chat and returns only that turn’s saved artifact', async t => {
  const f = await setup(t, 'generated-image');
  const reference = 'generated_images/' + id + '/ig-output.png';
  assert.equal((await f.invoke()).text, 'Created the image.\n\n![Generated image](' + reference + ')');
  assert.deepEqual(f.events.filter(event => event.type === 'image_generation_activity' && event.reference),
    [{ type: 'image_generation_activity', id: 'ig-output', status: 'completed', reference }]);
  assert.ok(f.events.some(event => event.type === 'image_generation_activity' && event.status === 'running'));
  assert.ok((await fs.readFile(path.join(f.cwd, 'launch-args.json'), 'utf8')).includes('features.image_generation=true'));
  const { params } = (await f.requests()).find(row => row.method === 'thread/start');
  assert.equal(params.config.features.image_generation, true);
  assert.equal(params.sandbox, 'read-only');
  assert.equal(params.approvalPolicy, 'never');
});

test('Codex image views are recorded as reads of the real picture file', async t => {
  const f = await setup(t, 'viewed-image');
  assert.equal((await f.invoke()).text, 'Looked.');
  assert.deepEqual(f.events.filter(event => event.type === 'workspace_file'),
    [{ type: 'workspace_file', path: require('node:fs').realpathSync.native(path.join(f.cwd, 'r2.png')), tool: 'view_image' }]);
});

test('Codex image generation stays disabled for restricted and internal calls', async t => {
  for (const overrides of [{ toolsDisabled: true }, { imageGeneration: false }]) {
    const f = await setup(t, 'generated-image', undefined, overrides);
    assert.equal((await f.invoke()).text, 'Created the image.');
    assert.ok(f.events.every(event => event.type !== 'image_generation_activity'));
    assert.ok((await fs.readFile(path.join(f.cwd, 'launch-args.json'), 'utf8')).includes('features.image_generation=false'));
    assert.equal((await f.requests()).find(row => row.method === 'thread/start').params.config.features.image_generation, false);
  }
});

test('Codex checks the local configuration while workspace account routing is in flight', async t => {
  const f = await setup(t, 'parallel-preflight', { id });
  assert.equal((await f.invoke()).text, 'Answer');
  const requests = await f.requests();
  assert.equal(requests.filter(r => r.method === 'config/read').length, 1);
  assert.deepEqual(requests.find(r => r.method === 'thread/resume').params.config.mcp_servers, { other: { enabled: false } });
});

test('Codex retries workspace routing once before starting a single turn', async t => {
  const f = await setup(t, 'routing-retry', { id });
  assert.equal((await f.invoke()).text, 'Answer');
  const requests = await f.requests();
  assert.deepEqual(requests.filter(r => r.method === 'account/read').map(r => r.params), [
    { refreshToken: false }, { refreshToken: false },
  ]);
  assert.equal(requests.filter(r => r.method === 'thread/resume').length, 1);
  const turns = requests.filter(r => r.method === 'turn/start');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].params.input[0].text, 'Current message');
});

test('Codex starts a fresh private server when workspace routing stays stuck before the turn', async t => {
  const f = await setup(t, 'routing-fresh', { id });
  assert.equal((await f.invoke()).text, 'Answer');
  const requests = await f.requests();
  assert.equal(requests.filter(r => r.method === 'initialize').length, 2);
  assert.equal(requests.filter(r => r.method === 'account/read').length, 3);
  assert.equal(requests.filter(r => r.method === 'thread/resume').length, 1);
  assert.equal(requests.filter(r => r.method === 'turn/start').length, 1);
  assert.ok(f.events.some(event => event.type === 'status' && /Reconnecting/.test(event.text)));
});

test('Codex rechecks a missing account before opening a thread or sending the prompt', async t => {
  for (const mode of ['auth-refresh', 'signed-out']) {
    const f = await setup(t, mode, { id });
    if (mode === 'auth-refresh') assert.equal((await f.invoke()).text, 'Answer');
    else await assert.rejects(f.invoke, /Sign in with your ChatGPT account/);
    const requests = await f.requests();
    assert.equal(requests.filter(r => r.method === 'initialize').length, 2);
    assert.deepEqual(requests.filter(r => r.method === 'account/read').map(r => r.params), [{ refreshToken: false }, { refreshToken: false }]);
    assert.equal(requests.filter(r => r.method === 'turn/start').length, mode === 'auth-refresh' ? 1 : 0);
  }
});

test('Codex does not start a new server for a routing timeout after submitting a turn', async t => {
  const f = await setup(t, 'turn-routing-timeout', { id });
  await assert.rejects(f.invoke, /workspace routing discovery timed out/);
  const requests = await f.requests();
  assert.equal(requests.filter(r => r.method === 'initialize').length, 1);
  assert.equal(requests.filter(r => r.method === 'turn/start').length, 1);
});

test('Stopping a Codex turn during workspace reconnection prevents a fresh send', async t => {
  const controller = new AbortController();
  const f = await setup(t, 'routing-fresh', { id }, { signal: controller.signal,
    onEvent: event => { if (/Reconnecting/.test(event.text)) controller.abort(); } });
  await assert.rejects(f.invoke, { name: 'AbortError' });
  const requests = await f.requests();
  assert.equal(requests.filter(r => r.method === 'initialize').length, 1);
  assert.ok(!requests.some(r => /^(thread|turn)\//.test(r.method)));
});

test('Codex completes with a single final answer and keeps earlier streamed sections distinct', async t => {
  for (const mode of ['segmented-reply', 'unphased-reply', 'snapshot-reply']) {
    const f = await setup(t, mode, { id });
    const response = await f.invoke();
    assert.equal(response.text, 'The server is configured.\n\nThe connection passed its test.');
    assert.equal(f.events.filter(event => event.type === 'text_delta' && event.sectionId === 'approval').map(event => event.text).join(''), 'Waiting for approval.');
    assert.ok(f.events.some(event => event.type === 'assistant_commentary_delta' && event.sectionId === 'progress'));
    if (mode !== 'snapshot-reply') {
      assert.equal(f.events.filter(event => event.type === 'text_delta' && event.sectionId === 'answer').map(event => event.text).join(''), response.text);
    }
  }
});

test('Codex reports real worker identities and results without mixing them with the lead reply', async t => {
  for (const nativeSession of [{ id }, undefined]) {
    const f = await setup(t, 'native-workers', nativeSession);
    assert.equal((await f.invoke()).text, 'Main answer.');
    const workers = new Map();
    for (const { worker } of f.events.filter(e => e.type === 'codex_worker')) {
      workers.set(worker.id, { ...workers.get(worker.id), ...worker });
    }
    // Check that events attach only to the confirmed root and never manufacture
    // a sub-agent from a tool result or an unrelated thread notification.
    const expected = [
      { id: '01910000-0000-7000-8000-000000000011', parentThreadId: id, label: 'Galileo', status: 'completed',
        model: 'gpt-6-luna', reasoningMode: 'low', text: 'The map layout is ready.', progress: 'Working on the map.' },
      { id: '01910000-0000-7000-8000-000000000012', parentThreadId: id, status: 'failed', instructions: 'Review the updated map.',
        model: 'gpt-6.2-sol', text: 'Review failed.' },
      { id: '01910000-0000-7000-8000-000000000014', parentThreadId: id, label: 'Curie', status: 'completed' },
    ];
    assert.deepEqual([...workers.values()], expected);
    assert.deepEqual(f.events.filter(e => e.type === 'native_worker_usage').map(e => [e.workerId, e.tokens]),
      [[expected[0].id, 10], [expected[0].id, 40]]);
    assert.equal(f.events.filter(e => e.type === 'codex_worker' && e.worker.id === expected[0].id && e.worker.status === 'running').length, 1);
    assert.ok(!f.events.some(e => e.type !== 'codex_worker' && /The map layout is ready/.test(e.text || '')));
  }
});

test('Codex steers only a confirmed active descendant on the owning app server', async t => {
  const ready = Promise.withResolvers();
  const handlers = new Map();
  const released = [];
  const f = await setup(t, 'native-worker-steer', { id }, {
    registerNativeWorkerSteer(workerId, handler) {
      handlers.set(workerId, handler);
      if (handlers.size === 2) ready.resolve();
      return () => released.push(workerId);
    },
  });
  const answer = f.invoke();
  await Promise.race([ready.promise, answer.then(() => assert.fail('Parent ended before child registration'))]);
  const active = id.slice(0, -2) + '11';
  const idle = id.slice(0, -2) + '12';
  assert.deepEqual([...handlers.keys()], [active, idle]);
  const input = { id: 'user-follow-up', images: [{ mime: 'image/png', base64: 'cG5n' }] };
  assert.equal(await handlers.get(idle)(input), false);
  assert.equal(await handlers.get(active)({ id: 'raw', attachments: [{ mime: 'application/pdf' }] }), false);
  await assert.rejects(handlers.get(active)({ id: 'wrong-receipt', text: 'Check the labels.' }), /Unexpected Codex worker steering receipt/);
  assert.equal(await handlers.get(active)(input), true);
  assert.equal((await answer).text, 'Main answer.');
  assert.deepEqual(released, [active, idle]);
  assert.equal(await handlers.get(active)(input), false);
  const requests = await f.requests();
  assert.deepEqual(requests.filter(request => request.method === 'turn/steer').map(request => request.params), [
    { threadId: active, expectedTurnId: 'worker-turn', clientUserMessageId: 'wrong-receipt',
      input: [{ type: 'text', text: 'Check the labels.', text_elements: [] }] },
    { threadId: active, expectedTurnId: 'worker-turn', clientUserMessageId: input.id,
      input: [{ type: 'text', text: '', text_elements: [] }, { type: 'image', url: 'data:image/png;base64,cG5n' }] },
  ]);
  assert.equal(requests.filter(request => request.method === 'turn/start').length, 1);
});

test('Codex reports a repeated workspace routing timeout before touching the thread', async t => {
  const f = await setup(t, 'routing-timeout', { id });
  await assert.rejects(f.invoke, /Codex timed out connecting to your ChatGPT workspace\. The message was not sent\./);
  const requests = await f.requests();
  assert.equal(requests.filter(r => r.method === 'initialize').length, 2);
  assert.equal(requests.filter(r => r.method === 'account/read').length, 3);
  assert.ok(!requests.some(r => /^(thread|turn)\//.test(r.method)));
});

test('Codex explains and routes approved host writes while its own sandbox stays read-only', async t => {
  for (const [mode, nativeSession] of [['write', undefined], ['write', { group: false }], ['write-resume', { id }]]) {
    const approvals = [];
    const f = await setup(t, mode, nativeSession, {
      accessMode: 'full', approveAction: action => { approvals.push(action); return true; },
    });
    assert.equal((await f.invoke()).text, 'Answer');
    const requests = await f.requests();
    const { params } = requests.find(r => ['thread/start', 'thread/resume'].includes(r.method));
    assert.equal(params.sandbox, 'read-only');
    assert.equal(params.approvalPolicy, 'never');
    const expected = [{ environmentId: 'local', cwd: f.cwd }];
    if (!nativeSession?.id) assert.deepEqual(params.environments, expected);
    assert.deepEqual(requests.find(r => r.method === 'turn/start').params.environments, expected);
    assert.equal(params.config.features.remote_plugin, false);
    assert.equal(params.config.features.computer_use, false);
    assert.equal(params.config.features.shell_tool, false);
    assert.match(params.developerInstructions, /built-in Codex sandbox is read-only/);
    assert.match(params.developerInstructions, /use run_command to apply and verify/);
    assert.match(params.developerInstructions, /Convoke approval or host command result/);
    if (nativeSession?.id) assert.match(params.developerInstructions, /call it through convoke_tools/);
    else assert.ok(params.dynamicTools.some(tool => tool.name === 'run_command'));
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].cwd, f.cwd);
    assert.equal(requests.find(r => r.id === 102).result.success, true);
    assert.equal(await fs.readFile(path.join(f.cwd, 'proof.txt'), 'utf8'), 'Convoke host wrote this');
  }
});

test('a resumed Codex conversation receives the current PC screenshot and frame ID through the tool directory', async t => {
  const image = Buffer.from('fixture frame');
  const f = await setup(t, 'screen-resume', { id }, {
    mcp: { tools: [{ name: 'computer_start' }, { name: 'computer_screenshot' }, { name: 'launch_convoke_worker' }], execute: async name => {
      assert.equal(name, 'computer_screenshot');
      return { image, text: 'frameId: 0123456789abcdef' };
    } },
  });
  await f.invoke();
  const requests = await f.requests();
  assert.match(requests.find(row => row.method === 'thread/resume').params.developerInstructions, /current PC Control entries/);
  assert.match(requests.find(row => row.method === 'thread/resume').params.developerInstructions, /launch_convoke_worker .*through convoke_tools/);
  assert.deepEqual(requests.find(row => row.id === 101).result.contentItems, [
    { type: 'inputText', text: 'frameId: 0123456789abcdef' },
    { type: 'inputImage', imageUrl: 'data:image/png;base64,' + image.toString('base64') },
  ]);
});

test('Codex resumes the linked thread, refreshes tool access, and counts usage for this turn', async t => {
  const f = await setup(t, 'resume', { id, group: true, title: 'Keep native rename' });
  const result = await f.invoke();
  assert.equal(result.text, 'Answer');
  assert.equal(result.usage.totalTokens, 10);
  const requests = await f.requests();
  const resume = requests.find(r => r.method === 'thread/resume').params;
  assert.equal(resume.threadId, id);
  assert.equal(resume.excludeTurns, true);
  assert.equal(resume.approvalPolicy, 'never');
  assert.equal(resume.sandbox, 'read-only');
  assert.deepEqual(requests.find(r => r.method === 'turn/start').params.environments, []);
  assert.doesNotMatch(resume.developerInstructions, /run_command/);
  assert.equal(requests.find(r => r.id === 100).error.code, -32601);
  assert.equal(requests.find(r => r.id === 101).result.contentItems[0].text, 'Seven');
  assert.ok(!requests.some(r => ['project/create', 'thread/start', 'thread/name/set'].includes(r.method)));
  assert.equal(requests.find(r => r.method === 'turn/start').params.input[0].text, 'Current message');
});

test('linked Codex chats can load a discovered skill when starting or resuming a thread', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-codex-skills-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const prefs = createPreferences({ dataDir });
  const skill = { id: 'draft-review', name: 'Draft review', description: 'Review a draft', body: 'Check the source citations.' };
  prefs.saveSkill(skill);
  const mcp = await createMcpService({ getServers: () => [], readConvokeSkill: prefs.readConvokeSkill })
    .forTurn({ approveAction: () => assert.fail('No action approval expected.') });
  t.after(() => mcp.close());
  for (const [mode, nativeSession] of [['skill-start', {}], ['skill-resume', { id }]]) {
    if (nativeSession.id) prefs.saveSkill({ ...skill, description: 'Review an updated draft', body: 'Check all source citations.' });
    const f = await setup(t, mode, { ...nativeSession, instructions: prefs.promptInstructions('Current message') }, { mcp });
    assert.equal((await f.invoke()).text, 'Answer');
    const requests = await f.requests();
    const call = requests.find(r => r.method === (nativeSession.id ? 'thread/resume' : 'thread/start')).params;
    assert.match(call.developerInstructions, nativeSession.id ? /Review an updated draft/ : /Review a draft/);
    assert.doesNotMatch(call.developerInstructions, /Check (?:the|all) source citations/);
    if (!nativeSession.id) assert.ok(call.dynamicTools.some(tool => tool.name === 'read_convoke_skill'));
    assert.equal(requests.find(r => r.method === 'turn/start').params.input[0].text, 'Current message');
    const result = requests.find(r => r.id === 101).result;
    assert.equal(result.success, true);
    assert.match(result.contentItems[0].text, nativeSession.id ? /Check all source citations/ : /Check the source citations/);
  }
});

test('adopted Codex chats retain their native cwd and expose Convoke tools through a private turn bridge', async t => {
  const f = await setup(t, 'adopted-write', { id, adopted: true }, { accessMode: 'full' });
  await fs.writeFile(path.join(f.cwd, 'workspace-only.txt'), 'linked working folder');
  assert.equal((await f.invoke()).text, 'Answer');
  const requests = await f.requests();
  const resume = requests.find(r => r.method === 'thread/resume').params;
  const turn = requests.find(r => r.method === 'turn/start').params;
  assert.ok(requests.some(r => r.method === 'config/read' && r.params.cwd === path.join(f.cwd, 'existing-project')));
  assert.equal(Object.hasOwn(resume, 'cwd'), false);
  assert.equal(Object.hasOwn(turn, 'cwd'), false);
  assert.deepEqual(turn.environments, [{ environmentId: 'local', cwd: f.cwd }]);
  assert.equal(resume.sandbox, 'read-only');
  assert.equal(resume.approvalPolicy, 'never');
  const { other, projectTool, ...servers } = resume.config.mcp_servers;
  assert.deepEqual([other, projectTool], [{ enabled: false }, { enabled: false }]);
  assert.equal(Object.keys(servers).length, 1);
  const [server, config] = Object.entries(servers)[0];
  assert.ok(resume.developerInstructions.includes(server));
  assert.ok(resume.developerInstructions.includes(JSON.stringify(f.cwd)));
  assert.match(config.url, /^http:\/\/127\.0\.0\.1:/);
  assert.equal(resume.config.features.hooks, false);
  assert.equal(resume.config.features.shell_tool, false);
  assert.match(resume.developerInstructions, /use run_command to apply and verify/);
  assert.doesNotMatch(resume.developerInstructions, /convoke_tools/);
  assert.equal(await fs.readFile(path.join(f.cwd, 'proof.txt'), 'utf8'), 'Bridge wrote this');
  const results = JSON.parse(await fs.readFile(path.join(f.cwd, 'bridge-results.json'), 'utf8'));
  assert.equal(results.managed.content[0].text, 'Seven');
  assert.equal(results.read.content[0].text, 'linked working folder');
  await assert.rejects(fetch(config.url));
});

test('adopted Codex host commands honor declined approvals; disabled tools create no host bridge', async t => {
  const approvals = [];
  const f = await setup(t, 'adopted-write', { id, adopted: true }, {
    accessMode: 'ask', approveAction: action => { approvals.push(action); return false; },
  });
  await fs.writeFile(path.join(f.cwd, 'workspace-only.txt'), 'temporary workspace');
  await f.invoke();
  const results = JSON.parse(await fs.readFile(path.join(f.cwd, 'bridge-results.json'), 'utf8'));
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].cwd, f.cwd);
  assert.equal(results.write.isError, true);
  assert.match(results.write.content[0].text, /declined/);
  await assert.rejects(fs.stat(path.join(f.cwd, 'proof.txt')), { code: 'ENOENT' });
  const disabled = await setup(t, 'adopted', { id, adopted: true }, { toolsDisabled: true, accessMode: 'full' });
  await disabled.invoke();
  assert.deepEqual((await disabled.requests()).find(r => r.method === 'turn/start').params.environments, []);
  const resume = (await disabled.requests()).find(r => r.method === 'thread/resume').params;
  assert.deepEqual(resume.config.mcp_servers, { other: { enabled: false }, projectTool: { enabled: false } });
  assert.doesNotMatch(resume.developerInstructions, /run_command/);
});

test('linked Codex sessions stop before sending on busy, identity, or permission errors', async t => {
  for (const [mode, expected] of [['busy', /active turn/], ['wrong-id', /persistent chat/], ['wrong-policy', /read-only/]]) {
    const f = await setup(t, mode, { id, group: false });
    await assert.rejects(f.invoke, expected);
    const requests = await f.requests();
    assert.ok(!requests.some(r => r.method === 'turn/start' || r.method === 'thread/start'));
    if (mode === 'busy') assert.ok(!requests.some(r => r.method === 'thread/resume'));
  }
});

test('Codex rejects overlapping resumes and profile changes before writing', async t => {
  const f = await setup(t, 'resume', { id });
  const first = f.invoke();
  await assert.rejects(f.invoke, /already running in Convoke/);
  assert.equal((await first).text, 'Answer');
  const wrong = await setup(t, 'resume', { id, home: path.join(f.cwd, 'another-profile') });
  await assert.rejects(wrong.invoke, /another Codex profile/);
  assert.ok(!(await wrong.requests()).some(r => ['thread/resume', 'turn/start'].includes(r.method)));
});

test('linked Codex ownership conflicts explain the retained writer without starting a replacement chat', async t => {
  for (const mode of ['writer-resume', 'writer-start']) {
    const fixture = await setup(t, mode, { id });
    await assert.rejects(fixture.invoke, error => {
      assert.match(error.message, /active writer \(another app or Codex session\)/);
      assert.match(error.message, /Close the chat.*retry in Convoke/);
      assert.match(error.cause.message, /already has an active writer/);
      assert.equal(error.code, 'CODEX_ACTIVE_WRITER_BEFORE_TURN');
      return true;
    });
    const requests = await fixture.requests();
    const expectedStarts = mode === 'writer-start' ? 1 : 0;
    assert.equal(requests.filter(request => request.method === 'turn/start').length, expectedStarts);
    assert.equal(fixture.events.some(event => event.type === 'native_turn_started'), false);
    assert.ok(!requests.some(request => ['thread/start', 'thread/fork', 'thread/archive'].includes(request.method)));
  }
});

test('Codex keeps the link through turn failures and missing optional project support', async t => {
  const failed = await setup(t, 'turn-error', { group: false });
  await assert.rejects(failed.invoke, /Cannot start turn/);
  assert.equal(failed.events.find(e => e.type === 'native_session').sessionId, id);
  assert.ok(!(await failed.requests()).some(r => r.method === 'project/create'));
  const unsupported = await setup(t, 'no-project', { group: true });
  assert.equal((await unsupported.invoke()).text, 'Answer');
  assert.equal(unsupported.events.find(e => e.type === 'native_session').grouped, false);
  assert.ok(unsupported.events.some(e => e.text?.includes('without a project')));
});

test('native Codex forks match the selected completed answer and verify the new independent thread', async () => {
  const forkId = '01910000-0000-7000-8000-000000000003';
  const home = os.tmpdir();
  const privateCwd = path.join(home, 'private');
  const cwd = path.join(home, 'project');
  const turn = (id, text) => ({ id, status: 'completed', items: [{ type: 'agentMessage', id: id + '-answer', phase: 'final_answer', text }] });
  const first = turn('first', 'Selected response');
  const next = turn('later', 'Later response');
  async function fork(extra = {}, { older = [first], recent = [next], copied = first, resultId = forkId } = {}) {
    const requests = [];
    const call = async (method, p) => {
      requests.push({ method, ...p });
      if (method === 'thread/read') return { thread: { id, cwd, ephemeral: false, status: { type: 'idle' } } };
      if (method === 'thread/turns/list') {
        if (p.threadId === forkId) return { data: [copied] };
        return p.cursor ? { data: older } : { data: recent, nextCursor: 'older' };
      }
      if (method === 'config/read') return { config: { mcp_servers: { [p.cwd === cwd ? 'projectTool' : 'privateTool']: {} } } };
      if (method === 'thread/fork') return { thread: { id: resultId, forkedFromId: id, cwd, ephemeral: false },
        approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } };
      assert.ok(['thread/name/set', 'thread/archive'].includes(method));
      return {};
    };
    const result = await forkNativeThread(call, { sourceId: id, privateCwd, title: 'Fork', text: first.items[0].text, ...extra }, home);
    return { result, requests };
  }
  for (const selection of [{}, { itemId: 'first-answer' }]) {
    const { result, requests } = await fork(selection);
    assert.deepEqual(result, { id: forkId, home, cwd, adopted: true, cutoffItemId: 'first-answer' });
    const request = requests.find(r => r.method === 'thread/fork');
    assert.equal(request.threadId, id);
    assert.equal(request.lastTurnId, first.id);
    assert.equal(request.cwd, cwd);
    assert.equal(request.deferGoalContinuation, true);
    assert.equal(request.sandbox, 'read-only');
    assert.equal(request.approvalPolicy, 'never');
    assert.deepEqual(request.config.mcp_servers, { privateTool: { enabled: false }, projectTool: { enabled: false } });
    assert.equal(requests.find(r => r.method === 'thread/name/set').threadId, forkId);
  }
  for (const [input, history] of [[{ itemId: 'unavailable' }, {}], [{ itemId: 'later-answer' }, {}],
    [{ itemId: 'first-answer' }, { recent: [first] }],
    [{}, { recent: [turn('duplicate', first.items[0].text)] }],
    [{}, { older: [{ ...first, status: 'inProgress' }] }], [{ home: privateCwd }, {}]]) {
    const { result, requests } = await fork(input, history);
    assert.equal(result, null);
    assert.ok(!requests.some(r => r.method === 'thread/fork'));
  }
  const stale = await fork({}, { copied: next });
  assert.equal(stale.result, null);
  assert.equal(stale.requests.find(r => r.method === 'thread/archive').threadId, forkId);
  const reusedSource = await fork({}, { resultId: id });
  assert.equal(reusedSource.result, null);
  assert.ok(!reusedSource.requests.some(r => ['thread/archive', 'thread/name/set'].includes(r.method)));
});
