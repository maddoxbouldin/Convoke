const { contextBridge, ipcRenderer, webFrame } = require('electron');

// Keep the frame check inside the isolated preload, outside the page API.
// Two frames give Chromium a chance to paint between the callbacks.
if (process.platform === 'win32') {
  let frame;
  ipcRenderer.on('convoke:check-paint', (_event, id) => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        frame = undefined;
        ipcRenderer.send('convoke:painted', id);
      });
    });
  });
}

const methods = [
  'getState', 'refreshProviders', 'refreshUsage', 'createConversation', 'selectConversation', 'markConversationUnread', 'createProject', 'renameProject', 'deleteProject', 'setConversationPinned',
  'moveConversation', 'renameConversation', 'updateSettings', 'updateAccessSettings', 'sendMessage', 'sendAgentMessage', 'cancelRun', 'forkConversation', 'editMessage', 'chooseFolder',
  'selectMessageVersion',
  'listProviderConversations', 'importProviderConversations', 'linkImportedConversation', 'openOriginalConversation', 'syncNativeConversation', 'reorderQueuedMessage', 'resumeQueue', 'removeQueuedMessage',
  'listCodexSideConversations', 'readCodexSideConversation', 'listRecoveredClaudeWorkers', 'readRecoveredClaudeWorker',
  'listCodexWorkers', 'readCodexWorker',
  'beginQueuedMessageEdit', 'cancelQueuedMessageEdit', 'editQueuedMessage', 'steerQueuedMessage', 'retryAgentMessage', 'answerQuestion',
  'setUsageLimitAutoContinue', 'continueUsageLimitedTurn',
  'exportConversation', 'exportAllConversations', 'exportUsage', 'importUsage', 'openExternal', 'copyText', 'prepareDictation', 'transcribeAudio', 'cancelDictationAudio', 'readAloud', 'stopReadAloud',
  'getDictationApiKeyStatus', 'setDictationApiKey', 'getDictationModels', 'downloadDictationModel',
  'workspaceInteractive', 'getWindowState', 'minimizeWindow', 'toggleWindowMaximize', 'closeWindow', 'editWindow',
  'getComputerControlState', 'stopComputerControl', 'loadRunActivity',
  'archiveConversation', 'deleteConversation', 'resolveActionApproval',
  'siteIcon',
  'checkForRelease', 'openReleasePage',
  'beginAttachment', 'appendAttachment', 'finishAttachment', 'stageSelection', 'discardAttachment', 'attachmentPreview', 'activityScreenshot', 'replyMedia', 'dragImage',
  'getComposerDrafts', 'saveComposerDraft',
  'getConversationStorage', 'chooseConversationStorageDirectory', 'listConversationMigration', 'migrateConversations',
  'conversationArchiveStatus', 'exportConversationArchive', 'importConversationArchive',
  'cliState', 'cliSetEnabled',
  'getPreferences', 'updatePreferences', 'getAgentInstructions', 'saveAgentInstructions', 'openSkillsFolder', 'importDroppedSkills', 'listSkills', 'listCodexSkills', 'saveSkill', 'removeSkill', 'importSkill', 'testMcpServer',
  'importSkillFolder', 'listPlugins', 'importPlugin', 'updatePlugin', 'removePlugin',
  'providerOptions', 'providerCliInstalled', 'installProviderCli', 'startProviderSetup', 'connectProvider', 'disconnectProvider', 'localDiscover', 'localBrowse', 'localPull', 'localCancel',
  'startFreeAiLogin', 'finishFreeAiLogin', 'cancelFreeAiLogin',
  'gitStatus', 'gitDiff', 'createWorktree', 'pullRequest', 'mergeBranch', 'pushBranch', 'toolsState',
  'terminalOpen', 'terminalRun', 'terminalStop', 'terminalClose', 'terminalRename', 'terminalRead', 'terminalInput', 'terminalResize',
  'browserOpen', 'browserFocus', 'browserClose', 'browserNavigate', 'browserViewport',
  'liveRoomState', 'liveRoomAddresses', 'liveRoomHost', 'liveRoomJoin', 'liveRoomLeave',
  'liveRoomSend', 'liveRoomContribute', 'liveRoomRequestWorker', 'liveRoomTakeInvite',
  'remoteControlState', 'remoteControlSetEnabled', 'remoteControlWorkspaceState', 'remoteControlSetWorkspaceEnabled',
  'remoteControlSetWorkspaceChatActions',
];

const api = Object.fromEntries(methods.map(method => [
  method, payload => ipcRenderer.invoke('convoke:' + method, payload),
]));

function subscribe(channel, callback) {
  if (typeof callback !== 'function') throw new TypeError('A state callback is required.');
  const listener = (_event, state) => callback(state);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

api.webPanel = payload => ipcRenderer.invoke('convoke:webPanel', payload);
api.onWebPanel = callback => subscribe('convoke:web-panel', callback);
api.platform = process.platform;
api.getPageZoom = () => webFrame.getZoomFactor();
api.onOpenQuestion = callback => subscribe('convoke:open-question', callback);
api.onMenuCommand = callback => subscribe('convoke:menu-command', callback);
api.onState = callback => subscribe('convoke:state', callback);
api.onProviderState = callback => subscribe('convoke:provider-state', callback);
api.onMcpServersChanged = callback => subscribe('convoke:mcp-servers-changed', callback);
api.onWindowState = callback => subscribe('convoke:window-state', callback);
api.onComputerControlState = callback => subscribe('convoke:computer-control-state', callback);
api.onWorkbenchChange = callback => subscribe('convoke:workbench-change', callback);
api.onLocalProgress = callback => subscribe('convoke:local-progress', callback);
api.onLiveRoomState = callback => subscribe('convoke:live-room-state', callback);
api.onLiveRoomInvite = callback => subscribe('convoke:live-room-invite', callback);
api.onLiveRoomError = callback => subscribe('convoke:live-room-error', callback);
api.onRemoteControlState = callback => subscribe('convoke:remote-control-state', callback);
api.onPhoneChatOpened = callback => subscribe('convoke:phone-chat-opened', callback);

let localLinkError;
api.onLocalLinkError = callback => { localLinkError = callback; };
window.addEventListener('click', event => {
  if (!event.isTrusted || event.defaultPrevented) return;
  const button = event.target.closest?.('button[data-local-markdown-path]');
  if (!button) return;
  event.preventDefault();
  const { localMarkdownPath: reference, replyFileId: id, replyFileRunId: runId, replyFileAgentId: agentId, replyFileMessageId: messageId } = button.dataset;
  void ipcRenderer.invoke('convoke:openLocalLink', { reference, id, runId, agentId, messageId })
    .catch(error => localLinkError?.(error.message));
});

contextBridge.exposeInMainWorld('convoke', api);
