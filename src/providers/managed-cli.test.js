'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const {
  releaseFor, reportedVersion, supportsManagedCli, installManagedCli, managedExecutable, isCliInstalled
} = require('./managed-cli');

test('uses pinned official native releases for both Windows and Mac architectures', () => {
  const prefixes = { codex: '@openai/codex', claude: '@anthropic-ai/claude-code-', 'opencode-cli': '@opencode/cli-' };
  for (const [kind, prefix] of Object.entries(prefixes)) {
    for (const platform of ['darwin', 'win32']) {
      for (const arch of ['arm64', 'x64']) {
        const release = releaseFor(kind, platform, arch);
        const url = new URL(release.url);
        assert.equal(url.origin, 'https://registry.npmjs.org');
        assert.ok(url.pathname.startsWith('/' + prefix));
        assert.equal(Buffer.from(release.sha512, 'base64').length, 64);
        assert.equal(release.executable.endsWith('.exe'), platform === 'win32');
      }
    }
  }
  assert.equal(releaseFor('codex', 'win32', 'ia32'), null);
  for (const kind of ['toString', '../codex', 'custom']) assert.equal(supportsManagedCli(kind), false);
});

test('reads version output used by native CLIs', () => {
  assert.equal(reportedVersion('opencode v2.6.6\n'), '2.6.6');
  assert.equal(reportedVersion('2.1.353 (Claude Code)'), '2.1.353');
  assert.equal(reportedVersion('codex-cli 0.179.0\n'), '0.179.0');
  assert.equal(reportedVersion('invalid'), undefined);
});

test('detects OpenCode 2, skips OpenCode 1, and rejects tampered downloads before publication', {
  skip: !supportsManagedCli('opencode-cli')
}, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-managed-cli-'));
  const previous = { dir: process.env.CONVOKE_DATA_DIR, override: process.env.CONVOKE_OPENCODE_PATH };
  process.env.CONVOKE_DATA_DIR = directory;
  delete process.env.CONVOKE_OPENCODE_PATH;
  t.after(async () => {
    if (previous.dir === undefined) delete process.env.CONVOKE_DATA_DIR;
    else process.env.CONVOKE_DATA_DIR = previous.dir;
    if (previous.override !== undefined) process.env.CONVOKE_OPENCODE_PATH = previous.override;
    await fs.rm(directory, { recursive: true, force: true });
  });
  t.mock.method(require('./opencode-connection'), 'findOpenCode', async () => '/dummy/opencode');
  const capture = t.mock.method(require('./process'), 'capture', async () => 'opencode v2.6.6');
  assert.equal(await isCliInstalled('opencode-cli'), true);
  capture.mock.mockImplementation(async () => '1.3.5');
  assert.equal(await isCliInstalled('opencode-cli'), false);
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, releaseFor('opencode-cli').url);
    assert.equal(options.redirect, 'error');
    downloads++;
    return new Response('invalid archive');
  });
  const installing = installManagedCli('opencode-cli');
  assert.equal(installing, installManagedCli('opencode-cli'));
  await assert.rejects(installing, /integrity check/);
  await assert.rejects(fs.stat(managedExecutable('opencode-cli')), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(path.join(directory, 'ProviderCLIs', process.platform + '-' + process.arch)), []);
  await assert.rejects(installManagedCli('opencode-cli'), /integrity check/);
  assert.equal(downloads, 2);
});
