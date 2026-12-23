'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');
const { createCliHost } = require('./host');
const { createCliDispatch } = require('./dispatch');
const { createRpc, request } = require('./client');
const { createWorkspace } = require('../workspace');
const { createOrchestrator } = require('../orchestration');
const { createSessionStore } = require('../session-store');
const { createAttachmentStore } = require('../attachments');

async function setup(t, adapter = async () => ({ text: 'A terminal response.' })) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'Convoke CLI test '));
  const dataDir = path.join(home, 'data');
  await fs.mkdir(dataDir);
  const calls = [];
  const providers = {
    list: async () => [{ id: 'codex', installed: true, authenticated: true, label: 'Codex',
      models: [{ id: 'local', label: 'Local', isDefault: true, reasoningModes: [{ id: 'high' }] },
        { id: 'extra', creditOnly: true }] }],
    run(input) { calls.push(input); return adapter(input); },
  };
  const workspace = createWorkspace({ dataDir, providers, store: createSessionStore(dataDir),
    orchestrator: createOrchestrator({ providers }), publish() {} });
  const attachmentStore = createAttachmentStore(dataDir);
  let remote = { enabled: false, mode: 'lan', status: 'off' };
  const remoteControl = { workspaceState: () => remote, async setWorkspaceEnabled({ enabled, mode, useDesktopPermissions }) {
    remote = { enabled, mode, status: enabled ? 'ready' : 'off', workspaceDesktopDefault: Boolean(useDesktopPermissions),
      ...(enabled && { url: 'https://example.invalid/#key=test' }) };
    return remote;
  } };
  const host = createCliHost({ home, dataDir, launch: { executable: 'test', args: [] },
    dispatch: createCliDispatch({ workspace, attachmentStore, remoteControl }) });
  t.after(async () => {
    await host.close();
    await workspace.close();
    await attachmentStore.close();
    await fs.rm(home, { force: true, recursive: true });
  });
  await workspace.refreshProviders();
  await host.resume();
  assert.equal(host.state().enabled, false);
  const state = await host.setEnabled({ enabled: true });
  const rpc = createRpc(state.binDir, () => assert.fail('Unexpected app launch'));
  const run = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, [path.join(state.binDir, 'client.js'), ...args],
      { cwd: home, windowsHide: true, timeout: 30000 });
    return stdout;
  };
  return { home, calls, workspace, host, state, rpc, run };
}

test('installed terminal can chat, attach files and resume in the same desktop project', async t => {
  const { home, calls, workspace, rpc, run, state } = await setup(t);
  const shell = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
  const args = process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command'] : ['-c'];
  const help = await promisify(execFile)(shell, [...args, state.command + ' --help'], { cwd: home, windowsHide: true });
  assert.match(help.stdout, /remote/);
  assert.equal((await rpc('models')).length, 1);
  await assert.rejects(rpc('send', { text: 'Fail', model: 'extra' }), /matching connected model/);
  await fs.writeFile(path.join(home, 'example file.txt'), 'Example');
  const output = await run('-p', 'Hello', '--model', 'local', '--reasoning', 'high', '--file', 'example file.txt');
  assert.match(output, /A terminal response/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].attachments[0].name, 'example file.txt');
  assert.equal(calls[0].reasoningMode, 'high');
  assert.equal(path.relative(home, calls[0].cwd), '');
  const [chat] = await rpc('chats');
  const reply = await run('--resume', chat.id, '-p', 'Another', '--json');
  assert.equal(JSON.parse(reply).run.text, 'A terminal response.');
  assert.equal(workspace.getState().projects.length, 1);
  assert.equal(workspace.getState().conversations.length, 1);
  assert.deepEqual((await rpc('view', chat)).messages.map(m => m.text), ['Hello', 'A terminal response.', 'Another', 'A terminal response.']);
  await assert.rejects(rpc('view', { id: 'foreign' }), /private conversation/);
  await assert.rejects(rpc('updateAccessSettings', chat), /Unknown command/);
});

test('launcher reconnects after app restart, rejects bad secrets and revokes access on disable', async t => {
  const { host, state, rpc, calls, home } = await setup(t);
  const filename = path.join(state.binDir, 'endpoint.json');
  const before = JSON.parse(await fs.readFile(filename, 'utf8'));
  await assert.rejects(request({ ...before, secret: 'other' }, 'send', { text: 'Ignored' }), /Unrecognized/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await rpc('chats'), []);
  const replacement = createCliHost({ home, dataDir: path.join(home, 'data'),
    launch: { executable: 'test', args: [] }, dispatch: async () => ['resumed'] });
  await host.close();
  try {
    const restarted = createRpc(state.binDir, async config => { assert.equal(config.executable, 'test'); await replacement.resume(); });
    assert.deepEqual(await restarted('chats'), ['resumed']);
    const after = JSON.parse(await fs.readFile(filename, 'utf8'));
    assert.notEqual(before.secret, after.secret);
    assert.equal((await replacement.setEnabled({ enabled: false })).enabled, false);
    await assert.rejects(fs.stat(state.path), { code: 'ENOENT' });
    await assert.rejects(restarted('chats'), /Settings/);
  } finally { await replacement.close(); }
});

test('remote command shares workspace status and only grants desktop permissions by explicit request', async t => {
  const { rpc, run } = await setup(t);
  assert.equal((await rpc('remote', { action: 'status' })).enabled, false);
  assert.match(await run('remote', 'start', 'internet'), /example.invalid/);
  const status = await rpc('remote', { action: 'status' });
  assert.equal(status.useDesktopPermissions, false);
  await assert.rejects(rpc('remote', { action: 'start', mode: 'lan' }), /already active/);
  await run('remote', 'stop');
  await run('remote', 'start', 'tailscale', '--desktop-permissions');
  assert.equal((await rpc('remote', { action: 'status' })).useDesktopPermissions, true);
  assert.equal((await rpc('remote', { action: 'stop' })).enabled, false);
});

test('CLI answers the pending question and preserves desktop approval boundaries', async t => {
  let asked = false;
  const { rpc } = await setup(t, async input => {
    if (!asked) {
      asked = true;
      await input.requestQuestion({ prompt: 'Which one?', options: ['One', 'Two'], blocking: true }, input.signal);
    }
    await input.approveAction({ kind: 'command', title: 'Test action', details: 'Test approval', command: 'test', requireUser: true });
    return { text: 'Done.' };
  });
  let view = await rpc('send', { text: 'Go' });
  const { id } = view;
  async function until(condition) {
    for (let i = 0; i < 120; i++) {
      if (condition(view.run)) return;
      await sleep(30);
      view = await rpc('view', { id });
    }
    assert.fail(JSON.stringify(view.run));
  }
  await until(run => run.question);
  const runId = view.run.id;
  await assert.rejects(rpc('send', { id, text: 'Skip', requireIdle: true }), /busy/);
  await assert.rejects(rpc('answer', { id, runId, questionId: 'stale', text: 'Two' }), /expired/);
  await rpc('answer', { id, runId, questionId: view.run.question.id, text: 'Two' });
  await until(run => run.approval);
  const approvalId = view.run.approval.id;
  await assert.rejects(rpc('approve', { id, approvalId, decision: 'always' }), /expired/);
  await rpc('approve', { id, approvalId, decision: 'allow' });
  await until(run => !run.running);
  assert.equal(view.run.text, 'Done.');
});
