'use strict';

// Callers authenticate the phone and choose the shared workspace. Neither a working
// directory, Git arguments, host nor a credential can be supplied by the phone.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const workbench = require('./workbench/git');
const files = fs.promises;
const windows = process.platform === 'win32';
const maxFile = 192 * 1024;
const maxRows = 320;
const writes = new Set(['stage', 'unstage', 'commit', 'create', 'switch', 'push', 'fetch', 'update', 'integrate', 'approve', 'requestChanges', 'mergePull']);
const supported = new Set(['status', 'tree', 'read', 'patch', 'incoming', 'pulls', 'pullFiles', ...writes]);
class Issue extends Error {}
function requireThat(ok, message = 'Refresh the repository and review the latest changes.') {
  if (!ok) throw new Issue(message);
}
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function executable(name) {
  const folders = [process.env.ProgramFiles && path.join(process.env.ProgramFiles, name === 'git' ? 'Git/cmd' : 'GitHub CLI'),
    ...(process.env.PATH || '').split(path.delimiter)];
  for (const folder of folders) {
    if (!folder || !path.isAbsolute(folder)) continue;
    const file = path.join(folder, name + (windows ? '.exe' : ''));
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  }
  throw new Issue(name === 'gh' ? 'Sign in with GitHub CLI or set a GitHub token on the desktop.' : 'Install Git on the computer.');
}

function command(name, cwd, argv, input, signal) {
  signal?.throwIfAborted();
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:GIT_|GH_HOST|GH_REPO)/i.test(k)));
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GCM_INTERACTIVE: 'never',
    GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', LC_ALL: 'C' });
  return new Promise((resolve, reject) => {
    const child = execFile(executable(name), argv, {
      cwd, env, signal, timeout: 20000, maxBuffer: 5 * 1024 * 1024, windowsHide: true,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function git(cwd, args, signal) {
  return command('git', cwd, ['--no-pager', '--literal-pathspecs',
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + (windows ? 'NUL' : '/dev/null'),
    '-c', 'submodule.recurse=false', '-c', 'push.followTags=false',
    '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always',
    ...args], undefined, signal);
}

function allowed(file) {
  return typeof file === 'string' && file.length > 0 && file.length <= 1500 &&
    !/[\\:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(file) &&
    file.split('/').every(part => part && !/[. ]$/.test(part) &&
      !/^(?:\.git|\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|\.npmrc|\.netrc|id_rsa|id_ed25519|.*\.(?:pem|p12|pfx|key))$/i.test(part));
}

// Reject symlinks, junctions, traversal, NTFS data streams, devices and aliases.
// A deleted path can still have a Git diff.
async function resolveFile(cwd, file, allowDeleted = false) {
  requireThat(allowed(file), 'Choose a workspace file.');
  let current = cwd;
  const parts = file.split('/');
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = await files.lstat(current).catch(error => {
      if (error.code === 'ENOENT' && allowDeleted) return null;
      throw error;
    });
    if (!stat) return null;
    requireThat(!stat.isSymbolicLink() && (i + 1 < parts.length ? stat.isDirectory() : stat.isFile()));
    requireThat(path.relative(current, await files.realpath(current)) === '');
    if (i + 1 === parts.length) return { current, stat };
  }
}

async function readText(cwd, name) {
  const { current, stat } = await resolveFile(cwd, name);
  requireThat(stat.size <= maxFile, 'Open files over 192 KB on the desktop.');
  const handle = await files.open(current, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const before = await handle.stat();
    requireThat(before.isFile() && before.ino === stat.ino && before.size <= maxFile &&
      path.relative(current, await files.realpath(current)) === '');
    const bytes = Buffer.alloc(maxFile + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const slice = bytes.subarray(0, bytesRead);
    requireThat(bytesRead <= maxFile && !slice.includes(0), 'This file cannot be previewed as text.');
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(slice) };
  } finally {
    await handle.close();
  }
}

async function browse(cwd, action, input) {
  const folder = input.path ?? '';
  const names = (await git(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.']))
    .split('\0').filter(allowed);
  if (action === 'read') {
    requireThat(names.includes(folder));
    return readText(cwd, folder);
  }
  requireThat(folder === '' || allowed(folder));
  const prefix = folder ? folder + '/' : '';
  const items = new Map();
  for (const file of names) {
    if (!file.startsWith(prefix)) continue;
    const rest = file.slice(prefix.length);
    const name = rest.split('/')[0];
    if (!name) continue;
    items.set(name, { path: prefix + name, directory: rest.includes('/') });
  }
  const offset = input.offset ?? 0;
  requireThat(Number.isSafeInteger(offset) && offset >= 0);
  const rows = Array.from(items.values()).sort((a, b) => Number(b.directory) - Number(a.directory) || a.path.localeCompare(b.path));
  return { rows: rows.slice(offset, offset + maxRows), more: rows.length > offset + maxRows };
}

async function repository(cwd) {
  const status = await workbench.status(cwd);
  requireThat(status.isRepo, 'Open a chat linked to a Git repository.');
  const local = status.branches.filter(b => !b.remote);
  const head = local.find(b => b.current)?.commit;
  const remoteHead = status.branches.find(b => b.remote && b.name === 'origin/' + status.branch)?.commit;
  const changes = status.files.filter(f => allowed(f.path) && (!f.originalPath || allowed(f.originalPath)));
  const clipped = changes.length !== status.files.length || status.truncated || changes.length > maxRows;
  const root = path.relative(cwd, status.root) === '';
  const index = root && !clipped ? await git(cwd, ['diff', '--cached', '--raw', '--no-abbrev',
    '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '-z', '--', '.']) : '';
  return {
    branch: status.branch, head, remoteHead, upstream: status.upstream, ahead: status.ahead, behind: status.behind,
    defaultBranch: status.defaultBranch, repository: root ? status.remoteUrl?.slice('https://github.com/'.length) : undefined,
    files: changes.slice(0, maxRows), branches: local.slice(0, maxRows).map(b => b.name),
    writable: root && !clipped && status.branch !== '(detached)', truncated: clipped,
    version: digest([cwd, status.branch, local, status.remoteUrl, remoteHead, index]),
  };
}

async function patch(cwd, state, input) {
  const file = state.files.find(f => f.path === input.path);
  requireThat(file && typeof input.staged === 'boolean');
  await resolveFile(cwd, file.path, true);
  const result = await workbench.diff(cwd, { path: file.path, staged: input.staged });
  const truncated = result.truncated || result.text.length > maxFile;
  const mutable = state.writable && !file.originalPath && !truncated && !result.text.includes('Binary files ')
    && (input.staged ? !['.', '?'].includes(file.index) : file.worktree !== '.');
  return { text: result.text.slice(0, maxFile), truncated,
    proof: mutable ? digest([state.version, file, input.staged, result.text]) : undefined };
}

async function incoming(cwd, state, input, signal) {
  const { head, remoteHead } = state;
  requireThat(state.writable && state.repository && state.version === input.version && head && remoteHead &&
    head !== remoteHead && [head, remoteHead].every(id => /^[0-9a-f]{40,64}$/.test(id)));
  try { await git(cwd, ['merge-base', '--is-ancestor', head, remoteHead], signal); }
  catch { throw new Issue('No fast-forward is available. Check whether the branches diverged.'); }
  const args = ['diff', '--no-textconv', '--no-ext-diff', '--no-renames', '--ignore-submodules=all'];
  const paths = await git(cwd, [...args, '--name-only', '-z', head, remoteHead, '--', '.'], signal);
  requireThat(paths.split('\0').filter(Boolean).every(allowed), 'Review this branch on the computer.');
  const text = await git(cwd, [...args, head, remoteHead, '--', '.'], signal);
  requireThat(text.length <= maxFile && !text.includes('Binary files '), 'Review this large or binary update on the computer.');
  return { text, proof: digest([state.version, text]) };
}

async function mutate(cwd, state, action, input, signal) {
  requireThat(state.writable && input.version === state.version);
  const branch = input.branch;
  // Phone Git neither executes project scripts nor silently bypasses local
  // checks. Ask the owner to use their normal Git client for hooked repos.
  const hookDirectory = (await command('git', cwd,
    ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'], undefined, signal)).trimEnd();
  const hooks = await files.readdir(hookDirectory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  requireThat(!hooks.some(name => /^(?:pre-commit|prepare-commit-msg|commit-msg|post-commit|post-checkout|pre-merge-commit|post-merge|pre-push|reference-transaction|post-index-change)$/i.test(name)),
    'This repository uses local Git hooks. Make changes on the desktop so those checks run.');
  // Do not run custom smudge/clean or merge drivers on behalf of the phone.
  const config = (await git(cwd, ['config', '--show-scope', '--name-only', '--list'])).split(/\r?\n/);
  requireThat(!config.some(key => /\t(?:merge\..*\.driver|filter\..*\.(?:clean|smudge|process))$/i.test(key)
    && !/^(system|global)\tfilter\.lfs\./i.test(key)),
    'This repository uses custom Git drivers. Make changes on the desktop.');
  const call = args => git(cwd, args, signal);
  switch (action) {
    case 'stage':
    case 'unstage': {
      const diff = await patch(cwd, state, { path: input.path, staged: action === 'unstage' });
      requireThat(diff.proof && input.proof === diff.proof);
      if (action === 'stage') await call(['add', '--', input.path]);
      else if (state.head) await call(['restore', '--staged', '--', input.path]);
      else await call(['rm', '--cached', '--', input.path]);
      break;
    }
    case 'commit':
      requireThat(state.files.some(f => !['.', '?'].includes(f.index)) && typeof input.body === 'string' &&
        input.body.trim() && input.body.length <= 4000 && !input.body.includes('\0'));
      await call(['commit', '-m', input.body.trim()]);
      break;
    case 'fetch':
    case 'push': {
      requireThat(state.repository && state.head && state.branch && state.branch === branch);
      const target = (await git(cwd, ['remote', 'get-url', ...(action === 'push' ? ['--push'] : []), '--all', 'origin'])).trim();
      const urls = ['https://github.com/', 'git@github.com:', 'ssh://git@github.com/'].flatMap(prefix =>
        [prefix + state.repository, prefix + state.repository + '.git']);
      requireThat(urls.includes(target), 'The Git remote must match the GitHub repository shown.');
      if (action === 'push') await call(['push', '--porcelain', '--', target, state.head + ':refs/heads/' + branch]);
      else await call(['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--',
        target, 'refs/heads/' + branch + ':refs/remotes/origin/' + branch]);
      break;
    }
    case 'update': {
      requireThat(!state.files.length && input.proof && input.proof === (await incoming(cwd, state, input, signal)).proof);
      await call(['merge', '--ff-only', '--no-edit', '--no-overwrite-ignore', '--', state.remoteHead]);
      break;
    }
    case 'create':
    case 'switch':
    case 'integrate':
      requireThat(state.head && !state.files.length && typeof branch === 'string' &&
        /^[a-zA-Z0-9_][\w./-]{0,199}$/.test(branch) && branch !== state.branch);
      await call(['check-ref-format', 'refs/heads/' + branch]);
      if (action === 'create') await call(['switch', '-c', branch]);
      else {
        requireThat(state.branches.includes(branch));
        if (action === 'switch') await call(['switch', '--no-guess', '--no-overwrite-ignore', '--', branch]);
        else await call(['merge', '--ff-only', '--no-edit', '--no-overwrite-ignore', '--', 'refs/heads/' + branch]);
      }
      break;
    default: throw new Issue('Unknown Git operation.');
  }
  return { success: true };
}

// Resolve the GitHub target only from the server-side origin. Never pass credentials
// to a client or a URL received in a GitHub response.
async function github(route, method = 'GET', body, signal) {
  const token = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
  const payload = body && JSON.stringify(body);
  if (!token) {
    const stdout = await command('gh', process.env.SystemRoot || path.parse(process.cwd()).root,
      ['api', '--hostname', 'github.com', '--method', method, ...(payload ? ['--input', '-'] : []), route], payload, signal);
    return JSON.parse(stdout);
  }
  const timeout = AbortSignal.timeout(15000);
  const response = await fetch('https://api.github.com' + route, {
    method, body: payload, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Issue('GitHub returned HTTP ' + response.status + '. Check the pull request and desktop permissions.');
  }
  const chunks = [];
  let length = 0;
  for await (const part of response.body) {
    length += part.length;
    requireThat(length <= 5 * 1024 * 1024, 'Review large pull requests on GitHub.');
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

const shorten = (text, length) => typeof text === 'string' ? text.slice(0, length) : '';
async function pullRequest(state, action, input, request) {
  const repo = state.repository;
  requireThat(repo && repo === input.repository && state.version === input.version,
    'Open the linked GitHub repository at its root and refresh.');
  const route = '/repos/' + repo + '/pulls';
  if (action === 'pulls') {
    const list = await request(route + '?state=open&per_page=30');
    return { pulls: list.map(pr => ({
      number: pr.number, title: shorten(pr.title, 250), author: shorten(pr.user?.login, 60),
      branch: shorten(pr.head.ref, 220), base: shorten(pr.base.ref, 220), sha: pr.head.sha, draft: !!pr.draft,
    })) };
  }
  requireThat(Number.isSafeInteger(input.number) && input.number > 0);
  const url = route + '/' + input.number;
  const fresh = async () => {
    const pr = await request(url);
    requireThat(pr.state === 'open' && pr.head.sha === input.sha && pr.base.ref === input.base &&
      /^[0-9a-f]{40}$/.test(pr.head.sha), 'The pull request changed. Refresh and review it again.');
    return pr;
  };
  const pr = await fresh();
  if (action === 'pullFiles') {
    const offset = input.offset ?? 0;
    requireThat(Number.isSafeInteger(offset) && offset >= 0 && offset < 3000 && offset % 15 === 0);
    const rows = await request(url + '/files?per_page=15&page=' + (offset / 15 + 1));
    await fresh();
    return { rows: rows.map(file => ({
      path: shorten(file.filename, 1000), added: file.additions, removed: file.deletions, status: file.status,
      text: shorten(file.patch, 16000), truncated: !file.patch || file.patch.length > 16000,
    })), more: offset + rows.length < pr.changed_files && rows.length === 15 && offset + 15 < 3000,
    count: pr.changed_files, body: shorten(pr.body, 5000) };
  }
  requireThat(!pr.draft && state.writable, 'This pull request is not ready for review.');
  if (action === 'mergePull') {
    const result = await request(url + '/merge', 'PUT', { sha: pr.head.sha, merge_method: 'merge' });
    requireThat(result.merged === true, 'GitHub did not merge this pull request.');
  } else {
    const body = shorten(input.body, 4000).trim();
    requireThat(action === 'approve' || (action === 'requestChanges' && body));
    const result = await request(url + '/reviews', 'POST', {
      commit_id: pr.head.sha, event: action === 'approve' ? 'APPROVE' : 'REQUEST_CHANGES', ...(body && { body }),
    });
    requireThat(result.id, 'Refresh the pull request to verify the review.');
  }
  return { success: true };
}

function createPhoneGit({ request = github } = {}) {
  const busy = new Set();
  return {
    async run({ cwd, action, input = {}, signal }) {
      let lock;
      const remote = ['pulls', 'pullFiles', 'approve', 'requestChanges', 'mergePull'].includes(action);
      try {
        signal?.throwIfAborted();
        requireThat(supported.has(action) && input && typeof input === 'object' && !Array.isArray(input));
        requireThat(typeof cwd === 'string' && path.isAbsolute(cwd), 'Link this chat to a project folder first.');
        cwd = await files.realpath(cwd);
        requireThat(path.dirname(cwd) !== cwd, 'Link a project folder instead of a disk root.');
        if (writes.has(action)) {
          requireThat(input.confirm === true, 'Confirm the Git action first.');
          requireThat(!busy.has(cwd), 'Another Git change is in progress.');
          lock = cwd;
          busy.add(lock);
        }
        let result;
        if (action === 'tree' || action === 'read') result = await browse(cwd, action, input);
        else {
          const state = await repository(cwd);
          if (action === 'status') result = state;
          else if (action === 'patch') result = await patch(cwd, state, input);
          else if (action === 'incoming') result = await incoming(cwd, state, input, signal);
          else if (remote) result = await pullRequest(state, action, input, (route, method, body) => {
            signal?.throwIfAborted();
            return request(route, method, body, signal);
          });
          else result = await mutate(cwd, state, action, input, signal);
        }
        signal?.throwIfAborted();
        requireThat(Buffer.byteLength(JSON.stringify(result)) < 2.8 * 1024 * 1024, 'Open this large result on the computer.');
        return result;
      } catch (error) {
        if (error instanceof Issue) return { error: error.message };
        // Git/gh stderr may include a local directory, remote URL or credential.
        if (writes.has(action)) return { error: 'Result unconfirmed. Refresh and check the repository before trying again.' };
        return { error: remote ? 'Check GitHub CLI sign-in or desktop token permissions and refresh.'
          : 'Couldn’t open this item. Check Git and the shared repository on your computer.' };
      } finally {
        if (lock) busy.delete(lock);
      }
    },
  };
}

module.exports = { createPhoneGit };
