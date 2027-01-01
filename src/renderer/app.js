'use strict';

const api = window.convoke;
const byId = id => document.getElementById(id);
const providerNames = { claude: 'Claude', codex: 'Codex' };
const turnStatuses = { planning: 'Planning', queued: 'Queued', pending: 'Queued', running: 'Running', waiting_for_input: 'Needs your input', completed: 'Complete', failed: 'Failed', cancelled: 'Cancelled', skipped: 'Skipped', ready: 'Ready' };
const defaultSettings = () => ({ lead: null, workers: [], autoDelegate: true });
const dragType = 'application/x-convoke-conversation';
const projectDragType = 'application/x-convoke-project';
const app = byId('app');
const prompt = byId('prompt');
const showError = window.convokeComposerError(byId('error-banner'), prompt);
const leadAnswerComposer = window.convokeAgentQuestion.createComposer({
  input: prompt,
  canOpen: () => started && !leadQueueEdit && !sending && !transcribingToSend && !dictation?.busy && !prompt.readOnly,
  canSubmit: () => started && !sending && !prompt.readOnly && !leadAttachments?.busy,
  getDictation: () => dictation,
  getAttachments: () => leadAttachments,
  onChange() {
    leadHistory?.reset();
    leadSlash?.dismiss();
    closeMenu();
    dictation?.refresh();
    adjustPrompt();
  },
  onStatusChange: adjustPrompt,
});
const renderLeadQuestion = window.convokeAgentQuestion.create(byId('lead-question'), leadAnswerComposer);
const transcript = byId('conversation-scroll');
const projectMenu = byId('project-menu');
const modelMenu = byId('model-menu');
const popovers = {
  project: { button: byId('project-picker'), element: projectMenu },
  model: { button: byId('model-picker'), element: modelMenu },
  access: { button: byId('access-picker'), element: byId('access-menu') },
  notifications: { button: byId('notification-button'), element: byId('notification-popover') },
};

let state = { conversations: [], projects: [], providers: [], providerUsage: [], activeConversationId: null };
let draftSettings = defaultSettings();
const pendingLeadSelections = new Map();
let draftProject = null;
let currentMenu = null;
let openChatContext = null;
const pendingSends = new Map();
const deferredSendErrors = new Map();
let sending = false;
let sidebarSelection;
let transcribingToSend = false;
let dictation;
let activeDictation;
let leadSlash;
let leadHistory;
let projectPending = false;
let renamePending = false;
let editingAgent = null;
let agentSelection = null;
let renameTarget = null;
let projectFolder = '';
let draggedChat = '';
let draggedProject = null;
let projectDropTarget = null;
let started = false;
let bootstrapping = true;
let questionToOpen;
let updateSequence = 0;
let sidebarExpanded = loadPreference('sidebar', !window.matchMedia('(max-width: 720px)').matches);
let rightPanelExpanded = loadPreference('right-panel', true);
const shortcutActions = Object.entries(window.convokeShortcutBindings).map(([id, definition]) => ({ id, ...definition }));
let shortcutBindings = Object.fromEntries(shortcutActions.map(({ id, accelerator }) => [id, { enabled: true, accelerator }]));
let gitPreferences;
let followUpBehavior = 'steer';
let showSidebarAgents = false;
let suggestMessages = true;
let leadFollowUpReason;
let leadQueueEdit;
const optimisticLeadSteers = new Map();
const optimisticLeadAnswers = new Map();
const codexHistoryReads = new Map();

const projectExpansion = new Map();
const projectChatPageSize = 5;
const projectChatLimits = new Map();
let sidebarProjects = loadSidebarProjects();
const collapsedChatWorkers = new Set();
const promptDrafts = new Map();
const promptSelections = new Map();
const dictationErrors = new Map();
let leadAttachments;
const leadAttachmentKey = (id = state.activeConversationId) => JSON.stringify([id ?? null, 'main']);
const leadDictationKey = () => JSON.stringify([state.activeConversationId ?? null, null]);
const leadComposerDictationKey = () => leadQueueEdit?.dictationKey ?? (leadAnswerComposer.active
  ? JSON.stringify([state.activeConversationId, null, 'answer', leadAnswerComposer.dictationId]) : leadDictationKey());
const snapshotSignatures = {};
const speedMenus = new WeakMap();
let activeSpeedMenu;
const pendingMenuWarmups = new Map();
let menuWarmupCallback = null;

function loadPreference(name, fallback) {
  try {
    const value = localStorage.getItem('convoke.' + name);
    return value === null ? fallback : value === 'true';
  } catch {
    return fallback;
  }
}

function savePreference(name, value) {
  try { localStorage.setItem('convoke.' + name, String(value)); } catch { /* storage may be disabled */ }
}

function element(tag, classes, text) {
  const node = document.createElement(tag);
  if (classes) node.className = classes;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function icon(name, classes = '') {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  if (classes) node.setAttribute('class', classes);
  node.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name);
  node.append(use);
  return node;
}

function makeButton(label, classes, iconName, onClick, showLabel = true) {
  const control = element('button', classes);
  control.type = 'button';
  control.title = label;
  if (iconName) control.append(icon(iconName));
  if (showLabel) control.append(element('span', '', label));
  else control.setAttribute('aria-label', label);
  if (onClick) control.addEventListener('click', onClick);
  return control;
}

function currentConversation() {
  return state.conversations.find(chat => chat.id === state.activeConversationId) ?? null;
}

function hasPendingCodexHistory(chat) {
  return chat?.nativeSessions?.codex?.historyPending === true;
}

function loadCodexHistory(chat, retry = false) {
  if (!hasPendingCodexHistory(chat)) return;
  const nativeId = chat.nativeSessions.codex.id;
  const previous = codexHistoryReads.get(chat.id);
  if (previous?.nativeId === nativeId && (!retry || !previous.error)) return;
  const attempt = { nativeId };
  codexHistoryReads.set(chat.id, attempt);
  if (retry) paintLeadFollowUps(chat);

  const stillPending = () => {
    const link = state.conversations.find(item => item.id === chat.id)?.nativeSessions?.codex;
    return link?.id === nativeId && link.historyPending === true;
  };
  void mutate('syncNativeConversation', { id: chat.id, providerId: 'codex' }).then(() => {
    if (stillPending()) throw new Error('Codex history is still unavailable. Try again.');
  }).catch(error => {
    if (!stillPending() || codexHistoryReads.get(chat.id) !== attempt) return;
    attempt.error = errorMessage(error);
    if (state.activeConversationId === chat.id) paintLeadFollowUps(currentConversation());
  }).finally(() => {
    if (!stillPending() && codexHistoryReads.get(chat.id) === attempt) codexHistoryReads.delete(chat.id);
  });
}

function currentProjectId() {
  const chat = currentConversation();
  return chat ? chat.projectId ?? null : draftProject;
}

function currentProject() {
  return state.projects.find(project => project.id === currentProjectId());
}

function currentSettings() {
  const chat = currentConversation();
  const pending = pendingLeadSelections.get(chat?.id);
  return pending ? { ...chat.settings, lead: pending.lead } : chat?.settings ?? draftSettings;
}

function activeRun() {
  return currentConversation()?.runs?.findLast(run => run.status === 'running');
}

function stoppableRun(chat) {
  return activeRun() ?? chat?.agentChats?.find(lane => lane.runs?.at(-1)?.status === 'running')?.runs.at(-1);
}

function provider(id) {
  return state.providers.find(candidate => candidate.id === id);
}

function providerName(id) {
  return provider(id)?.label || providerNames[id] || (id?.startsWith('connection-') ? 'Saved connection' : id) || 'Provider';
}

function modelOptions(id) {
  return window.convokePickers.modelOptions(provider(id));
}

function resolveSavedModel(selection) {
  if (!selection?.model) return null;
  const primary = provider(selection.provider)?.duplicateOf;
  if (primary) selection = { ...selection, provider: primary };
  const saved = provider(selection.provider)?.models?.find(model => model.id === selection.model);
  const alias = window.convokePickers.isDefaultAlias(saved ?? { id: selection.model });
  if (saved && !alias) return selection;
  const resolved = alias ? saved?.resolvedModel : selection.model;
  const exactModel = resolved && modelOptions(selection.provider).find(model => model.id === resolved || model.resolvedModel === resolved ||
    (selection.provider === 'claude' && model.selectionAliases?.includes(resolved)));
  return exactModel ? { ...selection, model: exactModel.id } : alias ? null : selection;
}

function modelLabel(specification) {
  if (!specification?.provider) return 'Choose model';
  const selection = resolveSavedModel(specification);
  if (!selection) return providerName(specification.provider);
  const selected = modelOptions(selection.provider).find(model => model.id === selection.model);
  return window.convokePickers.displayModelLabel(selection.provider, selection.model, selected?.label);
}

function providerReady(configuration) {
  return window.convokePickers.providerReady(configuration);
}

function canRecheckNativeSignIn(configuration) {
  return ['codex', 'claude'].includes(configuration?.id) &&
    (configuration.status === 'sign_in' || (configuration.status === 'unavailable' && configuration.authenticated == null));
}

function resolvedLead(settings = currentSettings()) {
  const saved = resolveSavedModel(settings.lead);
  if (saved) return saved;
  const preferred = settings.lead?.provider;
  const ready = id => providerReady(provider(id)) && modelOptions(id).length > 0;
  if (settings.lead?.model && canRecheckNativeSignIn(provider(preferred))) return settings.lead;
  if (preferred === 'codex' && settings.lead.model && !ready(preferred)) return settings.lead;
  if (preferred && state.providerDiscoveryPending && (provider(preferred)?.status ?? 'checking') === 'checking') return null;
  const chosen = [preferred, 'claude', 'codex', ...state.providers.map(item => item.id)].find(ready);
  if (!chosen) return null;
  const models = modelOptions(chosen);
  const alias = provider(chosen).models.find(window.convokePickers.isDefaultAlias);
  const current = alias?.resolvedModel ? resolveSavedModel({ provider: chosen, model: alias.id }) : null;
  return current ?? { provider: chosen, model: (models.find(model => model.isDefault) ?? models[0]).id };
}

function providerIconName(id) {
  return id ? window.convokePickers.providerIcon(provider(id) || { id }) : 'agents';
}

function providerIcon(id) {
  return icon(providerIconName(id), 'provider-icon provider-' + (id ?? ''));
}

function displayDate(value, timeOnly = false) {
  if (value === undefined || value === null || value === '') return '';
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return '';
  return timeOnly ? date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : date.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function humanize(value) {
  if (!value) return '';
  const readable = String(value).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_.-]+/g, ' ');
  return readable.charAt(0).toUpperCase() + readable.slice(1);
}

function renderOnce(name, data, draw) {
  const signature = JSON.stringify(data);
  if (snapshotSignatures[name] === signature) return;
  snapshotSignatures[name] = signature;
  draw();
}

function applyPreferences(preferences) {
  window.convokeAppearance.apply(preferences.appearance);
  shortcutBindings = preferences.shortcuts ?? shortcutBindings;
  const nextFollowUpBehavior = preferences.personalization?.followUpBehavior === 'queue' ? 'queue' : 'steer';
  const nextShowSidebarAgents = preferences.personalization?.showSidebarAgents === true;
  const nextSuggestions = preferences.personalization?.messageSuggestions !== false;
  const chatPreferencesChanged = suggestMessages !== nextSuggestions || followUpBehavior !== nextFollowUpBehavior || showSidebarAgents !== nextShowSidebarAgents;
  followUpBehavior = nextFollowUpBehavior;
  showSidebarAgents = nextShowSidebarAgents;
  suggestMessages = nextSuggestions;
  const search = shortcutBindings.search;
  byId('search-chats').title = search?.enabled ? `Search chats (${search.accelerator})` : 'Search chats';
  if (JSON.stringify(gitPreferences) !== JSON.stringify(preferences.git)) {
    gitPreferences = preferences.git;
    window.convokeWorkbench.refreshConfiguration?.();
  }
  if (started && chatPreferencesChanged) render();
}

function matchesShortcut(id, event) {
  const binding = shortcutBindings[id];
  if (!binding?.enabled || event.repeat || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return false;
  const key = window.convokeSettings.shortcutAccelerator(event);
  return key != null && key.toLowerCase() === binding.accelerator.toLowerCase();
}

function composerShortcut(event, running) {
  if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return null;
  if (running && event.key === 'Enter' && event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey) {
    return followUpBehavior === 'queue' ? 'steer' : 'queue';
  }
  return matchesShortcut('send', event) ? followUpBehavior : null;
}

function composerSendLabel(running) {
  if (!running) return 'Send message';
  return followUpBehavior === 'queue' ? 'Queue follow-up' : 'Steer current response';
}

function updateComposerAction(button, { stopTurn, label, busy, disabled }) {
  const type = stopTurn ? 'button' : 'submit';
  if (button.type !== type) {
    button.type = type;
    button.classList.toggle('stop-button', stopTurn);
    button.querySelector('use').setAttribute('href', stopTurn ? '#i-stop' : '#i-arrow-up');
  }
  const title = stopTurn ? 'Stop all agents in this conversation and pause queues' : label;
  if (button.title !== title) button.title = title;
  if (button.getAttribute('aria-label') !== title) button.setAttribute('aria-label', title);
  const busyState = String(busy);
  if (button.getAttribute('aria-busy') !== busyState) button.setAttribute('aria-busy', busyState);
  if (button.disabled !== disabled) button.disabled = disabled;
}

window.convokeAppShortcuts = { matches: matchesShortcut, composerShortcut };

function closeWebChat() {
  if (window.convokeWebSidebar.isActive()) report(Promise.resolve(window.convokeWeb.close()));
}

function openChatSearch() {
  closeWebChat();
  window.convokeLibrary.openSearch();
}

function openArchivedChats() {
  closeWebChat();
  window.convokeLibrary.openArchive();
}

function showSettings(open) {
  closeMenu();
  activeSpeedMenu?.close();
  closeChatContext();
  app.classList.toggle('showing-settings', open);
  // A class rather than body:has(), which restyles the page on every transcript change.
  document.body?.classList.toggle('showing-settings-view', open);
  byId('open-settings').setAttribute('aria-pressed', String(open));
  if (open) {
    closeWebChat();
    window.convokeWorkbench.showChats?.();
    if (!sidebarExpanded) setSidebar(true);
  }
}

function errorMessage(error) {
  return String(error?.message || error || 'Something went wrong.').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

function providerFields(snapshot) {
  const { providerStateRevision } = snapshot;
  if (Number.isSafeInteger(state.providerStateRevision) &&
    (!Number.isSafeInteger(providerStateRevision) || providerStateRevision <= state.providerStateRevision)) return null;
  const sameCatalog = Number.isSafeInteger(snapshot.providerRevision) && snapshot.providerRevision === state.providerRevision;
  return {
    providers: sameCatalog ? state.providers : snapshot.providers ?? state.providers,
    providerRevision: snapshot.providerRevision ?? state.providerRevision,
    providerUsage: snapshot.providerUsage ?? state.providerUsage,
    providerStateRevision,
    providerDiscoveryPending: snapshot.providerDiscoveryPending ?? state.providerDiscoveryPending,
  };
}

function acceptProviderState(snapshot) {
  if (!snapshot || !Number.isSafeInteger(snapshot.providerStateRevision)) return;
  const fields = providerFields(snapshot);
  if (!fields) return;
  const catalogChanged = fields.providers !== state.providers || fields.providerDiscoveryPending !== state.providerDiscoveryPending;
  state = { ...state, ...fields };
  if (bootstrapping) return;
  if (catalogChanged) render();
  else window.convokeUsage.render(state);
}

let streamPaintPending = false;
const streamPaint = new MessageChannel();
streamPaint.port1.onmessage = () => {
  if (streamPaintPending) render();
};

function scheduleStreamPaint() {
  if (streamPaintPending) return;
  streamPaintPending = true;
  // Update the transcript even when Chromium suspends background animation frames.
  streamPaint.port2.postMessage(null);
}

function acceptState(snapshot, sequence = null, deferRender = false) {
  if (!snapshot || !Array.isArray(snapshot.conversations) || !Array.isArray(snapshot.projects)) return false;
  if (Number.isFinite(snapshot.revision) && Number.isFinite(state.revision) && snapshot.revision <= state.revision) {
    acceptProviderState(snapshot);
    return false;
  }
  if (!Number.isFinite(snapshot.revision) && sequence !== null && sequence !== updateSequence) return false;
  if (sidebarSelection && snapshot.conversations.some(chat => chat.id === sidebarSelection.id)) {
    snapshot = { ...snapshot, activeConversationId: sidebarSelection.id };
  }
  return displaySnapshot(snapshot, deferRender);
}

function displaySnapshot(snapshot, deferRender = false) {
  const previous = state.activeConversationId;
  const newChatSends = pendingSends.get(null);
  if (newChatSends) {
    const knownIds = new Set(state.conversations.map(chat => chat.id));
    const chat = snapshot.conversations.find(item => !knownIds.has(item.id) &&
      item.messages?.some(message => message.id === newChatSends.firstMessageId));
    if (chat) assignPendingLeadChat(newChatSends, chat.id);
  }
  const fields = providerFields(snapshot) ?? {
    providers: state.providers, providerRevision: state.providerRevision,
    providerUsage: state.providerUsage, providerStateRevision: state.providerStateRevision,
    providerDiscoveryPending: state.providerDiscoveryPending,
  };
  if (snapshot.activeConversationId !== previous) {
    leadAnswerComposer.close();
    if (leadQueueEdit) report(cancelLeadQueueEdit(false));
  }
  state = { ...snapshot, ...fields };
  sending = pendingSends.has(state.activeConversationId ?? null);
  if (activeDictation) {
    const [ownerId] = JSON.parse(activeDictation.key);
    if (ownerId && !state.conversations.some(chat => chat.id === ownerId)) {
      window.convokeDictation.cancel(activeDictation.key);
    }
  }
  started = true;
  if (draftProject && !state.projects.some(project => project.id === draftProject)) draftProject = null;
  if (state.activeConversationId !== previous) {
    leadFollowUpReason = undefined;
    activeSpeedMenu?.close();
    if (currentMenu === 'model') closeMenu();
    leadHistory?.restore();
    leadSlash?.reset();
    promptDrafts.set(previous ?? null, prompt.value);
    promptSelections.set(previous ?? null, [prompt.selectionStart, prompt.selectionEnd, prompt.selectionDirection]);
    const id = state.activeConversationId ?? null;
    prompt.value = promptDrafts.get(id) ?? '';
    prompt.setSelectionRange(...(promptSelections.get(id) ?? [prompt.value.length, prompt.value.length]));
    dictation?.refresh();
    closeChatContext();
    showError(deferredSendErrors.get(id) ?? dictationErrors.get(id) ?? '');
    deferredSendErrors.delete(id);
    dictationErrors.delete(id);
  }
  if (deferRender && state.activeConversationId === previous) scheduleStreamPaint();
  else render();
  return true;
}

let workspaceStateRequest;
let requestedWorkspaceRevision = 0;

function loadWorkspaceState(revision = 0, reportFailure = true) {
  requestedWorkspaceRevision = Math.max(requestedWorkspaceRevision, revision);
  if (workspaceStateRequest) return workspaceStateRequest;
  workspaceStateRequest = (async () => {
    let target;
    do {
      target = requestedWorkspaceRevision;
      const sequence = updateSequence;
      const snapshot = await api.getState();
      acceptState(snapshot, sequence);
      // A later notification may have arrived while this snapshot was in flight.
    } while (state.revision < requestedWorkspaceRevision && target < requestedWorkspaceRevision);
  })().finally(() => { workspaceStateRequest = undefined; });
  if (reportFailure) report(workspaceStateRequest);
  return workspaceStateRequest;
}

function acceptConversationUpdates(update) {
  if (state.revision >= update.revision) return;
  if (!Number.isSafeInteger(state.revision) || state.revision < update.baseRevision) {
    loadWorkspaceState(update.revision);
    return;
  }
  const renderedChats = update.streamUpdates?.length
    ? state.revision === update.baseRevision && window.convokeStreamUpdates.apply(state.conversations, update.streamUpdates)
    : state.conversations;
  const queuedChats = renderedChats && window.convokeStreamUpdates.applyQueues(renderedChats, update.queues);
  if (!queuedChats) {
    loadWorkspaceState(update.revision);
    return;
  }
  const patch = update.chatChange;
  if (patch && !queuedChats.some(chat => chat.id === patch.id) && !update.conversations.some(chat => chat.id === patch.id)) {
    loadWorkspaceState(update.revision);
    return;
  }
  const changed = new Map(update.conversations.map(chat => [chat.id, chat]));
  const reads = new Map((update.reads ?? []).map(chat => [chat.id, chat.readAt]));
  const conversations = queuedChats.map(chat => {
    const next = changed.get(chat.id) ?? (patch?.id === chat.id ? { ...chat, ...patch.fields } : chat);
    changed.delete(chat.id);
    if (reads.has(chat.id)) {
      return { ...next, readAt: reads.get(chat.id), unreadCompletion: false, markedUnread: false };
    }
    return next;
  });
  const added = [];
  for (const id of update.addedConversationIds ?? []) {
    let chat = changed.get(id);
    if (!chat) continue;
    if (chat.forkHistoryFrom) {
      const source = conversations.find(item => item.id === chat.forkHistoryFrom);
      // A fork can finish after the user has left its source. In that
      // case the source no longer holds the full timeline.
      chat = Object.hasOwn(state, 'activityConversationId') && state.activityConversationId !== source?.id
        ? null : window.convokeStreamUpdates.expandFork(chat, source);
      if (!chat) {
        loadWorkspaceState(update.revision);
        return;
      }
    }
    added.push(chat);
    changed.delete(id);
  }
  if (changed.size) {
    loadWorkspaceState(update.revision);
    return;
  }
  // Expand forks before releasing the previous timeline. The optimistic
  // sidebar selection can already point at a different chat.
  if (Object.hasOwn(update, 'activityConversationId') && update.activityConversationId !== state.activityConversationId) {
    const index = conversations.findIndex(chat => chat.id === state.activityConversationId);
    if (index >= 0) conversations[index] = window.convokeStreamUpdates.desktopChat(conversations[index], false);
  }
  updateSequence++;
  // A lead model, speed or reasoning change only affects the composer.
  // Preserve the current input and avoid rebuilding the transcript and sidebar.
  if (patch?.leadOnly && !update.streamUpdates?.length && !update.queues?.length &&
      !update.conversations.length && !reads.size && update.activeConversationId === state.activeConversationId) {
    state = { ...state, conversations, revision: update.revision, pendingApprovals: update.pendingApprovals,
      hasActiveAccessTurns: update.hasActiveAccessTurns };
    if (patch.id === state.activeConversationId) {
      renderLeadModelControl(resolvedLead());
      leadSlash?.refresh();
      if (currentMenu === 'model') renderModelMenu();
    }
    return;
  }
  // Removing a regular lead queue row doesn't affect the transcript or sidebar.
  // Avoid walking every historical message and rebuilding navigation on click.
  if (!patch && update.queues?.length && !update.streamUpdates?.length && !update.conversations.length && !reads.size &&
      update.activeConversationId === state.activeConversationId &&
      update.queues.every(item => item.removedId && item.agentId === null && !item.answeringRunId)) {
    state = { ...state, conversations, revision: update.revision, pendingApprovals: update.pendingApprovals,
      hasActiveAccessTurns: update.hasActiveAccessTurns };
    if (update.queues.some(item => item.id === state.activeConversationId)) refreshLeadQueue();
    return;
  }
  const deferRender = Boolean((update.streamUpdates?.length || update.queues?.length) && !update.conversations.length && !reads.size);
  acceptState({ ...state, conversations: added.concat(conversations), revision: update.revision,
    ...(Object.hasOwn(update, 'activityConversationId') && { activityConversationId: update.activityConversationId }),
    activeConversationId: Object.hasOwn(update, 'activeConversationId') ? update.activeConversationId : state.activeConversationId,
    pendingApprovals: update.pendingApprovals ?? state.pendingApprovals,
    hasActiveAccessTurns: update.hasActiveAccessTurns ?? state.hasActiveAccessTurns }, null, deferRender);
}

async function mutate(name, payload) {
  if (!api || typeof api[name] !== 'function') throw new Error('The desktop connection is unavailable.');
  if (name === 'selectConversation' && payload.id !== sidebarSelection?.id) sidebarSelection = null;
  const sequence = updateSequence;
  const result = await api[name](payload);
  if (Number.isSafeInteger(result?.baseRevision)) {
    acceptConversationUpdates(result);
    if (state.revision < result.revision) await loadWorkspaceState(result.revision);
  } else acceptState(result, sequence);
  return result;
}

function report(promise) {
  void promise.catch(error => showError(errorMessage(error)));
}

function adjustPrompt() {
  // The field-sizing rule grows the textarea while the composer keeps a fixed send row.
  const chat = currentConversation();
  const archived = chat?.archived === true;
  const historyPending = hasPendingCodexHistory(chat);
  const running = Boolean(activeRun());
  const awaitingReply = chat?.runs?.at(-1)?.status === 'waiting_for_input';
  const edit = leadQueueEdit;
  const answering = leadAnswerComposer.active;
  prompt.readOnly = archived || historyPending || Boolean(edit?.pending);
  leadAttachments?.enabled(!edit && !archived && !historyPending && started);
  byId('composer').classList.toggle('composer-queue-editing', Boolean(edit));
  leadQueueEditBar.hidden = !edit || edit.pending === 'starting';
  leadQueueEditCancel.disabled = Boolean(edit?.pending);
  prompt.placeholder = archived ? 'Restore this chat to reply'
    : answering ? 'Type your answer…' : edit ? 'Edit queued message…'
    : awaitingReply ? 'Reply to the question…'
    : running || sending ? followUpBehavior === 'queue' ? 'Queue a follow-up…' : 'Steer the lead agent…' : 'Message the lead agent…';
  const sendBusy = transcribingToSend || edit?.pending === 'saving';
  const pendingLabel = transcribingToSend ? (edit ? 'Transcribing edit…' : 'Transcribing and sending…') : '';
  const sendLabel = pendingLabel || (edit ? (sendBusy ? 'Saving queued message…' : 'Save queued message') : composerSendLabel(running || sending));
  const attachments = edit ? edit.hasAttachments : leadAttachments?.ids().length;
  window.convokeSuggestions.update(prompt, chat, suggestMessages && started && !archived && !historyPending &&
    !edit && !answering && !awaitingReply && !running && !attachments && !sendBusy && !sending && !dictation?.busy);
  const hasDraft = Boolean(prompt.value.trim() || attachments || dictation?.busy);
  byId('dictate').disabled = Boolean(edit?.pending) || archived || historyPending || !started || (sending && !chat) || dictation?.state === 'transcribing';
  if (answering) {
    const busy = leadAnswerComposer.transcribing;
    prompt.setAttribute('aria-label', 'Answer');
    updateComposerAction(byId('send'), { stopTurn: false, label: busy ? 'Transcribing and sending…' : 'Send answer', busy,
      disabled: !started || archived || historyPending || sending || busy || leadAttachments?.busy || dictation?.state === 'requesting' ||
        (!prompt.value.trim() && !dictation?.busy) });
    return;
  }
  prompt.removeAttribute('aria-label');
  const stopTurn = Boolean(stoppableRun(chat)) && !archived && !edit && !hasDraft && !sendBusy && !sending && !leadAttachments?.busy;
  updateComposerAction(byId('send'), { stopTurn, label: sendLabel, busy: sendBusy,
    disabled: !started || historyPending || (!stopTurn && (archived || !hasDraft || Boolean(edit?.pending) || leadAttachments?.busy ||
      sendBusy || dictation?.state === 'requesting')) });
}

function setSidebar(expanded, focusButton = false) {
  if (sidebarExpanded !== expanded) savePreference('sidebar', expanded);
  sidebarExpanded = expanded;
  if (!expanded) {
    sidebarResize.cancel();
    window.convokeWebSidebar.dismissFilters();
  }
  app.classList.toggle('sidebar-collapsed', !expanded);
  const toggle = byId('show-sidebar');
  const mac = api?.platform === 'darwin';
  toggle.hidden = expanded && !mac;
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.title = expanded ? 'Hide sidebar' : 'Show sidebar';
  toggle.setAttribute('aria-label', toggle.title);
  byId('sidebar').inert = !expanded;
  if (focusButton) byId(expanded && !mac ? 'hide-sidebar' : 'show-sidebar').focus();
}

function setRightPanel(expanded, focusButton = false) {
  const button = byId('toggle-right-panel');
  if (rightPanelExpanded !== expanded) savePreference('right-panel', expanded);
  rightPanelExpanded = expanded;
  app.classList.toggle('right-panel-collapsed', !expanded);
  byId('workspace-panel').inert = !expanded;
  const label = expanded ? 'Hide right panel' : 'Show right panel';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-expanded', String(expanded));
  if (focusButton) button.focus({ preventScroll: true });
  void window.convokeWorkbench?.syncBrowserViewport();
}

function scheduleMenuWarmups() {
  if (document.documentElement.hasAttribute('data-startup') || document.hidden || !pendingMenuWarmups.size) {
    if (menuWarmupCallback !== null) window.cancelIdleCallback(menuWarmupCallback);
    menuWarmupCallback = null;
    return;
  }
  if (menuWarmupCallback !== null) return;
  menuWarmupCallback = window.requestIdleCallback(deadline => {
    menuWarmupCallback = null;
    if (pendingMenuWarmups.size && !document.hidden && deadline.timeRemaining() >= 4 &&
      !document.documentElement.classList.contains('docking-chat-tab')) {
      const [host, prepare] = pendingMenuWarmups.entries().next().value;
      pendingMenuWarmups.delete(host);
      if (host.hidden && prepare(deadline) === false) pendingMenuWarmups.set(host, prepare);
    }
    scheduleMenuWarmups();
  });
}

function warmMenu(host, prepare) {
  if (!host.hidden || typeof window.requestIdleCallback !== 'function') return;
  pendingMenuWarmups.set(host, prepare);
  scheduleMenuWarmups();
}

function stopWarmingMenu(host) {
  pendingMenuWarmups.delete(host);
  scheduleMenuWarmups();
}

function openMenu(name) {
  if (popovers[name].button.disabled) return;
  activeSpeedMenu?.close();
  if (currentMenu === name) {
    closeMenu(true);
    return;
  }
  closeMenu();
  closeChatContext();
  currentMenu = name;
  const entry = popovers[name];
  stopWarmingMenu(entry.element);
  entry.element.hidden = false;
  entry.button.setAttribute('aria-expanded', 'true');
  if (name === 'project') renderProjectMenu();
  if (name === 'model') renderModelMenu(true);
  if (name === 'access') renderAccessMenu(true);
  if (name === 'notifications') renderNotifications();
}

function closeMenu(focusButton = false) {
  if (!currentMenu) return;
  const entry = popovers[currentMenu];
  entry.element.hidden = true;
  entry.button.setAttribute('aria-expanded', 'false');
  currentMenu = null;
  if (entry === popovers.workerModel) delete popovers.workerModel;
  if (focusButton) entry.button.focus();
}

function renderNotifications() {
  window.convokeNotifications.render(state.conversations, item => {
    closeMenu();
    report(item.prompt ? openQuestion(item) : selectChat(item.id, item.agentId));
  });
}

function menuChoice(label, iconName, action, { checked, note, disabled, providerId } = {}) {
  const choice = makeButton(label, 'menu-choice', null, action, false);
  if (iconName) choice.append(providerId ? providerIcon(providerId) : icon(iconName));
  choice.append(element('span', 'menu-label', label));
  if (note) choice.append(element('span', 'menu-note', note));
  if (checked) {
    choice.append(icon('check', 'selected-icon'));
    choice.setAttribute('aria-label', label + ', selected');
  }
  choice.disabled = Boolean(disabled);
  return choice;
}

async function updateSettings(change) {
  const chat = currentConversation();
  if (!chat) {
    draftSettings = { ...draftSettings, ...change };
    if (change.lead && Object.keys(change).length === 1) renderComposer();
    else render();
    return;
  }
  if (!change.lead) {
    await mutate('updateSettings', { id: chat.id, ...change });
    return;
  }

  const id = chat.id;
  const previous = pendingLeadSelections.get(id);
  const save = (previous?.save.catch(() => {}) ?? Promise.resolve())
    .then(() => mutate('updateSettings', { id, ...change }));
  const attempt = { lead: change.lead, save };
  pendingLeadSelections.set(id, attempt);
  renderLeadModelControl(resolvedLead());
  try {
    await save;
  } catch (error) {
    if (pendingLeadSelections.get(id) === attempt && state.activeConversationId === id) throw error;
  } finally {
    if (pendingLeadSelections.get(id) === attempt) {
      pendingLeadSelections.delete(id);
      if (state.activeConversationId === id) {
        renderLeadModelControl(resolvedLead());
        if (currentMenu === 'model') renderModelMenu();
      }
    }
  }
}

function renderAccessMenu(focus = false) {
  window.convokeAccess.renderMenu({
    settings: state.accessSettings ?? currentConversation()?.settings, providers: state.providers,
    hasActiveTurns: () => state.hasActiveAccessTurns,
    reviewerLabel: selection => [modelLabel(selection), reasoningLabel(selection)].filter(Boolean).join(' · '),
    onChange: change => mutate('updateAccessSettings', change),
    onClose: () => closeMenu(true), onError: error => showError(errorMessage(error)), focus,
  });
}

function slashModelCommands(agentId) {
  const worker = () => window.convokeAgentTabs.workerSelection(agentId);
  const selection = () => agentId ? resolveSavedModel(worker()) : resolvedLead();
  const setSelection = value => {
    if (!agentId) return updateSettings({ lead: value });
    return updateSettings({ workerModel: { ...value, id: agentId } });
  };
  const modelChoices = group => {
    const current = selection();
    const choices = group.providers.flatMap(item => {
      if (!providerReady(provider(item.id))) return [];
      return modelOptions(item.id).map(model => {
        const selected = current?.provider === item.id && current.model === model.id;
        return {
          id: item.id + '/' + model.id, label: window.convokePickers.displayModelLabel(item.id, model.id, model.label), icon: group.icon,
          detail: group.local ? providerName(item.id) : model.label && model.label !== model.id ? model.id : '',
          keywords: [model.id, model.resolvedModel].filter(Boolean).join(' '), current: selected,
          run: () => setSelection({ provider: item.id, model: model.id, serviceTier: selected ? current.serviceTier || '' : '', reasoningMode: selected ? current.reasoningMode || '' : '' }),
        };
      });
    });
    if (group.local) choices.push({
      id: 'find-local-models', label: 'Find local models', icon: 'search',
      run: () => window.ConvokeLocalModels.open(),
    });
    return choices;
  };
  if (agentId && !worker()) return [];
  return [
    {
      id: 'model', label: '/model', detail: 'Switch models', icon: 'mark', title: 'Choose a provider',
      empty: 'No connected providers with models',
      items: () => window.convokePickers.providerGroups(state.providers)
        .filter(group => !agentId?.startsWith('codex/') || group.id === 'codex')
        .filter(group => group.local || group.providers.some(item => providerReady(item) && modelOptions(item.id).length))
        .map(group => ({
          id: group.id, label: group.label, icon: group.icon,
          title: group.local ? group.label : group.label + ' models',
          items: () => modelChoices(window.convokePickers.providerGroups(state.providers).find(item => item.id === group.id) ?? group),
        })),
    },
    {
      id: 'reasoning', label: '/reasoning', detail: 'Change reasoning effort', icon: 'chart', title: 'Reasoning effort',
      empty: 'No reasoning modes available for this model',
      items: () => {
        const current = selection();
        if (!current || !providerReady(provider(current.provider))) return [];
        const model = modelOptions(current.provider).find(item => item.id === current.model);
        const modes = model ? window.convokePickers.reasoningModes(model) : [];
        return modes.map(mode => ({
          id: mode.id, label: mode.label, keywords: mode.id, icon: 'chart',
          current: window.convokePickers.effectiveReasoningMode(current, model) === mode.id,
          run: () => setSelection({ ...current, reasoningMode: mode.id }),
        }));
      },
    },
  ];
}

function slashCommands(agentId) {
  const chat = currentConversation();
  if (!started || chat?.archived) return null;
  const commands = slashModelCommands(agentId);
  commands.push(
    { id: 'new', label: '/new', detail: 'Start a new chat', icon: 'compose', run: () => newChat(currentProjectId()) },
    {
      id: 'agents', label: '/agents', detail: 'Open or add a sub-agent', icon: 'agents', title: 'Agents',
      items: () => [
        { id: 'main', label: 'Lead chat', icon: 'chat', run: () => window.convokeAgentTabs.openAgent('main') },
        ...(currentSettings().workers ?? []).map(agent => ({
          id: agent.id, label: agent.label, detail: modelLabel(agent), icon: providerIconName(agent.provider),
          run: () => window.convokeAgentTabs.openAgent(agent.id),
        })),
        { id: 'add', label: 'Add sub-agent', icon: 'agent-plus', run: () => openAgentDialog() },
      ],
    },
    { id: 'search', label: '/search', detail: 'Search chats', icon: 'search', run: openChatSearch },
  );
  if (!agentId) commands.push({ id: 'access', label: '/access', detail: 'Configure computer access', icon: 'shield', run: () => openMenu('access') });
  if (chat) commands.push({
    id: 'archive', label: '/archive', detail: 'Archive this chat', icon: 'archive', title: 'Archive this chat?',
    items: () => [
      { id: 'cancel', label: 'Cancel', icon: 'close', back: true },
      { id: 'confirm', label: 'Archive chat', detail: 'Restore from Archived chats', icon: 'archive', run: () => mutate('archiveConversation', { id: chat.id, archived: true }) },
    ],
  });
  return commands;
}

function renderProjectMenu() {
  const selected = currentProjectId();
  renderOnce('project-menu', [selected, state.projects.map(project => [project.id, project.name, project.folder])], () => {
    const nodes = [
      element('div', 'popover-title', 'Project'),
      menuChoice('No Project', 'folder', () => report(changeProject(null)), { checked: !selected }),
    ];
    for (const project of state.projects) {
      const choice = menuChoice(project.name, 'folder', () => report(changeProject(project.id)), { checked: selected === project.id });
      if (project.folder) choice.title = project.folder;
      nodes.push(choice);
    }
    nodes.push(element('div', 'menu-separator'), menuChoice('Create project…', 'plus', () => openProjectDialog()));
    projectMenu.replaceChildren(...nodes);
  });
}

function reasoningLabel(selection, includeDefault = true) {
  const resolved = resolveSavedModel(selection);
  const model = modelOptions(resolved?.provider).find(item => item.id === resolved?.model);
  const effort = window.convokePickers.effectiveReasoningMode(selection, includeDefault ? model : null);
  // Without a chosen or default effort, the provider decides how much to think.
  if (!effort) return window.convokePickers.reasoningModes(model ?? {}).length ? (resolved.provider === 'claude' ? 'Adaptive' : 'Auto') : '';
  return window.convokePickers.reasoningModes(model ?? {}).find(mode => mode.id === effort)?.label || humanize(effort);
}

function renderSelectionLabel(target, selection, fallback) {
  const name = selection ? modelLabel(selection) : fallback;
  const reasoning = reasoningLabel(selection);
  if (!reasoning) { target.textContent = name; return; }
  const modeClass = window.convokePickers.reasoningModeClass(selection.provider, selection.reasoningMode, reasoning);
  const reason = element('span', 'model-selection-reason', ' · ');
  reason.append(element('span', modeClass, reasoning));
  target.replaceChildren(element('span', 'model-selection-name', name), reason);
}

function createSpeedMenu(host) {
  const trigger = makeButton('Speed', 'tool-button speed-dropdown', 'speed-gauge', null, false);
  const label = element('span', '', 'Speed');
  trigger.append(label, icon('chevron-down', 'caret'));
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-haspopup', 'menu');
  const list = element('div', 'popover speed-popover');
  list.setAttribute('role', 'menu');
  list.setAttribute('aria-label', 'Speed options');
  list.hidden = true;
  const menu = { trigger, label, list, choices: [] };
  menu.close = (refocus = false) => {
    if (list.hidden) return;
    list.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (activeSpeedMenu === menu) activeSpeedMenu = undefined;
    if (refocus) trigger.focus({ preventScroll: true });
  };
  function open(focus) {
    activeSpeedMenu?.close();
    closeMenu();
    closeChatContext();
    if (!byId('agent-model-menu').hidden) setAgentModelMenu(false);
    activeSpeedMenu = menu;
    list.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    if (focus !== undefined) menu.choices.at(focus)?.focus({ preventScroll: true });
  }
  trigger.addEventListener('click', event => {
    if (!list.hidden) menu.close();
    else open(event.detail === 0 ? Math.max(0, menu.choices.findIndex(item => item.getAttribute('aria-checked') === 'true')) : undefined);
  });
  trigger.addEventListener('keydown', event => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    open(event.key === 'ArrowUp' ? -1 : 0);
  });
  list.addEventListener('keydown', event => {
    const choices = menu.choices;
    const index = choices.indexOf(document.activeElement);
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : choices.length - 1)) % choices.length;
    choices[next]?.focus({ preventScroll: true });
  });
  host.addEventListener('focusout', event => { if (event.relatedTarget && !host.contains(event.relatedTarget)) menu.close(); });
  host.replaceChildren(trigger, list);
  speedMenus.set(host, menu);
  return menu;
}

function speedTooltip(tier) {
  const description = tier?.description || '';
  if (tier?.id !== 'fast' && tier?.id !== 'priority') return description;
  return description.replace(/\b2(?:\.0)?\s*(?:[x×]|times)\s*(faster|as\s+fast|(?:the\s+)?speed)\b/gi, '1.5× $1')
    .replace(/\btwice(?=\s+as\s+fast\b)/gi, '1.5×') || '1.5× speed';
}

function renderSpeedControl(host, selection, onSelect) {
  const model = modelOptions(selection?.provider).find(item => item.id === selection?.model);
  const tiers = providerReady(provider(selection?.provider)) && model?.serviceTiers || [];
  host.hidden = !tiers.length;
  if (!tiers.length) {
    speedMenus.get(host)?.close();
    return;
  }
  const menu = speedMenus.get(host) ?? createSpeedMenu(host);
  const signature = JSON.stringify(tiers);
  if (menu.signature !== signature) {
    menu.signature = signature;
    menu.choices = [{ id: '', label: 'Standard' }, ...tiers].map(tier => {
      const option = makeButton(tier.label, 'menu-choice speed-option', null, null, false);
      option.setAttribute('role', 'menuitemradio');
      option.dataset.tier = tier.id;
      option.append(element('span', 'menu-label', tier.label), icon('check', 'selected-icon'));
      const tooltip = speedTooltip(tier);
      if (tooltip) option.title = tooltip;
      option.addEventListener('click', event => {
        menu.close(event.detail === 0);
        if (option.getAttribute('aria-checked') !== 'true') menu.select(tier.id);
      });
      return option;
    });
    menu.list.replaceChildren(...menu.choices);
  }
  const active = tiers.find(tier => tier.id === selection.serviceTier);
  for (const option of menu.choices) option.setAttribute('aria-checked', String(option.dataset.tier === (active?.id || '')));
  host.classList.toggle('model-fast', Boolean(active));
  menu.trigger.querySelector('use').setAttribute('href', active ? '#i-speed-bolt' : '#i-speed-gauge');
  menu.label.textContent = active?.label || 'Speed';
  menu.trigger.title = speedTooltip(active) || 'Choose speed';
  menu.select = serviceTier => onSelect({ ...selection, serviceTier });
}

function leadModelMenuOptions() {
  return {
    providers: state.providers,
    selection: resolvedLead(),
    onFindLocal: () => closeMenu(true),
    onSelect(selection) {
      closeMenu(true);
      showError('');
      report(updateSettings({ lead: selection }));
    },
  };
}

function renderModelMenu(opening = false) {
  window.convokePickers.render(modelMenu, leadModelMenuOptions(), { opening });
}

function chatDisplayTitle(chat) {
  const optimisticTitle = pendingSends.get(chat?.id ?? null)?.title;
  if (optimisticTitle && window.convokeChatTitle.titleIsUnset(chat)) return optimisticTitle;
  return chat?.title || 'New chat';
}

function renderBreadcrumbs() {
  const contents = [];
  const project = currentProject();
  const chat = currentConversation();
  if (project) contents.push(element('span', 'crumb-project', project.name), icon('chevron-right'));
  const title = chatDisplayTitle(chat);
  const current = element('span', 'current-title', title);
  current.title = title;
  contents.push(current);
  if (chat?.archived) {
    contents.push(element('span', 'crumb-project', 'Archived'),
      makeButton('Restore', 'tool-button compact', null, () => report(mutate('archiveConversation', { id: chat.id, archived: false }))));
  }
  if (chat && typeof api?.renameConversation === 'function') {
    const menu = makeButton('Chat actions', 'icon-button compact', 'ellipsis', () => openContext(chat, menu), false);
    menu.setAttribute('aria-expanded', 'false');
    contents.push(menu);
  }
  byId('breadcrumbs').replaceChildren(...contents);
}


const chatContext = element('div', 'popover chat-context');
chatContext.hidden = true;
document.body.append(chatContext);

function closeChatContext() {
  if (openChatContext) openChatContext.trigger.setAttribute('aria-expanded', 'false');
  openChatContext = null;
  chatContext.hidden = true;
}

function showSidebarContext(id, trigger, entries, event) {
  if (!event && openChatContext?.id === id && openChatContext.trigger === trigger) {
    closeChatContext();
    return;
  }
  closeMenu();
  closeChatContext();
  openChatContext = { id, trigger };
  trigger.setAttribute('aria-expanded', 'true');
  chatContext.replaceChildren(...entries);
  chatContext.hidden = false;
  chatContext.scrollTop = 0;
  const anchor = trigger.getBoundingClientRect();
  const point = event && (event.clientX || event.clientY) ? { x: event.clientX, y: event.clientY } : null;
  const left = point?.x ?? anchor.left;
  const bottom = point?.y ?? anchor.bottom;
  const top = point?.y ?? anchor.top;
  const width = chatContext.offsetWidth;
  const height = chatContext.offsetHeight;
  chatContext.style.left = Math.max(6, Math.min(left, window.innerWidth - width - 6)) + 'px';
  chatContext.style.top = Math.max(6, bottom + height + 8 > window.innerHeight ? top - height - 2 : bottom + 2) + 'px';
  chatContext.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
}

function sidebarAction(label, glyph, command, options) {
  return menuChoice(label, glyph, () => {
    const trigger = openChatContext?.trigger;
    closeChatContext();
    trigger?.focus({ preventScroll: true });
    report(Promise.resolve().then(command));
  }, options);
}

function copyConversation(chat) {
  const sections = [[chat.title, chat.messages ?? []], ...(chat.agentChats ?? []).map(lane => [lane.label, lane.messages ?? []])];
  return copyText(sections.filter(([, messages]) => messages.length).map(([title, messages]) =>
    [title, ...messages.map(message => (message.participant?.name || (message.role === 'user' ? 'You' : 'Assistant')) + ':\n' + message.text)].join('\n\n')
  ).join('\n\n'));
}

function openContext(chat, trigger, event) {
  const entries = [element('div', 'popover-title', 'Chat')];
  if (!chat.archived && window.convokeLiveRoom) entries.push(sidebarAction('Share live room…', 'agents',
    () => window.convokeLiveRoom.share({ type: 'chat', id: chat.id, title: chat.title })));
  if (api?.renameConversation) entries.push(sidebarAction('Rename chat…', 'pencil', () => openRenameDialog(chat.id)));
  if (api?.setConversationPinned) entries.push(sidebarAction(chat.pinned ? 'Unpin chat' : 'Pin chat', 'pin',
    () => mutate('setConversationPinned', { id: chat.id, pinned: !chat.pinned })));
  if (api?.markConversationUnread) entries.push(sidebarAction('Mark as unread', 'chat',
    () => mutate('markConversationUnread', { id: chat.id })));
  if (api?.archiveConversation) entries.push(sidebarAction(chat.archived ? 'Restore chat' : 'Archive chat', 'archive',
    () => mutate('archiveConversation', { id: chat.id, archived: !chat.archived })));
  if (api?.deleteConversation) entries.push(sidebarAction('Delete chat…', 'trash', () => window.convokeLibrary.deleteConfirmation(chat.id)));
  const latestReply = chat.messages?.findLast(message => message.role === 'assistant');
  if (latestReply && api?.forkConversation) entries.push(sidebarAction('Fork from latest reply…', 'fork', async () => {
    if (await window.convokeMessageActions.confirmFork()) {
      await branchConversation('forkConversation', { id: chat.id, messageId: latestReply.id });
    }
  }));
  if (chat.messages?.length || chat.agentChats?.some(lane => lane.messages?.length)) {
    entries.push(sidebarAction('Copy transcript', 'copy', () => copyConversation(chat)));
  }
  if (api?.exportConversation) entries.push(sidebarAction('Export chat as JSON…', 'file', () => mutate('exportConversation', { id: chat.id })));
  const original = chat.importedFrom?.providerId;
  if (api?.openOriginalConversation && (original === 'claude' || original === 'codex') && !chat.nativeSessions?.[original]) {
    entries.push(sidebarAction('Open original in ' + (original === 'claude' ? 'Claude Code' : 'Codex'), original,
      () => api.openOriginalConversation({ id: chat.id })));
    if (api?.linkImportedConversation) entries.push(sidebarAction('Link to the original session', 'plug',
      () => mutate('linkImportedConversation', { id: chat.id })));
  }
  const nativeLabels = { codex: 'Codex', claude: 'Claude Code', 'gemini-cli': 'Gemini CLI',
    'copilot-cli': 'GitHub Copilot CLI', 'aider-cli': 'Aider' };
  for (const [providerId, link] of Object.entries(chat.nativeSessions ?? {})) {
    if (!link?.id) continue;
    const kind = link.kind || providerId;
    const name = nativeLabels[kind];
    if (!name) continue;
    const terminal = kind === 'gemini-cli' || kind === 'copilot-cli';
    if (api?.openOriginalConversation) entries.push(sidebarAction(kind === 'aider-cli' ? 'Open Aider history' : 'Open in ' + name,
      providerIconName(providerId), async () => {
        if (terminal && currentConversation()?.id !== chat.id) {
          await mutate('selectConversation', { id: chat.id, markRead: true });
        }
        const result = await mutate('openOriginalConversation', { id: chat.id, providerId });
        if (result?.openedTerminalId) window.convokeWorkbench.showTerminal(chat.id, result.openedTerminalId);
      }));
    if (kind === 'aider-cli') continue;
    if (api?.syncNativeConversation) {
      entries.push(sidebarAction('Sync from ' + name, 'refresh',
        () => mutate('syncNativeConversation', { id: chat.id, providerId })));
      if (link.handedOff) entries.push(sidebarAction('Continue in Convoke from ' + name, 'chevron-right',
        () => mutate('syncNativeConversation', { id: chat.id, providerId, continueHere: true })));
    }
  }
  if (state.projects.length) {
    entries.push(element('div', 'menu-separator'), element('div', 'popover-title', 'Move to project'));
    entries.push(menuChoice('No Project', 'folder', () => report(moveChat(chat.id, null)), { checked: !chat.projectId }));
    for (const project of state.projects) entries.push(menuChoice(project.name, 'folder', () => report(moveChat(chat.id, project.id)), { checked: project.id === chat.projectId }));
  }
  showSidebarContext('chat:' + chat.id, trigger, entries, event);
}

function openProjectContext(project, trigger, event) {
  const entries = [element('div', 'popover-title', 'Project'),
    sidebarAction('New chat in project', 'plus', () => newChat(project.id)),
    sidebarAction(sidebarProjects.pinned.includes(project.id) ? 'Unpin project' : 'Pin project', 'pin',
      () => toggleProjectPinned(project.id))];
  if (window.convokeLiveRoom) entries.push(sidebarAction('Share live room…', 'agents',
    () => window.convokeLiveRoom.share({ type: 'project', id: project.id, title: project.name })));
  if (api?.renameProject) entries.push(sidebarAction('Rename project…', 'pencil', () => openRenameDialog(project.id, 'project')));
  if (project.folder) entries.push(sidebarAction('Copy folder path', 'copy', () => copyText(project.folder)));
  if (api?.deleteProject) entries.push(sidebarAction('Delete project…', 'trash', () => window.convokeLibrary.deleteProjectConfirmation(project.id)));
  showSidebarContext('project:' + project.id, trigger, entries, event);
}

function openAgentContext(id, label, trigger, event, chat = currentConversation(), tabChoices, tool = false) {
  if (chat) chat = state.conversations.find(item => item.id === chat.id) ?? chat;
  const tabs = window.convokeAgentTabs;
  const inConversation = async action => {
    if (chat?.id && chat.id !== state.activeConversationId && !await selectSidebarConversation(chat.id)) return;
    action();
  };
  const entries = [element('div', 'popover-title', label)];
  if (!tool) {
    entries.push(sidebarAction('Open chat', 'chat', () => chat ? selectChat(chat.id, id) : tabs.openAgent(id)));
    for (const position of ['left', 'middle', 'right']) {
      entries.push(sidebarAction('Dock ' + position, 'columns', () => inConversation(() => tabs.dockAgent(id, position))));
    }
    const worker = (chat?.settings ?? currentSettings()).workers?.find(item => item.id === id);
    if (worker) entries.push(sidebarAction('Edit sub-agent…', 'pencil', () => inConversation(() => openAgentDialog(worker))),
      sidebarAction('Remove sub-agent', 'trash', () => inConversation(() => report(removeAgent(id)))));
  }
  if (tabChoices) {
    if (!tool) entries.push(element('div', 'menu-separator'));
    for (const { label, disabled, run } of tabChoices) entries.push(sidebarAction(label, 'close', run, { disabled }));
  }
  showSidebarContext('agent:' + (chat?.id ?? '') + ':' + id, trigger, entries, event);
}

function sidebarStatus(chat) {
  return chatSidebarStatus(chat, state.pendingApprovals);
}

function sidebarAgents(chat) {
  const agents = new Map();
  const configured = new Map((chat.settings?.workers ?? []).map(worker => [worker.id, worker]));
  for (const run of chat.runs ?? []) {
    let dispatched;
    for (const agent of run.agents ?? []) {
      if (agent.role !== 'worker' || !agent.id || agent.id === 'main' || agent.id === 'lead') continue;
      if (!agent.text && !['running', 'completed', 'failed', 'waiting_for_input'].includes(agent.status)) {
        if (agent.status === 'queued' && run.status === 'running') continue;
        dispatched ??= new Set((run.events ?? []).filter(event => event.type === 'agent_assignment' ||
          event.type === 'provider_call_started').map(event => event.agentId));
        if (!dispatched.has(agent.id)) continue;
      }
      agents.set(agent.id, configured.get(agent.id)?.label || agent.label || agent.id);
    }
  }
  for (const lane of Array.isArray(chat.agentChats) ? chat.agentChats : Object.values(chat.agentChats ?? {})) {
    const id = lane.agentId ?? lane.id;
    if (!id || id === 'main' || id === 'lead' || lane.role === 'reviewer') continue;
    agents.set(id, lane.label || configured.get(id)?.label || agents.get(id) || id);
  }
  return [...agents].map(([id, label]) => [id, label, configured.has(id)]);
}

function syncSidebarSelection(conversationId, agentId) {
  const rows = byId('sidebar').querySelectorAll('.sidebar-row[data-chat-id]');
  if (window.convokeWebSidebar.isActive()) conversationId = null;
  const child = agentId && Array.from(rows).find(row => row.dataset.chatId === conversationId && row.dataset.agentId === agentId);
  const workers = child?.parentElement;
  if (workers?.hidden) setSidebarWorkersExpanded(conversationId, workers.previousElementSibling.firstElementChild, workers, true);
  for (const row of rows) {
    const active = child ? row === child : row.dataset.chatId === conversationId && !row.dataset.agentId;
    if (row.classList.contains('active') === active) continue;
    row.classList.toggle('active', active);
    const button = row.firstElementChild;
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

function setSidebarWorkersExpanded(id, button, workers, expanded) {
  if (expanded) collapsedChatWorkers.delete(id);
  else collapsedChatWorkers.add(id);
  button.setAttribute('aria-expanded', String(expanded));
  workers.hidden = !expanded;
}

function makeSidebarAgentRow(chat, [id, label, manual]) {
  const row = element('div', 'sidebar-row sidebar-agent-row');
  row.dataset.chatId = chat.id;
  row.dataset.agentId = id;
  const button = makeButton(label, 'row-main', null, () => report(selectChat(chat.id, id)));
  button.lastChild.className = 'row-label';
  if (manual) {
    const mark = element('span', 'manual-mark', 'manual');
    mark.title = 'You added this sub-agent';
    button.append(mark);
  }
  button.setAttribute('aria-label', label + (manual ? ', sub-agent you added, in ' : ', sub-agent in ') + (chat.title || 'New chat'));
  row.append(button);
  const actions = element('div', 'row-actions chat-row-actions');
  const context = makeButton('Sub-agent actions for ' + label, 'icon-button compact chat-row-menu', 'ellipsis',
    () => openAgentContext(id, label, context, undefined, chat), false);
  context.setAttribute('aria-expanded', 'false');
  actions.append(context);
  row.append(actions);
  row.addEventListener('contextmenu', event => {
    event.preventDefault();
    event.stopPropagation();
    openAgentContext(id, label, context, event, chat);
  });
  return row;
}

function makeChatRow(chat, agents = []) {
  const row = element('div', 'sidebar-row');
  row.draggable = true;
  row.dataset.chatId = chat.id;
  const title = chatDisplayTitle(chat);
  const workers = agents.length ? element('div', 'sidebar-agent-chats') : null;
  const button = makeButton(title, 'row-main', null, () => {
    if (workers && state.activeConversationId === chat.id && window.convokeAgentTabs.selectedAgent(chat.id) === 'main' &&
        !window.convokeSettings.isOpen() && !window.convokeWebSidebar.isActive()) {
      setSidebarWorkersExpanded(chat.id, button, workers, workers.hidden);
      if (chat.markedUnread || sidebarStatus(chat) === 'completed') report(selectSidebarConversation(chat.id));
      return;
    }
    report(selectChat(chat.id));
  });
  button.lastChild.className = 'row-label';
  row.append(button);
  const actions = element('div', 'row-actions chat-row-actions');
  const context = makeButton('Chat actions for ' + title, 'icon-button compact chat-row-menu', 'ellipsis', () => openContext(chat, context), false);
  context.setAttribute('aria-expanded', 'false');
  actions.append(context);
  const status = sidebarStatus(chat);
  if (status === 'running') {
    const spinner = statusTag(status);
    spinner.classList.add('chat-row-status');
    actions.append(spinner);
  } else if (status === 'waiting_for_input') {
    const badge = element('span', 'chat-needs-you chat-row-status', 'Needs you');
    badge.title = turnStatuses[status];
    actions.append(badge);
  } else if (status) {
    const dot = element('span', 'chat-status-dot ' + status);
    dot.classList.add('chat-row-status');
    dot.setAttribute('role', 'img');
    dot.setAttribute('aria-label', status === 'unread' ? 'Unread' : turnStatuses[status]);
    dot.title = status === 'unread' ? 'Unread' : turnStatuses[status];
    actions.append(dot);
  }
  row.append(actions);
  row.addEventListener('contextmenu', event => {
    event.preventDefault();
    event.stopPropagation();
    openContext(chat, context, event);
  });
  row.addEventListener('dragstart', event => {
    draggedChat = chat.id;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(dragType, chat.id);
    row.classList.add('dragging');
    closeChatContext();
  });
  row.addEventListener('dragend', () => {
    draggedChat = '';
    row.classList.remove('dragging');
    document.querySelectorAll('.drop-target').forEach(node => node.classList.remove('drop-target'));
  });
  if (!workers) return row;
  const group = element('div', 'sidebar-chat-group');
  workers.id = 'sidebar-workers-' + chat.id;
  workers.setAttribute('role', 'group');
  workers.setAttribute('aria-label', 'Sub-agent chats in ' + title);
  button.setAttribute('aria-controls', workers.id);
  setSidebarWorkersExpanded(chat.id, button, workers, !collapsedChatWorkers.has(chat.id));
  workers.append(...agents.map(agent => makeSidebarAgentRow(chat, agent)));
  group.append(row, workers);
  return group;
}

function configureChatDrop(node, projectId) {
  node.ondragover = event => {
    if (!draggedChat || !Array.from(event.dataTransfer.types).includes(dragType)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    node.classList.add('drop-target');
  };
  node.ondragleave = event => {
    if (!node.contains(event.relatedTarget)) node.classList.remove('drop-target');
  };
  node.ondrop = event => {
    if (!draggedChat || !Array.from(event.dataTransfer.types).includes(dragType)) return;
    event.preventDefault();
    event.stopPropagation();
    node.classList.remove('drop-target');
    const chatId = event.dataTransfer.getData(dragType);
    if (chatId === draggedChat) report(moveChat(chatId, projectId));
  };
}

function loadSidebarProjects() {
  try {
    const saved = JSON.parse(localStorage.getItem('convoke.sidebar-projects'));
    const ids = items => Array.isArray(items) ? [...new Set(items.filter(id => typeof id === 'string'))] : [];
    return { order: ids(saved?.order), pinned: ids(saved?.pinned) };
  } catch {
    return { order: [], pinned: [] };
  }
}

function saveSidebarProjects(next) {
  sidebarProjects = next;
  try { localStorage.setItem('convoke.sidebar-projects', JSON.stringify(next)); } catch {}
}

function orderedSidebarProjects() {
  const positions = new Map(sidebarProjects.order.map((id, index) => [id, index]));
  return [...state.projects].sort((a, b) => (positions.get(a.id) ?? positions.size) - (positions.get(b.id) ?? positions.size));
}

function toggleProjectPinned(id) {
  const pinned = new Set(sidebarProjects.pinned);
  if (!pinned.delete(id)) pinned.add(id);
  saveSidebarProjects({ ...sidebarProjects, pinned: [...pinned] });
  render();
  const button = [...byId('sidebar').querySelectorAll('button[data-project-id]')]
    .find(item => item.dataset.projectId === id);
  button?.focus();
}

function clearProjectDropTarget() {
  projectDropTarget?.classList.remove('project-drop-before', 'project-drop-after');
  projectDropTarget = null;
}

function configureProjectDrag(row, group, id, pinned) {
  row.draggable = true;
  row.addEventListener('dragstart', event => {
    draggedProject = { id, pinned };
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(projectDragType, id);
    row.classList.add('dragging');
    closeChatContext();
  });
  row.addEventListener('dragend', () => {
    row.classList.remove('dragging');
    if (draggedProject?.id !== id) return;
    draggedProject = null;
    clearProjectDropTarget();
    render();
  });
  const canDrop = event => draggedProject && draggedProject.id !== id && draggedProject.pinned === pinned &&
    Array.from(event.dataTransfer.types).includes(projectDragType);
  const isAfter = event => {
    const bounds = row.getBoundingClientRect();
    return event.clientY > bounds.top + bounds.height / 2;
  };
  group.addEventListener('dragover', event => {
    if (!canDrop(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (projectDropTarget !== group) clearProjectDropTarget();
    projectDropTarget = group;
    const after = isAfter(event);
    group.classList.toggle('project-drop-before', !after);
    group.classList.toggle('project-drop-after', after);
  });
  group.addEventListener('dragleave', event => {
    if (projectDropTarget === group && !group.contains(event.relatedTarget)) clearProjectDropTarget();
  });
  group.addEventListener('drop', event => {
    if (!canDrop(event) || event.dataTransfer.getData(projectDragType) !== draggedProject.id) return;
    event.preventDefault();
    const draggedId = draggedProject.id;
    const order = orderedSidebarProjects().map(project => project.id).filter(projectId => projectId !== draggedId);
    const target = order.indexOf(id);
    if (target !== -1 && state.projects.some(project => project.id === draggedId)) {
      order.splice(target + Number(isAfter(event)), 0, draggedId);
      saveSidebarProjects({ ...sidebarProjects, order });
    }
    draggedProject = null;
    clearProjectDropTarget();
    render();
  });
}

function projectIsExpanded(id) {
  return projectExpansion.get(id) !== false;
}

function sortSidebarChats(chats) {
  const recency = chat => new Date(chat.sidebarUpdatedAt ?? chat.updatedAt ?? chat.createdAt).valueOf() || 0;
  return chats.sort((a, b) => recency(b) - recency(a));
}

function revealSidebarChat(id) {
  const chat = state.conversations.find(candidate => candidate.id === id);
  if (!chat?.projectId || chat.archived || chat.pinned || !projectIsExpanded(chat.projectId)) return;
  const chats = sortSidebarChats(state.conversations.filter(candidate =>
    candidate.projectId === chat.projectId && !candidate.archived && !candidate.pinned));
  const index = chats.indexOf(chat);
  const shown = projectChatLimits.get(chat.projectId) ?? projectChatPageSize;
  if (index >= shown) projectChatLimits.set(chat.projectId, Math.ceil((index + 1) / projectChatPageSize) * projectChatPageSize);
}

const chatFilter = byId('chat-filter');
const toggleChatFilter = byId('toggle-chat-filter');

function updateChatFilter() {
  renderChatNavigation(currentConversation(), currentProject());
  byId('sidebar').querySelector('.sidebar-scroll').scrollTop = 0;
}

function showChatFilter(open) {
  chatFilter.hidden = !open;
  toggleChatFilter.setAttribute('aria-expanded', String(open));
  toggleChatFilter.querySelector('use').setAttribute('href', open ? '#i-close' : '#i-search');
  toggleChatFilter.title = open ? 'Close chat search' : 'Search by chat name';
  toggleChatFilter.setAttribute('aria-label', toggleChatFilter.title);
  if (open) chatFilter.focus();
  else if (chatFilter.value) {
    chatFilter.value = '';
    chatFilter.dispatchEvent(new Event('input'));
  }
}

toggleChatFilter.addEventListener('click', () => showChatFilter(chatFilter.hidden));
chatFilter.addEventListener('input', updateChatFilter);
chatFilter.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    showChatFilter(false);
    toggleChatFilter.focus();
  } else if (event.key === 'Enter' && chatFilter.value.trim()) {
    event.preventDefault();
    byId('sidebar').querySelector('.sidebar-scroll section:not([hidden], .source-filtered) .row-main')?.click();
  }
});

function renderSidebar(agentsByChat, query) {
  const projectList = byId('project-list');
  const chatList = byId('chat-list');
  const sorted = sortSidebarChats(state.conversations.filter(chat => !chat.archived));
  byId('projects-section').hidden = Boolean(query);
  if (query) {
    // Search the full directory, even when a project's rows are collapsed or paginated.
    closeChatContext();
    byId('pinned-section').hidden = true;
    byId('pinned-list').replaceChildren();
    projectList.replaceChildren();
    const matches = sorted.filter(chat => chatDisplayTitle(chat).toLowerCase().includes(query));
    const projects = new Map(state.projects.map(project => [project.id, project.name]));
    const rows = matches.map(chat => {
      const row = makeChatRow(chat);
      row.draggable = false;
      const project = projects.get(chat.projectId);
      if (project) row.querySelector('.row-main').title = project + ' / ' + chatDisplayTitle(chat);
      return row;
    });
    chatList.replaceChildren(...(rows.length ? rows : [element('p', 'list-empty', 'No matching chats.')]));
    return;
  }
  const pinned = sorted.filter(chat => chat.pinned);
  const unpinned = sorted.filter(chat => !chat.pinned);
  const loose = unpinned.filter(chat => !chat.projectId || !state.projects.some(project => project.id === chat.projectId));
  const makeRow = chat => makeChatRow(chat, agentsByChat?.get(chat.id));
  const pinnedIds = new Set(sidebarProjects.pinned);
  const pinnedProjectRows = [];
  const projectRows = [];
  for (const project of orderedSidebarProjects()) {
    const pinnedProject = pinnedIds.has(project.id);
    const group = element('div', 'sidebar-project-group');
    const row = element('div', 'sidebar-row');
    const expanded = projectIsExpanded(project.id);
    const button = makeButton(project.name, 'row-main', expanded ? 'chevron-down' : 'chevron-right', () => {
      if (expanded) projectChatLimits.delete(project.id);
      projectExpansion.set(project.id, !expanded);
      render();
      const groupButton = [...projectList.querySelectorAll('[data-project-id]')].find(candidate => candidate.dataset.projectId === project.id);
      groupButton?.focus();
    }, false);
    button.firstChild.setAttribute('class', 'project-chevron');
    button.setAttribute('aria-expanded', String(expanded));
    button.dataset.projectId = project.id;
    if (project.folder) button.title = project.folder;
    button.append(icon('folder'), element('span', 'row-label', project.name));
    if (pinnedProject) {
      button.append(icon('pin', 'project-pin'));
      button.setAttribute('aria-label', project.name + ', pinned project');
    }
    const actions = element('div', 'row-actions');
    const context = makeButton('Project actions for ' + project.name, 'icon-button compact', 'ellipsis', () => openProjectContext(project, context), false);
    context.setAttribute('aria-expanded', 'false');
    actions.append(makeButton('New chat in ' + project.name, 'icon-button compact', 'plus', () => report(newChat(project.id)), false), context);
    row.append(button, actions);
    row.addEventListener('contextmenu', event => {
      event.preventDefault();
      event.stopPropagation();
      openProjectContext(project, context, event);
    });
    group.append(row);
    configureChatDrop(group, project.id);
    configureProjectDrag(row, group, project.id, pinnedProject);
    if (expanded) {
      const chats = element('div', 'project-chats');
      const associated = unpinned.filter(chat => chat.projectId === project.id);
      const shown = projectChatLimits.get(project.id) ?? projectChatPageSize;
      chats.append(...(associated.length ? associated.slice(0, shown).map(makeRow) : [element('p', 'list-empty', 'No chats yet')]));
      if (associated.length > shown) {
        const more = makeButton('Show more', 'project-show-more', 'chevron-down', event => {
          projectChatLimits.set(project.id, shown + projectChatPageSize);
          render();
          if (event.detail === 0) {
            const firstNew = [...projectList.querySelectorAll('.sidebar-row[data-chat-id]')]
              .find(item => item.dataset.chatId === associated[shown].id && !item.dataset.agentId);
            firstNew?.querySelector('.row-main')?.focus();
          }
        });
        more.setAttribute('aria-label', `Show more conversations in ${project.name}`);
        chats.append(more);
      }
      group.append(chats);
    }
    (pinnedProject ? pinnedProjectRows : projectRows).push(group);
  }
  closeChatContext();
  byId('pinned-section').hidden = !pinned.length;
  byId('pinned-list').replaceChildren(...pinned.map(makeRow));
  if (!state.projects.length) projectRows.push(element('p', 'list-empty', 'No projects yet'));
  projectList.replaceChildren(...pinnedProjectRows, ...projectRows);
  chatList.replaceChildren(...(loose.length ? loose.map(makeRow) : [element('p', 'list-empty', 'No chats yet')]));
  configureChatDrop(chatList, null);
}

async function newChat(projectId = null) {
  if (!started) return;
  if (!chatFilter.hidden) showChatFilter(false);
  closeWebChat();
  window.convokeSettings.close();
  window.convokeWorkbench.showChats?.();
  showError('');
  closeMenu();
  closeChatContext();
  const previous = currentConversation()?.settings;
  if (previous) draftSettings = { ...defaultSettings(), lead: previous.lead, autoDelegate: previous.autoDelegate !== false };
  draftProject = projectId;
  if (projectId) projectExpansion.set(projectId, true);
  if (state.activeConversationId === null) render();
  else await mutate('selectConversation', { id: null });
  if (window.matchMedia('(max-width: 720px)').matches) setSidebar(false);
  prompt.focus();
}

async function selectSidebarConversation(id) {
  window.convokeSettings.close();
  if (!started) return false;
  const chat = state.conversations.find(candidate => candidate.id === id);
  if (!chat) return false;
  closeWebChat();
  if (chat.projectId) projectExpansion.set(chat.projectId, true);
  if (state.activeConversationId !== id || chat.markedUnread || sidebarStatus(chat) === 'completed') {
    // The conversations are already loaded. Keep older in-flight updates from
    // switching the user back while the main process records the selection.
    const choice = { id, previous: state.activeConversationId };
    sidebarSelection = choice;
    const selected = mutate('selectConversation', { id, markRead: true });
    if (choice.previous !== id) displaySnapshot({ ...state, activeConversationId: id });
    report(selected.catch(error => {
      if (sidebarSelection !== choice) return;
      displaySnapshot({ ...state, activeConversationId: choice.previous });
      throw error;
    }).finally(() => {
      if (sidebarSelection === choice) sidebarSelection = null;
    }));
  }
  return state.activeConversationId === id;
}

async function selectChat(id, agentId = 'main') {
  if (!await selectSidebarConversation(id)) return;
  if (!chatFilter.hidden) {
    revealSidebarChat(id);
    showChatFilter(false);
  }
  window.convokeAgentTabs.openAgent(agentId);
  if (window.matchMedia('(max-width: 720px)').matches) setSidebar(false);
}

async function openQuestion({ id, agentId = 'main', questionAgentId }) {
  revealSidebarChat(id);
  const chat = state.conversations.find(chat => chat.id === id);
  const lanes = Array.isArray(chat?.agentChats) ? chat.agentChats : Object.values(chat?.agentChats ?? {});
  const askingLane = questionAgentId && lanes.find(lane => (lane.agentId ?? lane.id) === questionAgentId);
  const routedAgent = questionAgentId && !window.convokeAgentQuestion.questionForLane(askingLane) ? questionAgentId : agentId;
  await selectChat(id, routedAgent);
  if (state.activeConversationId !== id) return;
  if (window.convokeAgentTabs.selectedAgent(id) !== routedAgent) window.convokeAgentTabs.openAgent(agentId);
  const tab = byId('chat-tab-' + encodeURIComponent(window.convokeAgentTabs.selectedAgent(id)));
  const panel = tab?.getAttribute('aria-controls');
  byId(panel)?.querySelector('.agent-question')?.focus();
}

async function moveChat(id, projectId) {
  closeChatContext();
  const chat = state.conversations.find(candidate => candidate.id === id);
  if (!chat || (chat.projectId ?? null) === projectId) return;
  if (projectId) projectExpansion.set(projectId, true);
  await mutate('moveConversation', { id, projectId });
}

async function changeProject(id) {
  closeMenu(true);
  const chat = currentConversation();
  if (chat) await moveChat(chat.id, id);
  else {
    draftProject = id;
    render();
  }
}

function openProjectDialog() {
  closeMenu();
  closeChatContext();
  byId('project-form').reset();
  byId('project-error').hidden = true;
  projectFolder = '';
  byId('project-folder-field').hidden = typeof api?.chooseFolder !== 'function';
  byId('project-dialog').showModal();
  byId('project-name').focus();
}

async function submitProject(event) {
  event.preventDefault();
  if (projectPending) return;
  const name = byId('project-name').value.trim();
  if (!name) return;
  const button = event.submitter ?? byId('project-form').querySelector('[type=submit]');
  const projectsBefore = new Set(state.projects.map(project => project.id));
  const assignToDraft = state.activeConversationId === null;
  projectPending = true;
  button.disabled = true;
  byId('project-error').hidden = true;
  try {
    const result = await mutate('createProject', { name, folder: projectFolder || undefined });
    const created = result?.projects?.find(project => !projectsBefore.has(project.id) && project.name === name) ?? state.projects.find(project => !projectsBefore.has(project.id) && project.name === name);
    if (created && assignToDraft && state.activeConversationId === null) await changeProject(created.id);
    byId('project-dialog').close();
    prompt.focus();
  } catch (error) {
    const target = byId('project-error');
    target.textContent = errorMessage(error);
    target.hidden = false;
  } finally {
    button.disabled = false;
    projectPending = false;
  }
}

function openRenameDialog(id, kind = 'chat') {
  closeChatContext();
  const project = kind === 'project';
  const item = (project ? state.projects : state.conversations).find(candidate => candidate.id === id);
  if (!item || !(project ? api?.renameProject : api?.renameConversation)) return;
  renameTarget = { id, kind };
  byId('rename-dialog-title').textContent = project ? 'Rename project' : 'Rename chat';
  byId('rename-name-label').textContent = project ? 'Project name' : 'Chat name';
  const input = byId('chat-name');
  input.value = (project ? item.name : item.title) || '';
  byId('rename-error').hidden = true;
  byId('rename-dialog').showModal();
  input.select();
}

async function submitRename(event) {
  event.preventDefault();
  if (renamePending || !renameTarget) return;
  const title = byId('chat-name').value.trim();
  if (!title) return;
  const { id, kind } = renameTarget;
  if (kind === 'project') {
    renameTarget = null;
    byId('rename-dialog').close();
    await mutate('renameProject', { id, name: title });
    return;
  }
  const button = event.submitter ?? byId('rename-form').querySelector('[type=submit]');
  renamePending = true;
  button.disabled = true;
  try {
    await mutate('renameConversation', { id, title });
    byId('rename-dialog').close();
  } catch (error) {
    const target = byId('rename-error');
    target.textContent = errorMessage(error);
    target.hidden = false;
  } finally {
    button.disabled = false;
    renamePending = false;
  }
}

function renderAgentModelButton() {
  const selection = agentSelection;
  renderSpeedControl(byId('worker-speed'), selection, next => { agentSelection = next; renderAgentModelButton(); });
  renderSelectionLabel(byId('agent-model-label'), selection, 'Choose model');
  byId('agent-model-indicator').firstElementChild.setAttribute('href', '#i-' + providerIconName(selection?.provider));
}

function agentModelMenuOptions() {
  return {
    providers: state.providers,
    selection: agentSelection,
    onFindLocal: () => setAgentModelMenu(false, true),
    onSelect(selection) {
      agentSelection = selection;
      renderAgentModelButton();
      setAgentModelMenu(false, true);
    },
  };
}

function warmAgentModelMenu() {
  const dialog = byId('agent-dialog');
  const host = byId('agent-model-menu');
  warmMenu(host, deadline => !dialog.open || window.convokePickers.prepare(host, agentModelMenuOptions(), deadline));
}

function setAgentModelMenu(open, focusButton = false) {
  const host = byId('agent-model-menu');
  const button = byId('agent-model-button');
  const opening = open && host.hidden;
  button.setAttribute('aria-expanded', String(open));
  host.hidden = !open;
  if (open) {
    stopWarmingMenu(host);
    window.convokePickers.render(host, agentModelMenuOptions(), { opening });
  } else if (byId('agent-dialog').open) {
    warmAgentModelMenu();
  } else {
    stopWarmingMenu(host);
    window.convokePickers.cancelPreparation(host);
  }
  if (focusButton) button.focus();
}

function openAgentDialog(agent = null) {
  closeMenu();
  editingAgent = agent?.id ?? null;
  agentSelection = agent
    ? resolveSavedModel({ provider: agent.provider, model: agent.model, reasoningMode: agent.reasoningMode, serviceTier: agent.serviceTier })
    : resolvedLead();
  byId('agent-dialog-title').textContent = agent ? 'Edit sub-agent' : 'Add sub-agent';
  byId('save-agent').textContent = agent ? 'Save agent' : 'Add agent';
  byId('agent-label').value = agent?.label ?? '';
  renderAgentModelButton();
  setAgentModelMenu(false);
  byId('agent-instructions').value = agent?.instructions ?? '';
  byId('agent-error').hidden = true;
  byId('remove-agent').hidden = !agent;
  byId('agent-dialog').showModal();
  byId('agent-label').focus();
  warmAgentModelMenu();
}

function removeAgent(id) {
  return updateSettings({ workers: (currentSettings().workers ?? []).filter(worker => worker.id !== id) });
}

async function submitAgent(event) {
  event.preventDefault();
  const label = byId('agent-label').value.trim();
  if (!label) return;
  const id = editingAgent ?? crypto.randomUUID();
  if (!agentSelection?.model) {
    const target = byId('agent-error');
    target.textContent = 'Choose a model for this sub-agent.';
    target.hidden = false;
    setAgentModelMenu(true);
    return;
  }
  const worker = { ...agentSelection, id, label, instructions: byId('agent-instructions').value.trim() };
  const settings = currentSettings();
  const workers = settings.workers ?? [];
  const nextWorkers = editingAgent ? workers.map(agent => agent.id === editingAgent ? worker : agent) : [...workers, worker];
  const button = byId('save-agent');
  if (button.disabled) return;
  button.disabled = true;
  try {
    await updateSettings({ workers: nextWorkers });
    byId('agent-dialog').close();
  } catch (error) {
    const target = byId('agent-error');
    target.textContent = errorMessage(error);
    target.hidden = false;
  } finally {
    button.disabled = false;
  }
}

function renderLeadModelControl(lead) {
  const modelName = [modelLabel(lead), reasoningLabel(lead)].filter(Boolean).join(' · ');
  renderSelectionLabel(byId('composer-model'), lead, 'Choose model');
  renderSpeedControl(byId('composer-speed'), lead, next => report(updateSettings({ lead: next })));
  byId('model-picker').title = lead ? providerName(lead.provider) + ' · ' + modelName : 'Choose lead model';
  byId('composer-provider-icon').setAttribute('class', 'provider-' + (lead?.provider ?? ''));
  byId('composer-provider-icon').firstElementChild.setAttribute('href', '#i-' + providerIconName(lead?.provider));
}

function renderContextMeter(chat) {
  const meter = byId('context-meter');
  const shown = describeContext(contextUsage(chat, (provider, model) =>
    modelOptions(provider).find(item => item.id === model)?.contextWindow));
  meter.hidden = !shown;
  if (!shown) return;
  // Clicking keeps the full figures on screen.
  const detailed = localStorage.getItem('convoke.contextDetail') === '1';
  const text = detailed ? shown.detail : shown.label;
  if (meter.title === shown.title && byId('context-meter-value').textContent === text) return;
  meter.setAttribute('aria-pressed', String(detailed));
  meter.title = shown.title;
  meter.setAttribute('aria-label', shown.title);
  meter.classList.toggle('high', shown.high);
  meter.style.setProperty('--used', shown.percent + '%');
  byId('context-meter-value').textContent = text;
}

byId('context-meter').addEventListener('click', () => {
  localStorage.setItem('convoke.contextDetail', localStorage.getItem('convoke.contextDetail') === '1' ? '0' : '1');
  renderContextMeter(currentConversation());
});

window.convokeLinks.highlight(prompt);

function renderComposer() {
  const project = currentProject();
  const settings = currentSettings();
  byId('composer-project').textContent = project?.name || 'No Project';
  byId('project-picker').title = project?.folder || project?.name || 'Choose project';
  renderLeadModelControl(resolvedLead(settings));
  byId('add-agent').setAttribute('aria-label', 'Add sub-agent');
  byId('add-agent').title = 'Add sub-agent';
  adjustPrompt();
  leadSlash?.refresh();

  if (currentMenu === 'project') renderProjectMenu();
  if (started) {
    warmMenu(modelMenu, deadline => window.convokePickers.prepare(modelMenu, leadModelMenuOptions(), deadline));
    if (state.projects.length <= 24) warmMenu(projectMenu, () => {
      if (state.projects.length <= 24) renderProjectMenu();
    });
  }
}

function leadSteering(chat) {
  return window.convokeFollowUpQueue.timelineSteers(chat, [...optimisticLeadSteers.values()].filter(entry => entry.chatId === chat?.id));
}

function refreshLeadQueue(steering) {
  const chat = currentConversation();
  if (!chat?.queuedMessages?.length) leadFollowUpReason = undefined;
  // Queue-only actions don't need a timeline index for the entire chat.
  const pending = steering?.pending ?? window.convokeFollowUpQueue.pendingIds(chat, optimisticLeadSteers);
  leadQueue.render(window.convokeFollowUpQueue.visibleMessages(chat?.id ?? null, chat, pending), chat?.queuePaused, leadFollowUpReason, {
    canSteer: !chat?.archived && !chat?.queuePaused && Boolean(activeRun()),
    editingId: leadQueueEdit?.messageId,
  });
}

function paintLeadFollowUps(chat = currentConversation()) {
  const steering = leadSteering(chat);
  refreshLeadQueue(steering);
  const optimistic = window.convokeFollowUpQueue.pendingComposerMessages(chat, pendingSends.get(chat?.id ?? null));
  const answer = optimisticLeadAnswers.get(chat?.id);
  const optimisticAnswer = answer && !chat?.messages?.some(message => message.id === answer.id) ? answer : null;
  app.classList.toggle('empty-chat', !hasPendingCodexHistory(chat) && !(chat?.messages?.length || optimistic.length || optimisticAnswer));
  renderTranscript(chat, steering, optimistic, optimisticAnswer);
}

async function submitLeadAnswer(id, { attachments = [], ...payload }) {
  const chat = currentConversation();
  if (chat?.id !== id || !id || chat.archived || hasPendingCodexHistory(chat)) return;
  const run = chat.runs?.at(-1);
  const entry = { id: crypto.randomUUID(), chatId: id, text: payload.text, attachments, attachmentCount: attachments.length };
  const steering = run?.id === payload.runId && run.status === 'running';
  if (steering) optimisticLeadSteers.set(entry.id, entry);
  else optimisticLeadAnswers.set(id, entry);
  showError('');
  paintLeadFollowUps(chat);
  historyPager.jumpToBottom();
  try {
    if (attachments.length) {
      return await mutate('sendMessage', { id, text: payload.text, reply: payload,
        attachmentIds: attachments.map(file => file.id), clientMessageId: entry.id });
    }
    return await api.answerQuestion({ id, ...payload, clientMessageId: entry.id });
  } finally {
    if (steering) optimisticLeadSteers.delete(entry.id);
    else if (optimisticLeadAnswers.get(id) === entry) optimisticLeadAnswers.delete(id);
    if (state.activeConversationId === id) paintLeadFollowUps();
  }
}

function restoreLeadDraft(edit, focus) {
  if (leadQueueEdit !== edit) return;
  leadQueueEdit = undefined;
  window.convokeDictation.cancel(edit.dictationKey);
  prompt.value = edit.draft;
  prompt.setSelectionRange(...edit.selection);
  leadHistory.reset();
  leadSlash.dismiss();
  dictation?.refresh();
  adjustPrompt();
  refreshLeadQueue();
  if (focus) prompt.focus();
}

async function beginLeadQueueEdit(message) {
  const chat = currentConversation();
  if (!chat || chat.archived || leadAnswerComposer.active || leadQueueEdit || sending || transcribingToSend || leadAttachments?.busy) return;
  leadHistory.reset();
  leadSlash.dismiss();
  const edit = leadQueueEdit = {
    id: chat.id, messageId: message.id, hasAttachments: Boolean(message.attachments?.length),
    dictationKey: JSON.stringify([chat.id, null, 'queue', message.id]),
    draft: prompt.value, selection: [prompt.selectionStart, prompt.selectionEnd, prompt.selectionDirection], pending: 'starting',
  };
  dictation?.refresh();
  adjustPrompt();
  refreshLeadQueue();
  try {
    await mutate('beginQueuedMessageEdit', { id: edit.id, messageId: edit.messageId });
    if (leadQueueEdit !== edit) {
      await mutate('cancelQueuedMessageEdit', { id: edit.id, messageId: edit.messageId });
      return;
    }
    const current = state.conversations.find(item => item.id === edit.id)?.queuedMessages?.find(item => item.id === edit.messageId);
    edit.pending = null;
    prompt.value = current?.text ?? message.text ?? '';
    prompt.setSelectionRange(prompt.value.length, prompt.value.length);
    adjustPrompt();
    prompt.focus();
  } catch (error) {
    if (leadQueueEdit !== edit) return;
    restoreLeadDraft(edit, false);
    throw error;
  }
}

async function cancelLeadQueueEdit(focus = true) {
  const edit = leadQueueEdit;
  if (!edit || focus && edit.pending) return;
  restoreLeadDraft(edit, focus);
  if (!edit.pending) await mutate('cancelQueuedMessageEdit', { id: edit.id, messageId: edit.messageId });
}

async function saveLeadQueueEdit(edit) {
  if (edit.pending || transcribingToSend || dictation?.state === 'requesting') return;
  if (dictation?.busy) {
    transcribingToSend = true;
    adjustPrompt();
    try { await dictation.finish(); }
    catch { return; } // Dictation reports errors in the editor.
    finally {
      transcribingToSend = false;
      adjustPrompt();
    }
    if (leadQueueEdit !== edit) return;
  }
  const text = prompt.value.trim();
  if (!text && !edit.hasAttachments) return;
  edit.pending = 'saving';
  adjustPrompt();
  showError('');
  try {
    await mutate('editQueuedMessage', { id: edit.id, messageId: edit.messageId, text });
    restoreLeadDraft(edit, true);
  } catch (error) {
    if (leadQueueEdit !== edit) {
      await mutate('cancelQueuedMessageEdit', { id: edit.id, messageId: edit.messageId }).catch(() => {});
      return;
    }
    edit.pending = null;
    adjustPrompt();
    throw error;
  }
}

async function steerLeadQueueMessage(messageId) {
  const chat = currentConversation();
  const id = chat?.id;
  const entry = chat?.queuedMessages?.find(item => item.id === messageId);
  if (entry) {
    optimisticLeadSteers.set(messageId, { ...entry, chatId: id, fromQueue: true });
    paintLeadFollowUps(chat);
    historyPager.jumpToBottom();
  }
  try {
    const { followUpResult } = await mutate('steerQueuedMessage', { id, messageId });
    if (currentConversation()?.id === id) leadFollowUpReason = followUpResult?.reason;
  } finally {
    optimisticLeadSteers.delete(messageId);
    if (currentConversation()?.id === id) paintLeadFollowUps();
  }
}

function assignPendingLeadChat(group, id) {
  if (group.id || !id) return;
  pendingSends.delete(null);
  group.id = id;
  pendingSends.set(id, group);
  window.convokeFollowUpQueue.moveStagedMessages(null, id);
  const active = (state.activeConversationId ?? null) === null;
  const text = active ? prompt.value : promptDrafts.get(null);
  if (text) {
    saveLeadDraft(id, text);
    promptSelections.set(id, active ? [prompt.selectionStart, prompt.selectionEnd, prompt.selectionDirection] : promptSelections.get(null));
  }
  if (active) prompt.value = '';
  saveLeadDraft(null, '');
  promptSelections.delete(null);
  leadAttachments?.moveDraft(leadAttachmentKey(null), leadAttachmentKey(id));
}

async function sendMessage(followUpMode = followUpBehavior, queueRequest) {
  const other = leadAnswerComposer.active;
  if (other && !queueRequest) return leadAnswerComposer.submit();
  if (hasPendingCodexHistory(currentConversation())) return;
  if (leadQueueEdit) return saveLeadQueueEdit(leadQueueEdit);
  if (!started || currentConversation()?.archived || transcribingToSend || leadAttachments?.busy || dictation?.state === 'requesting') return;
  const draftKey = currentConversation()?.id ?? null;
  if (dictation?.busy) {
    transcribingToSend = true;
    adjustPrompt();
    try {
      await dictation.finish({ append: followUpMode === 'queue' && Boolean(queueRequest || activeRun() || sending) });
    } catch {
      // Dictation reports errors to the chat that owns the recording.
      return;
    } finally {
      transcribingToSend = false;
      adjustPrompt();
    }
    if ((currentConversation()?.id ?? null) !== draftKey) return;
  }
  const text = prompt.value.trim();
  const attachments = leadAttachments?.visible() ?? [];
  const attachmentIds = attachments.map(file => file.id);
  if (!text && !attachmentIds.length) return;
  const settings = currentSettings();
  const lead = resolvedLead(settings);
  const leadProvider = provider(lead?.provider);
  const missingCodexCatalog = lead?.provider === 'codex' && !leadProvider?.models?.length;
  const canSend = canRecheckNativeSignIn(leadProvider) || (providerReady(leadProvider) && !missingCodexCatalog);
  const running = Boolean(queueRequest || activeRun() || sending);
  if (!running && (!lead || !canSend)) {
    const codexProblem = lead?.provider === 'codex' && (leadProvider?.status === 'checking' ? 'Convoke is still checking Codex models.'
      : leadProvider?.message || 'Could not load the Codex model list. Refresh providers and try again.');
    const connectionProblem = lead?.provider?.startsWith('connection-') && (
      leadProvider?.message || (state.providerDiscoveryPending ? 'Convoke is still loading saved connections. Try again in a moment.'
        : 'This chat’s saved connection is missing. Select the model under a connected provider to restore it.'));
    showError(codexProblem || connectionProblem || (lead ? providerName(lead.provider) + ' is unavailable. Check the provider status or choose another lead.'
      : 'Connect a provider, then choose a lead model.'));
    if (currentMenu !== 'model') openMenu('model');
    return;
  }

  const originalDraft = prompt.value;
  const originalProject = currentProjectId();
  const reply = queueRequest || (!sending ? window.convokeAgentQuestion.composerReply(currentConversation(), text) : undefined);
  if (reply && !queueRequest) followUpMode = 'steer';
  const queueing = running && followUpMode === 'queue';
  const followUpRunId = activeRun()?.id;
  const clientMessageId = crypto.randomUUID();
  let group = pendingSends.get(draftKey);
  if (!group) {
    const title = !running && window.convokeChatTitle.titleIsUnset(currentConversation()) ?
      window.convokeChatTitle.firstMessageTitle(text, attachments) : '';
    group = { id: draftKey, entries: new Map(), title, firstMessageId: clientMessageId };
    pendingSends.set(draftKey, group);
  }
  if (!other) promptDrafts.delete(draftKey);
  let unstage;
  sending = true;
  adjustPrompt();
  showError('');
  closeMenu();
  let finishAttachments;
  try {
    finishAttachments = leadAttachments?.beginSend(attachmentIds);
    leadHistory.reset();
    prompt.value = '';
    adjustPrompt();
    const workers = (settings.workers ?? []).map(worker => resolveSavedModel(worker) ?? worker);
    const deliveryStatus = queueing ? null : running ? 'Steering…' : 'Sending…';
    const after = currentConversation()?.messages?.at(-1)?.id;
    const operation = window.convokeFollowUpQueue.enqueueComposerSend(group, { id: clientMessageId, text, attachments, deliveryStatus, after },
      async () => {
        if (group.creationError) throw group.creationError;
        try {
          const result = await mutate('sendMessage', { id: group.id, projectId: originalProject, text, reply, attachmentIds, lead, workers,
            autoDelegate: settings.autoDelegate !== false, followUpMode, followUpRunId, clientMessageId, composerDraft: other ? undefined : originalDraft });
          assignPendingLeadChat(group, result.conversationId);
          return result;
        } catch (error) {
          if (group.id === null) group.creationError = error;
          throw error;
        }
      });
    if (queueing) {
      unstage = window.convokeFollowUpQueue.stage(draftKey, clientMessageId, text, attachmentIds.length, currentConversation());
      refreshLeadQueue();
    } else {
      if (!running && group.title) renderChatNavigation(currentConversation(), currentProject());
      paintLeadFollowUps();
    }
    historyPager.jumpToBottom();
    const { followUpResult } = await operation;
    finishAttachments?.(true);
    if ((state.activeConversationId ?? null) === group.id) {
      leadFollowUpReason = followUpResult?.reason;
      if (!queueing) refreshLeadQueue();
    }
  } catch (error) {
    finishAttachments?.(false, other ? undefined : leadAttachmentKey(group.id));
    const sameDraft = (state.activeConversationId ?? null) === group.id;
    if (originalDraft) {
      const current = sameDraft ? prompt.value : promptDrafts.get(group.id);
      const restored = current ? current + '\n\n' + originalDraft : originalDraft;
      if (!other || !sameDraft || !leadAnswerComposer.active) saveLeadDraft(group.id, restored);
      if (sameDraft) prompt.value = restored;
    }
    if (sameDraft) showError(errorMessage(error));
    else deferredSendErrors.set(group.id, errorMessage(error));
  } finally {
    unstage?.();
    if (!group.entries.size) {
      pendingSends.delete(group.id);
      saveLeadDraft(group.id, promptDrafts.get(group.id) ?? '');
      if (group.title) renderChatNavigation(currentConversation(), currentProject());
    }
    if ((state.activeConversationId ?? null) === group.id) paintLeadFollowUps();
    sending = pendingSends.has(state.activeConversationId ?? null);
    adjustPrompt();
  }
}


const viewExternal = api?.openExternal ? url => {
  const conversationId = currentConversation()?.id;
  const request = conversationId && api.browserOpen
    ? api.browserOpen({ conversationId, url })
    : api.openExternal({ url });
  report(request);
} : null;

api?.onLocalLinkError?.(error => showError(errorMessage(error)));

function formatMarkup(text) {
  return markdown.render(text, viewExternal);
}

function formatReplyMarkup(text, turn) {
  return window.convokeReplyMedia.format(text, viewExternal, turn);
}

function checklistFor(run, agentId) {
  return run?.events?.findLast(event => event.type === 'checklist' && event.agentId === agentId)?.items;
}

async function copyText(text) {
  if (typeof api?.copyText === 'function') {
    await mutate('copyText', { text });
    return;
  }
  await navigator.clipboard.writeText(text);
}

function copyButton(text) {
  const button = makeButton('Copy response', 'icon-button compact', 'copy', () => report((async () => {
    await copyText(text);
    button.replaceChildren(icon('check'));
    button.setAttribute('aria-label', 'Copied');
    button.title = 'Copied';
    window.setTimeout(() => {
      button.replaceChildren(icon('copy'));
      button.setAttribute('aria-label', 'Copy response');
      button.title = 'Copy response';
    }, 1500);
  })()), false);
  return button;
}

function leadAgent(run) {
  return run?.agents?.find(agent => agent.role === 'lead' || agent.id === 'lead');
}

async function branchConversation(method, payload) {
  const result = await mutate(method, payload);
  if (result?.branchId && state.revision < result.revision) await loadWorkspaceState(result.revision);
  const branch = currentConversation();
  if (branch?.id === result?.branchId && branch?.branchOf?.agentId) window.convokeAgentTabs.openAgent(branch.branchOf.agentId);
}

function renderAssistantMessage(message, run, chatId, needsInput, appearance, liveStatus, steers, canContinueUsageLimitedTurn, totals, waitingForConnection) {
  const participant = message?.participant;
  const lead = leadAgent(run) ?? run?.model ?? participant;
  const row = element('article', 'message assistant');
  if (lead?.serviceTier) row.dataset.speed = lead.serviceTier;
  if (message?.id) row.dataset.messageId = message.id;
  if (run?.id) row.dataset.runId = run.id;
  const agentId = leadAgent(run)?.id;
  const text = run?.status === 'completed' ? window.convokeResponseActivity.completedAnswer(run, agentId, message?.text) : message?.text;
  const activityKey = JSON.stringify([chatId, 'main', run?.id ?? message?.id]);
  const turn = { id: chatId, runId: run?.id, agentId, messageId: message?.id };
  const formatAnswer = (text, asker) => formatReplyMarkup(text, asker ? { ...turn, agentId: asker } : turn);
  const heading = element('div', 'message-heading');
  heading.append(providerIcon(lead?.provider), element('strong', '', participant?.name || appearance.name));
  if (lead?.model) heading.append(element('span', 'message-model', [appearance.model, appearance.reasoning].filter(Boolean).join(' · ')));
  const metadata = window.convokeResponseActivity.metadata({ run, agentId, text, totals, key: activityKey,
    live: run?.status === 'running' });
  if (metadata) heading.append(metadata);
  row.append(heading);
  if (run?.contextCompaction?.status === 'completed') {
    row.append(element('p', 'message-context-note', 'Compacted context from ' + providerName(run.contextCompaction.from)));
  }
  if (needsInput) {
    const notice = element('div', 'message-question-label');
    notice.append(statusTag('waiting_for_input'), 'Needs your input');
    row.append(notice);
  }
  const { activity, workInfo } = window.convokeResponseActivity.render({ run, agentId, key: activityKey, live: run?.status === 'running',
    text, steers, openSource: viewExternal, makeChatLink, formatMarkup, allAgentChanges: true,
    formatAnswer });
  if (run?.status === 'running') {
    row.append(window.convokeConversationWork.renderLive({ run, agentId }));
  } else if (run) {
    const worked = transcriptWork.renderTurn(activityKey, { run, agentId, text, steers, formatAnswer, workInfo },
      { openSource: viewExternal, makeChatLink, formatMarkup });
    if (worked) row.append(worked);
  }
  if (activity) row.append(activity);
  if (text && run?.status !== 'running') {
    const messageId = message.id;
    row.append(window.convokeMessageActions.assistant({
      text,
      createdAt: message.createdAt ?? run?.finishedAt ?? run?.createdAt,
      key: [chatId, 'main', messageId ?? run?.id].join('/'),
      onCopy: copyText,
      onFork: messageId ? () => branchConversation('forkConversation', { id: chatId, messageId }) : undefined,
    }));
  }
  if (run?.status === 'failed') {
    const payload = { id: chatId, runId: run.id };
    row.append(run.usageLimit ? window.convokeUsageLimit.render({
      limit: run.usageLimit,
      error: run.error,
      onToggle: canContinueUsageLimitedTurn ? enabled => mutate('setUsageLimitAutoContinue', { ...payload, enabled }) : null,
      onContinue: canContinueUsageLimitedTurn ? () => mutate('continueUsageLimitedTurn', payload) : null,
      onError: error => showError(errorMessage(error)),
    }) : element('p', 'message-failure', run.error || 'This turn failed.'));
    if (waitingForConnection) {
      row.append(element('p', 'message-reconnect', 'Waiting for the connection. Convoke will continue this by itself.'));
    }
  }
  if (run?.status === 'cancelled') row.append(element('p', 'message-failure', run.error || 'This turn was cancelled.'));
  if (liveStatus && !(liveStatus === 'Thinking…' && activity?.querySelector('.response-thinking-label[data-active]'))) row.append(window.convokeResponseStatus.render(liveStatus, statusTag(
    lead?.status === 'planning' ? 'planning' : 'running', lead?.serviceTier)));
  // The checklist stays last, below the line saying what the agent is doing now.
  const checklist = window.ConvokeChecklist.render(checklistFor(run, agentId), { live: run?.status === 'running' });
  if (checklist) row.append(checklist);
  return row;
}

function showModelChange(previous, next) {
  return window.convokePickers.modelChanged(previous, next, modelLabel);
}

function modelDivider(previous, next) {
  const divider = element('div', 'model-divider');
  divider.setAttribute('role', 'separator');
  if (previous.provider !== next.provider && previous.model === next.model && previous.provider?.startsWith('connection-')) {
    const label = providerName(previous.provider) + ' → ' + providerName(next.provider) + ' · ' + modelLabel(next);
    divider.setAttribute('aria-label', 'Connection changed: ' + label);
    divider.append(providerIcon(next.provider), label);
    return divider;
  }
  divider.setAttribute('aria-label', 'Model changed from ' + modelLabel(previous) + ' to ' + modelLabel(next));
  divider.append(providerIcon(previous.provider), modelLabel(previous), ' → ', providerIcon(next.provider), modelLabel(next));
  return divider;
}

const transcriptPageSize = window.convokeTranscriptPagination.pageSize;
let transcriptRows = new Map();
let transcriptHistory;
let transcriptInput;
let liveTranscriptRow;
let liveTranscriptBelowView = false;
const liveTranscriptVisibility = new IntersectionObserver(entries => {
  const entry = entries.find(item => item.target === liveTranscriptRow);
  if (!entry?.rootBounds) return;
  const below = !entry.isIntersecting && entry.boundingClientRect.top > entry.rootBounds.bottom;
  if (liveTranscriptBelowView && !below) {
    transcriptInput = undefined;
    scheduleStreamPaint();
  }
  liveTranscriptBelowView = below;
}, { root: transcript, rootMargin: '0px 0px 160px 0px' });

function observeLiveTranscript(row) {
  if (row === liveTranscriptRow) return;
  liveTranscriptVisibility.disconnect();
  liveTranscriptRow = row;
  liveTranscriptBelowView = false;
  if (row) liveTranscriptVisibility.observe(row);
}

const historyPager = window.convokeTranscriptPagination.create(transcript, () => Boolean(transcriptHistory?.start), (count, deadline) => {
  const history = transcriptHistory;
  return prependTranscriptRows(history, Math.max(0, history.start - count), deadline);
});
const transcriptWork = window.convokeConversationWork.create();

function assistantRowData(message, run, needsInput, lead, liveStatus, steers) {
  return [message, needsInput, run?.id, run?.model, run?.status, run?.error, run?.createdAt, run?.finishedAt, run?.usage, run?.contextCompaction,
    lead?.id, lead?.provider, lead?.model, lead?.reasoningMode, lead?.serviceTier, lead?.status, lead?.usage,
    liveStatus, checklistFor(run, lead?.id), ...steers];
}

function prependTranscriptRows(history, until, deadline = Infinity) {
  const { target, definitions } = history;
  const added = [];
  while (history.start > until && (!added.length || performance.now() < deadline)) {
    const definition = definitions[--history.start];
    added.push([definition.key, definition.create()]);
  }
  if (!added.length) return 0;
  const newRows = document.createDocumentFragment();
  added.reverse();
  for (const [, row] of added) newRows.append(row.node);
  historyPager.insert(target, newRows);
  transcriptRows = new Map([...added, ...transcriptRows]);
  return added.length;
}

function renderTranscriptThrough({ messageId, runId }) {
  const history = transcriptHistory;
  if (!history?.start) return;
  if (!messageId && !runId) return;
  const index = history.definitions.findIndex(row => messageId ? row.messageId === messageId : row.runId === runId);
  if (index >= 0 && index < history.start) {
    historyPager.cancel();
    prependTranscriptRows(history, index);
    historyPager.sync();
  }
}

function renderTranscript(chat, { byRun: steersByRun, pending }, optimistic, optimisticAnswer) {
  const chatId = chat?.id ?? '';
  const historyError = codexHistoryReads.get(chatId)?.error;
  const catalog = state.providerRevision ?? state.providers;
  const pendingSteers = JSON.stringify([...pending]);
  const historyPending = hasPendingCodexHistory(chat);
  const inputs = [chatId, chat?.messages, chat?.runs, chat?.archived, catalog, historyPending, historyError,
    optimistic.map(message => message.id).join(','), optimisticAnswer, pendingSteers];
  if (transcriptInput && inputs.every((value, index) => value === transcriptInput[index])) return;
  transcriptInput = inputs;
  const previousHistory = transcriptHistory;
  transcriptHistory = undefined;
  const target = byId('conversation-inner');
  const hasHistoryStatus = target.hasAttribute('data-codex-history-status');
  if (historyPending) {
    historyPager.cancel();
    observeLiveTranscript(undefined);
    const error = historyError;
    const status = error ? 'error' : 'loading';
    if (target.dataset.chatId === chatId && target.dataset.codexHistoryStatus === status) return;
    transcriptRows.clear();
    target.dataset.chatId = chatId;
    target.dataset.codexHistoryStatus = status;
    target.classList.add('empty');
    const panel = element('div', 'codex-history-status');
    const label = element('p', 'codex-history-label');
    label.setAttribute('role', 'status');
    label.append(icon(error ? 'alert' : 'refresh'), error ? 'Couldn’t load Codex history.' : 'Loading Codex history…');
    panel.append(label);
    if (error) panel.append(element('p', 'codex-history-error', error),
      makeButton('Try again', 'outline-button', null, () => loadCodexHistory(chat, true)));
    target.replaceChildren(panel);
    return;
  }
  if (hasHistoryStatus) {
    delete target.dataset.codexHistoryStatus;
    target.classList.remove('empty');
  }
  const sameChat = target.dataset.chatId === chatId && !hasHistoryStatus;
  if (!sameChat) historyPager.cancel();
  const messages = chat?.messages ?? [];
  if (!messages.length && !optimistic.length && !optimisticAnswer) {
    historyPager.cancel();
    observeLiveTranscript(undefined);
    if (sameChat && target.classList.contains('empty')) return;
    transcriptRows.clear();
    target.dataset.chatId = chatId;
    target.classList.add('empty');
    target.replaceChildren(element('h1', 'welcome-title', window.convokeWorkspace.welcomeHeading(chat?.id ?? null)));
    return;
  }
  const previousRows = sameChat ? transcriptRows : new Map();
  const previousOrder = previousRows.values();
  const definitions = [];
  const rows = new Map();
  const modelAppearances = new Map();
  let liveKey;
  let changed = !sameChat;
  function addRow(key, data, draw, messageId, runId, inputs) {
    definitions.push({ key, messageId, runId, create(previous) {
      if (key === liveKey && liveTranscriptBelowView && previous?.node === liveTranscriptRow) return previous;
      if (inputs && previous?.inputs?.length === inputs.length &&
          inputs.every((value, index) => value === previous.inputs[index])) return previous;
      if (data === null) return { inputs, node: draw() };
      let pendingData = data;
      function readData() {
        if (typeof pendingData === 'function') pendingData = pendingData();
        return pendingData;
      }
      // First-time rows loaded while scrolling have nothing to compare against.
      // Full snapshots replace object identities. Compare without allocating copies of
      // the saved tool output or reasoning, and keep working disclosure nodes in place.
      if (previous?.readData && window.convokeStreamUpdates.sameSnapshotValue(previous.readData(), readData())) {
        previous.inputs = inputs;
        previous.readData = readData;
        return previous;
      }
      return { inputs, readData, node: draw() };
    } });
  }
  function describeModel(selection) {
    const key = JSON.stringify([Boolean(selection), selection?.provider, selection?.model, selection?.reasoningMode]);
    if (!modelAppearances.has(key)) {
      modelAppearances.set(key, {
        icon: providerIconName(selection?.provider),
        name: selection ? providerName(selection.provider) : 'Lead agent',
        model: selection?.model ? modelLabel(selection) : '',
        reasoning: selection?.model ? reasoningLabel(selection, false) : '',
      });
    }
    return modelAppearances.get(key);
  }
  function addAssistant(key, message, run, needsInput) {
    const totals = window.convokeTokenTotals.turn(run, provider, state.providerRevision);
    const tokenFields = totals ? [totals.main, totals.workers, totals.mainApproximate, totals.workersApproximate,
      totals.costUsd, totals.costEstimated, totals.costPartial] : [];
    const lead = leadAgent(run);
    const appearance = describeModel(lead ?? run?.model ?? message?.participant);
    const steers = steersByRun.get(run?.id) ?? [];
    const canContinueUsageLimitedTurn = Boolean(run?.usageLimit && run.id === lastRunId && !run.inherited && !chat?.archived);
    const waitingForConnection = run?.resume?.reason === 'offline' && run.id === lastRunId && !chat?.archived;
    const inputs = [message, run, needsInput, canContinueUsageLimitedTurn, waitingForConnection, appearance.icon, appearance.name,
      appearance.model, appearance.reasoning, ...tokenFields, ...steers];
    if (run?.status === 'running') {
      liveKey = key;
      // Stream patches retain the unchanged event objects. Comparing the visible
      // inputs avoids stringifying command output and reasoning on every update.
      const liveStatus = run.pendingQuestion ? '' : window.convokeResponseStatus.inlineLabel(run, lead?.id, run.status, message?.text);
      const fields = assistantRowData(message?.id ? message : message?.text, run, needsInput, lead, liveStatus, steers);
      addRow(key, null,
        () => renderAssistantMessage(message, run, chatId, needsInput, appearance, liveStatus, steers, canContinueUsageLimitedTurn, totals),
        message?.id, run.id, [appearance.icon, appearance.name, appearance.model, appearance.reasoning,
          ...fields, ...tokenFields, ...window.convokeResponseActivity.signature(run, lead?.id)]);
      return;
    }
    addRow(key, () =>
      [assistantRowData(message, run, needsInput, lead, '', steers), appearance.icon, message?.participant?.name || appearance.name,
        appearance.model, appearance.reasoning, run?.usageLimit, canContinueUsageLimitedTurn, waitingForConnection, ...tokenFields,
        window.convokeResponseActivity.signature(run, lead?.id)],
      () => renderAssistantMessage(message, run, chatId, needsInput, appearance, '', steers, canContinueUsageLimitedTurn, totals, waitingForConnection),
      message?.id, run?.id, inputs);
  }

  const runs = chat?.runs ?? [];
  const runById = new Map(runs.map(run => [run.id, run]));
  const anchors = new Set(messages.filter(message => message.followUpMode !== 'steer').map(message => message.runId));
  const visibleMessages = messages.filter(message => {
    const runId = message.runId ?? message.sourceRunId;
    return message.followUpMode !== 'steer' || !runById.has(runId) || !anchors.has(runId);
  });
  const hasAssistant = new Set(messages.filter(message => message.role === 'assistant').map(message => message.runId));
  const lastUserByRun = new Map(visibleMessages.filter(message => message.role === 'user').map(message => [message.runId, message]));
  const lastRunId = runs.at(-1)?.id;
  const pendingTail = anchors.has(lastRunId)
    ? window.convokeFollowUpQueue.anchorPendingSteers(runs.at(-1), steersByRun, pending)
    : pending;
  let priorModel;
  for (const [index, message] of visibleMessages.entries()) {
    const key = message.id == null ? 'index/' + index : 'id/' + message.id;
    const run = runById.get(message.runId);
    if (message.role === 'user') {
      const model = run?.model || leadAgent(run);
      if (showModelChange(priorModel, model)) {
        const previousModel = priorModel;
        const before = describeModel(previousModel);
        const after = describeModel(model);
        addRow('divider/' + key, [previousModel.provider, before.icon, before.model, model.provider, after.icon, after.model],
          () => modelDivider(previousModel, model));
      }
      if (model) priorModel = model;
      addRow('user/' + key, message, () => window.convokeMessageActions.user({
        message,
        key: [chatId, 'main', message.id].join('/'),
        dictationKey: JSON.stringify([chatId, null, 'message', message.id]),
        makeChatLink,
        onEdit: text => mutate('editMessage', { id: chatId, messageId: message.id, text }),
        onSelectVersion: version => mutate('selectMessageVersion', { id: chatId, messageId: message.id, version }),
      }), message.id, undefined, [message]);
      if (run && !hasAssistant.has(run.id) && lastUserByRun.get(run.id) === message) {
        const pending = { text: leadAgent(run)?.text };
        addAssistant('pending/' + run.id, pending, run, false);
      }
    } else {
      const needsInput = Boolean(message.requiresInput && run?.status === 'waiting_for_input' && lastRunId === run.id);
      addAssistant('assistant/' + key, message, run, needsInput);
    }
  }
  for (const entry of pendingTail.values()) {
    const key = 'steering/' + entry.id;
    addRow(key, entry, () => window.convokeFollowUpQueue.steeringMessage(entry, [chatId, 'main', key].join('/')));
  }
  for (const message of optimisticAnswer ? [optimisticAnswer, ...optimistic] : optimistic) {
    addRow('sending/' + message.id, message, () => window.convokeMessageActions.user({
      message, key: [chatId, 'main', message.id].join('/'), deliveryStatus: message.deliveryStatus ?? 'Sending…',
    }));
  }
  const tail = Math.max(0, definitions.length - transcriptPageSize);
  const firstKey = previousRows.keys().next().value;
  const first = sameChat && firstKey !== undefined
    ? previousHistory?.start ? definitions.findIndex(row => row.key === firstKey) : 0
    : -1;
  const start = first < 0 ? tail : Math.min(first, tail);
  // Noted before drawing, which takes kept parts out of the rows on screen.
  const view = sameChat ? historyPager.hold(target) : undefined;
  for (let index = start; index < definitions.length; index++) {
    const definition = definitions[index];
    const row = definition.create(previousRows.get(definition.key));
    rows.set(definition.key, row);
    if (row !== previousOrder.next().value) changed = true;
  }
  transcriptRows = rows;
  transcriptHistory = { target, definitions, start };
  if (!changed && rows.size === previousRows.size) return;

  target.dataset.chatId = chatId;
  target.classList.remove('empty');
  historyPager.replace(target, [...rows.values()].map(row => row.node), { forceBottom: !sameChat, view });
  observeLiveTranscript(rows.get(liveKey)?.node);
}

function statusTag(status, serviceTier) {
  const label = turnStatuses[status] || humanize(status) || 'Unknown';
  const mark = element('span', 'agent-state-mark ' + (status || 'unknown'));
  if (serviceTier) mark.dataset.speed = serviceTier;
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', label);
  mark.title = label;
  if (status === 'completed') mark.append(icon('check'));
  else if (status === 'failed') mark.append(icon('close'));
  else if (status === 'cancelled') mark.append(icon('minus-circle'));
  return mark;
}

function configuredAgents() {
  const settings = currentSettings();
  const lead = resolvedLead(settings);
  return [
    ...(lead ? [{ ...lead, id: 'lead', role: 'lead', label: 'Lead model', status: providerReady(provider(lead.provider)) ? 'ready' : 'unavailable' }] : []),
    ...(settings.workers ?? []).map(agent => ({ ...agent, role: 'worker', status: providerReady(provider(agent.provider)) ? 'ready' : 'unavailable' }))
  ];
}

function describeAgent(agent) {
  return [providerName(agent.provider), agent.model ? modelLabel(agent) : null, reasoningLabel(agent)].filter(Boolean).join(' · ');
}

async function jumpFromLibrary({ id, agentId, messageId, runId, eventType }) {
  closeWebChat();
  window.convokeSettings.close();
  revealSidebarChat(id);
  await mutate('selectConversation', { id, markRead: true });
  const tabId = agentId || 'main';
  window.convokeAgentTabs.openAgent(tabId);
  if (tabId === 'main') renderTranscriptThrough({ messageId, runId });
  else window.convokeAgentTabs.renderThrough({ agentId, messageId, runId, eventType });
  requestAnimationFrame(() => {
    const tab = [...byId('agent-tabs').querySelectorAll('[data-agent-tab]')].find(node => node.dataset.agentTab === tabId);
    const pane = byId(tab?.getAttribute('aria-controls')) ?? byId('chat-deck');
    const messages = [...pane.querySelectorAll('[data-message-id], [data-run-id]')];
    const target = (messageId && messages.find(node => node.dataset.messageId === messageId)) ||
      (runId && messages.find(node => node.dataset.runId === runId && (!eventType || node.dataset.eventType === eventType)));
    if (target) {
      target.scrollIntoView({ block: 'center' });
      target.classList.add('found-message');
      window.setTimeout(() => target.classList.remove('found-message'), 1350);
    }
  });
}

function makeChatLink(target, text, title) {
  const exists = () => Boolean(target.id && state.conversations.some(chat => chat.id === target.id));
  if (!exists()) return null;
  const link = makeButton(text, 'chat-reference-link', null, () => {
    if (exists()) report(jumpFromLibrary({ ...target, agentId: target.agentId === 'lead' ? undefined : target.agentId }));
    else {
      link.disabled = true;
      link.title = 'Chat unavailable';
    }
  });
  link.title = title;
  return link;
}

function renderChatNavigation(chat, project) {
  renderOnce('breadcrumbs', [chat?.id, chatDisplayTitle(chat), chat?.archived, project?.id, project?.name], renderBreadcrumbs);
  if (draggedProject) return;
  const sidebarChats = state.conversations.filter(item => !item.archived);
  const agentsByChat = showSidebarAgents ? new Map(sidebarChats.map(item => [item.id, sidebarAgents(item)])) : null;
  const query = chatFilter.value.trim().toLowerCase();
  renderOnce('sidebar', [query, state.projects, sidebarChats.map(item => [item.id, chatDisplayTitle(item), item.projectId,
    item.updatedAt, item.sidebarUpdatedAt, item.pinned, item.markedUnread, sidebarStatus(item), agentsByChat?.get(item.id)]),
    sidebarProjects, [...projectExpansion], [...projectChatLimits]], () => {
    renderSidebar(agentsByChat, query);
    syncSidebarSelection(chat?.id, window.convokeAgentTabs.selectedAgent(chat?.id));
  });
}

function render() {
  streamPaintPending = false;
  if (bootstrapping) return;
  const chat = currentConversation();
  const historyPending = hasPendingCodexHistory(chat);
  loadCodexHistory(chat);
  window.convokeTurnChanges?.setConversation(chat?.id);
  const project = currentProject();
  const running = activeRun();
  window.convokeAccess.renderApprovals({
    approvals: (state.pendingApprovals ?? []).filter(approval => approval.conversationId === chat?.id),
    onDecision: payload => mutate('resolveActionApproval', payload), onError: error => showError(errorMessage(error)),
  });
  app.classList.toggle('loading-codex-history', historyPending);
  window.convokeLibrary.update(state, {
    onArchive: payload => mutate('archiveConversation', payload),
    onDelete: payload => mutate('deleteConversation', payload),
    onDeleteProject: async payload => {
      await mutate('deleteProject', payload);
      projectExpansion.delete(payload.id);
      projectChatLimits.delete(payload.id);
    },
    onJump: jumpFromLibrary,
  });
  renderChatNavigation(chat, project);
  renderNotifications();
  window.convokeUsage.render(state);
  window.convokeSettings.refresh?.();
  window.convokeProviderConnections.render(state, acceptState);
  const catalog = state.providerRevision ?? state.providers;
  renderOnce('picker-catalog', catalog, () => {
    if (currentMenu === 'model') renderModelMenu();
    if (byId('agent-dialog').open) {
      renderAgentModelButton();
      if (!byId('agent-model-menu').hidden) setAgentModelMenu(true);
    }
  });
  renderOnce('access', [state.accessSettings ?? chat?.settings, catalog], () => renderAccessMenu());
  renderOnce('composer', [chat?.id, project, state.projects, currentSettings(), catalog, state.providerDiscoveryPending,
    Boolean(running), chat?.archived, chat?.runs?.at(-1)?.status, followUpBehavior], renderComposer);
  renderContextMeter(chat);
  renderLeadQuestion({
    formatReplyMarkup,
    id: chat?.id,
    lane: chat,
    archived: chat?.archived,
    describeAsker: id => chat.settings?.workers?.find(worker => worker.id === id)?.label ||
      chat.runs?.at(-1)?.agents?.find(agent => agent.id === id)?.label || 'sub-agent',
    onAnswer: payload => submitLeadAnswer(chat.id, payload),
    onError: error => {
      if (currentConversation()?.id === chat?.id) showError(errorMessage(error));
    },
  });
  paintLeadFollowUps(chat);
  window.convokeAgentTabs.render({
    state, conversation: chat, formatMarkup, formatReplyMarkup, checklistFor, providerIcon, copyButton, statusTag, showModelChange, modelDivider,
    openSource: viewExternal, makeChatLink,
    readCodexWorker: api.readCodexWorker && (workerId => api.readCodexWorker({ id: chat?.id, workerId })),
    onSend: (agentId, text, attachmentIds, followUpMode, clientMessageId, composerDraft, reply, followUpRunId) => mutate('sendAgentMessage',
      { id: chat?.id, agentId, text, reply, attachmentIds, followUpMode, followUpRunId, clientMessageId, composerDraft }),
    onResumeQueue: agentId => mutate('resumeQueue', { id: chat?.id, agentId }),
    onReorderQueued: (agentId, messageId, targetId) => mutate('reorderQueuedMessage', { id: chat.id, agentId, messageId, targetId }),
    onRemoveQueued: (agentId, messageId) => api.removeQueuedMessage({ id: chat?.id, agentId, messageId }),
    onRetryAgentMessage: (agentId, messageId) => mutate('retryAgentMessage', { id: chat?.id, agentId, messageId }),
    onBeginQueueEdit: (agentId, messageId) => mutate('beginQueuedMessageEdit', { id: chat?.id, agentId, messageId }),
    onCancelQueueEdit: (agentId, messageId) => mutate('cancelQueuedMessageEdit', { id: chat?.id, agentId, messageId }),
    onEditQueue: (agentId, messageId, text) => mutate('editQueuedMessage', { id: chat?.id, agentId, messageId, text }),
    onSteerQueue: (agentId, messageId) => mutate('steerQueuedMessage', { id: chat?.id, agentId, messageId }),
    onAnswerQuestion: (agentId, { attachments, ...payload }) => {
      if (!agentId) return submitLeadAnswer(chat.id, { ...payload, attachments });
      if (attachments?.length) return mutate('sendAgentMessage', { id: chat.id, agentId, text: payload.text, reply: payload,
        attachmentIds: attachments.map(file => file.id), clientMessageId: payload.clientMessageId });
      return api.answerQuestion({ id: chat.id, agentId, ...payload });
    },
    onToggleUsageLimit: (agentId, runId, enabled) => mutate('setUsageLimitAutoContinue', { id: chat?.id, agentId, runId, enabled }),
    onContinueUsageLimit: (agentId, runId) => mutate('continueUsageLimitedTurn', { id: chat?.id, agentId, runId }),
    suggestMessages,
    getFollowUpMode: () => followUpBehavior,
    composerSendLabel, updateComposerAction,
    onCancel: (_agentId, runId) => mutate('cancelRun', { id: chat?.id, runId }),
    onFork: (agentId, messageId, runId) => branchConversation('forkConversation', { id: chat?.id, agentId, messageId, runId }),
    onEdit: (agentId, messageId, text) => mutate('editMessage', { id: chat?.id, agentId, messageId, text }),
    onSelectVersion: (agentId, messageId, version) => mutate('selectMessageVersion', { id: chat?.id, agentId, messageId, version }),
    onMainVisibility: visible => {
      if (visible) return;
      leadAnswerComposer.close();
      if (leadQueueEdit) report(cancelLeadQueueEdit(false));
      leadSlash?.reset();
    },
    onSelection: syncSidebarSelection,
    slashCommands,
    onSlashOpen: () => { closeMenu(); closeChatContext(); },
    openWorkerModel(button, element, id, selection) {
      if (currentMenu === 'workerModel' && popovers.workerModel.button === button) return closeMenu(true);
      closeMenu();
      if (!selection || !chat || chat.archived) return;
      popovers.workerModel = { button, element };
      openMenu('workerModel');
      window.convokePickers.render(element, {
        providers: state.providers,
        onlyProvider: id.startsWith('codex/') ? 'codex' : undefined,
        selection: resolveSavedModel(selection),
        onFindLocal: () => closeMenu(true),
        onSelect(next) {
          closeMenu(true);
          if (currentConversation()?.id === chat.id) report(updateSettings({ workerModel: { ...next, id } }));
        },
      }, { opening: true });
    },
    renderAgentSpeed(host, selection) {
      const resolved = resolveSavedModel(selection);
      renderSpeedControl(host, resolved, next => report(updateSettings({
        workerSpeed: { id: selection.id, serviceTier: next.serviceTier },
      })));
    },
    lookupProvider: provider,
    describeAgentModel: selection => [modelLabel(selection), reasoningLabel(selection)].filter(Boolean).join(' · '),
    onContextMenu: (id, label, trigger, event, choices, tool) => openAgentContext(id, label, trigger, event, chat, choices, tool),
  });
  window.convokeWorkspace.renderPanel({
    state, conversation: chat, project, configuredAgents, formatMarkup, copyButton, describeAgent, statusTag,
    onAddAgent: () => openAgentDialog(),
    onOpenAgent: id => window.convokeAgentTabs.openAgent(id),
    onOpenRecoveredWorker: (worker, load) => window.convokeAgentTabs.openRecoveredWorker(worker, load),
    onOpenConversation: id => jumpFromLibrary({ id }),
    onAgentContext: openAgentContext,
  });
  adjustPrompt();
}

window.convokeApplicationMenu(byId('application-menu'), {
  file: () => {
    const chat = currentConversation();
    return [
      { command: 'new-chat', label: 'New chat', run: () => report(newChat()) },
      { command: 'create-project', label: 'Create project…', run: openProjectDialog },
      { command: 'export-chat', label: 'Export chat as JSON…', disabled: !chat || !api?.exportConversation,
        run: () => report(mutate('exportConversation', { id: chat.id })) },
      { command: 'export-all-chats', label: 'Export all conversations as JSON…', disabled: !api?.exportAllConversations || window.convokeUsage.transferPending,
        run: () => report(window.convokeUsage.exportAllConversations({ reportError: true })) },
      { command: 'settings', label: 'Settings', run: () => window.convokeSettings.open() },
    ];
  },
  edit: () => [
    ['Undo', 'undo'], ['Redo', 'redo'], ['Cut', 'cut'], ['Copy', 'copy'], ['Paste', 'paste'], ['Select all', 'selectAll'],
  ].map(([label, command]) => ({ label, disabled: !api?.editWindow, run: () => report(mutate('editWindow', { command })) })),
  view: () => [
    { command: 'toggle-sidebar', label: sidebarExpanded ? 'Hide sidebar' : 'Show sidebar', run: () => setSidebar(!sidebarExpanded, true) },
    { command: 'toggle-right-panel', label: rightPanelExpanded ? 'Hide right panel' : 'Show right panel', run: () => setRightPanel(!rightPanelExpanded, true) },
    { command: 'search-chats', label: 'Search chats…', run: openChatSearch },
    { command: 'archived-chats', label: 'Archived chats', run: openArchivedChats },
  ],
}, {
  createItem: (label, run, disabled) => menuChoice(label, null, run, { disabled }),
  onOpen() {
    closeMenu();
    closeChatContext();
    activeSpeedMenu?.close();
  },
});

byId('new-chat').addEventListener('click', () => report(newChat()));
byId('open-settings').addEventListener('click', () => window.convokeSettings.open());
byId('search-chats').addEventListener('click', openChatSearch);
byId('archived-chats').addEventListener('click', openArchivedChats);
byId('new-project').addEventListener('click', openProjectDialog);
byId('hide-sidebar').addEventListener('click', () => setSidebar(false, true));
byId('show-sidebar').addEventListener('click', () => setSidebar(!sidebarExpanded, true));
byId('toggle-right-panel').addEventListener('click', () => setRightPanel(!rightPanelExpanded, true));
window.addEventListener('convoke:show-right-panel', () => {
  if (!rightPanelExpanded) setRightPanel(true);
});
byId('add-agent').addEventListener('click', () => openAgentDialog());
byId('remove-agent').addEventListener('click', async () => {
  if (!editingAgent) return;
  try {
    await removeAgent(editingAgent);
    byId('agent-dialog').close();
  } catch (error) {
    const target = byId('agent-error');
    target.textContent = errorMessage(error);
    target.hidden = false;
  }
});
byId('agent-model-button').addEventListener('click', () => setAgentModelMenu(byId('agent-model-menu').hidden));
byId('agent-dialog').addEventListener('close', () => setAgentModelMenu(false));
byId('agent-dialog').addEventListener('keydown', event => {
  if (event.key !== 'Escape' || byId('agent-model-menu').hidden || event.target.closest('select:open')) return;
  event.preventDefault();
  setAgentModelMenu(false, true);
});
byId('project-form').addEventListener('submit', event => report(submitProject(event)));
byId('rename-form').addEventListener('submit', event => report(submitRename(event)));
byId('agent-form').addEventListener('submit', event => report(submitAgent(event)));
byId('browse-folder').addEventListener('click', () => report((async () => {
  const result = await mutate('chooseFolder');
  if (!result?.path) return;
  projectFolder = result.path;
  byId('project-folder').value = projectFolder;
  byId('project-folder').title = projectFolder;
})()));

for (const [name, entry] of Object.entries(popovers)) {
  entry.button.addEventListener('click', () => openMenu(name));
}

for (const dialogButton of document.querySelectorAll('[data-close]')) {
  dialogButton.addEventListener('click', () => byId(dialogButton.dataset.close).close());
}

const leadQueue = window.convokeFollowUpQueue.create({
  onResume: () => mutate('resumeQueue', { id: currentConversation()?.id }),
  onRemove: messageId => api.removeQueuedMessage({ id: currentConversation()?.id, messageId }),
  onRetry: messageId => mutate('retryAgentMessage', { id: currentConversation()?.id, messageId }),
  onEdit: beginLeadQueueEdit,
  onReorder: (messageId, targetId) => mutate('reorderQueuedMessage', { id: currentConversation().id, messageId, targetId }),
  onSteer: steerLeadQueueMessage,
  onError: error => showError(errorMessage(error)),
});
byId('composer').before(leadQueue.box);
const leadQueueEditBar = element('div', 'composer-queue-edit');
leadQueueEditBar.hidden = true;
const leadQueueEditCancel = makeButton('Cancel edit', 'tool-button', null, () => report(cancelLeadQueueEdit()));
leadQueueEditBar.append(element('span', '', 'Editing queued message'), leadQueueEditCancel);
prompt.before(leadQueueEditBar);

byId('composer').addEventListener('submit', event => {
  event.preventDefault();
  report(sendMessage());
});

byId('send').addEventListener('click', event => {
  if (event.currentTarget.type !== 'button') return;
  const chat = currentConversation();
  const run = stoppableRun(chat);
  if (!chat || !run) return;
  report(mutate('cancelRun', { id: chat.id, runId: run.id, allAgents: true }));
});

leadSlash = window.convokeSlashCommands.attach({
  input: prompt, form: byId('composer'), commands: () => slashCommands(),
  enabled: () => !leadQueueEdit,
  onOpen: () => { closeMenu(); closeChatContext(); },
  onError: error => showError(errorMessage(error)),
});
function saveLeadDraft(conversationId, text) {
  promptDrafts.set(conversationId, text);
  void api?.saveComposerDraft?.({ conversationId, text }).catch(error => console.error('Convoke composer draft:', error));
}

prompt.addEventListener('input', () => {
  if (!leadAnswerComposer.active && !leadQueueEdit) saveLeadDraft(state.activeConversationId ?? null, prompt.value);
  adjustPrompt();
});
leadAttachments = window.convokeAttachments.attach({
  input: prompt, anchor: byId('composer').querySelector('.composer-project-row'),
  dropTarget: byId('main-conversation'),
  button: byId('add-attachment'), key: () => leadAnswerComposer.attachmentKey ?? leadAttachmentKey(),
  onChange: adjustPrompt, onError: error => showError(errorMessage(error)) });
prompt.addEventListener('keydown', event => {
  const queueRequest = !leadQueueEdit && window.convokeAgentQuestion.queueShortcut(event, currentConversation());
  if (queueRequest) {
    event.preventDefault();
    report(sendMessage('queue', queueRequest));
    return;
  }
  if (leadAnswerComposer.handleKey(event, key => matchesShortcut('send', key))) return;
  if (leadQueueEdit && event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    report(cancelLeadQueueEdit());
    return;
  }
  const followUpMode = composerShortcut(event, Boolean(activeRun() || sending));
  if (followUpMode) {
    event.preventDefault();
    report(sendMessage(followUpMode));
  }
});
leadHistory = window.convokeComposerHistory.attach({
  input: prompt,
  enabled: () => !leadQueueEdit,
  messages: () => (currentConversation()?.messages ?? [])
    .filter(message => message.role === 'user' && (!message.participant || ['host', 'remote-phone'].includes(message.participant.id)))
    .map(message => message.text),
  onChange() { adjustPrompt(); leadSlash.dismiss(); },
});

document.addEventListener('click', event => {
  if (activeSpeedMenu && !activeSpeedMenu.trigger.parentElement?.contains(event.target)) activeSpeedMenu.close();
  const agentMenu = byId('agent-model-menu');
  if (!agentMenu.hidden && !agentMenu.contains(event.target) && !byId('agent-model-button').contains(event.target)) {
    setAgentModelMenu(false);
  }
  if (currentMenu) {
    const entry = popovers[currentMenu];
    if (!entry.element.contains(event.target) && !entry.button.contains(event.target)) closeMenu();
  }
  if (openChatContext && !chatContext.contains(event.target) && !openChatContext.trigger.contains(event.target)) closeChatContext();
});

chatContext.addEventListener('keydown', event => {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const choices = [...chatContext.querySelectorAll('button:not(:disabled)')];
  if (!choices.length) return;
  const current = choices.indexOf(document.activeElement);
  const index = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
    : (current + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length;
  choices[index].focus();
  event.preventDefault();
});

document.addEventListener('keydown', event => {
  if (document.documentElement.hasAttribute('data-startup')) return;
  if (event.target.closest?.('.workbench-terminal-emulator')) return;
  if (event.key === 'Escape' && byId('sidebar-source-filter').matches(':popover-open')) return;
  if (event.key === 'Escape' && activeSpeedMenu) {
    activeSpeedMenu.close(true);
    event.preventDefault();
    return;
  }
  if (event.defaultPrevented || window.convokeSettings.isCapturingShortcut() || document.querySelector('dialog[open]')) return;
  if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
    if (event.target.closest?.('select:open')) return;
    if (currentMenu) closeMenu(true);
    else if (openChatContext) {
      const trigger = openChatContext.trigger;
      closeChatContext();
      trigger.focus();
    }
    else if (window.convokeSettings.isOpen()) window.convokeSettings.close();
    return;
  }
  const actions = {
    settings: () => window.convokeSettings.open(),
    search: openChatSearch,
    newChat: () => report(newChat()),
    sidebar: () => setSidebar(!sidebarExpanded, true),
    usage: () => window.convokeSettings.open('usage'),
  };
  const action = Object.keys(actions).find(id => matchesShortcut(id, event));
  if (action) {
    event.preventDefault();
    actions[action]();
  }
});

window.addEventListener('resize', closeChatContext);
document.addEventListener('visibilitychange', () => {
  scheduleMenuWarmups();
});
byId('sidebar').querySelector('.sidebar-scroll').addEventListener('scroll', closeChatContext);

dictation = window.convokeDictation.attach({
  key: leadComposerDictationKey, input: prompt, button: byId('dictate'),
  onState(next) {
    if (next === 'requesting') showError('');
    adjustPrompt();
  },
  onTranscript(text, key, anchor) {
    const [id, , editType] = JSON.parse(key);
    if (editType) {
      if (key === leadComposerDictationKey()) window.convokeDictation.insertTranscript(prompt, text, anchor);
      return;
    }
    if (key === leadDictationKey()) {
      if (!leadQueueEdit) return window.convokeDictation.insertTranscript(prompt, text, anchor);
      const edit = leadQueueEdit;
      const result = window.convokeDictation.mergeTranscript(edit.draft, ...edit.selection.slice(0, 2), text, anchor);
      edit.draft = result.value;
      edit.selection = [result.selectionStart, result.selectionStart, 'none'];
      saveLeadDraft(id, result.value);
      return;
    }
    if (id && !state.conversations.some(chat => chat.id === id)) return;
    const value = promptDrafts.get(id) ?? '';
    const [start, end] = promptSelections.get(id) ?? [value.length, value.length];
    const result = window.convokeDictation.mergeTranscript(value, start, end, text, anchor);
    promptSelections.set(id, [result.selectionStart, result.selectionStart, 'none']);
    saveLeadDraft(id, result.value);
  },
  onError(error, key) {
    const message = errorMessage(error);
    const [id, , editType] = JSON.parse(key);
    if (key === leadComposerDictationKey()) showError(message);
    else if (!editType) dictationErrors.set(id, message);
  },
});
const dictationStatus = byId('window-dictation-status');
const dictationStop = byId('window-dictation-stop');
dictationStop.addEventListener('click', () => {
  if (!activeDictation) return;
  if (activeDictation.state === 'requesting') window.convokeDictation.cancel(activeDictation.key);
  else void window.convokeDictation.finish(activeDictation.key).catch(() => {});
});
const stopObservingDictation = window.convokeDictation.subscribe(active => {
  activeDictation = active;
  dictationStatus.hidden = !active;
  if (!active) return;
  const [id, agentId] = JSON.parse(active.key);
  const chat = state.conversations.find(item => item.id === id);
  const agent = agentId && (chat?.agentChats?.find(item => item.id === agentId) ??
    chat?.settings?.workers?.find(item => item.id === agentId));
  const name = agent?.label ?? chat?.title ?? 'New chat';
  const label = active.state === 'transcribing' ? 'Transcribing in ' :
    active.state === 'requesting' ? 'Starting dictation in ' : 'Dictating in ';
  const text = label + name;
  const caption = dictationStatus.querySelector('span');
  if (caption.textContent !== text) caption.textContent = text;
  dictationStatus.title = text;
  dictationStatus.dataset.state = active.state;
  dictationStop.hidden = active.state === 'transcribing';
  const stopLabel = (active.state === 'requesting' ? 'Cancel dictation in ' : 'Stop dictation in ') + name;
  dictationStop.title = stopLabel;
  dictationStop.setAttribute('aria-label', stopLabel);
});
window.addEventListener('beforeunload', () => {
  stopObservingDictation();
  dictation.dispose();
});

const sidebarResize = window.convokeSidebarResize(app, byId('sidebar-resize'));
setSidebar(sidebarExpanded);
setRightPanel(rightPanelExpanded);
window.convokeWebSidebar.setup({
  makeButton, errorMessage, loadPreference, savePreference,
  beforeOpen() {
    if (!chatFilter.hidden) showChatFilter(false);
    window.convokeSettings.close();
    closeMenu();
    closeChatContext();
    activeSpeedMenu?.close();
    if (window.matchMedia('(max-width: 720px)').matches) setSidebar(false);
  },
  onSelection() {
    const id = state.activeConversationId;
    syncSidebarSelection(id, window.convokeAgentTabs.selectedAgent(id));
  },
  openRowMenu({ url, trigger, event, forget }) {
    showSidebarContext(`web:${url}`, trigger, [element('div', 'popover-title', 'Chat'),
      sidebarAction('Remove from sidebar', 'trash', forget)], event);
  },
});
const startupPreferences = window.convokeSettings.setup({
  onOpen: () => showSettings(true), onClose: () => showSettings(false), onPreferences: applyPreferences,
  onWorkspaceState: acceptState,
  renderUsage: (host, options) => window.convokeUsage.renderOverview(host, state, options),
  renderAnalytics: host => window.convokeAnalytics.render(host, state), hideAnalytics: host => window.convokeAnalytics.hide(host),
  shortcutActions, getProject: currentProject,
});

if (api) {
  api.onProviderState?.(acceptProviderState);
  api.onOpenQuestion?.(target => {
    if (bootstrapping) questionToOpen = target;
    else report(loadWorkspaceState(0, false).then(() => openQuestion(target)));
  });
  api.onPhoneChatOpened?.(({ id }) => {
    if (state.activeConversationId === id) window.convokeSettings.close();
  });
  api.onState(snapshot => {
    if (Number.isSafeInteger(snapshot?.baseRevision)) {
      acceptConversationUpdates(snapshot);
      return;
    }
    updateSequence++;
    acceptState(snapshot);
  });
}

const startupWorkspace = api ? loadWorkspaceState(0, false) : Promise.resolve();
const startupDrafts = api?.getComposerDrafts?.().catch(error => {
  console.error('Convoke composer drafts:', error);
  return [];
});
void Promise.all([
  startupWorkspace.then(() => performance.mark('convoke:startup:workspace')),
  startupPreferences.then(() => performance.mark('convoke:startup:preferences')),
  startupDrafts,
]).then(([, , savedDrafts]) => {
  if (api && !started) throw new Error('Convoke received an invalid workspace state.');
  const agentDrafts = [];
  for (const draft of savedDrafts ?? []) {
    if (draft.agentId) agentDrafts.push(draft);
    else promptDrafts.set(draft.conversationId, draft.text);
  }
  prompt.value = promptDrafts.get(state.activeConversationId ?? null) ?? '';
  prompt.setSelectionRange(prompt.value.length, prompt.value.length);
  window.convokeAgentTabs.restoreDrafts(agentDrafts);
  bootstrapping = false;
  // Restore docked tools before the chat tabs read their saved layout.
  window.convokeWorkbench.mount();
  render();
  if (!api) showError('Convoke’s desktop connection is unavailable.');
  window.convokeStartup.finish();
  if (questionToOpen) {
    const target = questionToOpen;
    questionToOpen = undefined;
    report(loadWorkspaceState(0, false).then(() => openQuestion(target)));
  }
  // Let the workspace paint before preparing optional visuals and menus.
  requestAnimationFrame(() => {
    setTimeout(() => {
      void api?.workspaceInteractive?.().catch(() => {});
      scheduleMenuWarmups();
      window.convokeAppearance.startBackground();
    }, 0);
  });
}).catch(error => {
  console.error('Convoke startup:', error);
  window.convokeStartup.fail();
});
