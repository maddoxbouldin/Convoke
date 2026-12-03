const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const path = require('node:path');
const { makeBranch } = require('./conversation-branch');
const { liveRuns: liveUsageRuns, usageCatalog } = require('./renderer/usage-data');
const { buildUsageArchive, describeChatUsage } = require('./usage-archive');
const { prepareConversationLogRemoval } = require('./conversation-logs');
const { createProviderImport } = require('./provider-import');
const { containsReplyMediaReference } = require('./reply-media');
const { convokeSessionRoot, providerIdPattern } = require('./providers/session-paths');
const { accessModes, createActionApprovals } = require('./action-approvals');
const { hasWorkerRepository, ensureWorkerWorktree } = require('./workbench/git');
const { requestsComputerUse, wasComputerTurn } = require('./orchestration/computer-turn');
const { requestsSolo } = require('./orchestration/delegation-turn');
const { compactProviderHandoff } = require('./orchestration/context');
const { nativeProviders, nativeLabels, nativeIdPattern, digest, externalMessages } = require('./native-conversations');

const PROVIDER_LABELS = { claude: 'Claude', codex: 'Codex' };
const ACTIVE_AGENT_STATES = new Set(['queued', 'planning', 'running']);
const MAX_WORKERS = 12;
const DEFAULT_ACCESS_SETTINGS = { accessMode: 'ask', reviewCommands: false, safetyReviewer: null };
const USAGE_FIELDS = [
  'inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheCreationInputTokens',
  'reasoningTokens', 'totalTokens', 'reportedCostUsd',
];

function readAccessSettings(settings) {
  return {
    accessMode: accessModes.has(settings?.accessMode) ? settings.accessMode : 'ask',
    reviewCommands: settings?.reviewCommands === true,
    safetyReviewer: settings?.safetyReviewer ?? null,
  };
}

function initialProviders() {
  return Object.entries(PROVIDER_LABELS).map(([id, label]) => ({
    id, label, installed: null, authenticated: null, models: [], status: 'checking',
    message: 'Checking the local installation.',
  }));
}

function requiredString(value, label, limit) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(label + ' is required.');
  if (value.length > limit) throw new Error(label + ' must be at most ' + limit.toLocaleString() + ' characters.');
  return value.trim();
}

function topicTitle(text) {
  const firstLine = text.trim().split(/\r?\n/, 1)[0].replace(/^[\s#>*"`]+|[\s?!.:"`]+$/g, '');
  const topic = firstLine.replace(/^(?:(?:can|could|would) you\s+|please\s+|help me\s+)+/i, '').trim() || firstLine;
  const words = topic.split(/\s+/).slice(0, 8).join(' ');
  const shortened = words.length > 58 ? words.slice(0, 55).trimEnd() + '…' : words;
  return shortened ? shortened[0].toUpperCase() + shortened.slice(1) : 'New conversation';
}

function stopAgents(run, status, error) {
  for (const agent of run.agents) {
    if (!ACTIVE_AGENT_STATES.has(agent.status)) continue;
    agent.status = status;
    if (error) agent.error = error;
  }
}

async function deliverSteer(handler, entry, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  deadline.throwIfAborted();
  let stop;
  const interrupted = new Promise((_, reject) => {
    stop = () => reject(deadline.reason);
    deadline.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([handler(entry), interrupted]); }
  finally { deadline.removeEventListener('abort', stop); }
}

function createWorkspace({ store, dataDir, providers, orchestrator, isShared = () => false, sessionRoot = (provider, cwd) => convokeSessionRoot(dataDir, provider, cwd),
  getGitPreferences = () => ({}), getNativePreferences = () => ({ nativeSessions: false }), providerImport = createProviderImport({ dataDir }),
  publish = () => {}, publishProviderState, reportError = console.error }) {
  const saved = store.load();
  saved.accessSettings = accessModes.has(saved.accessSettings?.accessMode) ? readAccessSettings(saved.accessSettings) : null;
  for (const conversation of saved.conversations) {
    conversation.pinned = conversation.pinned === true;
  }
  let descriptions = initialProviders();
  let providerRevision = 0;
  let providerStateRevision = 0;
  let revision = 0;
  let discovery;
  let catalogRefresh;
  let usageDiscovery;
  let providerUsage = Object.keys(PROVIDER_LABELS).map(id => ({ id, status: 'checking', windows: [] }));
  let updateTimer;
  let providerUpdateTimer;
  let pendingProviderState = {};
  let checkpointTimer;
  let checkpointWrite;
  let nativeSyncTimer;
  let nativeSyncStarted = false;
  const nativeSyncSnapshots = new WeakMap();
  let closing = false;
  const liveRuns = new Map();
  const queuedMessageEdits = new WeakSet();
  const activeWorkerCheckouts = new Set();
  const openingNative = new Set();
  const pendingNativeForks = new Set();
  const startedText = new WeakMap();
  const approvals = createActionApprovals({ change, dataDir, reportError });

  function getProviderState() {
    return { providers: descriptions, providerRevision, providerUsage, providerStateRevision };
  }

  function queueWithEdits(lane) {
    if (!lane.queuedMessages?.some(entry => queuedMessageEdits.has(entry))) return lane;
    return { ...lane, queuedMessages: lane.queuedMessages.map(entry =>
      queuedMessageEdits.has(entry) ? { ...entry, editing: true } : entry) };
  }

  function conversationWithEdits(conversation) {
    const main = queueWithEdits(conversation);
    const agentChats = conversation.agentChats?.map(queueWithEdits);
    return agentChats?.some((lane, index) => lane !== conversation.agentChats[index]) ? { ...main, agentChats } : main;
  }

  function getState() {
    const { projects, conversations, activeConversationId, accessSettings } = saved;
    const hasActiveAccessTurns = [...liveRuns.values()].some(canApplyAccess);
    return { projects, conversations: conversations.map(conversationWithEdits), activeConversationId, accessSettings, hasActiveAccessTurns, usageArchive: saved.usageArchive,
      revision, ...getProviderState(), pendingApprovals: approvals.pending() };
  }

  function commit() {
    clearTimeout(checkpointTimer);
    checkpointTimer = undefined;
    store.save(saved);
  }

  function announce(immediately = false) {
    revision += 1;
    if (immediately) {
      clearTimeout(updateTimer);
      updateTimer = undefined;
      publish(getState());
    } else if (!updateTimer) {
      updateTimer = setTimeout(() => {
        updateTimer = undefined;
        publish(getState());
      }, 85);
    }
  }

  function announceProviderState(patch) {
    providerStateRevision += 1;
    if (!publishProviderState) {
      announce();
      return;
    }
    Object.assign(pendingProviderState, patch);
    if (!providerUpdateTimer) {
      providerUpdateTimer = setTimeout(() => {
        providerUpdateTimer = undefined;
        const update = { ...pendingProviderState, providerStateRevision };
        pendingProviderState = {};
        publishProviderState(update);
      }, 85);
    }
  }

  function change() {
    commit();
    announce(true);
    return getState();
  }

  function checkpoint() {
    if (checkpointTimer) return;
    checkpointTimer = setTimeout(() => {
      checkpointTimer = undefined;
      if (store.saveCheckpoint) {
        checkpointWrite = store.saveCheckpoint(saved).catch(reportError);
        return;
      }
      try {
        commit();
      } catch (error) {
        reportError(error);
      }
    }, 600);
  }

  function refreshProviders() {
    if (!discovery) {
      const updateCatalog = result => {
        if (!closing && !isDeepStrictEqual(descriptions, result)) {
          descriptions = result;
          providerRevision += 1;
          announceProviderState({ providers: descriptions, providerRevision });
        }
      };
      const refresh = new Map();
      catalogRefresh = refresh;
      const applyModels = rows => rows.map(provider => refresh.has(provider.id)
        ? { ...provider, models: refresh.get(provider.id) } : provider);
      discovery = Promise.resolve().then(() => providers.list({ refresh: true, onCatalogUpdate(id, models) {
        if (catalogRefresh !== refresh) return;
        refresh.set(id, models);
        if (!discovery) updateCatalog(applyModels(descriptions));
      } })).catch(error =>
        initialProviders().map(provider => ({ ...provider, status: 'error', message: error.message }))
      ).then(result => {
        discovery = undefined;
        updateCatalog(applyModels(result));
      });
    }
    return discovery.then(getState);
  }

  function refreshUsage({ refresh = true } = {}) {
    if (closing || typeof providers.usage !== 'function') return Promise.resolve(getState());
    if (!usageDiscovery) {
      function retainOnTimeout(row) {
        if (!row.timedOut) return row;
        const previous = providerUsage.find(entry => entry.id === row.id);
        if (!previous || !['ready','stale'].includes(previous.status)) return row;
        const windows = (previous.windows || []).filter(window => !window.resetAt || Date.parse(window.resetAt) > Date.now());
        if (!windows.length && !previous.balance && !previous.balances?.length) return row;
        return { ...previous, windows, status:'stale', message:'Refresh timed out. Showing the last reported usage.' };
      }
      function update(rows) {
        if (!closing && !isDeepStrictEqual(providerUsage, rows)) {
          providerUsage = rows;
          announceProviderState({ providerUsage });
        }
      }
      function onProvider(row) {
        if (closing) return;
        const index = providerUsage.findIndex(entry => entry.id === row.id);
        const next = [...providerUsage];
        next[index < 0 ? next.length : index] = retainOnTimeout(row);
        update(next);
      }
      usageDiscovery = Promise.resolve().then(() => providers.usage({ refresh, onProvider })).then(result => {
        if (Array.isArray(result)) update(result.map(retainOnTimeout));
      }).catch(error => {
        reportError(error);
        update(providerUsage.map(row => row.status === 'checking'
          ? { ...row, status:'unavailable', message:'Could not refresh provider usage.' } : row));
      }).finally(() => {
        usageDiscovery = undefined;
      });
    }
    return usageDiscovery.then(getState);
  }

  function conversationFor(id) {
    const found = saved.conversations.find(conversation => conversation.id === id);
    if (!found) throw new Error('This conversation could not be found.');
    return found;
  }

  function projectFor(id) {
    if (id == null || id === '') return null;
    const found = saved.projects.find(project => project.id === id);
    if (!found) throw new Error('This project could not be found.');
    return found;
  }

  function makeConversation(projectId) {
    const project = projectFor(projectId);
    const previous = saved.conversations.find(item => item.id === saved.activeConversationId);
    const now = new Date().toISOString();
    return {
      id: randomUUID(), title: 'New conversation', projectId: project?.id ?? null, createdAt: now, updatedAt: now,
      messages: [], runs: [], pinned: false,
      ...(getNativePreferences().nativeSessions !== false && { nativeSessions: {} }),
      settings: {
        lead: previous?.settings.lead ?? { provider: 'codex', model: '' },
        workers: [], autoDelegate: previous?.settings.autoDelegate ?? true,
      },
    };
  }

  function createConversation({ projectId } = {}) {
    const conversation = makeConversation(projectId);
    saved.conversations.unshift(conversation);
    saved.activeConversationId = conversation.id;
    return change();
  }

  function importedIdsFor(providerId) {
    const known = new Set();
    for (const chat of saved.conversations) {
      if (chat.importedFrom?.providerId === providerId) known.add(chat.importedFrom.id);
      const link = nativeLink(chat, providerId);
      if (link) known.add(digest(providerId + ':' + link.id.toLowerCase()));
    }
    return known;
  }

  async function listProviderConversations({ providerId } = {}) {
    const { conversations, skipped } = await providerImport.list(providerId);
    const imported = importedIdsFor(providerId);
    return { conversations: conversations.map(item => ({ ...item, imported: imported.has(item.id) })), skipped };
  }

  function nativeLink(conversation, providerId) {
    const link = conversation.nativeSessions && Object.hasOwn(conversation.nativeSessions, providerId)
      ? conversation.nativeSessions[providerId] : null;
    return nativeProviders.has(link?.kind || providerId) && typeof link?.id === 'string' && nativeIdPattern.test(link.id) ? link : null;
  }

  function nativeKind(providerId) {
    if (Object.hasOwn(PROVIDER_LABELS, providerId)) return providerId;
    const provider = descriptions.find(row => row.id === providerId);
    return provider?.nativeSessions === true && nativeProviders.has(provider.kind) ? provider.kind : null;
  }

  function canSyncNative(conversation) {
    return !closing && !isShared(conversation) && !conversation.runs.some(run => run.status === 'running');
  }

  function guardNativeIdle(conversation) {
    if (!canSyncNative(conversation)) {
      throw new Error('Wait for this Convoke chat to finish before opening or syncing its provider session.');
    }
  }

  async function originalConversation({ id, providerId } = {}) {
    const conversation = conversationFor(id);
    const link = nativeLink(conversation, providerId);
    if (link) {
      guardNativeIdle(conversation);
      const kind = link.kind || providerId;
      const original = await providerImport.linked(kind, link);
      if (!original) throw new Error('The linked provider session could not be found.');
      return { providerId: kind, nativeId: link.id, home: original.home, cwd: original.cwd || link.cwd, file: original.file };
    }
    const source = conversation.importedFrom;
    if (!source) throw new Error('This chat has no imported original.');
    return providerImport.original(source.providerId, source.id);
  }

  async function openOriginalConversation(payload, launch) {
    const conversation = conversationFor(payload?.id);
    const link = nativeLink(conversation, payload?.providerId);
    const source = await originalConversation(payload);
    if (!link) return launch(source);
    guardNativeIdle(conversation);
    if (link.kind === 'aider-cli') return launch(source);
    if (openingNative.has(link)) throw new Error('This provider session is already opening.');
    openingNative.add(link);
    const wasHandedOff = link.handedOff === true;
    link.handedOff = true;
    let terminal;
    try {
      change();
      terminal = await launch(source);
    } catch (error) {
      if (!wasHandedOff) delete link.handedOff;
      change();
      throw error;
    } finally {
      openingNative.delete(link);
    }
    return { ...getState(), ...(terminal?.interactive && { openedTerminalId: terminal.id }) };
  }

  async function readNativeMessages(conversation, providerId, link) {
    if (link.kind === 'aider-cli') return [];
    const source = await providerImport.linked(link.kind || providerId, link);
    if (!source) return null;
    return nativeMessages(conversation, providerId, link.id, source.messages, source.cwd || link.cwd, source.historyBase);
  }

  function nativeMessages(conversation, providerId, nativeId, messages, cwd, historyBase) {
    const link = nativeLink(conversation, providerId);
    // Paginated Codex rollouts reference their base history instead of repeating it.
    if (link?.forkCutoff && historyBase !== link.forkCutoff.sourceId) {
      const { itemId, fingerprint } = link.forkCutoff;
      let index = itemId ? messages.findIndex(message => message.itemId === itemId && message.role === 'assistant') : -1;
      if (index < 0) index = messages.findIndex(message => message.role === 'assistant' && digest(message.text.trim()) === fingerprint);
      if (index < 0) return [];
      messages = messages.slice(index + 1);
    }
    const label = PROVIDER_LABELS[providerId] || descriptions.find(row => row.id === providerId)?.label ||
      nativeLabels[link?.kind] || 'Provider';
    return externalMessages(conversation, providerId, nativeId, messages).map(message => ({
      id: randomUUID(), role: message.role, text: message.text, createdAt: message.createdAt,
      nativeSource: message.nativeSource,
      ...(message.role === 'assistant' && { participant: { provider: providerId, name: label, model: message.model },
        ...(cwd && { mediaCwd: cwd }) }),
    }));
  }

  async function linkImportedConversation({ id } = {}) {
    const conversation = conversationFor(id);
    const original = conversation.importedFrom;
    if (!original || !Object.hasOwn(PROVIDER_LABELS, original.providerId)) throw new Error('This chat has no provider original.');
    const providerId = original.providerId;
    if (nativeLink(conversation, providerId)) return getState();
    guardNativeIdle(conversation);
    const source = await providerImport.original(providerId, original.id);
    const linked = await providerImport.linked(providerId, { id: source.nativeId, home: source.home });
    if (!linked) throw new Error('The original provider session is no longer available.');
    guardNativeIdle(conversation);
    if (conversationFor(id) !== conversation) throw new Error('This chat changed while Convoke read the original.');
    if (nativeLink(conversation, providerId)) return getState();
    const incoming = nativeMessages(conversation, providerId, source.nativeId, linked.messages, linked.cwd);
    const existing = new Map();
    const key = message => JSON.stringify([message.role, message.text.trim(), message.createdAt]);
    for (const [index, message] of conversation.messages.entries()) {
      if (message.runId || message.nativeSource) continue;
      const value = key(message);
      if (!existing.has(value)) existing.set(value, []);
      existing.get(value).push(index);
    }
    let last = -1;
    const additions = [];
    for (const message of incoming) {
      const index = existing.get(key(message))?.shift();
      if (index === undefined) additions.push(message);
      else {
        last = Math.max(index, last);
        conversation.messages[index].nativeSource = message.nativeSource;
        if (message.mediaCwd) conversation.messages[index].mediaCwd = message.mediaCwd;
      }
    }
    if (last === -1 && conversation.messages.length) throw new Error('Convoke could not match the copied chat with its original.');
    (conversation.nativeSessions ??= {})[providerId] = {
      id: source.nativeId, home: source.home, cwd: linked.cwd, adopted: true, lastMessageId: conversation.messages[last]?.id,
    };
    conversation.messages.push(...additions);
    return change();
  }

  async function mergeNativeConversation({ id, providerId, continueHere }, observed) {
    const conversation = conversationFor(id);
    const link = nativeLink(conversation, providerId);
    if (!link) throw new Error('This chat has no linked provider session.');
    guardNativeIdle(conversation);
    if (openingNative.has(link)) throw new Error('Wait for the provider session to open before syncing it.');
    let incoming;
    if (observed) {
      const source = await providerImport.linked(link.kind || providerId, link, { after: observed.version });
      if (source?.unchanged) return false;
      if (source) {
        incoming = nativeMessages(conversation, providerId, link.id, source.messages, source.cwd || link.cwd, source.historyBase);
        observed.version = source.version;
      }
    } else {
      incoming = await readNativeMessages(conversation, providerId, link);
    }
    if (!incoming) throw new Error('The linked provider session could not be found.');
    guardNativeIdle(conversation);
    if (openingNative.has(link)) throw new Error('Wait for the provider session to open before syncing it.');
    if (conversationFor(id) !== conversation || nativeLink(conversation, providerId) !== link) {
      throw new Error('This provider session changed while Convoke was reading it.');
    }
    const known = new Set(conversation.messages.filter(message => message.nativeSource?.id === link.id)
      .map(message => message.nativeSource.key));
    const added = incoming.filter(message => !known.has(message.nativeSource.key));
    conversation.messages.push(...added);
    conversation.updatedAt = [conversation.updatedAt, ...added.map(message => message.createdAt)].sort().at(-1);
    if (observed && saved.activeConversationId !== id && added.some(message => message.role === 'assistant')) {
      conversation.unreadCompletion = true;
    }
    if (continueHere) delete link.handedOff;
    return Boolean(added.length || continueHere);
  }

  async function syncNativeConversation(options = {}) {
    return await mergeNativeConversation(options) ? change() : getState();
  }

  function watchNativeSessions() {
    if (closing || nativeSyncStarted) return;
    nativeSyncStarted = true;
    schedule();

    function schedule() {
      if (closing) return;
      nativeSyncTimer = setTimeout(() => void poll().finally(schedule), 2000);
      nativeSyncTimer.unref();
    }

    async function poll() {
      const ready = [];
      for (const chat of saved.conversations) {
        if (chat.archived || !canSyncNative(chat)) continue;
        for (const providerId of Object.keys(chat.nativeSessions ?? {})) {
          const link = nativeLink(chat, providerId);
          if (!link || (link.kind || providerId) !== 'codex' || openingNative.has(link)) continue;
          const observed = nativeSyncSnapshots.get(link) ?? {};
          if (observed.retryAt > Date.now()) continue;
          nativeSyncSnapshots.set(link, observed);
          ready.push({ chat, providerId, observed });
        }
      }
      ready.sort((a, b) => Number(b.chat.id === saved.activeConversationId) - Number(a.chat.id === saved.activeConversationId));
      for (let i = 0; !closing && i < ready.length; i += 6) {
        const results = await Promise.all(ready.slice(i, i + 6).map(async ({ chat, providerId, observed }) => {
          const next = { version: observed.version };
          try {
            const changed = await mergeNativeConversation({ id: chat.id, providerId }, next);
            observed.version = next.version;
            return changed;
          } catch {
            observed.retryAt = Date.now() + 15000;
            return false;
          }
        }));
        if (!closing && results.some(Boolean)) {
          try { change(); } catch (error) { reportError(error); }
        }
      }
    }
  }

  async function importProviderConversations({ providerId, ids, linkNative = false } = {}) {
    if (closing) throw new Error('Convoke is closing.');
    const result = await providerImport.read(providerId, ids, importedIdsFor(providerId), { linkNative: linkNative === true });
    if (closing) throw new Error('Convoke is closing.');
    const latest = importedIdsFor(providerId);
    const alreadyImportedIds = result.alreadyImportedIds;
    let skipped = result.skipped;
    const added = [];
    for (const item of result.conversations) {
      if (latest.has(item.id)) {
        alreadyImportedIds.push(item.id);
        skipped += 1;
        continue;
      }
      latest.add(item.id);
      const conversation = makeConversation();
      delete conversation.nativeSessions;
      Object.assign(conversation, {
        title: item.title, titleEdited: true, createdAt: item.createdAt, updatedAt: item.updatedAt,
        importedFrom: { providerId, id: item.id },
        messages: item.messages.map(({ role, text, createdAt, model }) => ({ id: randomUUID(), role, text, createdAt,
          ...(role === 'assistant' && { participant: { provider: providerId, name: PROVIDER_LABELS[providerId], ...(model && { model }) },
            ...(item.cwd && { mediaCwd: item.cwd }) }) })),
      });
      if (item.original) {
        conversation.messages = nativeMessages({ messages: [], runs: [] }, providerId, item.original.id, item.messages, item.original.cwd);
        conversation.nativeSessions = { [providerId]: { ...item.original, adopted: true, lastMessageId: conversation.messages.at(-1)?.id } };
      }
      conversation.settings.lead = { provider: providerId, model: '' };
      added.push(conversation);
    }
    if (added.length) {
      added.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const conversations = [...added, ...saved.conversations];
      const activeConversationId = saved.activeConversationId ?? added[0].id;
      store.save({ ...saved, conversations, activeConversationId });
      saved.conversations = conversations;
      saved.activeConversationId = activeConversationId;
      announce(true);
    }
    return { state: getState(), imported: added.length, skipped,
      importedIds: added.map(chat => chat.importedFrom.id), alreadyImportedIds };
  }

  function selectConversation({ id, markRead }) {
    if (id === null) {
      if (saved.activeConversationId === null) return getState();
      saved.activeConversationId = null;
      return change();
    }
    const conversation = conversationFor(id);
    const switched = saved.activeConversationId !== conversation.id;
    saved.activeConversationId = conversation.id;
    if (markRead === true) {
      conversation.readAt = new Date().toISOString();
      conversation.unreadCompletion = false;
      delete conversation.markedUnread;
    }
    const snapshot = change();
    if (switched && !conversation.runs.some(run => run.status === 'running')) {
      for (const providerId of Object.keys(conversation.nativeSessions || {})) {
        if (nativeLink(conversation, providerId)) void syncNativeConversation({ id, providerId }).catch(() => {});
      }
    }
    return snapshot;
  }

  function markConversationUnread({ id } = {}) {
    const conversation = conversationFor(id);
    if (conversation.markedUnread) return getState();
    conversation.markedUnread = true;
    return change();
  }

  function selectRemaining(id) {
    if (saved.activeConversationId === id) saved.activeConversationId = saved.conversations.find(chat => !chat.archived && chat.id !== id)?.id || null;
  }

  function requireIdle(conversation) {
    if ([conversation, ...(conversation.agentChats || [])].some(lane => lane.runs.some(run => run.status === 'running'))) {
      throw new Error('Finish or stop the running turn before changing this conversation.');
    }
  }

  function archiveConversation({ id, archived }) {
    if (typeof archived !== 'boolean') throw new Error('Archived must be true or false.');
    const conversation = conversationFor(id);
    if (archived) requireIdle(conversation);
    conversation.archived = archived;
    if (archived) selectRemaining(id);
    return change();
  }

  function finishLogDeletion(entry, plan = prepareConversationLogRemoval(entry.id, entry.roots)) {
    plan.purge();
    const pendingLogDeletes = saved.pendingLogDeletes.filter(item => item !== entry);
    store.save({ ...saved, pendingLogDeletes });
    saved.pendingLogDeletes = pendingLogDeletes;
  }

  function conversationLogRoots(conversation) {
    const roots = Object.assign(Object.create(null), { codex: new Set(), claude: new Set() });
    // Older records predate saved archive paths. Resolve their possible work directories
    // without creating or modifying the project folders, including folders used before a move.
    const cwds = new Set([path.join(dataDir, 'Workspaces', conversation.workspaceId || conversation.id)]);
    for (const project of saved.projects) cwds.add(project.folder || path.join(dataDir, 'Workspaces', project.id));
    for (const provider of Object.keys(roots)) {
      for (const cwd of cwds) roots[provider].add(sessionRoot(provider, cwd));
    }
    for (const lane of [conversation, ...(conversation.agentChats || [])]) {
      for (const run of lane.runs) {
        if (run.inherited) continue;
        for (const [provider, stored] of Object.entries(run.archiveRoots || {})) {
          for (const root of [].concat(stored)) {
            if (typeof root !== 'string' || !path.isAbsolute(root)) continue;
            if (Object.hasOwn(PROVIDER_LABELS, provider)) {
              if (path.basename(root).toLowerCase() === 'sessions' && path.basename(path.dirname(root)).toLowerCase() === 'convoke') roots[provider].add(root);
            } else if (providerIdPattern.test(provider)) {
              const managedRoot = sessionRoot(provider, dataDir);
              if (path.relative(managedRoot, root) === '') (roots[provider] ??= new Set()).add(managedRoot);
            }
          }
        }
      }
    }
    return roots;
  }

  function deleteConversation({ id }) {
    const pending = saved.pendingLogDeletes?.find(entry => entry.id === id);
    if (pending && !saved.conversations.some(chat => chat.id === id)) {
      finishLogDeletion(pending);
      return getState();
    }
    const conversation = conversationFor(id);
    requireIdle(conversation);
    const plan = prepareConversationLogRemoval(id, conversationLogRoots(conversation));
    const next = saved.conversations.filter(chat => chat.id !== id);
    const active = saved.activeConversationId === id ? next.find(chat => !chat.archived)?.id || null : saved.activeConversationId;
    const entry = { id, roots: plan.roots };
    const pendingLogDeletes = [...(saved.pendingLogDeletes || []), entry];
    // Commit the deletion and its retry information together before touching a log.
    store.save({ ...saved, conversations: next, activeConversationId: active, pendingLogDeletes });
    saved.conversations = next;
    saved.activeConversationId = active;
    saved.pendingLogDeletes = pendingLogDeletes;
    try {
      finishLogDeletion(entry, plan);
    } finally {
      announce(true);
    }
    return getState();
  }

  function projectNameFor(name, id) {
    const projectName = requiredString(name, 'Project name', 120);
    if (saved.projects.some(project => project.id !== id && project.name.toLowerCase() === projectName.toLowerCase())) {
      throw new Error('A project with that name already exists.');
    }
    return projectName;
  }

  function createProject({ name, folder }) {
    const project = { id: randomUUID(), name: projectNameFor(name), createdAt: new Date().toISOString() };
    if (folder) {
      if (typeof folder !== 'string' || !path.isAbsolute(folder) || !fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error('Choose an existing project folder.');
      }
      project.folder = fs.realpathSync.native(folder);
    }
    saved.projects.push(project);
    return change();
  }

  function renameProject({ id, name }) {
    const project = projectFor(id);
    if (!project) throw new Error('Choose a project to rename.');
    project.name = projectNameFor(name, id);
    return change();
  }

  function setConversationPinned({ id, pinned }) {
    if (typeof pinned !== 'boolean') throw new Error('Pinned must be true or false.');
    conversationFor(id).pinned = pinned;
    return change();
  }

  function renameConversation({ id, title }) {
    const conversation = conversationFor(id);
    conversation.title = requiredString(title, 'Chat name', 120);
    conversation.titleEdited = true;
    return change();
  }

  function moveConversation({ id, projectId }) {
    const conversation = conversationFor(id);
    conversation.projectId = projectFor(projectId)?.id ?? null;
    return change();
  }

  function selectionFor(selection, previousProvider) {
    if (typeof selection?.provider !== 'string' || !providerIdPattern.test(selection.provider) ||
      (selection.provider !== previousProvider && !Object.hasOwn(PROVIDER_LABELS, selection.provider) &&
        !descriptions.some(provider => provider.id === selection.provider))) {
      throw new Error('Choose a connected provider.');
    }
    const model = typeof selection.model === 'string' ? selection.model.trim() : '';
    if (model.length > 300) throw new Error('Choose a model from the picker.');
    const result = { provider: selection.provider, model };
    if (selection.reasoningMode != null && selection.reasoningMode !== '') {
      if (typeof selection.reasoningMode !== 'string' || !/^[a-z0-9_-]{1,48}$/i.test(selection.reasoningMode)) {
        throw new Error('Choose a reasoning mode from the picker.');
      }
      result.reasoningMode = selection.reasoningMode;
    }
    if (selection.serviceTier) {
      if (!['priority', 'fast', 'ultrafast'].includes(selection.serviceTier)) throw new Error('Choose a speed from the picker.');
      result.serviceTier = selection.serviceTier;
    }
    return result;
  }

  function settingsFor(conversation, patch) {
    const settings = { ...conversation.settings };
    if (patch.lead != null) settings.lead = selectionFor(patch.lead, settings.lead?.provider);
    if (patch.autoDelegate != null) settings.autoDelegate = patch.autoDelegate === true;
    if (patch.workers != null) {
      if (!Array.isArray(patch.workers) || patch.workers.length > MAX_WORKERS) {
        throw new Error('Choose up to ' + MAX_WORKERS + ' sub-agents.');
      }
      const ids = new Set(['lead']);
      settings.workers = patch.workers.map(worker => {
        const id = worker?.id ? requiredString(worker.id, 'Agent ID', 100) : randomUUID();
        if (ids.has(id)) throw new Error('Each sub-agent needs a unique ID.');
        ids.add(id);
        const label = requiredString(worker?.label, 'Agent label', 100);
        const instructions = typeof worker.instructions === 'string' ? worker.instructions.trim() : '';
        if (instructions.length > 20_000) throw new Error('Agent instructions must be at most 20,000 characters.');
        const previous = conversation.settings.workers.find(agent => agent.id === id);
        return { id, label, instructions, ...selectionFor(worker, previous?.provider) };
      });
    }
    if (patch.workerSpeed !== undefined) {
      const id = requiredString(patch.workerSpeed?.id, 'Agent ID', 100);
      const worker = workerFor(conversation, id);
      if (!worker) throw new Error('This sub-agent could not be found.');
      const selection = readySelection(selectionFor({ ...worker, serviceTier: patch.workerSpeed.serviceTier }, worker.provider));
      if (settings.workers.some(item => item.id === id)) {
        settings.workers = settings.workers.map(item => item.id === id ? { ...item, serviceTier: selection.serviceTier } : item);
      } else {
        settings.workerSpeeds = { ...settings.workerSpeeds, [id]: {
          provider: worker.provider, model: worker.model, serviceTier: selection.serviceTier ?? '',
        } };
      }
    }
    return settings;
  }

  function updateSettings(patch) {
    const conversation = conversationFor(patch.id);
    conversation.settings = settingsFor(conversation, patch);
    return change();
  }

  function updateAccessSettings({ accessMode, reviewCommands, safetyReviewer, applyToActiveTurns = false } = {}) {
    if (closing) throw new Error('Convoke is closing.');
    if (accessMode !== undefined && !accessModes.has(accessMode)) throw new Error('Choose a valid access mode.');
    if (reviewCommands !== undefined && typeof reviewCommands !== 'boolean') throw new Error('Review commands must be true or false.');
    if (typeof applyToActiveTurns !== 'boolean') throw new Error('Choose when to apply these permissions.');
    const previous = saved.accessSettings;
    const fallback = previous ?? DEFAULT_ACCESS_SETTINGS;
    const policy = {
      accessMode: accessMode ?? fallback.accessMode,
      reviewCommands: reviewCommands ?? fallback.reviewCommands,
      safetyReviewer: safetyReviewer === undefined ? fallback.safetyReviewer
        : safetyReviewer === null ? null : readySelection(selectionFor(safetyReviewer)),
    };
    saved.accessSettings = policy;
    try { commit(); }
    catch (error) {
      saved.accessSettings = previous;
      throw error;
    }
    if (applyToActiveTurns) {
      for (const [id, live] of liveRuns) {
        if (!canApplyAccess(live) || isDeepStrictEqual(live.accessPolicy, policy)) continue;
        live.accessPolicy = policy;
        approvals.applyRunAccess(id, policy);
      }
    }
    announce(true);
    return getState();
  }

  function canApplyAccess(live) {
    return !live.collaboration && !live.controller.signal.aborted;
  }

  function readySelection(selection) {
    const provider = descriptions.find(item => item.id === selection.provider);
    const name = provider?.label || PROVIDER_LABELS[selection.provider] || 'The selected provider';
    if (!provider?.installed) {
      throw new Error(provider?.status === 'checking' ? 'Providers are still loading.' : name + ' is unavailable. Check provider status.');
    }
    if (provider.authenticated === false) throw new Error(provider.message || 'Connect ' + name + ' and refresh providers.');
    const models = provider.models.filter(item => !item.creditOnly);
    const chosen = selection.model
      ? models.find(item => item.id === selection.model)
      : models.find(item => item.isDefault) ?? models.find(item => item.id === 'default') ?? models[0];
    if (!chosen) throw new Error('Choose an available ' + name + ' model.');
    const { reasoningMode } = selection;
    if (reasoningMode && !chosen.reasoningModes?.some(item => item.id === reasoningMode)) {
      throw new Error('Choose a reasoning mode supported by ' + (chosen.label || chosen.id) + '.');
    }
    if (selection.serviceTier && !chosen.serviceTiers?.some(tier => tier.id === selection.serviceTier)) {
      throw new Error('Choose a speed supported by ' + (chosen.label || chosen.id) + '.');
    }
    return { provider: selection.provider, model: chosen.id, ...(selection.serviceTier && { serviceTier: selection.serviceTier }), ...(reasoningMode ? { reasoningMode } : {}) };
  }

  function importedWorkspaceLink(conversation) {
    const provider = conversation.importedFrom?.providerId;
    if (!Object.hasOwn(PROVIDER_LABELS, provider)) return conversation.branchOf && conversation.forkWorkspace || null;
    const link = nativeLink(conversation, provider);
    return link?.adopted === true ? link : null;
  }

  function workingDirectory(conversation) {
    const project = projectFor(conversation.projectId);
    if (project?.folder) {
      if (!fs.statSync(project.folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error('The linked project folder is unavailable.');
      return project.folder;
    }
    const link = importedWorkspaceLink(conversation);
    if (link) {
      const { cwd } = link;
      if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
        throw new Error('The linked provider chat has no recorded workspace folder. Move this chat to a Convoke project with a folder to continue.');
      }
      try {
        const folder = fs.realpathSync.native(cwd);
        if (fs.statSync(folder).isDirectory()) {
          fs.accessSync(folder, fs.constants.R_OK | fs.constants.X_OK);
          return folder;
        }
      } catch (error) {
        throw new Error('The linked provider workspace folder is unavailable at ' + cwd + '.', { cause: error });
      }
      throw new Error('The linked provider workspace folder is unavailable at ' + cwd + '.');
    }
    const cwd = path.join(dataDir, 'Workspaces', project?.id ?? conversation.workspaceId ?? conversation.id);
    fs.mkdirSync(cwd, { recursive: true });
    return cwd;
  }

  function workbenchDirectory({ id }) {
    return workingDirectory(conversationFor(id));
  }

  async function replyMediaDirectory({ id, runId, agentId, messageId, reference }) {
    const conversation = conversationFor(id);
    if (!runId) {
      const message = conversation.messages.find(candidate => candidate.id === messageId && candidate.role === 'assistant' && !candidate.runId);
      if (!message || !containsReplyMediaReference(message.text, reference)) return null;
      let cwd = message.mediaCwd || nativeLink(conversation, message.nativeSource?.providerId)?.cwd;
      if (!cwd && conversation.importedFrom) {
        const { providerId, id: sourceId } = conversation.importedFrom;
        cwd = (await providerImport.original(providerId, sourceId).catch(() => null))?.cwd;
      }
      if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
      const folder = await fs.promises.realpath(cwd);
      for (let current = folder; path.dirname(current) !== current; current = path.dirname(current)) {
        const git = await fs.promises.lstat(path.join(current, '.git')).catch(() => null);
        if (git?.isDirectory() || git?.isFile()) return current;
      }
      return folder;
    }
    const lanes = [conversation, ...(conversation.agentChats || [])];
    const lane = lanes.find(candidate => candidate.runs.some(run => run.id === runId));
    const run = lane?.runs.find(candidate => candidate.id === runId);
    const agent = run?.agents?.find(item => item.id === agentId && item.role !== 'reviewer');
    if (!agent) return null;
    const laneAgentId = lane === conversation ? run.agents.find(item => item.role === 'lead')?.id : lane.id;
    const message = agentId === laneAgentId
      ? lane.messages.find(item => item.id === messageId && item.role === 'assistant' && item.runId === runId) : null;
    if (!containsReplyMediaReference(agent.text, reference) && !containsReplyMediaReference(message?.text, reference)) return null;
    return run.events?.findLast(event => event.type === 'provider_call_started' && event.agentId === agentId &&
      event.phase !== 'planning' && event.phase !== 'review' && typeof event.cwd === 'string' && path.isAbsolute(event.cwd))?.cwd
      ?? workingDirectory(conversation);
  }

  function resolveActionApproval(payload) {
    approvals.decide(payload);
    return getState();
  }

  function record(run, event) {
    if (run.status !== 'running') return;
    if (event.type === 'computer_use_turn') {
      run.computerUse = true;
      return;
    }
    const at = new Date().toISOString();
    const agentId = event.agent?.id ?? event.agentId ?? null;
    let agent = run.agents.find(item => item.id === agentId);
    let item;
    if (event.type === 'agent_upsert') {
      if (!agent) {
        agent = { events: [] };
        run.agents.push(agent);
      }
      const { events: _events, ...fields } = event.agent;
      Object.assign(agent, fields);
      item = { type: 'agent_status', agentId, at, status: agent.status };
      if (agent.usage && Object.keys(agent.usage).length) item.usage = { ...agent.usage };
      if (agent.error) item.text = agent.error;
    } else if (event.type === 'text_delta' && agent) {
      agent.text = (agent.text ?? '') + event.text;
      item = { type: 'text_delta', agentId, at, text: event.text };
    } else {
      const { agentId: _agentId, ...fields } = event.type === 'agent_event' ? event.event : event;
      item = { ...fields, agentId, at };
    }
    const last = run.events.at(-1);
    let firstText = false;
    if (agentId && ['text_delta', 'assistant_commentary_delta', 'assistant_commentary'].includes(item.type) &&
        item.phase !== 'planning' && typeof item.text === 'string' && item.text.trim()) {
      let agents = startedText.get(run);
      if (!agents) startedText.set(run, agents = new Set());
      firstText = !agents.has(agentId);
      agents.add(agentId);
    }
    if (['text_delta', 'reasoning_delta', 'assistant_commentary_delta'].includes(item.type) && typeof item.text === 'string' &&
      last?.type === item.type && last.agentId === agentId && last.callId === item.callId &&
      last.sectionId === item.sectionId && last.text?.length < 4000) {
      last.text += item.text;
      last.updatedAt = at;
      checkpoint();
      announce(firstText);
      return;
    }
    if (item.type === 'provider_call_finished') {
      for (const field of USAGE_FIELDS) {
        if (Number.isFinite(item.usage?.[field])) run.usage[field] = (run.usage[field] ?? 0) + item.usage[field];
      }
    }
    run.events.push(item);
    if (agent) agent.events.push(item);
    checkpoint();
    announce(firstText);
  }

  async function execute(conversation, lane, run, details, controller) {
    const scope = conversation.projectId ? ['project', conversation.projectId] : ['conversation', conversation.id];
    const linked = Boolean(projectFor(conversation.projectId)?.folder || importedWorkspaceLink(conversation));
    async function withWorkerWorktree(worker, operation) {
      if (!hasWorkerRepository(details.cwd, linked)) return operation();
      const key = JSON.stringify([conversation.id, worker.id]);
      if (activeWorkerCheckouts.has(key)) throw new Error('This agent is already working in its assigned Git worktree.');
      activeWorkerCheckouts.add(key);
      try {
        const knownWorktrees = [];
        for (const chat of [conversation, ...(conversation.agentChats || [])]) {
          for (const turn of chat.runs) {
            const agent = turn.agents.find(candidate => candidate.id === worker.id && candidate.worktree);
            if (agent) knownWorktrees.push(agent.worktree);
          }
        }
        let worktree;
        try {
          worktree = await ensureWorkerWorktree(details.cwd, dataDir, { conversationId: conversation.id, workerId: worker.id,
            label: worker.label, branchPrefix: getGitPreferences().branchPrefix, knownWorktrees });
        } catch (error) {
          throw new Error('Could not prepare the Git worktree for ' + worker.label + '. ' + error.message, { cause: error });
        }
        return await operation(worktree);
      } finally {
        activeWorkerCheckouts.delete(key);
      }
    }
    try {
      const live = liveRuns.get(run.id);
      const linkedSession = details.nativeSession?.id && nativeLink(conversation, run.model.provider);
      if (linkedSession) {
        const messages = await readNativeMessages(conversation, run.model.provider, linkedSession).catch(() => null);
        if (messages?.length) {
          const position = lane.messages.findIndex(message => message.id === details.nativeSession.userMessageId);
          lane.messages.splice(position, 0, ...messages);
          details.history.push(...messages.map(({ role, text }) => ({ role, text })));
          change();
        }
      }
      if (run.contextCompaction) {
        await new Promise(resolve => setImmediate(resolve));
        controller.signal.throwIfAborted();
        const previous = run.contextCompaction.from;
        const options = { previousProvider: PROVIDER_LABELS[previous] || descriptions.find(row => row.id === previous)?.label || previous,
          request: details.text };
        const { history, handoff } = compactProviderHandoff(details.history, options);
        details.history = history;
        details.providerHandoff = handoff;
        if (details.nativeSession) {
          details.nativeSession.history = compactProviderHandoff(details.nativeSession.history, options).history;
        }
        run.contextCompaction.status = 'completed';
        checkpoint();
        announce();
      }
      const result = await orchestrator.run({
        ...details,
        ...(!details.collaboration && { registerSteer(agentId, handler) {
          live.steer.set(agentId, handler);
          return () => { if (live.steer.get(agentId) === handler) live.steer.delete(agentId); };
        } }),
        desktopAllowed: !details.collaboration,
        ...(!details.collaboration && { withWorkerWorktree }),
        requestAction: options => approvals.request({ ...options, conversationId: conversation.id, scope, run,
          text: details.text, getAccessPolicy: details.getAccessPolicy }),
        sessionIdentity: { conversationId: conversation.id, runId: run.id },
        signal: controller.signal, onEvent: event => {
          if (event.type === 'agent_event' && event.event.type === 'provider_call_started') {
            const provider = event.event.provider;
            const agent = run.agents.find(candidate => candidate.id === event.agentId);
            const root = sessionRoot(provider, agent?.worktree?.cwd ?? details.cwd);
            const previous = (run.archiveRoots ??= {})[provider];
            if (!previous) run.archiveRoots[provider] = root;
            else if (![].concat(previous).includes(root)) run.archiveRoots[provider] = [].concat(previous, root);
          }
          if (details.nativeSession && run.status === 'running' && event.type === 'agent_event' &&
              event.agentId === 'lead' && event.event.type === 'native_session') {
            const { sessionId, provider, home, cwd, grouped, inputHash } = event.event;
            if (provider === run.model.provider && nativeIdPattern.test(sessionId || '') &&
                (!details.nativeSession.id || details.nativeSession.id === sessionId) &&
                (!run.nativeSession || run.nativeSession.id === sessionId)) {
              if (run.nativeSession) return;
              const link = nativeLink(conversation, provider) ?? { id: sessionId };
              link.kind = details.nativeSession.kind;
              if (!link.home && typeof home === 'string' && path.isAbsolute(home)) link.home = home;
              if (!link.cwd && typeof cwd === 'string' && path.isAbsolute(cwd)) link.cwd = cwd;
              if (typeof grouped === 'boolean') link.grouped = grouped;
              link.lastMessageId = details.nativeSession.userMessageId;
              (conversation.nativeSessions ??= {})[provider] = link;
              run.nativeSession = { id: sessionId, inputHash: inputHash || digest(details.text.trim()), steerHashes: [] };
              change();
            }
            return;
          }
          if (event.type === 'chat_title' && details.requestTitle && !conversation.titleEdited) {
            conversation.title = topicTitle(event.text);
          }
          record(run, event);
        },
      }).finally(async () => {
        live.steer.clear();
        await Promise.allSettled(live.deliveries);
      });
      if (run.status !== 'running') return;
      run.status = result.requiresInput ? 'waiting_for_input' : 'completed';
      if (run.status === 'completed') conversation.unreadCompletion = true;
      run.usage = result.usage ?? {};
      const response = {
        id: randomUUID(), role: 'assistant', text: result.text, createdAt: new Date().toISOString(), runId: run.id,
        ...(result.requiresInput ? { requiresInput: true } : {}),
        ...(result.requiresInput && result.question && { question: result.question }),
      };
      lane.messages.push(response);
      const link = run.nativeSession && nativeLink(conversation, run.model.provider);
      if (link && link.id === run.nativeSession.id) link.lastMessageId = response.id;
    } catch (error) {
      if (run.status !== 'running') return;
      run.status = controller.signal.aborted ? 'cancelled' : 'failed';
      run.error = controller.signal.aborted ? undefined : error.message;
      run.usage = error.usage ?? {};
      stopAgents(run, run.status, run.error);
    } finally {
      if (run.status !== 'running' && !run.finishedAt) {
        run.finishedAt = new Date().toISOString();
        run.events.push({ type: 'run_finished', status: run.status, at: run.finishedAt, usage: run.usage });
        conversation.updatedAt = run.finishedAt;
      }
      liveRuns.delete(run.id);
      const lanes = lane === conversation ? [conversation, ...(conversation.agentChats || [])] : [lane, conversation];
      for (const target of lanes) {
        if (!target.queuedMessages?.length || (target !== lane && target.queuedMessages[0].afterRunId !== run.id)) continue;
        if (closing || controller.signal.aborted || run.status === 'failed') {
          target.queuePaused ||= closing ? 'Convoke closed before these messages were sent.'
            : controller.signal.aborted ? 'The turn was stopped.' : 'The previous turn failed.';
        } else drainQueue(conversation, target);
      }
      change();
      if (!closing && !controller.signal.aborted) void refreshUsage();
    }
  }

  function busyAssignment(conversation, agentId) {
    return conversation.runs.findLast(run => run.status === 'running' && run.agents.some(agent =>
      agent.id === agentId && agent.role === 'worker' && ACTIVE_AGENT_STATES.has(agent.status)));
  }

  function activeLaneRun(conversation, lane, agentId) {
    return lane?.runs.findLast(run => run.status === 'running') ||
      (lane !== conversation ? busyAssignment(conversation, agentId) : undefined);
  }

  function liveSteering(conversation, lane, run) {
    const live = liveRuns.get(run?.id);
    const agentId = lane === conversation ? 'lead' : lane.id;
    const handler = live && !live.collaboration && !live.controller.signal.aborted && live.steer.get(agentId);
    return handler ? { live, agentId, handler } : null;
  }

  function followUpResult(mode, reason) {
    return { ...getState(), followUpResult: { mode, ...(reason && { reason }) } };
  }

  function submitFollowUp(conversation, lane, run, mode, text, attachments) {
    if (!['steer', 'queue'].includes(mode)) throw new Error('Choose Steer or Queue for this follow-up.');
    const entry = { id: randomUUID(), text, createdAt: new Date().toISOString(), afterRunId: run.id,
      ...(attachments.length && { attachments }) };
    const steering = mode === 'steer' && !attachments.length && liveSteering(conversation, lane, run);
    (lane.queuedMessages ??= []).push(entry);
    try {
      if (steering) return deliverQueuedSteer(conversation, lane, run, entry, steering);
      change();
    } catch (error) {
      lane.queuedMessages.pop();
      throw error;
    }
    return followUpResult('queue', mode === 'steer' && (attachments.length
      ? 'Queued so the next turn can open your attachments.' : 'Queued because this step cannot receive live input.'));
  }

  function queuedSteerBlock(conversation, lane, entry) {
    if (entry.attachments?.length) return 'This message needs a separate turn to open its attachments.';
    if (lane.queuePaused) return lane.queuePaused;
    if (conversation.archived || isShared(conversation)) return 'Restore this private chat before sending queued messages.';
    return '';
  }

  function deliverQueuedSteer(conversation, lane, run, entry, { live, agentId, handler }, requireSameHandler = false) {
    const { text } = entry;
    entry.sending = true;
    try { change(); }
    catch (error) { delete entry.sending; throw error; }

    // Keep the durable queue entry until the provider acknowledges delivery. The run
    // waits for these receipts before publishing its final answer or draining the queue.
    const delivery = (async () => {
      let delivered;
      try {
        const previous = live.steeringTails.get(agentId);
        if (previous) await previous.catch(() => {});
        const current = live.steer.get(agentId);
        const eligible = !requireSameHandler || (current === handler && !queuedSteerBlock(conversation, lane, entry));
        if (current && eligible && !live.controller.signal.aborted) {
          delivered = await deliverSteer(current, { id: entry.id, text }, live.controller.signal);
        }
      }
      catch {
        lane.queuePaused = 'Live delivery could not be confirmed. Review the message before resuming.';
      }
      delete entry.sending;
      if (!delivered) {
        change();
        return followUpResult('queue', lane.queuePaused || 'Queued because the current step cannot be interrupted safely.');
      }
      lane.queuedMessages = lane.queuedMessages.filter(item => item !== entry);
      const direct = lane === conversation || lane.runs.includes(run);
      lane.messages.push({ id: entry.id, role: 'user', text, createdAt: entry.createdAt, followUpMode: 'steer',
        ...(direct ? { runId: run.id } : { sourceRunId: run.id }) });
      const at = new Date().toISOString();
      run.events.push({ type: 'user_steered', agentId, messageId: entry.id, at });
      if (direct && agentId === 'lead' && run.nativeSession) run.nativeSession.steerHashes.push(digest(text.trim()));
      conversation.updatedAt = at;
      change();
      return followUpResult('steer');
    })();
    live.deliveries.add(delivery);
    live.steeringTails.set(agentId, delivery);
    function finished() {
      live.deliveries.delete(delivery);
      if (live.steeringTails.get(agentId) === delivery) live.steeringTails.delete(agentId);
    }
    delivery.then(finished, finished);
    return delivery;
  }

  function drainQueue(conversation, lane) {
    if (closing || lane.queuePaused || !lane.queuedMessages?.length || lane.runs.some(run => run.status === 'running')) return;
    if (lane.runs.at(-1)?.status === 'waiting_for_input') return;
    const next = lane.queuedMessages[0];
    if (next.sending || queuedMessageEdits.has(next)) return;
    // A queued main turn may dispatch any worker, including one selected during
    // planning. Let a parent and direct worker finish before reusing their checkout.
    const otherLanes = lane === conversation ? conversation.agentChats || [] : [conversation];
    const blockingRun = otherLanes.map(other => other.runs.findLast(run => run.status === 'running')).find(Boolean);
    if (blockingRun) {
      next.afterRunId = blockingRun.id;
      return;
    }
    if (conversation.archived || isShared(conversation)) {
      lane.queuePaused = 'Restore this private chat before sending queued messages.';
      return;
    }
    lane.queuedMessages.shift();
    const patch = { id: conversation.id, text: next.text, attachments: next.attachments };
    try {
      if (lane === conversation) sendMessage(patch);
      else sendAgentMessage({ ...patch, agentId: lane.id });
    } catch (error) {
      lane.queuedMessages.unshift(next);
      lane.queuePaused = error.message;
    }
  }

  function queueLane(conversation, agentId) {
    if (!agentId || agentId === 'lead') return conversation;
    const lane = conversation.agentChats?.find(chat => chat.id === agentId);
    if (!lane) throw new Error('This agent chat could not be found.');
    return lane;
  }

  function resumeQueue({ id, agentId }) {
    if (closing) throw new Error('Convoke is closing.');
    const conversation = conversationFor(id);
    const lane = queueLane(conversation, agentId);
    delete lane.queuePaused;
    drainQueue(conversation, lane);
    return change();
  }

  function queuedMessageFor({ id, agentId, messageId }) {
    if (closing) throw new Error('Convoke is closing.');
    const conversation = conversationFor(id);
    const lane = queueLane(conversation, agentId);
    const entry = lane.queuedMessages?.find(item => item.id === messageId);
    if (!entry || entry.sending) throw new Error('This message is already being sent or was removed.');
    return { conversation, lane, entry };
  }

  function beginQueuedMessageEdit(request) {
    const { entry } = queuedMessageFor(request);
    queuedMessageEdits.add(entry);
    announce(true);
    return getState();
  }

  function completeQueuedMessageEdit(conversation, lane, entry) {
    queuedMessageEdits.delete(entry);
    drainQueue(conversation, lane);
    return change();
  }

  function cancelQueuedMessageEdit(request) {
    const { conversation, lane, entry } = queuedMessageFor(request);
    if (!queuedMessageEdits.has(entry)) throw new Error('This message is no longer being edited.');
    return completeQueuedMessageEdit(conversation, lane, entry);
  }

  function editQueuedMessage({ text, ...request }) {
    const { conversation, lane, entry } = queuedMessageFor(request);
    if (!queuedMessageEdits.has(entry)) throw new Error('This message is no longer being edited.');
    const message = entry.attachments?.length && typeof text === 'string' && !text.trim()
      ? '' : requiredString(text, 'Message', 200_000);
    const previousText = entry.text;
    entry.text = message;
    try { commit(); }
    catch (error) { entry.text = previousText; throw error; }
    return completeQueuedMessageEdit(conversation, lane, entry);
  }

  function steerQueuedMessage(request) {
    const { conversation, lane, entry } = queuedMessageFor(request);
    if (queuedMessageEdits.has(entry)) throw new Error('Finish editing this message before steering.');
    const reason = queuedSteerBlock(conversation, lane, entry);
    if (reason) return followUpResult('queue', reason);
    const run = activeLaneRun(conversation, lane, lane.id);
    const steering = liveSteering(conversation, lane, run);
    if (!steering) return followUpResult('queue', 'Queued because this step cannot receive live input.');
    return deliverQueuedSteer(conversation, lane, run, entry, steering, true);
  }

  function removeQueuedMessage(request) {
    const { lane, entry } = queuedMessageFor(request);
    if (queuedMessageEdits.has(entry)) throw new Error('Finish editing this message before removing it.');
    lane.queuedMessages = lane.queuedMessages.filter(item => item !== entry);
    if (!lane.queuedMessages.length) delete lane.queuePaused;
    return change();
  }

  function sendMessage(patch, participant = null) {
    if (closing) throw new Error('Convoke is closing.');
    const fresh = patch.id === null;
    const conversation = fresh ? makeConversation(patch.projectId) : conversationFor(patch.id);
    if (conversation.archived) throw new Error('Restore this archived conversation before sending a message.');
    const attachments = patch.attachments ?? [];
    const shared = participant !== null || isShared(conversation);
    if (shared && attachments.length) throw new Error('Live Room messages support text. End sharing to send attachments in this chat.');
    const text = attachments.length && !patch.text?.trim() ? '' : requiredString(patch.text, 'Message', 200_000);
    const running = conversation.runs.findLast(run => run.status === 'running');
    if (running) {
      if (shared || !patch.followUpMode || liveRuns.get(running.id)?.collaboration) throw new Error('This conversation already has a running turn.');
      return submitFollowUp(conversation, conversation, running, patch.followUpMode, text, attachments);
    }
    const settings = settingsFor(conversation, patch);
    const lead = readySelection(settings.lead);
    if (!shared && nativeLink(conversation, lead.provider)?.handedOff) {
      throw new Error('Close the provider session there, then choose Continue in Convoke from the chat menu.');
    }
    // A disconnected configured worker must not block a turn handled by the lead.
    const computerTurn = !shared && requestsComputerUse(text, wasComputerTurn(conversation.runs.at(-1)));
    const leadOnly = computerTurn || requestsSolo(text);
    const workers = participant ? [] : leadOnly ? settings.workers : settings.workers.map(worker => ({ ...worker, ...readySelection(worker) }));
    const cwd = workingDirectory(conversation);
    if (!participant || fresh) conversation.settings = { ...settings, lead, workers };
    const requestTitle = !conversation.messages.length && !conversation.titleEdited;
    if (requestTitle) conversation.title = topicTitle(text || attachments[0]?.name);
    const previous = saved.activeConversationId;
    if (fresh) {
      saved.conversations.unshift(conversation);
      if (previous === null) saved.activeConversationId = conversation.id;
    }
    try {
      return startTurn(conversation, conversation, { text, attachments, cwd, lead, workers, participant,
        collaboration: shared, autoDelegate: !participant && settings.autoDelegate, requestTitle: !participant && requestTitle });
    } catch (error) {
      if (fresh) {
        saved.conversations.shift();
        saved.activeConversationId = previous;
      }
      throw error;
    }
  }

  function addRoomText(conversation, role, text, participant) {
    const at = new Date().toISOString();
    conversation.messages.push({ id: randomUUID(), role, text, createdAt: at, participant });
    conversation.updatedAt = at;
    if (role === 'assistant') conversation.unreadCompletion = true;
    return change();
  }

  async function sendRoomText({ id, projectId, text, participant, hostAuthored, active, signal }) {
    text = requiredString(text, 'Message', 64_000);
    let conversation = id === null ? null : conversationFor(id);
    while (conversation?.runs.some(run => run.status === 'running')) {
      const current = conversation.runs.findLast(run => run.status === 'running');
      const job = liveRuns.get(current.id)?.job;
      if (!job) throw new Error('This conversation is already running.');
      await job;
      conversation = conversationFor(id);
    }
    if (closing || !active() || (conversation && (conversation.archived || !isShared(conversation)))) {
      throw new Error('This conversation is no longer shared.');
    }
    const originalLead = conversation?.settings.lead ?? saved.conversations.find(chat => chat.id === saved.activeConversationId)?.settings.lead;
    let lead;
    try { lead = readySelection(originalLead || { provider: 'codex', model: '' }); } catch { /* Preserve the post even if the host has no available model. */ }
    if (lead && (hostAuthored || !Object.hasOwn(PROVIDER_LABELS, lead.provider))) {
      sendMessage({ id, projectId, text, lead }, participant);
      const lane = id === null ? saved.conversations[0] : conversation;
      const current = liveRuns.get(lane.runs.at(-1).id);
      if (!current) return;
      const stop = () => current.controller.abort();
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
      try { await current.job; }
      finally { signal?.removeEventListener('abort', stop); }
      return;
    }
    if (!conversation) {
      conversation = makeConversation(projectId);
      conversation.title = topicTitle(text);
      saved.conversations.unshift(conversation);
    }
    addRoomText(conversation, 'user', text, participant);
  }

  function sendRemoteText({ id, text, active, signal }) {
    if (closing || signal?.aborted || !active?.()) throw new Error('Remote Control is off for this conversation.');
    const conversation = conversationFor(id);
    if (conversation.archived) throw new Error('Remote Control is off for this conversation.');
    if (conversation.runs.some(run => run.status === 'running')) throw new Error('This conversation is already running.');
    const message = requiredString(text, 'Message', 64_000);
    let lead;
    try {
      lead = readySelection(conversation.settings.lead);
    } catch {
      throw Object.assign(new Error('The chat’s model is unavailable.'), { code: 'REMOTE_PROVIDER_UNAVAILABLE' });
    }
    if (!conversation.messages.length && !conversation.titleEdited) conversation.title = topicTitle(message);
    startTurn(conversation, conversation, {
      text: message, lead, workers: [], cwd: path.join(dataDir, 'provider-workspace'), collaboration: true,
      participant: { id: 'remote-phone', name: 'Phone' },
    });
    const runId = conversation.runs.at(-1).id;
    const { controller, job } = liveRuns.get(runId);
    const stop = () => controller.abort();
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    return { runId, finished: job.finally(() => signal?.removeEventListener('abort', stop)) };
  }

  function addRoomWorker({ chatId, peerId, name, providerId, model, text }) {
    const conversation = conversationFor(chatId);
    if (closing || conversation.archived || !isShared(conversation)) throw new Error('This chat is no longer shared.');
    return addRoomText(conversation, 'assistant', requiredString(text, 'Worker response', 64_000),
      { id: peerId, name, provider: providerId, model });
  }

  function workerFor(conversation, agentId) {
    if (agentId === 'lead') return undefined;
    const configured = conversation.settings.workers.find(item => item.id === agentId);
    if (configured) return configured;
    const lane = conversation.agentChats?.find(chat => chat.id === agentId);
    if (lane && conversation.branchOf?.agentId === agentId) return lane;
    for (let index = conversation.runs.length - 1; index >= 0; index--) {
      const run = conversation.runs[index];
      const worker = run.agents.find(item => item.id === agentId && item.role === 'worker');
      if (worker) return wasComputerTurn(run) ? { ...worker, instructions: '' } : worker;
    }
    return lane;
  }

  function withWorkerSpeed(settings, worker) {
    const saved = settings.workerSpeeds?.[worker.id];
    if (!saved || saved.provider !== worker.provider || saved.model !== worker.model) return worker;
    return { ...worker, serviceTier: saved.serviceTier || undefined };
  }

  function sendAgentMessage({ id, agentId, text, attachments = [], followUpMode }) {
    if (closing) throw new Error('Convoke is closing.');
    const conversation = conversationFor(id);
    if (conversation.archived) throw new Error('Restore this archived conversation before sending a message.');
    if (isShared(conversation)) throw new Error('Use the main conversation or Live Room to message collaborators.');
    const message = attachments.length && !text?.trim() ? '' : requiredString(text, 'Message', 200_000);
    let lane = conversation.agentChats?.find(chat => chat.id === agentId);
    const worker = workerFor(conversation, agentId);
    if (!worker) throw new Error('This sub-agent could not be found.');
    const running = activeLaneRun(conversation, lane, agentId);
    if (running && followUpMode) {
      if (!lane) {
        lane = { id: agentId, label: worker.label, provider: worker.provider, model: worker.model,
          instructions: worker.instructions || '', title: topicTitle(message || attachments[0]?.name), messages: [], runs: [] };
        (conversation.agentChats ??= []).push(lane);
      }
      return submitFollowUp(conversation, lane, running, followUpMode, message, attachments);
    }
    if (running) throw new Error('This agent chat already has a running turn.');
    const workerContext = [];
    const requests = new Map(conversation.messages.filter(item => item.role === 'user' && item.followUpMode !== 'steer').map(item => [item.runId, item.text]));
    for (const run of conversation.runs) {
      if (wasComputerTurn(run)) continue;
      const agent = run.agents.find(item => item.id === agentId && item.role === 'worker');
      if (!agent) continue;
      workerContext.push({ request: requests.get(run.id), assignment: agent.instructions, status: agent.status, output: agent.text });
    }
    const selection = readySelection(withWorkerSpeed(conversation.settings, worker));
    const directWorker = { id: agentId, label: worker.label, instructions: worker.instructions || '', ...selection };
    const cwd = workingDirectory(conversation);
    if (!lane) {
      lane = { messages: [], runs: [], title: topicTitle(message || attachments[0]?.name) };
      (conversation.agentChats ??= []).push(lane);
    }
    Object.assign(lane, directWorker);
    if (!directWorker.serviceTier) delete lane.serviceTier;
    if (!directWorker.reasoningMode) delete lane.reasoningMode;
    if (!conversation.messages.length && !conversation.titleEdited && conversation.title === 'New conversation') {
      conversation.title = lane.title;
    }
    return startTurn(conversation, lane, { text: message, attachments, cwd, directWorker, workerContext });
  }

  function answerQuestion({ id, agentId, runId, text } = {}) {
    const conversation = conversationFor(id);
    const lane = queueLane(conversation, agentId);
    const run = lane.runs.at(-1);
    const message = lane.messages.findLast(item => item.role === 'assistant' && item.runId === runId && item.question);
    if (!runId || run?.id !== runId || run.status !== 'waiting_for_input' || !message) {
      throw new Error('That question no longer needs an answer.');
    }
    return lane === conversation ? sendMessage({ id, text }) : sendAgentMessage({ id, agentId, text });
  }

  function startTurn(conversation, lane, details) {
    const computerTurns = new Set(lane.runs.filter(wasComputerTurn).map(run => run.id));
    const providerByRun = new Map(lane.runs.map(run => [run.id, run.model?.provider]));
    const providerId = details.lead?.provider;
    const previous = lane.messages.findLast(message => message.role === 'assistant' &&
      (providerByRun.get(message.runId) || message.participant?.provider));
    const previousProvider = previous && (providerByRun.get(previous.runId) || previous.participant.provider);
    const switched = lane === conversation && !details.collaboration && previousProvider && providerId && previousProvider !== providerId;
    const history = lane.messages.map(({ role, text, attachments, participant, runId }) => ({ role, text,
      ...(computerTurns.has(runId) && { computerUse: true }),
      ...(switched && role === 'assistant' && { provider: providerByRun.get(runId) || participant?.provider }),
      ...(participant && { speaker: participant.name }), ...(!details.collaboration && attachments?.length && { attachments }) }));
    const priorWorkers = lane === conversation && !details.collaboration ? priorDispatchedWorkers(conversation) : [];
    const now = new Date().toISOString();
    const run = {
      id: randomUUID(), status: 'running', createdAt: now, model: selectionFor(details.directWorker || details.lead), agents: [],
      events: [{ type: 'run_started', at: now }], usage: {},
      ...(switched && { contextCompaction: { status: 'running', from: previousProvider } }),
    };
    const accessPolicy = details.collaboration ? DEFAULT_ACCESS_SETTINGS : saved.accessSettings ?? readAccessSettings(conversation.settings);
    if (lane === conversation) run.settings = structuredClone({ ...conversation.settings, ...accessPolicy });
    const previousUpdate = conversation.updatedAt;
    conversation.updatedAt = now;
    const userMessageId = randomUUID();
    lane.messages.push({ id: userMessageId, role: 'user', text: details.text, createdAt: now, runId: run.id,
      ...(details.participant && { participant: details.participant }),
      ...(details.attachments?.length && { attachments: details.attachments }) });
    lane.runs.push(run);
    const controller = new AbortController();
    const live = { controller, accessPolicy,
      collaboration: details.collaboration, steer: new Map(), deliveries: new Set(), steeringTails: new Map() };
    liveRuns.set(run.id, live);
    try { change(); }
    catch (error) {
      liveRuns.delete(run.id);
      lane.runs.pop();
      lane.messages.pop();
      conversation.updatedAt = previousUpdate;
      throw error;
    }
    const kind = lane === conversation && !details.collaboration && nativeKind(providerId);
    const link = kind && nativeLink(conversation, providerId);
    const native = getNativePreferences();
    const createNative = native.nativeSessions !== false && (conversation.nativeSessions || switched && !conversation.importedFrom);
    const eligible = Boolean(kind && (link || createNative));
    const cutoff = link?.lastMessageId ? lane.messages.findIndex(message => message.id === link.lastMessageId) : -1;
    const nativeSession = eligible && { id: link?.id, home: link?.home, cwd: link?.cwd, adopted: link?.adopted, kind, userMessageId,
      group: native.groupNativeSessions !== false, title: conversation.title,
      history: history.slice(cutoff + 1).filter((_row, index) => !link || lane.messages[cutoff + 1 + index]?.nativeSource?.id !== link.id) };
    const job = execute(conversation, lane, run, { ...details, history, priorWorkers, nativeSession, providerCatalog: descriptions,
      ...live.accessPolicy, getAccessPolicy: () => live.accessPolicy }, controller);
    live.job = job;
    job.catch(reportError);
    return getState();
  }

  function priorDispatchedWorkers(conversation) {
    const prior = new Map();
    const configured = new Set(conversation.settings.workers.map(worker => worker.id));
    for (let index = conversation.runs.length - 1; index >= 0; index--) {
      const run = conversation.runs[index];
      for (const worker of run.settings?.workers || []) configured.add(worker.id);
      if (wasComputerTurn(run)) continue;
      for (const agent of run.agents) {
        if (agent.role !== 'worker' || configured.has(agent.id) || prior.has(agent.id) ||
          !agent.events?.some(event => event.type === 'provider_call_started' && event.phase === 'worker')) continue;
        prior.set(agent.id, withWorkerSpeed(conversation.settings, agent));
        if (prior.size === 8) return [...prior.values()];
      }
    }
    return [...prior.values()];
  }

  function cancelRun({ id, runId }) {
    const conversation = conversationFor(id);
    const lanes = [conversation, ...(conversation.agentChats || [])];
    if (!lanes.some(lane => lane.runs.some(run => run.id === runId))) throw new Error('This run could not be found.');
    liveRuns.get(runId)?.controller.abort();
    return getState();
  }

  function newBranch(original, options, editing = false) {
    const branch = makeBranch(original, options, editing);
    branch.pinned = false;
    if (getNativePreferences().nativeSessions !== false) branch.nativeSessions = {};
    const inheritedWorkspace = importedWorkspaceLink(original);
    if (inheritedWorkspace) branch.forkWorkspace = { cwd: inheritedWorkspace.cwd };
    return branch;
  }

  function forkConversation(options = {}) {
    if (closing) throw new Error('Convoke is closing.');
    if (!options.messageId && (!options.agentId || options.agentId === 'lead' || !options.runId)) {
      throw new Error('Choose a completed response to fork.');
    }
    const original = conversationFor(options.id);
    const branch = newBranch(original, options);
    const addBranch = () => {
      saved.conversations.unshift(branch);
      saved.activeConversationId = branch.id;
      return change();
    };
    const providerId = branch.settings.lead.provider;
    const source = nativeLink(original, providerId);
    const last = branch.messages.at(-1);
    if (!branch.nativeSessions || branch.branchOf.agentId || !providers.forkCodex || !source ||
        (source.kind || providerId) !== 'codex' || !canSyncNative(original) || openingNative.has(source) || last?.role !== 'assistant') {
      return addBranch();
    }
    const nativeRuns = new Set(branch.runs.filter(run => run.nativeSession?.id === source.id && run.model?.provider === providerId).map(run => run.id));
    if (!branch.messages.every(message => message.nativeSource?.id === source.id || nativeRuns.has(message.runId))) return addBranch();
    const forked = providers.forkCodex({ sourceId: source.id, home: source.home, title: branch.title,
      itemId: last.nativeSource?.itemId, text: last.text, signal: AbortSignal.timeout(10000) }).catch(() => null);
    const pending = forked.then(link => {
      if (link) {
        const { cutoffItemId, ...session } = link;
        branch.nativeSessions[providerId] = { ...session, kind: 'codex', lastMessageId: last.id,
          forkCutoff: { itemId: cutoffItemId, fingerprint: digest(last.text.trim()), sourceId: source.id } };
      }
      return addBranch();
    });
    pendingNativeForks.add(pending);
    pending.then(() => pendingNativeForks.delete(pending), () => pendingNativeForks.delete(pending));
    return pending;
  }

  function editMessage(options) {
    if (closing) throw new Error('Convoke is closing.');
    const text = requiredString(options.text, 'Message', 200_000);
    const original = conversationFor(options.id);
    const origin = !options.agentId || options.agentId === 'lead' ? original : original.agentChats?.find(chat => chat.id === options.agentId);
    const selected = origin?.messages.find(message => message.id === options.messageId && message.role === 'user');
    if (selected?.text?.trim() === text) throw new Error('Change the message before sending it in a new chat.');
    const attachments = selected?.attachments;
    const branch = newBranch(original, options, true);
    const agentId = branch.branchOf.agentId;
    if (agentId && !branch.messages.length && !branch.agentChats.find(chat => chat.id === agentId).messages.length) {
      branch.title = topicTitle(text);
    }
    const previous = saved.activeConversationId;
    saved.conversations.unshift(branch);
    saved.activeConversationId = branch.id;
    try {
      return agentId ? sendAgentMessage({ id: branch.id, agentId, text, attachments }) : sendMessage({ id: branch.id, text, attachments });
    } catch (error) {
      saved.conversations = saved.conversations.filter(item => item !== branch);
      saved.activeConversationId = previous;
      throw error;
    }
  }

  function exportData({ id, includeUsage }) {
    const conversation = conversationFor(id);
    return { format: 'Convoke conversation', version: 1, project: projectFor(conversation.projectId), conversation,
      ...(includeUsage === true && { usage: describeChatUsage(conversation, usageCatalog(getState())) }) };
  }

  function inConvokeData(folder) {
    if (typeof folder !== 'string' || !path.isAbsolute(folder)) return false;
    const relative = path.relative(dataDir, folder);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  }

  function storedOnlyInConvoke(chat) {
    if (chat.importedFrom || Object.keys(chat.nativeSessions ?? {}).some(provider => {
      const link = nativeLink(chat, provider);
      return link && !(link.kind === 'aider-cli' && inConvokeData(link.home));
    })) return false;
    const external = Object.fromEntries(Object.entries(conversationLogRoots(chat)).map(([provider, roots]) =>
      [provider, [...roots].filter(folder => !inConvokeData(folder))]));
    // Older unlinked conversations can still have full Convoke session logs
    // under a provider profile. Inspect ownership without modifying any logs.
    try { return !Object.keys(prepareConversationLogRemoval(chat.id, external).roots).length; }
    catch { return false; }
  }

  function exportAllConversations({ localOnly = false } = {}) {
    const conversations = localOnly === true ? saved.conversations.filter(storedOnlyInConvoke) : saved.conversations;
    const projectIds = localOnly === true ? new Set(conversations.map(chat => chat.projectId)) : null;
    const projects = projectIds ? saved.projects.filter(project => projectIds.has(project.id)) : saved.projects;
    return {
      format: 'Convoke conversations',
      version: 1,
      exportedAt: new Date().toISOString(),
      ...structuredClone({ projects, conversations }),
    };
  }

  function exportUsage() {
    return buildUsageArchive(getState());
  }

  function importUsage(archive) {
    if (closing) throw new Error('Convoke is closing.');
    const live = new Set([...liveUsageRuns(saved.conversations)].map(run => run.id));
    const runs = new Map((saved.usageArchive?.runs ?? []).map(run => [run.id, run]));
    let added = 0;
    let updated = 0;
    for (const run of archive.runs) {
      if (live.has(run.id)) continue;
      const previous = runs.get(run.id);
      if (!previous) added += 1;
      else if (previous.status === 'running' && (run.status !== 'running' || run.events.length > previous.events.length)) updated += 1;
      else continue;
      runs.set(run.id, run);
    }
    if (added || updated) {
      const usageArchive = { runs: [...runs.values()], providers: usageCatalog({ providers: archive.providers, usageArchive: saved.usageArchive }) };
      store.save({ ...saved, usageArchive });
      saved.usageArchive = usageArchive;
      announce(true);
    }
    return { added, updated, skipped: archive.runs.length - added - updated };
  }

  function recover() {
    let changed = false;
    for (const conversation of saved.conversations) {
      for (const lane of [conversation, ...(conversation.agentChats || [])]) {
        if (!lane.queuedMessages?.length) continue;
        for (const entry of lane.queuedMessages) delete entry.sending;
        lane.queuePaused ||= 'Convoke closed before these messages were sent.';
        changed = true;
      }
      const runs = [conversation, ...(conversation.agentChats || [])].flatMap(chat => chat.runs);
      for (const run of runs) {
        if (run.status !== 'running') continue;
        changed = true;
        run.status = 'cancelled';
        run.error = 'Convoke closed before this run finished.';
        run.finishedAt = new Date().toISOString();
        stopAgents(run, 'cancelled');
        for (const approval of run.approvals || []) {
          if (approval.status !== 'pending' && approval.status !== 'reviewing') continue;
          Object.assign(approval, { status: 'cancelled', reason: run.error, decidedBy: 'system' });
        }
        run.events.push({ type: 'run_finished', status: run.status, text: run.error, at: run.finishedAt });
      }
    }
    if (changed) commit();
    for (const entry of saved.pendingLogDeletes || []) {
      if (saved.conversations.some(chat => chat.id === entry.id)) continue;
      try { finishLogDeletion(entry); } catch (error) { reportError(error); }
    }
  }

  async function close() {
    closing = true;
    clearTimeout(providerUpdateTimer);
    clearTimeout(nativeSyncTimer);
    const jobs = [...liveRuns.values()];
    for (const { controller } of jobs) controller.abort();
    await Promise.allSettled([...jobs.map(({ job }) => job), ...pendingNativeForks]);
    commit();
    await checkpointWrite;
  }

  recover();
  return {
    getState, refreshProviders, refreshUsage, createConversation, selectConversation, markConversationUnread, createProject, moveConversation, sendRoomText, addRoomWorker, sendRemoteText,
    listProviderConversations, importProviderConversations, linkImportedConversation, originalConversation, openOriginalConversation, syncNativeConversation, watchNativeSessions,
    renameConversation, renameProject, setConversationPinned, updateSettings, updateAccessSettings, sendMessage, sendAgentMessage,
    forkConversation, editMessage, cancelRun, resumeQueue, removeQueuedMessage, beginQueuedMessageEdit, cancelQueuedMessageEdit,
    editQueuedMessage, steerQueuedMessage, answerQuestion, exportData, exportAllConversations, archiveConversation, deleteConversation,
    workbenchDirectory, replyMediaDirectory, resolveActionApproval, exportUsage, importUsage, close,
  };
}

module.exports = { createWorkspace };
