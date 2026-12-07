'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { normalizeMcpServers } = require('./mcp');

const importLimit = 32 * 1024 * 1024;
const keyPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const exists = file => fs.lstatSync(file, { throwIfNoEntry: false });
const isObject = value => value != null && typeof value === 'object' && !Array.isArray(value);
const array = value => value === undefined ? [] : Array.isArray(value) ? value : [value];

function slug(text) {
  const id = String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!keyPattern.test(id) || id.length > 64) throw new Error('Use a skill or plugin name that fits in a 64-character identifier.');
  return id;
}

function label(value, fallback, max) {
  const text = value ?? fallback;
  if (typeof text !== 'string' || text.length > max || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) throw new Error('Invalid name, description or version in the import.');
  return text.trim();
}

function checkDirectory(folder) {
  const stat = exists(folder);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error('Choose an existing folder without symbolic links.');
}

function child(root, relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || /[:\x00-\x1f]/.test(relative) ||
      relative.startsWith('/') || relative.split('/').includes('..')) throw new Error('Plugin paths must stay inside the selected folder.');
  let result = root;
  for (const part of relative.split('/').filter(part => part !== '.' && part !== '')) {
    if (part.endsWith('.') || part.endsWith(' ') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) {
      throw new Error('The folder contains an unsupported filename.');
    }
    result = path.join(result, part);
    if (exists(result)?.isSymbolicLink()) throw new Error('Symbolic links are unsupported in imported folders.');
  }
  return result;
}

function snapshot(source, destination) {
  const budget = { entries: 0, bytes: 0 };
  function copyFile(original, next, stat) {
    const input = fs.openSync(original, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fs.fstatSync(input);
      const relative = path.relative(source, fs.realpathSync(original));
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
          !opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
        throw new Error('The source changed during import. Try again.');
      }
      const bytes = Buffer.allocUnsafe(opened.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = fs.readSync(input, bytes, offset, bytes.length - offset);
        if (!count) throw new Error('The source changed during import. Try again.');
        offset += count;
      }
      fs.writeFileSync(next, bytes, { flag: 'wx', mode: opened.mode & 0o777 });
    } finally { fs.closeSync(input); }
  }
  function copy(folder, target, depth) {
    if (depth > 32) throw new Error('The folder exceeds the import depth limit.');
    const directory = fs.opendirSync(folder);
    try {
      for (let entry; (entry = directory.readSync());) {
        if (entry.name === '.git') continue;
        if (++budget.entries > 2048) throw new Error('An import can contain up to 2,048 files and folders.');
        const original = child(folder, entry.name);
        const next = path.join(target, entry.name);
        const stat = fs.lstatSync(original);
        if (stat.isDirectory()) {
          fs.mkdirSync(next);
          copy(original, next, depth + 1);
        } else {
          if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Imports may contain only regular files and folders.');
          budget.bytes += stat.size;
          if (budget.bytes > importLimit) throw new Error('The import exceeds 32 MiB.');
          copyFile(original, next, stat);
        }
      }
    } finally { directory.closeSync(); }
  }
  copy(source, destination, 0);
}

function json(file) {
  const stat = exists(file);
  if (!stat?.isFile() || stat.size > 256 * 1024) throw new Error('Choose a JSON manifest under 256 KiB.');
  const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!isObject(value)) throw new Error('The manifest must be a JSON object.');
  return value;
}

function serverConfig(key, raw, pluginId, root) {
  if (!isObject(raw)) throw new Error('Invalid MCP server ' + key + '.');
  const fullId = pluginId + '--' + slug(key);
  const id = fullId.length <= 80 ? fullId : fullId.slice(0, 63) + '-' + createHash('sha256').update(fullId).digest('hex').slice(0, 16);
  const common = { id, name: key, enabled: false };
  const type = raw.type ?? (raw.url ? 'http' : 'stdio');
  // Convoke inherits selected variables from the host; literal secrets and
  // arbitrary environment/header rewrites cannot be represented faithfully.
  if (raw.cwd !== undefined) throw new Error('Custom MCP working directories are unsupported.');
  if (type === 'stdio') {
    if (raw.env !== undefined && !isObject(raw.env)) throw new Error('Invalid MCP environment.');
    const envVars = Object.entries(raw.env ?? {}).map(([name, value]) => {
      if (value !== '${' + name + '}') throw new Error('Use same-name environment references such as ${API_KEY} in the MCP environment.');
      return name;
    });
    function expand(value) {
      if (typeof value !== 'string') throw new Error('MCP command and arguments must be strings.');
      if (value.includes('${CLAUDE_PLUGIN_ROOT}') || value.includes('${PLUGIN_ROOT}')) {
        const match = /^(?:\$\{CLAUDE_PLUGIN_ROOT\}|\$\{PLUGIN_ROOT\})(?:\/(.*))?$/.exec(value);
        if (!match) throw new Error('Use the plugin-root placeholder at the start of an MCP file path.');
        return child(root, match[1] || '.');
      }
      if (value.startsWith('./')) return child(root, value);
      if (value.includes('${')) throw new Error('Unsupported variable in MCP command or arguments.');
      if (/[./]/.test(value) && /^[a-z0-9_][a-z0-9_./-]*$/i.test(value) && !value.split('/').includes('..')) {
        const bundled = child(root, value);
        if (exists(bundled)?.isFile()) return bundled;
      }
      return value;
    }
    if (raw.args !== undefined && !Array.isArray(raw.args)) throw new Error('MCP arguments must be an array.');
    return { ...common, transport: 'stdio', command: expand(raw.command), args: (raw.args ?? []).map(expand), envVars };
  }
  if (!['http', 'streamable-http'].includes(type)) throw new Error('Only stdio and Streamable HTTP MCP servers can be imported.');
  if (raw.headers !== undefined && !isObject(raw.headers)) throw new Error('Invalid MCP headers.');
  let bearerTokenEnv = '';
  for (const [name, value] of Object.entries(raw.headers ?? {})) {
    const match = typeof value === 'string' && /^Bearer \$\{([a-z_][a-z0-9_]*)\}$/i.exec(value);
    if (name.toLowerCase() !== 'authorization' || !match) throw new Error('HTTP MCP headers must use a bearer token environment reference.');
    bearerTokenEnv = match[1];
  }
  return { ...common, transport: 'http', url: raw.url, bearerTokenEnv };
}

function discover(root, fallback, kind, readSkillFile) {
  let manifest = {};
  if (kind === 'plugin') {
    const marker = ['openclaw.plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.cursor-plugin/plugin.json', 'plugin.json']
      .map(relative => child(root, relative)).find(file => exists(file));
    if (marker) manifest = json(marker);
  }
  const name = kind === 'plugin' ? label(manifest.name, manifest.id ?? fallback, 100) : '';
  const id = kind === 'plugin' ? slug(manifest.id ?? name) : '';
  const skills = [];
  const found = new Set();
  function addSkill(folder) {
    const file = path.join(folder, 'SKILL.md');
    if (!exists(file)) return false;
    if (found.has(file)) return true;
    const skill = readSkillFile(file, folder === root ? fallback : path.basename(folder));
    if (!skill?.name || !skill.body || skill.body.length > 20000) throw new Error('Each imported skill needs a name and up to 20,000 characters of instructions.');
    const key = slug(skill.name);
    if (skills.some(item => item.id === key)) throw new Error('Duplicate skill in plugin: ' + key);
    skills.push({ id: key, name: skill.name, relative: path.relative(root, file).split(path.sep).join('/') });
    found.add(file);
    return true;
  }
  const serverMap = new Map();
  if (kind === 'skill') {
    if (!addSkill(root)) throw new Error('Choose a folder containing SKILL.md.');
  } else {
    function scan(folder) {
      checkDirectory(folder);
      if (!addSkill(folder)) for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
        if (item.isDirectory()) addSkill(path.join(folder, item.name));
      }
    }
    const defaults = child(root, 'skills');
    if (exists(defaults)) scan(defaults);
    for (const relative of array(manifest.skills)) scan(child(root, relative));
    if (!skills.length && !Object.keys(manifest).length) scan(root);
    const conventional = path.join(root, 'mcp.json');
    const standard = exists(path.join(root, 'plugin.json')) && exists(conventional);
    const config = standard ? conventional : path.join(root, '.mcp.json');
    const sources = [...(exists(config) ? [json(config)] : []), ...array(manifest.mcpServers)];
    for (const source of sources) {
      const parsed = typeof source === 'string' ? json(child(root, source)) : source;
      if (!isObject(parsed) || !isObject(parsed.mcpServers ?? parsed)) throw new Error('Invalid plugin MCP server map.');
      for (const [key, value] of Object.entries(parsed.mcpServers ?? parsed)) serverMap.set(key, value);
    }
  }
  const servers = normalizeMcpServers([...serverMap].map(([key, raw]) => serverConfig(key, raw, id, root)));
  if (!skills.length && !servers.length) throw new Error('The plugin contains no supported skills or MCP servers.');
  return { kind, name: kind === 'skill' ? skills[0].name : name, id: kind === 'skill' ? skills[0].id : id, description: label(manifest.description, '', 2000),
    version: label(manifest.version, '', 100), skills, servers };
}

function createImportLibrary({ dataDir, readSkillFile, localSkills, registry, servers, commit }) {
  const directory = path.join(dataDir, 'imports');
  function folder(entry) {
    if (!uuidPattern.test(entry.installId)) throw new Error('Invalid installed folder.');
    if (exists(directory)) checkDirectory(directory);
    const installed = child(directory, entry.installId);
    if (exists(installed)) checkDirectory(installed);
    return installed;
  }
  function listPlugins() {
    return registry().filter(entry => entry.kind === 'plugin').map(entry => ({
      id: entry.id, name: entry.name, description: entry.description, version: entry.version, enabled: entry.enabled,
      skills: entry.skills.map(skill => skill.id), mcpServers: [...entry.mcpServers], path: folder(entry),
    }));
  }
  function installedSkill(entry, skill) {
    const file = child(folder(entry), skill.relative);
    if (path.basename(file) !== 'SKILL.md') throw new Error('Invalid installed skill file.');
    const data = readSkillFile(file, skill.name || skill.id);
    return data && { ...data, id: skill.id, enabled: entry.enabled && data.enabled,
      ...(entry.kind === 'plugin' && { pluginId: entry.id }) };
  }
  function listSkills({ enabledOnly = false, read = load => load() } = {}) {
    return registry().filter(entry => !enabledOnly || entry.enabled).flatMap(entry =>
      entry.skills.map(skill => read(() => installedSkill(entry, skill))).filter(Boolean));
  }
  function owner(id) { return registry().find(entry => entry.skills.some(skill => skill.id === id)); }
  function readEnabledSkill(entry, id) {
    return entry.enabled ? installedSkill(entry, entry.skills.find(skill => skill.id === id)) : null;
  }

  function install(source, kind) {
    checkDirectory(source);
    source = fs.realpathSync(source);
    if (!exists(directory)) fs.mkdirSync(directory);
    checkDirectory(directory);
    const relative = path.relative(source, fs.realpathSync(directory));
    if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
      throw new Error('Choose a folder outside the Convoke imports directory tree.');
    }
    const installId = randomUUID();
    const installed = path.join(directory, installId);
    fs.mkdirSync(installed);
    try {
      snapshot(source, installed);
      const { servers: additions, ...metadata } = discover(installed, path.basename(source), kind, readSkillFile);
      if (kind === 'plugin' && registry().some(entry => entry.kind === 'plugin' && entry.id === metadata.id)) throw new Error('A plugin with this name already exists.');
      const existingIds = new Set(localSkills().map(skill => skill.id));
      for (const skill of metadata.skills) if (owner(skill.id) || existingIds.has(skill.id)) throw new Error('A skill with this name already exists: ' + skill.id);
      const next = normalizeMcpServers([...servers(), ...additions]);
      const entry = { ...metadata, installId, enabled: true, mcpServers: additions.map(server => server.id) };
      commit([...registry(), entry], next);
    } catch (error) {
      fs.rmSync(installed, { recursive: true, force: true });
      throw error;
    }
  }

  function plugin(id) {
    const entry = registry().find(entry => entry.kind === 'plugin' && entry.id === id);
    if (!entry) throw new Error('Choose an installed plugin.');
    return entry;
  }
  function setPluginEnabled({ id, enabled } = {}) {
    if (typeof enabled !== 'boolean') throw new Error('Choose whether to enable the plugin.');
    const entry = plugin(id);
    const next = servers().map(server => !enabled && entry.mcpServers.includes(server.id) ? { ...server, enabled: false } : server);
    commit(registry().map(item => item === entry ? { ...entry, enabled } : item), next);
    return listPlugins();
  }
  function remove(entry) {
    const installed = folder(entry);
    commit(registry().filter(item => item !== entry), servers().filter(server => !entry.mcpServers.includes(server.id)));
    fs.rmSync(installed, { recursive: true, force: true });
  }
  function editableFile(id) {
    const entry = owner(id);
    if (!entry) return null;
    if (entry.kind === 'plugin') throw new Error('Manage this bundled skill from its plugin.');
    return child(folder(entry), entry.skills[0].relative);
  }
  return { listPlugins, listSkills, owner, readEnabledSkill, install, setPluginEnabled, remove, editableFile,
    removePlugin({ id } = {}) { remove(plugin(id)); return listPlugins(); } };
}

module.exports = { createImportLibrary };
