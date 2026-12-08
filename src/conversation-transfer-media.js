'use strict';

const path = require('node:path');
const { savedVersions } = require('./message-versions');
const { phoneReference } = require('./reply-media');
const { hasReference, visitReferences } = require('./renderer/markdown');

const mediaDirectory = 'Conversation Media';
const mediaFilename = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.[a-z0-9]+$/i;

function* mediaSources(conversation) {
  for (const lane of [conversation, ...(conversation.agentChats ?? [])]) {
    for (const history of [lane, ...savedVersions(lane)]) {
      const runs = new Map((history.runs ?? []).map(run => [run.id, run]));
      for (const message of history.messages ?? []) {
        if (message.role !== 'assistant' || typeof message.text !== 'string') continue;
        if (!message.runId) {
          yield { messageId: message.id, text: message.text };
          continue;
        }
        const run = runs.get(message.runId);
        const agentId = lane === conversation ? run?.agents?.find(agent => agent.role === 'lead')?.id : lane.id;
        if (agentId) yield { messageId: message.id, runId: message.runId, agentId, text: message.text };
      }
      for (const run of runs.values()) {
        for (const agent of run.agents ?? []) {
          if (agent.role !== 'reviewer' && typeof agent.text === 'string') {
            yield { runId: run.id, agentId: agent.id, text: agent.text };
          }
        }
      }
    }
  }
}

function ownerKey({ runId, agentId, messageId }) {
  return JSON.stringify([runId ?? null, runId ? agentId : null, messageId ?? null]);
}

async function collectTransferMedia(conversations, { openFile }) {
  const files = [];
  let missing = 0;
  for (const conversation of conversations) {
    const seen = new Set();
    const opened = new Map();
    for (const { text, ...owner } of mediaSources(conversation)) {
      const references = [];
      const ownerId = ownerKey(owner);
      visitReferences(text, reference => {
        const key = JSON.stringify([ownerId, reference]);
        if (seen.has(key)) return false;
        seen.add(key);
        const info = phoneReference(reference);
        if (info && info.kind !== 'folder') references.push({ reference, filename: info.name });
        return false;
      });
      for (const { reference, filename } of references) {
        // The same answer can be stored both in the assistant message and the run transcript.
        const key = JSON.stringify([owner.runId, owner.agentId, owner.runId ? null : owner.messageId, reference]);
        let sourcePath = opened.get(key);
        if (sourcePath === undefined) {
          try {
            const result = await openFile({ id: conversation.id, ...owner, reference });
            if (result) {
              await result.handle.close();
              sourcePath = result.file;
            }
          } catch { /* A linked artifact can disappear or leave the allowed workspace. */ }
          opened.set(key, sourcePath ?? null);
          if (!sourcePath) missing++;
        }
        if (sourcePath) files.push({ descriptor: { conversationId: conversation.id, ...owner, reference, filename }, sourcePath });
      }
    }
  }
  return { files, missing };
}

function restoreTransferMedia(conversations, descriptors) {
  const byChat = new Map(conversations.map(chat => [chat.id, chat]));
  const owners = new Map();
  const bindings = new Map();
  for (const { conversationId, runId, agentId, messageId, reference, filename } of descriptors) {
    const chat = byChat.get(conversationId);
    const declared = phoneReference(reference);
    if (!chat || !declared || declared.kind === 'folder' || typeof filename !== 'string' || !mediaFilename.test(filename) ||
        path.extname(filename).toLowerCase() !== path.extname(declared.name).toLowerCase()) {
      throw new Error('The conversation ZIP has an invalid linked file.');
    }
    if (!owners.has(chat)) {
      const sources = new Map();
      for (const { text, ...owner } of mediaSources(chat)) {
        const key = ownerKey(owner);
        if (!sources.has(key)) sources.set(key, []);
        sources.get(key).push(text);
      }
      owners.set(chat, sources);
    }
    const owner = { ...(runId && { runId, agentId }), ...(messageId && { messageId }) };
    const sources = owners.get(chat).get(ownerKey(owner));
    if (!sources?.some(text => hasReference(text, reference))) throw new Error('The ZIP links a file outside its conversation.');
    const entries = bindings.get(chat) ?? new Map();
    const key = JSON.stringify([ownerKey(owner), reference]);
    if (entries.has(key)) throw new Error('The conversation ZIP repeats a linked file.');
    entries.set(key, { ...owner, reference, filename });
    bindings.set(chat, entries);
  }
  for (const chat of conversations) {
    delete chat.transferMedia;
    const entries = bindings.get(chat);
    if (entries) chat.transferMedia = [...entries.values()];
  }
}

function archivedMediaLocation(conversation, { runId, agentId, messageId, reference }, dataDir) {
  const match = conversation.transferMedia?.find(item => item.reference === reference && item.runId === runId &&
    (runId ? item.agentId === agentId && (!item.messageId || item.messageId === messageId) : item.messageId === messageId));
  if (!match || !mediaFilename.test(match.filename)) return null;
  return { root: path.join(dataDir, mediaDirectory), requested: match.filename };
}

module.exports = { mediaDirectory, collectTransferMedia, restoreTransferMedia, archivedMediaLocation };
