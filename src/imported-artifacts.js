'use strict';

const { digest, nativeIdPattern } = require('./native-conversations');

// Call only for a source the provider metadata identifies as an artifact. Older
// imports set titleEdited themselves, so compare to the original import title.
function canArchiveImportedCodexArtifact(chat, { nativeId, sourceTitle } = {}, { activeConversationId, hasChild, isShared } = {}) {
  if (!chat?.id || chat.id === activeConversationId || hasChild || isShared || chat.archived || chat.archivedImportedArtifact || chat.pinned ||
      chat.branchOf || chat.markedUnread || chat.localTitleEdited || chat.annotations?.length || chat.queuedMessages?.length ||
      chat.messageVersions?.length || chat.agentChats?.length || chat.settings?.workers?.length ||
      !Array.isArray(chat.runs) || chat.runs.length || !Array.isArray(chat.messages)) return false;

  if (typeof nativeId !== 'string' || !nativeIdPattern.test(nativeId)) return false;
  const imported = chat.importedFrom;
  const originalTitle = imported?.title ?? sourceTitle;
  const link = chat.nativeSessions?.codex;
  const id = nativeId.toLowerCase();
  if (imported?.providerId !== 'codex' || imported.id !== digest('codex:' + id) ||
      typeof originalTitle !== 'string' || !originalTitle || chat.title !== originalTitle ||
      !link?.adopted || link.handedOff || (link.kind && link.kind !== 'codex') ||
      typeof link.id !== 'string' || link.id.toLowerCase() !== id ||
      Object.keys(chat.nativeSessions).length !== 1) return false;

  return chat.messages.every(message => {
    const source = message?.nativeSource;
    return source?.providerId === 'codex' && typeof source.id === 'string' && source.id.toLowerCase() === id &&
      !message.runId && !message.attachments?.length && !message.annotations?.length;
  });
}

module.exports = { canArchiveImportedCodexArtifact };
