'use strict';

const { randomUUID } = require('node:crypto');

function copyHistory(lane, messages) {
  const active = new Set(lane.runs.filter(run => run.status === 'running').map(run => run.id));
  const kept = messages.filter(message => !active.has(message.runId));
  const ids = new Set(kept.map(message => message.runId));
  return {
    messages: kept,
    runs: lane.runs.filter(run => ids.has(run.id)).map(run => ({ ...run, inherited: true })),
  };
}

// Independent lanes may overlap. Only include a foreign turn after its final content existed.
function historyAt(lane, at, inclusive) {
  const before = value => value && (inclusive ? value <= at : value < at);
  const done = new Set(lane.runs.filter(run => run.status !== 'running' && before(run.finishedAt)).map(run => run.id));
  return copyHistory(lane, lane.messages.filter(message => before(message.createdAt) && (!message.runId || done.has(message.runId))));
}

function agentConfig(agent) {
  const { id, label, instructions, provider, model, reasoningMode, serviceTier } = agent;
  return { id, label, instructions: instructions || '', provider, model, ...(serviceTier && { serviceTier }), ...(reasoningMode ? { reasoningMode } : {}) };
}

function findTarget(conversation, { messageId, agentId, runId }, editing) {
  const lane = agentId ? conversation.agentChats?.find(item => item.id === agentId) : conversation;
  const role = editing ? 'user' : 'assistant';
  let index = -1;
  if (lane) {
    index = messageId ? lane.messages.findIndex(message => message.id === messageId && message.role === role)
      : lane.messages.findLastIndex(message => message.role === role && (!runId || message.runId === runId));
  }
  if (index >= 0) {
    const message = lane.messages[index];
    return { lane, index, message, run: lane.runs.find(run => run.id === message.runId), at: message.createdAt };
  }
  if (agentId && runId && !messageId && !editing) {
    const run = conversation.runs.find(item => item.id === runId);
    const report = run?.agents.find(agent => agent.id === agentId && agent.role === 'worker' && agent.status === 'completed');
    const index = conversation.messages.findIndex(message => message.runId === runId && message.role === 'user');
    if (report?.text && index >= 0) {
      const at = report.events?.findLast(event => event.type === 'agent_status' && event.status === 'completed')?.at || run.finishedAt || run.createdAt;
      return { lane, run, report, index, message: conversation.messages[index], at };
    }
  }
  throw new Error(editing ? 'Choose a user message to edit.' : 'Choose a completed response to fork.');
}

function makeBranch(source, { messageId, agentId, runId }, editing = false, background = false) {
  if (agentId === 'lead') agentId = undefined;
  if (editing && !messageId) throw new Error('Choose a user message to edit.');
  const target = findTarget(source, { agentId, messageId, runId }, editing);
  const { lane, message, run, report, index, at } = target;
  const prefix = sourceLane => {
    const messages = sourceLane.messages.slice(0, index + (editing ? 0 : 1));
    if (editing && message.followUpMode === 'steer' && run) {
      // Earlier inputs from the same run predate this correction. Its assistant
      // answer and final agent states depend on the correction and belong to the source.
      return copyHistory(sourceLane, messages.map(item => {
        if (item.runId !== run.id) return item;
        const { runId, followUpMode, ...earlierInput } = item;
        return earlierInput;
      }));
    }
    return copyHistory(sourceLane, messages);
  };
  let mainHistory;
  if (report) mainHistory = copyHistory(source, source.messages.slice(0, index));
  else if (!agentId) mainHistory = prefix(source);
  else mainHistory = historyAt(source, at, !editing);
  const selectedRunSettings = !agentId && run?.settings;
  const settings = structuredClone(selectedRunSettings || source.settings);
  settings.accessMode = 'ask';
  settings.reviewCommands = false;
  if (!agentId && run?.model) settings.lead = structuredClone(run.model);
  const now = new Date().toISOString();
  const branch = {
    id: randomUUID(), title: 'Fork of ' + source.title, projectId: source.projectId,
    workspaceId: source.workspaceId || source.id, createdAt: now, updatedAt: now, settings,
    branchOf: { conversationId: source.id, ...(agentId ? { agentId } : {}),
      ...(report ? {} : { messageId: message.id }), ...(run ? { runId: run.id } : {}) },
    ...mainHistory,
  };
  const chats = [];
  for (const original of source.agentChats || []) {
    if (report && original.id === agentId) continue;
    const history = original === lane ? prefix(original) : historyAt(original, at, !editing);
    if (!history.messages.length && original !== lane) continue;
    chats.push({ ...agentConfig(original), title: original.title, ...history });
  }
  if (agentId) {
    const worker = report || run?.agents.find(agent => agent.id === agentId) || lane;
    const config = agentConfig({ ...worker, ...(!report && run?.model) });
    const configuredIndex = settings.workers.findIndex(agent => agent.id === agentId);
    if (configuredIndex >= 0) settings.workers[configuredIndex] = { ...config };
    if (report) {
      // A worker may finish before the parent run. Copy only this completed result.
      const inheritedId = randomUUID();
      const prior = lane ? historyAt(lane, at, true) : { messages: [], runs: [] };
      const finished = {
        id: inheritedId, sourceRunId: run.id, inherited: true, status: 'completed', createdAt: run.createdAt, finishedAt: at,
        model: { provider: config.provider, model: config.model, ...(config.serviceTier && { serviceTier: config.serviceTier }), ...(config.reasoningMode ? { reasoningMode: config.reasoningMode } : {}) },
        agents: [report], events: report.events || [], usage: { ...report.usage },
      };
      prior.runs.push(finished);
      prior.messages.push({ ...structuredClone(message), id: randomUUID(), runId: inheritedId },
        { id: randomUUID(), runId: inheritedId, role: 'assistant', text: report.text, createdAt: at });
      chats.push({ ...config, title: lane?.title || config.label, ...prior });
    } else {
      const selected = chats.find(chat => chat.id === agentId);
      delete selected.serviceTier;
      delete selected.reasoningMode;
      Object.assign(selected, config);
    }
  }
  if (chats.length) branch.agentChats = chats;
  return background ? copyBranch(branch) : structuredClone(branch);
}

// Fork history is session data (plain records, arrays and immutable strings).
// Copy the containers independently, yielding even within a single large run.
async function copyBranch(branch) {
  const copies = new Map();
  const todo = [];
  function copy(value) {
    if (!value || typeof value !== 'object') return value;
    if (copies.has(value)) return copies.get(value);
    const result = Array.isArray(value) ? value.slice() : { ...value };
    copies.set(value, result);
    todo.push(result);
    return result;
  }
  const result = copy(branch);
  while (todo.length) {
    await new Promise(resolve => setImmediate(resolve));
    const deadline = performance.now() + 5;
    do {
      const record = todo.pop();
      for (const key of Object.keys(record)) record[key] = copy(record[key]);
    } while (todo.length && performance.now() < deadline);
  }
  return result;
}

module.exports = { makeBranch };
