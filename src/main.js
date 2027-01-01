const setConsoleDiagnosticDirectory = require('./console-pipes').guardConsolePipes();
const { app, BrowserWindow, Tray, crashReporter, Notification, Menu, dialog, ipcMain, session, shell, clipboard, safeStorage, net, powerMonitor, powerSaveBlocker,
  screen, desktopCapturer, globalShortcut, systemPreferences, nativeTheme, protocol } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { isIP } = require('node:net');
const { isDeepStrictEqual } = require('node:util');
const { createSessionStore } = require('./session-store');
const { watchWindowPaint, watchRendererRecovery } = require('./window-paint');
const { createBackgroundTray } = require('./background-tray');
const { installEditMenu } = require('./edit-menu');
const { createImageActions } = require('./image-actions');
const { createConversationStorage } = require('./conversation-storage');
const { createProviderImport } = require('./provider-import');
const { exportConversationTransfer, importConversationTransfer } = require('./conversation-transfer');
const { collectNativeTransferFiles, nativeTransferDestination, nativeTransferFileId, rebaseNativeTransferLinks,
  restoreCodexTransferTitles } = require('./conversation-transfer-native');
const { mediaDirectory, collectTransferMedia, restoreTransferMedia } = require('./conversation-transfer-media');
const { digest } = require('./native-conversations');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createComposerDrafts } = require('./composer-drafts');
const { createQuestionNotifications, createTaskbarAttention } = require('./question-notifications');
const { checkForRelease, releasePage } = require('./release-update');
const { createWorkspace } = require('./workspace');
const { createScreenStreaming } = require('./screen-stream');
const { openMonitor } = require('./workbench/monitor-stream');
const { createCliHost } = require('./cli/host');
const { createCliDispatch } = require('./cli/dispatch');
const { packForks, desktopSnapshot: projectSnapshot } = require('./renderer/stream-updates');
const { standIn } = require('./session-deferred');
// Turns the user opened keep their full activity in later updates.
const openedRuns = new Set();
const desktopSnapshot = value => projectSnapshot(value, id => openedRuns.has(id), standIn);
const { readUsageArchive, writeUsageArchive } = require('./usage-archive');
const { writeJsonArchive } = require('./json-archive');
const { tokscaleTimeZone } = require('./usage-time-zone');
const { createProviders } = require('./providers');
const { convokeSessionRoot } = require('./providers/session-paths');
const { supportsManagedCli, installManagedCli, isCliInstalled } = require('./providers/managed-cli');
const { providerSetup, setupLabel, closeSetup } = require('./providers/setup');
const { openOriginal } = require('./providers/open-original');
const { createConnections } = require('./providers/connections');
const { createFreeAiLogin } = require('./freeai-login');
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
const exec = promisify(execFile);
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
let webPanel;
const icon = path.join(sourceRoot, 'assets', 'convoke.ico');
const appId = 'Convoke.Desktop';
const quotaPollInterval = 60_000;
const quotaBackgroundInterval = 180_000; // on screen, but another window has focus
const quotaFocusAge = 20_000;
const quotaQuietSeconds = 5;
const quotaPatience = 15_000;

app.setName('Convoke');
if (process.platform === 'win32') app.setAppUserModelId(appId);
fs.mkdirSync(dataDir, { recursive: true });
setConsoleDiagnosticDirectory(dataDir);
const chromiumDir = process.env.CONVOKE_DATA_DIR
  ? path.join(dataDir, 'Chromium')
  : path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'Convoke', 'Chromium');
app.setPath('userData', chromiumDir);
app.setPath('sessionData', chromiumDir);

// Keep a local record of anything that goes wrong. Nothing is uploaded.
crashReporter.start({ uploadToServer: false });
function recordFailure(event, details) {
  try {
    fs.appendFileSync(path.join(dataDir, 'main-errors.log'),
      JSON.stringify({ at: new Date().toISOString(), version: app.getVersion(), event, ...details }) + '\n', { mode: 0o600 });
  } catch { /* Logging must never cause a second failure. */ }
}
// A monitor records the error without changing how it is handled.
process.on('uncaughtExceptionMonitor', (error, origin) => recordFailure(origin, { error: String(error?.stack ?? error) }));
app.on('child-process-gone', (_event, { type, reason, exitCode }) => {
  if (reason !== 'clean-exit') recordFailure('child-process-gone', { type, reason, exitCode });
});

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
let screens;
let cliHost;
let backgroundTray;
let windowRecovery;
let sessionEnding = false;
const privateStore = {
  get file() { return path.join(chromiumDir, 'private-phone.bin'); },
  read() {
    if (!fs.existsSync(this.file)) return null;
    return JSON.parse(safeStorage.decryptString(fs.readFileSync(this.file)));
  },
  save(value) {
    if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'))
      throw Error('Secure credential storage unavailable.');
    const bytes = safeStorage.encryptString(JSON.stringify(value));
    fs.writeFileSync(this.file + '.tmp', bytes, {mode: 0o600});
    fs.renameSync(this.file + '.tmp', this.file);
  },
  clear() { fs.rmSync(this.file, {force:true}); }
};
const remoteQrs = new Map();
let qrEncoder;
let warmingQr = false;
let quotaPoll;
let nextQuotaPollAt;
let lastQuotaPollAt = 0;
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
const providerSites = { claude: 'https://api.anthropic.com', codex: 'https://chatgpt.com' };
// Whether the agent's service can be reached again. Any answer counts, even a refusal.
async function internetReachable(provider) {
  if (!net.isOnline()) return false;
  const sites = providerSites[provider] ? [providerSites[provider]] : [...Object.values(providerSites), 'https://api.openai.com'];
  try {
    await Promise.any(sites.map(site => net.fetch(site, { method: 'HEAD', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(8000) })));
    return true;
  } catch { return false; }
}
const dictationOptions = {
  getTrimSilence: () => preferences?.get().personalization.trimDictationSilence === true,
  runCloudRecognition: (wav, options) => cloudDictation.transcribe(wav, {
    ...options, model: preferences?.get().personalization.openAiDictationModel,
  }),
};
const dictation = createTranscriber({ ...dictationOptions, getModel: () => preferences?.get().personalization.dictationModel });
const phoneDictation = createTranscriber({ ...dictationOptions, getModel: () => 'openai' });
protocol.registerSchemesAsPrivileged([{ scheme: replyMediaScheme, privileges: { standard: true, secure: true, stream: true } }]);
const attachmentStore = createAttachmentStore(dataDir);
const providerImport = createProviderImport({ dataDir });
const replyMedia = createReplyMedia({
  directory: query => workspace.replyMediaDirectory(query), viewedLocation: query => workspace.viewedImageLocation(query),
  openAttachment: attachmentStore.openPreview,
});
const imageActions = createImageActions({ media: replyMedia, Menu, dialog, shell,
  nativeImage: require('electron').nativeImage, fileIcon: file => app.getFileIcon(file) });
const composerDrafts = createComposerDrafts(dataDir);
const activityScreenshots = createActivityScreenshots();
const speechOutput = createSpeechOutput();
const siteIcons = new Map();

function emit(channel, value) {
  if (!window || window.isDestroyed()) return;
  const contents = window.webContents;
  if (!contents.isDestroyed() && !contents.isCrashed()) contents.send('convoke:' + channel, value);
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
  const messageSuggestions = preferences.get().personalization.messageSuggestions;
  const defaults = palette.defaults[mode];
  if (backgroundColor === defaults.backgroundColor && foregroundColor === defaults.foregroundColor) return { mode, messageSuggestions };
  return { mode, messageSuggestions, background: backgroundColor, foreground: foregroundColor, blend: palette.blendScale(backgroundColor, foregroundColor) };
}

async function remoteControlSnapshot(snapshot, readCurrent) {
  if (!snapshot.url || !snapshot.enabled) {
    if (snapshot.id || snapshot.scope === 'workspace') prepareQrEncoder();
    return snapshot;
  }
  let qrImage = remoteQrs.get(snapshot.url);
  if (!qrImage) {
    qrEncoder ??= require('qrcode');
    qrImage = qrEncoder.toDataURL(snapshot.url, { width: 320, margin: 4 });
    remoteQrs.set(snapshot.url, qrImage);
    if (remoteQrs.size > 6) remoteQrs.delete(remoteQrs.keys().next().value);
  }
  const qr = await qrImage.catch(error => {
    if (remoteQrs.get(snapshot.url) === qrImage) remoteQrs.delete(snapshot.url);
    throw error;
  });
  if (remoteControl.isCurrent(snapshot)) return { ...snapshot, qr };
  const current = readCurrent();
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
    window.isVisible() && !window.isMinimized();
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
  // Let typing settle first, but never let constant use keep the limits stale.
  if (timeUntilQuiet > 0 && performance.now() - nextQuotaPollAt < quotaPatience) {
    scheduleQuotaPoll(timeUntilQuiet);
    return;
  }
  lastQuotaPollAt = performance.now();
  nextQuotaPollAt = lastQuotaPollAt + (window.isFocused() ? quotaPollInterval : quotaBackgroundInterval);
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
  // Give model discovery the first opportunity to use the provider CLIs.
  deferStartupTask(() => {
    void workspace.refreshProviders({ returnState: false })
      .catch(error => console.error('Could not check providers', error))
      .finally(() => {
        nextQuotaPollAt = performance.now();
        scheduleQuotaPoll();
      });
  }, 250);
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
  { kind: 'claude', label: 'Claude Code', group: 'Agent CLIs', authMode: 'cli', description: 'Use your Claude subscription. Convoke checks your existing sign-in first.' },
  { kind: 'codex', label: 'OpenAI Codex CLI', group: 'Agent CLIs', authMode: 'cli', description: 'Use your ChatGPT subscription. Convoke checks your existing sign-in first.' },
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
    'listProviderConversations', 'importProviderConversations', 'linkImportedConversation', 'reorderQueuedMessage', 'resumeQueue', 'removeQueuedMessage',
    'listCodexSideConversations', 'readCodexSideConversation', 'listRecoveredClaudeWorkers', 'readRecoveredClaudeWorker',
    'listCodexWorkers', 'readCodexWorker',
    'beginQueuedMessageEdit', 'cancelQueuedMessageEdit', 'editQueuedMessage', 'steerQueuedMessage', 'retryAgentMessage', 'answerQuestion',
    'setUsageLimitAutoContinue', 'continueUsageLimitedTurn',
  ];
  const actions = Object.fromEntries(methods.map(method => [method, payload => workspace[method](payload)]));
  for (const method of ['updateSettings', 'selectConversation', 'markConversationUnread', 'setConversationPinned',
    'moveConversation', 'renameConversation', 'beginQueuedMessageEdit', 'cancelQueuedMessageEdit', 'editQueuedMessage',
    'forkConversation', 'reorderQueuedMessage', 'resumeQueue', 'steerQueuedMessage', 'selectMessageVersion']) {
    actions[method] = payload => workspace[method](payload, { compact: true });
  }
  // A copy of a chat carries its whole history.
  const fork = actions.forkConversation;
  actions.forkConversation = async payload => {
    await workspace.loadTurnActivity({ id: payload?.id });
    return fork(payload);
  };
  for (const method of ['createProject', 'renameProject', 'deleteProject']) {
    actions[method] = payload => workspace[method](payload, { background: true });
  }
  actions.cancelRun = payload => { workspace.cancelRun(payload); };
  actions.answerQuestion = async payload => {
    const { followUpResult } = await workspace.answerQuestion(payload, { saveAsync: true });
    return { followUpResult };
  };
  actions.editMessage = async payload => { await workspace.editMessage(payload, { saveAsync: true }); };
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
  async function chatPhoneSnapshot(id, initial) {
    const read = () => remoteControl.state({ id });
    const snapshot = await remoteControlSnapshot(initial ?? read(), read);
    return { ...snapshot, ...remoteControl.workspaceChatActionsState(id) };
  }
  actions.remoteControlState = ({ id } = {}) => chatPhoneSnapshot(id);
  actions.loadRunActivity = async ({ id, runId } = {}) => {
    if (typeof id !== 'string' || typeof runId !== 'string') throw new Error('Choose a turn to open.');
    // Read it a file at a time, so opening a long turn does not stall the app.
    await workspace.loadTurnActivity({ id, runId });
    openedRuns.delete(runId);
    openedRuns.add(runId);
    // Only the last two stay loaded, so opening old turns cannot rebuild the backlog.
    if (openedRuns.size > 2) openedRuns.delete(openedRuns.values().next().value);
    const chat = desktopSnapshot(workspace.republishConversation({ id })).conversations.find(item => item.id === id);
    const run = [chat, ...(chat?.agentChats ?? [])].flatMap(lane => lane?.runs ?? []).find(item => item.id === runId);
    if (!run) throw new Error('This turn is no longer available.');
    return run;
  };
  actions.getComputerControlState = () => computerControl?.state() ?? null;
  actions.stopComputerControl = () => computerControl?.stop();
  actions.remoteControlSetEnabled = async payload => {
    return chatPhoneSnapshot(payload.id, await remoteControl.setEnabled(payload));
  };
  actions.remoteControlSetWorkspaceChatActions = payload => {
    remoteControl.setWorkspaceChatActions(payload);
    return chatPhoneSnapshot(payload.id);
  };
  const workspacePhoneState = () => remoteControl.workspaceState();
  actions.remoteControlWorkspaceState = () => remoteControlSnapshot(workspacePhoneState(), workspacePhoneState);
  actions.remoteControlSetWorkspaceEnabled = async payload =>
    remoteControlSnapshot(await remoteControl.setWorkspaceEnabled(payload), workspacePhoneState);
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
  actions.dragImage = payload => imageActions.drag(window, payload);
  const reportDraftError = error => console.error('Convoke could not save a composer draft:', error);
  for (const method of ['sendMessage', 'sendAgentMessage']) {
    actions[method] = async ({ attachmentIds, composerDraft, ...payload } = {}) => {
      const draft = { conversationId: payload.id, agentId: payload.agentId };
      const tracksDraft = typeof composerDraft === 'string' && Boolean(payload.clientMessageId);
      if (tracksDraft) await composerDrafts.beginSend(draft, payload.clientMessageId, composerDraft).catch(reportDraftError);
      let attachments;
      try {
        attachments = await attachmentStore.persist(attachmentIds);
        const { followUpResult, conversationId } = payload.reply
          ? await workspace.answerQuestion({ id: payload.id, agentId: payload.reply.routed ? undefined : payload.agentId,
            runId: payload.reply.runId, questionId: payload.reply.questionId, text: payload.text,
            clientMessageId: payload.clientMessageId }, { saveAsync: true, attachments, queueOnly: payload.reply.queueOnly === true })
          : await workspace[method]({ ...payload, attachments }, null, null, { saveAsync: true, compactReceipt: true });
        attachmentStore.sent(attachmentIds);
        if (tracksDraft) await composerDrafts.finishSend(draft, payload.clientMessageId, true).catch(reportDraftError);
        return { followUpResult, conversationId: conversationId ?? payload.id };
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
    actions[method] = () => workspace[method]({ returnState: false, fresh: true });
  }
  actions.siteIcon = siteIcon;
  actions.cliState = () => cliHost.state();
  actions.cliSetEnabled = payload => cliHost.setEnabled(payload);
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
    if (payload.section === 'screenStreaming') screens?.refresh();
    if (payload.section === 'appearance') pcOverlay?.refreshAppearance();
    if (payload.section === 'mcpServers') emit('mcp-servers-changed', updated.mcpServers);
    return updated;
  };
  actions.getAgentInstructions = () => preferences.getAgentInstructions();
  actions.saveAgentInstructions = payload => preferences.saveAgentInstructions(payload);
  actions.listSkills = () => preferences.listSkills();
  actions.listCodexSkills = () => providers.listCodexSkills();
  actions.saveSkill = payload => preferences.saveSkill(payload);
  actions.removeSkill = payload => preferences.removeSkill(payload);
  actions.openSkillsFolder = async () => {
    const error = await shell.openPath(preferences.skillsInbox());
    if (error) throw new Error(error);
  };
  actions.importDroppedSkills = () => preferences.importDroppedSkills();
  actions.importSkill = async () => {
    const choice = await dialog.showOpenDialog(window, { title: 'Import Markdown skills', properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }] });
    return choice.canceled ? null : preferences.importSkills(choice.filePaths);
  };
  actions.importSkillFolder = async () => {
    const choice = await dialog.showOpenDialog(window, { title: 'Import skill folders', properties: ['openDirectory', 'multiSelections', 'showHiddenFiles'] });
    return choice.canceled ? null : preferences.importSkills(choice.filePaths);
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
  actions.providerCliInstalled = ({kind} = {}) => {
    if (typeof kind !== 'string' || !supportsManagedCli(kind)) return false;
    return isCliInstalled(kind);
  };
  actions.installProviderCli = async ({ kind } = {}) => {
    if (typeof kind !== 'string' || !supportsManagedCli(kind)) throw new Error('Automatic install is unavailable for this provider.');
    return installManagedCli(kind);
  };
  actions.startProviderSetup = async ({ kind, manual } = {}) => {
    const result = await providerSetup(kind, { dataDir, manual: manual === true, openExternal: url => shell.openExternal(url) });
    if (!result.verify || shutdown) return result;
    // Login for these providers saves credentials in the CLI. A first-time
    // connection still needs to be registered before discovery can see it.
    if (['opencode-cli', 'copilot-cli', 'gemini-cli'].includes(kind)) {
      return { ...result, ...await actions.connectProvider({kind}) };
    }
    // The renderer can leave Add provider while the terminal is signing in.
    await workspace.refreshProviders({ returnState: false, afterCurrent: true });
    const provider = workspace.getProviderState().providers.find(item => item.id === kind || item.kind === kind);
    if (provider?.authenticated && provider.models?.length) void workspace.refreshUsage({ returnState: false });
    return { ...result, provider };
  };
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
  actions.providerOptions = () => {
    const { providers } = workspace.getProviderState();
    return [...connections.catalog(), ...detectedConnections].map(option => {
      const detected = providers.find(provider => provider.id === option.kind || provider.kind === option.kind);
      return { ...option, managed: supportsManagedCli(option.kind), setupLabel: setupLabel(option.kind),
        status: detected?.status, installed: detected?.installed, authenticated: detected?.authenticated };
    });
  };
  actions.connectProvider = async payload => {
    const detected = detectedConnections.find(option => option.kind === payload?.kind);
    const connected = detected ? null : await connections.add(payload);
    const id = detected?.kind || connected.id;
    let state = await workspace.refreshProviders({afterCurrent:true,
      verifiedConnection: connected?.kind === 'openai' ? connected : undefined });
    if (connected && !state.providers.some(provider => provider.id === id)) state = await workspace.refreshProviders();
    const provider = state.providers.find(item => item.id === id) ?? connected;
    const detaching = payload.kind === 'opencode-cli' && payload.freeai === false;
    if (!provider?.authenticated && !detaching) throw new Error(provider?.message || detected?.description || 'The provider could not be connected.');
    void workspace.refreshUsage({ returnState: false });
    return { provider, state };
  };
  const freeAiLogin = createFreeAiLogin({
    openExternal: url => shell.openExternal(url),
    connect: actions.connectProvider,
    request: (url, options) => net.fetch(url, options),
  });
  actions.startFreeAiLogin = freeAiLogin.start;
  actions.finishFreeAiLogin = freeAiLogin.finish;
  actions.cancelFreeAiLogin = freeAiLogin.cancel;
  app.once('before-quit', () => freeAiLogin.cancel());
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
  actions.archiveConversation = async payload => {
    const state = await workspace.archiveConversation(payload, { background: true });
    if (payload.archived) remoteControl.revoke(payload.id);
    return state;
  };
  async function previousConversationData(options) {
    try { return await conversationStorage.previousConversationData(options); }
    catch (error) {
      console.error('Could not check previous conversation storage:', error);
      return { conversations: [], unavailable: [true] };
    }
  }
  async function removeUnusedAttachments(ids, previous) {
    if (!ids.length) return;
    const older = previous ?? await previousConversationData();
    if (older.unavailable.length) return;
    // A chat whose deletion is still being saved may yet be put back.
    const retained = referencedAttachments([...workspace.getState().conversations, ...workspace.pendingRemovals(), ...older.conversations]);
    try { await attachmentStore.remove(ids.filter(id => !retained.has(id))); }
    catch (error) { console.error('Could not remove unused attachments:', error); }
  }
  actions.removeQueuedMessage = async payload => {
    const { attachmentIds } = await workspace.removeQueuedMessage(payload, { compact: true });
    if (attachmentIds.length) void removeUnusedAttachments(attachmentIds).catch(error => console.error('Could not check queued attachments:', error));
    // The state subscription already delivered the queue delta.
  };
  actions.deleteConversation = async payload => {
    const deleting = workspace.getState().conversations.find(chat => chat.id === payload?.id);
    const previous = await previousConversationData();
    const retainedInPreviousStorage = Boolean(previous.unavailable.length || previous.conversations.some(chat => chat.id === payload?.id));
    const state = await workspace.deleteConversation(payload,
      { retainArchivedLogs: retainedInPreviousStorage, background: true });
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
  let transferringConversations = false;
  const storageResult = ({ unavailable, ...result }) => ({ ...result, unavailable: unavailable.length });
  actions.getConversationStorage = async () => storageResult(await conversationStorage.status(workspace.getState().conversations));
  actions.listConversationMigration = async () => storageResult(await conversationStorage.migrationCandidates(workspace.getState().conversations));
  actions.chooseConversationStorageDirectory = async () => {
    if (choosingConversationStorage || migratingConversationStorage || transferringConversations) throw new Error('A conversation storage change is already in progress.');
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
    if (choosingConversationStorage || migratingConversationStorage || transferringConversations) throw new Error('A conversation storage change is already in progress.');
    migratingConversationStorage = true;
    try {
      const items = await conversationStorage.readSelected(entries, workspace.getState().conversations);
      return workspace.migrateConversationStorage(items);
    } finally { migratingConversationStorage = false; }
  };
  actions.workspaceInteractive = startBackgroundServices;
  actions.getWindowState = () => ({ maximized: window.isMaximized(), fullscreen: window.isFullScreen() });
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
    const cloud = preferences.get().personalization.dictationModel === 'openai';
    if (cloud && !(await cloudDictation.status()).configured) {
      throw new Error('Add an OpenAI API key in Settings → Personalization → Dictation.');
    }
    await dictation.prepare();
    // The recorder cuts speech differently for each engine.
    return { engine: cloud ? 'openai' : 'local' };
  };
  actions.transcribeAudio = ({ wav, requestId, context } = {}) => dictation.transcribe(wav, { requestId, context });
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
  actions.openLocalLink = async ({ reference, ...turn } = {}) => {
    if (turn.id) {
      const file = await replyMedia.desktopItem({ ...turn, reference }).catch(() => null);
      if (file) {
        shell.showItemInFolder(file);
        return;
      }
    }
    return openLocalLink(reference, shell);
  };
  actions.openExternal = async ({ url }) => {
    const link = new URL(url);
    if (!['https:', 'http:'].includes(link.protocol) || link.username || link.password) {
      throw new Error('Only HTTP and HTTPS links can be opened.');
    }
    await shell.openExternal(link.href);
  };
  actions.checkForRelease = () => checkForRelease(app.getVersion(), (url, options) => net.fetch(url, options));
  actions.openReleasePage = ({ tag } = {}) => shell.openExternal(releasePage(tag));
  async function protectConversationFiles(filename) {
    if (!/^sessions\.json(?:\.(?:pending|checkpoint))?$/i.test(path.basename(filename))) return;
    const directory = await fs.promises.realpath(path.dirname(filename));
    if (conversationStorage.isStorageDirectory(directory)) {
      throw new Error('Choose a different filename. Convoke uses this file for your saved conversations.');
    }
  }
  actions.exportConversation = async payload => {
    await workspace.loadTurnActivity({ id: payload?.id });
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
    await workspace.loadTurnActivity();
    const { conversations, ...metadata } = workspace.exportAllConversations({ localOnly: payload?.localOnly === true });
    await writeJsonArchive(answer.filePath, { metadata, collectionKey: 'conversations', items: conversations });
    return { saved: true, conversations: conversations.length };
  };

  function startConversationTransfer() {
    if (choosingConversationStorage || migratingConversationStorage || transferringConversations) {
      throw new Error('A conversation storage change is already in progress.');
    }
    transferringConversations = true;
  }

  async function canMoveCodexOriginals() {
    if (shutdown || !workspace.canChangeConversationStorage()) return false;
    const options = { windowsHide: true, timeout: 5000, maxBuffer: 2 * 1024 * 1024 };
    const onWindows = process.platform === 'win32';
    const executable = onWindows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe') : '/bin/ps';
    try {
      const { stdout } = await exec(executable, onWindows ? ['/FO', 'CSV', '/NH'] : ['-axo', 'comm='], options);
      const active = onWindows ? /^"(?:codex|chatgpt)\.exe",/im
        : /(?:^|\/)(?:codex|chatgpt)(?:[\t ]*| Helper(?: \([^)]*\))?)$/im;
      return !active.test(stdout) && !shutdown && workspace.canChangeConversationStorage();
    } catch { return false; }
  }

  actions.conversationArchiveStatus = () => workspace.conversationArchiveStatus();
  actions.exportConversationArchive = async ({ moveOriginals, stopActive } = {}) => {
    startConversationTransfer();
    try {
      const name = 'Convoke Conversations.zip';
      const defaultPath = process.platform === 'win32' && fs.existsSync('D:\\') ? path.join('D:\\', name) : name;
      const answer = await dialog.showSaveDialog(window, {
        title: 'Export conversation ZIP', defaultPath, filters: [{ name: 'ZIP archive', extensions: ['zip'] }],
      });
      if (answer.canceled || !answer.filePath) return { cancelled: true };
      if (path.extname(answer.filePath).toLowerCase() !== '.zip') throw new Error('Choose a ZIP filename.');
      await workspace.stopConversationArchiveRuns({ stopActive: stopActive === true });
      await workspace.loadTurnActivity();
      const snapshot = workspace.exportAllConversations();
      const previous = await previousConversationData({ includeProjects: true });
      const chatIds = new Set(snapshot.conversations.map(chat => chat.id));
      const projectIds = new Set(snapshot.projects.map(project => project.id));
      for (const chat of previous.conversations) {
        if (!chatIds.has(chat.id)) { snapshot.conversations.push(chat); chatIds.add(chat.id); }
      }
      for (const project of previous.projects ?? []) {
        if (!projectIds.has(project.id)) { snapshot.projects.push(project); projectIds.add(project.id); }
      }
      const result = await exportConversationTransfer(answer.filePath, {
        snapshot, attachmentDirectory: path.join(dataDir, 'Attachments'),
        collectNative: conversations => collectNativeTransferFiles(conversations, { providerImport, dataDir }),
        collectMedia: conversations => collectTransferMedia(conversations, { openFile: replyMedia.openPhoneFile }),
        moveOriginals: moveOriginals === true, mayMove: canMoveCodexOriginals,
      });
      if (previous.unavailable.length) result.warnings.push('Some previous Convoke storage folders could not be read.');
      return result;
    } finally { transferringConversations = false; }
  };

  async function addNativeOnlyCodexChats(sessions) {
    const wanted = new Set(sessions.filter(item => item.provider === 'codex').map(item => digest('codex:' + item.nativeId.toLowerCase())));
    if (!wanted.size) return 0;
    const { conversations } = await workspace.listProviderConversations({ providerId: 'codex' });
    const ids = conversations.filter(chat => wanted.has(chat.id) && !chat.imported).map(chat => chat.id);
    let count = 0;
    for (let start = 0; start < ids.length; start += 100) {
      const result = await workspace.importProviderConversations({ providerId: 'codex', ids: ids.slice(start, start + 100), linkNative: true });
      count += result.imported;
    }
    return count;
  }

  actions.importConversationArchive = async () => {
    startConversationTransfer();
    function requireIdle() {
      if (shutdown || !workspace.canChangeConversationStorage()) throw new Error('Finish active chats and leave shared chats before importing a ZIP.');
    }
    try {
      const answer = await dialog.showOpenDialog(window, {
        title: 'Import conversation ZIP', properties: ['openFile'], filters: [{ name: 'ZIP archive', extensions: ['zip'] }],
      });
      if (answer.canceled || !answer.filePaths[0]) return { cancelled: true };
      requireIdle();
      return await importConversationTransfer(answer.filePaths[0], {
        attachmentDirectory: path.join(dataDir, 'Attachments'),
        mediaDirectory: path.join(dataDir, mediaDirectory), restoreMedia: restoreTransferMedia,
        nativeDestination(item) {
          if (nativeTransferFileId(item.provider, item.relativePath) !== item.nativeId.toLowerCase()) throw new Error('Invalid native session filename in ZIP.');
          return nativeTransferDestination(item.provider, item.relativePath, { dataDir, createDirectories: true });
        },
        async rebaseLinks(conversations, restored, projects) {
          await rebaseNativeTransferLinks(conversations, restored, { dataDir });
          let missingProjects = 0;
          for (const project of projects) {
            if (!project.folder) continue;
            if (typeof project.folder === 'string' && path.isAbsolute(project.folder) &&
              (await fs.promises.stat(project.folder).catch(() => null))?.isDirectory()) continue;
            delete project.folder;
            missingProjects++;
          }
          return { missingProjects };
        },
        installConversations(items) {
          requireIdle();
          return workspace.migrateConversationStorage(items, { skipNativeDuplicates: true });
        },
        importUnlistedCodex: addNativeOnlyCodexChats,
        restoreCodexTitles: files => restoreCodexTransferTitles(files, { dataDir, signal: AbortSignal.timeout(20_000) }),
      });
    } finally { transferringConversations = false; }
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
  actions.webPanel = payload => webPanel(payload);
  const startupActions = new Set(['webPanel', 'getPreferences', 'getWindowState', 'minimizeWindow', 'toggleWindowMaximize', 'closeWindow',
    'checkForRelease', 'openReleasePage']);
  for (const [method, action] of Object.entries(actions)) {
    ipcMain.handle('convoke:' + method, (event, payload) => {
      if (event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame) {
        throw new Error('Convoke only accepts requests from its main window.');
      }
      if (startupActions.has(method)) return action(payload);
      return workspaceReady.then(() => action(payload)).then(result => {
        // Selection already published the newly selected history. A revision
        // acknowledgement lets a renderer that missed it request a fresh copy.
        if (method === 'selectConversation' && Number.isSafeInteger(result?.baseRevision)) {
          return { baseRevision: result.revision, revision: result.revision, conversations: [] };
        }
        return desktopSnapshot(result);
      });
    });
  }
}

function macMenu() {
  const action = (label, command, accelerator) => ({
    label, accelerator, click: () => emit('menu-command', command),
  });
  const separator = { type: 'separator' };
  return Menu.buildFromTemplate([
    { label: app.name, submenu: [
      { role: 'about' }, separator, action('Settings…', 'settings', 'Cmd+,'), separator,
      { role: 'services' }, separator, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
      separator, { role: 'quit' },
    ] },
    { label: 'File', submenu: [
      action('New Chat', 'new-chat', 'Cmd+N'), action('Create Project…', 'create-project', 'Cmd+Shift+N'),
      separator, action('Export Chat as JSON…', 'export-chat'), action('Export All Conversations as JSON…', 'export-all-chats'),
      separator, { role: 'close' },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      action('Toggle Sidebar', 'toggle-sidebar', 'Cmd+Shift+S'), action('Toggle Right Panel', 'toggle-right-panel'),
      action('Search Chats…', 'search-chats', 'Cmd+Shift+F'), action('Archived Chats', 'archived-chats'),
      separator, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, separator, { role: 'togglefullscreen' },
    ] },
    { role: 'windowMenu' },
  ]);
}

const taskbarAttention = process.platform === 'win32'
  ? createTaskbarAttention(() => window, require('electron').nativeImage) : null;
const questionNotifications = createQuestionNotifications({
  attention: taskbarAttention,
  Notification,
  open(target) {
    if (!window || window.isDestroyed() || shutdown) return;
    showWindow();
    emit('open-question', target);
  },
});

function showWindow() {
  if (shutdown) return;
  if (!window || window.isDestroyed()) {
    if (workspaceReady) void createWindow().catch(error => console.error('Could not reopen the window:', error));
    return;
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  if (window.webContents.isCrashed()) windowRecovery?.reload();
}

function flushWorkspace() {
  void workspace?.flush().catch(error => console.error('Convoke data error', error));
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
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 16, y: 17 } }
      : { frame: false, icon }),
    backgroundColor: appearance.backgroundColor,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false,
    },
  });
  const owner = window;
  installEditMenu(owner, Menu, params => imageActions.menu(owner, params));
  webPanel = require('./web-panel').createWebPanel(owner, emit);
  const report = (event, details = {}) => {
    const diagnostic = JSON.stringify({ at: new Date().toISOString(), version: app.getVersion(), event, ...details }) + '\n';
    void fs.promises.appendFile(path.join(dataDir, 'renderer-recovery.log'), diagnostic, { mode: 0o600 }).catch(() => {});
  };
  if (process.platform === 'win32') watchWindowPaint(owner, { app, screen, powerMonitor, report });
  if (process.platform === 'win32') {
    owner.on('session-end', flushWorkspace);
    // Sign-out and installers must be able to close the app.
    owner.on('query-session-end', () => { sessionEnding = true; });
    backgroundTray?.attach(owner);
  }
  const publishWindowState = () => {
    if (window === owner && !owner.isDestroyed()) emit('window-state', { maximized: owner.isMaximized(), fullscreen: owner.isFullScreen() });
  };
  owner.on('enter-full-screen', publishWindowState);
  owner.on('leave-full-screen', publishWindowState);
  owner.on('maximize', publishWindowState);
  owner.on('unmaximize', publishWindowState);
  owner.on('restore', publishWindowState);
  if (taskbarAttention) owner.on('focus', taskbarAttention.clear);
  // Coming back to the window should show current numbers almost at once.
  // A quota check can start provider CLI processes, so give focus a moment to settle.
  owner.on('focus', () => {
    if (nextQuotaPollAt !== undefined) {
      nextQuotaPollAt = Math.min(nextQuotaPollAt, Math.max(performance.now(), lastQuotaPollAt + quotaFocusAge));
    }
    scheduleQuotaPoll(1000);
  });
  owner.on('restore', () => scheduleQuotaPoll(1000));
  owner.on('show', () => scheduleQuotaPoll(1000));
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
  windowRecovery = watchRendererRecovery(owner, {
    report, dialog, rendererUrl, stopping: () => shutdown || window !== owner,
    onGone() {
      dictation.cancelAll();
      workbench?.browserViewport({ bounds: null });
    },
  });
  window.once('ready-to-show', () => window?.show());
  window.once('closed', () => {
    window = undefined;
    app.quit();
  });
  return owner.loadURL(rendererUrl);
}

async function initializeWorkspace() {
  const store = createSessionStore(conversationStorage.directory, { journalQueues: true });
  const savedState = await store.loadAsync({ reuseActivity: true, deferActivity: true });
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
    emit('local-progress', detail);
  } });
  if (['win32', 'darwin'].includes(process.platform)) {
    const input = createPcInput({ screen, desktopCapturer, systemPreferences,
      allowMainWindow(hwnd) {
        // Recheck the live owner on discovery and again before dispatching input.
        // Never target the stop overlay, a different copy, or a pending approval.
        if (!window || window.isDestroyed() || !window.isEnabled() || !workspace || workspace.hasPendingApproval()) return false;
        if (process.platform === 'darwin') return window.isFocused();
        const handle = window.getNativeWindowHandle();
        return BigInt(hwnd) === (handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE()));
      },
    });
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
    onTurnCatalog: row => workspace?.updateNativeCatalog(row),
    onUsage: (id, windows) => workspace?.observeUsage(id, windows),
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
      if (name === 'browser_visit') {
        return openAgentBrowser({ url: args.url, conversationId, signal })
          .then(tab => workbench.browserInteract({ name: 'browser_status', tab: tab.id, conversationId, signal }));
      }
      return workbench.browserInteract({ name, ...args, conversationId, signal });
    },
    webFetch: (url, options) => net.fetch(url, { ...options, credentials: 'omit' }),
  }), sessionRoot });
  const publishWorkspaceUpdate = state => {
    emit('state', packForks(desktopSnapshot(state)));
    if (!shutdown) questionNotifications.update(state);
    liveRoom?.refreshSoon();
  };
  workspace = createWorkspace({
    store, savedState, loadSelectedActivity: true, dataDir, providers, sessionRoot, providerImport,
    getGitPreferences: () => preferences.get().git,
    getNativePreferences: () => preferences.get().personalization,
    getSessionPreferences: () => preferences.get().personalization,
    checkConnection: internetReachable,
    usageTimeZone: tokscaleTimeZone,
    isShared: chat => liveRoom?.isShared(chat) === true,
    orchestrator: createOrchestrator({
      providers,
      openBrowser: openAgentBrowser,
      getInstructions: text => preferences.promptInstructions(text),
      suggestMessages: () => preferences.get().personalization.messageSuggestions,
      logNativeUsage: () => preferences.get().personalization.logNativeUsage === true,
    }),
    publish: publishWorkspaceUpdate,
    publishConversationUpdates: publishWorkspaceUpdate,
    publishProviderState: state => emit('provider-state', state),
    reportError: error => console.error('Convoke data error', error),
  });
  questionNotifications.update(workspace.getState(), true);
  powerMonitor.on('resume', workspace.scheduleUsageContinuations);
  // Keep the computer awake while agents work. The display can still turn off.
  let agentSleepBlocker;
  setInterval(() => {
    const busy = workspace.hasPendingWork?.() === true;
    if (busy && agentSleepBlocker === undefined) agentSleepBlocker = powerSaveBlocker.start('prevent-app-suspension');
    else if (!busy && agentSleepBlocker !== undefined) {
      powerSaveBlocker.stop(agentSleepBlocker);
      agentSleepBlocker = undefined;
    }
  }, 15_000).unref?.();
  // Streamed output may be waiting on a slow save timer. Sleep and Windows
  // sign-out do not go through quit.
  powerMonitor.on('suspend', flushWorkspace);
  if (process.platform !== 'win32') powerMonitor.on('shutdown', flushWorkspace);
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
  const phoneListeners = new Set();
  let phoneSleepBlocker;
  screens = createScreenStreaming({
    screen, powerMonitor, settings: () => preferences.get().screenStreaming,
    open: (display, config, signal) => openMonitor({
      BrowserWindow, screen, desktopCapturer, systemPreferences, display, config, signal,
    }),
  });
  remoteControl = createRemoteControl({
    screens,
    privateStore,
    openPhoneFile: replyMedia.openPhoneFile,
    openPhoneImage: id => attachmentStore.openPreview(id, true),
    async transcribePhoneAudio(wav, { signal }) {
      if (!(await cloudDictation.status()).configured) {
        throw Object.assign(new Error('OpenAI dictation is not configured.'), { code: 'PHONE_DICTATION_NO_KEY' });
      }
      return phoneDictation.transcribe(wav, { signal });
    },
    workspace, attachmentStore, getAppearance: phoneAppearance, tunnelCacheDir: path.join(chromiumDir, 'Cloudflare'),
    openConversation(id) {
      workspace.selectConversation({ id }, { compact: true });
      emit('phone-chat-opened', { id });
    },
    onChange: state => {
      if (['starting', 'ready', 'reconnecting'].includes(state.status)) phoneListeners.add(state.scope);
      else phoneListeners.delete(state.scope);
      if (phoneListeners.size && phoneSleepBlocker === undefined) {
        phoneSleepBlocker = powerSaveBlocker.start('prevent-app-suspension');
      } else if (!phoneListeners.size && phoneSleepBlocker !== undefined) {
        powerSaveBlocker.stop(phoneSleepBlocker);
        phoneSleepBlocker = undefined;
      }
      if (state.status !== 'ready') remoteQrs.clear();
      emit('remote-control-state', state);
    },
  });
  cliHost = createCliHost({
    dataDir,
    launch: { executable: process.execPath, args: app.isPackaged ? [] : [sourceRoot],
      ...(process.env.CONVOKE_DATA_DIR && { dataDir }) },
    dispatch: createCliDispatch({ workspace, remoteControl, attachmentStore,
      isShared: chat => liveRoom?.isShared(chat) === true }),
  });
  void cliHost.resume().catch(error => console.error('Could not start Convoke CLI:', error));
  workbench = createWorkbench({
    dataDir,
    resolveCwd: conversationId => workspace.workbenchDirectory({ id: conversationId }),
    getGitPreferences: () => preferences.get().git,
    getParentWindow: () => window,
    onChange: detail => emit('workbench-change', detail),
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const invite = argv.find(isLiveRoomInvite);
    if (invite) receiveInvite(invite);
    showWindow();
  });

  app.whenReady().then(async () => {
    void attachmentStore.cleanup().catch(error => console.error('Could not remove unfinished attachment drafts:', error));
    session.defaultSession.protocol.handle(replyMediaScheme, replyMedia.serve);
    if (process.platform === 'win32' && app.isPackaged && !process.env.CONVOKE_DATA_DIR) app.setAsDefaultProtocolClient('convoke');
    Menu.setApplicationMenu(process.platform === 'darwin' ? macMenu() : null);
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
    if (process.platform === 'win32') {
      backgroundTray = createBackgroundTray({ Tray, Menu, icon,
        isEnding: () => Boolean(shutdown) || sessionEnding,
        show: showWindow, reload: () => { showWindow(); windowRecovery?.reload(); }, quit: () => app.quit(),
        chats: () => workspace?.trayChats() ?? { active: [], recent: [] },
        openChat: id => {
          showWindow();
          try {
            workspace.selectConversation({ id }, { compact: true });
            emit('phone-chat-opened', { id });
          } catch (error) { console.error('Could not open the chat:', error); }
        },
        newChat: () => { showWindow(); emit('menu-command', 'new-chat'); },
        openSettings: () => { showWindow(); emit('menu-command', 'settings'); },
        stopAgents: () => {
          try { workspace?.stopAllTurns(); } catch (error) { console.error('Could not stop the agents:', error); }
        } });
    }
    workspaceReady = initializeWorkspace();
    await Promise.all([createWindow(), workspaceReady]);
    // Once the app has settled, so reading old logs does not slow opening it.
    setTimeout(() => void workspace?.countEarlierUsage()
      .catch(error => console.error('Could not count earlier usage:', error)), 20_000).unref?.();
    if (fs.existsSync(privateStore.file) && !remoteControl.workspaceState().enabled) {
      void remoteControl.setWorkspaceEnabled({enabled:true, mode:'tailscale', remember:true, useDesktopPermissions:false})
        .catch(() => console.warn('Could not resume private phone access.'));
    }
  }).catch(async error => {
    if (shutdown) return;
    console.error('Convoke startup failed:', error);
    await conversationStorage?.release().catch(() => {});
    dialog.showErrorBox('Convoke could not start', error.message);
    app.exit(1);
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    questionNotifications.close();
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
      screens?.close();
      return Promise.all([cliHost?.close(), remoteControl?.close(), workspace.close(), closeSetup(), composerDrafts.flush(), attachmentStore.close()]);
    }).finally(() => providers.close()).finally(() => workbench?.dispose()).finally(() => conversationStorage?.release()).catch(error => {
      dialog.showErrorBox('Convoke could not save its data', error.message);
    }).finally(() => {
      shutdown = 'done';
      backgroundTray?.destroy();
      app.quit();
    });
  });
}
