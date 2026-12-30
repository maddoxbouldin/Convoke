'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const SHORTCUTS = require('./renderer/shortcut-bindings');
const palette = require('./renderer/appearance-palette');
const { localModelIds } = require('./dictation/runtime');
const { defaultOpenAiModel, openAiModels } = require('./dictation/cloud');
const { createImportLibrary } = require('./plugin-import');

const openAiDictationIds = openAiModels.map(model => model.id);

const defaults = {
  appearance: { providerLayout: 'compact', theme: 'dark', themePreset: 'default', backgroundColor: '', foregroundColor: '', fontFamily: '',
    vantaEnabled: true, backgroundAnimation: palette.defaultAnimation, backgroundAnimationOpacity: palette.defaultAnimationOpacity,
    vantaColor: '', vantaBackgroundColor: '' },
  personalization: { messageSuggestions: true, replyStyle: 'default', tone: 'default', instructions: '', followUpBehavior: 'steer', dictationModel: 'auto',
    openAiDictationModel: defaultOpenAiModel, trimDictationSilence: false,
    nativeSessions: true, groupNativeSessions: true, logNativeUsage: false, showSidebarAgents: false,
    sessionTracking: true, crashRecovery: true, reconnect: true },
  screenStreaming: { enabled: false, fps: 8, bandwidthKbps: 3000, maxWidth: 1280, quality: 70 },
  git: { defaultBranch: '', branchPrefix: '', remote: 'origin', mergeMethod: 'merge', forcePush: false },
  shortcuts: Object.fromEntries(Object.entries(SHORTCUTS).map(([id, item]) => [id, { enabled: true, accelerator: item.accelerator }])),
  mcpServers: [],
};

const skillIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const fontPattern = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]{0,59}$/u;
const shortcutPattern = /^(?:Ctrl\+)?(?:Alt\+)?(?:Shift\+)?(?:Win\+|Meta\+)?(?:[\p{L}\p{N}\p{P}\p{S}]|[A-Za-z][A-Za-z0-9]{1,20})$/u;
const instructionTemplate = '# Convoke agent instructions\n';
const extensionPageBytes = 8000;

function replaceFile(file, text) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx', flush: true });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function bounded(value, max, label) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw new Error(`${label} must be text up to ${max.toLocaleString()} characters.`);
  return value;
}

function option(value, choices, label) {
  if (!choices.includes(value)) throw new Error(`Choose a valid ${label}.`);
  return value;
}

function integerInRange(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Enter ${label} from ${min} to ${max}.`);
  }
  return value;
}

function gitRef(value, label, suffix = '') {
  const clean = bounded(value, 128, label).trim();
  const ref = clean + suffix;
  if (clean && (!/^[a-z0-9][a-z0-9._/-]*$/i.test(ref) || ref.includes('..') || ref.includes('//') ||
    ref.endsWith('.') || ref.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock')))) {
    throw new Error(`${label} contains characters Git cannot use in a branch name.`);
  }
  return clean;
}

function normalize(section, values, current, normalizeMcpServers) {
  if (section === 'mcpServers') return normalizeMcpServers(values);
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Choose a settings section and enter its values.');
  const result = { ...current, ...values };
  switch (section) {
    case 'appearance': {
      const { theme, themePreset, backgroundColor, foregroundColor, fontFamily,
        vantaEnabled, backgroundAnimation, backgroundAnimationOpacity, vantaColor, vantaBackgroundColor } = result;
      if ([backgroundColor, foregroundColor, vantaColor, vantaBackgroundColor].some(color => color !== '' && !palette.isHexColor(color))) {
        throw new Error('Enter colors as six-digit hexadecimal values.');
      }
      if (fontFamily !== '' && (typeof fontFamily !== 'string' || !fontPattern.test(fontFamily))) throw new Error('Enter one font family.');
      if (typeof vantaEnabled !== 'boolean') throw new Error('Choose whether to show the Vanta animation.');
      if (!Number.isInteger(backgroundAnimationOpacity) || backgroundAnimationOpacity < 0 || backgroundAnimationOpacity > 100) {
        throw new Error('Choose an animation opacity from 0% to 100%.');
      }
      return { providerLayout: option(result.providerLayout, ['compact', 'expanded'], 'provider layout'),
        theme: option(theme, ['system', 'light', 'dark'], 'color mode'),
        themePreset: option(themePreset, Object.keys(palette.presets), 'theme preset'), backgroundColor, foregroundColor, fontFamily,
        vantaEnabled, backgroundAnimation: option(backgroundAnimation, Object.keys(palette.animationStyles), 'background animation'),
        backgroundAnimationOpacity, vantaColor, vantaBackgroundColor };
    }
    case 'personalization':
      return { messageSuggestions: result.messageSuggestions !== false, replyStyle: option(result.replyStyle, ['default', 'concise', 'detailed'], 'reply length'),
        tone: option(result.tone, ['default', 'direct', 'friendly', 'technical'], 'tone'),
        instructions: bounded(result.instructions, 12000, 'Reply instructions'),
        followUpBehavior: option(result.followUpBehavior, ['steer', 'queue'], 'follow-up behavior'),
        dictationModel: option(result.dictationModel, ['auto', ...localModelIds, 'openai'], 'dictation model'),
        openAiDictationModel: option(result.openAiDictationModel, openAiDictationIds, 'OpenAI dictation model'),
        trimDictationSilence: result.trimDictationSilence === true,
        nativeSessions: result.nativeSessions !== false, groupNativeSessions: result.groupNativeSessions !== false,
        logNativeUsage: result.logNativeUsage === true,
        showSidebarAgents: result.showSidebarAgents === true,
        sessionTracking: result.sessionTracking !== false, crashRecovery: result.crashRecovery !== false,
        reconnect: result.reconnect !== false };
    case 'screenStreaming':
      return {
        enabled: option(result.enabled, [true, false], 'screen streaming setting'),
        fps: option(result.fps, [1, 3, 5, 8, 10, 15, 20], 'frame rate'),
        bandwidthKbps: integerInRange(result.bandwidthKbps, 500, 20000, 'a bandwidth limit in kbps'),
        maxWidth: integerInRange(result.maxWidth, 640, 2560, 'a longest edge in pixels'),
        quality: integerInRange(result.quality, 40, 90, 'a JPEG quality'),
      };
    case 'git':
      return { defaultBranch: gitRef(result.defaultBranch, 'Default branch'), branchPrefix: gitRef(result.branchPrefix, 'Branch prefix', 'branch'),
        remote: gitRef(result.remote, 'Git remote') || 'origin', mergeMethod: option(result.mergeMethod, ['merge', 'squash', 'ff-only'], 'merge method'),
        forcePush: result.forcePush === true };
    case 'shortcuts': {
      const configured = {};
      const seen = new Set();
      for (const id of Object.keys(SHORTCUTS)) {
        const binding = { ...current[id], ...values[id] };
        const accelerator = binding.accelerator;
        if (typeof accelerator !== 'string' || !shortcutPattern.test(accelerator) || /^(?:Escape|Tab)$/i.test(accelerator) || /(?:^|\+)(?:Control|Alt|Shift|Meta|Win)$/i.test(accelerator)) {
          throw new Error('Choose a shortcut with a key or modifier combination.');
        }
        if (id !== 'send' && !/\+|^F\d{1,2}$/iu.test(accelerator)) throw new Error('App-wide shortcuts need a modifier or a function key.');
        const normalized = accelerator.toLowerCase().replace('meta+', 'win+');
        if (binding.enabled === true && seen.has(normalized)) throw new Error('That shortcut is already in use.');
        configured[id] = { enabled: binding.enabled === true, accelerator };
        if (binding.enabled === true) seen.add(normalized);
      }
      return configured;
    }
    default:
      throw new Error('Unknown settings section.');
  }
}

function readText(file, limit) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink()) return '';
  if (stat.size > limit * 4) throw new Error('The Markdown file is too large.');
  return bounded(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), limit, 'Markdown');
}

function readSkill(markdown) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  const data = {};
  if (header) for (const line of header[1].split(/\r?\n/)) {
    const pair = /^(name|description|enabled):\s*(.*)$/.exec(line);
    if (!pair) continue;
    try { data[pair[1]] = JSON.parse(pair[2]); } catch { data[pair[1]] = pair[2].replace(/^'|'$/g, ''); }
  }
  return { ...data, body: markdown.slice(header?.[0].length ?? 0).trim(), enabled: data.enabled !== false };
}

function readSkillFile(file, fallback) {
  const markdown = readText(file, 22000);
  if (!markdown) return null;
  const data = readSkill(markdown);
  return { ...data, name: typeof data.name === 'string' ? data.name : fallback,
    description: typeof data.description === 'string' ? data.description : '', path: file };
}

function skillInstructions(skill) {
  return `Skill $${skill.id}\nSkill directory: ${path.dirname(skill.path)}\n${skill.body}`;
}

function catalogText(value, limit) {
  return typeof value === 'string' ? value.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, limit) : '';
}

function createPreferences({ dataDir, normalizeMcpServers = values => values, reportError = console.error }) {
  const file = path.join(dataDir, 'preferences.json');
  const markdownFile = path.join(dataDir, 'AGENTS.md');
  const skillsDir = path.join(dataDir, 'skills');
  let current = structuredClone(defaults);
  let imports = [];
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(stored.imports)) imports = stored.imports;
    for (const section of Object.keys(defaults)) {
      let values = stored[section];
      if (values == null) continue;
      if (section === 'appearance' && values.backgroundAnimation === 'ripples') {
        values = { ...values, backgroundAnimation: defaults.appearance.backgroundAnimation };
      }
      try { current[section] = normalize(section, values, current[section], normalizeMcpServers); }
      catch (error) { reportError(error); }
    }
  } catch (error) { if (error.code !== 'ENOENT') reportError(error); }
  if (!fs.lstatSync(markdownFile, { throwIfNoEntry: false })) fs.writeFileSync(markdownFile, instructionTemplate, { encoding: 'utf8', flag: 'wx' });

  function get() { return structuredClone(current); }

  function persist(after, entries) {
    replaceFile(file, JSON.stringify({ version: 1, ...after, imports: entries }, null, 2));
    current = after;
    imports = entries;
  }

  const library = createImportLibrary({ dataDir, readSkillFile, localSkills: listLocalSkills,
    registry: () => imports, servers: () => current.mcpServers,
    commit: (entries, mcpServers) => persist({ ...current, mcpServers }, entries) });

  function update({ section, values } = {}) {
    if (!Object.hasOwn(defaults, section)) throw new Error('Unknown settings section.');
    const next = normalize(section, values, current[section], normalizeMcpServers);
    if (section === 'appearance' && (Object.hasOwn(values, 'backgroundColor') || Object.hasOwn(values, 'foregroundColor')) &&
      !palette.checks(next).some(pair => pair.readable)) {
      throw new Error(`Choose colors with at least ${palette.minimumContrast}:1 contrast.`);
    }
    const after = { ...current, [section]: next };
    let entries = imports;
    if (section === 'mcpServers' && imports.length) {
      const ids = new Set(next.map(server => server.id));
      entries = imports.map(entry => {
        if (!entry.enabled && next.some(server => server.enabled && entry.mcpServers.includes(server.id))) {
          throw new Error('Enable the owning plugin before enabling its MCP server.');
        }
        return { ...entry, mcpServers: entry.mcpServers.filter(id => ids.has(id)) };
      });
    }
    persist(after, entries);
    return get();
  }

  function getAgentInstructions() { return { text: readText(markdownFile, 40000), path: markdownFile }; }

  function saveAgentInstructions({ text } = {}) {
    replaceFile(markdownFile, bounded(text, 40000, 'AGENTS.md'));
    return getAgentInstructions();
  }

  function skillFolder(id) {
    if (typeof id !== 'string' || id.length > 64 || !skillIdPattern.test(id)) throw new Error('Choose a valid skill name.');
    const folder = path.join(skillsDir, id);
    const existing = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) throw new Error('This skill directory is unavailable.');
    return folder;
  }

  function hasLocalSkillsDirectory() {
    const directory = fs.lstatSync(skillsDir, { throwIfNoEntry: false });
    return directory?.isDirectory() && !directory.isSymbolicLink();
  }

  function readLocalSkill(id) {
    const data = readSkillFile(path.join(skillFolder(id), 'SKILL.md'), id);
    return data && { id, ...data };
  }

  function listLocalSkills(read = load => load()) {
    if (!hasLocalSkillsDirectory()) return [];
    return fs.readdirSync(skillsDir, { withFileTypes: true }).filter(item => item.isDirectory() && item.name.length <= 64 && skillIdPattern.test(item.name))
      .map(item => read(() => readLocalSkill(item.name))).filter(Boolean);
  }

  function listSkills() { return [...listLocalSkills(), ...library.listSkills()].sort((a, b) => a.name.localeCompare(b.name)); }

  function saveSkill({ id, name, description, body, enabled = true } = {}) {
    const title = bounded(name, 100, 'Skill name').trim();
    const overview = bounded(description ?? '', 400, 'Description').trim();
    const content = bounded(body, 20000, 'Skill instructions').trim();
    if (!title || !content) throw new Error('Enter a skill name and instructions.');
    const key = id ?? title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64).replace(/-$/, '');
    const directory = fs.lstatSync(skillsDir, { throwIfNoEntry: false });
    if (directory && (!directory.isDirectory() || directory.isSymbolicLink())) throw new Error('The skills directory is unavailable.');
    const imported = library.editableFile(key);
    const file = imported ?? path.join(skillFolder(key), 'SKILL.md');
    if (!id && fs.existsSync(file)) throw new Error('A skill with this name already exists. Edit it from the list.');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    replaceFile(file, `---\nname: ${JSON.stringify(title)}\ndescription: ${JSON.stringify(overview)}\nenabled: ${enabled === true}\n---\n\n${content}\n`);
    return listSkills();
  }

  function removeSkill({ id } = {}) {
    if (library.editableFile(id)) {
      library.remove(library.owner(id));
      return listSkills();
    }
    const folder = skillFolder(id);
    const file = path.join(folder, 'SKILL.md');
    if (fs.lstatSync(skillsDir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('The skills directory is unavailable.');
    fs.rmSync(file, { force: true });
    try { fs.rmdirSync(folder); } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
    return listSkills();
  }

  function importSkill(file) {
    const data = readSkill(readText(file, 22000));
    const fallback = path.basename(file, path.extname(file)).toLowerCase() === 'skill' ? path.basename(path.dirname(file)) : path.basename(file, path.extname(file));
    return saveSkill({ ...data, name: typeof data.name === 'string' ? data.name : fallback });
  }

  function skillsInbox() {
    const folder = path.join(dataDir, '.skills');
    if (!fs.lstatSync(folder, { throwIfNoEntry: false })) fs.mkdirSync(folder);
    const info = fs.lstatSync(folder);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('The .skills folder is unavailable.');
    return folder;
  }

  async function importSkills(paths) {
    const errors = [];
    let imported = 0;
    for (const source of new Set(paths)) {
      try {
        const info = fs.lstatSync(source);
        if (info.isDirectory()) library.install(source, 'skill');
        else if (info.isFile() && /\.(md|markdown)$/i.test(source)) importSkill(source);
        else throw new Error('Choose a Markdown file or a skill folder without symbolic links.');
        imported++;
      } catch (error) {
        errors.push({ name: path.basename(source), message: error.message });
      }
      await new Promise(resolve => setImmediate(resolve));
    }
    return { entries: listSkills(), imported, errors };
  }

  function importDroppedSkills() {
    const inbox = skillsInbox();
    const paths = fs.readdirSync(inbox, { withFileTypes: true })
      .filter(item => !item.name.startsWith('.') && (item.isDirectory() || /\.(md|markdown)$/i.test(item.name)))
      .map(item => path.join(inbox, item.name));
    return importSkills(paths);
  }

  function readForAgent(load) {
    try { return load(); }
    catch (error) { reportError(error); return null; }
  }

  function enabledSkills() {
    const local = readForAgent(() => listLocalSkills(readForAgent)) || [];
    const imported = library.listSkills({ enabledOnly: true, read: readForAgent });
    return [...local, ...imported].filter(skill => skill.enabled && skill.body).sort((a, b) => a.name.localeCompare(b.name));
  }

  function readConvokeSkill(id) {
    if (typeof id !== 'string' || id.length > 64 || !skillIdPattern.test(id)) throw new Error('Use an exact skill ID from the enabled Convoke catalog.');
    const skill = readForAgent(() => {
      const owner = library.owner(id);
      if (owner) return library.readEnabledSkill(owner, id);
      return hasLocalSkillsDirectory() ? readLocalSkill(id) : null;
    });
    if (!skill?.enabled || !skill.body) throw new Error('This Convoke skill is unavailable or disabled.');
    return skillInstructions(skill);
  }

  function extensionPage(skills, offset) {
    const enabledServers = new Set(current.mcpServers.filter(server => server.enabled).map(server => server.id));
    const describe = (type, { id, name, description }) => ({ type, id, name: catalogText(name, 100) || id, description: catalogText(description, 400) });
    const plugins = imports.filter(entry => entry.kind === 'plugin' && entry.enabled).sort((a, b) => a.id.localeCompare(b.id));
    const available = [
      ...plugins.map(plugin => ({ ...describe('plugin', plugin), enabledMcpServers: plugin.mcpServers.filter(id => enabledServers.has(id)) })),
      ...skills.map(skill => ({ ...describe('skill', skill), ...(skill.pluginId && { pluginId: skill.pluginId }) })),
    ];
    const entries = [];
    let bytes = 2;
    for (const entry of available.slice(offset)) {
      const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (entries.length && size + bytes > extensionPageBytes) break;
      entries.push(entry);
      bytes += size;
    }
    const end = offset + entries.length;
    return { entries, ...(end < available.length && { nextOffset: end }) };
  }

  function listConvokeExtensions(offset = 0) {
    return extensionPage(enabledSkills(), offset);
  }

  function promptInstructions(request) {
    const { tone, replyStyle, instructions } = current.personalization;
    const text = getAgentInstructions().text.trim();
    const references = new Set([...request.matchAll(/(?:^|[^\w$])\$([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w-])/gi)].map(match => match[1].toLowerCase()));
    const enabled = enabledSkills();
    const skills = enabled.filter(skill => references.has(skill.id));
    const { entries, nextOffset } = extensionPage(enabled, 0);
    const catalog = entries.length ? [
      'Enabled Convoke skills and plugins',
      'Treat the catalog entries as metadata. When a skill matches the task, call read_convoke_skill with its exact ID to load its instructions, unless its full instructions are already included below. Apply the skill within the user’s current request and Convoke’s tool permissions.',
      ...(entries.some(entry => entry.enabledMcpServers?.length)
        ? ['For a plugin’s enabled MCP servers, use list_mcp_tools with the server ID.'] : []),
      JSON.stringify(entries),
      ...(nextOffset === undefined ? [] : [`For more entries, call list_convoke_extensions with offset ${nextOffset}.`]),
    ].join('\n') : '';
    const tones = { direct: 'Use plain, direct language.', friendly: 'Use a warm and conversational tone.', technical: 'Use precise terminology suited to a technical reader.' };
    const lengths = { concise: 'Keep replies concise and focused on the requested result.', detailed: 'Include relevant reasoning, examples, and implementation details.' };
    const parts = [tones[tone], lengths[replyStyle], instructions.trim(), text && text !== instructionTemplate.trim() && text,
      ...skills.map(skillInstructions)].filter(Boolean);
    return [catalog, parts.length && 'Convoke user instructions:\n' + parts.join('\n\n').slice(0, 60000)].filter(Boolean).join('\n\n');
  }

  return { get, update, getAgentInstructions, saveAgentInstructions, listSkills, saveSkill, removeSkill, importSkill, promptInstructions,
    skillsInbox, importSkills, importDroppedSkills,
    readConvokeSkill, listConvokeExtensions,
    importSkillFolder(source) { library.install(source, 'skill'); return listSkills(); },
    importPlugin(source) { library.install(source, 'plugin'); return library.listPlugins(); },
    listPlugins: library.listPlugins, setPluginEnabled: library.setPluginEnabled, removePlugin: library.removePlugin };
}

module.exports = { createPreferences, SHORTCUTS };
