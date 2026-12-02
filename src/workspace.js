const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const path = require('node:path');
const { makeBranch } = require('./conversation-branch');
const { prepareConversationLogRemoval } = require('./conversation-logs');
const { createProviderImport } = require('./provider-import');
const { convokeSessionRoot, providerIdPattern } = require('./providers/session-paths');
const { accessModes, createActionApprovals } = require('./action-approvals');
const { hasWorkerRepository, ensureWorkerWorktree } = require('./workbench/git');
const { requestsComputerUse, wasComputerTurn } = require('./orchestration/computer-turn');

const PROVIDER_LABELS = { claude: 'Claude', codex: 'Codex' };
const ACTIVE_AGENT_STATES = new Set(['queued', 'planning', 'running']);
const MAX_WORKERS = 12;
const USAGE_FIELDS = [
  'inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheCreationInputTokens',
  'reasoningTokens', 'totalTokens', 'reportedCostUsd',
];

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

function createWorkspace({ store, dataDir, providers, orchestrator, isShared = () => false, sessionRoot = (provider, cwd) => convokeSessionRoot(dataDir, provider, cwd),
  getGitPreferences = () => ({}), providerImport = createProviderImport({ dataDir }), publish = () => {}, publishProviderState, reportError = console.error }) {
  const saved = store.load();
  for (const conversation of saved.conversations) {
    conversation.pinned = conversation.pinned === true;
    if (!accessModes.has(conversation.settings.accessMode)) conversation.settings.accessMode = 'ask';
    conversation.settings.reviewCommands = conversation.settings.reviewCommands === true;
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
  let closing = false;
  const liveRuns = new Map();
  const activeWorkerCheckouts = new Set();
  const startedText = new WeakMap();
  const approvals = createActionApprovals({ change, dataDir, reportError });

  function getProviderState() {
    return { providers: descriptions, providerRevision, providerUsage, providerStateRevision };
  }

  function getState() {
    const { projects, conversations, activeConversationId } = saved;
    return { projects, conversations, activeConversationId, revision, ...getProviderState(), pendingApprovals: approvals.pending() };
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
      settings: {
        lead: previous?.settings.lead ?? { provider: 'codex', model: '' },
        workers: [], autoDelegate: previous?.settings.autoDelegate ?? true,
        accessMode: 'ask', reviewCommands: false,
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
    return new Set(saved.conversations.filter(chat => chat.importedFrom?.providerId === providerId).map(chat => chat.importedFrom.id));
  }

  async function listProviderConversations({ providerId } = {}) {
    const { conversations, skipped } = await providerImport.list(providerId);
    const imported = importedIdsFor(providerId);
    return { conversations: conversations.map(item => ({ ...item, imported: imported.has(item.id) })), skipped };
  }

  async function importProviderConversations({ providerId, ids } = {}) {
    if (closing) throw new Error('Convoke is closing.');
    const result = await providerImport.read(providerId, ids, importedIdsFor(providerId));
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
      Object.assign(conversation, {
        title: item.title, titleEdited: true, createdAt: item.createdAt, updatedAt: item.updatedAt,
        importedFrom: { providerId, id: item.id },
        messages: item.messages.map(({ role, text, createdAt, model }) => ({ id: randomUUID(), role, text, createdAt,
          ...(role === 'assistant' && { participant: { provider: providerId, name: PROVIDER_LABELS[providerId], ...(model && { model }) } }) })),
      });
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
    saved.activeConversationId = conversation.id;
    if (markRead === true) {
      conversation.readAt = new Date().toISOString();
      conversation.unreadCompletion = false;
    }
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

  function deleteConversation({ id }) {
    const pending = saved.pendingLogDeletes?.find(entry => entry.id === id);
    if (pending && !saved.conversations.some(chat => chat.id === id)) {
      finishLogDeletion(pending);
      return getState();
    }
    const conversation = conversationFor(id);
    requireIdle(conversation);
    const roots = Object.assign(Object.create(null), { codex: new Set(), claude: new Set() });
    // Older records predate saved archive paths. Resolve their possible work directories
    // without creating or modifying the project folders, including folders used before a move.
    const cwds = new Set([path.join(dataDir, 'Workspaces', conversation.workspaceId || id)]);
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
    const plan = prepareConversationLogRemoval(id, roots);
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
    if (patch.accessMode !== undefined) {
      if (!accessModes.has(patch.accessMode)) throw new Error('Choose a valid access mode.');
      settings.accessMode = patch.accessMode;
    }
    if (patch.reviewCommands !== undefined) {
      if (typeof patch.reviewCommands !== 'boolean') throw new Error('Review commands must be true or false.');
      settings.reviewCommands = patch.reviewCommands;
    }
    if (patch.safetyReviewer !== undefined) {
      settings.safetyReviewer = patch.safetyReviewer === null
        ? null : readySelection(selectionFor(patch.safetyReviewer));
    }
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

  function workingDirectory(conversation) {
    const project = projectFor(conversation.projectId);
    const cwd = project?.folder ?? path.join(dataDir, 'Workspaces', project?.id ?? conversation.workspaceId ?? conversation.id);
    if (project?.folder) {
      if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error('The linked project folder is unavailable.');
    } else {
      fs.mkdirSync(cwd, { recursive: true });
    }
    return cwd;
  }

  function workbenchDirectory({ id }) {
    return workingDirectory(conversationFor(id));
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
    const linked = Boolean(projectFor(conversation.projectId)?.folder);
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
      const result = await orchestrator.run({
        ...details,
        desktopAllowed: !details.collaboration,
        ...(!details.collaboration && { withWorkerWorktree }),
        requestAction: options => approvals.request({ ...options, conversationId: conversation.id, scope, run,
          text: details.text, accessMode: details.accessMode, reviewCommands: details.reviewCommands }),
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
          if (event.type === 'chat_title' && details.requestTitle && !conversation.titleEdited) {
            conversation.title = topicTitle(event.text);
          }
          record(run, event);
        },
      });
      if (run.status !== 'running') return;
      run.status = result.requiresInput ? 'waiting_for_input' : 'completed';
      if (run.status === 'completed') conversation.unreadCompletion = true;
      run.usage = result.usage ?? {};
      lane.messages.push({
        id: randomUUID(), role: 'assistant', text: result.text, createdAt: new Date().toISOString(), runId: run.id,
        ...(result.requiresInput ? { requiresInput: true } : {}),
      });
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
      change();
      if (!closing && !controller.signal.aborted) void refreshUsage();
    }
  }

  function sendMessage(patch, participant = null) {
    if (closing) throw new Error('Convoke is closing.');
    const fresh = patch.id === null;
    const conversation = fresh ? makeConversation(patch.projectId) : conversationFor(patch.id);
    if (conversation.archived) throw new Error('Restore this archived conversation before sending a message.');
    if (conversation.runs.some(run => run.status === 'running')) throw new Error('This conversation already has a running turn.');
    const attachments = patch.attachments ?? [];
    const shared = participant !== null || isShared(conversation);
    if (shared && attachments.length) throw new Error('Live Room messages support text. End sharing to send attachments in this chat.');
    const text = attachments.length && !patch.text?.trim() ? '' : requiredString(patch.text, 'Message', 200_000);
    const settings = settingsFor(conversation, patch);
    const lead = readySelection(settings.lead);
    // A disconnected configured worker must not prevent the lead operating the desktop.
    const computerTurn = !shared && requestsComputerUse(text, wasComputerTurn(conversation.runs.at(-1)));
    const workers = participant ? [] : computerTurn ? settings.workers : settings.workers.map(worker => ({ ...worker, ...readySelection(worker) }));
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

  function sendAgentMessage({ id, agentId, text, attachments = [] }) {
    if (closing) throw new Error('Convoke is closing.');
    const conversation = conversationFor(id);
    if (conversation.archived) throw new Error('Restore this archived conversation before sending a message.');
    if (isShared(conversation)) throw new Error('Use the main conversation or Live Room to message collaborators.');
    const message = attachments.length && !text?.trim() ? '' : requiredString(text, 'Message', 200_000);
    let lane = conversation.agentChats?.find(chat => chat.id === agentId);
    if (lane?.runs.some(run => run.status === 'running')) throw new Error('This agent chat already has a running turn.');
    const worker = workerFor(conversation, agentId);
    if (!worker) throw new Error('This sub-agent could not be found.');
    const workerContext = [];
    const requests = new Map(conversation.messages.filter(item => item.role === 'user').map(item => [item.runId, item.text]));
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

  function startTurn(conversation, lane, details) {
    const computerTurns = new Set(lane.runs.filter(wasComputerTurn).map(run => run.id));
    const history = lane.messages.map(({ role, text, attachments, participant, runId }) => ({ role, text,
      ...(computerTurns.has(runId) && { computerUse: true }),
      ...(participant && { speaker: participant.name }), ...(!details.collaboration && attachments?.length && { attachments }) }));
    const priorWorkers = lane === conversation && !details.collaboration ? priorDispatchedWorkers(conversation) : [];
    const now = new Date().toISOString();
    const run = {
      id: randomUUID(), status: 'running', createdAt: now, model: selectionFor(details.directWorker || details.lead), agents: [],
      events: [{ type: 'run_started', at: now }], usage: {},
    };
    if (lane === conversation) run.settings = structuredClone(conversation.settings);
    conversation.updatedAt = now;
    lane.messages.push({ id: randomUUID(), role: 'user', text: details.text, createdAt: now, runId: run.id,
      ...(details.participant && { participant: details.participant }),
      ...(details.attachments?.length && { attachments: details.attachments }) });
    lane.runs.push(run);
    const controller = new AbortController();
    change();
    const job = execute(conversation, lane, run, { ...details, history, priorWorkers, providerCatalog: descriptions,
      accessMode: conversation.settings.accessMode || 'ask', reviewCommands: conversation.settings.reviewCommands === true,
      safetyReviewer: conversation.settings.safetyReviewer }, controller);
    liveRuns.set(run.id, { controller, job });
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

  function forkConversation(options) {
    if (closing) throw new Error('Convoke is closing.');
    const branch = makeBranch(conversationFor(options.id), options);
    branch.pinned = false;
    saved.conversations.unshift(branch);
    saved.activeConversationId = branch.id;
    return change();
  }

  function editMessage(options) {
    if (closing) throw new Error('Convoke is closing.');
    const text = requiredString(options.text, 'Message', 200_000);
    const original = conversationFor(options.id);
    const origin = !options.agentId || options.agentId === 'lead' ? original : original.agentChats?.find(chat => chat.id === options.agentId);
    const attachments = origin?.messages.find(message => message.id === options.messageId)?.attachments;
    const branch = makeBranch(original, options, true);
    branch.pinned = false;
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

  function exportData({ id }) {
    const conversation = conversationFor(id);
    return { format: 'Convoke conversation', version: 1, project: projectFor(conversation.projectId), conversation };
  }

  function recover() {
    let changed = false;
    for (const conversation of saved.conversations) {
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
    const jobs = [...liveRuns.values()];
    for (const { controller } of jobs) controller.abort();
    await Promise.allSettled(jobs.map(({ job }) => job));
    commit();
    await checkpointWrite;
  }

  recover();
  return {
    getState, refreshProviders, refreshUsage, createConversation, selectConversation, createProject, moveConversation, sendRoomText, addRoomWorker, sendRemoteText,
    listProviderConversations, importProviderConversations,
    renameConversation, renameProject, setConversationPinned, updateSettings, sendMessage, sendAgentMessage,
    forkConversation, editMessage, cancelRun, exportData, archiveConversation, deleteConversation, workbenchDirectory, resolveActionApproval, close,
  };
}

module.exports = { createWorkspace };
