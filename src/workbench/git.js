'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');

const limit = 512 * 1024;
const onWindows = process.platform === 'win32';
let executable;

function gitExecutable() {
  if (executable) return executable;
  const directories = [process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'cmd'),
    ...(process.env.PATH || '').split(path.delimiter)];
  for (const directory of directories) {
    if (!directory || !path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, onWindows ? 'git.exe' : 'git');
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return executable = candidate;
  }
  throw new Error('Git is unavailable. Install Git to use repository tools.');
}

function invoke(cwd, args, { allow = [], config = [], timeout = 25000 } = {}) {
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
    Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' });
    const child = spawn(gitExecutable(), ['--no-pager', '--literal-pathspecs',
      '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + (onWindows ? 'NUL' : '/dev/null'),
      '-c', 'submodule.recurse=false', '-c', 'core.untrackedCache=false', '-c', 'color.ui=false',
      ...config, ...args], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let size = 0;
    let error = '';
    let expired = false;
    let truncated = false;
    const chunks = [];
    child.stdout.on('data', chunk => {
      const keep = Math.max(0, Math.min(chunk.length, limit - size));
      if (keep) chunks.push(chunk.subarray(0, keep));
      size += keep;
      if (chunk.length > keep) truncated = true;
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { if (error.length < 4096) error += chunk.slice(0, 4096 - error.length); });
    const timer = setTimeout(() => { expired = true; child.kill(); }, timeout);
    child.on('error', reason => { clearTimeout(timer); reject(reason); });
    child.on('close', code => {
      clearTimeout(timer);
      if (expired) return reject(new Error('Git timed out.'));
      if (code !== 0 && !allow.includes(code)) return reject(new Error(error.trim() || 'Git exited with code ' + code + '.'));
      resolve({ text: Buffer.concat(chunks).toString('utf8'), truncated, code, error });
    });
  });
}

// Repository-configured clean/smudge programs may otherwise run from a status or checkout.
async function filterConfig(cwd) {
  const result = await invoke(cwd, ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'], { allow: [1] });
  if (result.truncated) throw new Error('The repository has too many filter settings to inspect.');
  return [...new Set(result.text.split('\0').filter(Boolean))].flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')]);
}

function githubRemote(value) {
  let pieces;
  const scp = value.match(/^git@github\.com:([^\s]+)$/i);
  if (scp) pieces = scp[1];
  else {
    try {
      const parsed = new URL(value);
      if (parsed.hostname.toLowerCase() !== 'github.com' || parsed.port ||
        !['https:', 'ssh:', 'git:', 'http:'].includes(parsed.protocol)) return null;
      pieces = parsed.pathname.replace(/^\//, '');
    } catch { return null; }
  }
  pieces = pieces.replace(/\/$/, '').replace(/\.git$/i, '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(pieces) || pieces.split('/').some(part => part === '.' || part === '..')) return null;
  return 'https://github.com/' + pieces;
}

function scopedPath(cwd, file) {
  if (typeof file !== 'string' || !file || file.includes('\0') || path.isAbsolute(file) ||
    file.split(/[\\/]/).some(part => part === '..' || part.toLowerCase() === '.git')) throw new Error('Choose a file inside the workspace.');
  const relative = path.relative(cwd, path.resolve(cwd, file));
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw new Error('Choose a workspace file.');
  return relative.split(path.sep).join('/');
}

async function status(cwd, { remote: remoteName = 'origin', defaultBranch } = {}) {
  const empty = { isRepo: false, ahead: 0, behind: 0, files: [], branches: [], worktrees: [] };
  const top = await invoke(cwd, ['rev-parse', '--show-toplevel'], { allow: [128] });
  if (top.code) {
    if (!/not a git repository|must be run in a work tree/i.test(top.error)) throw new Error(top.error.trim());
    return empty;
  }
  const root = path.resolve(top.text.trimEnd());
  const config = await filterConfig(cwd);
  const [state, refs, trees, remote, defaultRef] = await Promise.all([
    invoke(cwd, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--ignore-submodules=all', '--', '.'], { config }),
    invoke(cwd, ['for-each-ref', '--format=%(refname)%00%(symref)%00%(objectname)', 'refs/heads', 'refs/remotes']),
    invoke(cwd, ['worktree', 'list', '--porcelain', '-z']),
    invoke(cwd, ['config', '--get', `remote.${remoteName}.url`], { allow: [1] }),
    invoke(cwd, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remoteName}/HEAD`], { allow: [1, 128] }),
  ]);
  const result = { ...empty, isRepo: true, root, remoteUrl: githubRemote(remote.text.trim()), remoteConfigured: Boolean(remote.text.trim()),
    remoteName, truncated: state.truncated || refs.truncated || trees.truncated };
  const parts = state.text.split('\0');
  parts.pop(); // Discard the empty terminator or a truncated record.
  const relative = file => path.relative(cwd, path.resolve(root, file)).split(path.sep).join('/');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.startsWith('# branch.head ')) result.branch = entry.slice(14);
    else if (entry.startsWith('# branch.upstream ')) result.upstream = entry.slice(18);
    else if (entry.startsWith('# branch.ab ')) {
      const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(entry);
      if (match) { result.ahead = Number(match[1]); result.behind = Number(match[2]); }
    } else if (entry.startsWith('? ')) result.files.push({ path: relative(entry.slice(2)), index: '?', worktree: '?' });
    else if (/^[12u] /.test(entry)) {
      const skip = { 1: 8, 2: 9, u: 10 }[entry[0]];
      const record = { path: relative(entry.split(' ').slice(skip).join(' ')), index: entry[2], worktree: entry[3] };
      if (entry[0] === '2' && i + 1 < parts.length) {
        const original = relative(parts[++i]);
        if (original !== '..' && !original.startsWith('../')) record.originalPath = original;
      }
      result.files.push(record);
    }
  }
  result.branches = refs.text.trimEnd().split('\n').filter(Boolean).flatMap(line => {
    const [ref, symbolic, commit] = line.split('\0');
    if (symbolic || !ref.startsWith('refs/')) return [];
    const remote = ref.startsWith('refs/remotes/');
    const name = ref.replace(/^refs\/(heads|remotes)\//, '');
    return [{ name, current: !remote && name === result.branch, remote, commit }];
  });
  const remoteDefault = defaultRef.text.trim();
  result.defaultBranch = defaultBranch || (remoteDefault.startsWith(`${remoteName}/`) ? remoteDefault.slice(remoteName.length + 1) : remoteDefault) ||
    result.branches.find(ref => !ref.remote && ['main', 'master'].includes(ref.name))?.name;
  for (const block of trees.text.split('\0\0')) {
    if (!block.startsWith('worktree ')) continue;
    const lines = block.split('\0');
    result.worktrees.push({ path: path.normalize(lines[0].slice(9)), branch: lines.find(line => line.startsWith('branch '))?.slice(7).replace(/^refs\/heads\//, '') ?? null,
      head: lines.find(line => line.startsWith('HEAD '))?.slice(5) ?? null });
  }
  return result;
}

async function diff(cwd, { path: selected, staged } = {}) {
  const file = selected == null ? '.' : scopedPath(cwd, selected);
  const config = await filterConfig(cwd);
  if (selected && !staged) {
    const untracked = await invoke(cwd, ['ls-files', '-z', '--others', '--exclude-standard', '--', file], { config });
    if (untracked.text) {
      const actual = path.resolve(cwd, file);
      if (!(await fs.promises.lstat(actual)).isFile()) return { text: 'Select a regular file to preview its contents.', truncated: false };
      const relative = path.relative(cwd, fs.realpathSync.native(actual));
      if (relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw new Error('File resolves outside the workspace.');
      const result = await invoke(cwd, ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--', '/dev/null', file], { config, allow: [1] });
      return { text: result.text, truncated: result.truncated };
    }
  }
  const result = await invoke(cwd, ['diff', '--relative', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all',
    ...(staged ? ['--cached'] : []), '--', file], { config });
  return { text: result.text, truncated: result.truncated };
}

async function validateBranch(cwd, branch) {
  if (typeof branch !== 'string' || !branch.trim() || branch.length > 220 || branch.startsWith('-') || branch.includes('@{') || /[\x00-\x1f]/.test(branch)) {
    throw new Error('Enter a valid branch name.');
  }
  await invoke(cwd, ['check-ref-format', 'refs/heads/' + branch]);
  return branch;
}

async function createWorktree(cwd, dataDir, { branch, base }, { branchPrefix = '' } = {}) {
  const name = await validateBranch(cwd, typeof branch === 'string' && branch.trim() && !branch.startsWith(branchPrefix) ? branchPrefix + branch : branch);
  if (base && base !== 'HEAD') await validateBranch(cwd, base);
  const directory = path.join(dataDir, 'Worktrees');
  const target = path.join(directory, name.replace(/[^\w.-]/g, '-').slice(0, 52) + '-' + randomUUID().slice(0, 8));
  await addWorktree(cwd, name, target, base);
  return { path: target, branch: name };
}

async function addWorktree(cwd, name, target, base) {
  const start = await invoke(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', (base || 'HEAD') + '^{commit}'], { allow: [1] });
  if (start.code) throw new Error('A worktree needs an existing commit at ' + (base || 'HEAD') + '.');
  const config = await filterConfig(cwd);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await invoke(cwd, ['worktree', 'add', '-b', name, '--', target, start.text.trim()], { config, timeout: 120000 });
}

function inside(directory, candidate) {
  const relative = path.relative(directory, candidate);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// An unlinked chat under an app profile must not implicitly adopt a repository above it.
function hasWorkerRepository(cwd, linked) {
  for (let current = cwd; ; current = path.dirname(current)) {
    if (fs.lstatSync(path.join(current, '.git'), { throwIfNoEntry: false })) return true;
    if (fs.statSync(path.join(current, 'HEAD'), { throwIfNoEntry: false })?.isFile() &&
        fs.statSync(path.join(current, 'objects'), { throwIfNoEntry: false })?.isDirectory() &&
        fs.statSync(path.join(current, 'refs'), { throwIfNoEntry: false })?.isDirectory()) return true;
    if (!linked || path.dirname(current) === current) return false;
  }
}

async function ensureWorkerWorktree(cwd, dataDir, { conversationId, workerId, label, branchPrefix, knownWorktrees }) {
  const top = await invoke(cwd, ['rev-parse', '--show-toplevel']);
  const root = fs.realpathSync.native(top.text.trimEnd());
  const profile = fs.realpathSync.native(dataDir);
  const key = createHash('sha256').update(JSON.stringify([root, profile, conversationId, workerId])).digest('hex').slice(0, 24);
  const directory = inside(root, profile) ? path.join(path.dirname(root), '.convoke-worktrees') : path.join(profile, 'Worktrees');
  if (inside(root, directory)) throw new Error('The agent worktree directory must be outside the project checkout.');
  await fs.promises.mkdir(directory, { recursive: true });
  const target = path.join(fs.realpathSync.native(directory), 'agent-' + key);
  if (inside(root, target)) throw new Error('The agent worktree directory must be outside the project checkout.');
  const previous = knownWorktrees.find(tree => !path.relative(tree.path, target));
  const name = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'agent';
  const branch = previous?.branch || (branchPrefix || 'convoke/') + name + '-' + key;
  if (!fs.lstatSync(target, { throwIfNoEntry: false })) {
    if (previous) throw new Error('The assigned agent worktree is missing at ' + target + '.');
    await validateBranch(cwd, branch);
    await addWorktree(cwd, branch, target);
  }
  // A moved, replaced, or switched checkout must never redirect the worker to the lead's files.
  const [actualRoot, actualBranch, common, actualCommon] = await Promise.all([
    invoke(target, ['rev-parse', '--show-toplevel']),
    invoke(target, ['symbolic-ref', '--quiet', 'HEAD']),
    invoke(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    invoke(target, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
  ]);
  if (path.relative(target, fs.realpathSync.native(actualRoot.text.trimEnd())) ||
      path.relative(fs.realpathSync.native(common.text.trimEnd()), fs.realpathSync.native(actualCommon.text.trimEnd())) ||
      actualBranch.text.trimEnd() !== 'refs/heads/' + branch) {
    throw new Error('The assigned agent worktree or branch changed. Check ' + target + '.');
  }
  const subdirectory = path.relative(root, fs.realpathSync.native(cwd));
  const expected = path.join(target, subdirectory);
  if (!inside(target, expected) || !fs.statSync(expected, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('The linked project folder is missing from the agent worktree at ' + expected + '.');
  }
  const workingDirectory = fs.realpathSync.native(expected);
  if (!inside(target, workingDirectory)) throw new Error('The linked folder resolves outside the agent worktree.');
  return { path: target, branch, cwd: workingDirectory };
}

async function pullRequest(cwd, { base, head, title, body }, preferences = {}) {
  const repo = await status(cwd, preferences);
  if (!repo.remoteUrl) throw new Error('Choose a configured GitHub remote to prepare a pull request.');
  if (!head && (!repo.branch || repo.branch === '(detached)')) throw new Error('Choose a head branch for the pull request.');
  if (!base && !repo.defaultBranch) throw new Error('Choose a base branch for the pull request.');
  head = await validateBranch(cwd, head || repo.branch);
  base = await validateBranch(cwd, base || repo.defaultBranch);
  if (base === head) throw new Error('Choose different base and head branches. Push the head branch to GitHub before submitting.');
  const url = new URL(repo.remoteUrl + '/compare/' + encodeURIComponent(base) + '...' + encodeURIComponent(head));
  url.searchParams.set('quick_pull', '1');
  if (title) url.searchParams.set('title', String(title).slice(0, 280));
  if (body) url.searchParams.set('body', String(body).slice(0, 4000));
  return { url: url.href };
}

async function mergeBranch(cwd, { branch, into, method }, { mergeMethod = 'merge' } = {}) {
  if (method !== mergeMethod) throw new Error('The merge method changed. Open Merge again.');
  let repo = await status(cwd);
  if (!repo.isRepo) throw new Error('Choose a Git repository.');
  if (path.relative(repo.root, cwd)) repo = await status(repo.root);
  if (repo.branch !== into || !repo.branches.some(item => item.current)) throw new Error('The checked-out branch changed. Open Merge again.');
  if (repo.files.length || repo.truncated) throw new Error('Start with a clean working tree before merging.');
  const source = await validateBranch(repo.root, branch);
  if (source === into || !repo.branches.some(item => !item.remote && item.name === source)) throw new Error('Choose another local branch.');
  const config = await filterConfig(repo.root);
  const customDrivers = await invoke(repo.root, ['config', '--name-only', '--get-regexp', '^merge\..*\.driver$'], { allow: [1] });
  if (customDrivers.text.trim()) throw new Error('This repository uses a custom merge driver. Merge from its terminal.');
  const flag = { merge: '--no-ff', squash: '--squash', 'ff-only': '--ff-only' }[mergeMethod];
  if (!flag) throw new Error('Choose a supported merge method.');
  await invoke(repo.root, ['merge', flag, '--no-edit', '--no-gpg-sign', '--', `refs/heads/${source}`], { config, timeout: 120000 });
  return { into, branch: source, method: mergeMethod };
}

async function pushBranch(cwd, { branch, remote, expectedTip, forceLease }, preferences = {}) {
  if (forceLease !== (preferences.forcePush === true)) throw new Error('The push preference changed. Open Push again.');
  const repo = await status(cwd, preferences);
  if (!repo.branch || repo.branch !== branch || remote !== repo.remoteName || !repo.remoteConfigured) {
    throw new Error('The branch or remote changed. Open Push again.');
  }
  const ref = 'refs/heads/' + await validateBranch(cwd, branch);
  const flags = [];
  if (preferences.forcePush) {
    if (typeof expectedTip !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})?$/i.test(expectedTip)) throw new Error('Open Push again to review the remote branch.');
    const tracked = repo.branches.find(item => item.remote && item.name === `${remote}/${branch}`)?.commit || '';
    if (tracked !== expectedTip) throw new Error('The remote tracking branch changed. Open Push again.');
    flags.push(`--force-with-lease=${ref}:${expectedTip}`);
  }
  const config = ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always', '-c', 'protocol.file.allow=always'];
  await invoke(cwd, ['push', '--porcelain', ...flags, '--', remote, `${ref}:${ref}`], { config, timeout: 120000 });
  return { branch, remote };
}

module.exports = { status, diff, createWorktree, hasWorkerRepository, ensureWorkerWorktree, pullRequest, mergeBranch, pushBranch };
