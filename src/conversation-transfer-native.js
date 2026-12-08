'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { nativeIdPattern } = require('./native-conversations');
const { allRuns, savedVersions } = require('./message-versions');
const { claudeWorkerCandidates } = require('./recovered-claude-workers');
const { locate } = require('./providers/process');
const { restoreNativeTitles } = require('./providers/codex');

const homeVariables = { codex: 'CODEX_HOME', claude: 'CLAUDE_CONFIG_DIR' };
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const codexFile = new RegExp('(?:^|-)(' + uuid + ')(?:_' + uuid + ')?\\.jsonl(?:\\.zst)?$', 'i');
const claudeFile = new RegExp('^(' + uuid + ')\\.jsonl$', 'i');
const claudeChildFile = /^agent-[a-z0-9_-]+\.(?:jsonl|meta\.json)$/i;
const invalidPart = /[\\:\x00-\x1f\x7f<>"|?*]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

function nativeTransferHome(provider, { dataDir, cwd = process.cwd(), homes = {} } = {}) {
  if (!Object.hasOwn(homeVariables, provider)) throw new Error('This provider has no supported conversation directory.');
  const base = provider === 'codex' && dataDir ? path.join(dataDir, 'provider-workspace') : cwd;
  return path.resolve(base, homes[provider] || process.env[homeVariables[provider]] || path.join(os.homedir(), '.' + provider));
}

function nativeTransferFileId(provider, relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length > 1200) throw new Error('Invalid native conversation path.');
  const parts = relativePath.split('/');
  if (parts.some(part => !part || part.length > 255 || invalidPart.test(part))) throw new Error('Invalid native conversation path.');
  let id;
  if (provider === 'codex' && (parts[0] === 'archived_sessions' && parts.length === 2 ||
      parts[0] === 'sessions' && parts.length >= 2 && parts.length <= 5)) {
    id = codexFile.exec(parts.at(-1))?.[1];
  } else if (provider === 'claude' && parts[0] === 'projects') {
    if (parts.length === 3) id = claudeFile.exec(parts[2])?.[1];
    if (parts.length === 5 && nativeIdPattern.test(parts[2]) && parts[3] === 'subagents' && claudeChildFile.test(parts[4])) id = parts[2];
  }
  if (!id) throw new Error('The archive contains a file outside the supported native conversation format.');
  return id.toLowerCase();
}

async function directoryEntry(filename) {
  return fs.lstat(filename).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function nativeTransferDestination(provider, relativePath, { createDirectories = false, ...options } = {}) {
  nativeTransferFileId(provider, relativePath);
  const home = nativeTransferHome(provider, options);
  if (createDirectories) await fs.mkdir(home, { recursive: true, mode: 0o700 });
  let parent = await fs.realpath(home).catch(error => {
    if (!createDirectories && error.code === 'ENOENT') return home;
    throw error;
  });
  const parts = relativePath.split('/');
  for (const entry of parts.slice(0, -1)) {
    parent = path.join(parent, entry);
    let item = await directoryEntry(parent);
    if (!item && createDirectories) {
      await fs.mkdir(parent, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      item = await fs.lstat(parent);
    }
    if (item && !item.isDirectory()) throw new Error('A native conversation directory is occupied or is a link.');
  }
  const target = path.join(parent, parts.at(-1));
  const existing = await directoryEntry(target);
  if (existing && !existing.isFile()) throw new Error('A native conversation file is occupied or is a link.');
  return target;
}

async function collectNativeTransferFiles(conversations, { providerImport, ...options } = {}) {
  const requests = new Map();
  function include(provider, id, home) {
    if (!Object.hasOwn(homeVariables, provider)) return;
    // A linked session can belong to a provider profile other than the current default.
    if (typeof home !== 'string' || !path.isAbsolute(home)) home = nativeTransferHome(provider, options);
    const key = JSON.stringify([provider, home]);
    if (!requests.has(key)) requests.set(key, { provider, home, ids: new Set() });
    if (typeof id === 'string' && nativeIdPattern.test(id)) requests.get(key).ids.add(id.toLowerCase());
    return requests.get(key);
  }

  include('codex').all = true;
  for (const conversation of conversations) {
    for (const lane of [conversation, ...(conversation.agentChats ?? [])]) {
      const homesBySession = new Map();
      for (const history of [lane, ...savedVersions(lane)]) {
        for (const [key, link] of Object.entries(history.nativeSessions ?? {})) {
          if (!link) continue;
          const provider = link.kind || key;
          include(provider, link.id, link.home);
          if (link.home) homesBySession.set(link.id, link.home);
        }
      }
      for (const run of allRuns(lane)) {
        const { id } = run.nativeSession ?? {};
        const home = homesBySession.get(id);
        if (id) include(run.model?.provider, id, home);
        for (const worker of run.nativeWorkers ?? []) include('codex', worker.id, run.model?.provider === 'codex' ? home : undefined);
      }
    }
    for (const worker of claudeWorkerCandidates(conversation)) include('claude', worker.nativeId);
  }

  const files = new Map();
  const missing = [];
  for (const request of requests.values()) {
    const source = await providerImport.transferFiles({ ...request, ids: [...request.ids] });
    for (const id of source.missing) missing.push({ provider: request.provider, nativeId: id });
    for (const file of source.files) {
      try {
        if (nativeTransferFileId(file.provider, file.relativePath) !== file.nativeId) throw new Error('Session file ID does not match.');
      } catch {
        missing.push({ provider: file.provider, nativeId: file.nativeId, reason: 'unrecognized path' });
        continue;
      }
      const key = file.provider + ':' + file.relativePath.toLowerCase();
      const previous = files.get(key);
      if (!previous) files.set(key, file);
      else if (path.relative(previous.sourcePath, file.sourcePath)) {
        missing.push({ provider: file.provider, nativeId: file.nativeId, reason: 'conflicting path' });
      }
    }
  }
  return { files: [...files.values()], missing };
}

async function rebaseNativeTransferLinks(conversations, restoredFiles, options = {}) {
  const restored = new Set(restoredFiles.map(file => file.provider + ':' + nativeTransferFileId(file.provider, file.relativePath)));
  const existingFolders = new Map();
  function workspaceExists(folder) {
    if (typeof folder !== 'string' || !path.isAbsolute(folder) || folder.includes('\0') ||
      process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(folder)) return false;
    if (!existingFolders.has(folder)) {
      existingFolders.set(folder, fs.stat(folder).then(stat => stat.isDirectory(), () => false));
    }
    return existingFolders.get(folder);
  }
  for (const conversation of conversations) {
    for (const lane of [conversation, ...(conversation.agentChats ?? [])]) {
      for (const version of [lane, ...savedVersions(lane)]) {
        for (const [key, link] of Object.entries(version.nativeSessions ?? {})) {
          if (!link || typeof link.id !== 'string') continue;
          const provider = link.kind || key;
          if (!restored.has(provider + ':' + link.id.toLowerCase())) continue;
          link.home = nativeTransferHome(provider, options);
          delete link.handedOff;
          if (!await workspaceExists(link.cwd)) {
            delete link.cwd;
            link.adopted = false;
          }
        }
      }
    }
  }
  return conversations;
}

async function restoreCodexTransferTitles(files, { dataDir, signal = AbortSignal.timeout(30_000) } = {}) {
  const sessions = files.filter(file => file.provider === 'codex' && typeof file.title === 'string' && file.title.trim());
  if (!sessions.length) return { updated: 0, unavailable: 0 };
  const command = await locate('codex');
  if (!command) return { updated: 0, unavailable: new Set(sessions.map(file => file.nativeId)).size };
  const cwd = path.join(dataDir, 'provider-workspace');
  await fs.mkdir(cwd, { recursive: true });
  return restoreNativeTitles(command, { cwd, signal, sessions, home: nativeTransferHome('codex', { dataDir }) });
}

module.exports = { collectNativeTransferFiles, nativeTransferDestination, nativeTransferFileId, nativeTransferHome,
  rebaseNativeTransferLinks, restoreCodexTransferTitles };
