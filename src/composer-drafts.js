'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

function keyFor({ conversationId = null, agentId = null }) {
  const valid = value => value === null || (typeof value === 'string' && value.length > 0 && value.length <= 200);
  if (!valid(conversationId) || !valid(agentId) || (agentId && !conversationId)) throw new Error('Invalid composer draft.');
  return JSON.stringify([conversationId, agentId]);
}

function draftText(text) {
  if (typeof text !== 'string') throw new Error('Invalid composer draft text.');
  return text;
}

function includesMessage(lane, id) {
  return Boolean(lane?.messages?.some(message => message.id === id) || lane?.queuedMessages?.some(message => message.id === id));
}

function createComposerDrafts(dataDir) {
  const filename = path.join(dataDir, 'composer-drafts.json');
  const pendingFile = filename + '.pending';
  const entries = new Map();
  let loaded;
  let dirty = false;
  let writing;

  function load() {
    loaded ??= fs.readFile(filename, 'utf8').then(contents => {
      try {
        for (const [key, entry] of JSON.parse(contents)) entries.set(key, entry);
      } catch {
        throw new Error('Convoke could not read its composer drafts.');
      }
    }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    return loaded;
  }

  function write() {
    dirty = true;
    writing ??= Promise.resolve().then(async () => {
      try {
        while (dirty) {
          dirty = false;
          if (entries.size) {
            await fs.writeFile(pendingFile, JSON.stringify([...entries]), { encoding: 'utf8', flush: true, mode: 0o600 });
            await fs.rename(pendingFile, filename);
          } else await fs.rm(filename, { force: true });
        }
      } finally {
        writing = undefined;
      }
    });
    return writing;
  }

  function setEntry(key, text, pending) {
    if (text || pending) entries.set(key, { text, pending });
    else entries.delete(key);
    return write();
  }

  async function save(address, value) {
    const key = keyFor(address);
    const text = draftText(value);
    await load();
    const current = entries.get(key);
    if ((current?.text ?? '') !== text) await setEntry(key, text, current?.pending);
  }

  async function beginSend(address, id, text) {
    const key = keyFor(address);
    draftText(text);
    await load();
    const current = entries.get(key)?.text || '';
    await setEntry(key, current === text ? '' : current, { id, text });
  }

  async function finishSend(address, id, delivered) {
    const key = keyFor(address);
    await load();
    const entry = entries.get(key);
    if (entry?.pending?.id === id) await setEntry(key, entry.text || (delivered ? '' : entry.pending.text));
  }

  async function restore(getConversations, { retainMissing = false } = {}) {
    await load();
    const drafts = [];
    if (!entries.size) return drafts;
    const conversations = getConversations();
    let changed = false;
    for (const [key, entry] of entries) {
      const [conversationId, agentId] = JSON.parse(key);
      const conversation = conversationId === null ? null : conversations.find(chat => chat.id === conversationId);
      if (conversationId !== null && !conversation) {
        if (!retainMissing) {
          entries.delete(key);
          changed = true;
        }
        continue;
      }
      let text = entry.text;
      if (entry.pending) {
        const { id, text: pendingText } = entry.pending;
        const delivered = conversationId === null ? conversations.some(chat => includesMessage(chat, id))
          : includesMessage(agentId ? conversation?.agentChats?.find(agent => agent.id === agentId) : conversation, id);
        if (!delivered) text ||= pendingText;
        if (text) entries.set(key, { text });
        else entries.delete(key);
        changed = true;
      }
      if (text) drafts.push({ conversationId, agentId, text });
    }
    if (changed) await write();
    return drafts;
  }

  async function removeConversation(conversationId) {
    await load();
    let changed = false;
    for (const key of entries.keys()) {
      if (JSON.parse(key)[0] !== conversationId) continue;
      entries.delete(key);
      changed = true;
    }
    if (changed) await write();
  }

  async function flush() {
    await loaded;
    await writing;
  }

  return { save, beginSend, finishSend, restore, removeConversation, flush };
}

module.exports = { createComposerDrafts };
