'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { createPhoneGit } = require('./phone-git');

function fixture(t, request) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-git-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'workspace');
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  const write = (name, text) => fs.writeFileSync(path.join(cwd, name), text);
  fs.mkdirSync(path.join(cwd, 'src'));
  write('src/a file.txt', 'before\n');
  write('.gitignore', 'ignore.txt\n');
  git('add', '.');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'first');
  const api = createPhoneGit({ request });
  const run = (action, input, working = cwd) => api.run({ clientID: 'mock', cwd: working, action, input });
  return { run, git, write, cwd, dir };
}

test('only regular repository files are previewed, ignoring hidden secrets, junctions, ignored and large files', async t => {
  const { run, cwd, write, dir } = fixture(t);
  write('ignore.txt', 'ignored');
  write('.env.local', 'fake');
  write('src/untracked.txt', 'hello');
  write('src/large.txt', 'x'.repeat(204800));
  fs.mkdirSync(path.join(dir, 'outside'));
  fs.writeFileSync(path.join(dir, 'outside', 'private'), 'secret');
  fs.symlinkSync(path.join(dir, 'outside'), path.join(cwd, 'link'), 'junction');
  const root = await run('tree');
  assert.ok(root.rows.some(row => row.path === 'src' && row.directory));
  assert.equal(root.rows.some(row => ['.env.local', 'ignore.txt', '.git'].includes(row.path)), false);
  assert.equal((await run('tree', { path: 'src' })).rows.length, 3);
  assert.equal((await run('read', { path: 'src/untracked.txt' })).text, 'hello');
  for (const name of ['ignore.txt', 'src/large.txt', '../outside/private', '.git/config', '.env.local', 'link/private',
    ':device', 'C:\\windows', '/tmp/another-project', 'src\\a file.txt']) {
    const result = await run('read', { path: name });
    assert.ok(result.error, name);
    assert.ok(!JSON.stringify(result).includes(dir));
  }
  assert.ok((await run('exec')).error);
});

test('reviewed patches and staged changes must still match at confirmation, no other folder writes', async t => {
  const { run, git, write, cwd } = fixture(t);
  const file = 'src/a file.txt';
  const input = { path: file, staged: false };
  write(file, 'after\n');
  const repo = await run('status');
  assert.equal(repo.branch, 'main');
  assert.equal(repo.files.length, 1);
  const patch = await run('patch', input);
  assert.match(patch.text, /\+after/);
  const edit = { ...input, proof: patch.proof, version: repo.version };
  assert.ok((await run('stage', edit)).error);
  write(file, 'different\n');
  assert.ok((await run('stage', { ...edit, confirm: true })).error);
  write(file, 'after\n');
  assert.equal((await run('stage', { ...edit, confirm: true })).success, true);
  const staged = await run('status');
  assert.equal(staged.files[0].index, 'M');
  const stagedPatch = await run('patch', { path: file, staged: true });
  assert.equal((await run('unstage', { path: file, proof: stagedPatch.proof, confirm: true, version: staged.version })).success, true);
  assert.ok((await run('commit', { confirm: true, version: staged.version, body: 'old' })).error);
  assert.equal((await run('status', {}, path.join(cwd, 'src'))).writable, false);
  git('add', file);
  assert.equal((await run('commit', { confirm: true, version: (await run('status')).version, body: 'new' })).success, true);
  assert.equal(git('log', '-1', '--format=%s').trim(), 'new');
});

test('phone commits neither run nor skip project checks in a custom hooks directory', async t => {
  const { run, git, write } = fixture(t);
  write('src/pre-commit', '#!/bin/sh\nexit 1\n');
  write('src/a file.txt', 'after\n');
  git('add', 'src/a file.txt');
  git('config', 'core.hooksPath', 'src');
  const input = { confirm: true, version: (await run('status')).version, body: 'attempt' };
  assert.match((await run('commit', input)).error, /local Git hooks/);
  assert.equal(git('log', '-1', '--format=%s').trim(), 'first');
});

test('new branches, switching and fast-forward only integration require clean reviewed branch state', async t => {
  const { run, git, write } = fixture(t);
  const change = async (action, branch) => run(action, { version: (await run('status')).version, confirm: true, branch });
  assert.ok((await change('create', '--invalid')).error);
  assert.equal((await change('create', 'feature/one')).success, true);
  write('next.txt', 'next');
  assert.ok((await change('switch', 'main')).error);
  git('add', '.');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'feature');
  assert.equal((await change('switch', 'main')).success, true);
  assert.equal((await change('integrate', 'feature/one')).success, true);
  assert.equal(git('log', '-1', '--format=%s').trim(), 'feature');
  assert.ok((await change('push', 'main')).error);
});

test('GitHub review and merge pin the origin, PR, reviewed head and base. No real network requests.', async t => {
  const sha = 'c'.repeat(40);
  const pr = { number: 3, title: 'sample', state: 'open', user: { login: 'alice' }, head: { ref: 'feat', sha },
    base: { ref: 'main' }, changed_files: 1 };
  const sent = [];
  const { run, git } = fixture(t, async (url, method, body) => {
    assert.ok(url.startsWith('/repos/example/review/pulls'));
    if (method) { sent.push({ method, body }); return { id: 8, merged: true }; }
    if (url.includes('/files?')) return [{ filename: 'test', additions: 2, deletions: 1, patch: '@@ x' }];
    return url.endsWith('/3') ? pr : [pr];
  });
  git('remote', 'add', 'origin', 'https://github.com/example/review.git');
  const repo = await run('status');
  const query = { repository: repo.repository, version: repo.version, number: 3, sha, base: 'main' };
  assert.equal((await run('pulls', query)).pulls[0].number, 3);
  assert.equal((await run('pullFiles', query)).rows[0].added, 2);
  assert.ok((await run('mergePull', query)).error);
  const confirmed = { ...query, confirm: true };
  assert.ok((await run('requestChanges', confirmed)).error);
  assert.ok((await run('approve', { ...confirmed, sha: 'a'.repeat(40) })).error);
  assert.ok((await run('approve', { ...confirmed, repository: 'different/review' })).error);
  assert.equal(sent.length, 0);
  assert.equal((await run('approve', confirmed)).success, true);
  assert.equal((await run('requestChanges', { ...confirmed, body: 'Add a test' })).success, true);
  assert.equal((await run('mergePull', confirmed)).success, true);
  assert.equal(sent[0].body.commit_id, sha);
  assert.equal(sent[1].body.event, 'REQUEST_CHANGES');
  assert.deepEqual(sent[2], { method: 'PUT', body: { sha, merge_method: 'merge' } });
});

test('revocation between a GitHub read and review suppresses the write', async t => {
  const { cwd, git, run } = fixture(t);
  git('remote', 'add', 'origin', 'https://github.com/example/test.git');
  const repo = await run('status');
  const controller = new AbortController();
  const sha = 'd'.repeat(40);
  let calls = 0;
  const service = createPhoneGit({ request: async () => {
    calls++;
    controller.abort();
    return { state: 'open', head: { sha }, base: { ref: 'main' } };
  } });
  const result = await service.run({ cwd, action: 'approve', signal: controller.signal,
    input: { version: repo.version, repository: repo.repository, number: 1, base: 'main', sha, confirm: true } });
  assert.ok(result.error);
  assert.equal(calls, 1);
});

test('incoming updates use a reviewed tracking SHA and reject stale confirmations without network access', async t => {
  const { run, git, write } = fixture(t);
  git('remote', 'add', 'origin', 'https://github.com/example/test.git');
  git('switch', '-qc', 'incoming');
  write('src/changed', 'incoming content\n');
  git('add', '.');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'incoming');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('switch', '-q', 'main');
  const state = await run('status');
  assert.notEqual(state.head, state.remoteHead);
  const review = await run('incoming', { version: state.version });
  assert.match(review.text, /\+incoming content/);
  const input = { version: state.version, confirm: true, proof: review.proof };
  assert.ok((await run('update', { ...input, proof: 'wrong' })).error);
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.ok((await run('update', input)).error);
  git('update-ref', 'refs/remotes/origin/main', 'incoming');
  assert.equal((await run('update', input)).success, true);
  assert.equal(git('rev-parse', 'HEAD').trim(), state.remoteHead);
});
