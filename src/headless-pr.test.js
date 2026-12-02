'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { publishReportPullRequest } = require('./headless-pr');

const api = 'https://api.github.com/repos/example/project';
const parent = 'a'.repeat(40);
const baseTree = 'b'.repeat(40);
const newTree = 'c'.repeat(40);
const commit = 'd'.repeat(40);
const markdown = '# Summary\r\n\r\nВисновок ✅\r\n';

function repository(t, remote = 'https://github.com/example/project.git') {
  const temporary = fs.realpathSync(os.tmpdir());
  const cwd = fs.mkdtempSync(path.join(temporary, 'convoke-headless-pr-'));
  assert.equal(path.dirname(fs.realpathSync(cwd)), temporary);
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '--quiet', '--initial-branch=local', '--template=');
  git('remote', 'add', 'origin', remote);
  return { cwd, git };
}

function github(respond = () => null) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const route = url.slice(api.length);
    calls.push({ url, route, method: init.method, redirect: init.redirect, headers: init.headers,
      body: init.body && JSON.parse(init.body) });
    const overridden = respond(route);
    if (overridden) return overridden;
    if (route === '') return Response.json({ default_branch: 'main' });
    if (route.startsWith('/branches/')) return Response.json({ commit: { sha: parent, commit: { tree: { sha: baseTree } } } });
    if (route === '/git/trees') return Response.json({ sha: newTree }, { status: 201 });
    if (route === '/git/commits') return Response.json({ sha: commit }, { status: 201 });
    if (route === '/git/refs') return Response.json({}, { status: 201 });
    if (route === '/pulls') return Response.json({ number: 42 }, { status: 201 });
    return Response.json({}, { status: 404 });
  };
  return { calls, fetchImpl };
}

test('publishes exactly the report on the remote base and preserves a dirty local checkout', async t => {
  const { cwd, git } = repository(t);
  fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'base');
  git('add', '.');
  git('-c', 'user.name=Convoke Test', '-c', 'user.email=convoke@example.invalid', 'commit', '-qm', 'Local commit');
  fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'staged edit');
  git('add', 'tracked.txt');
  fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'unstaged edit');
  fs.mkdirSync(path.join(cwd, 'nested'));
  fs.writeFileSync(path.join(cwd, 'nested', 'untracked.md'), 'untracked workspace content');
  const localState = () => ({
    branch: git('symbolic-ref', 'HEAD'), refs: git('show-ref'), status: git('status', '--short'),
    index: fs.readFileSync(path.join(cwd, '.git', 'index')),
    tracked: fs.readFileSync(path.join(cwd, 'tracked.txt'), 'utf8'),
    untracked: fs.readFileSync(path.join(cwd, 'nested', 'untracked.md'), 'utf8'),
  });
  const original = localState();
  const { calls, fetchImpl } = github();

  const result = await publishReportPullRequest({ cwd: path.join(cwd, 'nested'), markdown },
    { env: { GH_TOKEN: 'preferred', GITHUB_TOKEN: 'alternate' }, fetchImpl });

  assert.match(result.branch, /^codex\/convoke-[0-9a-f-]{36}$/);
  assert.equal(result.path, `convoke-report-${result.branch.split('convoke-')[1]}.md`);
  assert.deepEqual(result, { url: 'https://github.com/example/project/pull/42', number: 42,
    branch: result.branch, base: 'main', path: result.path });
  assert.deepEqual(calls.map(call => `${call.method} ${call.route}`), [
    'GET ', 'GET /branches/main', 'POST /git/trees', 'POST /git/commits', 'POST /git/refs', 'POST /pulls',
  ]);
  for (const call of calls) {
    assert.equal(call.url, api + call.route);
    assert.equal(call.redirect, 'error');
    assert.equal(call.headers.Authorization, 'Bearer preferred');
  }
  assert.deepEqual(calls[2].body, {
    base_tree: baseTree, tree: [{ path: result.path, mode: '100644', type: 'blob', content: markdown }],
  });
  assert.deepEqual(calls[3].body, { message: 'Add Convoke run report', parents: [parent], tree: newTree });
  assert.deepEqual(calls[4].body, { ref: `refs/heads/${result.branch}`, sha: commit });
  assert.deepEqual(calls[5].body, { title: 'Add Convoke run report',
    body: `Convoke generated the report in \`${result.path}\`.`, head: result.branch, base: 'main' });
  assert.deepEqual(localState(), original);
});

test('supports an explicit base and SSH remote, with a distinct branch each time', async t => {
  const { cwd, git } = repository(t);
  git('remote', 'add', 'upstream', 'git@github.com:example/project.git');
  const { calls, fetchImpl } = github();
  const args = { cwd, markdown, remote: 'upstream', base: 'release/v1.2' };
  const options = { env: { GITHUB_TOKEN: 'actions-token' }, fetchImpl };
  const first = await publishReportPullRequest(args, options);
  const second = await publishReportPullRequest(args, options);
  assert.equal(calls[0].url, `${api}/branches/release%2Fv1.2`);
  assert.equal(calls[0].headers.Authorization, 'Bearer actions-token');
  assert.equal(calls[4].body.base, args.base);
  assert.notEqual(first.branch, second.branch);
  assert.notEqual(first.path, second.path);
});

test('rejects unsupported or conflicting destinations without sending credentials', async t => {
  const { cwd, git } = repository(t);
  const { calls, fetchImpl } = github();
  const options = { env: { GH_TOKEN: 'token' }, fetchImpl };
  for (const url of ['https://github.com.evil.invalid/example/project', 'http://github.com/example/project',
    'https://embedded-secret@github.com/example/project', 'https://github.com/example/project?x=1',
    'https://github.com/../project', 'file:///tmp/project']) {
    git('remote', 'set-url', 'origin', url);
    await assert.rejects(publishReportPullRequest({ cwd, markdown }, options), error => {
      assert.match(error.message, /requires a single GitHub.com/);
      assert.doesNotMatch(error.message, /embedded-secret/);
      return true;
    });
  }
  git('remote', 'set-url', 'origin', 'https://github.com/example/project');
  git('remote', 'set-url', '--add', 'origin', 'https://github.com/other/project');
  await assert.rejects(publishReportPullRequest({ cwd, markdown }, options), /requires a single GitHub.com/);
  assert.equal(calls.length, 0);
});

test('rejects a missing token or invalid explicit base before contacting GitHub', async t => {
  const { cwd } = repository(t);
  const { calls, fetchImpl } = github();
  await assert.rejects(publishReportPullRequest({ cwd, markdown }, { env: {}, fetchImpl }), /Set GH_TOKEN or GITHUB_TOKEN/);
  await assert.rejects(publishReportPullRequest({ cwd, markdown, base: '../../not-a-branch' },
    { env: { GH_TOKEN: 'token' }, fetchImpl }), /valid base branch/);
  assert.equal(calls.length, 0);
});

test('stops before publishing a branch when creating the report fails', async t => {
  const { cwd } = repository(t);
  const { calls, fetchImpl } = github(route => route === '/git/trees'
    ? Response.json({ message: 'private error with token' }, { status: 403 }) : null);
  await assert.rejects(publishReportPullRequest({ cwd, markdown }, { env: { GH_TOKEN: 'token' }, fetchImpl }),
    /GitHub returned HTTP 403 while trying to create the report tree/);
  assert.deepEqual(calls.map(call => call.route), ['', '/branches/main', '/git/trees']);
});

test('reports the published branch when GitHub refuses to open the PR', async t => {
  const { cwd } = repository(t);
  const { calls, fetchImpl } = github(route => route === '/pulls'
    ? Response.json({ message: 'private error with token' }, { status: 422 }) : null);
  await assert.rejects(publishReportPullRequest({ cwd, markdown }, { env: { GH_TOKEN: 'token' }, fetchImpl }), error => {
    assert.ok(calls[4].body.ref.endsWith(calls[5].body.head));
    assert.ok(error.message.includes(`Branch ${calls[5].body.head} was published`));
    assert.match(error.message, /GitHub returned HTTP 422/);
    assert.doesNotMatch(error.message, /private error/);
    return true;
  });
});
