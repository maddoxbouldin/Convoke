'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createPreferences } = require('./preferences');
const palette = require('./renderer/appearance-palette');
const { createOrchestrator } = require('./orchestration');
const git = require('./workbench/git');

function sandbox(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-preferences-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test('preferences, Markdown instructions, and enabled skills persist across app starts', async t => {
  const dataDir = sandbox(t);
  const first = createPreferences({ dataDir });
  assert.equal(first.promptInstructions('Hi'), '');
  first.update({ section: 'appearance', values: { theme: 'dark', backgroundColor: '#102030', foregroundColor: '#efffff', fontFamily: 'Cascadia Code' } });
  first.update({ section: 'personalization', values: { tone: 'direct', replyStyle: 'concise', instructions: 'Use Windows examples.' } });
  first.update({ section: 'shortcuts', values: { search: { accelerator: 'Ctrl+Alt+F', enabled: false } } });
  assert.throws(() => first.update({ section: 'shortcuts', values: { search: { accelerator: 'Ctrl+N', enabled: true } } }), /already in use/);
  assert.throws(() => first.update({ section: 'appearance', values: { backgroundColor: 'url(file:///C:/private)' } }), /hexadecimal/);
  first.saveAgentInstructions({ text: '# Instructions\nCheck assumptions.' });
  first.saveSkill({ name: 'Review Changes', description: 'Review a diff', body: 'Read each changed test.', enabled: true });
  first.saveSkill({ name: 'Other Skill', body: 'Other instructions.', enabled: false });
  const second = createPreferences({ dataDir });
  assert.deepEqual(second.get(), first.get());
  assert.equal(second.getAgentInstructions().text, '# Instructions\nCheck assumptions.');
  assert.doesNotMatch(second.promptInstructions('No skill requested.'), /Read each changed test/);
  assert.match(second.promptInstructions('Use $review-changes and $other-skill.'), /Read each changed test/);
  assert.doesNotMatch(second.promptInstructions('Use $other-skill.'), /Other instructions/);
  const calls = [];
  const orchestrator = createOrchestrator({ getInstructions: second.promptInstructions, providers: {
    list: async () => [{ id: 'codex', models: [{ id: 'model' }] }],
    run: async options => { calls.push(options); return { text: 'Ready' }; },
  } });
  await orchestrator.run({ lead: { provider: 'codex', model: 'model' }, text: 'Use $review-changes.' });
  assert.match(calls[0].prompt, /Check assumptions[\s\S]+Read each changed test/);
  assert.match(calls[0].prompt, /Keep replies concise/);
  const skill = second.listSkills().find(item => item.id === 'review-changes');
  const extra = path.join(path.dirname(skill.path), 'notes.txt');
  fs.writeFileSync(extra, 'Keep');
  second.removeSkill({ id: skill.id });
  assert.ok(fs.existsSync(extra));
});

test('palette edits validate contrast before writing and support atomic changes to both colors', t => {
  const dataDir = sandbox(t);
  const preferences = createPreferences({ dataDir });
  const update = values => preferences.update({ section: 'appearance', values });
  update({ theme: 'light' });
  const saved = fs.readFileSync(path.join(dataDir, 'preferences.json'), 'utf8');
  assert.throws(() => update({ backgroundColor: '#232322' }), /4\.5:1 contrast/);
  assert.throws(() => update({ backgroundColor: '#ffffff', foregroundColor: '#777777' }), /4\.5:1 contrast/);
  assert.equal(fs.readFileSync(path.join(dataDir, 'preferences.json'), 'utf8'), saved);
  assert.equal(preferences.get().appearance.backgroundColor, '');
  assert.equal(update({ backgroundColor: '#232322', foregroundColor: '#ffffff' }).appearance.foregroundColor, '#ffffff');
  assert.equal(update({ backgroundColor: '#ffffff', foregroundColor: '#767676' }).appearance.foregroundColor, '#767676');
  assert.ok(palette.blendScale('#ffffff', '#767676') < 1);
  assert.equal(palette.blendScale('#ffffff', '#000000'), 1);
});

test('older profiles default to steering and can save queue as the follow-up behavior', t => {
  const dataDir = sandbox(t);
  fs.writeFileSync(path.join(dataDir, 'preferences.json'), JSON.stringify({ personalization: { tone: 'direct' } }));
  const preferences = createPreferences({ dataDir });
  assert.equal(preferences.get().personalization.followUpBehavior, 'steer');
  preferences.update({ section: 'personalization', values: { followUpBehavior: 'queue' } });
  assert.throws(() => preferences.update({ section: 'personalization', values: { followUpBehavior: 'other' } }), /follow-up behavior/);
  const reopened = createPreferences({ dataDir });
  assert.equal(reopened.get().personalization.followUpBehavior, 'queue');
  assert.equal(reopened.get().personalization.tone, 'direct');
});

test('the chat list hides sub-agents by default and remembers the setting', t => {
  const dataDir = sandbox(t);
  fs.writeFileSync(path.join(dataDir, 'preferences.json'), JSON.stringify({ personalization: { tone: 'direct' } }));
  const preferences = createPreferences({ dataDir });
  assert.equal(preferences.get().personalization.showSidebarAgents, false);
  preferences.update({ section: 'personalization', values: { showSidebarAgents: true } });
  const reopened = createPreferences({ dataDir });
  assert.equal(reopened.get().personalization.showSidebarAgents, true);
  assert.equal(reopened.get().personalization.tone, 'direct');
  assert.equal(reopened.update({ section: 'personalization', values: { showSidebarAgents: false } }).personalization.showSidebarAgents, false);
});

test('System permits a single override in the readable mode and legacy colors can be reset', t => {
  const dataDir = sandbox(t);
  fs.writeFileSync(path.join(dataDir, 'preferences.json'), JSON.stringify({
    appearance: { theme: 'dark', backgroundColor: '#232322', foregroundColor: '#252524', fontFamily: 'Segoe UI' },
  }));
  const preferences = createPreferences({ dataDir });
  const update = values => preferences.update({ section: 'appearance', values });
  const legacy = preferences.get().appearance;
  assert.equal(legacy.foregroundColor, '#252524');
  assert.equal(palette.forMode(legacy, 'dark').readable, false);
  assert.equal(update({ fontFamily: 'Aptos' }).appearance.fontFamily, 'Aptos');
  const reset = update({ backgroundColor: '', foregroundColor: '' }).appearance;
  assert.equal(palette.forMode(reset, 'dark').readable, true);
  assert.equal(reset.fontFamily, 'Aptos');
  const system = update({ theme: 'system', backgroundColor: '#000000' }).appearance;
  assert.equal(palette.forMode(system, 'light').readable, false);
  assert.equal(palette.forMode(system, 'dark').readable, true);
  assert.throws(() => update({ foregroundColor: '#101010' }), /4\.5:1 contrast/);
});

test('appearance defaults to Dark with animation off and preserves saved choices', t => {
  const dataDir = sandbox(t);
  const stored = { backgroundColor: '#102030', foregroundColor: '#efffff', fontFamily: 'Cascadia Code' };
  const migrated = { ...stored, theme: 'dark', themePreset: 'default', backgroundAnimation: 'drift', backgroundAnimationOpacity: 50 };
  fs.writeFileSync(path.join(dataDir, 'preferences.json'), JSON.stringify({ appearance: stored }));
  const preferences = createPreferences({ dataDir });
  const update = values => preferences.update({ section: 'appearance', values }).appearance;
  assert.deepEqual(preferences.get().appearance, { ...migrated, vantaEnabled: false, vantaColor: '', vantaBackgroundColor: '' });

  const custom = { vantaEnabled: false, vantaColor: '#301d50', vantaBackgroundColor: '#301d50', backgroundAnimationOpacity: 0 };
  assert.deepEqual(update(custom), { ...migrated, ...custom });
  assert.throws(() => update({ vantaColor: 'red' }), /six-digit hexadecimal/);
  assert.throws(() => update({ vantaBackgroundColor: '#123' }), /six-digit hexadecimal/);
  assert.throws(() => update({ vantaEnabled: 'false' }), /Vanta animation/);
  for (const invalid of [-1, 101, 37.5, '50', null]) {
    assert.throws(() => update({ backgroundAnimationOpacity: invalid }), /opacity from 0% to 100%/);
  }
  assert.deepEqual(createPreferences({ dataDir }).get().appearance, { ...migrated, ...custom });

  assert.equal(update({ vantaEnabled: true }).vantaColor, custom.vantaColor);
  assert.deepEqual(update({ vantaColor: '', vantaBackgroundColor: '', backgroundAnimationOpacity: 100 }),
    { ...migrated, vantaEnabled: true, vantaColor: '', vantaBackgroundColor: '', backgroundAnimationOpacity: 100 });
  assert.deepEqual(createPreferences({ dataDir }).get().appearance, preferences.get().appearance);
  for (const theme of ['light', 'system']) {
    const expected = update({ theme });
    assert.equal(expected.theme, theme);
    assert.deepEqual(createPreferences({ dataDir }).get().appearance, expected);
  }
});

test('theme presets follow both color modes and preserve custom colors and animation choices', t => {
  const dataDir = sandbox(t);
  const preferences = createPreferences({ dataDir });
  assert.equal(preferences.get().appearance.theme, 'dark');
  assert.equal(preferences.get().appearance.vantaEnabled, false);
  assert.equal(preferences.get().appearance.backgroundAnimation, 'drift');
  assert.equal(preferences.get().appearance.backgroundAnimationOpacity, 50);
  const update = values => preferences.update({ section: 'appearance', values }).appearance;
  for (const themePreset of Object.keys(palette.presets)) {
    const pairs = palette.checks({ theme: 'system', themePreset });
    assert.ok(pairs.every(pair => pair.readable), themePreset);
    assert.notEqual(pairs[0].backgroundColor, pairs[1].backgroundColor);
  }

  const custom = update({ themePreset: 'forest', backgroundColor: '#101617', foregroundColor: '#fafafa', backgroundAnimation: 'waves' });
  assert.equal(palette.forMode(custom, 'light').backgroundColor, '#101617');
  assert.equal(update({ themePreset: 'ocean', vantaEnabled: false }).foregroundColor, '#fafafa');
  assert.throws(() => update({ themePreset: 'invalid' }), /theme preset/);
  assert.throws(() => update({ backgroundAnimation: 'invalid' }), /background animation/);
  const reopened = createPreferences({ dataDir }).get().appearance;
  assert.equal(reopened.themePreset, 'ocean');
  assert.equal(reopened.backgroundAnimation, 'waves');
  assert.equal(reopened.vantaEnabled, false);
  assert.equal(reopened.backgroundColor, '#101617');
  assert.equal(palette.forMode(update({ backgroundColor: '', foregroundColor: '' }), 'dark').backgroundColor,
    palette.presets.ocean.dark.backgroundColor);
});

test('saved Ripples preferences fall back to Drift and preserve the rest of Appearance', t => {
  const dataDir = sandbox(t);
  const appearance = { theme: 'dark', themePreset: 'lavender', vantaEnabled: false, fontFamily: 'Georgia', vantaColor: '#402862' };
  fs.writeFileSync(path.join(dataDir, 'preferences.json'), JSON.stringify({
    appearance: { ...appearance, backgroundAnimation: 'ripples' },
  }));
  const preferences = createPreferences({ dataDir, reportError: error => assert.fail(error.message) });
  assert.deepEqual(preferences.get().appearance, {
    ...appearance, backgroundAnimation: 'drift', backgroundAnimationOpacity: 50,
    backgroundColor: '', foregroundColor: '', vantaBackgroundColor: '',
  });
  assert.throws(() => preferences.update({ section: 'appearance', values: { backgroundAnimation: 'ripples' } }), /background animation/);
});

test('Git preferences apply to worktrees, squash merges, and protected pushes', async t => {
  const root = sandbox(t);
  const repo = path.join(root, 'repo');
  const bare = path.join(root, 'repo.git');
  fs.mkdirSync(repo);
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  run(repo, 'init', '-b', 'main');
  run(repo, 'config', 'user.name', 'Convoke Test');
  run(repo, 'config', 'user.email', 'test@convoke.invalid');
  run(repo, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  run(repo, 'add', '.');
  run(repo, 'commit', '-m', 'Base');
  const start = run(repo, 'rev-parse', 'HEAD');
  run(root, 'init', '--bare', bare);
  run(repo, 'remote', 'add', 'backup', bare);
  const prefs = { remote: 'backup', defaultBranch: 'main', branchPrefix: 'work/', mergeMethod: 'squash', forcePush: true };
  assert.equal((await git.status(repo, prefs)).remoteConfigured, true);
  await git.pushBranch(repo, { branch: 'main', remote: 'backup', expectedTip: '', forceLease: true }, prefs);
  assert.equal(run(bare, 'rev-parse', 'refs/heads/main'), start);
  const tree = await git.createWorktree(repo, root, { branch: 'settings-test' }, prefs);
  assert.equal(tree.branch, 'work/settings-test');
  fs.writeFileSync(path.join(tree.path, 'new.txt'), 'change\n');
  run(tree.path, 'add', '.');
  run(tree.path, 'commit', '-m', 'Worktree change');
  const workCommit = run(tree.path, 'rev-parse', 'HEAD');
  await git.mergeBranch(repo, { branch: tree.branch, into: 'main', method: 'squash' }, prefs);
  assert.equal(run(repo, 'rev-parse', 'HEAD'), start);
  assert.match(run(repo, 'diff', '--cached', '--name-only'), /new\.txt/);
  run(bare, 'fetch', repo, tree.branch);
  run(bare, 'update-ref', 'refs/heads/main', workCommit);
  await assert.rejects(git.pushBranch(repo, { branch: 'main', remote: 'backup', expectedTip: start, forceLease: true }, prefs), /rejected|failed|stale/i);
  assert.equal(run(bare, 'rev-parse', 'refs/heads/main'), workCommit);
});
