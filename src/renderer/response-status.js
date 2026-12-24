'use strict';

(() => {
  const activeStatuses = new Set(['planning', 'queued', 'running']);
  const toolLabels = new Map([
    ['command_activity', 'Running a command…'],
    ['web_search_activity', 'Searching the web…'],
    ['image_generation_activity', 'Generating an image…'],
    ['mcp_tool_activity', 'Using an MCP tool…'],
    ['computer_activity', 'Using the computer…'],
  ]);
  const finishingLabels = {
    planning: 'Preparing the next step…',
    review: 'Finishing the action review…',
    worker: 'Finishing the report…',
  };

  function label(run, agentId = 'lead', status = run?.status) {
    if (run?.status !== 'running' || !activeStatuses.has(status)) return '';
    if (status === 'queued') return 'Queued…';
    if (run.contextCompaction?.status === 'running') return 'Compacting context…';

    const agent = run.agents?.find(item => item.id === agentId);
    if (status === 'planning' || agent?.status === 'planning') return 'Planning this turn…';
    const approvals = run.approvals?.filter(item => item.agentId === agentId) ?? [];
    if (approvals.some(item => item.status === 'pending' && item.kind === 'computer_start')) return 'Waiting for your PC Control approval…';
    if (approvals.some(item => item.status === 'pending')) return 'Waiting for your approval…';
    if (approvals.some(item => item.status === 'reviewing')) return 'Waiting for an action review…';

    const events = (run.events ?? []).filter(event => event.agentId === agentId || agentId === 'lead' && event.agentId == null);
    const start = events.findLastIndex(event => event.type === 'provider_call_started');
    const call = events[start];
    const next = events.slice(start + 1).filter(event => !call?.callId || !event.callId || event.callId === call.callId);
    const finished = next.findLast(event => event.type === 'provider_call_finished');
    if ((agentId === 'lead' || agent?.role === 'lead') && (call?.phase !== 'coordination' || finished)) {
      const workers = run.agents?.filter(item => item.role === 'worker' && item.status === 'running').length ?? 0;
      if (workers) return `Waiting for ${workers} sub-agent${workers === 1 ? '' : 's'}…`;
    }
    if (finished?.status === 'failed') return 'Handling a model error…';
    if (finished?.status === 'cancelled') return 'Stopping…';
    if (finished) return finishingLabels[call?.phase] ?? 'Finishing the response…';
    if (call?.phase === 'planning') return 'Planning this turn…';
    if (call?.phase === 'review' || agent?.role === 'reviewer') return 'Reviewing an action…';

    const tools = new Map();
    let modelActivity = '';
    let completedStep = false;
    let reasoningSection;
    let reconnectingWorkspace = false;
    for (const event of next) {
      if (event.type === 'status' && event.code === 'codex_workspace_routing_retry') reconnectingWorkspace = true;
      if (event.type === 'status' && event.code === 'codex_workspace_connected') reconnectingWorkspace = false;
      let toolLabel = toolLabels.get(event.type);
      if (toolLabel) {
        const id = event.commandId ?? event.searchId ?? event.activityId ?? event.id ?? event.type;
        if (event.type === 'mcp_tool_activity' && event.listing) toolLabel = 'Listing MCP tools…';
        if (event.type === 'mcp_tool_activity' && event.server === 'Sound') {
          toolLabel = event.tool === 'sound.get_audio_result' ? 'Checking audio…' : 'Generating audio…';
        }
        if (event.type === 'computer_activity' && event.title === 'Capturing the desktop') toolLabel = 'Capturing the desktop…';
        if (event.type === 'computer_activity' && event.title === 'Starting PC Control') toolLabel = 'Starting PC Control…';
        if (event.status === 'running') tools.set(id, toolLabel);
        else {
          tools.delete(id);
          completedStep = true;
        }
        modelActivity = '';
      } else if (event.type === 'reasoning_status' && event.status === 'started' ||
          event.type === 'reasoning_delta' && event.text?.trim()) {
        modelActivity = 'Thinking…';
        reasoningSection = event.sectionId;
      } else if (event.type === 'reasoning_status' && event.status === 'completed') {
        if (modelActivity === 'Thinking…' && event.sectionId === reasoningSection) {
          modelActivity = '';
          completedStep = true;
        }
      } else if (event.type === 'text_delta' && event.text?.trim()) {
        modelActivity = 'Streaming a response…';
      } else if (event.type === 'assistant_commentary_delta' && event.text?.trim()) {
        modelActivity = 'Streaming an update…';
      } else if (event.type === 'assistant_commentary' || event.type === 'workspace_file' || event.type === 'action_approval') {
        modelActivity = '';
        completedStep = true;
      }
    }
    if (tools.size) return [...tools.values()].at(-1);
    if (modelActivity) return modelActivity;
    if (reconnectingWorkspace) return 'Reconnecting to your ChatGPT workspace…';
    if (call?.phase === 'coordination') return 'Working on your follow-up…';
    if (call?.phase === 'synthesis') return 'Combining sub-agent reports…';
    if (!call) return 'Starting this turn…';
    return completedStep ? 'Preparing the next part…' : 'Preparing a reply…';
  }

  // The inline answer already shows new text arriving. A trailing activity
  // line is useful for tools and pending work, not for the answer itself.
  function inlineLabel(run, agentId, status, text) {
    const activity = label(run, agentId, status);
    if (text?.trim() && (activity === 'Streaming a response…' || activity === 'Finishing the response…')) return '';
    return activity;
  }

  function render(text, mark) {
    const line = document.createElement('p');
    line.className = 'thinking';
    line.setAttribute('role', 'status');
    if (mark) {
      mark.setAttribute('aria-hidden', 'true');
      line.append(mark);
    }
    line.append(text);
    return line;
  }

  const responseStatus = { label, inlineLabel, render };
  if (typeof module === 'object' && module.exports) module.exports = responseStatus;
  else window.convokeResponseStatus = responseStatus;
})();
