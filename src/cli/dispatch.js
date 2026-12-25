'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { questionForLane } = require('../renderer/agent-question');
const { subscriptionModels } = require('../providers/capabilities');

function catalog(providers) {
  return providers.filter(provider => provider.installed && provider.authenticated !== false &&
    !['error', 'unavailable', 'checking'].includes(provider.status)).flatMap(provider =>
    subscriptionModels(provider.models || []).filter(model => model.installed !== false).map(model => ({
      provider: provider.id, model: model.id, label: model.label || model.id,
      reasoningModes: (model.reasoningModes || []).map(option => option.id),
      serviceTiers: (model.serviceTiers || []).map(option => option.id),
      isDefault: Boolean(model.isDefault),
    })));
}

function selectModel(rows, previous, options) {
  let provider = options.provider || previous?.provider;
  if (options.model && !options.provider && !rows.some(r => r.provider === provider && r.model === options.model)) {
    const choices = rows.filter(r => r.model === options.model);
    if (choices.length > 1) throw new Error('Multiple providers have this model. Specify --provider.');
    provider = choices[0]?.provider;
  }
  if (!provider && !options.model) provider = rows[0]?.provider;
  const models = rows.filter(r => r.provider === provider);
  const model = options.model || (provider === previous?.provider && previous?.model);
  const chosen = model ? models.find(r => r.model === model) : models.find(r => r.isDefault) || models[0];
  if (!chosen) throw new Error('No matching connected model. Run convoke models or check Providers in Convoke.');
  const same = previous?.provider === provider && previous.model === chosen.model;
  const reasoningMode = options.reasoningMode ?? (same && previous.reasoningMode);
  const serviceTier = options.serviceTier ?? (same && previous.serviceTier);
  if (reasoningMode && !chosen.reasoningModes.includes(reasoningMode)) throw new Error('Unsupported reasoning level. Check convoke models.');
  if (serviceTier && !chosen.serviceTiers.includes(serviceTier)) throw new Error('Unsupported speed. Check convoke models.');
  return { provider, model: chosen.model, ...(reasoningMode && { reasoningMode }), ...(serviceTier && { serviceTier }) };
}

function projectForFolder(workspace, folder) {
  const projects = workspace.getState().projects;
  const existing = projects.find(p => p.folder && !path.relative(folder, p.folder));
  if (existing) return existing.id;
  const base = (path.basename(folder).trim() || 'Terminal').slice(0, 100);
  let name = base;
  for (let i = 2; projects.some(p => p.name.toLowerCase() === name.toLowerCase()); i++) name = base + ' ' + i;
  return workspace.createProject({ name, folder }).projects.at(-1).id;
}

function workers(chat) {
  const agents = new Map();
  function add(id, item) {
    agents.set(id, { id, label: item.label || id, status: item.status || 'idle', model: item.model });
  }
  for (const worker of chat.settings.workers || []) add(worker.id, worker);
  for (const run of chat.runs) {
    for (const agent of run.agents) if (agent.role === 'worker') add(agent.id, agent);
    for (const child of run.nativeWorkers || []) add('codex/' + child.id, child);
  }
  for (const lane of chat.agentChats || []) {
    const latest = lane.runs.at(-1);
    if (!agents.has(lane.id) || latest?.status === 'running') add(lane.id, { ...lane, status: latest?.status });
  }
  return [...agents.values()];
}

function snapshot(state, chat, agentId, runId) {
  const agents = workers(chat);
  const direct = agentId && agentId !== 'lead';
  let lane = direct ? chat.agentChats?.find(c => c.id === agentId) : chat;
  if (!lane && agents.some(agent => agent.id === agentId)) lane = { runs: [], messages: [] };
  if (!lane) throw new Error('No direct conversation with that agent.');
  const run = runId ? lane.runs.find(r => r.id === runId) : lane.runs.at(-1);
  if (runId && !run) throw new Error('That turn is no longer available.');
  const lead = run?.agents.find(a => a.id === (agentId || 'lead'));
  const pending = state.pendingApprovals?.find(a => a.conversationId === chat.id && a.runId === run?.id);
  const question = run === lane.runs.at(-1) && questionForLane(lane)?.question;
  const reply = run && lane.messages.findLast(m => m.role === 'assistant' && m.runId === run.id);
  const activity = run?.status === 'running' && run.events?.findLast(e =>
    e.type === 'commentary' && e.agentId === (agentId || 'lead'))?.text;
  // Polling only needs the last few messages. Never serialize events, provider
  // configuration, tool payloads or the rest of the workspace to a terminal.
  const messages = [];
  let remaining = 128 * 1024;
  for (let i = lane.messages.length - 1; i >= 0 && remaining > 0 && messages.length < 30; i--) {
    const { id, role, text } = lane.messages[i];
    if (!['assistant', 'user'].includes(role) || typeof text !== 'string') continue;
    messages.unshift({ id, role, runId: lane.messages[i].runId, text: text.slice(-remaining) });
    remaining -= text.length;
  }
  return { id: chat.id, title: chat.title, lead: chat.settings.lead,
    accessMode: state.accessSettings?.accessMode || 'ask', agents, messages,
    queued: lane.queuedMessages?.length || 0,
    ...(run && { run: { id: run.id, status: run.status, running: run.status === 'running',
      text: reply?.text || lead?.text || '', error: run.error || lead?.error,
      ...(activity && { activity }),
      ...(question && !question.answerPending && { question: { id: question.id, prompt: question.prompt, options: question.options || [] } }),
      ...(pending && { approval: { id: pending.id, description: [pending.title, pending.cwd, pending.command || pending.details,
        pending.justification].filter(Boolean).join('\n') } }),
    } }) };
}

async function stageFiles(store, files, ids) {
  for (const file of files) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || !(await fs.stat(file)).isFile()) throw new Error('Attach an existing file.');
    const { id } = await store.begin({ name: path.basename(file) });
    ids.push(id);
    const handle = await fs.open(file, 'r');
    try {
      for await (const bytes of handle.createReadStream({ highWaterMark: 512 * 1024, autoClose: false })) {
        await store.append({ id, bytes });
      }
      await store.finish({ id });
    } finally { await handle.close(); }
  }
}

async function remoteCommand(remote, { action, mode = 'lan', useDesktopPermissions }) {
  let current = remote.workspaceState();
  if (action === 'stop') current = await remote.setWorkspaceEnabled({ enabled: false });
  else if (action === 'start') {
    if (!['internet', 'tailscale', 'lan'].includes(mode)) throw new Error('Choose internet, tailscale or lan.');
    if (current.enabled && (current.mode !== mode || current.workspaceDesktopDefault !== (useDesktopPermissions === true))) {
      throw new Error('Remote is already active with different settings. Stop it before changing mode or permissions.');
    }
    current = await remote.setWorkspaceEnabled({ enabled: true, mode, useDesktopPermissions: useDesktopPermissions === true });
  } else if (action !== 'status') throw new Error('Choose remote start, status or stop.');
  const { enabled, status, url, error, workspaceDesktopDefault } = current;
  return { enabled, status, mode: current.mode, url, error, useDesktopPermissions: workspaceDesktopDefault };
}

function createCliDispatch({ workspace, remoteControl, attachmentStore, isShared = () => false }) {
  const visible = chat => !chat.archived && !isShared(chat);
  function find(state, id) {
    const chat = state.conversations.find(c => c.id === id && visible(c));
    if (!chat) throw new Error('Choose an active private conversation with convoke chats.');
    return chat;
  }
  function view(id, agentId, runId) {
    const state = workspace.getState();
    return snapshot(state, find(state, id), agentId, runId);
  }
  async function send(options) {
    const { id, text, cwd, followUpMode = 'queue', files = [], agentId } = options;
    if (typeof text !== 'string' || !Array.isArray(files) || (!text.trim() && !files.length) ||
        !['queue', 'steer'].includes(followUpMode)) throw new Error('Choose a message, file and valid send mode.');
    const direct = agentId && agentId !== 'lead';
    const state = workspace.getState();
    const chat = id ? find(state, id) : undefined;
    if (!chat && direct) throw new Error('Resume a chat first.');
    let lead;
    if (!direct && chat?.runs.at(-1)?.status !== 'running') {
      const previous = chat?.settings.lead || state.conversations.find(c => c.id === state.activeConversationId)?.settings.lead;
      lead = selectModel(catalog(state.providers), previous, options);
    }
    const folder = !chat && cwd ? await fs.realpath(cwd) : null;
    const ids = [];
    try {
      await stageFiles(attachmentStore, files, ids);
      const attachments = ids.length ? await attachmentStore.persist(ids) : [];
      if (chat) find(workspace.getState(), id);
      const projectId = folder ? projectForFolder(workspace, folder) : undefined;
      const clientMessageId = randomUUID();
      const result = await workspace[direct ? 'sendAgentMessage' : 'sendMessage']({
        id: id || null, text, lead, agentId, projectId, followUpMode, attachments, clientMessageId,
        requireIdle: options.requireIdle === true,
      }, null, null, { saveAsync: true, compactReceipt: true });
      if (ids.length) attachmentStore.sent(ids.splice(0));
      const target = result.conversationId || id;
      if (options.requireIdle && !direct) {
        const current = workspace.getState();
        const conversation = find(current, target);
        const runId = conversation.messages.findLast(m => m.id === clientMessageId)?.runId;
        if (!runId) throw new Error('Message submitted. Resume the conversation to follow its progress.');
        return snapshot(current, conversation, agentId, runId);
      }
      return view(target, agentId);
    } catch (error) {
      if (ids.length) {
        attachmentStore.sendFailed(ids);
        await Promise.allSettled(ids.map(id => attachmentStore.discard({ id })));
      }
      throw error;
    }
  }

  return async function dispatch(method, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Invalid command options.');
    if (method === 'remote') return remoteCommand(remoteControl, options);
    if (['models', 'send'].includes(method) && workspace.getProviderState().providerDiscoveryPending) {
      await workspace.refreshProviders({ returnState: false });
    }
    if (method === 'models') return catalog(workspace.getProviderState().providers);
    if (method === 'chats') return workspace.getState().conversations.filter(visible)
      .map(({ id, title, updatedAt, runs }) => ({ id, title, updatedAt, running: runs.at(-1)?.status === 'running' }))
      .sort((a,b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    if (method === 'send') return send(options);
    const { id, agentId, runId, questionId, approvalId, decision, text } = options;
    if (method === 'view') return view(id, agentId, runId);
    const current = view(id, agentId);
    if (method === 'answer' && current.run?.question && runId === current.run.id && current.run.question.id === questionId) {
      await workspace.answerQuestion({ id, agentId, runId, questionId, text, clientMessageId: randomUUID() }, { saveAsync: true });
    } else if (method === 'stop' && current.run?.running && current.run.id === runId) {
      workspace.cancelRun({ id, runId, allAgents: !agentId || agentId === 'lead' });
    } else if (method === 'approve' && current.run?.approval && current.run.approval.id === approvalId && ['allow','deny'].includes(decision)) {
      workspace.resolveActionApproval({ conversationId: id, id: approvalId, decision }, { returnState: false });
    } else throw new Error('Unknown command or expired turn. Refresh the chat and try again.');
    return view(id, agentId);
  };
}

module.exports = { createCliDispatch };
