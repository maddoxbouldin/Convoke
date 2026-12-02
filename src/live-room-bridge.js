'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { LiveRoom, liveRoomAddresses } = require('./live-room');

const transcriptBudget = 2_000_000;

function matchingChat(scope, chat) {
  return !chat.archived && (scope?.type === 'chat' ? chat.id === scope.id : scope?.type === 'project' && chat.projectId === scope.id);
}

function roomScope(state, value) {
  if (value?.type === 'chat') {
    const target = state.conversations.find(chat => chat.id === value.id && !chat.archived);
    if (target) return { type: 'chat', id: target.id, title: target.title.slice(0, 240) };
  } else if (value?.type === 'project') {
    const project = state.projects.find(entry => entry.id === value.id);
    if (project) return { type: 'project', id: project.id, title: project.name.slice(0, 240) };
  }
  throw new Error('Choose an active chat or project to share.');
}

function publicTranscript(state, scope) {
  const chats = state.conversations.filter(chat => matchingChat(scope, chat)).slice(0, 1000);
  let remaining = transcriptBudget;
  return { chats: chats.map(chat => {
    const now = chat.runs?.findLast(run => run.status === 'running');
    const streaming = now?.agents?.find(agent => agent.role === 'lead' && agent.text);
    const messages = streaming ? [...chat.messages, { role: 'assistant', text: streaming.text }] : chat.messages;
    const tail = [];
    for (let index = messages.length - 1; index >= 0 && tail.length < 180; index--) {
      const message = messages[index];
      if (typeof message.text !== 'string' || !message.text.trim()) continue;
      const entry = { role: message.role, content: message.text.slice(0, 64_000) };
      if (message.participant?.name) entry.author = message.participant.name;
      const size = Buffer.byteLength(JSON.stringify(entry));
      if (remaining < size) break;
      remaining -= size;
      tail.push(entry);
    }
    if (tail.length < messages.filter(message => message.text?.trim()).length) {
      tail.push({ role: 'system', content: 'Earlier messages are available on the host.' });
    }
    return { id: chat.id, title: chat.title, messages: tail.reverse() };
  }) };
}

function checkWorkerProvider(providerId) {
  if (providerId === 'claude' || providerId === 'codex') {
    throw new Error('Use an API key or a local model to offer a Live Room worker.');
  }
}

function workerSelection(state, request) {
  checkWorkerProvider(request.providerId);
  const provider = state.providers.find(entry => entry.id === request.providerId && entry.installed && entry.authenticated === true);
  const model = provider?.models?.find(entry => entry.id === request.model && !entry.creditOnly && entry.installed !== false);
  if (!model) throw new Error('Connect this provider and choose one of its available models.');
  return { provider, model };
}

function cleanName(value) {
  return String(value || '').replace(/[\x00-\x20\x7F]/g, ' ').trim().slice(0, 80) || 'Participant';
}

function createLiveRoomBridge({ workspace, providers, dataDir, tunnelCacheDir, publish, confirm, notifyError }) {
  let scope;
  let lifetime;
  let timer;
  const room = new LiveRoom({
    tunnelCacheDir: tunnelCacheDir ?? path.join(dataDir, 'Cloudflare'),
    snapshot: selection => publicTranscript(workspace.getState(), selection),
    changed(state) {
      if (state.role === 'host') {
        if (!scope) lifetime = new AbortController();
        scope = state.scope;
      } else {
        lifetime?.abort();
        lifetime = undefined;
        scope = undefined;
        clearTimeout(timer);
        timer = undefined;
      }
      publish(state);
    },
    onError: notifyError,
    async sendText(id, text, member) {
      const selection = scope;
      const signal = lifetime?.signal;
      if (!selection || !signal) throw new Error('The room ended.');
      await workspace.sendRoomText({ id, text, projectId: selection.type === 'project' ? selection.id : undefined,
        participant: { id: member.id, name: cleanName(member.name) }, hostAuthored: member.id === 'host',
        active: () => !signal.aborted, signal });
    },
    workerResult(value) {
      workspace.addRoomWorker({ ...value, name: cleanName(value.name) });
    },
    confirmWorker(request) {
      const { provider, model } = workerSelection(workspace.getState(), request);
      return confirm({ provider: provider.label || provider.id, model: model.label || model.id,
        name: cleanName(request.name), prompt: request.prompt });
    },
    async runWorker(request) {
      const { provider, model } = workerSelection(workspace.getState(), request);
      request.signal.throwIfAborted();
      const chat = room.getState().transcript.chats.find(value => value.id === request.chatId);
      const recent = [];
      let budget = 48_000;
      for (const message of (chat?.messages || []).slice(-30).reverse()) {
        const serialized = JSON.stringify(message);
        if (serialized.length > budget) break;
        budget -= serialized.length;
        recent.push(message);
      }
      const result = await providers.run({ provider: provider.id, model: model.id, signal: request.signal,
        toolsDisabled: true, accessMode: 'ask', cwd: path.join(dataDir, 'provider-workspace'),
        prompt: 'You are a text-only worker for a shared Convoke conversation. Answer the approved request using the supplied transcript as background.\n\n' +
          'Recent shared messages\n' + JSON.stringify(recent.reverse()) + '\n\nApproved request\n' + request.prompt,
        sessionInfo: { conversationId: 'live-room-peer', runId: randomUUID(), callId: randomUUID(),
          phase: 'live-room-worker', agentId: 'remote-worker', agentLabel: 'Live Room worker' },
      });
      return result.text.slice(0, 64_000);
    },
  });

  function refreshSoon() {
    if (!scope || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!scope) return;
      const state = workspace.getState();
      if (scope.type === 'chat' && !state.conversations.some(chat => matchingChat(scope, chat))) {
        room.leave();
        notifyError('The shared chat was archived or removed.');
        return;
      }
      void room.refresh().catch(() => notifyError('Convoke could not refresh the shared transcript.'));
    }, 260);
    timer.unref();
  }

  return {
    isShared: chat => matchingChat(scope, chat), refreshSoon,
    state: () => room.getState(), addresses: liveRoomAddresses,
    host: ({ scope: selection, address, name, transport } = {}) => room.host({ scope: roomScope(workspace.getState(), selection),
      address, transport, name: cleanName(name || 'Host') }),
    join: ({ invite, name } = {}) => room.join({ invite, name: cleanName(name || 'Guest') }),
    leave: () => room.leave(), send: payload => room.send(payload),
    contribute({ models } = {}) {
      if (!Array.isArray(models) || models.length > 40) throw new Error('Choose up to 40 available models.');
      const state = workspace.getState();
      for (const model of models) workerSelection(state, model);
      return room.contribute({ models });
    },
    requestWorker(payload) {
      checkWorkerProvider(payload?.providerId);
      return room.requestWorker(payload);
    },
  };
}

module.exports = { createLiveRoomBridge, publicTranscript };
