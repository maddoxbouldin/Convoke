'use strict';

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { nativeIdPattern } = require('../native-conversations');

// Codex restores the original dynamic tool declarations when resuming a
// rollout. This stable entry point also reaches tools added on later turns.
const toolDirectory = {
  type: 'function', name: 'convoke_tools',
  description: 'List the currently available Convoke tools by passing {}. To call one, supply its name and arguments.',
  inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, additionalProperties: false },
};

let flock;
async function hasNativeWriter(home, id) {
  // Codex holds an OS lock for the lifetime of a writable thread. The empty
  // file can outlive the owner, so its existence alone says nothing.
  if (!nativeIdPattern.test(id) || !path.isAbsolute(home)) return false;
  let file;
  try {
    file = await fs.open(path.join(home, 'thread-writer-locks', id.toLowerCase() + '.lock'),
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    if (!(await file.stat()).isFile()) return false;
    if (process.platform === 'win32') {
      // A Windows byte-range lock rejects even a one-byte read at EOF.
      try { await file.read(Buffer.alloc(1), 0, 1, 0); }
      catch (error) { return error.code === 'EBUSY'; }
    } else if (process.platform === 'darwin' || process.platform === 'linux') {
      const koffi = require('koffi');
      flock ??= koffi.load(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6').func('int flock(int, int)');
      // Probe with LOCK_SH | LOCK_NB. Release immediately so the CLI can resume.
      if (flock(file.fd, 1 | 4) !== 0) return koffi.errno() === os.constants.errno.EWOULDBLOCK;
      flock(file.fd, 8); // LOCK_UN
    }
  } catch {
    // Missing files, unsupported runtimes and I/O errors leave the decision to Codex.
  } finally { await file?.close(); }
  return false;
}

// App settings merge by connector ID. A default deny alone would still expose
// connectors explicitly enabled in a user profile or an adopted project.
const soundId = 'connector_openai_audiogen';
const videoId = 'connector_openai_video_tool';
function mediaConfig(config, sound, video, previous) {
  const apps = config?.apps ?? {};
  const allowed = id => config?.features?.apps !== false && (apps[id]?.enabled ?? apps._default?.enabled ?? true);
  const settings = { _default: { enabled: false } };
  for (const id of Object.keys({ ...previous, ...apps })) settings[id] = { enabled: false };
  if (sound && allowed(soundId)) settings[soundId] = { enabled: true };
  if (video && allowed(videoId)) settings[videoId] = { enabled: true };
  return { apps: !!(settings[soundId]?.enabled || settings[videoId]?.enabled), settings,
    sound: settings[soundId]?.enabled, video: settings[videoId]?.enabled };
}

async function preservedNativeConfig(call, common, originalCwd, hostBridge) {
  // Overriding cwd on resume would permanently change the native working folder.
  if (typeof originalCwd !== 'string' || !path.isAbsolute(originalCwd)) {
    throw new Error('Codex could not identify the linked chat’s original working folder.');
  }
  const { cwd, ...preserved } = common;
  const { config } = path.relative(cwd, originalCwd)
    ? await call('config/read', { cwd: originalCwd, includeLayers: false }) : {};
  const mcp_servers = { ...preserved.config?.mcp_servers, ...Object.fromEntries(
    Object.keys(config?.mcp_servers || {}).map(name => [name, { enabled: false }])) };
  if (hostBridge) {
    if (Object.hasOwn(mcp_servers, hostBridge.name)) throw new Error('The Convoke tool server name conflicts with an existing MCP server.');
    mcp_servers[hostBridge.name] = hostBridge.config;
  }
  const previous = preserved.config?.apps;
  const media = previous && mediaConfig(config, previous[soundId]?.enabled, previous[videoId]?.enabled, previous);
  return { ...preserved, config: {
    ...preserved.config, mcp_servers,
    ...(media && { apps: media.settings }),
    features: { ...preserved.config?.features, ...(media && { apps: media.apps }), hooks: false,
      shell_snapshot: false, shell_tool: false, multi_agent: false },
  } };
}

function readOnly(result) {
  return result.approvalPolicy === 'never' && result.sandbox?.type === 'readOnly' && result.sandbox.networkAccess !== true;
}

function finalAnswer(turn) {
  if (turn?.status !== 'completed') return undefined;
  const hasText = item => item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim();
  return turn.items?.findLast(item => item.phase === 'final_answer' && hasText(item)) ??
    turn.items?.findLast(item => item.phase !== 'commentary' && hasText(item));
}

async function forkNativeThread(call, options, codexHome) {
  const { sourceId, itemId, text, home, privateCwd, title } = options;
  if (!nativeIdPattern.test(sourceId || '') || !path.isAbsolute(codexHome || '') ||
      (home && path.relative(codexHome, home)) || (!itemId && !text?.trim())) return null;
  const { thread: source } = await call('thread/read', { threadId: sourceId });
  if (source?.id !== sourceId || source.ephemeral !== false || !path.isAbsolute(source.cwd || '') || source.status?.type === 'active') return null;
  let cutoff;
  let cursor;
  const seen = new Set();
  do {
    const page = await call('thread/turns/list', { threadId: sourceId, cursor, limit: 12, itemsView: 'full', sortDirection: 'desc' });
    for (const turn of page.data) {
      const item = finalAnswer(turn);
      if (!item || (itemId && item.id !== itemId) || (text && item.text?.trim() !== text.trim())) continue;
      if (cutoff) return null;
      cutoff = turn;
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) return null;
    seen.add(cursor);
  } while (cursor);
  if (!cutoff) return null;
  const { config } = await call('config/read', { cwd: privateCwd, includeLayers: false });
  const common = { cwd: privateCwd, approvalPolicy: 'never', sandbox: 'read-only', config: { web_search: 'disabled',
    mcp_servers: Object.fromEntries(Object.keys(config?.mcp_servers || {}).map(name => [name, { enabled: false }])) } };
  const permissions = await preservedNativeConfig(call, common, source.cwd);
  const result = await call('thread/fork', { ...permissions, cwd: source.cwd, threadId: sourceId, lastTurnId: cutoff.id, ephemeral: false,
    excludeTurns: true, deferGoalContinuation: true });
  const fork = result.thread;
  if (!fork || !nativeIdPattern.test(fork.id || '') || fork.id.toLowerCase() === sourceId.toLowerCase() ||
      fork.forkedFromId !== sourceId || fork.ephemeral !== false) return null;
  // Older servers may ignore unfamiliar cutoff fields. Only link a verified copy.
  const latest = await call('thread/turns/list', { threadId: fork.id, limit: 1, itemsView: 'full', sortDirection: 'desc' });
  const copied = latest.data?.[0];
  const copiedAnswer = finalAnswer(copied);
  if (!readOnly(result) || !path.isAbsolute(fork.cwd || '') || path.relative(source.cwd, fork.cwd) ||
      !copiedAnswer || copied.id !== cutoff.id || copiedAnswer.text !== finalAnswer(cutoff).text) {
    await call('thread/archive', { threadId: fork.id });
    return null;
  }
  if (title?.trim()) {
    try { await call('thread/name/set', { threadId: fork.id, name: title.trim().slice(0, 250) }); }
    catch (error) { if (options.signal?.aborted) throw error; }
  }
  return { id: fork.id, home: codexHome, cwd: fork.cwd, adopted: true,
    ...(typeof copiedAnswer.id === 'string' && { cutoffItemId: copiedAnswer.id }) };
}

async function openNativeThread(call, options, common, tools, codexHome, claimSession, hostBridge, environments = []) {
  const { nativeSession, onEvent, signal } = options;
  const { id, title, group } = nativeSession;
  const resume = id !== undefined;
  let projectId;
  let resumeOptions = common;
  if (resume) {
    if (typeof id !== 'string' || !nativeIdPattern.test(id)) throw new Error('Invalid linked Codex thread ID.');
    if (nativeSession.home && (!path.isAbsolute(codexHome || '') || path.relative(nativeSession.home, codexHome))) {
      throw new Error('This chat belongs to another Codex profile. Restore its Codex home before continuing.');
    }
    // A private server cannot see another client's in-memory thread. Also
    // inspect the newest persisted turn before opening a second writer.
    const previous = await call('thread/read', { threadId: id });
    if (previous.thread?.id !== id || previous.thread.ephemeral !== false) throw new Error('Codex could not find the linked persistent chat.');
    const recent = await call('thread/turns/list', { threadId: id, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
    if (previous.thread.status?.type === 'active' || recent.data?.[0]?.status === 'inProgress') {
      throw new Error('The linked Codex chat has an active turn. Wait for it to finish before sending.');
    }
    if (nativeSession.adopted) {
      resumeOptions = await preservedNativeConfig(call, common, previous.thread.cwd, hostBridge);
    }
  } else if (group) {
    try {
      const { project } = await call('project/create', { name: 'Convo', roots: [], idempotencyKey: 'convoke.native-sessions.convo.v1' });
      if (!project?.id) throw new Error('Codex returned no project ID.');
      projectId = project.id;
    } catch (error) {
      if (signal?.aborted) throw error;
      onEvent({ type: 'status', text: 'Codex could not open the Convo project. This chat will be saved without a project.' });
    }
  }
  const result = resume
    ? await call('thread/resume', { ...resumeOptions, threadId: id, excludeTurns: true })
    : await call('thread/start', { ...common, ...(projectId && { projectId }), ephemeral: false,
      allowProviderModelFallback: false, environments, dynamicTools: [...tools, toolDirectory] });
  const { thread } = result;
  if (thread?.ephemeral !== false || typeof thread.id !== 'string' || !nativeIdPattern.test(thread.id) || (resume && thread.id !== id)) {
    throw new Error('Codex did not confirm the requested persistent chat.');
  }
  claimSession?.(thread.id);
  const event = { type: 'native_session', sessionId: thread.id };
  if (!resume) event.grouped = Boolean(projectId && thread.projectId === projectId);
  if (typeof codexHome === 'string' && path.isAbsolute(codexHome) && path.relative(path.join(os.homedir(), '.codex'), codexHome)) {
    event.home = codexHome;
  }
  await onEvent(event);
  if (thread.status?.type === 'active') throw new Error('The linked Codex chat already has an active turn.');
  if (!readOnly(result)) {
    throw new Error('Codex could not confirm the read-only permissions required by Convoke.');
  }
  if (resume && common.model && result.model !== common.model) throw new Error('Codex could not resume the chat with the selected model.');
  if (!resume && typeof title === 'string' && title.trim()) {
    try {
      await call('thread/name/set', { threadId: thread.id, name: title.trim().slice(0, 250) });
    } catch (error) {
      if (signal?.aborted) throw error;
      onEvent({ type: 'status', text: 'Codex saved the chat with its default title.' });
    }
  }
  return result;
}

module.exports = { openNativeThread, forkNativeThread, finalAnswer, toolDirectory, hasNativeWriter, mediaConfig };
