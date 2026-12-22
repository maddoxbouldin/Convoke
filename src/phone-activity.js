'use strict';

const phases = new Set(['direct', 'agent_chat', 'worker', 'synthesis', 'planning', 'review']);
const states = new Set(['started', 'running', 'queued', 'planning', 'completed', 'succeeded', 'failed', 'cancelled',
  'canceled', 'interrupted', 'waiting_for_input', 'approved', 'denied', 'pending', 'reviewing', 'skipped', 'idle']);
const activityTypes = new Set(['command_activity', 'web_search_activity', 'workspace_file', 'browser_opened',
  'mcp_tool_activity', 'computer_activity', 'convoke_chat_message', 'action_approval']);
const chatDeliveryStates = new Set(['sent', 'steering', 'steered', 'not_delivered']);
// Only fixed UI labels may cross the phone boundary. Never forward a window
// title, raw provider error, screenshot reference or typed text here.
const computerLabels = new Set(['Capturing the desktop', 'Viewed a desktop screenshot', 'Could not capture the desktop',
  'Starting PC Control', 'PC Control could not start', 'Started Computer Use', 'Stopped Computer Use',
  'Computer input did not complete', 'Could not activate the window', 'Could not minimize the window',
  'Focused a window', 'Restored and focused a window', 'Restored a window, focus unconfirmed', 'Minimized a window']);
const timingTypes = new Set(['provider_call_started', 'provider_call_finished', 'usage', 'agent_status']);
const publicTextTypes = new Set(['text_delta', 'assistant_commentary_delta', 'assistant_commentary']);
const fileActions = new Set(['created', 'edited', 'deleted', 'renamed', 'read']);
const checklistStates = new Set(['pending', 'in_progress', 'completed']);
const idPattern = /^[a-z0-9_-]{1,160}$/i;
const MAX_SCAN = 1500;
const LIVE_EVENTS = 180;
const ARCHIVED_EVENTS = 100;
const LIVE_TEXT = 24_000;
const ARCHIVED_TEXT = 8_000;
const MAX_FILES = 12;
const MAX_CHECKLIST_ITEMS = 16;

function identifier(value) {
  return typeof value === 'string' && idPattern.test(value) ? value : undefined;
}

function field(value, limit) {
  return typeof value === 'string' && value ? value.slice(0, limit) : undefined;
}

function date(value) {
  return typeof value === 'string' && value.length <= 32 && /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? value : undefined;
}

function number(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function usage(value) {
  if (!value || ![value.inputTokens, value.outputTokens, value.totalTokens, value.estimatedTokens].some(item => number(item) !== undefined)) return undefined;
  return { inputTokens: number(value.inputTokens), outputTokens: number(value.outputTokens), totalTokens: number(value.totalTokens),
    ...(number(value.estimatedTokens) !== undefined && { estimatedTokens: number(value.estimatedTokens) }) };
}

function basename(value) {
  if (typeof value !== 'string' || !value || value.length > 4096) return undefined;
  const name = value.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1)?.slice(0, 180);
  return name && name !== '.' && name !== '..' && !/[\x00-\x1f]/.test(name) ? name : undefined;
}

function files(value, includePatch) {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, MAX_FILES).flatMap(file => {
    if (!fileActions.has(file?.action)) return [];
    const path = basename(file.path);
    if (!path) return [];
    return [{ action: file.action, path, from: file.action === 'renamed' ? basename(file.from) : undefined,
      kind: file.kind === 'directory' ? 'directory' : 'file', added: number(file.added), removed: number(file.removed),
      ...(includePatch && { patch: typeof file.patch === 'string' ? file.patch : undefined, truncated: file.truncated === true }) }];
  });
}

function checklist(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_CHECKLIST_ITEMS).flatMap(item => {
    const text = field(item?.text, 220);
    return text && checklistStates.has(item.status) ? [{ status: item.status, text }] : [];
  });
}

function safeEvents(run, agentId, live, includePatch = false) {
  const ids = new Map();
  // These identifiers are meaningful only for grouping. Native adapters can use
  // arbitrary strings, so use locally generated aliases rather than echo them.
  function groupId(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return undefined;
    if (!ids.has(value)) ids.set(value, String(ids.size));
    return ids.get(value);
  }

  const events = [];
  let taskList;
  let reasoning;
  let call;
  const textLimit = live ? LIVE_TEXT : ARCHIVED_TEXT;
  for (const entry of (run.events ?? []).slice(-MAX_SCAN)) {
    if (!entry || (entry.agentId ?? 'lead') !== agentId) continue;
    const { type, status, phase } = entry;
    const event = {
      type, agentId, status: states.has(status) || type === 'convoke_chat_message' && chatDeliveryStates.has(status) ? status : undefined,
      phase: phases.has(phase) ? phase : undefined,
      callId: groupId(entry.callId), sectionId: groupId(entry.sectionId), at: date(entry.at), updatedAt: date(entry.updatedAt)
    };
    if (type === 'checklist' || type === 'checklist_updated') {
      if (phase !== 'planning' && phase !== 'review') taskList = { ...event, type: 'checklist', items: checklist(entry.items) };
      continue;
    }
    if (type === 'reasoning_status' || type === 'reasoning_delta') {
      const section = (event.callId ?? call ?? '') + ':' + (event.sectionId ?? '');
      if (status === 'completed') {
        if (reasoning === section) reasoning = undefined;
        events.push({ ...event, type: 'reasoning_status', status: 'completed' });
      } else if (reasoning !== section) {
        reasoning = section;
        events.push({ ...event, type: 'reasoning_status', status: 'started' });
      }
      continue;
    }
    if (type === 'provider_call_started') call = event.callId;
    if (timingTypes.has(type)) {
      if (type !== 'usage') reasoning = undefined;
      events.push({ ...event, usage: usage(entry.usage) });
      continue;
    }
    if (phase === 'planning' || phase === 'review') continue;
    if (publicTextTypes.has(type)) {
      const text = field(entry.text, textLimit);
      if (!text) continue;
      reasoning = undefined;
      const last = events.at(-1);
      if (type !== 'assistant_commentary' && last?.type === type && last.callId === event.callId && last.sectionId === event.sectionId &&
          (type === 'text_delta' || event.sectionId != null)) {
        last.text = (last.text + text).slice(0, textLimit);
        last.updatedAt = event.updatedAt ?? event.at;
      } else events.push({ ...event, text });
      continue;
    }
    if (type === 'user_question') {
      const prompt = field(entry.question?.prompt, 1600);
      if (prompt) events.push({ ...event, question: { id: groupId(entry.question.id), prompt } });
      reasoning = undefined;
      continue;
    }
    if (!activityTypes.has(type)) continue;
    reasoning = undefined;
    const activityId = groupId(entry.commandId ?? entry.searchId ?? entry.activityId ?? entry.id ?? entry.messageId);
    if (type === 'command_activity') events.push({ ...event, commandId: activityId, exitCode: number(entry.exitCode), files: files(entry.files, includePatch) });
    else if (type === 'workspace_file') {
      const path = basename(entry.path);
      if (path) events.push({ ...event, path, kind: entry.kind === 'directory' ? 'directory' : 'file' });
    } else if (type === 'mcp_tool_activity') events.push({ ...event, activityId, listing: entry.listing === true });
    else if (type === 'computer_activity') events.push({ ...event, activityId,
      title: computerLabels.has(entry.title) ? entry.title : 'Used the computer' });
    else events.push({ ...event, activityId });
  }
  let remaining = textLimit;
  const slice = events.slice(-(live ? LIVE_EVENTS : ARCHIVED_EVENTS) + (taskList ? 1 : 0));
  for (let index = slice.length - 1; index >= 0; index--) {
    const event = slice[index];
    if (!event.text) continue;
    event.text = event.text.slice(0, remaining);
    remaining -= event.text.length;
  }
  if (taskList) slice.push(taskList);
  return slice;
}

function phoneTurn(run, agentId = 'lead', { live = run?.status === 'running', modelDisplay } = {}) {
  const id = identifier(run?.id);
  if (!id) return undefined;
  const source = run.agents?.find(agent => agent.id === agentId);
  const selection = source?.provider ? source : run.model;
  const provider = identifier(selection?.provider);
  const status = agentId !== 'lead' && !live && states.has(source?.status) ? source.status : run.status;
  return {
    id, status: states.has(status) ? status : 'idle', agentId,
    createdAt: date(run.createdAt), finishedAt: date(run.finishedAt),
    events: safeEvents(run, agentId, live),
    agents: source ? [{ id: agentId, role: agentId === 'lead' ? 'lead' : 'worker', provider,
      status: states.has(source.status) ? source.status : undefined, usage: usage(source.usage) }] : undefined,
    model: provider ? { provider } : undefined, modelDisplay, usage: agentId === 'lead' ? usage(run.usage) : undefined
  };
}

// Only called after authentication, active chat scope and desktop permission checks.
function phoneChanges(run) {
  let budget = 256 * 1024;
  const changes = [];
  const seen = new Set();
  for (const event of safeEvents(run, 'lead', false, true).reverse()) {
    if (!event.files?.length || seen.has(event.commandId)) continue;
    if (event.commandId != null) seen.add(event.commandId);
    for (const file of [...event.files].reverse()) {
      if (file.action === 'read' || file.kind === 'directory') continue;
      const raw = file.patch || '';
      const start = raw.search(/^@@ -[0-9]/m);
      const hunk = start < 0 ? '' : raw.slice(start, start + budget);
      budget -= hunk.length;
      changes.push({ path: file.path, action: file.action, patch: hunk,
        truncated: file.truncated || (start >= 0 && start + hunk.length < raw.length) });
    }
  }
  return changes.reverse();
}

module.exports = { phoneTurn, phoneChanges };
