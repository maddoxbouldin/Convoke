'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const sources = {
  codex: { homeEnv: 'CODEX_HOME', roots: [['sessions', 3], ['archived_sessions', 0]], records: /"type"\s*:\s*"(?:session_meta|turn_context|task_started|task_complete|turn_started|turn_complete|turn_aborted|message|user_message|agent_message)"/ },
  claude: { homeEnv: 'CLAUDE_CONFIG_DIR', roots: [['projects', 1]], records: /"type"\s*:\s*"(?:user|assistant|custom-title|ai-title|summary)"/ },
};
const nativeIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const filenameIdPattern = /(?:^|-)([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\.jsonl$/i;
const importIdPattern = /^[a-f\d]{64}$/;
const maxSelection = 100;
const maxMessageBytes = 256 * 1024;
const maxTranscriptBytes = 4 * 1024 * 1024;
const maxBatchBytes = 8 * 1024 * 1024;
const maxRecord = 8 * 1024 * 1024;
const headSize = 512 * 1024;
const tailSize = 256 * 1024;

function date(value) {
  const time = typeof value === 'string' && Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function compact(value, length) {
  if (typeof value !== 'string') return '';
  const line = value.replace(/\s+/g, ' ').trim();
  return line.length > length ? line.slice(0, length - 1).trimEnd() + '…' : line;
}

function recordedModel(value) {
  return typeof value === 'string' && value.length <= 300 && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() || undefined : undefined;
}

function recordedEffort(value) {
  const mode = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[a-z0-9_-]{1,48}$/.test(mode) ? mode : undefined;
}

function idFor(providerId, nativeId) {
  return createHash('sha256').update(providerId + ':' + nativeId.toLowerCase()).digest('hex');
}

function projectIdFor(providerId, nativeId) {
  return createHash('sha256').update(JSON.stringify([providerId, 'project', nativeId])).digest('hex');
}

function historyVersion(file, stat) {
  return createHash('sha256').update(JSON.stringify([file, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs])).digest('hex');
}

function isInside(root, file) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function directoryEntries(directory) {
  try { return await fs.readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function collectFiles(directory, depth, files, matches = () => true) {
  const entries = await directoryEntries(directory);
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (depth > 0 && entry.isDirectory()) await collectFiles(file, depth - 1, files, matches);
    if (entry.isFile() && entry.name.endsWith('.jsonl') && matches(entry.name)) files.push(file);
  }
}

async function openHistory(file, home) {
  const before = await fs.lstat(file);
  if (!before.isFile()) return null;
  const resolved = await fs.realpath(file);
  if (path.relative(file, resolved) !== '' || !isInside(home, resolved)) return null;
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (stat.isFile() && stat.ino === before.ino && stat.dev === before.dev) return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
  return null;
}

// Read only the range requested by the caller. Oversized lines in native logs
// are often embedded media or tool output. Keep memory bounded and resume on the next line.
async function* records(handle, { start = 0, end, tail = false, complete = true, matcher }) {
  const buffer = Buffer.allocUnsafe(128 * 1024);
  const decoder = new StringDecoder('utf8');
  let partial = '';
  let discard = tail;
  function parse(line) {
    if (!line || matcher && !matcher.test(line)) return undefined;
    try { return JSON.parse(line); } catch { return undefined; }
  }
  for (let offset = start; offset < end;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(end - offset, buffer.length), offset);
    if (!bytesRead) break;
    offset += bytesRead;
    const lines = decoder.write(buffer.subarray(0, bytesRead)).split('\n');
    for (const line of lines.slice(0, -1)) {
      if (!discard && partial.length + line.length <= maxRecord) {
        const record = parse(partial + line);
        if (record) yield record;
      }
      discard = false;
      partial = '';
    }
    const last = lines.at(-1);
    if (partial.length + last.length > maxRecord) {
      discard = true;
      partial = '';
    } else if (!discard) partial += last;
  }
  if (complete && !discard) {
    const record = parse(partial + decoder.end());
    if (record) yield record;
  }
}

function blockText(content, types) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.filter(block => types.includes(block?.type) && typeof block.text === 'string')
    .map(block => block.text).join('\n\n').trim();
}

function codexMessage(record) {
  const item = record.payload;
  if (record.type === 'response_item' && item?.type === 'message') {
    const { role, content, phase } = item;
    if (role !== 'user' && (role !== 'assistant' || phase === 'commentary')) return undefined;
    const text = blockText(content, role === 'user' ? ['input_text', 'text'] : ['output_text', 'text']);
    if (!text || role === 'user' && /^(?:# AGENTS\.md instructions for |<environment_context>|<user_instructions>|Message Type: (?:NEW_TASK|MESSAGE|FINAL_ANSWER)\b)/.test(text)) return undefined;
    return { role, text, createdAt: date(record.timestamp), itemId: item.id };
  }
  if (record.type === 'event_msg' && ['user_message', 'agent_message'].includes(item?.type) && item.phase !== 'commentary') {
    const text = blockText(item.message, ['text']);
    if (text) return { role: item.type === 'user_message' ? 'user' : 'assistant', text, createdAt: date(record.timestamp), fallback: true };
  }
}

function claudeMessage(record) {
  if (record.type !== 'user' && record.type !== 'assistant' || record.isSidechain || record.isMeta ||
    record.isCompactSummary || record.isVisibleInTranscriptOnly || record.isSynthetic || record.toolUseResult ||
    record.sourceToolAssistantUUID || record.message?.role !== record.type) return undefined;
  const text = blockText(record.message.content, ['text']);
  if (!text || record.type === 'user' && /^(?:<local-command-(?:caveat|stdout|stderr)>|<command-name>)/.test(text)) return undefined;
  const message = { role: record.type, text, createdAt: date(record.timestamp), itemId: record.uuid };
  if (record.type === 'assistant') {
    const model = recordedModel(record.message.model);
    message.apiError = record.isApiErrorMessage === true || model === '<synthetic>';
    if (model && !message.apiError) {
      message.model = model;
      message.reasoningMode = recordedEffort(record.perTurnEffort) ?? recordedEffort(record.effort);
    }
  }
  return message;
}

function claudeTitle(record) {
  if (record.type === 'custom-title') return { custom: compact(record.customTitle, 120) };
  if (record.type === 'ai-title' || record.type === 'summary') return { generated: compact(record.aiTitle || record.summary, 120) };
}

async function codexIndex(home) {
  const index = new Map();
  const opened = await openHistory(path.join(home, 'session_index.jsonl'), home).catch(() => null);
  if (!opened) return index;
  const { handle, stat } = opened;
  try {
    for await (const row of records(handle, { end: stat.size })) {
      if (typeof row.id === 'string' && nativeIdPattern.test(row.id)) index.set(row.id.toLowerCase(), row);
    }
    return index;
  } finally { await handle.close(); }
}

function absoluteDirectory(value) {
  if (typeof value !== 'string' || value.includes('\0') || !path.isAbsolute(value)) return undefined;
  if (process.platform === 'win32') {
    // Codex can record the same path with or without the Windows extended-length prefix.
    value = value.replaceAll('/', '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
  }
  return path.resolve(value);
}

function pathKey(directory) {
  return process.platform === 'win32' ? directory.toLowerCase() : directory;
}

async function codexProjectDatabase(home) {
  const entries = await directoryEntries(home).catch(() => []);
  const files = entries.filter(entry => entry.isFile() && /^state_\d+\.sqlite$/.test(entry.name))
    .sort((a, b) => Number(b.name.slice(6, -7)) - Number(a.name.slice(6, -7)));
  for (const file of files) {
    const filename = path.join(home, file.name);
    let db;
    try {
      const resolved = await fs.realpath(filename);
      if (path.relative(filename, resolved) !== '' || !isInside(home, resolved)) continue;
      const { DatabaseSync } = require('node:sqlite');
      db = new DatabaseSync(resolved, { readOnly: true });
      db.exec('BEGIN');
      const projects = db.prepare('SELECT id, name FROM projects ORDER BY position').all();
      const roots = db.prepare('SELECT project_id, path FROM project_roots ORDER BY position').all();
      const assignments = db.prepare('SELECT id, project_id FROM threads WHERE project_id IS NOT NULL').all();
      db.exec('COMMIT');
      return { projects, roots, assignments };
    } catch {
      // Older Codex state databases do not have project tables.
    } finally { db?.close(); }
  }
  return null;
}

async function codexDesktopState(home) {
  const opened = await openHistory(path.join(home, '.codex-global-state.json'), home).catch(() => null);
  if (!opened) return {};
  const { handle, stat } = opened;
  try {
    if (stat.size > maxRecord) return {};
    return JSON.parse(await handle.readFile('utf8')) || {};
  } catch { return {}; }
  finally { await handle.close(); }
}

async function codexProjects(home) {
  const [db, state] = await Promise.all([codexProjectDatabase(home), codexDesktopState(home)]);
  const projects = new Map();
  function addProject(id, name, roots = []) {
    if (typeof id !== 'string' || !id || projects.has(id)) return;
    const directories = roots.map(absoluteDirectory).filter(Boolean);
    const cwd = directories[0];
    projects.set(id, { id: projectIdFor('codex', id), name: compact(name, 120) || path.basename(cwd || '') || cwd || 'Codex project',
      cwd, directories, conversationCount: 0 });
  }

  const roots = new Map();
  for (const { project_id, path: directory } of db?.roots || []) {
    if (!roots.has(project_id)) roots.set(project_id, []);
    roots.get(project_id).push(directory);
  }
  for (const { id, name } of db?.projects || []) addProject(id, name, roots.get(id));

  const owner = state['electron-renderer-content-owner'];
  const aliases = state['app-server-project-id-by-legacy-project-id-by-host']?.[owner];
  const projectKey = id => projects.has(id) ? id : projects.has(aliases?.[id]) ? aliases[id] : id;
  for (const project of Object.values(state['local-projects'] || {})) {
    if (project && projectKey(project.id) === project.id) {
      addProject(project.id, project.name, Array.isArray(project.rootPaths) ? project.rootPaths : []);
    }
  }

  // Older desktop versions listed registered workspace roots as projects.
  if (!db) {
    const setting = name => state['electron-owner-value:' + name + ':' + owner] ?? state[name];
    const savedRoots = setting('electron-saved-workspace-roots');
    const labels = setting('electron-workspace-root-labels');
    for (const raw of Array.isArray(savedRoots) ? savedRoots : []) {
      const directory = absoluteDirectory(raw);
      if (!directory || [...projects.values()].some(project => project.directories.some(root => pathKey(root) === pathKey(directory)))) continue;
      addProject('root:' + pathKey(directory), labels?.[raw], [directory]);
    }
  }

  const assigned = new Map((db?.assignments || []).filter(({ id }) => typeof id === 'string')
    .map(({ id, project_id }) => [id.toLowerCase(), projectKey(project_id)]));
  const legacyAssignments = new Map(Object.entries(state['thread-project-assignments'] || {}).map(([id, entry]) => [id.toLowerCase(), entry]));
  const projectlessIds = state['projectless-thread-ids'];
  const projectless = new Set(Array.isArray(projectlessIds) ? projectlessIds.filter(id => typeof id === 'string').map(id => id.toLowerCase()) : []);
  const projectsWithAssignments = new Set(assigned.values());
  for (const [id, entry] of legacyAssignments) {
    if (!assigned.has(id) && !projectless.has(id) && entry?.projectKind === 'local') {
      projectsWithAssignments.add(projectKey(entry.projectId));
    }
  }
  return source => {
    const id = source.nativeId.toLowerCase();
    if (assigned.has(id)) return projects.get(assigned.get(id));
    if (projectless.has(id)) return undefined;
    const legacy = legacyAssignments.get(id);
    if (legacy) return legacy.projectKind === 'local' ? projects.get(projectKey(legacy.projectId)) : undefined;
    const cwd = absoluteDirectory(source.cwd);
    if (!cwd) return undefined;

    const matches = new Map();
    let depth = -1;
    for (const [key, project] of projects) {
      for (const root of project.directories) {
        if (root.length < depth || !isInside(root, cwd)) continue;
        if (root.length > depth) {
          depth = root.length;
          matches.clear();
        }
        matches.set(key, project);
      }
    }
    if (matches.size < 2) return matches.values().next().value;
    // Desktop migrations can leave duplicate project records for the same root.
    // Use the established project only when exactly one matching record has explicit members.
    const established = [...matches].filter(([key]) => projectsWithAssignments.has(key));
    return established.length === 1 ? established[0][1] : undefined;
  };
}

function claudeProjects(home) {
  const root = path.join(home, 'projects');
  const projects = new Map();
  return source => {
    const parts = path.relative(root, source.file).split(path.sep);
    if (parts.length !== 2 || parts[0] === '..') return undefined;
    const bucket = parts[0];
    const key = pathKey(path.join(root, bucket));
    let project = projects.get(key);
    if (!project) {
      project = { id: projectIdFor('claude', key), name: bucket, conversationCount: 0 };
      projects.set(key, project);
    }
    const cwd = absoluteDirectory(source.cwd);
    if (cwd && (!project.cwd || pathKey(cwd.replace(/[^a-z\d-]/gi, '-')) === pathKey(bucket))) {
      project.cwd = cwd;
      project.name = path.basename(cwd) || cwd;
    }
    return project;
  };
}

function createProviderImport({ dataDir, cwd = process.cwd(), homes = {} }) {
  const catalog = new Map();
  const linkedFiles = new Map();
  const pending = new Map();
  const managed = ['provider-workspace', 'Workspaces'].map(folder => path.resolve(dataDir, folder));

  function isManaged(workdir) {
    return typeof workdir === 'string' && path.isAbsolute(workdir) && managed.some(root => isInside(root, workdir));
  }

  async function inspect(providerId, source, index, linkedId) {
    const { file, home } = source;
    const opened = await openHistory(file, home);
    if (!opened) return null;
    const { handle, stat } = opened;
    const end = Math.min(stat.size, headSize);
    const matcher = sources[providerId].records;
    let nativeId = path.basename(file).match(filenameIdPattern)?.[1];
    let workspace;
    let startedAt;
    let first;
    let forkedFrom;
    let forkHasBaseHistory = false;
    const titles = {};
    try {
      for await (const record of records(handle, { end, complete: end === stat.size, matcher })) {
        if (providerId === 'codex') {
          const item = record.payload;
          if (record.type === 'session_meta') {
            if (item?.parent_thread_id || item?.source?.subagent || item?.thread_source === 'subagent' ||
              !linkedId && (isManaged(item?.cwd) || /convoke/i.test(item?.originator || '') ||
                /You are working in Convoke\./.test(item?.base_instructions || ''))) return null;
            if (typeof item?.id === 'string' && nativeIdPattern.test(item.id)) {
              nativeId = item.id;
              if (typeof item.forked_from_id === 'string' && nativeIdPattern.test(item.forked_from_id)) {
                forkedFrom = item.forked_from_id;
                forkHasBaseHistory = item.history_mode === 'paginated' && item.history_base?.thread_id === forkedFrom &&
                  Number.isSafeInteger(item.forked_from_ordinal_exclusive) &&
                  item.history_base.end_ordinal_exclusive === item.forked_from_ordinal_exclusive;
              }
            }
            if (typeof item?.cwd === 'string' && path.isAbsolute(item.cwd)) workspace = item.cwd;
            startedAt = date(item?.timestamp || record.timestamp);
          }
          if (!linkedId && record.type === 'response_item' && item?.role === 'developer' &&
            /You are working in Convoke\./.test(blockText(item.content, ['input_text', 'text']))) return null;
        } else {
          if (!linkedId && record.isSidechain !== true && isManaged(record.cwd)) return null;
          if (!workspace && !record.isSidechain && typeof record.cwd === 'string' && path.isAbsolute(record.cwd)) workspace = record.cwd;
          if (typeof record.sessionId === 'string' && nativeIdPattern.test(record.sessionId)) nativeId ||= record.sessionId;
          Object.assign(titles, claudeTitle(record));
        }
        const message = providerId === 'codex' ? codexMessage(record) : claudeMessage(record);
        if (!first && message?.role === 'user') first = message;
      }
      if (providerId === 'claude' && end < stat.size) {
        const start = Math.max(end, stat.size - tailSize);
        for await (const record of records(handle, { start, end: stat.size, tail: true, matcher })) {
          Object.assign(titles, claudeTitle(record));
        }
      }
    } finally { await handle.close(); }
    if (!nativeIdPattern.test(nativeId || '') || linkedId && nativeId.toLowerCase() !== linkedId) return null;
    const indexed = index.get(nativeId.toLowerCase());
    const title = compact(indexed?.thread_name, 120) || titles.custom || titles.generated || compact(first?.text, 72) ||
      (linkedId && forkedFrom ? 'Codex fork' : '');
    if (!title) return null;
    return { ...source, id: idFor(providerId, nativeId), nativeId, cwd: workspace, inode: stat.ino, device: stat.dev,
      forkedFrom, forkHasBaseHistory,
      title, preview: compact(first?.text, 250), createdAt: startedAt || first?.createdAt || stat.mtime.toISOString(),
      updatedAt: date(indexed?.updated_at) || stat.mtime.toISOString() };
  }

  async function providerHome(providerId, reportedHome) {
    const source = sources[providerId];
    const defaultCwd = providerId === 'codex' ? path.resolve(dataDir, 'provider-workspace') : cwd;
    const homeName = reportedHome || homes[providerId] || process.env[source.homeEnv] || path.join(os.homedir(), '.' + providerId);
    return fs.realpath(path.resolve(defaultCwd, homeName)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
  }

  async function scan(providerId) {
    const source = sources[providerId];
    const home = await providerHome(providerId);
    const found = new Map();
    const projects = new Map();
    let skipped = 0;
    if (!home) {
      catalog.set(providerId, found);
      return { conversations: [], projects: [], skipped };
    }
    const files = [];
    for (const [name, depth] of source.roots) {
      const directory = path.join(home, name);
      const entry = await fs.lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (entry?.isDirectory()) await collectFiles(directory, depth, files);
    }
    const [index, projectFor] = providerId === 'codex' ? await Promise.all([codexIndex(home), codexProjects(home)]) :
      [new Map(), claudeProjects(home)];
    for (let i = 0; i < files.length; i += 6) {
      const results = await Promise.allSettled(files.slice(i, i + 6).map(file => inspect(providerId, { file, home }, index)));
      for (const result of results) {
        if (result.status === 'rejected') { skipped += 1; continue; }
        const row = result.value;
        if (row && (!found.has(row.id) || found.get(row.id).updatedAt < row.updatedAt)) found.set(row.id, row);
      }
    }
    const conversations = [...found.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(row => {
      const project = projectFor(row);
      if (project) {
        project.conversationCount += 1;
        projects.set(project.id, project);
        row.providerProjectId = project.id;
      }
      const { id, title, preview, updatedAt, providerProjectId } = row;
      return { id, title, preview, updatedAt, ...(providerProjectId && { providerProjectId }) };
    });
    catalog.set(providerId, found);
    const projectList = [...projects.values()].map(({ id, name, cwd, conversationCount }) => ({ id, name, cwd, conversationCount }));
    return { conversations, projects: projectList, skipped };
  }

  function validate(providerId) {
    if (typeof providerId !== 'string' || !Object.hasOwn(sources, providerId)) throw new Error('Choose Codex or Claude Code to import conversations.');
  }

  async function list(providerId) {
    validate(providerId);
    if (!pending.has(providerId)) pending.set(providerId, scan(providerId).finally(() => pending.delete(providerId)));
    return pending.get(providerId);
  }

  async function transcript(providerId, source, { retainNativeIds = false, includeVersion = false } = {}) {
    const opened = await openHistory(source.file, source.home);
    if (!opened) return null;
    const { handle, stat } = opened;
    const messages = [];
    const itemIds = new Set();
    let bytes = 0;
    let turnSelection;
    let answered = false;
    try {
      if (stat.ino !== source.inode || stat.dev !== source.device) return null;
      for await (const record of records(handle, { end: stat.size, matcher: sources[providerId].records })) {
        if (providerId === 'codex') {
          if (record.type === 'turn_context') {
            const model = recordedModel(record.payload?.model);
            turnSelection = model ? { model, reasoningMode: recordedEffort(record.payload?.effort) } : undefined;
            answered = false;
          } else if (record.type === 'event_msg' && ['task_started', 'task_complete', 'turn_started', 'turn_complete', 'turn_aborted'].includes(record.payload?.type)) {
            turnSelection = undefined;
            answered = false;
          }
        }
        const message = providerId === 'codex' ? codexMessage(record) : claudeMessage(record);
        if (!message || message.itemId && itemIds.has(message.itemId)) continue;
        if (providerId === 'codex') {
          if (message.role === 'assistant') {
            Object.assign(message, turnSelection);
            answered = true;
          } else if (answered) {
            // Older rollouts may omit task boundaries between visible turns.
            turnSelection = undefined;
            answered = false;
          }
        }
        if (message.itemId) itemIds.add(message.itemId);
        const size = Buffer.byteLength(message.text);
        if (size > maxMessageBytes || (bytes += size) > maxTranscriptBytes) return null;
        messages.push(message);
      }
    } finally { await handle.close(); }
    const recordedRoles = new Set(messages.filter(message => !message.fallback).map(message => message.role));
    const visible = messages.filter(message => !message.fallback || !recordedRoles.has(message.role));
    const transcript = visible.map(({ role, text, createdAt, model, reasoningMode, itemId }) =>
      ({ role, text, createdAt: createdAt || source.createdAt, model, ...(reasoningMode && { reasoningMode }),
        ...(retainNativeIds && { itemId }) }));
    if (!(retainNativeIds && source.forkedFrom) && !transcript.some(message => message.role === 'user')) return null;
    const latest = visible.findLast(message => message.role === 'assistant' && !message.apiError);
    return { id: source.id, title: source.title, createdAt: source.createdAt, updatedAt: source.updatedAt, messages: transcript, bytes,
      ...(latest?.model && { model: latest.model, ...(latest.reasoningMode && { reasoningMode: latest.reasoningMode }) }),
      ...(includeVersion && { version: historyVersion(source.file, stat) }) };
  }

  async function read(providerId, ids, importedIds, { linkNative = false, providerProjectId } = {}) {
    validate(providerId);
    let project;
    if (providerProjectId !== undefined) {
      if (typeof providerProjectId !== 'string' || !importIdPattern.test(providerProjectId)) {
        throw new Error('Choose a project from the import list.');
      }
      const listing = await list(providerId);
      project = listing.projects.find(item => item.id === providerProjectId);
      if (!project) throw new Error('This project is no longer available in the provider profile.');
      ids = listing.conversations.filter(row => row.providerProjectId === providerProjectId).map(row => row.id);
    } else if (!Array.isArray(ids) || ids.length > maxSelection || ids.some(id => typeof id !== 'string' || !importIdPattern.test(id))) {
      throw new Error('Choose up to ' + maxSelection + ' conversations from the import list.');
    }
    const known = catalog.get(providerId);
    const conversations = [];
    const alreadyImportedIds = [];
    let skipped = 0;
    let bytes = 0;
    for (const id of new Set(ids)) {
      if (importedIds.has(id)) { alreadyImportedIds.push(id); skipped += 1; continue; }
      const row = known?.get(id);
      const item = row && await transcript(providerId, row, { retainNativeIds: linkNative }).catch(() => null);
      if (!item || !project && bytes + item.bytes > maxBatchBytes) { skipped += 1; continue; }
      bytes += item.bytes;
      conversations.push({ ...item, ...(row.cwd && { cwd: row.cwd }),
        ...(linkNative && { original: { id: row.nativeId, home: row.home, cwd: row.cwd } }) });
    }
    return { conversations, skipped, alreadyImportedIds, ...(project && { project }) };
  }

  async function original(providerId, id) {
    validate(providerId);
    if (typeof id !== 'string' || !importIdPattern.test(id)) throw new Error('Invalid source conversation.');
    const source = catalog.get(providerId)?.get(id);
    if (source) {
      const titles = new Map([[source.nativeId.toLowerCase(), { thread_name: source.title }]]);
      const current = await inspect(providerId, { file: source.file, home: source.home }, titles).catch(() => null);
      if (current?.id === id && current.inode === source.inode && current.device === source.device) {
        return { providerId, nativeId: current.nativeId, home: current.home, ...(current.cwd && { cwd: current.cwd }) };
      }
    }
    // A restart empties the catalog, and archiving can move a genuine session.
    await list(providerId);
    const found = catalog.get(providerId)?.get(id);
    if (found) return { providerId, nativeId: found.nativeId, home: found.home, ...(found.cwd && { cwd: found.cwd }) };
    throw new Error('The original conversation is no longer available in this provider profile.');
  }

  async function linked(providerId, { id, home: reportedHome }, { after } = {}) {
    if (providerId === 'copilot-cli') {
      const { readCopilotHistory } = require('./providers/copilot-history');
      return readCopilotHistory({ id, home: reportedHome || homes[providerId] }, { openHistory, records });
    }
    if (providerId === 'gemini-cli') {
      const { readGeminiHistory } = require('./providers/gemini-history');
      return readGeminiHistory({ id, home: reportedHome || homes[providerId] }, { openHistory, records });
    }
    if (providerId === 'aider-cli') {
      const root = path.resolve(dataDir, 'Native', 'Aider');
      if (typeof id !== 'string' || !nativeIdPattern.test(id) || typeof reportedHome !== 'string' ||
          !path.isAbsolute(reportedHome) || !isInside(root, reportedHome) || path.basename(reportedHome) !== id) return null;
      const file = path.join(reportedHome, '.aider.chat.history.md');
      const opened = await openHistory(file, root).catch(() => null);
      if (!opened) return null;
      await opened.handle.close();
      return { nativeId: id, home: reportedHome, cwd: reportedHome, file, messages: [] };
    }
    validate(providerId);
    if (typeof id !== 'string' || !nativeIdPattern.test(id)) throw new Error('Invalid linked session.');
    const nativeId = id.toLowerCase();
    const home = await providerHome(providerId, reportedHome);
    if (!home) return null;
    const key = JSON.stringify([providerId, home, nativeId]);
    const cached = linkedFiles.get(key);
    const includeVersion = providerId === 'codex';
    const read = async file => {
      const source = await inspect(providerId, { file, home }, new Map(), nativeId).catch(() => null);
      const result = source && await transcript(providerId, source, { retainNativeIds: true, includeVersion }).catch(() => null);
      return result && { ...result, home, nativeId, cwd: source.cwd, file,
        ...(source.forkHasBaseHistory && { historyBase: source.forkedFrom }) };
    };
    if (cached) {
      if (includeVersion && typeof after === 'string') {
        const opened = await openHistory(cached, home).catch(() => null);
        if (opened) {
          const version = historyVersion(cached, opened.stat);
          await opened.handle.close();
          if (version === after) return { unchanged: true, version };
        }
      }
      const result = await read(cached);
      if (result) return result;
      linkedFiles.delete(key);
    }
    for (const [name, depth] of sources[providerId].roots) {
      const directory = path.join(home, name);
      if (!(await fs.lstat(directory).catch(() => null))?.isDirectory()) continue;
      const files = [];
      await collectFiles(directory, depth, files, file => file.toLowerCase().endsWith(nativeId + '.jsonl'));
      for (const file of files) {
        const result = await read(file);
        if (result) {
          linkedFiles.set(key, file);
          if (linkedFiles.size > 256) linkedFiles.delete(linkedFiles.keys().next().value);
          return result;
        }
      }
    }
    return null;
  }

  return { list, read, original, linked };
}

module.exports = { createProviderImport };
