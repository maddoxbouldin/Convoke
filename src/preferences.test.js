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

function fixture(folder, relative, text) {
  const target = path.join(folder, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  return target;
}

test('standalone skill folders keep references, support editing, and can be reimported after removal', t => {
  const root = sandbox(t);
  const source = path.join(root, 'review-patch');
  const original = fixture(source, 'SKILL.md', 'Read references/guide.md');
  fixture(source, 'references/guide.md', 'Check each test.');
  const dataDir = path.join(root, 'profile');
  let preferences = createPreferences({ dataDir });
  const [skill] = preferences.importSkillFolder(source);
  assert.notEqual(path.dirname(skill.path), source);
  assert.equal(skill.id, 'review-patch');
  assert.equal(fs.readFileSync(path.join(path.dirname(skill.path), 'references/guide.md'), 'utf8'), 'Check each test.');
  assert.ok(preferences.promptInstructions('Use $review-patch').includes(path.dirname(skill.path)));
  assert.throws(() => preferences.importSkillFolder(source), /already exists/);
  assert.throws(() => preferences.importSkill(original), /already exists/);
  preferences.saveSkill({ ...skill, body: 'Updated', enabled: false });
  preferences = createPreferences({ dataDir });
  assert.equal(preferences.listSkills()[0].body, 'Updated');
  assert.equal(preferences.promptInstructions('Use $review-patch'), '');
  assert.deepEqual(preferences.removeSkill({ id: skill.id }), []);
  assert.equal(fs.existsSync(path.dirname(skill.path)), false);
  assert.equal(fs.readFileSync(original, 'utf8'), 'Read references/guide.md');
  assert.equal(preferences.importSkillFolder(source)[0].enabled, true);
});

test('plugin lifecycle preserves source and detached servers across restarts', t => {
  const root = sandbox(t);
  const source = path.join(root, 'remote');
  fixture(source, '.claude-plugin/plugin.json', JSON.stringify({ name: 'research', description: 'Local tools', version: '1.2',
    skills: ['./custom/deep'], mcpServers: ['./extra.json'], hooks: { SessionStart: 'unused' } }));
  fixture(source, 'extra.json', JSON.stringify({ http: { type: 'http', url: 'https://tools.invalid/mcp',
    headers: { Authorization: 'Bearer ${RESEARCH_TOKEN}' } } }));
  fixture(source, '.mcp.json', JSON.stringify({ mcpServers: { helper: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/scripts/helper.js'],
    env: { TOOL_KEY: '${TOOL_KEY}' } } } }));
  fixture(source, 'scripts/helper.js', 'throw new Error("Unexpected execution");');
  fixture(source, 'skills/notes/SKILL.md', 'Use notes.md');
  fixture(source, 'custom/deep/SKILL.md', 'Analyze a source.');
  const dataDir = path.join(root, 'profile');
  let prefs = createPreferences({ dataDir });
  const [plugin] = prefs.importPlugin(source);
  assert.deepEqual(plugin.skills, ['notes', 'deep']);
  assert.equal(prefs.listSkills()[0].pluginId, 'research');
  assert.equal(plugin.version, '1.2');
  assert.deepEqual(plugin.mcpServers, ['research--helper', 'research--http']);
  const [helper, http] = prefs.get().mcpServers;
  assert.equal(helper.enabled, false);
  assert.equal(http.enabled, false);
  assert.deepEqual(helper.envVars, ['TOOL_KEY']);
  assert.equal(http.bearerTokenEnv, 'RESEARCH_TOKEN');
  assert.deepEqual(helper.args, [path.join(plugin.path, 'scripts', 'helper.js')]);
  assert.deepEqual(prefs.listConvokeExtensions().entries[0], {
    type: 'plugin', id: 'research', name: 'research', description: 'Local tools', enabledMcpServers: [],
  });
  assert.ok(prefs.listConvokeExtensions().entries.some(entry => entry.id === 'deep' && entry.pluginId === plugin.id));
  assert.doesNotMatch(prefs.promptInstructions('Analyze a document'), /Analyze a source|Use notes.md|tools\.invalid|RESEARCH_TOKEN|helper\.js/);
  assert.match(prefs.readConvokeSkill('deep'), /Analyze a source/);
  assert.match(prefs.promptInstructions('Use $deep'), /Analyze a source/);
  prefs = createPreferences({ dataDir });
  assert.deepEqual(prefs.listPlugins(), [plugin]);
  assert.throws(() => prefs.saveSkill({ id: 'notes', name: 'Notes', body: 'Override' }), /bundled/);
  assert.throws(() => prefs.removeSkill({ id: 'notes' }), /bundled/);
  const update = values => prefs.update({ section: 'mcpServers', values });
  update([{ ...helper, enabled: true }, http]);
  assert.deepEqual(prefs.listConvokeExtensions().entries[0].enabledMcpServers, [helper.id]);
  prefs.setPluginEnabled({ id: plugin.id, enabled: false });
  assert.equal(prefs.get().mcpServers[0].enabled, false);
  assert.equal(prefs.promptInstructions('Use $deep'), '');
  assert.throws(() => prefs.readConvokeSkill('deep'), /disabled/);
  assert.throws(() => update([{ ...helper, enabled: true }]), /owning plugin/);
  prefs.setPluginEnabled({ id: plugin.id, enabled: true });
  assert.equal(prefs.get().mcpServers[0].enabled, false);
  update([helper]);
  const detached = { ...http, name: 'My replacement', enabled: true };
  update([helper, detached]);
  assert.deepEqual(prefs.removePlugin({ id: plugin.id }), []);
  assert.deepEqual(prefs.get().mcpServers, [detached]);
  assert.deepEqual(prefs.listSkills(), []);
  assert.equal(fs.existsSync(plugin.path), false);
  assert.equal(fs.existsSync(path.join(source, 'scripts/helper.js')), true);
});

test('manifest-free bundles and native OpenClaw skill directories import as portable skills', t => {
  const root = sandbox(t);
  const prefs = createPreferences({ dataDir: path.join(root, 'profile') });
  const flat = path.join(root, 'flat');
  fixture(flat, 'casings/SKILL.md', 'Read the casing guide.');
  assert.deepEqual(prefs.importPlugin(flat)[0].skills, ['casings']);
  const native = path.join(root, 'native');
  fixture(native, 'openclaw.plugin.json', JSON.stringify({ id: 'native', skills: ['./prompts'] }));
  fixture(native, 'prompts/review/SKILL.md', 'Inspect the review.');
  fixture(native, 'index.js', 'throw new Error("Unexpected execution");');
  assert.deepEqual(prefs.importPlugin(native)[1].skills, ['review']);
});

test('invalid bundles leave existing skills and MCP preferences untouched and discard staged content', t => {
  const root = sandbox(t);
  const dataDir = path.join(root, 'profile');
  const prefs = createPreferences({ dataDir });
  prefs.saveSkill({ name: 'Existing', body: 'Keep these instructions.' });
  const source = path.join(root, 'bad-bundle');
  fixture(source, 'skills/other/SKILL.md', 'Other instructions.');
  fixture(source, 'skills/existing/SKILL.md', 'Must not replace.');
  function rejects(pattern) {
    assert.throws(() => prefs.importPlugin(source), pattern);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'imports')), []);
    assert.deepEqual(prefs.listSkills().map(skill => skill.body), ['Keep these instructions.']);
    assert.deepEqual(prefs.listPlugins(), []);
    assert.deepEqual(prefs.get().mcpServers, []);
  }
  rejects(/already exists/);
  fixture(source, '.claude-plugin/plugin.json', JSON.stringify({ name: 'unsafe', skills: ['../elsewhere'] }));
  rejects(/inside/);
  fixture(source, '.claude-plugin/plugin.json', '{}');
  fixture(source, '.mcp.json', JSON.stringify({ auth: { type: 'http', url: 'https://tools.invalid', headers: { Authorization: 'Bearer literal' } } }));
  rejects(/environment reference/);
  const link = path.join(source, 'linked');
  fs.symlinkSync(dataDir, link, process.platform === 'win32' ? 'junction' : 'dir');
  rejects(/links/);
  fs.unlinkSync(link);
  const oversized = fixture(source, 'oversized.bin', '');
  fs.truncateSync(oversized, 32 * 1024 * 1024 + 1);
  rejects(/32 MiB/);
});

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
  assert.match(second.promptInstructions('No skill requested.'), /Enabled Convoke skills and plugins[\s\S]+Review a diff/);
  assert.doesNotMatch(second.promptInstructions('No skill requested.'), /Other Skill|other-skill/);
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

test('catalog discovery is bounded and keeps working past an invalid skill file', t => {
  const dataDir = sandbox(t);
  const errors = [];
  const prefs = createPreferences({ dataDir, reportError: error => errors.push(error) });
  for (let index = 0; index < 25; index++) {
    prefs.saveSkill({ name: `Skill ${index}`, description: 'Summary\n' + '📝'.repeat(185), body: 'Body contents' });
  }
  fixture(dataDir, 'skills/broken/SKILL.md', 'X'.repeat(22001));
  const prompt = prefs.promptInstructions('Work on the draft.');
  const first = prefs.listConvokeExtensions();
  assert.ok(first.entries.length > 0 && first.nextOffset < 25);
  assert.ok(Buffer.byteLength(JSON.stringify(first.entries)) <= 8000);
  assert.match(prompt, new RegExp(`call list_convoke_extensions with offset ${first.nextOffset}`));
  assert.doesNotMatch(prompt, /Body contents|broken|Summary\n/);
  const discovered = first.entries.map(entry => entry.id);
  let offset = first.nextOffset;
  while (offset !== undefined) {
    const page = prefs.listConvokeExtensions(offset);
    discovered.push(...page.entries.map(entry => entry.id));
    offset = page.nextOffset;
  }
  assert.equal(new Set(discovered).size, 25);
  assert.ok(errors.some(error => /Markdown must be text/.test(error.message)));
  assert.throws(() => prefs.readConvokeSkill('broken'), /unavailable/);
  assert.throws(() => prefs.readConvokeSkill('../preferences.json'), /exact skill ID/);
});

test('lead and sub-agent calls see the current catalog, including linked turns and direct worker chats', async t => {
  const prefs = createPreferences({ dataDir: sandbox(t) });
  prefs.saveSkill({ name: 'Review draft', description: 'Check draft wording', body: 'Review comment template.' });
  const calls = [];
  const selection = { provider: 'codex', model: 'fixture' };
  const worker = { ...selection, id: 'reviewer', label: 'Reviewer', instructions: 'Review the greeting.' };
  const orchestrator = createOrchestrator({ getInstructions: prefs.promptInstructions, providers: {
    list: async () => [{ id: 'codex', models: [{ id: 'fixture' }] }],
    run: async options => { calls.push(options); return { text: 'Ready' }; },
  } });
  const run = options => orchestrator.run({ lead: selection, text: 'Review my draft.', ...options });
  await run({ workers: [worker], nativeSession: { history: [] } });
  await run({ directWorker: worker });
  assert.deepEqual(calls.map(call => call.sessionInfo.phase), ['worker', 'synthesis', 'agent_chat']);
  for (const call of calls) {
    const context = call.nativeSession?.instructions || call.prompt;
    assert.match(context, /Check draft wording/);
    assert.doesNotMatch(context, /Review comment template/);
  }
  assert.equal(calls[1].prompt, 'Review my draft.');
  prefs.saveSkill({ name: 'Review draft', id: 'review-draft', description: 'Check draft wording', body: 'Review comment template.', enabled: false });
  await run({ nativeSession: { id: 'fixture-native', history: [] } });
  assert.equal(calls.at(-1).nativeSession.id, 'fixture-native');
  assert.doesNotMatch(calls.at(-1).nativeSession.instructions, /Review draft|Check draft wording|Review comment template/);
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

test('dictation defaults to automatic and remembers a selected model', t => {
  const dataDir = sandbox(t);
  fs.writeFileSync(path.join(dataDir, 'preferences.json'), JSON.stringify({ personalization: { tone: 'direct' } }));
  const preferences = createPreferences({ dataDir });
  const update = dictationModel => preferences.update({ section: 'personalization', values: { dictationModel } });
  assert.equal(preferences.get().personalization.dictationModel, 'auto');
  assert.equal(preferences.get().personalization.openAiDictationModel, 'gpt-transcribe');
  assert.equal(preferences.get().personalization.trimDictationSilence, false);
  assert.equal(update('base').personalization.dictationModel, 'base');
  assert.equal(update('small').personalization.dictationModel, 'small');
  assert.equal(update('turbo').personalization.dictationModel, 'turbo');
  assert.equal(update('openai').personalization.dictationModel, 'openai');
  assert.throws(() => update('unknown'), /dictation model/);
  const setOpenAi = openAiDictationModel => preferences.update({ section: 'personalization', values: { openAiDictationModel } });
  assert.equal(setOpenAi('gpt-4o-mini-transcribe').personalization.openAiDictationModel, 'gpt-4o-mini-transcribe');
  assert.equal(preferences.update({ section: 'personalization', values: { trimDictationSilence: true } }).personalization.trimDictationSilence, true);
  assert.throws(() => setOpenAi('unknown'), /OpenAI dictation model/);
  const reopened = createPreferences({ dataDir }).get().personalization;
  assert.equal(reopened.dictationModel, 'openai');
  assert.equal(reopened.openAiDictationModel, 'gpt-4o-mini-transcribe');
  assert.equal(reopened.trimDictationSilence, true);
  assert.equal(reopened.tone, 'direct');
});

test('next message suggestions default on and remember opt-out', t => {
  const dataDir = sandbox(t);
  const preferences = createPreferences({ dataDir });
  assert.equal(preferences.get().personalization.messageSuggestions, true);
  preferences.update({ section: 'personalization', values: { messageSuggestions: false } });
  assert.equal(createPreferences({ dataDir }).get().personalization.messageSuggestions, false);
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

test('native usage logging defaults off and requires an explicit opt-in', t => {
  const dataDir = sandbox(t);
  const open = () => createPreferences({ dataDir });
  assert.equal(open().get().personalization.logNativeUsage, false);
  fs.writeFileSync(path.join(dataDir, 'preferences.json'), JSON.stringify({ personalization: { nativeSessions: false } }));
  const preferences = open();
  assert.equal(preferences.get().personalization.logNativeUsage, false);
  const update = logNativeUsage => preferences.update({ section: 'personalization', values: { logNativeUsage } });
  assert.equal(update('true').personalization.logNativeUsage, false);
  assert.equal(update(true).personalization.logNativeUsage, true);
  assert.equal(open().get().personalization.logNativeUsage, true);
  assert.equal(open().get().personalization.nativeSessions, false);
  assert.equal(update(false).personalization.logNativeUsage, false);
  assert.equal(open().get().personalization.logNativeUsage, false);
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

test('provider layout defaults to compact and survives appearance edits and restarts', t => {
  const dataDir = sandbox(t);
  const preferences = createPreferences({ dataDir });
  const update = values => preferences.update({ section: 'appearance', values }).appearance;
  assert.equal(preferences.get().appearance.providerLayout, 'compact');
  assert.equal(update({ providerLayout: 'expanded' }).providerLayout, 'expanded');
  assert.equal(update({ theme: 'light' }).providerLayout, 'expanded');
  assert.throws(() => update({ providerLayout: 'invalid' }), /provider layout/);
  assert.equal(createPreferences({ dataDir }).get().appearance.providerLayout, 'expanded');
  update({ providerLayout: 'compact' });
  assert.equal(createPreferences({ dataDir }).get().appearance.providerLayout, 'compact');
});

test('appearance defaults to Dark with Drift and preserves saved choices', t => {
  const dataDir = sandbox(t);
  const stored = { backgroundColor: '#102030', foregroundColor: '#efffff', fontFamily: 'Cascadia Code' };
  const migrated = { ...stored, providerLayout: 'compact', theme: 'dark', themePreset: 'default', backgroundAnimation: 'drift', backgroundAnimationOpacity: 50 };
  fs.writeFileSync(path.join(dataDir, 'preferences.json'), JSON.stringify({ appearance: stored }));
  const preferences = createPreferences({ dataDir });
  const update = values => preferences.update({ section: 'appearance', values }).appearance;
  assert.deepEqual(preferences.get().appearance, { ...migrated, vantaEnabled: true, vantaColor: '', vantaBackgroundColor: '' });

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
  assert.equal(preferences.get().appearance.vantaEnabled, true);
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
    ...appearance, providerLayout: 'compact', backgroundAnimation: 'drift', backgroundAnimationOpacity: 50,
    backgroundColor: '', foregroundColor: '', vantaBackgroundColor: '',
  });
  assert.throws(() => preferences.update({ section: 'appearance', values: { backgroundAnimation: 'ripples' } }), /background animation/);
});

test('screen streaming starts disabled for an existing profile and persists partial changes', t => {
  const dataDir = sandbox(t);
  fixture(dataDir, 'preferences.json', JSON.stringify({ appearance: { theme: 'light' } }));
  const preferences = createPreferences({ dataDir });
  const update = values => preferences.update({ section: 'screenStreaming', values }).screenStreaming;
  assert.deepEqual(preferences.get().screenStreaming, {
    enabled: false, fps: 8, bandwidthKbps: 3000, maxWidth: 1280, quality: 70,
  });
  const tuning = { fps: 15, bandwidthKbps: 8500, maxWidth: 1920, quality: 85 };
  assert.deepEqual(update(tuning), { enabled: false, ...tuning });
  assert.deepEqual(update({ enabled: true }), { enabled: true, ...tuning });
  const reopened = createPreferences({ dataDir }).get();
  assert.deepEqual(reopened.screenStreaming, { enabled: true, ...tuning });
  assert.equal(reopened.appearance.theme, 'light');
  assert.deepEqual(update({ enabled: false }), { enabled: false, ...tuning });
});

test('screen streaming rejects invalid values before changing or saving the opt-in', t => {
  const dataDir = sandbox(t);
  const preferences = createPreferences({ dataDir });
  const update = values => preferences.update({ section: 'screenStreaming', values }).screenStreaming;
  const limits = { fps: 20, bandwidthKbps: 20000, maxWidth: 640, quality: 40 };
  update(limits);
  assert.throws(() => update({ enabled: 'true' }), /screen streaming setting/);
  assert.throws(() => update({ enabled: true, fps: 19 }), /frame rate/);
  assert.throws(() => update({ enabled: true, bandwidthKbps: 20001 }), /bandwidth limit/);
  assert.throws(() => update({ enabled: true, maxWidth: 639 }), /longest edge/);
  assert.throws(() => update({ enabled: true, quality: 40.5 }), /JPEG quality/);
  assert.deepEqual(preferences.get().screenStreaming, { enabled: false, ...limits });
  assert.deepEqual(createPreferences({ dataDir }).get().screenStreaming, { enabled: false, ...limits });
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

test('bulk skill picker and .skills inbox import independently, preserve supporting files and skip conflicts', async t => {
  const dataDir = sandbox(t);
  const prefs = createPreferences({ dataDir });
  const inbox = prefs.skillsInbox();
  assert.equal(path.basename(inbox), '.skills');
  fixture(inbox, 'alpha/SKILL.md', 'Read guide.md');
  fixture(inbox, 'alpha/guide.md', 'Kept');
  fixture(inbox, 'beta/SKILL.md', 'Second');
  fixture(inbox, 'third.md', 'Third');
  fixture(inbox, 'invalid/other.md', 'Missing skill');
  fixture(inbox, '.DS_Store', 'Ignore');
  const result = await prefs.importDroppedSkills();
  assert.equal(result.imported, 3);
  assert.deepEqual(result.errors.map(item => item.name), ['invalid']);
  assert.deepEqual(result.entries.map(item => item.id), ['alpha', 'beta', 'third']);
  assert.equal(fs.readFileSync(path.join(path.dirname(result.entries[0].path), 'guide.md'), 'utf8'), 'Kept');
  fixture(inbox, 'alpha/SKILL.md', 'Do not overwrite');
  assert.equal((await prefs.importDroppedSkills()).imported, 0);
  assert.match(prefs.readConvokeSkill('alpha'), /Read guide/);
  const paths = ['four', 'five'].map(name => path.dirname(fixture(dataDir, name + '/SKILL.md', name)));
  assert.equal((await prefs.importSkills(paths)).imported, 2);
  assert.equal(createPreferences({ dataDir }).listSkills().length, 5);
});
