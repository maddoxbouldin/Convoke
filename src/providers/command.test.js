'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { commandAvailable, runCommand, checkCommand, createCommandJobs } = require('./command');
const { observeFiles } = require('./command-files');
const { workerLaunchToolName } = require('./worker-launch-tool');

const windows = process.platform === 'win32';
const reason = 'Verify the exact command in a temporary folder.';

test('the provider gate reviews the exact command before any side effect', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-command-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const command = windows ? "Set-Content -LiteralPath proof.txt -Value 'résumé'" : "printf 'résumé' > proof.txt";
  const input = { command, reason, autoEligible: true };
  for (const accessMode of ['ask', 'auto']) {
    let calls = 0;
    await assert.rejects(runCommand(input, { cwd, accessMode, approveAction: action => {
      calls++;
      assert.equal(action.command, command);
      assert.equal(action.cwd, cwd);
      assert.equal(action.reason, reason);
      assert.equal(action.autoEligible, false);
      return false;
    } }), /declined/);
    assert.equal(calls, 1);
    assert.deepEqual(await fs.readdir(cwd), []);
  }
  assert.match(await runCommand(input, { cwd, accessMode: 'ask', approveAction: () => true }), /Exit code: 0/);
  assert.ok((await fs.stat(path.join(cwd, 'proof.txt'))).size > 0);
});

test('literal Claude shell delegation routes to the tracked launcher before approval or execution', async () => {
  const decisions = [];
  const events = [];
  const options = { cwd: process.cwd(), accessMode: 'full', mcp: { tools: [{ name: workerLaunchToolName }] },
    approveAction: action => { decisions.push(action.command); return false; }, onEvent: event => events.push(event) };
  for (const [command, purpose] of [
    ["'Act as the visual design sub-agent for this place.' | claude -p --model claude-opus-5-5 --max-turns 1 --effort low --output-format json", reason],
    ["claude --model claude-opus-5-5 --print 'You are the preview worker.'", reason],
    [String.raw`& 'C:\Program Files\Claude\claude.exe' -p 'Review the design.'`, 'Dispatch the visual sub-agent for a design review.'],
  ]) {
    await assert.rejects(runCommand({ command, reason: purpose }, options), /Use launch_convoke_worker with the Claude provider/);
  }
  assert.deepEqual(decisions, []);
  assert.deepEqual(events, []);

  const ordinary = [
    "Write-Output 'Example: Act as the worker | claude -p --model claude-opus-5-5'",
    "# claude -p 'Act as a sub-agent'\nGet-Date",
    'claude --version', 'claude auth login',
    "claude -p 'Explain how the term sub-agent is used.'",
    "Write-Output 'Act as a worker.'; claude -p 'Explain this unrelated issue.'",
  ];
  for (const command of ordinary) await assert.rejects(runCommand({ command, reason }, options), /declined/);
  assert.deepEqual(decisions, ordinary);
  assert.deepEqual(events, []);
  await assert.rejects(runCommand({ command: "claude -p 'Act as a worker.'", reason }, { ...options, mcp: undefined }), /declined/);
});

test('review and planning configurations cannot run commands, and a cancelled approval stays cancelled', async () => {
  const input = { command: 'pwd', reason };
  assert.equal(commandAvailable({ toolsDisabled: true, accessMode: 'full' }), false);
  assert.equal(commandAvailable({ accessMode: 'ask' }), false);
  await assert.rejects(runCommand(input, { toolsDisabled: true, accessMode: 'full' }), /unavailable/);
  await assert.rejects(runCommand(input, { accessMode: 'ask' }), /declined/);
  const controller = new AbortController();
  await assert.rejects(runCommand(input, { cwd: process.cwd(), accessMode: 'auto', signal: controller.signal,
    approveAction: () => { controller.abort(); return true; } }), { name: 'AbortError' });
});

test('only exact host-implemented inspections are eligible for deterministic approval', async () => {
  const cwd = process.cwd();
  for (const [command, expected] of [['pwd', true], ['pwd; pwd', false], ['pwd\nls', false], ['pwd > sample', false]]) {
    const result = runCommand({ command, reason }, { cwd, accessMode: 'auto', approveAction: action => {
      assert.equal(action.autoEligible, expected);
      return expected;
    } });
    if (expected) assert.equal(await result, cwd);
    else await assert.rejects(result, /declined/);
  }
});

test('full access preserves multiline Unicode output and failing exit codes', async () => {
  const command = windows ? "Write-Output 'é🍁'\ncmd.exe /c exit 7" : "printf 'é🍁'\nexit 7";
  const text = await runCommand({ command, reason }, { cwd: os.tmpdir(), accessMode: 'full' });
  assert.match(text, /Exit code: 7/);
  assert.match(text, /é🍁/);
});

test('command activity keeps the final stdout line beyond truncation and a bounded failure diagnostic', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-output-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const command = windows ? './output.cmd' : 'sh output.sh';
  const script = windows
    ? '@echo off\r\nfor /L %%i in (1,1,6000) do @echo earlier output\r\necho final stdout\r\necho.\r\necho error detail 1>&2\r\nexit /b 7\r\n'
    : "i=0; while [ $i -lt 6000 ]; do echo 'earlier output'; i=$((i+1)); done\necho 'final stdout'\necho\necho 'error detail' >&2\nexit 7\n";
  await fs.writeFile(path.join(cwd, windows ? 'output.cmd' : 'output.sh'), script);
  const events = [];
  const text = await runCommand({ command, reason }, { cwd, accessMode: 'full', onEvent: event => events.push(event) });
  assert.match(text, /earlier output/);
  assert.match(text, /Output truncated/);
  assert.deepEqual(events.map(e => e.status), ['running', 'failed']);
  assert.equal(events[0].commandId, events[1].commandId);
  assert.equal(events[0].command, command);
  assert.equal(events[1].exitCode, 7);
  assert.equal(events[1].lastLine, 'final stdout');
  assert.match(events[1].error, /error detail/);
  assert.deepEqual(events[1].files, []);
  assert.doesNotMatch(JSON.stringify(events), /earlier output/);
});

test('file activity confirms net changes including same-size writes, moves, and directories', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-files-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  for (const name of ['edit.txt', 'old name.txt', 'remove.txt', 'untouched.txt']) await fs.writeFile(path.join(cwd, name), 'a');
  const command = windows ? [
    "Set-Content -LiteralPath edit.txt -Value 'b' -NoNewline", "Set-Content -LiteralPath untouched.txt -Value 'a' -NoNewline",
    "Move-Item 'old name.txt' 'new name.txt'", 'Remove-Item remove.txt',
    'New-Item -ItemType Directory assets', "Set-Content assets/item.txt 'created'"
  ].join('\n') : [
    'printf b > edit.txt', 'printf a > untouched.txt', "mv 'old name.txt' 'new name.txt'",
    'rm remove.txt', 'mkdir assets', 'printf created > assets/item.txt'
  ].join('\n');
  const events = [];
  await runCommand({ command, reason, filePaths: ['claimed.txt'] }, { cwd, accessMode: 'full', onEvent: event => events.push(event) });
  assert.equal(events.at(-1).status, 'succeeded');
  const byPath = (a, b) => a.path.localeCompare(b.path);
  const files = events.at(-1).files.sort(byPath);
  assert.deepEqual(files.map(({ added, removed, patch, ...file }) => file), [
    { action: 'created', kind: 'directory', path: 'assets' },
    { action: 'created', kind: 'file', path: 'assets/item.txt' },
    { action: 'edited', kind: 'file', path: 'edit.txt' },
    { action: 'renamed', kind: 'file', path: 'new name.txt', from: 'old name.txt' },
    { action: 'deleted', kind: 'file', path: 'remove.txt' }
  ].sort(byPath));
  assert.deepEqual(files.map(({ added, removed }) => [added, removed]), [
    [undefined, undefined], [1, 0], [1, 1], [0, 0], [0, 1]
  ]);
  assert.match(files[2].patch, /--- a\/edit\.txt\n\+\+\+ b\/edit\.txt\n@@ -1,1 \+1,1 @@\n-a[\s\S]*\n\+b/);
  assert.match(files[4].patch, /--- a\/remove\.txt\n\+\+\+ \/dev\/null/);
});

test('command activity counts new ancestor folders and omits existing folders', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-folders-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  await fs.mkdir(path.join(cwd, 'existing'));
  const command = windows
    ? "New-Item -ItemType Directory -Path 'existing/parent branch/one','existing/parent branch/two' -Force"
    : "mkdir -p 'existing/parent branch/one' 'existing/parent branch/two'";
  const events = [];
  const options = { cwd, accessMode: 'full', onEvent: event => events.push(event) };
  await runCommand({ command, reason }, options);
  assert.equal(events.at(-1).status, 'succeeded');
  assert.deepEqual(events.at(-1).files.toSorted((a, b) => a.path.localeCompare(b.path)),
    ['existing/parent branch', 'existing/parent branch/one', 'existing/parent branch/two']
      .map(path => ({ action: 'created', kind: 'directory', path })));

  await runCommand({ command, reason }, options);
  assert.equal(events.at(-1).status, 'succeeded');
  assert.deepEqual(events.at(-1).files, []);
});

test('a declined command has no execution activity; a stopped command has a terminal event', async () => {
  const controller = new AbortController();
  const events = [];
  const command = windows ? 'Start-Sleep 30' : 'sleep 30';
  const options = { cwd: process.cwd(), onEvent(event) {
    events.push(event);
    if (event.status === 'running') controller.abort();
  } };
  await assert.rejects(runCommand({ command, reason }, { ...options, accessMode: 'ask' }), /declined/);
  assert.deepEqual(events, []);
  await assert.rejects(runCommand({ command, reason }, { ...options, accessMode: 'full', signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(events.map(event => event.status), ['running', 'canceled']);
  assert.equal(events[1].exitCode, null);
});

test('file observations omit overlapping writers and links outside the workspace', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-observe-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'workspace');
  const outside = path.join(dir, 'external');
  await Promise.all([fs.mkdir(cwd), fs.mkdir(outside)]);
  await fs.symlink(outside, path.join(cwd, 'linked'), windows ? 'junction' : 'dir');
  const first = await observeFiles(cwd, '', ['shared', 'linked/folder/external.txt', '../external/external.txt', 'first']);
  const second = await observeFiles(cwd, '', ['shared', 'second']);
  for (const name of ['shared', 'first', 'second']) await fs.writeFile(path.join(cwd, name), 'sample');
  await fs.mkdir(path.join(outside, 'folder'));
  await fs.writeFile(path.join(outside, 'external.txt'), 'sample');
  await fs.writeFile(path.join(outside, 'folder', 'external.txt'), 'sample');
  assert.deepEqual((await first()).map(({ path }) => path), ['first']);
  assert.deepEqual((await second()).map(({ path }) => path), ['second']);
});

test('historical patches compare against the immediate working file and report each changed region', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-diff-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, 'notes.txt');
  const unchanged = Array.from({ length: 20 }, (_, i) => `unchanged ${i}\n`).join('');
  await fs.writeFile(file, 'pre-existing local change\nold opening\n' + unchanged + 'old ending');
  const inspect = await observeFiles(cwd, '', ['notes.txt']);
  await fs.writeFile(file, 'pre-existing local change\nnew opening\n' + unchanged + 'new ending\nextra line\n');
  const [change] = await inspect();
  assert.equal(change.action, 'edited');
  assert.equal(change.added, 3);
  assert.equal(change.removed, 2);
  assert.equal(change.truncated, undefined);
  assert.match(change.patch, /^ pre-existing local change$/m);
  assert.match(change.patch, /^-old ending\n\\ No newline/m);
  assert.match(change.patch, /^\+extra line$/m);
  assert.equal(change.patch.match(/^@@ /gm).length, 2);
  assert.doesNotMatch(change.patch, /unchanged 10/);
});

test('historical patches bound stored bytes and keep private, binary and oversized changes as file activity', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-diff-limit-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const names = Array.from({ length: 6 }, (_, i) => `page-${i}.txt`);
  const inspect = await observeFiles(cwd, '', [...names, '.env', 'image.bin', 'oversized.txt']);
  await Promise.all(names.map(name => fs.writeFile(path.join(cwd, name), ('🍁'.repeat(20) + '\n').repeat(300))));
  await fs.writeFile(path.join(cwd, '.env'), 'TOKEN=private-test-value');
  await fs.writeFile(path.join(cwd, 'image.bin'), Buffer.from([0, 123, 0]));
  await fs.writeFile(path.join(cwd, 'oversized.txt'), 'line\n'.repeat(14000));
  const files = await inspect();
  assert.equal(files.length, 9);
  assert.equal(files.every(file => file.action === 'created'), true);
  const pages = files.filter(file => names.includes(file.path));
  assert.ok(pages.every(file => file.added === 300 && file.removed === 0 && file.truncated));
  const bytes = pages.map(file => Buffer.byteLength(file.patch || '', 'utf8'));
  assert.ok(bytes.every(size => size <= 16 * 1024));
  assert.ok(bytes.reduce((total, size) => total + size, 0) <= 64 * 1024);
  assert.ok(pages.some(file => !file.patch));
  for (const { path, ...file } of files.filter(file => !names.includes(file.path))) {
    assert.deepEqual(file, { action: 'created', kind: 'file' }, path);
  }
  assert.doesNotMatch(JSON.stringify(files), /private-test-value/);
});

test('long commands run in one piece and each rejection says what is wrong', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-long-command-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const run = command => runCommand({ command, reason: 'Check command length' }, { cwd, accessMode: 'full' });
  const filler = ('# ' + 'x'.repeat(98) + '\n').repeat(600);
  const output = process.platform === 'win32' ? "Write-Output 'caf\u00e9\t\u2713 end'" : "echo 'caf\u00e9\t\u2713 end'";
  const command = filler + output;
  assert.ok(command.length > 60000);
  assert.match(await run(command), /Exit code: 0\s+caf\u00e9\t\u2713 end/);
  await assert.rejects(run('x'.repeat(100001)), /100,001 characters\. The limit is 100,000/);
  await assert.rejects(run('echo \u0007'), /U\+0007.*Length is not the problem/);
  await assert.rejects(run('  '), /Provide a command to run/);
});

test('a background process does not hold the command open, and long output keeps its end', async () => {
  const command = windows
    ? "Start-Process -NoNewWindow powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep 12'\n'x' * 100000\nWrite-Output 'the end'"
    : "sleep 12 &\nhead -c 100000 /dev/zero | tr '\\0' x\necho\necho 'the end'";
  const started = Date.now();
  const text = await runCommand({ command, reason }, { cwd: os.tmpdir(), accessMode: 'full' });
  assert.ok(Date.now() - started < 10000);
  assert.match(text, /Exit code: 0/);
  assert.match(text, /Output truncated/);
  assert.match(text, /the end/);
});

test('a command can be given its own time limit within bounds', async () => {
  const command = windows ? 'Start-Sleep 30' : 'sleep 30';
  const options = { cwd: os.tmpdir(), accessMode: 'full' };
  await assert.rejects(runCommand({ command, reason, timeoutSeconds: 1 }, options), /1-second time limit/);
  await assert.rejects(runCommand({ command, reason, timeoutSeconds: 4000 }, options), /from 1 to 3600/);
});

test('a follow-up hands a running command back, and check_command collects or stops it', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-follow-up-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const commandJobs = createCommandJobs({ graceMs: 100 });
  const events = [];
  const options = { cwd, accessMode: 'full', commandJobs, onEvent: event => events.push(event) };
  const windows = process.platform === 'win32';
  const sleep = seconds => windows ? 'Start-Sleep -Seconds ' + seconds : 'sleep ' + seconds;
  const run = command => runCommand({ command, reason: 'Exercise follow-ups.' }, options);
  const id = text => /commandId (\S+?)\./.exec(text)[1];

  const slow = run(windows ? '"started"; Start-Sleep -Seconds 4; "finished"' : 'echo started; sleep 4; echo finished');
  setTimeout(() => commandJobs.interrupt(), 1500);
  const handedBack = await slow;
  assert.match(handedBack, /sent a follow-up/);
  assert.match(handedBack, /Output so far/);
  assert.equal(events.filter(event => event.status === 'succeeded').length, 0);
  // Until the model has read the follow-up, another wait returns early too.
  assert.match(await checkCommand({ commandId: id(handedBack) }, options), /still running/);
  commandJobs.resume();
  assert.match(await checkCommand({ commandId: id(handedBack) }, options), /Exit code: 0[\s\S]*started[\s\S]*finished/);
  assert.equal(events.filter(event => event.status === 'succeeded').length, 1);
  await assert.rejects(checkCommand({ commandId: id(handedBack) }, options), /No command is waiting/);

  // A command about to finish still returns its result.
  const patient = createCommandJobs({ graceMs: 20000 });
  patient.interrupt();
  assert.match(await runCommand({ command: windows ? '"quick"' : 'echo quick', reason: 'Finish at once.' },
    { ...options, commandJobs: patient }), /Exit code: 0[\s\S]*quick/);

  commandJobs.interrupt();
  const endless = await run(sleep(60));
  assert.match(await checkCommand({ commandId: id(endless), stop: true }, options), /Stopped the command/);
  assert.equal(events.at(-1).status, 'canceled');
});
