'use strict';

const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const onWindows = process.platform === 'win32';

function gitExecutable() {
  const programFiles = process.env.ProgramFiles;
  const folders = [onWindows && programFiles && path.join(programFiles, 'Git', 'cmd'),
    ...(process.env.PATH || '').split(path.delimiter)];
  for (const folder of folders) {
    if (!folder || !path.isAbsolute(folder)) continue;
    const candidate = path.join(folder, onWindows ? 'git.exe' : 'git');
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  throw new Error('Install Git to find the repository for --pr.');
}

async function git(cwd, args, signal) {
  signal?.throwIfAborted();
  const env = { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: onWindows ? 'NUL' : '/dev/null' };
  if (onWindows && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const { stdout } = await exec(gitExecutable(), args, { cwd, env, signal, timeout: 10000, maxBuffer: 4096, windowsHide: true });
  return stdout;
}

async function readRepository(cwd, remote, signal) {
  if (typeof remote !== 'string' || !/^[\w][\w./-]*$/.test(remote)) throw new Error('Choose a valid Git remote for --pr.');
  let output;
  try {
    output = await git(cwd, ['config', '--local', '--null', '--get-all', `remote.${remote}.url`], signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 1 || error.code === 128) throw new Error('Run --pr inside a Git repository with a GitHub remote configured.');
    throw error;
  }
  const [value, terminator, ...extra] = output.split('\0');
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+)\/?$/i.exec(value);
  const repo = match?.[2].replace(/\.git$/i, '');
  if (terminator !== '' || extra.length || !match || match[0] !== value || !repo ||
      [match[1], repo].some(part => part === '.' || part === '..')) {
    throw new Error('--pr requires a single GitHub.com HTTPS or SSH remote without embedded credentials.');
  }
  return [match[1], repo];
}

async function validateBranch(cwd, branch, signal) {
  if (typeof branch !== 'string' || !branch || branch.startsWith('-')) throw new Error('Choose a valid base branch for --pr.');
  try { await git(cwd, ['check-ref-format', `refs/heads/${branch}`], signal); }
  catch { signal?.throwIfAborted(); throw new Error('Choose a valid base branch for --pr.'); }
  return branch;
}

function sha(value, object) {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/i.test(value)) throw new Error(`GitHub did not return the ${object} SHA.`);
  return value;
}

function githubClient(endpoint, token, fetchImpl, signal) {
  return async function request(operation, route, { body, read = true } = {}) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(25000);
    const lifetime = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response;
    try {
      response = await fetchImpl(endpoint + route, {
        method: body ? 'POST' : 'GET', redirect: 'error', cache: 'no-store', signal: lifetime,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body),
      });
    } catch {
      signal?.throwIfAborted();
      throw new Error(`GitHub ${timeout.aborted ? 'timed out' : 'could not be reached'} while trying to ${operation}.`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const hint = [401, 403, 404].includes(response.status)
        ? ' Check the repository, branch, and token permissions.' : '';
      throw new Error(`GitHub returned HTTP ${response.status} while trying to ${operation}.${hint}`);
    }
    if (!read) {
      await response.body?.cancel().catch(() => {});
      return;
    }
    try { return await response.json(); }
    catch {
      signal?.throwIfAborted();
      throw new Error(`GitHub returned an unreadable response while trying to ${operation}.`);
    }
  };
}

async function publishReportPullRequest({ cwd = process.cwd(), markdown, base, remote = 'origin', signal },
  { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (typeof markdown !== 'string' || !markdown.trim()) throw new Error('There is no Markdown report to publish.');
  const token = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  if (!token) throw new Error('Set GH_TOKEN or GITHUB_TOKEN with Contents and Pull requests write access to use --pr.');

  const [owner, repo] = await readRepository(cwd, remote, signal);
  const repository = `${owner}/${repo}`;
  const request = githubClient(`https://api.github.com/repos/${repository}`, token, fetchImpl, signal);
  const baseName = await validateBranch(cwd, base ?? (await request('read the repository default branch', ''))?.default_branch, signal);
  const latest = await request('read the base branch', `/branches/${encodeURIComponent(baseName)}`);
  const parent = sha(latest?.commit?.sha, 'base commit');
  const baseTree = sha(latest?.commit?.commit?.tree?.sha, 'base tree');

  // The unique root-level filename avoids replacing any shared report directory.
  // Build from the remote branch tree so local commits and working files cannot enter the PR.
  const id = randomUUID();
  const branch = `codex/convoke-${id}`;
  const reportPath = `convoke-report-${id}.md`;
  const title = 'Add Convoke run report';
  const tree = await request('create the report tree', '/git/trees', { body: {
    base_tree: baseTree, tree: [{ path: reportPath, mode: '100644', type: 'blob', content: markdown }],
  } });
  const commit = await request('create the report commit', '/git/commits', { body: {
    message: title, parents: [parent], tree: sha(tree?.sha, 'report tree'),
  } });
  await request(`publish branch ${branch}`, '/git/refs', { read: false, body: {
    ref: `refs/heads/${branch}`, sha: sha(commit?.sha, 'report commit'),
  } });

  let number;
  try {
    const pull = await request('open the pull request', '/pulls', { body: {
      title, body: `Convoke generated the report in \`${reportPath}\`.`, head: branch, base: baseName,
    } });
    number = pull?.number;
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('GitHub did not return a pull request number.');
  } catch (error) {
    throw new Error(`Branch ${branch} was published. Check GitHub for an open pull request before retrying. ${error.message}`);
  }
  return { url: `https://github.com/${repository}/pull/${number}`, number, branch, base: baseName, path: reportPath };
}

module.exports = { publishReportPullRequest };
