'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const { createWorkspace } = require('./workspace');
const { createSessionStore } = require('./session-store');
const { createOrchestrator } = require('./orchestration');
const { runCommand } = require('./providers/command');

const catalog = ['claude', 'codex'].map(id => ({
  id, label: id, installed: true, authenticated: true,
  models: [{ id: 'default', label: 'Default', reasoningModes: [{ id: 'medium' }] }],
}));
const lead = { provider: 'codex', model: 'default' };
const worker = { id: 'editor', label: 'Editor', provider: 'claude', model: 'default', instructions: 'Check clarity.' };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-workspace-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function open(dataDir, adapter = async () => { throw new Error('Unexpected provider invocation'); }, openBrowser, modelCatalog = catalog, options = {}) {
  const updates = new EventEmitter();
  const calls = [];
  const providers = {
    list: async () => modelCatalog,
    run: input => { calls.push(input); return adapter(input, calls.length); },
  };
  const workspace = createWorkspace({
    dataDir, providers, store: createSessionStore(dataDir), orchestrator: createOrchestrator({ providers, openBrowser }),
    publish: state => updates.emit('update', state),
    ...options,
  });
  await workspace.refreshProviders();
  function until(condition) {
    if (condition(workspace.getState())) return Promise.resolve();
    return new Promise(resolve => {
      function onUpdate(state) {
        if (!condition(state)) return;
        updates.off('update', onUpdate);
        resolve();
      }
      updates.on('update', onUpdate);
    });
  }
  function finished(id) {
    return until(state => {
      const run = state.conversations.find(c => c.id === id)?.runs.at(-1);
      return Boolean(run?.finishedAt);
    });
  }
  return { workspace, calls, until, finished };
}

function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

test('Git-backed manual and planned workers keep separate edits, approvals, and logs across direct follow-ups', { timeout: 20000 }, async t => {
  const fixture = tempDir(t);
  const dataDir = path.join(fixture, 'profile');
  const repo = path.join(fixture, 'project');
  const folder = path.join(repo, 'linked subdirectory');
  fs.mkdirSync(folder, { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Convoke Test', '-c', 'user.email=test@convoke.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'note.txt'), 'committed');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Base');
  fs.writeFileSync(path.join(folder, 'note.txt'), 'lead draft');
  const sessionRoot = (provider, cwd) => path.join(cwd, provider, 'convoke', 'sessions');
  const options = { sessionRoot, getGitPreferences: () => ({ branchPrefix: 'team/' }) };
  const first = await open(dataDir, async ({ cwd, sessionInfo, approveAction, prompt }) => {
    if (sessionInfo.phase === 'planning') return { text: JSON.stringify({ agents: [{ ...worker, id: undefined, label: 'Reviewer' }] }) };
    if (sessionInfo.phase === 'synthesis') {
      assert.equal(cwd, folder);
      const reports = JSON.parse(prompt.split('Worker reports in roster order\n')[1].split('\n\n')[0]);
      for (const report of reports) {
        assert.equal(report.status, 'completed', report.error);
        assert.equal(fs.readFileSync(path.join(report.worktree.cwd, 'note.txt'), 'utf8'), report.label);
      }
      return { text: 'Both worker edits are ready.' };
    }
    assert.equal(fs.readFileSync(path.join(cwd, 'note.txt'), 'utf8'), 'committed');
    const allowed = await approveAction({ kind: 'command', title: 'Write note', details: 'Update note.txt', cwd });
    assert.equal(allowed, true);
    fs.writeFileSync(path.join(cwd, 'note.txt'), sessionInfo.agentLabel);
    return { text: 'Edited note.txt.' };
  }, undefined, catalog, options);
  const project = first.workspace.createProject({ name: 'Nested', folder }).projects[0];
  const id = first.workspace.createConversation({ projectId: project.id }).activeConversationId;
  first.workspace.sendMessage({ id, text: 'Edit the note independently.', accessMode: 'full', lead, workers: [worker], autoDelegate: true });
  await first.finished(id);
  const run = first.workspace.exportData({ id }).conversation.runs[0];
  assert.equal(run.status, 'completed', run.error);
  const agents = run.agents.filter(agent => agent.role === 'worker');
  assert.equal(agents.length, 2);
  assert.equal(new Set(agents.map(agent => agent.worktree.path)).size, 2);
  for (const agent of agents) {
    assert.match(agent.worktree.branch, /^team\//);
    assert.equal(agent.worktree.cwd, path.join(agent.worktree.path, path.basename(folder)));
    assert.equal(git(agent.worktree.cwd, 'branch', '--show-current'), agent.worktree.branch);
    assert.equal(run.approvals.find(item => item.agentId === agent.id).cwd, agent.worktree.cwd);
    assert.equal(agent.events.find(item => item.type === 'provider_call_started').cwd, agent.worktree.cwd);
    assert.ok(run.archiveRoots.claude.includes(sessionRoot('claude', agent.worktree.cwd)));
  }
  assert.equal(fs.readFileSync(path.join(folder, 'note.txt'), 'utf8'), 'lead draft');
  assert.equal(git(repo, 'branch', '--show-current'), 'main');
  await first.workspace.close();

  const reviewer = agents.find(agent => agent.label === 'Reviewer');
  const next = await open(dataDir, ({ cwd }) => ({ text: fs.readFileSync(path.join(cwd, 'note.txt'), 'utf8') }), undefined, catalog,
    { sessionRoot, getGitPreferences: () => ({ branchPrefix: 'new/' }) });
  next.workspace.sendAgentMessage({ id, agentId: reviewer.id, text: 'Read your edit.' });
  const lane = next.workspace.exportData({ id }).conversation.agentChats[0];
  await next.until(() => lane.runs[0].finishedAt);
  assert.equal(lane.messages.at(-1).text, reviewer.label);
  assert.deepEqual(lane.runs[0].agents[0].worktree, reviewer.worktree);
  git(reviewer.worktree.path, 'switch', '-c', 'user-branch');
  next.workspace.sendAgentMessage({ id, agentId: reviewer.id, text: 'Check again.' });
  await next.until(() => lane.runs[1].finishedAt);
  assert.equal(lane.runs[1].status, 'failed');
  assert.match(lane.runs[1].error, /worktree or branch changed/);
  assert.equal(next.calls.length, 1);
  next.workspace.deleteConversation({ id });
  assert.equal(fs.readFileSync(path.join(reviewer.worktree.cwd, 'note.txt'), 'utf8'), reviewer.label);
  await next.workspace.close();
});

test('verified per-file command diffs remain historical after reopening a chat', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const command = process.platform === 'win32' ? "Set-Content -LiteralPath note.txt -Value 'after' -NoNewline" : "printf 'after' > note.txt";
  const { workspace, finished } = await open(dataDir, async input => {
    const output = await runCommand({ command, reason: 'Update the test note.' }, input);
    assert.match(output, /Exit code: 0/);
    return { text: 'I updated the note.' };
  });
  const id = workspace.createConversation().activeConversationId;
  const cwd = workspace.workbenchDirectory({ id });
  const file = path.join(cwd, 'note.txt');
  fs.writeFileSync(file, 'before');
  workspace.sendMessage({ id, text: 'Update the test note.', lead, autoDelegate: false, accessMode: 'full' });
  await finished(id);
  await workspace.close();
  fs.writeFileSync(file, 'later unrelated edit');

  const reopened = await open(dataDir);
  const run = reopened.workspace.exportData({ id }).conversation.runs[0];
  const saved = run.events.find(event => event.type === 'command_activity' && event.status === 'succeeded');
  const [change] = saved.files;
  assert.deepEqual({ path: change.path, added: change.added, removed: change.removed }, { path: 'note.txt', added: 1, removed: 1 });
  assert.match(change.patch, /^-before$/m);
  assert.match(change.patch, /^\+after$/m);
  assert.doesNotMatch(change.patch, /later unrelated edit/);
  assert.equal(reopened.calls.length, 0);
  await reopened.workspace.close();
});

test('streaming checkpoints flush in the background and cannot overwrite a later save', async t => {
  const dataDir = tempDir(t);
  const store = createSessionStore(dataDir);
  const entered = gate();
  const blocked = gate();
  const writeFile = fs.promises.writeFile;
  const write = t.mock.method(fs.promises, 'writeFile', async (...args) => {
    entered.release();
    await blocked.promise;
    return writeFile(...args);
  });
  const state = store.load();
  store.save({ ...state, activeConversationId: 'before' });
  const checkpoint = store.saveCheckpoint({ ...state, activeConversationId: 'partial' });
  await entered.promise;
  assert.equal(store.load().activeConversationId, 'before');
  store.saveCheckpoint({ ...state, activeConversationId: 'queued partial' });
  store.save({ ...state, activeConversationId: 'committed' });
  blocked.release();
  await checkpoint;
  assert.equal(store.load().activeConversationId, 'committed');
  assert.equal(write.mock.callCount(), 1);
  assert.equal(fs.existsSync(path.join(dataDir, 'sessions.json.checkpoint')), false);

  await store.saveCheckpoint({ ...state, activeConversationId: 'latest partial' });
  assert.equal(store.load().activeConversationId, 'latest partial');
});

test('overlapping slow provider refreshes share work and publish only changed state', async t => {
  const dataDir = tempDir(t);
  const pending = gate();
  const usage = [{ id: 'codex', status: 'ready', windows: [] }];
  const updates = new EventEmitter();
  let lists = 0;
  let quotas = 0;
  const workspace = createWorkspace({ dataDir, store: createSessionStore(dataDir),
    publish: state => updates.emit('state', state),
    providers: {
      list: async () => { lists++; await pending.promise; return structuredClone(catalog); },
      usage: async () => { quotas++; await pending.promise; return structuredClone(usage); },
    },
  });
  const checks = [workspace.refreshProviders(), workspace.refreshUsage(), workspace.refreshProviders(), workspace.refreshUsage()];
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([lists, quotas], [1, 1]);
  const chat = workspace.createConversation().activeConversationId;
  const pushed = new Promise(resolve => updates.once('state', resolve));
  pending.release();
  const results = await Promise.all(checks);
  assert.ok(results.every(state => state.activeConversationId === chat));
  const snapshot = await pushed;
  assert.deepEqual(snapshot.providers, catalog);
  assert.deepEqual(snapshot.providerUsage, usage);
  await Promise.all([workspace.refreshProviders(), workspace.refreshUsage()]);
  assert.deepEqual([lists, quotas], [2, 2]);
  assert.equal(workspace.getState().revision, snapshot.revision);
});

test('provider updates coalesce separately from workspace snapshots', { timeout: 3000 }, async t => {
  const dataDir = tempDir(t);
  const updates = new EventEmitter();
  const snapshots = [];
  let usage = [{ id: 'codex', status: 'ready', windows: [] }];
  const workspace = createWorkspace({ dataDir, store: createSessionStore(dataDir),
    publish: snapshot => snapshots.push(snapshot),
    publishProviderState: patch => updates.emit('providers', patch),
    providers: { list: async () => catalog, usage: async () => usage },
  });
  const initial = workspace.createConversation();
  const first = new Promise(resolve => updates.once('providers', resolve));
  await Promise.all([workspace.refreshProviders(), workspace.refreshUsage()]);
  const { providerRevision, providerStateRevision } = workspace.getState();
  assert.deepEqual(await first, { providers: catalog, providerRevision, providerUsage: usage, providerStateRevision });

  const second = new Promise(resolve => updates.once('providers', resolve));
  usage = [{ ...usage[0], windows: [{ label: '5-hour', remainingPercent: 64 }] }];
  await workspace.refreshUsage();
  assert.deepEqual(await second, { providerUsage: usage, providerStateRevision: providerStateRevision + 1 });
  assert.equal(workspace.getState().revision, initial.revision);
  assert.equal(workspace.getState().activeConversationId, initial.activeConversationId);
  assert.equal(snapshots.length, 1);
  await workspace.close();
});

const listAction = { kind: 'command', title: 'Run command', details: 'Get-Location', command: 'Get-Location', autoEligible: true };

test('Always allow remembers only the exact host inspection, provider, project and directory', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const folder = path.join(dataDir, 'linked');
  fs.mkdirSync(folder);
  let command = 'pwd';
  let reviewDecision = 'allow';
  const run = async input => {
    if (input.sessionInfo.phase === 'review') return { text: JSON.stringify({ decision: reviewDecision, reason: 'Checked.' }) };
    try { return { text: await runCommand({ command, reason: 'Inspect the folder.' }, input) }; }
    catch (error) {
      if (!/Command declined/.test(error.message)) throw error;
      return { text: error.message };
    }
  };
  let opened = await open(dataDir, run);
  let workspace = opened.workspace;
  const projectId = workspace.createProject({ name: 'Linked', folder }).projects[0].id;
  const id = workspace.createConversation({ projectId }).activeConversationId;
  async function request(chatId, settings) {
    workspace.sendMessage({ id: chatId, text: 'Check the current folder', autoDelegate: false, ...settings });
    await opened.until(state => state.pendingApprovals.some(approval => approval.conversationId === chatId));
    return workspace.getState().pendingApprovals.find(approval => approval.conversationId === chatId);
  }
  function decide(approval, decision) {
    workspace.resolveActionApproval({ id: approval.id, conversationId: approval.conversationId, decision });
  }

  const once = await request(id);
  assert.equal(once.rememberScope, 'project');
  decide(once, 'allow');
  await opened.finished(id);
  const first = await request(id);
  decide(first, 'always');
  await opened.finished(id);
  await workspace.close();

  opened = await open(dataDir, run);
  workspace = opened.workspace;
  const sameProject = workspace.createConversation({ projectId }).activeConversationId;
  workspace.sendMessage({ id: sameProject, text: 'Repeat the inspection', autoDelegate: false });
  await opened.finished(sameProject);
  let approval = workspace.exportData({ id: sameProject }).conversation.runs.at(-1).approvals[0];
  assert.deepEqual([approval.command, approval.status, approval.decidedBy], ['pwd', 'approved', 'remembered']);

  for (const differentCommand of ['pwd ', 'pwd; pwd']) {
    command = differentCommand;
    approval = await request(id);
    if (command.includes(';')) {
      assert.equal(approval.rememberScope, undefined);
      assert.throws(() => decide(approval, 'always'), /Allow once or Deny/);
    }
    decide(approval, 'deny');
    await opened.finished(id);
  }

  command = 'pwd';
  decide(await request(id, { lead: { provider: 'claude', model: 'default' } }), 'deny');
  await opened.finished(id);
  const otherProject = workspace.createProject({ name: 'Other', folder }).projects.at(-1).id;
  const other = workspace.createConversation({ projectId: otherProject }).activeConversationId;
  decide(await request(other, { lead }), 'deny');
  await opened.finished(other);

  reviewDecision = 'ask';
  approval = await request(id, { lead, reviewCommands: true });
  assert.equal(approval.rememberScope, undefined);
  assert.throws(() => decide(approval, 'always'), /Allow once or Deny/);
  decide(approval, 'deny');
  await opened.finished(id);

  fs.renameSync(folder, path.join(dataDir, 'previous-directory'));
  fs.mkdirSync(folder);
  decide(await request(id, { lead, reviewCommands: false }), 'deny');
  await opened.finished(id);
  await workspace.close();
});

test('decisions bind one pending command to its conversation and cannot be replayed', { timeout: 5000 }, async t => {
  const results = new Map();
  const { workspace, until, finished } = await open(tempDir(t), async input => {
    const { approveAction, cwd, sessionInfo } = input;
    const allow = await approveAction({ ...listAction, cwd });
    results.set(sessionInfo.agentId, allow);
    return { text: allow ? 'Allowed' : 'Denied' };
  });
  const id = workspace.createConversation().activeConversationId;
  const other = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Inspect', autoDelegate: false });
  workspace.updateSettings({ id, workers: [worker] });
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Inspect too' });
  await until(state => state.pendingApprovals.length === 2);
  const [first, second] = workspace.getState().pendingApprovals;
  assert.notEqual(first.runId, second.runId);
  assert.throws(() => workspace.resolveActionApproval({ conversationId: other, id: first.id, decision: 'allow' }), /no longer pending/);
  assert.throws(() => workspace.resolveActionApproval({ conversationId: id, id: first.id, decision: true }), /Allow once/);
  assert.throws(() => workspace.resolveActionApproval({ conversationId: id, id: first.id, decision: 'always' }), /Allow once or Deny/);
  workspace.updateSettings({ id, accessMode: 'full' });
  workspace.resolveActionApproval({ conversationId: id, id: first.id, decision: 'allow' });
  assert.throws(() => workspace.resolveActionApproval({ conversationId: id, id: first.id, decision: 'allow' }), /no longer pending/);
  assert.deepEqual(workspace.getState().pendingApprovals.map(p => p.id), [second.id]);
  workspace.resolveActionApproval({ conversationId: id, id: second.id, decision: 'deny' });
  await finished(id);
  await until(() => workspace.exportData({ id }).conversation.agentChats[0].runs[0].finishedAt);
  assert.equal(results.get(first.agentId), true);
  assert.equal(results.get(second.agentId), false);
  await workspace.close();
});

test('automatic reviews are isolated, scoped, accounted for, and fail closed for risky or invalid decisions', { timeout: 5000 }, async t => {
  let reviews = 0;
  const dataDir = tempDir(t);
  const { workspace, until, finished, calls } = await open(dataDir, async input => {
    if (input.sessionInfo.phase === 'review') {
      assert.equal(input.toolsDisabled, true);
      assert.equal(input.approveAction, undefined);
      assert.doesNotMatch(input.prompt, /Conversation history|CONVOKE_OPEN_BROWSER/);
      reviews++;
      return { text: reviews === 3 ? 'Approved!' : '{"decision":"allow","reason":"Within scope."}', usage: { totalTokens: 3 } };
    }
    if (input.prompt.includes('Prior confidential discussion') && !input.prompt.includes('Review actions')) return { text: 'Ready.' };
    for (const action of [listAction, { ...listAction, command: 'change', details: 'change', autoEligible: false }, listAction]) {
      await input.approveAction({ ...action, cwd: input.cwd });
    }
    return { text: 'Done', usage: { totalTokens: 5 } };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Prior confidential discussion', autoDelegate: false });
  await finished(id);
  workspace.sendMessage({ id, text: 'Review actions', accessMode: 'auto', reviewCommands: true });
  await until(state => state.pendingApprovals.length);
  const [risky] = workspace.getState().pendingApprovals;
  assert.equal(risky.command, 'change');
  workspace.resolveActionApproval({ conversationId: id, id: risky.id, decision: 'deny' });
  await until(state => state.pendingApprovals.length);
  const [uncertain] = workspace.getState().pendingApprovals;
  assert.match(uncertain.reason, /could not produce/);
  workspace.resolveActionApproval({ conversationId: id, id: uncertain.id, decision: 'allow' });
  await finished(id);
  const run = workspace.exportData({ id }).conversation.runs.at(-1);
  assert.equal(run.usage.totalTokens, 14);
  assert.deepEqual(run.approvals.map(a => [a.status, a.decidedBy]), [['approved', 'reviewer'], ['denied', 'user'], ['approved', 'user']]);
  assert.deepEqual(run.agents.filter(a => a.role === 'reviewer').map(a => a.status), ['completed', 'completed', 'failed']);
  assert.ok(calls.filter(c => c.sessionInfo.phase === 'review').every(c => !c.prompt.includes('Prior confidential discussion')));
  await workspace.close();
  const reopened = await open(dataDir);
  const restored = reopened.workspace.exportData({ id }).conversation;
  assert.equal(restored.settings.accessMode, 'auto');
  assert.equal(restored.settings.reviewCommands, true);
  assert.deepEqual(restored.runs.at(-1).approvals, run.approvals);
  assert.deepEqual(reopened.workspace.getState().pendingApprovals, []);
  await reopened.workspace.close();
});

test('agent browser navigation waits for exact URL approval, and cancellation or restart closes the request', { timeout: 5000 }, async t => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'live');
  const interrupted = path.join(root, 'interrupted');
  const url = 'https://example.com/guide';
  const opened = [];
  const { workspace, until, finished } = await open(dataDir,
    () => ({ text: '[[CONVOKE_OPEN_BROWSER]] ' + url + '\nHere is the guide.' }), payload => opened.push(payload.url));
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Open the guide', autoDelegate: false });
  await until(state => state.pendingApprovals.length);
  const [entry] = workspace.getState().pendingApprovals;
  assert.equal(entry.details, url);
  assert.deepEqual(opened, []);
  fs.mkdirSync(interrupted);
  fs.copyFileSync(path.join(dataDir, 'sessions.json'), path.join(interrupted, 'sessions.json'));
  workspace.cancelRun({ id, runId: entry.runId });
  await finished(id);
  assert.equal(entry.status, 'cancelled');
  assert.deepEqual(opened, []);
  workspace.sendMessage({ id, text: 'Open the guide again' });
  await until(state => state.pendingApprovals.length);
  workspace.resolveActionApproval({ id: workspace.getState().pendingApprovals[0].id, conversationId: id, decision: 'allow' });
  await finished(id);
  assert.deepEqual(opened, [url]);
  const reopened = await open(interrupted);
  assert.deepEqual(reopened.workspace.getState().pendingApprovals, []);
  assert.equal(reopened.workspace.exportData({ id }).conversation.runs[0].approvals[0].status, 'cancelled');
  assert.throws(() => reopened.workspace.resolveActionApproval({ conversationId: id, id: entry.id, decision: 'allow' }), /no longer pending/);
  await reopened.workspace.close();
  await workspace.close();
});

test('optional review uses the turn settings and shutdown cancels an in-flight reviewer', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const reviewerStarted = gate();
  let reviewSignal;
  const { workspace, finished } = await open(dataDir, async input => {
    if (input.sessionInfo.phase === 'review') {
      reviewSignal = input.signal;
      reviewerStarted.release();
      return new Promise(() => {});
    }
    return { text: await input.approveAction({ ...listAction, cwd: input.cwd }) ? 'Allowed' : 'Declined' };
  });
  const id = workspace.createConversation().activeConversationId;
  assert.throws(() => workspace.updateSettings({ id, accessMode: 'unrestricted' }), /valid access/);
  assert.throws(() => workspace.updateSettings({ id, reviewCommands: 1 }), /true or false/);
  workspace.sendMessage({ id, text: 'One', autoDelegate: false, accessMode: 'auto' });
  await finished(id);
  let run = workspace.exportData({ id }).conversation.runs.at(-1);
  assert.equal(run.approvals[0].decidedBy, 'policy');
  assert.equal(run.agents.length, 1);
  workspace.sendMessage({ id, text: 'Two', accessMode: 'full', reviewCommands: true });
  await finished(id);
  run = workspace.exportData({ id }).conversation.runs.at(-1);
  assert.equal(run.agents.length, 1);
  assert.equal(run.approvals[0].decidedBy, 'policy');
  workspace.sendMessage({ id, text: 'Three', accessMode: 'auto' });
  await reviewerStarted.promise;
  await workspace.close();
  assert.equal(reviewSignal.aborted, true);
  const savedRun = createSessionStore(dataDir).load().conversations[0].runs.at(-1);
  assert.equal(savedRun.approvals[0].status, 'cancelled');
  assert.equal(savedRun.agents.at(-1).status, 'cancelled');
  assert.equal(savedRun.status, 'cancelled');
});

test('a chosen reviewer uses its own model and reasoning while Ask still waits for the user', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const { workspace, calls, until, finished } = await open(dataDir, async input => {
    if (input.sessionInfo.phase === 'review') return { text: '{"decision":"allow","reason":"Looks routine."}' };
    const accepted = await input.approveAction({ ...listAction, cwd: input.cwd });
    return { text: accepted ? 'Ran' : 'Declined' };
  });
  const id = workspace.createConversation().activeConversationId;
  const selected = { provider: 'claude', model: 'default', reasoningMode: 'medium' };
  assert.throws(() => workspace.updateSettings({ id, safetyReviewer: { ...selected, reasoningMode: 'unsupported' } }), /reasoning/);
  workspace.updateSettings({ id, safetyReviewer: selected, reviewCommands: true });
  workspace.sendMessage({ id, text: 'Inspect the working folder', autoDelegate: false });
  await until(state => state.pendingApprovals.length);
  const review = calls.find(call => call.sessionInfo.phase === 'review');
  assert.deepEqual([review.provider, review.model, review.reasoningMode], ['claude', 'default', 'medium']);
  assert.equal(review.toolsDisabled, true);
  const [pending] = workspace.getState().pendingApprovals;
  assert.match(pending.reason, /Looks routine/);
  workspace.resolveActionApproval({ id: pending.id, conversationId: id, decision: 'deny' });
  await finished(id);
  assert.equal(workspace.exportData({ id }).conversation.messages.at(-1).text, 'Declined');
  await workspace.close();
  assert.deepEqual(createSessionStore(dataDir).load().conversations[0].settings.safetyReviewer, selected);
});

test('pins and project renames survive restart and legacy chats default to unpinned', async t => {
  const dataDir = tempDir(t);
  const { workspace } = await open(dataDir);
  const project = workspace.createProject({ name: 'Old name' }).projects[0];
  const id = workspace.createConversation({ projectId: project.id }).activeConversationId;
  const other = workspace.createConversation().activeConversationId;
  workspace.setConversationPinned({ id, pinned: true });
  workspace.renameProject({ id: project.id, name: '  New name  ' });
  workspace.createProject({ name: 'Other project' });
  assert.throws(() => workspace.renameProject({ id: project.id, name: 'OTHER PROJECT' }), /already exists/);
  assert.throws(() => workspace.setConversationPinned({ id, pinned: 'false' }), /true or false/);
  await workspace.close();
  const store = createSessionStore(dataDir);
  const legacy = store.load();
  delete legacy.conversations.find(chat => chat.id === other).pinned;
  store.save(legacy);
  const reopened = await open(dataDir);
  assert.equal(reopened.workspace.exportData({ id }).project.name, 'New name');
  assert.equal(reopened.workspace.exportData({ id }).conversation.pinned, true);
  assert.equal(reopened.workspace.exportData({ id: other }).conversation.pinned, false);
  reopened.workspace.setConversationPinned({ id, pinned: false });
  assert.equal(store.load().conversations.find(chat => chat.id === id).pinned, false);
  await reopened.workspace.close();
});

test('waiting questions are explicit, scoped to their chat and clean across streaming, persistence and forks', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const answerWorker = gate();
  const answerLead = gate();
  const { workspace, until, finished } = await open(dataDir, ({ sessionInfo, onEvent, prompt }, index) => {
    if (index <= 2) {
      assert.match(prompt, /\[\[CONVOKE_NEEDS_INPUT\]\]/);
      const question = sessionInfo.agentId === 'lead' ? 'Which project should I use?' : 'Which file should I review?';
      for (const text of ['[[CON', 'VOKE_NEEDS_INPUT]]\r', '\n', question]) onEvent({ type: 'text_delta', text });
      return { usage: { totalTokens: 4 } };
    }
    return sessionInfo.phase === 'direct' ? answerLead.promise : answerWorker.promise;
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Please check the project', lead, autoDelegate: false });
  await finished(id);
  workspace.updateSettings({ id, workers: [worker] });
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'Please review' });
  const main = workspace.exportData({ id }).conversation;
  const lane = main.agentChats[0];
  await until(() => lane.runs.at(-1).finishedAt);
  for (const chat of [main, lane]) {
    const run = chat.runs[0];
    assert.equal(run.status, 'waiting_for_input');
    assert.ok(run.finishedAt);
    assert.equal(run.usage.totalTokens, 4);
    assert.equal(run.agents[0].status, 'waiting_for_input');
    assert.equal(chat.messages[1].requiresInput, true);
    assert.equal(run.events.filter(event => event.type === 'text_delta').map(event => event.text).join(''), chat.messages[1].text);
    assert.doesNotMatch(JSON.stringify(run), /CONVOKE_NEEDS_INPUT/);
    assert.equal(run.events.at(-1).status, 'waiting_for_input');
  }
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'review.txt' });
  assert.equal(lane.runs.at(-1).status, 'running');
  assert.equal(main.runs.at(-1).status, 'waiting_for_input');
  answerWorker.release({ text: 'Review complete. Would you like a summary?' });
  await until(() => lane.runs.at(-1).finishedAt);
  assert.equal(lane.runs.at(-1).status, 'completed');
  assert.equal(lane.messages.at(-1).requiresInput, undefined);
  assert.equal(main.runs.at(-1).status, 'waiting_for_input');
  const branchId = workspace.forkConversation({ id, messageId: main.messages[1].id }).activeConversationId;
  assert.equal(workspace.exportData({ id: branchId }).conversation.messages.at(-1).requiresInput, true);
  workspace.sendMessage({ id, text: 'Use project A', workers: [] });
  assert.equal(main.runs.at(-1).status, 'running');
  answerLead.release({ text: 'Finished.' });
  await finished(id);
  assert.equal(main.runs.at(-1).status, 'completed');
  await workspace.close();
  const restored = await open(dataDir);
  assert.equal(restored.workspace.exportData({ id: branchId }).conversation.runs.at(-1).status, 'waiting_for_input');
  assert.equal(restored.workspace.exportData({ id }).conversation.runs.at(-1).status, 'completed');
  await restored.workspace.close();
});

test('worker assignments persist before dispatch and blocked reports reach the lead for resolution', { timeout: 5000 }, async t => {
  const { workspace, finished } = await open(tempDir(t), ({ sessionInfo, prompt }) => {
    if (sessionInfo.phase === 'worker') return { text: '[[CONVOKE_NEEDS_INPUT]]\nWhich trail?' };
    assert.match(prompt, /"requiresInput":true/);
    assert.match(prompt, /"text":"Which trail\?"/);
    return { text: 'I can use the north trail from your request.' };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Review the north trail', lead, workers: [worker], autoDelegate: false });
  await finished(id);
  const chat = workspace.exportData({ id }).conversation;
  const run = chat.runs[0];
  const agent = run.agents.find(item => item.id === worker.id);
  const sent = agent.events.findIndex(event => event.type === 'agent_assignment');
  assert.ok(sent >= 0);
  assert.equal(agent.events[sent + 1].type, 'provider_call_started');
  assert.equal(agent.events[sent].text, worker.instructions);
  assert.equal(agent.events[sent].agentId, worker.id);
  assert.equal(agent.events[sent].senderAgentId, 'lead');
  assert.ok(run.events.includes(agent.events[sent]));
  assert.equal(agent.status, 'completed');
  assert.equal(agent.text, 'Which trail?');
  assert.equal(run.status, 'completed');
  assert.equal(chat.messages.at(-1).requiresInput, undefined);
  await workspace.close();
});

test('the lead can use earlier dynamic worker results and selectively resume a stopped worker after reopening', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const modelCatalog = structuredClone(catalog);
  modelCatalog.find(provider => provider.id === 'claude').models[0].serviceTiers = [{ id: 'fast', label: 'Fast' }];
  const partialStarted = gate();
  const original = await open(dataDir, ({ sessionInfo, onEvent }) => {
    if (sessionInfo.phase === 'planning') return { text: JSON.stringify({ agents: [
      { ...worker, id: undefined, label: 'Field researcher', instructions: 'Check the trail map.' },
      { ...worker, id: undefined, label: 'Route checker', instructions: 'Review the west route.', reasoningMode: 'medium' },
    ] }) };
    if (sessionInfo.agentLabel === 'Field researcher') return { text: 'Trail map finding' };
    assert.equal(sessionInfo.agentLabel, 'Route checker');
    onEvent({ type: 'text_delta', text: 'Partial route finding' });
    partialStarted.release();
    return new Promise(() => {});
  }, undefined, modelCatalog);
  const id = original.workspace.createConversation().activeConversationId;
  original.workspace.sendMessage({ id, text: 'Review this expedition plan.', lead, autoDelegate: true });
  await partialStarted.promise;
  await original.until(state => state.conversations[0].runs[0].agents.some(agent =>
    agent.label === 'Field researcher' && agent.status === 'completed'));
  const stopped = original.workspace.exportData({ id }).conversation.runs[0];
  original.workspace.cancelRun({ id, runId: stopped.id });
  await original.finished(id);
  const route = stopped.agents.find(agent => agent.label === 'Route checker');
  assert.equal(route.status, 'cancelled');
  assert.equal(route.text, 'Partial route finding');
  original.workspace.updateSettings({ id, workerSpeed: { id: route.id, serviceTier: 'fast' } });
  await original.workspace.close();

  const reopened = await open(dataDir, ({ sessionInfo, prompt }) => {
    assert.match(prompt, /Earlier delegated work/);
    assert.match(prompt, /Partial route finding/);
    if (sessionInfo.phase === 'planning') {
      const available = JSON.parse(prompt.split('Previously dispatched workers available to reuse\n')[1].split('\n\n')[0]);
      assert.deepEqual(available.map(agent => agent.label), ['Field researcher', 'Route checker']);
      assert.match(prompt, /Trail map finding/);
      return { text: JSON.stringify({ agents: prompt.includes('Finish checking the west route') ? [
        { ...lead, id: route.id, label: 'Renamed checker', instructions: 'Verify the remaining west route.' },
      ] : [] }) };
    }
    if (sessionInfo.phase === 'worker') {
      assert.match(prompt, /Verify the remaining west route/);
      assert.doesNotMatch(prompt, /Trail map finding/);
      return { text: 'The remaining west route is verified.' };
    }
    assert.match(prompt, /Trail map finding/);
    return { text: 'Here is the latest expedition plan.' };
  }, undefined, modelCatalog);
  reopened.workspace.sendMessage({ id, text: 'What did you already learn?', autoDelegate: false });
  await reopened.finished(id);
  assert.deepEqual(reopened.calls.map(call => call.sessionInfo.phase), ['direct']);
  reopened.workspace.sendMessage({ id, text: 'Continue with the findings already available.', autoDelegate: true });
  await reopened.finished(id);
  assert.deepEqual(reopened.calls.map(call => call.sessionInfo.phase), ['direct', 'planning', 'direct']);
  reopened.workspace.sendMessage({ id, text: 'Finish checking the west route with the same checker.' });
  await reopened.finished(id);
  assert.deepEqual(reopened.calls.slice(3).map(call => call.sessionInfo.phase), ['planning', 'worker', 'synthesis']);
  const resumed = reopened.calls[4];
  assert.equal(resumed.sessionInfo.agentId, route.id);
  assert.equal(resumed.sessionInfo.agentLabel, route.label);
  assert.equal(resumed.provider, route.provider);
  assert.equal(resumed.model, route.model);
  assert.equal(resumed.reasoningMode, 'medium');
  assert.equal(resumed.serviceTier, 'fast');
  assert.deepEqual(reopened.workspace.exportData({ id }).conversation.settings.workers, []);
  assert.equal(reopened.workspace.exportData({ id }).conversation.runs.at(-1).status, 'completed');
  await reopened.workspace.close();
});

test('desktop requests, saved repeat turns and user approvals stay with the selected agent', { timeout: 8000 }, async t => {
  const dataDir = tempDir(t);
  const original = await open(dataDir, async input => {
    const allowed = await input.approveAction({ kind: 'computer_start', title: 'Allow Computer Use',
      details: 'Target (173, 251)', requireUser: true, autoEligible: false });
    assert.equal(allowed, true);
    input.onEvent({ type: 'computer_activity', title: 'Started Computer Use' });
    return { text: 'The pointer is at (173, 251).' };
  });
  const id = original.workspace.createConversation().activeConversationId;
  original.workspace.sendMessage({ id, text: 'Use PC Control to move to (173, 251).', lead, workers: [worker],
    reviewCommands: true, accessMode: 'auto', autoDelegate: true });
  await original.until(state => state.pendingApprovals.length > 0);
  assert.deepEqual(original.calls.map(call => call.sessionInfo.phase), ['direct']);
  original.workspace.resolveActionApproval({ conversationId: id, id: original.workspace.getState().pendingApprovals[0].id, decision: 'allow' });
  await original.finished(id);
  const run = original.workspace.exportData({ id }).conversation.runs[0];
  assert.equal(run.status, 'completed', run.error);
  assert.deepEqual(run.agents.map(agent => agent.id), ['lead']);
  // Older saved chats recorded the desktop action but did not classify the turn.
  assert.equal(run.computerUse, true);
  delete run.computerUse;
  run.approvals = [];
  const previousHelper = { ...worker, id: 'old-mouse-helper', instructions: 'Use the old private coordinates (173, 251).', role: 'worker',
    status: 'completed', text: 'Private layout from the old screen.', events: [{ type: 'provider_call_started', phase: 'worker' }] };
  run.agents.push(previousHelper);
  await original.workspace.close();

  const next = await open(dataDir, input => {
    if (input.sessionInfo.phase === 'planning') return { text: '{"agents":[]}' };
    return { text: 'Done.' };
  });
  for (const text of ['do the same thing, please', 'do it once more']) {
    next.workspace.sendMessage({ id, text });
    await next.finished(id);
  }
  next.workspace.sendMessage({ id, text: 'Review the screenshot comparison code and pixel rounding in our tests.' });
  await next.finished(id);
  assert.deepEqual(next.calls.map(call => call.sessionInfo.phase), ['direct', 'direct', 'planning', 'worker', 'synthesis']);
  assert.match(next.calls[0].prompt, /173, 251/);
  for (const call of next.calls.slice(2, 4)) assert.doesNotMatch(call.prompt, /173, 251|do the same thing|do it once more|old-mouse-helper|old screen/);
  assert.equal(next.calls[3].sessionInfo.desktopAllowed, false);
  next.workspace.sendAgentMessage({ id, agentId: previousHelper.id, text: 'Use Computer Use to inspect my screen.' });
  await next.until(state => state.conversations[0].agentChats[0].runs[0].finishedAt);
  assert.equal(next.calls.at(-1).sessionInfo.phase, 'agent_chat');
  assert.equal(next.calls.at(-1).sessionInfo.desktopAllowed, true);
  assert.doesNotMatch(next.calls.at(-1).prompt, /173, 251|old screen/);
  await next.workspace.close();
});

test('forking and editing historical main messages preserve the exact prefix, model, project and original', { timeout: 5000 }, async t => {
  const { workspace, calls, finished } = await open(tempDir(t), (_, index) => ({ text: 'Answer ' + index, usage: { totalTokens: 7 } }));
  const project = workspace.createProject({ name: 'Project' }).projects[0];
  const id = workspace.createConversation({ projectId: project.id }).activeConversationId;
  const configuration = { lead: { ...lead, reasoningMode: 'medium' }, autoDelegate: false, accessMode: 'full', reviewCommands: true };
  for (const text of ['First prompt', 'Second prompt', 'Third prompt']) {
    workspace.sendMessage({ id, text, ...configuration });
    await finished(id);
  }
  workspace.updateSettings({ id, lead: { provider: 'claude', model: 'default' } });
  const source = workspace.exportData({ id }).conversation;
  const before = structuredClone(source);
  const forkId = workspace.forkConversation({ id, messageId: source.messages[1].id }).activeConversationId;
  const fork = workspace.exportData({ id: forkId }).conversation;
  assert.deepEqual(fork.messages, before.messages.slice(0, 2));
  assert.equal(fork.projectId, project.id);
  assert.equal(fork.runs.length, 1);
  assert.ok(fork.runs[0].inherited);
  assert.equal(fork.settings.lead.reasoningMode, 'medium');
  assert.equal(fork.settings.accessMode, 'ask');
  assert.equal(fork.settings.reviewCommands, false);
  assert.equal(calls.length, 3);
  assert.throws(() => workspace.editMessage({ id, messageId: source.messages[1].id, text: 'Wrong role' }), /user message/);
  assert.equal(workspace.getState().activeConversationId, forkId);
  const editedId = workspace.editMessage({ id, messageId: source.messages[2].id, text: 'Replacement prompt' }).activeConversationId;
  await finished(editedId);
  const edited = workspace.exportData({ id: editedId }).conversation;
  assert.deepEqual(edited.messages.map(item => item.text), ['First prompt', 'Answer 1', 'Replacement prompt', 'Answer 4']);
  assert.equal(edited.runs[0].inherited, true);
  assert.ok(!edited.runs[1].inherited);
  assert.equal(calls[3].reasoningMode, 'medium');
  assert.equal(calls[3].provider, 'codex');
  assert.equal(calls[3].accessMode, 'ask');
  assert.equal(edited.settings.reviewCommands, false);
  assert.equal(calls[3].cwd, calls[1].cwd);
  assert.match(calls[3].prompt, /First prompt/);
  assert.doesNotMatch(calls[3].prompt, /Second prompt|Answer 2|Third prompt/);
  assert.deepEqual(source, before);
  await workspace.close();
});

test('worker-report forks exclude unfinished parent work and worker edits replay only earlier direct messages', { timeout: 5000 }, async t => {
  const synthesis = gate();
  const { workspace, calls, until, finished } = await open(tempDir(t), async ({ sessionInfo }) => {
    if (sessionInfo.phase === 'worker') return { text: 'Completed worker report.' };
    if (sessionInfo.phase === 'synthesis') return synthesis.promise;
    return { text: 'Worker reply ' + calls.length };
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Original assignment', lead, workers: [worker], autoDelegate: false });
  const source = workspace.exportData({ id }).conversation;
  await until(() => source.runs[0].agents.some(agent => agent.id === worker.id && agent.status === 'completed'));
  const branchId = workspace.forkConversation({ id, agentId: worker.id, runId: source.runs[0].id }).activeConversationId;
  const branch = workspace.exportData({ id: branchId }).conversation;
  assert.equal(branch.runs.length, 0);
  const lane = branch.agentChats[0];
  assert.deepEqual(lane.messages.map(message => message.text), ['Original assignment', 'Completed worker report.']);
  assert.equal(lane.runs[0].inherited, true);
  assert.equal(lane.runs[0].status, 'completed');
  assert.equal(branch.branchOf.agentId, worker.id);
  synthesis.release({ text: 'Later synthesis.' });
  await finished(id);
  for (const text of ['Earlier direct prompt', 'Direct prompt to edit', 'Future direct prompt']) {
    workspace.sendAgentMessage({ id: branchId, agentId: worker.id, text });
    await until(() => lane.runs.at(-1).finishedAt);
  }
  const before = structuredClone(branch);
  const selected = lane.messages.find(message => message.text === 'Direct prompt to edit');
  const editedId = workspace.editMessage({ id: branchId, messageId: selected.id, agentId: worker.id, text: 'Changed worker prompt' }).activeConversationId;
  const edited = workspace.exportData({ id: editedId }).conversation;
  const editedLane = edited.agentChats[0];
  await until(() => editedLane.runs.at(-1).finishedAt);
  assert.deepEqual(editedLane.messages.slice(0, 4), lane.messages.slice(0, 4));
  assert.equal(editedLane.messages[4].text, 'Changed worker prompt');
  assert.equal(editedLane.runs.filter(run => run.inherited).length, 2);
  assert.equal(edited.runs.length, 0);
  assert.match(calls.at(-1).prompt, /Completed worker report/);
  assert.doesNotMatch(calls.at(-1).prompt, /Later synthesis|Future direct prompt|Direct prompt to edit/);
  assert.equal(calls.at(-1).sessionInfo.agentId, worker.id);
  assert.deepEqual(branch, before);
  const reply = lane.messages[3];
  const partialId = workspace.forkConversation({ id: branchId, messageId: reply.id, agentId: worker.id }).activeConversationId;
  const partial = workspace.exportData({ id: partialId }).conversation.agentChats[0];
  assert.deepEqual(partial.messages, lane.messages.slice(0, 4));
  await workspace.close();
});

test('the first public text publishes immediately and later chunks still batch', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const publishedText = [];
  const chunksSent = gate();
  const complete = gate();
  let afterFirst;
  let afterSecond;
  const providers = {
    list: async () => catalog,
    async run({ onEvent }) {
      onEvent({ type: 'text_delta', text: 'First' });
      afterFirst = publishedText.at(-1);
      onEvent({ type: 'text_delta', text: ' reply' });
      afterSecond = publishedText.at(-1);
      chunksSent.release();
      await complete.promise;
      return { text: 'First reply' };
    },
  };
  const workspace = createWorkspace({ dataDir, store: createSessionStore(dataDir), providers,
    orchestrator: createOrchestrator({ providers }), publish: state => {
      publishedText.push(state.conversations[0]?.runs.at(-1)?.agents.find(agent => agent.role === 'lead')?.text);
    } });
  await workspace.refreshProviders();
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Start a response', lead, autoDelegate: false });
  try {
    await chunksSent.promise;
    assert.equal(afterFirst, 'First');
    assert.equal(afterSecond, 'First');
  } finally {
    complete.release();
    await workspace.close();
  }
});

test('phone messages use the chosen lead in text-only mode and revocation stops an active reply', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const secondStarted = gate();
  let callsMade = 0;
  const { workspace, calls } = await open(dataDir, async () => {
    if (++callsMade === 1) return { text: 'Reply from the selected lead.' };
    secondStarted.release();
    return new Promise(() => {});
  });
  const id = workspace.createConversation().activeConversationId;
  const selected = { provider: 'claude', model: 'default', reasoningMode: 'medium' };
  workspace.updateSettings({ id, accessMode: 'full', autoDelegate: true, lead: selected, workers: [worker] });
  const { conversation: chat } = workspace.exportData({ id });
  chat.messages.push({ id: 'older-prompt', role: 'user', text: 'Earlier context for the phone.' });
  assert.throws(() => workspace.sendRemoteText({ id, text: 'Keep going', active: () => false }), /Remote Control is off/);
  const { finished } = workspace.sendRemoteText({ id, text: 'Keep going from my phone', active: () => true });
  await finished;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, selected.provider);
  assert.equal(calls[0].reasoningMode, 'medium');
  assert.equal(calls[0].toolsDisabled, true);
  assert.equal(calls[0].approveAction, undefined);
  assert.equal(calls[0].cwd, path.join(dataDir, 'provider-workspace'));
  assert.match(calls[0].prompt, /Earlier context for the phone/);
  assert.equal(chat.messages.at(-2).participant.name, 'Phone');
  assert.equal(chat.messages.at(-1).text, 'Reply from the selected lead.');
  const phone = new AbortController();
  const pending = workspace.sendRemoteText({ id, text: 'One more request', active: () => true, signal: phone.signal });
  await secondStarted.promise;
  assert.throws(() => workspace.sendRemoteText({ id, text: 'Duplicate request', active: () => true }), /already running/);
  phone.abort();
  await pending.finished;
  assert.equal(chat.runs.at(-1).id, pending.runId);
  assert.equal(chat.runs.at(-1).status, 'cancelled');
  assert.equal(calls.at(-1).signal.aborted, true);
  workspace.archiveConversation({ id, archived: true });
  assert.throws(() => workspace.sendRemoteText({ id, text: 'After archive', active: () => true }), /Remote Control is off/);
  await workspace.close();
});

test('a delegated worker uses its saved speed for direct follow-ups after reopening', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const modelCatalog = structuredClone(catalog);
  modelCatalog.find(provider => provider.id === 'codex').models[0].serviceTiers = [{ id: 'priority', label: 'Fast' }];
  const delegated = { ...lead, label: 'Editor', instructions: 'Check clarity.' };
  const adapter = async ({ sessionInfo }) => ({ text: sessionInfo.phase === 'planning'
    ? JSON.stringify({ agents: [delegated] }) : 'The wording is clear.' });
  const first = await open(dataDir, adapter, undefined, modelCatalog);
  const id = first.workspace.createConversation().activeConversationId;
  first.workspace.sendMessage({ id, text: 'Review this introduction', lead, autoDelegate: true });
  await first.finished(id);
  const { id: agentId } = first.workspace.exportData({ id }).conversation.runs[0].agents.find(agent => agent.role === 'worker');
  const speed = serviceTier => ({ id, workerSpeed: { id: agentId, serviceTier } });
  assert.throws(() => first.workspace.updateSettings(speed('ultrafast')), /speed supported/);
  first.workspace.updateSettings(speed('priority'));
  await first.workspace.close();

  const { workspace, calls, until } = await open(dataDir, adapter, undefined, modelCatalog);
  assert.deepEqual(workspace.exportData({ id }).conversation.settings.workers, []);
  workspace.sendAgentMessage({ id, agentId, text: 'Please check the title too.' });
  await until(state => state.conversations.find(chat => chat.id === id).agentChats[0].runs[0].finishedAt);
  assert.equal(calls.at(-1).serviceTier, 'priority');
  workspace.updateSettings(speed(''));
  workspace.sendAgentMessage({ id, agentId, text: 'Check again at standard speed.' });
  await until(state => state.conversations.find(chat => chat.id === id).agentChats[0].runs[1].finishedAt);
  assert.equal(calls.at(-1).serviceTier, undefined);
  await workspace.close();
});

test('direct worker chats have isolated histories and retain parent work, reasoning events and archive identities', { timeout: 5000 }, async t => {
  const dataDir = tempDir(t);
  const blockMain = gate();
  const blockWorker = gate();
  const workerStarted = gate();
  let directTurns = 0;
  const { workspace, calls, finished, until } = await open(dataDir, async ({ sessionInfo, onEvent }) => {
    switch (sessionInfo.phase) {
      case 'planning': return { text: JSON.stringify({ title: 'Trail condition review', agents: [{ ...worker, id: undefined }] }) };
      case 'worker': return { text: 'The north trail is clear.' };
      case 'synthesis': return { text: 'Trail survey complete.' };
      case 'direct': return blockMain.promise;
      case 'agent_chat':
        if (++directTurns === 1) {
          onEvent({ type: 'reasoning_status', status: 'started' });
          onEvent({ type: 'reasoning_delta', text: 'Checking ' });
          onEvent({ type: 'reasoning_delta', text: 'the trail.' });
          onEvent({ type: 'text_delta', text: 'North trail.' });
          workerStarted.release();
          await blockWorker.promise;
          return { text: 'North trail.' };
        }
        return { text: 'Follow-up response.' };
      default: throw new Error('Unexpected provider call');
    }
  });
  const id = workspace.createConversation().activeConversationId;
  const chat = workspace.exportData({ id }).conversation;
  workspace.sendMessage({ id, text: 'Please report trail conditions', lead, autoDelegate: true });
  await finished(id);
  assert.equal(chat.title, 'Trail condition review');
  const agentId = chat.runs[0].agents.find(agent => agent.role === 'worker').id;
  assert.throws(() => workspace.sendAgentMessage({ id, agentId: 'unknown', text: 'Hello' }), /could not be found/);
  workspace.sendMessage({ id, text: 'Unrelated pending task', lead, autoDelegate: false });
  workspace.sendAgentMessage({ id, agentId, text: 'Which trail?' });
  await workerStarted.promise;
  const lane = chat.agentChats[0];
  assert.equal(lane.runs[0].status, 'running');
  assert.equal(chat.runs[1].status, 'running');
  assert.throws(() => workspace.sendAgentMessage({ id, agentId, text: 'Duplicate' }), /running turn/);
  const call = calls.find(item => item.sessionInfo.phase === 'agent_chat');
  assert.equal(call.provider, worker.provider);
  assert.equal(call.sessionInfo.conversationId, id);
  assert.equal(call.sessionInfo.agentId, agentId);
  assert.equal(call.sessionInfo.runId, lane.runs[0].id);
  assert.match(call.prompt, /The north trail is clear/);
  assert.match(call.prompt, /Check clarity/);
  assert.doesNotMatch(call.prompt, /Unrelated pending task/);
  workspace.cancelRun({ id, runId: chat.runs[1].id });
  await finished(id);
  assert.equal(chat.runs[1].status, 'cancelled');
  assert.equal(call.signal.aborted, false);
  blockWorker.release();
  await until(() => lane.runs[0].finishedAt);
  const run = lane.runs[0];
  assert.deepEqual(run.events.filter(event => event.type === 'reasoning_delta').map(event => event.text), ['Checking the trail.']);
  assert.equal(run.agents[0].text, 'North trail.');
  assert.equal(run.agents[0].id, agentId);
  assert.deepEqual(lane.messages.map(item => item.text), ['Which trail?', 'North trail.']);
  assert.equal(chat.messages.length, 3);
  workspace.sendAgentMessage({ id, agentId, text: 'Give a detail.' });
  await until(() => lane.runs[1]?.finishedAt);
  assert.match(calls.at(-1).prompt, /Which trail\?/);
  assert.match(calls.at(-1).prompt, /North trail\./);
  assert.equal(calls.filter(item => item.sessionInfo.agentId === agentId && item.sessionInfo.phase === 'agent_chat').length, 2);
  await workspace.close();
  const reopened = await open(dataDir);
  assert.deepEqual(reopened.workspace.exportData({ id }).conversation.agentChats, JSON.parse(JSON.stringify(chat.agentChats)));
  await reopened.workspace.close();
});

test('agent turns cancel individually and recover from an interrupted checkpoint', { timeout: 5000 }, async t => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  const checkpointDir = path.join(root, 'checkpoint');
  const { workspace, calls, until } = await open(dataDir, ({ onEvent }) => {
    onEvent({ type: 'text_delta', text: 'Partial' });
    return new Promise(() => {});
  });
  const id = workspace.createConversation().activeConversationId;
  const other = { ...worker, id: 'second-worker' };
  workspace.updateSettings({ id, workers: [worker, other] });
  workspace.sendAgentMessage({ id, agentId: worker.id, text: 'First request' });
  workspace.sendAgentMessage({ id, agentId: other.id, text: 'Second request' });
  const chat = workspace.exportData({ id }).conversation;
  await until(() => chat.agentChats.every(lane => lane.runs[0].agents[0]?.text === 'Partial'));
  const first = chat.agentChats[0].runs[0];
  workspace.cancelRun({ id, runId: first.id });
  await until(() => first.finishedAt);
  assert.equal(first.status, 'cancelled');
  assert.equal(calls[1].signal.aborted, false);
  fs.mkdirSync(checkpointDir);
  fs.copyFileSync(path.join(dataDir, 'sessions.json'), path.join(checkpointDir, 'sessions.json'));
  await workspace.close();
  for (const dir of [dataDir, checkpointDir]) {
    const reopened = await open(dir);
    const restored = reopened.workspace.exportData({ id }).conversation;
    assert.equal(restored.runs.length, 0);
    assert.equal(restored.messages.length, 0);
    assert.deepEqual(restored.agentChats.map(lane => lane.runs[0].status), ['cancelled', 'cancelled']);
    assert.deepEqual(restored.agentChats.map(lane => lane.runs[0].agents[0].text), ['Partial', 'Partial']);
    await reopened.workspace.close();
  }
});

test('automatic titles use a short fallback and preserve a manual rename while the planner runs', { timeout: 5000 }, async t => {
  const planning = gate();
  const { workspace, finished } = await open(tempDir(t), (_, index) =>
    index === 1 ? planning.promise : { text: 'A response' });
  const id = workspace.createConversation().activeConversationId;
  const chat = workspace.exportData({ id }).conversation;
  workspace.sendMessage({ id, text: 'Could you please summarize the trail maps?', lead, autoDelegate: true });
  assert.equal(chat.title, 'Summarize the trail maps');
  workspace.renameConversation({ id, title: 'Custom title' });
  planning.release({ text: '{"title":"Suggested title","agents":[]}' });
  await finished(id);
  assert.equal(chat.title, 'Custom title');
  await workspace.close();
});

test('projects, moved conversations, stream events and call-level usage survive export and reopening', { timeout: 5000 }, async t => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'Data');
  const folder = fs.mkdirSync(path.join(root, 'Linked Project'), { recursive: true });
  const { workspace, calls, finished } = await open(dataDir, ({ onEvent }, index) => {
    if (index === 1) return { text: '{"agents":[]}', usage: { totalTokens: 3 } };
    if (index === 2) {
      onEvent({ type: 'activity', text: 'Reviewing' });
      for (const text of ['Clear', ' wording']) onEvent({ type: 'text_delta', text });
      return { text: 'Clear wording', usage: { totalTokens: 5, cachedInputTokens: 3 } };
    }
    onEvent({ type: 'text_delta', text: 'Ready' });
    return { text: 'Ready', usage: { totalTokens: 7, reportedCostUsd: 0.15 } };
  });
  const project = workspace.createProject({ name: 'Editing', folder }).projects[0];
  const id = workspace.createConversation().activeConversationId;
  workspace.renameConversation({ id, title: 'Editorial review' });
  workspace.moveConversation({ id, projectId: project.id });
  workspace.sendMessage({ id, text: 'Review the draft', lead, workers: [worker], autoDelegate: true });
  await finished(id);
  assert.deepEqual(calls.map(call => call.provider), ['codex', 'claude', 'codex']);
  assert.equal(calls.every(call => call.cwd === fs.realpathSync.native(folder)), true);
  const exported = JSON.parse(JSON.stringify(workspace.exportData({ id })));
  assert.equal(exported.project.name, 'Editing');
  assert.equal(exported.conversation.title, 'Editorial review');
  assert.deepEqual(exported.conversation.messages.map(message => [message.role, message.text]), [
    ['user', 'Review the draft'], ['assistant', 'Ready'],
  ]);
  const run = exported.conversation.runs[0];
  assert.equal(run.status, 'completed');
  assert.equal(run.events.at(-1).type, 'run_finished');
  assert.equal(run.usage.totalTokens, 15);
  const finishes = run.events.filter(event => event.type === 'provider_call_finished');
  assert.deepEqual(finishes.map(event => [event.agentId, event.phase, event.usage.totalTokens]), [
    ['lead', 'planning', 3], ['editor', 'worker', 5], ['lead', 'synthesis', 7],
  ]);
  assert.equal(new Set(finishes.map(event => event.callId)).size, 3);
  for (const event of finishes) {
    assert.ok(run.events.some(start => start.type === 'provider_call_started' && start.callId === event.callId));
    assert.ok(run.agents.find(agent => agent.id === event.agentId).events.some(item => item.callId === event.callId));
  }
  const editor = run.agents.find(agent => agent.id === 'editor');
  assert.equal(editor.text, 'Clear wording');
  assert.equal(editor.events.filter(event => event.type === 'text_delta').map(event => event.text).join(''), editor.text);
  assert.equal(editor.events.find(event => event.type === 'activity').phase, 'worker');
  assert.deepEqual(fs.readdirSync(folder), []);
  await workspace.close();
  const reopened = await open(dataDir);
  assert.equal(reopened.workspace.getState().activeConversationId, id);
  assert.deepEqual(JSON.parse(JSON.stringify(reopened.workspace.exportData({ id }))), exported);
  reopened.workspace.moveConversation({ id, projectId: null });
  assert.equal(reopened.workspace.exportData({ id }).project, null);
  assert.equal(reopened.workspace.exportData({ id }).conversation.runs[0].id, run.id);
  assert.equal(reopened.calls.length, 0);
  await reopened.workspace.close();
});

test('conversations can run independently and a second send in the same conversation is rejected', { timeout: 5000 }, async t => {
  const started = gate();
  const finishSecond = gate();
  const { workspace, finished, calls } = await open(tempDir(t), async (input, index) => {
    if (index === 1) {
      input.onEvent({ type: 'text_delta', text: 'Partial first answer' });
      return new Promise(() => {});
    }
    if (index === 2) {
      started.release();
      await finishSecond.promise;
      return { text: 'Second answer' };
    }
    return { text: 'Follow-up answer' };
  });
  const first = workspace.createConversation().activeConversationId;
  const second = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id: first, text: 'First question', lead, autoDelegate: false });
  assert.throws(() => workspace.sendMessage({ id: first, text: 'Duplicate' }), /already has a running turn/);
  workspace.sendMessage({ id: second, text: 'Second question', lead, autoDelegate: false });
  await started.promise;
  const firstChat = workspace.exportData({ id: first }).conversation;
  const secondChat = workspace.exportData({ id: second }).conversation;
  assert.equal(firstChat.runs[0].status, 'running');
  assert.equal(secondChat.runs[0].status, 'running');
  assert.notEqual(calls[0].cwd, calls[1].cwd);
  workspace.cancelRun({ id: first, runId: firstChat.runs[0].id });
  await finished(first);
  assert.equal(firstChat.runs[0].status, 'cancelled');
  assert.equal(firstChat.runs[0].agents[0].text, 'Partial first answer');
  assert.deepEqual(firstChat.messages.map(message => message.text), ['First question']);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[1].signal.aborted, false);
  finishSecond.release();
  await finished(second);
  workspace.sendMessage({ id: second, text: 'Follow-up' });
  await finished(second);
  assert.match(calls[2].prompt, /Second question/);
  assert.match(calls[2].prompt, /Second answer/);
  assert.doesNotMatch(calls[2].prompt, /First question/);
  assert.equal(secondChat.messages.at(-1).text, 'Follow-up answer');
  await workspace.close();
});

test('graceful quit and restart from an interrupted checkpoint preserve partial outputs', { timeout: 5000 }, async t => {
  const root = tempDir(t);
  const original = path.join(root, 'original');
  const interrupted = path.join(root, 'interrupted');
  const synthesis = gate();
  const { workspace } = await open(original, ({ onEvent }, index) => {
    if (index === 1) return { text: 'Worker evidence', usage: { totalTokens: 13 } };
    onEvent({ type: 'text_delta', text: 'Partial synthesis' });
    synthesis.release();
    return new Promise(() => {});
  });
  const id = workspace.createConversation().activeConversationId;
  workspace.sendMessage({ id, text: 'Review', lead, workers: [worker], autoDelegate: false });
  await synthesis.promise;
  // Persist an ordinary in-progress snapshot, as would be left by an abrupt process exit.
  workspace.selectConversation({ id });
  fs.mkdirSync(interrupted);
  fs.copyFileSync(path.join(original, 'sessions.json'), path.join(interrupted, 'sessions.json'));
  await workspace.close();
  assert.throws(() => workspace.sendMessage({ id, text: 'Late' }), /closing/);
  for (const dir of [original, interrupted]) {
    const reopened = await open(dir);
    const run = reopened.workspace.exportData({ id }).conversation.runs[0];
    assert.equal(run.status, 'cancelled');
    assert.ok(run.finishedAt);
    assert.equal(run.agents.find(agent => agent.id === 'editor').status, 'completed');
    const leadAgent = run.agents.find(agent => agent.id === 'lead');
    assert.equal(leadAgent.status, 'cancelled');
    assert.equal(leadAgent.text, 'Partial synthesis');
    assert.equal(run.usage.totalTokens, 13);
    assert.equal(run.events.filter(event => event.type === 'run_finished').length, 1);
    assert.equal(reopened.calls.length, 0);
    await reopened.workspace.close();
  }
});

test('quota windows publish before slow providers finish and retain the last valid reading on timeout', async t => {
  const dataDir = tempDir(t);
  const gateSlowProvider = gate();
  const received = gate();
  const ready = { id:'codex', status:'ready', windows:[{ label:'5h', remainingPercent:42 }] };
  const timeout = { id:'codex', status:'unavailable', windows:[], timedOut:true };
  const claude = { id:'claude', status:'ready', windows:[] };
  let nextRow = ready;
  const workspace = createWorkspace({
    dataDir, store:createSessionStore(dataDir),
    providers:{ usage: async ({onProvider}) => {
      onProvider(nextRow);
      await gateSlowProvider.promise;
      onProvider(claude);
      return [nextRow,claude];
    }},
    publish:state => {
      if (state.providerUsage.some(row => row.id === ready.id && row.status === 'ready')) received.release();
    }
  });
  const complete = workspace.refreshUsage();
  await received.promise;
  assert.deepEqual(workspace.getState().providerUsage.find(row => row.id === ready.id),ready);
  assert.equal(workspace.getState().providerUsage.find(row => row.id === claude.id).status,'checking');
  gateSlowProvider.release();
  await complete;
  nextRow = timeout;
  const stale = (await workspace.refreshUsage()).providerUsage[0];
  assert.equal(stale.status,'stale');
  assert.deepEqual(stale.windows,ready.windows);
  nextRow = {id:'codex', status:'sign_in', windows:[]};
  assert.deepEqual((await workspace.refreshUsage()).providerUsage[0],nextRow);
  await workspace.close();
});
