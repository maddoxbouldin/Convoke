const setConsoleDiagnosticDirectory = require('./console-pipes').guardConsolePipes();
const { app, BrowserWindow, Menu, dialog, ipcMain, session, shell, clipboard, safeStorage, net, powerMonitor,
  screen, desktopCapturer, globalShortcut, systemPreferences, nativeTheme, protocol } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { isIP } = require('node:net');
const { isDeepStrictEqual } = require('node:util');
const { createSessionStore } = require('./session-store');
const { createConversationStorage } = require('./conversation-storage');
const { createComposerDrafts } = require('./composer-drafts');
const { createWorkspace } = require('./workspace');
const { readUsageArchive, writeUsageArchive } = require('./usage-archive');
const { writeJsonArchive } = require('./json-archive');
const { createProviders } = require('./providers');
const { convokeSessionRoot } = require('./providers/session-paths');
const { providerSetup, setupLabel, closeSetup } = require('./providers/setup');
const { openOriginal } = require('./providers/open-original');
const { createConnections } = require('./providers/connections');
const { createLocalModels } = require('./providers/local-models');
const { archiveProviders } = require('./provider-archive');
const { createOrchestrator } = require('./orchestration');
const { createTranscriber } = require('./dictation');
const { listLocalModels, downloadLocalModel, localModelIds } = require('./dictation/runtime');
const { createCloudDictation, openAiModels, openAiPricingUrl } = require('./dictation/cloud');
const { createAttachmentStore, referencedAttachments } = require('./attachments');
const { createActivityScreenshots } = require('./activity-screenshots');
const { createReplyMedia, scheme: replyMediaScheme } = require('./reply-media');
const { openLocalLink } = require('./local-links');
const { createSpeechOutput } = require('./speech-output');
const { agentUrl } = require('./providers/desktop-tools');
const { calculatorKey } = require('./workbench/calculator');
const { notepadWindow } = require('./workbench/notepad-window');
const { openDesktopApp, captureDesktop, viewDesktop } = require('./workbench/desktop');
const { createWorkbench } = require('./workbench');
const { createPreferences } = require('./preferences');
const palette = require('./renderer/appearance-palette');
const { appendMcpServer, createMcpService, normalizeMcpServers, testMcpServer } = require('./mcp');
const { createLiveRoomBridge } = require('./live-room-bridge');
const { isLiveRoomInvite } = require('./live-room');
const { createRemoteControl } = require('./remote-control');
const { createPcInput } = require('./workbench/pc-input');
const { createPcOverlay } = require('./workbench/pc-overlay');
const { createPcControl } = require('./workbench/pc-control');

if (process.platform === 'darwin') {
  const paths = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  process.env.PATH = [...new Set([...paths, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'])].join(path.delimiter);
}

const sourceRoot = path.resolve(__dirname, '..');
const executableDir = path.dirname(process.execPath);
const portableMarker = path.join(executableDir, '.convoke-portable');
const isPortable = fs.existsSync(portableMarker);
const portableRoot = isPortable
  ? path.resolve(executableDir, fs.readFileSync(portableMarker, 'utf8').trim())
  : executableDir;
const installedWindows = app.isPackaged && process.platform === 'win32' && !isPortable;
const dataDir = process.env.CONVOKE_DATA_DIR
  ? path.resolve(process.env.CONVOKE_DATA_DIR)
  : process.platform === 'darwin' ? path.join(app.getPath('appData'), 'Convoke', 'Data')
    : installedWindows ? path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'Convoke', 'Data')
      : path.join(app.isPackaged ? portableRoot : sourceRoot, 'Data');
const rendererFile = path.join(__dirname, 'renderer', 'index.html');
const rendererFileUrl = pathToFileURL(rendererFile).href;
let rendererUrl;
const icon = path.join(sourceRoot, 'assets', 'convoke.ico');
const appId = 'Convoke.Desktop';
const quotaPollInterval = 150_000;
const quotaQuietSeconds = 5;

app.setName('Convoke');
if (process.platform === 'win32') app.setAppUserModelId(appId);
fs.mkdirSync(dataDir, { recursive: true });
setConsoleDiagnosticDirectory(dataDir);
const chromiumDir = process.env.CONVOKE_DATA_DIR
  ? path.join(dataDir, 'Chromium')
  : path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'Convoke', 'Chromium');
app.setPath('userData', chromiumDir);
app.setPath('sessionData', chromiumDir);

let window;
let workspace;
let workspaceReady;
let conversationStorage;
let computerControl;
let pcOverlay;
let workbench;
let providers;
let preferences;
let connections;
let localModels;
let shutdown;
let liveRoom;
let remoteControl;
let remoteQr;
let qrEncoder;
let warmingQr = false;
let quotaPoll;
let nextQuotaPollAt;
let backgroundServicesStarted = false;
const startupTasks = new Set();
let pendingInvite = process.argv.find(isLiveRoomInvite) || '';
const credentialStorage = {
  async encrypt(value) {
    if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('System credential encryption is unavailable.');
    return safeStorage.encryptStringAsync(value);
  },
  async decrypt(buffer) {
    const value = await safeStorage.decryptStringAsync(buffer);
    if (value.isTemporarilyUnavailable) throw new Error('System credential encryption is temporarily unavailable.');
    return value.result;
  },
};
const cloudDictation = createCloudDictation({ dataDir, ...credentialStorage,
  fetch: (url, options) => net.fetch(url, { ...options, credentials: 'omit' }) });
const dictation = createTranscriber({ getModel: () => preferences?.get().personalization.dictationModel,
  getTrimSilence: () => preferences?.get().personalization.trimDictationSilence === true,
  runCloudRecognition: (wav, options) => cloudDictation.transcribe(wav, {
    ...options, model: preferences?.get().personalization.openAiDictationModel,
  }) });
protocol.registerSchemesAsPrivileged([{ scheme: replyMediaScheme, privileges: { standard: true, secure: true, stream: true } }]);
const attachmentStore = createAttachmentStore(dataDir);
const replyMedia = createReplyMedia({
  directory: query => workspace.replyMediaDirectory(query), openAttachment: attachmentStore.openPreview,
});
const composerDrafts = createComposerDrafts(dataDir);
const activityScreenshots = createActivityScreenshots();
const speechOutput = createSpeechOutput();
const siteIcons = new Map();

function emit(channel, value) {
  if (window && !window.webContents.isDestroyed()) window.webContents.send('convoke:' + channel, value);
}

function prepareQrEncoder() {
  if (qrEncoder || warmingQr) return;
  warmingQr = true;
  setImmediate(() => {
    try { qrEncoder ??= require('qrcode'); }
    catch (error) { console.error('Could not prepare phone QR codes:', error.message); }
    finally { warmingQr = false; }
  });
}

function effectiveAppearance() {
  const appearance = preferences.get().appearance;
  const mode = appearance.theme === 'system' ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light') : appearance.theme;
  const resolved = palette.forMode(appearance, mode);
  const { backgroundColor, foregroundColor } = resolved.readable ? resolved : palette.presetFor(appearance, mode);
  return { theme: mode, backgroundColor, foregroundColor };
}

function phoneAppearance() {
  const { theme: mode, backgroundColor, foregroundColor } = effectiveAppearance();
  const defaults = palette.defaults[mode];
  if (backgroundColor === defaults.backgroundColor && foregroundColor === defaults.foregroundColor) return { mode };
  return { mode, background: backgroundColor, foreground: foregroundColor, blend: palette.blendScale(backgroundColor, foregroundColor) };
}

async function remoteControlSnapshot(id, snapshot = remoteControl.state({ id })) {
  if (!snapshot.url || !snapshot.enabled) {
    if (id) prepareQrEncoder();
    return snapshot;
  }
  if (remoteQr?.url !== snapshot.url) {
    qrEncoder ??= require('qrcode');
    remoteQr = { url: snapshot.url, image: qrEncoder.toDataURL(snapshot.url, { width: 320, margin: 4 }) };
  }
  const qr = await remoteQr.image;
  if (remoteControl.isCurrent(snapshot)) return { ...snapshot, qr };
  const current = remoteControl.state({ id });
  return current.enabled && current.url === snapshot.url ? { ...current, qr } : current;
}

function receiveInvite(invite) {
  if (!isLiveRoomInvite(invite)) return;
  pendingInvite = invite;
  emit('live-room-invite', invite);
}

app.on('open-url', (event, url) => {
  if (!isLiveRoomInvite(url)) return;
  event.preventDefault();
  receiveInvite(url);
});

function canPollProviderQuota() {
  return nextQuotaPollAt !== undefined && !shutdown && window && !window.isDestroyed() &&
    window.isFocused() && window.isVisible() && !window.isMinimized();
}

function scheduleQuotaPoll(minimumDelay = 0) {
  clearTimeout(quotaPoll);
  if (!canPollProviderQuota()) return;
  const delay = Math.max(1, minimumDelay, nextQuotaPollAt - performance.now());
  quotaPoll = setTimeout(pollProviderQuota, delay);
  quotaPoll.unref();
}

function pollProviderQuota() {
  if (!canPollProviderQuota()) return;
  const timeUntilQuiet = (quotaQuietSeconds - powerMonitor.getSystemIdleTime()) * 1000;
  if (timeUntilQuiet > 0) {
    scheduleQuotaPoll(timeUntilQuiet);
    return;
  }
  nextQuotaPollAt = performance.now() + quotaPollInterval;
  scheduleQuotaPoll();
  void workspace.refreshUsage({ returnState: false }).catch(error => console.error('Could not refresh provider limits', error));
}

function deferStartupTask(task, delay) {
  const timer = setTimeout(() => {
    startupTasks.delete(timer);
    if (!shutdown && window && !window.isDestroyed()) task();
  }, delay).unref();
  startupTasks.add(timer);
}

function warmDictationWhenIdle() {
  // The preflight can hash hundreds of megabytes of local model files. Starting
  // dictation also prepares its runtime, so a busy desktop can skip this work.
  const remaining = quotaQuietSeconds - powerMonitor.getSystemIdleTime();
  if (remaining > 0) deferStartupTask(warmDictationWhenIdle, remaining * 1000);
  else dictation.warmInstalled();
}

function startBackgroundServices() {
  if (backgroundServicesStarted || shutdown) return;
  backgroundServicesStarted = true;
  // Wait for the restored workspace to paint, then separate the CLI checks,
  // provider history scans, and optional dictation preflight.
  deferStartupTask(() => {
    void workspace.refreshProviders({ returnState: false }).catch(error => console.error('Could not check providers', error));
  }, 250);
  deferStartupTask(() => {
    void workspace.refreshUsage({ refresh: false, returnState: false }).catch(error => console.error('Could not refresh provider limits', error));
    nextQuotaPollAt = performance.now() + quotaPollInterval;
    scheduleQuotaPoll();
  }, 3000);
  deferStartupTask(() => workspace.watchNativeSessions(), 6000);
  deferStartupTask(warmDictationWhenIdle, 12000);
}

async function siteIcon({ hostname } = {}) {
  if (typeof hostname !== 'string' || hostname.length > 253 || isIP(hostname) ||
    !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z][a-z\d-]{1,62}$/i.test(hostname) ||
    /\.(localhost|local|internal|lan|test|home)$/i.test(hostname)) return null;
  if (!siteIcons.has(hostname)) {
    if (siteIcons.size >= 150) siteIcons.delete(siteIcons.keys().next().value);
    siteIcons.set(hostname, (async () => {
      const url = new URL('https://t0.gstatic.com/faviconV2');
      url.search = new URLSearchParams({ client: 'SOCIAL', type: 'FAVICON', fallback_opts: 'TYPE,SIZE,URL', url: `https://${hostname}`, size: '32' });
      const response = await net.fetch(url.href, {
        credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(4500),
      });
      if (!response.ok || (response.headers.get('content-type') || '').split(';')[0] !== 'image/png' || !response.body) {
        await response.body?.cancel();
        return null;
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 32000) return null;
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks, size);
      if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return null;
      return 'data:image/png;base64,' + bytes.toString('base64');
    })().catch(() => null));
  }
  return siteIcons.get(hostname);
}

const detectedConnections = [
  { kind: 'claude', label: 'Claude Code', group: 'Agent CLIs', authMode: 'cli', description: 'Use your Claude subscription. Sign in with claude auth login.' },
  { kind: 'codex', label: 'OpenAI Codex CLI', group: 'Agent CLIs', authMode: 'cli', description: 'Use your ChatGPT subscription. Sign in with codex login.' },
  { kind: 'ollama', label: 'Ollama', group: 'Local models', authMode: 'local', description: 'Detect the local Ollama service and its downloaded models.' },
  { kind: 'lmstudio', label: 'LM Studio', group: 'Local models', authMode: 'local', description: 'Detect the LM Studio local server.' },
  { kind: 'llamacpp', label: 'llama.cpp server', group: 'Local models', authMode: 'local', description: 'Detect a local llama-server on port 8080.' },
  { kind: 'vllm', label: 'vLLM', group: 'Local models', authMode: 'local', description: 'Detect a local vLLM server on port 8000.' },
];

function isMainRenderer(webContents, details) {
  return !!window && webContents === window.webContents && details?.isMainFrame === true &&
    webContents.getURL() === rendererUrl &&
    (!details.requestingUrl || details.requestingUrl === rendererUrl || details.requestingUrl === rendererFileUrl);
}

function openAgentBrowser(request) {
  return workbench.browserOpen({ conversationId: request.conversationId, url: agentUrl(request.url).href, signal: request.signal });
}

function registerIpc() {
  const methods = [
    'getState', 'refreshProviders', 'refreshUsage', 'createConversation', 'selectConversation', 'markConversationUnread', 'createProject', 'renameProject', 'deleteProject', 'setConversationPinned',
    'moveConversation', 'renameConversation', 'updateSettings', 'updateAccessSettings', 'sendMessage', 'sendAgentMessage', 'cancelRun', 'forkConversation', 'editMessage', 'resolveActionApproval',
    'selectMessageVersion',
    'listProviderConversations', 'importProviderConversations', 'linkImportedConversation', 'resumeQueue', 'removeQueuedMessage',
    'listCodexSideConversations', 'readCodexSideConversation', 'listRecoveredClaudeWorkers', 'readRecoveredClaudeWorker',
    'listCodexWorkers', 'readCodexWorker',
    'beginQueuedMessageEdit', 'cancelQueuedMessageEdit', 'editQueuedMessage', 'steerQueuedMessage', 'answerQuestion',
    'setUsageLimitAutoContinue', 'continueUsageLimitedTurn',
  ];
  const actions = Object.fromEntries(methods.map(method => [method, payload => workspace[method](payload)]));
  actions.selectConversation = payload => workspace.selectConversation(payload, { compact: true });
  actions.resolveActionApproval = payload => workspace.resolveActionApproval(payload, { returnState: false });
  for (const [suffix, method] of Object.entries({ State: 'state', Addresses: 'addresses', Host: 'host', Join: 'join',
    Leave: 'leave', Send: 'send', Contribute: 'contribute', RequestWorker: 'requestWorker' })) {
    actions['liveRoom' + suffix] = payload => liveRoom[method](payload);
  }
  actions.liveRoomTakeInvite = () => {
    const invite = pendingInvite;
    pendingInvite = '';
    return invite;
  };
  actions.remoteControlState = ({ id } = {}) => remoteControlSnapshot(id);
  actions.getComputerControlState = () => computerControl?.state() ?? null;
  actions.stopComputerControl = () => computerControl?.stop();
  actions.remoteControlSetEnabled = async payload => {
    return remoteControlSnapshot(payload.id, await remoteControl.setEnabled(payload));
  };
  actions.beginAttachment = payload => attachmentStore.begin(payload);
  actions.appendAttachment = payload => attachmentStore.append(payload);
  actions.finishAttachment = payload => attachmentStore.finish(payload);
  actions.stageSelection = payload => attachmentStore.stageSelection(payload);
  actions.discardAttachment = payload => attachmentStore.discard(payload);
  actions.attachmentPreview = payload => replyMedia.resolveAttachment(payload);
  actions.getComposerDrafts = () => composerDrafts.restore(() => workspace.getState().conversations,
    { retainMissing: conversationStorage.hasPreviousDirectories });
  actions.saveComposerDraft = payload => composerDrafts.save(payload, payload?.text);
  actions.activityScreenshot = payload => activityScreenshots.preview(payload);
  actions.replyMedia = payload => replyMedia.resolve(payload);
  const reportDraftError = error => console.error('Convoke could not save a composer draft:', error);
  for (const method of ['sendMessage', 'sendAgentMessage']) {
    actions[method] = async ({ attachmentIds, composerDraft, ...payload } = {}) => {
      const draft = { conversationId: payload.id, agentId: payload.agentId };
      const tracksDraft = typeof composerDraft === 'string' && Boolean(payload.clientMessageId);
      if (tracksDraft) await composerDrafts.beginSend(draft, payload.clientMessageId, composerDraft).catch(reportDraftError);
      let attachments;
      try {
        attachments = await attachmentStore.persist(attachmentIds);
        const { followUpResult } = workspace[method]({ ...payload, attachments });
        attachmentStore.sent(attachmentIds);
        if (tracksDraft) await composerDrafts.finishSend(draft, payload.clientMessageId, true).catch(reportDraftError);
        return { followUpResult };
      } catch (error) {
        if (attachments) attachmentStore.sendFailed(attachmentIds);
        if (tracksDraft) await composerDrafts.finishSend(draft, payload.clientMessageId, false).catch(reportDraftError);
        throw error;
      }
    };
  }
  // The state subscription delivers changes. Avoid copying the chat history back
  // through each refresh invocation as well.
  for (const method of ['refreshProviders', 'refreshUsage']) {
    actions[method] = () => workspace[method]({ returnState: false });
  }
  actions.siteIcon = siteIcon;
  actions.getPreferences = () => preferences.get();
  actions.updatePreferences = async payload => {
    const model = payload?.section === 'personalization' && payload.values?.dictationModel;
    if (localModelIds.includes(model) && !(await listLocalModels()).some(row => row.id === model && row.installed)) {
      throw new Error('Download this Whisper model before selecting it.');
    }
    if (payload?.section === 'mcpServers' && Object.hasOwn(payload, 'previousMcpServers') &&
        !isDeepStrictEqual(payload.previousMcpServers, preferences.get().mcpServers)) {
      throw new Error('The MCP server list changed. Review the updated list and save again.');
    }
    const updated = preferences.update(payload);
    if (payload.section === 'appearance') pcOverlay?.refreshAppearance();
    if (payload.section === 'mcpServers') emit('mcp-servers-changed', updated.mcpServers);
    return updated;
  };
  actions.getAgentInstructions = () => preferences.getAgentInstructions();
  actions.saveAgentInstructions = payload => preferences.saveAgentInstructions(payload);
  actions.listSkills = () => preferences.listSkills();
  actions.saveSkill = payload => preferences.saveSkill(payload);
  actions.removeSkill = payload => preferences.removeSkill(payload);
  actions.importSkill = async () => {
    const choice = await dialog.showOpenDialog(window, { title: 'Import a Markdown skill', properties: ['openFile'],
      filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }] });
    return choice.canceled ? null : preferences.importSkill(choice.filePaths[0]);
  };
  actions.importSkillFolder = async () => {
    const choice = await dialog.showOpenDialog(window, { title: 'Import a skill folder', properties: ['openDirectory'] });
    return choice.canceled ? null : preferences.importSkillFolder(choice.filePaths[0]);
  };
  actions.listPlugins = () => preferences.listPlugins();
  actions.importPlugin = async () => {
    const choice = await dialog.showOpenDialog(window, { title: 'Import a plugin folder', properties: ['openDirectory'] });
    if (choice.canceled) return null;
    const plugins = await preferences.importPlugin(choice.filePaths[0]);
    emit('mcp-servers-changed', preferences.get().mcpServers);
    return plugins;
  };
  actions.updatePlugin = payload => {
    const plugins = preferences.setPluginEnabled(payload);
    emit('mcp-servers-changed', preferences.get().mcpServers);
    return plugins;
  };
  actions.removePlugin = payload => {
    const plugins = preferences.removePlugin(payload);
    emit('mcp-servers-changed', preferences.get().mcpServers);
    return plugins;
  };
  actions.testMcpServer = payload => testMcpServer(payload, { cwd: path.join(dataDir, 'provider-workspace') });
  actions.startProviderSetup = ({ kind } = {}) => providerSetup(kind, { dataDir, openExternal: url => shell.openExternal(url) });
  actions.openOriginalConversation = payload => workspace.openOriginalConversation(payload, source => openOriginal(source, {
    openExternal: url => shell.openExternal(url),
    async openFile(file) {
      const error = await shell.openPath(file);
      if (error) throw new Error(error);
    },
    openTerminal: spec => workbench.nativeProviderTerminal(payload.id, { ...spec, key: payload.providerId }),
  }));
  actions.syncNativeConversation = payload => {
    if (payload?.continueHere && workbench.hasNativeTerminal(payload.id, payload.providerId)) {
      throw new Error('Close the provider session in Terminals before continuing here.');
    }
    return workspace.syncNativeConversation(payload, { compact: true });
  };
  actions.providerOptions = () => [...connections.catalog(), ...detectedConnections].map(option => {
    const detected = workspace.getState().providers.find(provider => provider.id === option.kind || provider.kind === option.kind);
    return { ...option, setupLabel: setupLabel(option.kind), status: detected?.status, installed: detected?.installed, authenticated: detected?.authenticated };
  });
  actions.connectProvider = async payload => {
    const detected = detectedConnections.find(option => option.kind === payload?.kind);
    const connected = detected ? null : await connections.add(payload);
    const id = detected?.kind || connected.id;
    let state = await workspace.refreshProviders();
    if (connected && !state.providers.some(provider => provider.id === id)) state = await workspace.refreshProviders();
    const provider = state.providers.find(item => item.id === id) ?? connected;
    if (!provider?.authenticated) throw new Error(provider?.message || detected?.description || 'The provider could not be connected.');
    void workspace.refreshUsage({ returnState: false });
    return { provider, state };
  };
  actions.disconnectProvider = async ({ id } = {}) => {
    await connections.remove(id);
    let state = await workspace.refreshProviders();
    if (state.providers.some(provider => provider.id === id)) state = await workspace.refreshProviders();
    void workspace.refreshUsage({ returnState: false });
    return { state };
  };
  actions.localDiscover = () => localModels.discover();
  actions.localBrowse = payload => localModels.browse(payload);
  actions.localPull = async payload => {
    const result = await localModels.pull(payload);
    const refreshed = await workspace.refreshProviders();
    if (!refreshed.providers.some(provider => provider.id === 'ollama' && provider.models?.some(model => model.id === result.id))) {
      await workspace.refreshProviders();
    }
    return result;
  };
  actions.localCancel = payload => localModels.cancel(payload);
  const workbenchMethods = [
    'gitStatus', 'gitDiff', 'createWorktree', 'pullRequest', 'mergeBranch', 'pushBranch', 'toolsState',
    'terminalOpen', 'terminalRun', 'terminalStop', 'terminalClose', 'terminalRename', 'terminalRead', 'terminalInput', 'terminalResize',
    'browserOpen', 'browserFocus', 'browserClose', 'browserNavigate', 'browserViewport',
  ];
  for (const method of workbenchMethods) actions[method] = payload => workbench[method](payload);
  actions.archiveConversation = payload => {
    const state = workspace.archiveConversation(payload);
    if (payload.archived) remoteControl.revoke(payload.id);
    return state;
  };
  async function previousConversationData() {
    try { return await conversationStorage.previousConversationData(); }
    catch (error) {
      console.error('Could not check previous conversation storage:', error);
      return { conversations: [], unavailable: [true] };
    }
  }
  async function removeUnusedAttachments(ids, previous) {
    if (!ids.length) return;
    const older = previous ?? await previousConversationData();
    if (older.unavailable.length) return;
    const retained = referencedAttachments([...workspace.getState().conversations, ...older.conversations]);
    try { await attachmentStore.remove(ids.filter(id => !retained.has(id))); }
    catch (error) { console.error('Could not remove unused attachments:', error); }
  }
  actions.removeQueuedMessage = async payload => {
    const chat = workspace.getState().conversations.find(item => item.id === payload?.id);
    const lane = !payload?.agentId || payload.agentId === 'lead' ? chat : chat?.agentChats?.find(item => item.id === payload.agentId);
    const files = lane?.queuedMessages?.find(item => item.id === payload?.messageId)?.attachments || [];
    const state = workspace.removeQueuedMessage(payload);
    await removeUnusedAttachments(files.map(file => file.id));
    return state;
  };
  actions.deleteConversation = async payload => {
    const deleting = workspace.getState().conversations.find(chat => chat.id === payload?.id);
    const previous = await previousConversationData();
    const retainedInPreviousStorage = Boolean(previous.unavailable.length || previous.conversations.some(chat => chat.id === payload?.id));
    const state = await workspace.deleteConversation(payload, { retainArchivedLogs: retainedInPreviousStorage });
    if (!retainedInPreviousStorage) await composerDrafts.removeConversation(payload.id).catch(reportDraftError);
    remoteControl.revoke(payload.id);
    activityScreenshots.clearConversation(payload.id);
    if (deleting) await removeUnusedAttachments([...referencedAttachments([deleting])], previous);
    try { await workbench.disposeConversation?.(payload.id); }
    catch (error) { console.error('Could not close tools for the deleted chat', error); }
    return state;
  };
  actions.chooseFolder = async () => {
    const answer = await dialog.showOpenDialog(window, { title: 'Choose project folder', properties: ['openDirectory'] });
    return answer.canceled ? null : { path: answer.filePaths[0] };
  };
  let choosingConversationStorage = false;
  let migratingConversationStorage = false;
  const storageResult = ({ unavailable, ...result }) => ({ ...result, unavailable: unavailable.length });
  actions.getConversationStorage = async () => storageResult(await conversationStorage.status(workspace.getState().conversations));
  actions.listConversationMigration = async () => storageResult(await conversationStorage.migrationCandidates(workspace.getState().conversations));
  actions.chooseConversationStorageDirectory = async () => {
    if (choosingConversationStorage || migratingConversationStorage) throw new Error('A conversation storage change is already in progress.');
    choosingConversationStorage = true;
    try {
      const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: 'Choose conversation storage directory', defaultPath: conversationStorage.directory,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (canceled || !filePaths[0]) return { changed: false };
      const directory = await conversationStorage.changeDirectory(filePaths[0], () => {
        if (!workspace.canChangeConversationStorage() || shutdown) {
          throw new Error('Finish active turns and leave shared chats before changing the conversation storage directory.');
        }
      });
      if (!path.relative(conversationStorage.directory, directory)) return { changed: false };
      app.relaunch();
      app.quit();
      return { changed: true };
    } finally { choosingConversationStorage = false; }
  };
  actions.migrateConversations = async ({ entries } = {}) => {
    if (choosingConversationStorage || migratingConversationStorage) throw new Error('A conversation storage change is already in progress.');
    migratingConversationStorage = true;
    try {
      const items = await conversationStorage.readSelected(entries, workspace.getState().conversations);
      return workspace.migrateConversationStorage(items);
    } finally { migratingConversationStorage = false; }
  };
  actions.workspaceInteractive = startBackgroundServices;
  actions.getWindowState = () => ({ maximized: window.isMaximized() });
  actions.minimizeWindow = () => window.minimize();
  actions.toggleWindowMaximize = () => {
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  };
  actions.closeWindow = () => window.close();
  actions.editWindow = ({ command } = {}) => {
    if (!['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'].includes(command)) throw new Error('Unknown edit command.');
    window.webContents[command]();
  };
  actions.prepareDictation = async () => {
    if (preferences.get().personalization.dictationModel === 'openai' && !(await cloudDictation.status()).configured) {
      throw new Error('Add an OpenAI API key in Settings → Personalization → Dictation.');
    }
    await dictation.prepare();
  };
  actions.transcribeAudio = ({ wav, requestId } = {}) => dictation.transcribe(wav, { requestId });
  actions.cancelDictationAudio = ({ requestId } = {}) => dictation.cancel(requestId);
  actions.getDictationApiKeyStatus = () => cloudDictation.status();
  actions.setDictationApiKey = payload => cloudDictation.setKey(payload);
  actions.getDictationModels = async () => ({ local: await listLocalModels(), cloud: openAiModels, pricingUrl: openAiPricingUrl });
  actions.downloadDictationModel = async ({ id } = {}) => {
    const model = await downloadLocalModel(id);
    dictation.refreshInstalledModels();
    return model;
  };
  actions.readAloud = ({ text } = {}) => speechOutput.speak(text);
  actions.stopReadAloud = () => speechOutput.stop();
  actions.copyText = ({ text }) => {
    if (typeof text !== 'string' || text.length > 8_000_000) throw new Error('This message cannot be copied.');
    clipboard.writeText(text);
  };
  actions.openLocalLink = ({ reference } = {}) => openLocalLink(reference, shell);
  actions.openExternal = async ({ url }) => {
    const link = new URL(url);
    if (!['https:', 'http:'].includes(link.protocol) || link.username || link.password) {
      throw new Error('Only HTTP and HTTPS links can be opened.');
    }
    await shell.openExternal(link.href);
  };
  async function protectConversationFiles(filename) {
    if (!/^sessions\.json(?:\.(?:pending|checkpoint))?$/i.test(path.basename(filename))) return;
    const directory = await fs.promises.realpath(path.dirname(filename));
    if (conversationStorage.isStorageDirectory(directory)) {
      throw new Error('Choose a different filename. Convoke uses this file for your saved conversations.');
    }
  }
  actions.exportConversation = async payload => {
    const output = workspace.exportData({ id: payload?.id });
    const title = output.conversation.title.replace(/[<>:"/\\|?*\x00-\x1F]/g, '').replace(/[. ]+$/, '').slice(0, 65) || 'Conversation';
    const answer = await dialog.showSaveDialog(window, {
      title: 'Export conversation', defaultPath: 'Convoke - ' + title + '.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (answer.canceled || !answer.filePath) return { saved: false };
    await protectConversationFiles(answer.filePath);
    const data = workspace.exportData(payload);
    await fs.promises.writeFile(answer.filePath, JSON.stringify(data, null, 2), 'utf8');
    return { saved: true, path: answer.filePath };
  };
  actions.exportAllConversations = async payload => {
    const answer = await dialog.showSaveDialog(window, {
      title: 'Export all conversations', defaultPath: 'Convoke Conversations.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (answer.canceled || !answer.filePath) return { saved: false };
    await protectConversationFiles(answer.filePath);
    const { conversations, ...metadata } = workspace.exportAllConversations({ localOnly: payload?.localOnly === true });
    await writeJsonArchive(answer.filePath, { metadata, collectionKey: 'conversations', items: conversations });
    return { saved: true, conversations: conversations.length };
  };
  actions.exportUsage = async () => {
    const answer = await dialog.showSaveDialog(window, { title: 'Export all usage', defaultPath: 'Convoke Usage.json',
      filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (answer.canceled || !answer.filePath) return { saved: false };
    await protectConversationFiles(answer.filePath);
    const backup = workspace.exportUsage();
    await writeUsageArchive(answer.filePath, backup);
    return { saved: true, runs: backup.runs.length };
  };
  actions.importUsage = async () => {
    const answer = await dialog.showOpenDialog(window, { title: 'Import Convoke usage', properties: ['openFile'],
      filters: [{ name: 'Convoke usage backup', extensions: ['json'] }] });
    if (answer.canceled || !answer.filePaths.length) return { imported: false };
    const archive = await readUsageArchive(answer.filePaths[0]);
    return { imported: true, ...workspace.importUsage(archive) };
  };
  const startupActions = new Set(['getPreferences', 'getWindowState', 'minimizeWindow', 'toggleWindowMaximize', 'closeWindow']);
  for (const [method, action] of Object.entries(actions)) {
    ipcMain.handle('convoke:' + method, (event, payload) => {
      if (event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame) {
        throw new Error('Convoke only accepts requests from its main window.');
      }
      return startupActions.has(method) ? action(payload) : workspaceReady.then(() => action(payload));
    });
  }
}

function createWindow() {
  const appearance = effectiveAppearance();
  const location = new URL(rendererFileUrl);
  location.search = new URLSearchParams({
    startupTheme: appearance.theme,
    startupBackground: appearance.backgroundColor,
    startupForeground: appearance.foregroundColor,
  }).toString();
  rendererUrl = location.href;
  window = new BrowserWindow({
    title: 'Convoke',
    width: 1450, height: 940, minWidth: 780, minHeight: 570, show: false,
    frame: false, backgroundColor: appearance.backgroundColor, icon,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false,
    },
  });
  const owner = window;
  const publishWindowState = () => {
    if (!owner.isDestroyed() && !owner.webContents.isDestroyed()) {
      owner.webContents.send('convoke:window-state', { maximized: owner.isMaximized() });
    }
  };
  owner.on('maximize', publishWindowState);
  owner.on('unmaximize', publishWindowState);
  owner.on('restore', publishWindowState);
  // A quota check can start provider CLI processes. Give focus and user input time to settle.
  owner.on('focus', () => scheduleQuotaPoll(quotaQuietSeconds * 1000));
  owner.on('blur', () => clearTimeout(quotaPoll));
  owner.on('minimize', () => clearTimeout(quotaPoll));
  owner.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt || input.meta || input.isComposing) return;
    const zoomIn = input.key === '+' || input.key === '=' || input.code === 'NumpadAdd';
    const zoomOut = input.key === '-' || input.code === 'NumpadSubtract';
    if (!zoomIn && !zoomOut) return;
    event.preventDefault();
    const current = owner.webContents.getZoomFactor();
    const step = Math.round(current * 20) + (zoomIn ? 1 : -1);
    const factor = Math.max(0.7, Math.min(1.5, step / 20));
    if (Math.abs(factor - current) < 0.001) return;
    owner.webContents.setZoomFactor(factor);
    workbench?.refreshBrowserViewport();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) workbench?.browserViewport({ bounds: null });
  });
  window.webContents.on('render-process-gone', () => {
    dictation.cancelAll();
    workbench?.browserViewport({ bounds: null });
  });
  window.once('ready-to-show', () => window?.show());
  window.once('closed', () => {
    window = undefined;
    app.quit();
  });
  return window.loadURL(rendererUrl);
}

async function initializeWorkspace() {
  const store = createSessionStore(conversationStorage.directory);
  const savedState = await store.loadAsync();
  if (shutdown) return;
  const mcp = createMcpService({
    getServers: () => preferences.get().mcpServers,
    listConvokeExtensions: preferences.listConvokeExtensions,
    readConvokeSkill: preferences.readConvokeSkill,
    addServer(server) {
      const values = appendMcpServer(preferences.get().mcpServers, server);
      const updated = preferences.update({ section: 'mcpServers', values });
      emit('mcp-servers-changed', updated.mcpServers);
    },
    importPlugin(source) {
      const plugins = preferences.importPlugin(source);
      emit('mcp-servers-changed', preferences.get().mcpServers);
      return plugins.at(-1);
    },
  });
  connections = createConnections({ dataDir, ...credentialStorage });
  localModels = createLocalModels({ catalogFetch: (url, options) => net.fetch(url, { ...options, credentials: 'omit' }), onProgress: detail => {
    if (window && !window.webContents.isDestroyed()) window.webContents.send('convoke:local-progress', detail);
  } });
  if (['win32', 'darwin'].includes(process.platform)) {
    const input = createPcInput({ screen, desktopCapturer, systemPreferences });
    pcOverlay = createPcOverlay({ BrowserWindow, ipcMain, screen, globalShortcut, getAppearance: effectiveAppearance,
      onStop: reason => computerControl?.stop(reason === 'display-removed' ? 'The approved display is no longer connected.' : undefined) });
    nativeTheme.on('updated', pcOverlay.refreshAppearance);
    computerControl = createPcControl({ input, overlay: pcOverlay,
      currentDisplay: () => window && !window.isDestroyed() ? screen.getDisplayMatching(window.getBounds()).id : screen.getPrimaryDisplay().id,
      onChange: state => emit('computer-control-state', state) });
    powerMonitor.on('lock-screen', () => computerControl.stop('The screen locked.'));
    powerMonitor.on('suspend', () => computerControl.stop('The computer went to sleep.'));
  }
  const sessionRoot = (provider, cwd) => convokeSessionRoot(dataDir, provider, cwd);
  providers = archiveProviders({ providers: createProviders({ dataDir, connections, localModels, mcp, attachmentStore, computerControl,
    retainActivityScreenshot: activityScreenshots.retain,
    desktopDispatch: (name, args, context) => {
      if (name.startsWith('computer_')) {
        if (!computerControl) throw new Error('Computer Use is unavailable on this device.');
        return computerControl.dispatch(name, args, context);
      }
      const { conversationId, signal, cwd } = context;
      if (name === 'identify_calculator_button') return calculatorKey(args.key, null, signal);
      if (name === 'identify_notepad_window') return notepadWindow(args.state, null, signal);
      if (name === 'desktop_notepad_window') return notepadWindow(args.state, args.target, signal);
      if (name === 'desktop_calculator_key') return calculatorKey(args.key, args.target, signal);
      if (name === 'desktop_view' || name === 'desktop_capture') {
        const capture = () => name === 'desktop_view' ? viewDesktop(signal) : captureDesktop(args.destination, signal);
        return computerControl ? computerControl.withCapture(capture, signal) : capture();
      }
      if (name === 'desktop_open') return openDesktopApp(args.app, cwd, signal);
      if (name === 'browser_visit') return openAgentBrowser({ url: args.url, conversationId, signal });
      return workbench.browserInteract({ name, ...args, conversationId, signal });
    },
    webFetch: (url, options) => net.fetch(url, { ...options, credentials: 'omit' }),
  }), sessionRoot });
  const publishWorkspaceUpdate = state => {
    emit('state', state);
    liveRoom?.refreshSoon();
  };
  workspace = createWorkspace({
    store, savedState, dataDir, providers, sessionRoot,
    getGitPreferences: () => preferences.get().git,
    getNativePreferences: () => preferences.get().personalization,
    isShared: chat => liveRoom?.isShared(chat) === true,
    orchestrator: createOrchestrator({
      providers,
      openBrowser: openAgentBrowser,
      getInstructions: text => preferences.promptInstructions(text),
    }),
    publish: publishWorkspaceUpdate,
    publishConversationUpdates: publishWorkspaceUpdate,
    publishProviderState: state => emit('provider-state', state),
    reportError: error => console.error('Convoke data error', error),
  });
  powerMonitor.on('resume', workspace.scheduleUsageContinuations);
  liveRoom = createLiveRoomBridge({ workspace, providers, dataDir, tunnelCacheDir: path.join(chromiumDir, 'Cloudflare'),
    publish: state => emit('live-room-state', state), notifyError: message => emit('live-room-error', message),
    async confirm({ provider, model, name, prompt }) {
      if (!window || window.isDestroyed()) return false;
      const { response } = await dialog.showMessageBox(window, {
        type: 'question', buttons: ['Decline', 'Run worker'], defaultId: 0, cancelId: 0,
        title: 'Live Room worker', message: `${name} asked to use ${model}`,
        detail: `Convoke will send the request and recent shared messages to ${provider} using your account.\n\n${prompt.slice(0, 1200)}${prompt.length > 1200 ? '…' : ''}`,
      });
      return response === 1;
    },
  });
  remoteControl = createRemoteControl({ workspace, getAppearance: phoneAppearance, tunnelCacheDir: path.join(chromiumDir, 'Cloudflare'), onChange: state => {
    if (state.status !== 'ready') remoteQr = undefined;
    emit('remote-control-state', state);
  } });
  workbench = createWorkbench({
    dataDir,
    resolveCwd: conversationId => workspace.workbenchDirectory({ id: conversationId }),
    getGitPreferences: () => preferences.get().git,
    getParentWindow: () => window,
    onChange: detail => {
      if (window && !window.webContents.isDestroyed()) window.webContents.send('convoke:workbench-change', detail);
    },
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const invite = argv.find(isLiveRoomInvite);
    if (invite) receiveInvite(invite);
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });

  app.whenReady().then(async () => {
    void attachmentStore.cleanup().catch(error => console.error('Could not remove unfinished attachment drafts:', error));
    session.defaultSession.protocol.handle(replyMediaScheme, replyMedia.serve);
    if (process.platform === 'win32' && app.isPackaged && !process.env.CONVOKE_DATA_DIR) app.setAsDefaultProtocolClient('convoke');
    Menu.setApplicationMenu(null);
    preferences = createPreferences({ dataDir, normalizeMcpServers });
    conversationStorage = createConversationStorage(dataDir);
    await conversationStorage.acquire();
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
      const media = details?.mediaTypes;
      callback(isMainRenderer(contents, details) &&
        (permission === 'fullscreen' || permission === 'local-fonts' || permission === 'media' && media?.length === 1 && media[0] === 'audio'));
    });
    session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
      isMainRenderer(contents, details) &&
        (permission === 'fullscreen' || permission === 'local-fonts' || permission === 'media' && details.mediaType === 'audio')
    );
    registerIpc();
    workspaceReady = initializeWorkspace();
    await Promise.all([createWindow(), workspaceReady]);
  }).catch(async error => {
    if (shutdown) return;
    console.error('Convoke startup failed:', error);
    await conversationStorage?.release().catch(() => {});
    dialog.showErrorBox('Convoke could not start', error.message);
    app.exit(1);
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    dictation.cancelAll();
    speechOutput.stop();
    clearTimeout(quotaPoll);
    for (const timer of startupTasks) clearTimeout(timer);
    startupTasks.clear();
    if (!workspace) {
      shutdown = 'done';
      return;
    }
    if (shutdown === 'done') return;
    event.preventDefault();
    if (shutdown) return;
    shutdown = Promise.resolve().then(() => {
      if (pcOverlay) nativeTheme.removeListener('updated', pcOverlay.refreshAppearance);
      computerControl?.dispose();
      liveRoom?.leave();
      return Promise.all([remoteControl?.close(), workspace.close(), closeSetup(), composerDrafts.flush(), attachmentStore.close()]);
    }).finally(() => providers.close()).finally(() => workbench?.dispose()).finally(() => conversationStorage?.release()).catch(error => {
      dialog.showErrorBox('Convoke could not save its data', error.message);
    }).finally(() => {
      shutdown = 'done';
      app.quit();
    });
  });
}
