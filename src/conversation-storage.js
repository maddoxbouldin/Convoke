const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { readSession } = require('./session-store');

const manifestVersion = 1;
const { promises: fsp, constants } = fs;
const pathKey = folder => process.platform === 'win32' ? folder.toLowerCase() : folder;
const digest = value => createHash('sha256').update(value).digest('hex');
const sourceId = folder => digest(pathKey(folder));
const lockPrefix = '.convoke-session-lock-' + digest(os.hostname().toLowerCase()).slice(0, 16) + '-';
const lockName = new RegExp('^' + lockPrefix.replaceAll('.', '\\.') + '(\\d+)-[a-f0-9-]{36}$');

function validPath(folder) {
  return typeof folder === 'string' && path.isAbsolute(folder) && !folder.includes('\0');
}

function loadManifest(file) {
  try {
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (manifest?.version !== manifestVersion || !validPath(manifest.directory) ||
        !Array.isArray(manifest.previousDirectories) || !manifest.previousDirectories.every(validPath)) {
      throw new Error('Invalid conversation storage configuration.');
    }
    return manifest;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('Convoke could not read its conversation storage setting at ' + file + '.', { cause: error });
  }
}

function uniqueDirectories(folders) {
  const seen = new Set();
  return folders.filter(folder => {
    const key = pathKey(folder);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function resolveFolder(folder) {
  if (!validPath(folder)) throw new Error('Choose an existing folder for conversation storage.');
  const resolved = await fsp.realpath(folder);
  if (!(await fsp.stat(resolved)).isDirectory()) throw new Error('Choose an existing folder for conversation storage.');
  return resolved;
}

async function readSessionFile(folder) {
  const resolved = await resolveFolder(folder);
  if (pathKey(resolved) !== pathKey(folder)) throw new Error('The conversation storage folder now points to a different location.');
  const filename = path.join(resolved, 'sessions.json');
  let info;
  try {
    info = await fsp.lstat(filename, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return { projects: [], conversations: [] };
    throw error;
  }
  if (!info.isFile()) throw new Error('The conversation storage folder must contain a regular sessions.json file.');
  const handle = await fsp.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) {
      throw new Error('The conversation session file changed while it was being opened.');
    }
    const state = await readSession(filename, false, handle.createReadStream({ encoding: 'utf8', autoClose: false }));
    const hasId = record => typeof record?.id === 'string' && record.id.length > 0;
    if (!state.conversations.every(hasId) || !state.projects.every(hasId)) {
      throw new Error('Convoke found an invalid project or conversation in ' + filename + '.');
    }
    return state;
  } finally {
    await handle.close();
  }
}

function processIsRunning(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

let processApi;
function windowsCreationTime(pid) {
  if (process.platform !== 'win32') return null;
  try {
    if (!processApi) {
      const kernel = require('koffi').load('kernel32.dll');
      processApi = {
        open: kernel.func('uintptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)'),
        times: kernel.func('int __stdcall GetProcessTimes(uintptr_t, void *, void *, void *, void *)'),
        close: kernel.func('int __stdcall CloseHandle(uintptr_t)'),
      };
    }
    const handle = processApi.open(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (!handle) return null;
    try {
      const creation = Buffer.alloc(8);
      if (processApi.times(handle, creation, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) {
        return creation.readBigUInt64LE();
      }
    } finally {
      processApi.close(handle);
    }
  } catch {
    // Keep the PID-only check when native process information is unavailable.
  }
  return null;
}

async function markerIsActive(file, pid) {
  if (!processIsRunning(pid)) return false;
  const creation = windowsCreationTime(pid);
  if (creation === null) return true;
  let marker;
  try {
    marker = await fsp.open(file, 'r');
    const info = await marker.stat();
    if (info.size === 0) {
      // Older versions wrote empty markers. Allow for coarse filesystem timestamps.
      const startedMs = Number(creation / 10000n - 11644473600000n);
      return startedMs <= Math.max(info.birthtimeMs, info.mtimeMs) + 2000;
    }
    if (info.size !== 16) return true;
    const token = Buffer.alloc(16);
    const { bytesRead } = await marker.read(token);
    const recorded = token.toString('latin1');
    return bytesRead !== 16 || !/^[0-9a-f]{16}$/.test(recorded) ||
      recorded === creation.toString(16).padStart(16, '0');
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  } finally {
    await marker?.close();
  }
}

async function assertUnlocked(folder, ownedName) {
  const entries = await fsp.readdir(folder, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ownedName || !entry.isFile()) continue;
    const match = lockName.exec(entry.name);
    if (match && await markerIsActive(path.join(folder, entry.name), Number(match[1]))) {
      throw new Error('Another Convoke instance is using this conversation storage folder.');
    }
  }
}

function createConversationStorage(dataDir) {
  const profileDir = fs.realpathSync.native(dataDir);
  const file = path.join(profileDir, 'conversation-storage.json');
  const manifest = loadManifest(file);
  const directory = manifest?.directory ?? profileDir;
  const known = uniqueDirectories([directory, ...(manifest?.previousDirectories ?? []), profileDir]);
  const previous = known.filter(folder => pathKey(folder) !== pathKey(directory));
  let acquiring;
  let ownedLock;
  let changing = false;
  let scheduledDirectory;

  function acquire() {
    acquiring ??= (async () => {
      const folder = await resolveFolder(directory);
      if (pathKey(folder) !== pathKey(directory)) throw new Error('The conversation storage folder now points to a different location.');
      const name = lockPrefix + process.pid + '-' + randomUUID();
      const lock = path.join(folder, name);
      const creation = windowsCreationTime(process.pid);
      const marker = await fsp.open(lock, 'wx', 0o600);
      try {
        try {
          if (creation !== null) await marker.writeFile(creation.toString(16).padStart(16, '0'));
        } finally {
          await marker.close();
        }
        // Publish a unique marker first. Simultaneous attempts cannot both miss each other.
        await assertUnlocked(folder, name);
        ownedLock = lock;
      } catch (error) {
        await fsp.rm(lock, { force: true }).catch(() => {});
        throw error;
      }
    })().catch(error => {
      acquiring = undefined;
      if (error.code === 'ENOENT') {
        throw new Error('Conversation storage is unavailable at ' + directory + '.', { cause: error });
      }
      throw error;
    });
    return acquiring;
  }

  async function release() {
    await acquiring?.catch(() => {});
    if (ownedLock) await fsp.rm(ownedLock, { force: true });
    ownedLock = undefined;
    acquiring = undefined;
  }

  function isStorageDirectory(canonicalFolder) {
    if (!validPath(canonicalFolder)) return false;
    return [...known, ...(scheduledDirectory ? [scheduledDirectory] : [])]
      .some(folder => pathKey(folder) === pathKey(canonicalFolder));
  }

  async function changeDirectory(selectedFolder, beforeCommit) {
    if (changing || scheduledDirectory) throw new Error('A conversation storage change is already in progress.');
    changing = true;
    let pending;
    try {
      const target = await resolveFolder(selectedFolder);
      if (pathKey(target) === pathKey(directory)) return directory;
      await assertUnlocked(target);
      await readSessionFile(target);
      // Test creation in the destination before recording a switch that takes effect on restart.
      const probe = path.join(target, '.convoke-storage-check-' + randomUUID());
      const probeHandle = await fsp.open(probe, 'wx', 0o600);
      try { await probeHandle.close(); }
      finally { await fsp.rm(probe, { force: true }); }
      const manifest = { version: manifestVersion, directory: target,
        previousDirectories: known.filter(folder => pathKey(folder) !== pathKey(target)) };
      const candidate = file + '.pending-' + randomUUID();
      const handle = await fsp.open(candidate, 'wx', 0o600);
      pending = candidate;
      try {
        await handle.writeFile(JSON.stringify(manifest), 'utf8');
        await handle.sync();
      } finally { await handle.close(); }
      await assertUnlocked(target);
      // There must be no async gap between rechecking live work and committing the new location.
      beforeCommit?.();
      fs.renameSync(candidate, file);
      pending = undefined;
      scheduledDirectory = target;
      return target;
    } finally {
      changing = false;
      if (pending) await fsp.rm(pending, { force: true }).catch(() => {});
    }
  }

  async function readPrevious() {
    const sources = [];
    const unavailable = [];
    for (const folder of previous) {
      try {
        sources.push({ id: sourceId(folder), ...await readSessionFile(folder) });
      } catch {
        unavailable.push(folder);
      }
    }
    return { sources, unavailable };
  }

  async function previousConversationData({ includeProjects = false } = {}) {
    const { sources, unavailable } = await readPrevious();
    return { conversations: sources.flatMap(source => source.conversations), unavailable,
      ...(includeProjects && { projects: sources.flatMap(source => source.projects) }) };
  }

  function timestamp(chat) {
    return Date.parse(chat.updatedAt || chat.createdAt || '') || 0;
  }

  async function candidates(currentConversations) {
    const currentIds = new Set(currentConversations.map(chat => chat.id));
    const { sources, unavailable } = await readPrevious();
    const rows = new Map();
    for (const source of sources) {
      const projects = new Map(source.projects.filter(project => typeof project?.id === 'string').map(project => [project.id, project]));
      for (const chat of source.conversations) {
        if (typeof chat?.id !== 'string' || !chat.id || currentIds.has(chat.id)) continue;
        const existing = rows.get(chat.id);
        if (!existing || timestamp(chat) > timestamp(existing.chat)) {
          rows.set(chat.id, { chat, sourceId: source.id, project: projects.get(chat.projectId), access: source.accessSettings });
        }
      }
    }
    return { rows, currentIds, unavailable };
  }

  async function status(currentConversations = []) {
    const { rows, unavailable } = await candidates(currentConversations);
    return { directory, previousCount: rows.size, unavailable };
  }

  async function migrationCandidates(currentConversations = []) {
    const { rows, unavailable } = await candidates(currentConversations);
    const conversations = [...rows.values()].sort((a, b) => timestamp(b.chat) - timestamp(a.chat)).map(({ chat, sourceId, project }) => ({
      id: chat.id, sourceId, title: chat.title || 'Untitled conversation', updatedAt: chat.updatedAt || chat.createdAt || '',
      project: project?.name || '', archived: chat.archived === true,
    }));
    return { conversations, unavailable };
  }

  // Access permissions are saved once per folder, not on each chat. Carry them
  // with the chats so a migrated one keeps what it was allowed to do.
  function withAccess(chat, access) {
    if (!['ask', 'auto', 'full'].includes(access?.accessMode)) return chat;
    const { accessMode, reviewCommands, safetyReviewer } = access;
    return { ...chat, settings: { ...chat.settings, accessMode,
      reviewCommands: reviewCommands === true, safetyReviewer: safetyReviewer ?? null } };
  }

  async function readSelected(entries, currentConversations = []) {
    if (!Array.isArray(entries) || entries.some(entry => typeof entry?.id !== 'string' || !entry.id || typeof entry.sourceId !== 'string')) {
      throw new Error('Choose conversations from a previous storage folder.');
    }
    const { rows, currentIds } = await candidates(currentConversations);
    const conversations = new Map();
    const projects = new Map();
    for (const entry of entries) {
      if (currentIds.has(entry.id)) continue;
      const row = rows.get(entry.id);
      if (!row || row.sourceId !== entry.sourceId) {
        throw new Error('A selected conversation is no longer available. Refresh the list and try again.');
      }
      conversations.set(entry.id, withAccess(row.chat, row.access));
      if (row.project && !projects.has(row.project.id)) projects.set(row.project.id, row.project);
    }
    return { conversations: [...conversations.values()], projects: [...projects.values()] };
  }

  return { directory, hasPreviousDirectories: previous.length > 0, acquire, release, isStorageDirectory, status, changeDirectory,
    migrationCandidates, readSelected, previousConversationData };
}

module.exports = { createConversationStorage };
