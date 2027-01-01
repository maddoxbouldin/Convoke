'use strict';

window.convokeAgentTabs = (() => {
  const mainId = 'main';
  const tabList = document.getElementById('agent-tabs');
  const workerMenuButton = document.getElementById('agent-turn-workers');
  const workerMenu = document.getElementById('agent-turn-workers-menu');
  const showUnderline = window.convokeTabUnderline(tabList);
  const panes = document.getElementById('chat-panes');
  const deck = document.getElementById('chat-deck');
  const dropZones = document.getElementById('chat-drop-zones');
  const paneArea = dropZones.parentElement;
  const storage = document.getElementById('chat-pane-storage');
  const mainContent = document.getElementById('main-conversation');
  const announcement = document.getElementById('chat-layout-status');
  const positions = ['left', 'middle', 'right'];
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const slots = [...panes.querySelectorAll('.chat-pane')].map(element => ({
    element,
    content: element.querySelector('.chat-pane-content'),
    title: element.querySelector('.chat-pane-title'),
    close: element.querySelector('.chat-pane-close'),
    returnTool: null,
  }));
  const working = new Set(['planning', 'queued', 'running']);
  const finished = new Set(['completed', 'failed', 'cancelled', 'waiting_for_input']);
  const completedWork = new Set(['completed', 'failed', 'cancelled', 'skipped']);
  const nativePollActive = 1000;
  const nativePollIdle = 5000;
  const emptyHistory = [];
  const transcriptPageSize = window.convokeTranscriptPagination.pageSize;
  const drafts = new Map();
  const pendingAgentSends = new Map();
  const dictationErrors = new Map();
  const tabElements = new Map();
  const conversations = new Map();
  const agentPanes = new Map();

  let context;
  let chatKey;
  let layout;
  let tabs = new Map();
  let drag = null;
  let tabTrack;
  let dropIndexPreview = -1;
  let incomingMarker;
  let incomingToolFrame;
  let suppressClick = null;
  let mainVisible = true;
  let selectedChat;
  let selectedTab;
  let workerMenuSignature;

  function make(tag, className, label) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (label != null) element.textContent = label;
    return element;
  }

  function glyph(id) {
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-' + id);
    icon.append(use);
    return icon;
  }

  function tabId(id) {
    return 'chat-tab-' + encodeURIComponent(id);
  }

  function action(label, icon, className) {
    const button = make('button', className);
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.append(glyph(icon));
    return button;
  }

  function laneList(conversation) {
    if (Array.isArray(conversation?.agentChats)) return conversation.agentChats;
    return Object.values(conversation?.agentChats ?? {});
  }

  function activeRun(lane) {
    return lane?.runs?.findLast(run => working.has(run.status));
  }

  function runningAgent(tab) {
    return activeRun(tab?.lane) ?? tab?.reports?.findLast(({ run, agent }) =>
      run.status === 'running' && agent.role === 'worker' && working.has(agent.status))?.run;
  }

  function busyAgent(tab) {
    return Boolean(tab?.nativeWorkerId && working.has(tab.status) || runningAgent(tab));
  }

  function collectCodexWorkers(conversation) {
    const workers = new Map();
    const add = (worker, live = false) => {
      if (typeof worker?.id !== 'string' || !worker.id) return;
      const id = worker.id.toLowerCase();
      const previous = workers.get(id);
      const latest = !previous || !previous.updatedAt || worker.updatedAt >= previous.updatedAt;
      const next = latest ? { ...previous, ...worker } : { ...worker, ...previous };
      // Use the discovered file revision to refresh open transcripts at the scan cadence.
      next.fileRevision = live ? previous?.fileRevision : worker.updatedAt || worker.status;
      workers.set(id, { ...next, id, label: next.label || next.title || 'Codex sub-agent', provider: 'codex' });
    };
    for (const worker of layout?.discoveredCodexWorkers ?? []) add(worker);
    const lanes = laneList(conversation);
    for (const lane of [conversation, ...lanes]) {
      for (const run of lane?.runs ?? []) {
        for (const worker of run.nativeWorkers ?? []) add(worker, true);
      }
    }
    for (const lane of lanes) {
      if (!lane.nativeWorkerId) continue;
      const id = lane.nativeWorkerId.toLowerCase();
      const run = activeRun(lane) ?? lane.runs?.at(-1);
      const previous = workers.get(id);
      if (!previous) add({ id, model: lane.model, reasoningMode: lane.reasoningMode, label: lane.label, updatedAt: run?.createdAt }, true);
      const worker = workers.get(id);
      worker.directRun = run;
      worker.directLane = lane;
    }
    return workers;
  }

  function buildTabs(conversation) {
    const mainRun = activeRun(conversation) ?? conversation?.runs?.at(-1);
    const unanswered = window.convokeAgentQuestion.unanswered;
    const mainQuestion = conversation?.archived ? null : window.convokeAgentQuestion.questionForLane(conversation);
    const mainStatus = mainQuestion && !mainQuestion.question.answerPending ? 'waiting_for_input' : mainRun?.status;
    const entries = new Map([[mainId, { id: mainId, label: 'Main', status: mainStatus }]]);
    const update = (id, data) => {
      if (!id || id === mainId || id === 'lead') return;
      entries.set(id, { ...entries.get(id), ...data, id });
    };
    for (const config of conversation?.settings?.workers ?? []) update(config.id, config);
    for (const run of conversation?.runs ?? []) {
      for (const agent of run.agents ?? []) {
        if (agent.role === 'lead') continue;
        const reports = entries.get(agent.id)?.reports ?? [];
        reports.push({ agent, run });
        update(agent.id, { ...agent, reports });
      }
    }
    for (const lane of laneList(conversation)) {
      for (const run of lane.runs ?? []) {
        for (const agent of run.agents ?? []) {
          if (agent.role === 'reviewer') update(agent.id, { ...agent, reports: [{ agent, run }] });
        }
      }
    }
    for (const config of conversation?.settings?.workers ?? []) update(config.id, { ...config, manual: true });
    for (const lane of laneList(conversation)) {
      if (lane.nativeWorkerId) continue;
      const id = lane.agentId ?? lane.id;
      const running = activeRun(lane);
      const status = (running ?? lane.runs?.at(-1))?.status;
      const tab = entries.get(id);
      const report = tab?.reports?.at(-1);
      const lastDirect = lane.runs?.at(-1);
      const mainIsNewer = report && (!lastDirect || report.run.createdAt > lastDirect.createdAt);
      const question = !conversation?.archived && unanswered(lane);
      const currentStatus = question ? 'waiting_for_input'
        : running?.status ?? (working.has(tab?.status) || mainIsNewer ? tab.status : status ?? tab?.status);
      update(id, { ...lane, lane, status: currentStatus, questionKey: question ? question.question.id ?? question.runId : undefined });
    }
    const askingWorker = mainQuestion?.question.askedByAgentId;
    if (askingWorker && !window.convokeAgentQuestion.questionForLane(entries.get(askingWorker)?.lane)) {
      const tab = entries.get(askingWorker);
      update(askingWorker, {
        label: tab?.label || 'Sub-agent', questionLane: conversation,
        ...(!mainQuestion.question.answerPending && { status: 'waiting_for_input', questionKey: mainQuestion.question.id ?? mainQuestion.runId }),
      });
    }
    for (const [id, tab] of layout.recoveredWorkers) entries.set(id, tab);
    for (const worker of collectCodexWorkers(conversation).values()) {
      const id = 'codex/' + worker.id;
      const { directRun, directLane: lane, ...details } = worker;
      const directIsCurrent = directRun && (working.has(directRun.status) || !worker.updatedAt ||
        (directRun.finishedAt ?? directRun.createdAt) >= worker.updatedAt);
      const status = directIsCurrent ? directRun.status : worker.status;
      const nativeRevision = JSON.stringify([worker.fileRevision, worker.updatedAt, status, directRun?.id, directRun?.status]);
      const state = layout.nativeWorkerStates.get(id);
      const observed = state?.revision === nativeRevision ? state.result : undefined;
      const pending = pendingAgentSends.get(JSON.stringify([chatKey, id]))?.entries;
      const sending = pending && [...pending.values()].some(entry => entry.deliveryStatus);
      const question = !conversation?.archived && unanswered(lane);
      const observedStatus = observed?.status ?? status;
      entries.set(id, { ...details, id, lane, nativeWorkerId: worker.id, nativeRevision, recovered: true,
        status: question ? 'waiting_for_input' : sending && !working.has(observedStatus) ? 'running' : observedStatus,
        questionKey: question ? question.question.id ?? question.runId : undefined,
        progress: observed?.progress ?? worker.progress });
    }
    for (const tool of layout.tools) {
      const entry = workbenchTab(tool);
      if (entry) entries.set(entry.id, entry);
    }
    return entries;
  }

  function workbenchTab(tool) {
    const descriptor = window.convokeWorkbench?.getTool(tool);
    if (descriptor) return { ...descriptor, id: 'tool/' + tool, tool };
  }

  function syncLayout() {
    if (!layout) return;
    for (let index = 0; index < layout.ids.length; index++) {
      if (!tabs.has(layout.ids[index])) layout.ids[index] = null;
    }
    if (!layout.ids.some(Boolean)) layout.ids[0] = mainId;
    if (!layout.ids.includes(layout.selected)) layout.selected = layout.ids.find(Boolean);
  }

  function selectTab(id, focus = false) {
    if (!layout || !tabs.has(id)) return;
    showTab(id);
    if (!layout.ids.includes(id)) {
      const index = layout.ids.indexOf(layout.selected);
      layout.ids[index < 0 ? 0 : index] = id;
    }
    layout.selected = id;
    paint();
    focusCurrentPane();
    if (focus) tabElements.get(id)?.button.focus({ preventScroll: true });
  }

  function dockTab(id, target) {
    if (!layout || !tabs.has(id)) return;
    showTab(id);
    const source = layout.ids.indexOf(id);
    if (source >= 0) {
      [layout.ids[source], layout.ids[target]] = [layout.ids[target], layout.ids[source]];
    } else if (layout.ids[target]) {
      const free = positions.map((_, index) => index).find(index => index !== target && !layout.ids[index]);
      if (free !== undefined) layout.ids[free] = layout.ids[target];
      layout.ids[target] = id;
    } else {
      layout.ids[target] = id;
    }
    layout.selected = id;
    paint();
    focusCurrentPane();
    announcement.textContent = tabs.get(id).label + ' docked in the ' + positions[target] + ' pane.';
  }

  function dockTool(tool, target) {
    const tab = workbenchTab(tool);
    if (!layout || !tab || layout.tools.has(tool)) return;
    layout.tools.add(tool);
    tabs.set(tab.id, tab);
    layout.order.splice(target.rail ?? layout.order.length, 0, tab.id);
    if (target.pane !== undefined) dockTab(tab.id, target.pane);
    else {
      selectTab(tab.id);
      announcement.textContent = tab.label + ' moved to the main tab bar.';
    }
    tabElements.get(tab.id).button.focus({ preventScroll: true });
    tabElements.get(tab.id).button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function returnTool(id, destination = null) {
    const tab = tabs.get(id);
    if (!tab?.tool) return;
    const workbench = window.convokeWorkbench;
    workbench?.placeReturnedTool(tab.tool, destination);
    layout.tools.delete(tab.tool);
    layout.order.splice(layout.order.indexOf(id), 1);
    tabs.delete(id);
    syncLayout();
    paint();
    workbench?.selectTab(tab.tool, true);
    announcement.textContent = tab.label + ' moved to the workspace sidebar.';
  }

  function closePane(index) {
    if (layout.ids.filter(Boolean).length < 2) return;
    const id = layout.ids[index];
    layout.ids[index] = null;
    syncLayout();
    paint();
    if (id) announcement.textContent = tabs.get(id).label + ' pane closed.';
    tabElements.get(layout.selected)?.button.focus({ preventScroll: true });
  }

  function showTab(id) {
    if (layout.closed.delete(id)) layout.order.push(id);
  }

  function finishedTabs() {
    const { conversation, state } = context;
    const awaitingApproval = new Set(state?.pendingApprovals?.filter(approval => approval.conversationId === conversation?.id)
      .map(approval => approval.agentId));
    return layout.order.filter(id => {
      const tab = tabs.get(id);
      if (!tab || id === mainId || tab.tool || !completedWork.has(tab.status)) return false;
      const latest = tab.lane?.runs?.at(-1);
      return !busyAgent(tab) && !tab.questionLane && latest?.status !== 'waiting_for_input' &&
        !latest?.usageLimit?.autoContinue && !tab.lane?.queuedMessages?.length &&
        !awaitingApproval.has(id) && !agentPanes.get(id)?.pending &&
        !pendingAgentSends.has(JSON.stringify([chatKey, id]));
    });
  }

  function tabActions(id) {
    const owner = layout;
    const index = owner.order.indexOf(id);
    const closable = ids => ids.filter(other => other !== mainId);
    const close = getIds => () => {
      if (layout !== owner) return;
      const closing = new Set(getIds().filter(other => layout.order.includes(other)));
      if (!closing.size) return;
      for (const other of closing) {
        const tab = tabs.get(other);
        if (tab?.tool) layout.tools.delete(tab.tool);
        else layout.closed.add(other);
      }
      layout.ids = layout.ids.map(other => closing.has(other) ? null : other);
      if (closing.has(layout.selected) && !closing.has(id)) {
        if (!layout.ids.includes(id)) layout.ids[layout.ids.indexOf(null)] = id;
        layout.selected = id;
      }
      rebuildTabs();
      focusCurrentPane();
      tabElements.get(layout.selected)?.button.focus({ preventScroll: true });
      announcement.textContent = closing.size === 1 ? 'Tab closed.' : closing.size + ' tabs closed.';
    };
    const actions = [
      ...(id === mainId ? [] : [['Close tab', [id]]]),
      ['Close other tabs', closable(owner.order.filter(other => other !== id))],
      ['Close tabs to the right', closable(owner.order.slice(index + 1))],
    ].map(([label, ids]) => ({ label, disabled: !ids.length, run: close(() => ids) }));
    actions.push({ label: 'Close finished tabs', disabled: !finishedTabs().length, run: close(finishedTabs) });
    if (owner.closed.size) actions.push({ label: 'Reopen closed tabs', run() {
      if (layout !== owner) return;
      layout.closed.clear();
      rebuildTabs();
    } });
    return actions;
  }

  function focusCurrentPane() {
    const slot = slots[layout.ids.indexOf(layout.selected)];
    if (slot && panes.scrollWidth > panes.clientWidth) slot.element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function updateDragTarget(index) {
    if (index === dropIndexPreview) return;
    dropIndexPreview = index;
    dropZones.hidden = index < 0;
    for (const zone of dropZones.children) zone.classList.toggle('hovered', Number(zone.dataset.dropIndex) === index);
  }

  function stopTabSettling() {
    for (const record of tabElements.values()) {
      record.settle?.cancel();
      record.settle = null;
    }
  }

  function endDrag() {
    const pending = drag;
    if (!pending) return;
    drag = null;
    cancelAnimationFrame(pending.frame);
    if (pending.button.hasPointerCapture(pending.pointerId)) pending.button.releasePointerCapture(pending.pointerId);
    if (pending.active) suppressClick = pending.id;
    if (!pending.ghost) return;
    cancelAnimationFrame(pending.scrollFrame);
    pending.ghost.remove();
    pending.button.classList.remove('chat-tab-source');
    tabList.classList.remove('reordering-chat-tabs');
    for (const { button } of tabElements.values()) button.style.translate = '';
    document.documentElement.classList.remove('docking-chat-tab');
    updateDragTarget(-1);
    if (tabs.get(pending.id)?.tool) window.convokeWorkbench?.previewReturn(false);
    queueMicrotask(() => window.convokeWorkbench?.syncBrowserViewport());
  }

  function containsPoint(rect, x, y) {
    return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
  }

  function dropIndex(x, y, area = paneArea.getBoundingClientRect()) {
    if (!containsPoint(area, x, y)) return -1;
    return Math.floor((x - area.left) * positions.length / area.width);
  }

  function getTabTrack(rail) {
    if (tabTrack?.width === rail.width) return tabTrack;
    return tabTrack = {
      width: rail.width,
      gap: parseFloat(getComputedStyle(tabList).columnGap) || 0,
      entries: layout.order.map(id => {
        const { button } = tabElements.get(id);
        return { id, center: button.offsetLeft + button.offsetWidth / 2 };
      }),
    };
  }

  function tabIndexAt(x, rail, excluded) {
    const tabX = x - rail.left + tabList.scrollLeft;
    let target = 0;
    for (const { id, center } of getTabTrack(rail).entries) {
      if (id === excluded) continue;
      if (tabX < center) break;
      target++;
    }
    return target;
  }

  function toolDropTarget(x, y, rail = tabList.getBoundingClientRect()) {
    if (containsPoint(rail, x, y)) return { rail: tabIndexAt(x, rail) };
    const pane = dropIndex(x, y);
    return pane >= 0 ? { pane } : null;
  }

  function clearToolDrop() {
    cancelAnimationFrame(incomingToolFrame);
    incomingToolFrame = undefined;
    setToolMarker();
    updateDragTarget(-1);
  }

  function setToolMarker(button, placement) {
    if (incomingMarker === button && incomingMarker?.dataset.toolDrop === placement) return;
    if (incomingMarker !== button) incomingMarker?.removeAttribute('data-tool-drop');
    incomingMarker = button;
    tabList.classList.toggle('incoming-tool', Boolean(button));
    if (button) button.dataset.toolDrop = placement;
  }

  function previewToolDrop(x, y) {
    cancelAnimationFrame(incomingToolFrame);
    const rail = tabList.getBoundingClientRect();
    const target = toolDropTarget(x, y, rail);
    updateDragTarget(target?.pane ?? -1);
    if (target?.rail === undefined) {
      setToolMarker();
      return;
    }
    const atEnd = target.rail === layout.order.length;
    const marker = tabElements.get(atEnd ? layout.order.at(-1) : layout.order[target.rail]);
    setToolMarker(marker?.button, atEnd ? 'after' : 'before');
    const edge = Math.min(32, rail.width / 4);
    const step = x < rail.left + edge ? -12 : x > rail.right - edge ? 12 : 0;
    if (step && tabList.scrollWidth > tabList.clientWidth) {
      incomingToolFrame = requestAnimationFrame(() => {
        const before = tabList.scrollLeft;
        tabList.scrollLeft += step;
        if (tabList.scrollLeft !== before) previewToolDrop(x, y);
      });
    }
  }

  function previewTabOrder(target, track) {
    if (drag.previewIndex === target && drag.track === track) return;
    drag.previewIndex = target;
    drag.track = track;
    const from = layout.order.indexOf(drag.id);
    const distance = drag.width + (track?.gap ?? 0);
    for (const [index, id] of layout.order.entries()) {
      const { button } = tabElements.get(id);
      if (index > from && index <= target) button.style.translate = -distance + 'px';
      else if (target >= 0 && index < from && index >= target) button.style.translate = distance + 'px';
      else button.style.translate = '';
    }
  }

  function showDrag(x, y, scroll = true) {
    const { rail, area } = drag.bounds ??= {
      rail: tabList.getBoundingClientRect(), area: paneArea.getBoundingClientRect(),
    };
    const inRail = containsPoint(rail, x, y);
    const orderIndex = inRail ? tabIndexAt(x, rail, drag.id) : -1;
    const ghostX = inRail ? Math.max(rail.left, Math.min(x - drag.offsetX, rail.right - drag.width)) : x - drag.offsetX;
    const ghostY = inRail ? rail.top + drag.railOffsetY : y - drag.offsetY;
    if (ghostX !== drag.ghostX || ghostY !== drag.ghostY) {
      drag.ghostX = ghostX;
      drag.ghostY = ghostY;
      drag.ghost.style.transform = 'translate3d(' + ghostX + 'px, ' + ghostY + 'px, 0)';
    }
    const returnTarget = tabs.get(drag.id)?.tool ? window.convokeWorkbench?.previewReturn(true, x, y) ?? null : null;
    const onRail = returnTarget === null && inRail;
    const target = onRail || returnTarget !== null ? -1 : dropIndex(x, y, area);
    previewTabOrder(onRail ? orderIndex : -1, onRail ? tabTrack : null);
    updateDragTarget(target);

    cancelAnimationFrame(drag.scrollFrame);
    const edge = Math.min(32, rail.width / 4);
    const step = x < rail.left + edge ? -12 : x > rail.right - edge ? 12 : 0;
    if (scroll && onRail && step && tabList.scrollWidth > tabList.clientWidth) {
      drag.scrollFrame = requestAnimationFrame(() => {
        if (drag.moveX !== x || drag.moveY !== y) return;
        const before = tabList.scrollLeft;
        tabList.scrollLeft += step;
        if (tabList.scrollLeft !== before) showDrag(x, y);
      });
    }
    return drag.lastDrop = { x, y, returnTarget, orderIndex: onRail ? orderIndex : -1, target };
  }

  function paintDrag(x, y, scroll) {
    if (!drag.ghost) {
      stopTabSettling();
      const bounds = drag.sourceBounds;
      drag.width = bounds.width;
      drag.offsetX = Math.max(0, Math.min(bounds.width, drag.x - bounds.left));
      drag.offsetY = drag.y - bounds.top;
      drag.railOffsetY = bounds.top - (drag.bounds?.rail ?? tabList.getBoundingClientRect()).top;
      drag.ghost = make('div', drag.button.className + ' chat-tab-ghost');
      drag.ghost.style.width = bounds.width + 'px';
      drag.ghost.append(...[...drag.button.children].map(child => child.cloneNode(true)));
      drag.ghost.setAttribute('aria-hidden', 'true');
      document.body.append(drag.ghost);
      drag.button.classList.add('chat-tab-source');
      tabList.classList.add('reordering-chat-tabs');
      document.documentElement.classList.add('docking-chat-tab');
      void window.convokeWorkbench?.syncBrowserViewport();
    }
    return showDrag(x, y, scroll);
  }

  function moveDrag(event) {
    if (drag?.pointerId !== event.pointerId) return;
    if (event.pointerType === 'mouse' && !(event.buttons & 1)) {
      endDrag();
      return;
    }
    const { clientX, clientY } = event;
    if (!drag.active && Math.hypot(clientX - drag.x, clientY - drag.y) < 6) return;
    if (clientX === drag.moveX && clientY === drag.moveY) return;
    drag.active = true;
    drag.moveX = clientX;
    drag.moveY = clientY;
    if (!drag.frame) drag.frame = requestAnimationFrame(() => {
      drag.frame = undefined;
      paintDrag(drag.moveX, drag.moveY);
    });
  }

  function releaseDrag(event) {
    if (drag?.pointerId !== event.pointerId) return;
    if (!drag.active) {
      endDrag();
      return;
    }
    const { clientX, clientY } = event;
    const last = drag.lastDrop;
    const { returnTarget, orderIndex, target } = last?.x === clientX && last.y === clientY ? last : paintDrag(clientX, clientY, false);
    const { id, button, ghost } = drag;
    if (returnTarget !== null) {
      endDrag();
      returnTool(id, returnTarget);
      return;
    }
    if (orderIndex >= 0) {
      const previous = new Map();
      if (!reducedMotion.matches) {
        for (const [tab, record] of tabElements) {
          previous.set(tab, (tab === id ? ghost : record.button).getBoundingClientRect().left);
        }
      }
      endDrag();
      const from = layout.order.indexOf(id);
      if (orderIndex !== from) {
        const focused = document.activeElement === button;
        layout.order.splice(from, 1);
        layout.order.splice(orderIndex, 0, id);
        paintTabBar();
        if (focused) button.focus({ preventScroll: true });
        announcement.textContent = tabElements.get(id).name.textContent + ' moved to tab ' + (orderIndex + 1) + '.';
      }
      const offsets = [...previous].map(([tab, left]) => {
        const record = tabElements.get(tab);
        return [record, left - record.button.getBoundingClientRect().left];
      });
      for (const [record, offset] of offsets) {
        if (Math.abs(offset) > 1) {
          record.settle = record.button.animate({ translate: [offset + 'px', '0px'] }, { duration: 150, easing: 'ease-out' });
        }
      }
      return;
    }
    endDrag();
    if (target >= 0) dockTab(id, target);
  }

  function createTab(id) {
    const button = make('button', 'chat-tab');
    button.type = 'button';
    button.id = tabId(id);
    button.setAttribute('role', 'tab');
    button.dataset.agentTab = id;
    const icon = make('span', 'chat-tab-icon');
    const name = make('span', 'chat-tab-label');
    const status = make('span', 'chat-tab-status');
    const mark = make('span', 'manual-mark', 'manual');
    mark.hidden = true;
    button.append(icon, name, mark, status);
    button.addEventListener('click', event => {
      if (suppressClick !== id || event.detail === 0) selectTab(id);
      suppressClick = null;
    });
    button.addEventListener('dragstart', event => event.preventDefault());
    button.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0 || drag) return;
      suppressClick = null;
      drag = { id, button, pointerId: event.pointerId, x: event.clientX, y: event.clientY,
        sourceBounds: button.getBoundingClientRect(), bounds: {
          rail: tabList.getBoundingClientRect(), area: paneArea.getBoundingClientRect(),
        } };
      button.setPointerCapture(event.pointerId);
    });
    button.addEventListener('contextmenu', event => {
      if (!context.onContextMenu) return;
      event.preventDefault();
      event.stopPropagation();
      endDrag();
      context.onContextMenu(id, tabs.get(id)?.label, button, event, tabActions(id), Boolean(tabs.get(id)?.tool));
    });
    button.addEventListener('keydown', event => handleTabKey(event, id));
    return { button, icon, name, mark, status, sign: '' };
  }

  function handleTabKey(event, id) {
    if (event.ctrlKey && event.altKey && event.key === 'Backspace' && tabs.get(id)?.tool) {
      event.preventDefault();
      returnTool(id);
      return;
    }
    const direction = { ArrowLeft: 0, ArrowDown: 1, ArrowRight: 2 }[event.key];
    if (event.ctrlKey && event.altKey && direction !== undefined) {
      event.preventDefault();
      dockTab(id, direction);
      return;
    }
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const ids = layout.order;
    const index = ids.indexOf(id);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? ids.length - 1 :
      (index + (event.key === 'ArrowLeft' ? -1 : 1) + ids.length) % ids.length;
    selectTab(ids[next], true);
  }

  function paintTabBar() {
    for (const [id, record] of tabElements) {
      if (!tabs.has(id) || layout.closed.has(id)) {
        tabTrack = undefined;
        if (drag?.id === id) endDrag();
        record.button.remove();
        tabElements.delete(id);
      }
    }
    let index = 0;
    for (const id of layout.order) {
      const tab = tabs.get(id);
      let record = tabElements.get(id);
      if (!record) {
        record = createTab(id);
        tabElements.set(id, record);
      }
      if (tabList.children[index] !== record.button) {
        tabTrack = undefined;
        tabList.insertBefore(record.button, tabList.children[index] || null);
      }
      index++;
      const visible = layout.ids.indexOf(id);
      const focused = layout.selected === id;
      record.button.setAttribute('aria-selected', String(visible >= 0));
      record.button.tabIndex = focused ? 0 : -1;
      record.button.classList.toggle('selected', focused);
      if (visible >= 0) record.button.setAttribute('aria-controls', slots[visible].element.id);
      else record.button.removeAttribute('aria-controls');
      const sign = JSON.stringify([tab.label, tab.provider, tab.status, tab.serviceTier, tab.tool, tab.manual]);
      if (sign === record.sign) continue;
      tabTrack = undefined;
      record.sign = sign;
      record.name.textContent = tab.label || 'Sub-agent';
      record.mark.hidden = !tab.manual;
      record.button.title = record.name.textContent + (tab.manual ? ' (you added this sub-agent)' : '') + (tab.tool
        ? ' · Drag to reorder, dock in a pane, or move to the workspace sidebar. Ctrl+Alt+Backspace moves to the sidebar.'
        : ' · Drag along the tabs to reorder, or into the chat to dock. Ctrl+Alt+Left, Down or Right also docks.');
      record.button.dataset.status = tab.status ?? '';
      record.icon.replaceChildren(tab.tool ? tab.icon() :
        glyph(id === mainId ? 'chat' : tab.role === 'reviewer' ? 'shield-check' : ['claude', 'codex'].includes(tab.provider) ? tab.provider : 'agents'));
      record.status.replaceChildren();
      if (working.has(tab.status) || finished.has(tab.status)) {
        const status = context.statusTag?.(tab.status, tab.serviceTier);
        if (status) record.status.append(status);
      }
    }
    showUnderline(tabElements.get(layout.selected)?.button);
  }

  function latestTurnWorkers(conversation) {
    const runs = conversation?.runs ?? [];
    for (let index = runs.length - 1; index >= 0; index--) {
      const run = runs[index];
      const dispatched = (run.agents ?? []).filter(agent => agent.role === 'worker' &&
        (agent.text?.trim() || agent.status === 'running' || agent.status === 'completed' ||
          agent.events?.some(event => event.type === 'agent_assignment' || event.type === 'provider_call_started')));
      const ids = dispatched.map(agent => agent.id);
      for (const worker of run.nativeWorkers ?? []) ids.push('codex/' + worker.id.toLowerCase());
      const workers = [...new Set(ids)].map(id => tabs.get(id)).filter(Boolean);
      if (workers.length) return workers;
    }
    return [];
  }

  function paintWorkerMenu() {
    const workers = latestTurnWorkers(context.conversation);
    const signature = JSON.stringify([chatKey, workers.map(({ id, label, provider, status, serviceTier, manual }) =>
      [id, label, provider, status, serviceTier, manual])]);
    if (signature === workerMenuSignature) return;
    workerMenuSignature = signature;
    const focused = workerMenu.contains(document.activeElement) && document.activeElement.dataset.workerTab;
    if (!workers.length) workerMenu.hidePopover();
    workerMenuButton.hidden = !workers.length;
    workerMenuButton.querySelector('span').textContent = workers.length + (workers.length === 1 ? ' sub-agent' : ' sub-agents');
    const choices = workers.map((worker, index) => {
      const choice = make('button', 'menu-choice');
      choice.type = 'button';
      choice.autofocus = index === 0;
      choice.dataset.workerTab = worker.id;
      choice.append(glyph(['claude', 'codex'].includes(worker.provider) ? worker.provider : 'agents'),
        make('span', 'menu-label', worker.label || 'Sub-agent'));
      if (worker.manual) choice.append(make('span', 'manual-mark', 'manual'));
      const status = context.statusTag?.(worker.status, worker.serviceTier);
      if (status) choice.append(status);
      choice.addEventListener('click', () => {
        workerMenu.hidePopover();
        selectTab(worker.id, true);
        tabElements.get(worker.id)?.button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      });
      return choice;
    });
    workerMenu.replaceChildren(...choices);
    if (focused) (choices.find(choice => choice.dataset.workerTab === focused) ?? choices[0])?.focus({ preventScroll: true });
  }

  function readDraft(input) {
    return {
      text: input.value,
      start: input.selectionStart,
      end: input.selectionEnd,
      direction: input.selectionDirection,
      scrollTop: input.scrollTop,
      scrollLeft: input.scrollLeft,
    };
  }

  function writeDraft(input, draft) {
    if (!draft) return;
    input.value = draft.text;
    input.setSelectionRange(draft.start, draft.end, draft.direction);
    input.scrollTop = draft.scrollTop;
    input.scrollLeft = draft.scrollLeft;
  }

  function saveDraft(record, draft) {
    drafts.set(record.key, draft);
    void window.convoke?.saveComposerDraft?.({ conversationId: record.conversationId, agentId: record.id, text: draft.text })
      .catch(error => console.error('Convoke composer draft:', error));
  }

  function createTranscript() {
    const section = make('section', 'agent-conversation');
    const transcript = make('div', 'agent-conversation-scroll');
    const messages = make('div', 'agent-conversation-messages');
    transcript.tabIndex = 0;
    transcript.setAttribute('aria-label', 'Sub-agent messages');
    transcript.append(messages);
    section.append(transcript);
    const pages = { rows: [], start: 0, olderLoaded: 0 };
    const record = { section, transcript, messages, pages };
    record.historyPager = window.convokeTranscriptPagination.create(transcript, () => Boolean(pages.start), (count, deadline) => {
      return prependTranscriptRows(record, Math.max(0, pages.start - count), deadline);
    });
    return record;
  }

  function createAgentPane(id, nativeWorker) {
    const pane = createTranscript();
    const { section, transcript } = pane;
    const composerArea = make('div', 'agent-composer-area');
    const error = make('div', 'error-banner');
    error.hidden = true;
    const questionHost = make('div', 'agent-question-host');
    questionHost.hidden = true;
    const form = make('form', 'composer agent-composer');
    const editBanner = make('div', 'composer-queue-edit');
    editBanner.hidden = true;
    const editNotice = make('span', '', 'Editing queued message');
    editNotice.setAttribute('role', 'status');
    const cancelEdit = make('button', 'tool-button', 'Cancel edit');
    cancelEdit.type = 'button';
    cancelEdit.setAttribute('aria-label', 'Cancel queued message edit');
    editBanner.append(editNotice, cancelEdit);
    const input = make('textarea');
    input.rows = 2;
    input.spellcheck = true;
    const showError = window.convokeComposerError(error, input);
    const toolbar = make('div', 'composer-toolbar');
    const modelAnchor = make('div', 'menu-anchor worker-model-anchor');
    const description = make('button', 'tool-button agent-composer-model');
    description.type = 'button';
    description.setAttribute('aria-expanded', 'false');
    const modelMenu = make('div', 'popover composer-popover model-popover');
    modelMenu.hidden = true;
    modelMenu.id = tabId(id) + '-model-menu';
    description.setAttribute('aria-controls', modelMenu.id);
    description.addEventListener('click', () => {
      if (conversationId !== chatKey) return;
      context.openWorkerModel?.(description, modelMenu, id, workerSelection(id));
    });
    modelAnchor.append(description, modelMenu);
    const modelText = make('span', 'agent-composer-model-name');
    description.append(modelText);
    const send = action('Send message', 'arrow-up', 'send-button');
    send.type = 'submit';
    const mic = make('button', 'dictation-button');
    mic.type = 'button';
    mic.hidden = true;
    const actions = make('div', 'composer-submit agent-composer-actions');
    const tools = make('div', 'composer-tools');
    const addAttachment = action('Add files', 'plus', 'tool-button add-attachment');
    const speed = make('span', 'model-speed-control tool-button');
    speed.hidden = true;
    tools.append(addAttachment);
    actions.append(modelAnchor, speed, mic, send);
    toolbar.append(tools, actions);
    const field = make('div', 'suggestion-field');
    field.append(input);
    window.convokeLinks?.highlight(input);
    form.append(editBanner, field, toolbar);
    transcript.append(composerArea);

    const conversationId = chatKey;
    const key = JSON.stringify([conversationId, id]);
    writeDraft(input, drafts.get(key));
    const record = { ...pane, id, conversationId, key, composerArea, form, input, description, modelText, speed, send, mic, showError,
      addAttachment, editBanner, cancelEdit, dictation: null, pending: false, cancelling: false, signature: '', optimisticSteers: new Map() };
    if (nativeWorker) {
      record.progress = make('div', 'native-worker-progress');
      record.progress.setAttribute('role', 'status');
      record.progress.hidden = true;
      record.nativeError = make('div', 'error-banner');
      record.nativeError.setAttribute('role', 'alert');
      record.nativeError.hidden = true;
      record.nativeState = layout.nativeWorkerStates.get(id) ?? { sent: new Map() };
      layout.nativeWorkerStates.set(id, record.nativeState);
    }
    if (nativeWorker) composerArea.append(record.progress, error, record.nativeError, questionHost, form);
    else composerArea.append(error, questionHost, form);
    record.answerComposer = window.convokeAgentQuestion.createComposer({
      input,
      canOpen: () => !context.conversation?.archived && !record.queueEdit && !record.pending && !pendingAgentSends.has(key) && !record.dictation?.busy && !input.readOnly,
      canSubmit: () => !context.conversation?.archived && !record.pending && !pendingAgentSends.has(key) && !input.readOnly && !record.attachments.busy,
      getDictation: () => record.dictation,
      getAttachments: () => record.attachments,
      onChange() {
        record.history?.reset();
        record.slash?.dismiss();
        record.dictation?.refresh();
        syncComposer(record);
      },
      onStatusChange: () => syncComposer(record),
    });
    record.renderQuestion = window.convokeAgentQuestion.create(questionHost, record.answerComposer);
    if (dictationErrors.has(key)) {
      showPaneError(record, dictationErrors.get(key));
      dictationErrors.delete(key);
    }
    record.work = window.convokeConversationWork.create();
    record.queue = window.convokeFollowUpQueue.create({
      onResume: () => context.onResumeQueue(id),
      onReorder: (messageId, targetId) => context.onReorderQueued(id, messageId, targetId),
      onRemove: messageId => context.onRemoveQueued(id, messageId),
      onRetry: messageId => context.onRetryAgentMessage(id, messageId),
      onEdit: entry => beginQueueEdit(record, entry),
      onSteer: messageId => steerQueuedMessage(record, messageId),
      onError: error => showPaneError(record, error),
    });
    form.before(record.queue.box);
    record.attachments = window.convokeAttachments.attach({ input, dropTarget: section, button: addAttachment,
      key: () => record.answerComposer.attachmentKey ?? key,
      onChange: () => syncComposer(record), onError: error => showPaneError(record, error) });
    record.attachmentDraft = form.querySelector('.composer-attachments');
    record.slash = window.convokeSlashCommands.attach({
      input, form, commands: () => context.slashCommands(id),
      enabled: () => !record.queueEdit,
      onOpen: () => context.onSlashOpen(),
      onError: error => showPaneError(record, error),
    });
    input.addEventListener('input', () => {
      if (!record.answerComposer.active && !record.queueEdit) saveDraft(record, readDraft(input));
      syncComposer(record);
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      void sendMessage(record);
    });
    input.addEventListener('keydown', event => {
      const tab = tabs.get(id);
      const queueRequest = !record.queueEdit && window.convokeAgentQuestion.queueShortcut(event, tab?.questionLane ?? tab?.lane);
      if (queueRequest) {
        event.preventDefault();
        void sendMessage(record, 'queue', queueRequest);
        return;
      }
      if (record.answerComposer.handleKey(event, key => window.convokeAppShortcuts?.composerShortcut(key, false))) return;
      if (record.queueEdit) {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          if (!record.queueEdit.saving) cancelQueueEdit(record, true);
          return;
        }
        const enter = event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
        if (enter || window.convokeAppShortcuts?.composerShortcut(event, busyAgent(tabs.get(id)))) {
          event.preventDefault();
          void saveQueueEdit(record);
        }
        return;
      }
      const followUpMode = window.convokeAppShortcuts?.composerShortcut(event, busyAgent(tabs.get(id)) || pendingAgentSends.has(key));
      if (followUpMode) {
        event.preventDefault();
        void sendMessage(record, followUpMode);
      }
    });
    record.history = window.convokeComposerHistory.attach({
      input,
      enabled: () => !record.queueEdit,
      messages: () => {
        const tab = tabs.get(id);
        const lane = tab?.lane;
        // A fork of a lead assignment copies its prompt into the worker lane.
        const parentRuns = new Set(lane?.runs?.filter(run => run.sourceRunId).map(run => run.id));
        const assignments = new Set(tab?.assignments?.map(message => message.id));
        return (record.nativeHistory?.messages ?? lane?.messages ?? [])
          .filter(message => message.role === 'user' && !message.participant && !parentRuns.has(message.runId) &&
            message.id !== 'task' && !assignments.has(message.id))
          .map(message => message.text);
      },
      onChange: () => {
        record.slash.dismiss();
        syncComposer(record);
      },
    });
    cancelEdit.addEventListener('click', () => cancelQueueEdit(record, true));
    send.addEventListener('click', () => {
      if (send.type === 'button') void cancelMessage(record);
    });
    return record;
  }

  function syncComposer(record) {
    const tab = tabs.get(record.id);
    const run = cancellableRun(tab);
    const sending = pendingAgentSends.has(record.key);
    const busy = busyAgent(tab) || sending;
    const edit = record.queueEdit;
    const answering = record.answerComposer.active;
    const awaitingReply = tab?.lane?.runs?.at(-1)?.status === 'waiting_for_input';
    const queue = busy && (record.modelPending || context.getFollowUpMode() === 'queue');
    const label = tab?.label || 'sub-agent';
    const hasDraft = Boolean(record.input.value.trim() || (edit ? edit.hasAttachments : record.attachments.ids().length) || record.dictation?.busy);
    const archived = context.conversation?.archived === true;
    if (record.nativeState) record.form.hidden = archived || !context.onSend;
    record.form.classList.toggle('composer-queue-editing', Boolean(edit));
    record.editBanner.hidden = !edit;
    record.cancelEdit.disabled = Boolean(edit?.saving);
    record.input.readOnly = Boolean(edit?.claiming || edit?.saving);
    record.input.placeholder = answering ? 'Type your answer…' : edit ? 'Edit queued message…'
      : awaitingReply ? 'Reply to the question…'
      : busy ? queue ? 'Queue a follow-up…' : 'Steer ' + label + '…' : 'Message ' + label + '…';
    window.convokeSuggestions.update(record.input, tab?.lane, context.suggestMessages && !archived &&
      !answering && !edit && !awaitingReply && !busy && !hasDraft && !record.pending);
    record.input.setAttribute('aria-label', answering ? 'Answer' : edit ? 'Edit queued message' : awaitingReply ? 'Reply to ' + label + '’s question' : 'Message ' + label);
    record.attachments.enabled(!edit && !archived && !record.pending);
    record.attachmentDraft.hidden = Boolean(edit);
    record.addAttachment.hidden = Boolean(edit);
    record.mic.disabled = Boolean(edit?.claiming || edit?.saving) || archived || record.pending || record.dictation?.state === 'transcribing';
    if (answering) {
      const busy = record.answerComposer.transcribing;
      context.updateComposerAction(record.send, { stopTurn: false, label: busy ? 'Transcribing and sending…' : 'Send answer', busy,
        disabled: archived || record.pending || sending || busy || record.attachments.busy || record.dictation?.state === 'requesting' ||
          (!record.input.value.trim() && !record.dictation?.busy) });
      return;
    }
    const sendDisabled = edit
      ? archived || edit.claiming || edit.saving || !hasDraft || record.dictation?.state === 'requesting' || !context.onEditQueue
      : archived || !hasDraft || record.attachments.busy || record.pending || record.dictation?.state === 'requesting' || !context.onSend;
    const pendingLabel = record.dictation?.busy ? 'Transcribing and sending…' : 'Sending…';
    const readyLabel = edit ? (edit.saving ? 'Saving queued message…' : 'Save queued message')
      : record.modelPending ? 'Queue for the selected model' : context.composerSendLabel(busy);
    const stopTurn = Boolean(run && !archived && !edit && !hasDraft && !record.pending && !sending && !record.attachments.busy);
    context.updateComposerAction(record.send, { stopTurn, label: record.pending ? pendingLabel : readyLabel,
      busy: record.pending || edit?.saving === true,
      disabled: stopTurn ? record.cancelling || !context.onCancel : sendDisabled });
  }

  function composerDictationKey(record) {
    return record.queueEdit?.dictationKey ?? (record.answerComposer.active
      ? JSON.stringify([record.conversationId, record.id, 'answer', record.answerComposer.dictationId]) : record.key);
  }

  function enableDictation(record) {
    if (record.dictation || !window.convokeDictation) return;
    record.dictation = window.convokeDictation.attach({
      key: () => composerDictationKey(record),
      input: record.input,
      button: record.mic,
      onState(next) {
        if (next === 'requesting') showPaneError(record, null);
        syncComposer(record);
      },
      onError: (error, key) => {
        const pane = agentPanes.get(record.id);
        if (pane && (composerDictationKey(pane) === key || pane.key === key)) showPaneError(pane, error);
        else if (error && key === record.key) dictationErrors.set(key, error);
        else dictationErrors.delete(key);
      },
      onTranscript: (text, key, anchor) => {
        const pane = agentPanes.get(record.id);
        if (key !== record.key) {
          if (pane && composerDictationKey(pane) === key) window.convokeDictation.insertTranscript(pane.input, text, anchor);
          return;
        }
        if (pane?.key === key) {
          const edit = pane.queueEdit;
          if (!edit) return window.convokeDictation.insertTranscript(pane.input, text, anchor);
          const { draft } = edit;
          const { value, selectionStart } = window.convokeDictation.mergeTranscript(draft.text, draft.start, draft.end, text, anchor);
          edit.draft = { ...draft, text: value, start: selectionStart, end: selectionStart, direction: 'none' };
          saveDraft(record, edit.draft);
          return;
        }
        const draft = drafts.get(key) ?? { text: '', start: 0, end: 0, scrollTop: 0, scrollLeft: 0 };
        const { value, selectionStart } = window.convokeDictation.mergeTranscript(draft.text, draft.start, draft.end, text, anchor);
        saveDraft(record, { ...draft, text: value, start: selectionStart, end: selectionStart, direction: 'none' });
      },
    });
    record.mic.hidden = false;
  }

  function disposeDictation(record) {
    if (!record.dictation) return;
    record.dictation.dispose();
    record.dictation = null;
    record.mic.hidden = true;
  }

  function showPaneError(record, error) {
    record.showError(error?.message || (error ? String(error) : ''));
  }

  function refreshQueue(record, steering) {
    const tab = tabs.get(record.id);
    const lane = tab?.lane;
    if (!lane?.queuedMessages?.length) record.followUpReason = undefined;
    const pending = steering?.pending ?? window.convokeFollowUpQueue.pendingIds(lane, record.optimisticSteers);
    record.queue.render(window.convokeFollowUpQueue.visibleMessages(record.key, lane, pending), lane?.queuePaused, record.followUpReason, {
      canSteer: Boolean(context.onSteerQueue && busyAgent(tab) && !lane?.queuePaused && !context.conversation?.archived),
      editingId: record.queueClaim?.id,
    });
  }

  async function beginQueueEdit(record, entry) {
    const { onBeginQueueEdit, onCancelQueueEdit, onEditQueue, conversation } = context;
    if (!onBeginQueueEdit || !onCancelQueueEdit || !onEditQueue || conversation?.archived || record.pending ||
        pendingAgentSends.has(record.key) || record.answerComposer.active) return;
    if (record.queueClaim) throw new Error('Finish or cancel the current queued message edit first.');
    const edit = {
      id: entry.id, hasAttachments: Boolean(entry.attachments?.length), draft: readDraft(record.input),
      dictationKey: JSON.stringify([conversation.id, record.id, 'queue', entry.id]),
      release: () => onCancelQueueEdit(record.id, entry.id), claiming: true, saving: false,
    };
    record.queueEdit = edit;
    record.queueClaim = edit;
    record.input.value = entry.text ?? '';
    record.input.setSelectionRange(record.input.value.length, record.input.value.length);
    record.slash.reset();
    showPaneError(record, null);
    record.dictation?.refresh();
    syncComposer(record);
    refreshQueue(record);
    record.input.focus({ preventScroll: true });
    try {
      await onBeginQueueEdit(record.id, entry.id);
    } catch (error) {
      record.queueClaim = null;
      if (record.queueEdit === edit) {
        restoreQueueDraft(record, true);
        showPaneError(record, error);
      }
      return;
    } finally {
      edit.claiming = false;
    }
    if (record.queueEdit !== edit) {
      await releaseQueueEdit(record, edit);
      return;
    }
    syncComposer(record);
    refreshQueue(record);
  }

  function restoreQueueDraft(record, focus) {
    const edit = record.queueEdit;
    record.queueEdit = null;
    window.convokeDictation.cancel(edit.dictationKey);
    drafts.set(record.key, edit.draft);
    writeDraft(record.input, edit.draft);
    record.dictation?.refresh();
    if (focus) {
      showPaneError(record, null);
      syncComposer(record);
      refreshQueue(record);
      record.input.focus({ preventScroll: true });
    }
    return edit;
  }

  async function releaseQueueEdit(record, edit) {
    try {
      await edit.release();
    } catch (error) {
      if (agentPanes.get(record.id) === record && layout.selected === record.id) showPaneError(record, error);
    } finally {
      record.queueClaim = null;
      if (agentPanes.get(record.id) === record) refreshQueue(record);
    }
  }

  function cancelQueueEdit(record, focus = false) {
    if (!record.queueEdit) return;
    const edit = restoreQueueDraft(record, focus);
    if (!edit.claiming && !edit.saving) void releaseQueueEdit(record, edit);
  }

  async function saveQueueEdit(record) {
    const edit = record.queueEdit;
    const { onEditQueue, conversation } = context;
    if (!edit || edit.claiming || edit.saving || conversation?.archived || !onEditQueue || record.dictation?.state === 'requesting') return;
    edit.saving = true;
    showPaneError(record, null);
    syncComposer(record);
    try {
      if (record.dictation?.busy) {
        try { await record.dictation.finish(); }
        catch { return; } // Dictation reports errors in the editor.
        if (record.queueEdit !== edit) return;
      }
      const text = record.input.value.trim();
      if (!text && !edit.hasAttachments) return;
      await onEditQueue(record.id, edit.id, text);
      record.queueClaim = null;
      if (record.queueEdit === edit) restoreQueueDraft(record, true);
    } catch (error) {
      if (record.queueEdit !== edit) {
        await releaseQueueEdit(record, edit);
        return;
      }
      showPaneError(record, error);
      record.input.focus({ preventScroll: true });
    } finally {
      edit.saving = false;
      if (record.queueEdit === edit) syncComposer(record);
    }
  }

  async function steerQueuedMessage(record, messageId) {
    if (!context.onSteerQueue) return;
    showPaneError(record, null);
    const tab = tabs.get(record.id);
    const entry = tab?.lane?.queuedMessages?.find(item => item.id === messageId);
    if (entry) {
      record.optimisticSteers.set(messageId, { ...entry, fromQueue: true });
      paintAgentPane(record, tab);
      record.historyPager.jumpToBottom();
    }
    try {
      const { followUpResult } = await context.onSteerQueue(record.id, messageId);
      if (followUpResult?.mode === 'steer') acknowledgeNativeSend(record, entry);
      if (agentPanes.get(record.id) === record) record.followUpReason = followUpResult?.reason;
    } finally {
      record.optimisticSteers.delete(messageId);
      if (agentPanes.get(record.id) === record && tabs.has(record.id)) paintAgentPane(record, tabs.get(record.id));
    }
  }

  async function submitAgentAnswer(record, tab, answer, payload) {
    if (tab.questionLane) return answer(undefined, payload);
    const run = tab.lane?.runs?.at(-1);
    const steering = run?.id === payload.runId && run.status === 'running';
    const entry = { id: crypto.randomUUID(), role: 'user', text: payload.text, createdAt: new Date().toISOString(),
      attachments: payload.attachments, attachmentCount: payload.attachments?.length };
    if (steering) record.optimisticSteers.set(entry.id, entry);
    else record.optimisticAnswer = entry;
    showPaneError(record, null);
    paintAgentPane(record, tab);
    record.historyPager.jumpToBottom();
    try {
      const result = await answer(tab.id, { ...payload, clientMessageId: entry.id });
      acknowledgeNativeSend(record, entry);
      return result;
    } finally {
      if (steering) record.optimisticSteers.delete(entry.id);
      else if (record.optimisticAnswer === entry) record.optimisticAnswer = undefined;
      if (agentPanes.get(tab.id) === record && tabs.has(tab.id)) paintAgentPane(record, tabs.get(tab.id));
    }
  }

  async function sendMessage(record, followUpMode = context.getFollowUpMode(), queueRequest) {
    const other = record.answerComposer.active;
    if (other && !queueRequest) return record.answerComposer.submit();
    if (record.queueEdit) return saveQueueEdit(record);
    // A live steer would still reach the previous model. Keep question replies
    // on the requesting turn, but carry the next ordinary message into the new one.
    if (record.modelPending) followUpMode = 'queue';
    const voice = record.dictation;
    const send = context.onSend;
    const speechReady = voice?.recording || voice?.state === 'transcribing';
    if (context.conversation?.archived || (!record.input.value.trim() && !speechReady && !record.attachments.ids().length) ||
        record.attachments.busy || record.pending || voice?.state === 'requesting' || !send) return;
    showPaneError(record, null);
    if (voice?.busy) {
      record.pending = true;
      syncComposer(record);
      try { await voice.finish({ append: followUpMode === 'queue' && (queueRequest || busyAgent(tabs.get(record.id)) || pendingAgentSends.has(record.key)) }); }
      catch { return; } // The dictation controller displays active capture errors.
      finally {
        record.pending = false;
        if (agentPanes.get(record.id) === record) syncComposer(record);
      }
    }
    if (agentPanes.get(record.id) !== record || (voice && record.dictation !== voice)) return;
    const sentDraft = readDraft(record.input);
    const text = sentDraft.text.trim();
    const attachments = record.attachments.visible();
    const attachmentIds = attachments.map(file => file.id);
    if (!text && !attachmentIds.length) return;
    const tab = tabs.get(record.id);
    let group = pendingAgentSends.get(record.key);
    const running = Boolean(queueRequest) || busyAgent(tab) || Boolean(group);
    const reply = queueRequest || (!group ? window.convokeAgentQuestion.composerReply(tab?.questionLane ?? tab?.lane, text) : undefined);
    if (reply) {
      reply.routed = Boolean(tab.questionLane);
      if (!queueRequest) followUpMode = 'steer';
    }
    const queueing = running && followUpMode === 'queue';
    const followUpRunId = runningAgent(tab)?.id;
    const clientMessageId = crypto.randomUUID();
    if (!group) {
      group = { entries: new Map() };
      pendingAgentSends.set(record.key, group);
    }
    let finishAttachments;
    let unstage;
    try {
      finishAttachments = record.attachments.beginSend(attachmentIds);
      record.history.reset();
      record.input.value = '';
      if (!other) drafts.delete(record.key);
      const deliveryStatus = queueing ? null : running ? 'Steering…' : 'Sending…';
      const after = tab?.lane?.messages?.at(-1)?.id;
      const operation = window.convokeFollowUpQueue.enqueueComposerSend(group, { id: clientMessageId, text, attachments, deliveryStatus, after },
        () => send(record.id, text, attachmentIds, followUpMode, clientMessageId, other ? undefined : sentDraft.text, reply, followUpRunId));
      if (queueing) {
        unstage = window.convokeFollowUpQueue.stage(record.key, clientMessageId, text, attachmentIds.length, tab?.lane);
        refreshQueue(record);
      } else {
        if (record.nativeState) rebuildTabs();
        else if (tab) paintAgentPane(record, tab);
      }
      syncComposer(record);
      record.historyPager.jumpToBottom();
      const { followUpResult } = await operation;
      finishAttachments(true);
      acknowledgeNativeSend(record, followUpResult?.mode === 'queue' ? undefined : { id: clientMessageId, text, attachments });
      const pane = agentPanes.get(record.id);
      if (pane?.key === record.key) pane.followUpReason = followUpResult?.reason;
    } catch (error) {
      finishAttachments?.(false);
      const active = agentPanes.get(record.id);
      const composer = active?.key === record.key ? active : null;
      if (sentDraft.text) {
        const current = composer ? readDraft(composer.input) : drafts.get(record.key);
        const restored = current?.text ? { ...current, text: current.text + '\n\n' + sentDraft.text } : sentDraft;
        if (!other || !composer?.answerComposer.active) saveDraft(record, restored);
        if (composer) writeDraft(composer.input, restored);
      }
      if (composer) showPaneError(composer, error);
      else dictationErrors.set(record.key, error);
    } finally {
      unstage?.();
      if (!group.entries.size) {
        pendingAgentSends.delete(record.key);
        const draft = drafts.get(record.key);
        if (draft) saveDraft(record, draft);
      }
      const pane = agentPanes.get(record.id);
      const currentTab = tabs.get(record.id);
      if (pane?.key === record.key && currentTab) {
        pane.attachments.update();
        if (pane.nativeState) rebuildTabs();
        else paintAgentPane(pane, currentTab);
      }
    }
  }

  function acknowledgeNativeSend(record, message) {
    const state = record.nativeState;
    if (!state) return;
    if (message && !state.result?.messages?.some(entry => entry.id === message.id)) {
      state.sent.set(message.id, { ...message, role: 'user' });
    }
    state.needsRead = true;
  }

  function cancellableRun(tab) {
    if (tab?.nativeWorkerId && tab.lane?.nativeWorkerId?.toLowerCase() !== tab.nativeWorkerId) return;
    return activeRun(tab?.lane);
  }

  async function cancelMessage(record) {
    const run = cancellableRun(tabs.get(record.id));
    if (!run || record.cancelling || !context.onCancel) return;
    record.cancelling = true;
    syncComposer(record);
    try {
      await context.onCancel(record.id, run.id);
    } catch (error) {
      showPaneError(record, error);
    } finally {
      record.cancelling = false;
      if (agentPanes.get(record.id) === record) syncComposer(record);
    }
  }

  function makeResponse(record, tab, messageText, run, reportAgent = null, sourceMessage = null, createdAt = sourceMessage?.createdAt,
    steers = [], dispatch = null) {
    const agent = reportAgent ?? run?.agents?.find(item => item.id === tab.id) ?? run?.agents?.[0];
    const status = reportAgent?.status ?? run?.status;
    const text = status === 'completed' ? window.convokeResponseActivity.completedAnswer(run, tab.id, messageText) : messageText;
    const article = make('article', 'message assistant');
    if (agent?.serviceTier || run?.model?.serviceTier) article.dataset.speed = agent?.serviceTier || run.model.serviceTier;
    const dispatchKey = dispatch?.index ? [dispatch.index] : [];
    article.dataset.messageKey = [reportAgent ? 'report' : 'reply', run?.id || sourceMessage?.id || '', ...dispatchKey].join('/');
    if (sourceMessage?.id) article.dataset.messageId = sourceMessage.id;
    if (run?.id) article.dataset.runId = run.id;
    const activityKey = JSON.stringify([chatKey, tab.id, run?.id ?? sourceMessage?.id, ...dispatchKey]);
    const heading = make('div', 'message-heading');
    const provider = agent?.provider ?? tab.provider;
    const reviewing = agent?.role === 'reviewer';
    heading.append(glyph(reviewing ? 'shield-check' : ['claude', 'codex'].includes(provider) ? provider : 'agents'), make('strong', '', agent?.label || tab.label));
    const selection = agent?.model ? agent : run?.model;
    const model = tab.recovered ? tab.model : selection?.model && context.describeAgentModel(selection);
    if (model) heading.append(make('span', 'message-model', model));
    const metadata = window.convokeResponseActivity.metadata({ run, agentId: tab.id, text, key: activityKey,
      live: working.has(status), lookupProvider: context.lookupProvider });
    if (metadata) heading.append(metadata);
    if (reportAgent) heading.append(make('span', 'agent-report-label', reviewing ? 'Action review' : 'Report to lead'));
    const statusIcon = context.statusTag?.(status, agent?.serviceTier || run?.model?.serviceTier);
    const liveStatus = !reportAgent && run?.pendingQuestion ? '' : window.convokeResponseStatus.inlineLabel(run, tab.id, status, text);
    const awaitingReply = !reportAgent && status === 'waiting_for_input' && tab.lane?.runs?.at(-1)?.id === run?.id;
    if (!liveStatus && !awaitingReply && statusIcon && (working.has(status) || finished.has(status))) heading.append(statusIcon);
    article.append(heading);
    if (reviewing) {
      const approval = run.approvals?.find(item => item.id === agent.approvalId);
      if (approval) {
        const reviewed = make('div', 'reviewed-action');
        reviewed.append(make('span', '', [approval.agentLabel, approval.title].filter(Boolean).join(' · ')),
          make('pre', '', approval.command || approval.details));
        article.append(reviewed);
      }
    }
    if (awaitingReply) {
      const prompt = make('div', 'message-question-label', 'Needs your input');
      if (statusIcon) prompt.prepend(statusIcon);
      article.append(prompt);
    }
    const turn = { id: chatKey, runId: run?.id, agentId: tab.id, messageId: sourceMessage?.id };
    const formatAnswer = tab.recovered ? context.formatMarkup
      : (text, asker) => context.formatReplyMarkup(text, asker ? { ...turn, agentId: asker } : turn);
    const { activity, workInfo } = window.convokeResponseActivity.render({ run, agentId: tab.id, key: activityKey, live: working.has(status),
      text, steers, openSource: context.openSource, makeChatLink: context.makeChatLink, formatMarkup: context.formatMarkup,
      formatAnswer });
    const workRecord = { run, agentId: tab.id, report: Boolean(reportAgent), text, steers, formatAnswer, workInfo };
    if (run && (status === 'running' || status === 'planning')) {
      article.append(window.convokeConversationWork.renderLive(workRecord));
    } else if (run && finished.has(status)) {
      const work = record.work.renderTurn?.(activityKey, workRecord, context);
      if (work) article.append(work);
    }

    if (activity) article.append(activity);
    const error = agent?.error ?? (reviewing ? undefined : run?.error);
    if (!reportAgent && status === 'failed' && run?.usageLimit) {
      const canContinue = run.id === tab.lane?.runs?.at(-1)?.id && !run.inherited && !context.conversation?.archived && !busyAgent(tab);
      article.append(window.convokeUsageLimit.render({
        limit: run.usageLimit,
        error,
        onToggle: canContinue ? enabled => context.onToggleUsageLimit(tab.id, run.id, enabled) : null,
        onContinue: canContinue ? () => context.onContinueUsageLimit(tab.id, run.id) : null,
        onError: error => {
          if (agentPanes.get(tab.id) === record) showPaneError(record, error);
        },
      }));
    } else if (error) article.append(make('p', 'message-failure', error));
    if (liveStatus && !error && !(liveStatus === 'Thinking…' && activity?.querySelector('.response-thinking-label[data-active]'))) {
      article.append(window.convokeResponseStatus.render(liveStatus, statusIcon));
    }
    if (!text && !error && status === 'cancelled') article.append(make('p', 'thinking', 'Cancelled.'));
    if (text && !working.has(status) && (sourceMessage || reportAgent && finished.has(status))) {
      // Forking by run and worker selects the most recent report for that worker.
      const fork = reviewing || tab.recovered || dispatch?.completed ? null : context.onFork;
      const sourceRunId = reportAgent ? run?.id : undefined;
      article.append(window.convokeMessageActions.assistant({
        text, createdAt: createdAt ?? run?.finishedAt ?? run?.createdAt,
        key: JSON.stringify([chatKey, tab.id, sourceRunId, sourceMessage?.id, ...dispatchKey]),
        onFork: fork ? () => fork(tab.id, sourceMessage?.id, sourceRunId) : null,
      }));
    }
    // The checklist stays last, below the line saying what the agent is doing now.
    const checklist = window.ConvokeChecklist.render(context.checklistFor(run, tab.id), { live: working.has(status) });
    if (checklist) article.append(checklist);
    return article;
  }

  function makeAssignment(run, event) {
    const lead = run.agents?.find(agent => agent.id === 'lead' || agent.role === 'lead');
    const article = make('article', 'message user agent-assignment');
    article.dataset.runId = run.id;
    article.dataset.eventType = 'agent_assignment';
    const line = make('div', 'user-message-line');
    const body = make('div', 'agent-assignment-body');
    body.append(make('div', 'user-bubble', event.text),
      make('p', 'agent-assignment-sender', 'Sent by ' + (lead?.label || 'Lead')));
    line.append(body);
    const controls = make('div', 'user-message-controls');
    const time = window.convokeMessageActions.timestamp(event.at ?? run.createdAt);
    if (time) controls.append(time);
    line.append(controls);
    article.append(line);
    return article;
  }

  function dispatchRows(record, tab, run, agent, events, steers, dispatch = null) {
    const assignments = events.filter(event => event.type === 'agent_assignment' && event.senderAgentId === 'lead' && event.text?.trim());
    // Older saves contain only the dispatched worker's instructions and status.
    const instructions = agent.instructions?.trim();
    const dispatched = Boolean(agent.text?.trim()) || events.some(event => event.type === 'provider_call_started') ||
      agent.status === 'completed' || agent.status === 'waiting_for_input';
    if (agent.role !== 'reviewer' && !assignments.length && instructions && dispatched &&
      instructions !== 'Complete the part of the user request that applies to your role.') {
      assignments.push({ text: instructions, at: run.createdAt });
    }
    const rows = assignments.map(event => ({ at: event.at ?? run.createdAt, model: agent, runId: run.id,
      eventType: 'agent_assignment', draw: () => makeAssignment(run, event) }));
    const lastActivity = events.findLast(event => event.type === 'provider_call_finished' || event.type === 'text_delta' ||
      event.type === 'agent_status' && finished.has(event.status));
    const at = lastActivity?.updatedAt ?? lastActivity?.at ?? run.finishedAt ?? assignments.at(-1)?.at ?? run.createdAt;
    rows.push({ at, model: agent, runId: run.id, draw: () => makeResponse(record, tab, agent.text, run, agent, null, at, steers, dispatch) });
    return rows;
  }

  function reportRows(record, tab, { run, agent }, steers) {
    const events = (run.events ?? []).filter(event => event.agentId === agent.id);
    if (!events.some(event => event.type === 'agent_report')) return dispatchRows(record, tab, run, agent, events, steers);

    const dispatches = [];
    let start = 0;
    for (const [index, event] of events.entries()) {
      if (event.type !== 'agent_report') continue;
      dispatches.push({ events: events.slice(start, index), completed: event, steers: [] });
      start = index + 1;
    }
    if (start < events.length) dispatches.push({ events: events.slice(start), steers: [] });

    if (steers?.length) {
      const deliveries = new Map();
      for (const [index, dispatch] of dispatches.entries()) {
        for (const event of dispatch.events) {
          if ((event.type === 'user_steer_pending' || event.type === 'user_steered') && !deliveries.has(event.messageId)) {
            deliveries.set(event.messageId, index);
          }
        }
      }
      for (const steer of steers) {
        const index = deliveries.get(steer.id) ?? dispatches.findIndex(({ completed }) => completed?.at > steer.createdAt);
        dispatches.at(index).steers.push(steer);
      }
    }

    return dispatches.flatMap(({ events, completed, steers }, index) => {
      // The worker's aggregate usage includes previous dispatches. Each row uses its own call receipts.
      const worker = { ...agent, usage: undefined,
        ...(completed && { status: 'completed', text: completed.text, instructions: undefined, error: undefined }) };
      const dispatchRun = { ...run, events, agents: run.agents.map(item => item.id === agent.id ? worker : item),
        createdAt: events[0]?.at ?? run.createdAt, tokenTotals: undefined,
        ...(completed && { status: 'completed', finishedAt: completed.at, error: undefined }) };
      return dispatchRows(record, tab, dispatchRun, worker, events, steers, { index, completed });
    });
  }

  function pendingUserMessage(tab, message) {
    return window.convokeMessageActions.user({
      message, key: JSON.stringify([chatKey, tab.id, message.id]), deliveryStatus: message.deliveryStatus ?? 'Sending…',
    });
  }

  // Tells a redrawn row from the others of its turn, so the view can stay on it.
  function drawRow(row) {
    const node = row.draw();
    if (row.key && node.dataset) node.dataset.rowKey = row.key;
    return node;
  }

  function prependTranscriptRows(record, until, deadline = Infinity) {
    const { historyPager, messages, pages } = record;
    const newRows = [];
    while (pages.start > until && (!newRows.length || performance.now() < deadline)) {
      newRows.push(drawRow(pages.rows[--pages.start]));
    }
    if (!newRows.length) return 0;
    pages.olderLoaded += newRows.length;
    historyPager.insert(messages, ...newRows.reverse());
    return newRows.length;
  }

  function replaceTranscriptRows(record, rows) {
    const { historyPager, messages, pages } = record;
    const counts = new Map();
    for (const row of rows) {
      if (!row.messageId && !row.runId) continue;
      const identity = JSON.stringify([row.messageId, row.runId, row.eventType]);
      counts.set(identity, (counts.get(identity) ?? 0) + 1);
      row.key = identity + counts.get(identity);
    }
    pages.start = Math.max(0, rows.length - transcriptPageSize - pages.olderLoaded);
    pages.rows = rows;
    const view = historyPager.hold(messages);
    historyPager.replace(messages, rows.slice(pages.start).map(drawRow), { view });
  }

  function renderThrough({ agentId, messageId, runId, eventType }) {
    const record = agentPanes.get(agentId);
    if (!record?.pages.start || (!messageId && !runId)) return;
    const index = record.pages.rows.findIndex(row => messageId ? row.messageId === messageId :
      row.runId === runId && (!eventType || row.eventType === eventType));
    if (index >= 0 && index < record.pages.start) {
      record.historyPager.cancel();
      prependTranscriptRows(record, index);
      record.historyPager.sync();
    }
  }

  function sameItems(before, after, same = window.convokeStreamUpdates.sameSnapshotValue) {
    return before === after || before.length === after.length && before.every((item, index) => same(item, after[index]));
  }

  function agentSteering(record, lane) {
    const messages = lane?.messages;
    const queue = lane?.queuedMessages;
    const paused = lane?.queuePaused;
    const optimistic = [...record.optimisticSteers.values()];
    const previous = record.steering;
    if (previous && previous.messages === messages && previous.queue === queue && previous.paused === paused &&
        sameItems(previous.optimistic, optimistic)) return previous.value;
    const value = window.convokeFollowUpQueue.timelineSteers(lane, optimistic, chatKey, record.id);
    record.steering = { messages, queue, paused, optimistic, value };
    return value;
  }

  function sameRun(before, after) {
    if (before === after) return true;
    const tail = window.convokeStreamUpdates?.eventTailFor?.(after.events);
    if (tail?.previous && tail.previous === before.events &&
        !sameItems(before.events.slice(tail.from), after.events.slice(tail.from))) return false;
    return window.convokeStreamUpdates.sameSnapshotValue(before, after);
  }

  function sameReport(before, after, agentId) {
    const { agent, run } = after;
    if (before.run === run && before.agent === agent) return true;
    const agentFields = agent => [agent.status, agent.text, agent.label, agent.provider, agent.model, agent.reasoningMode,
      agent.usage, agent.instructions, agent.error];
    const runFields = run => [run.id, run.status, run.error, run.createdAt, run.finishedAt];
    if (before.agent !== agent && !sameItems(agentFields(before.agent), agentFields(agent))) return false;
    if (!sameItems(runFields(before.run), runFields(run))) return false;
    if (before.run.events !== run.events) {
      const tail = window.convokeStreamUpdates?.eventTailFor?.(run.events);
      const from = tail?.previous && tail.previous === before.run.events ? tail.from : 0;
      const agentEvents = events => (from ? events.slice(from) : events ?? emptyHistory).filter(event => event.agentId === agentId);
      if (!sameItems(agentEvents(before.run.events), agentEvents(run.events))) return false;
    }
    if (before.agent === agent && agent.role !== 'lead' && before.run.approvals === run.approvals &&
        before.run.contextCompaction?.status === run.contextCompaction?.status) return true;
    const status = ({ run, agent }) => window.convokeResponseStatus.label(run, agentId, agent.status);
    return status(before) === status(after);
  }

  function sameTranscript(before, after, agentId) {
    return before && sameItems(before.appearance, after.appearance) &&
      sameItems(before.unacknowledged, after.unacknowledged) &&
      sameItems(before.pendingEntries, after.pendingEntries) && sameItems(before.messages, after.messages) &&
      sameItems(before.runs, after.runs, sameRun) && sameItems(before.reports, after.reports, (a, b) => sameReport(a, b, agentId));
  }

  function workerSelection(id) {
    const tab = tabs.get(id);
    if (!tab || tab.role === 'reviewer' || (tab.recovered && !tab.nativeWorkerId)) return;
    const settings = context.conversation?.settings;
    const configured = settings?.workers?.find(worker => worker.id === id);
    const override = settings?.workerModels?.[id];
    const model = configured ?? override ?? tab.reports?.at(-1)?.agent ?? tab.lane ?? tab;
    const speed = !configured && !override && settings?.workerSpeeds?.[id];
    const serviceTier = speed && speed.provider === model.provider && speed.model === model.model
      ? speed.serviceTier : model.serviceTier;
    // Pass only the selection to the picker. A report can contain the entire activity log.
    return { id, provider: model.provider, model: model.model, reasoningMode: model.reasoningMode, serviceTier };
  }

  function paintWorkerComposer(record, tab, steering) {
    const { lane } = tab;
    record.composerArea.hidden = tab.role === 'reviewer';
    const selection = workerSelection(tab.id) ?? tab;
    const modelDescription = context.describeAgentModel(selection);
    const active = activeRun(lane)?.model ?? tab.reports?.findLast(({ run, agent }) =>
      run.status === 'running' && working.has(agent.status))?.agent ?? (tab.nativeWorkerId ? tab : undefined);
    record.modelPending = Boolean(busyAgent(tab) && active?.model &&
      (active.provider !== selection.provider || context.describeAgentModel(active) !== modelDescription));
    const label = record.modelPending ? 'Next turn · ' + modelDescription : modelDescription;
    record.description.disabled = Boolean(context.conversation?.archived);
    record.description.title = busyAgent(tab) ? 'Change model and reasoning for the next turn' : 'Change model and reasoning';
    record.description.setAttribute('aria-label', record.description.title + ' · ' + modelDescription);
    if (record.modelText.textContent !== label) {
      record.modelText.textContent = label;
    }
    if (record.modelProvider !== selection.provider) {
      record.modelProvider = selection.provider;
      record.description.replaceChildren(...(selection.provider ? [context.providerIcon(selection.provider)] : []), record.modelText, glyph('chevron-down'));
    }
    context.renderAgentSpeed?.(record.speed, selection);
    const answerQuestion = context.onAnswerQuestion;
    record.renderQuestion({
      formatReplyMarkup: context.formatReplyMarkup,
      id: chatKey,
      lane: tab.questionLane ?? lane,
      archived: context.conversation?.archived,
      onAnswer: answerQuestion && (payload => submitAgentAnswer(record, tab, answerQuestion, payload)),
      onError: error => {
        if (agentPanes.get(tab.id) === record) showPaneError(record, error);
      },
    });
    syncComposer(record);
    refreshQueue(record, steering);
    record.slash.refresh();
  }

  function paintAgentPane(record, tab) {
    if (tab.nativeWorkerId) {
      paintNativeWorkerPane(record, tab);
      return;
    }
    const { lane, reports = emptyHistory } = tab;
    const messages = lane?.messages ?? emptyHistory;
    const runs = lane?.runs ?? emptyHistory;
    const steering = agentSteering(record, lane);
    const { pending } = steering;
    const optimistic = window.convokeFollowUpQueue.pendingComposerMessages(lane, pendingAgentSends.get(record.key));
    const answer = record.optimisticAnswer;
    const unacknowledged = answer && !messages.some(message => message.id === answer.id) &&
      !lane?.queuedMessages?.some(message => message.id === answer.id) ? [answer, ...optimistic] : optimistic;
    paintWorkerComposer(record, tab, steering);
    const appearance = [context.conversation?.archived, tab.label, tab.provider];
    const pendingEntries = [...pending.values()];
    const previous = record.transcriptInputs;
    const inputs = { appearance, messages, runs, pendingEntries, unacknowledged, reports };
    record.transcriptInputs = inputs;
    if (sameTranscript(previous, inputs, tab.id)) return;

    const byRun = new Map(runs.map(run => [run.id, run]));
    const anchors = new Set([...reports.map(report => report.run.id),
      ...messages.filter(message => message.followUpMode !== 'steer' && byRun.has(message.runId)).map(message => message.runId)]);
    const visibleMessages = messages.filter(message => message.followUpMode !== 'steer' || !anchors.has(message.runId ?? message.sourceRunId));
    const replied = new Set(messages.filter(message => message.role === 'assistant').map(message => message.runId));
    const lastUserByRun = new Map(visibleMessages.filter(message => message.role === 'user').map(message => [message.runId, message]));
    const rows = reports.flatMap(report => reportRows(record, tab, report, steering.byRun.get(report.run.id)));
    for (const message of visibleMessages) {
      const run = byRun.get(message.runId);
      const steers = steering.byRun.get(run?.id);
      if (message.role === 'user') {
        const model = run?.model || run?.agents?.find(agent => agent.id === tab.id);
        const { onEdit, onSelectVersion } = context;
        rows.push({ at: message.createdAt, model, messageId: message.id, draw: () => window.convokeMessageActions.user({
          message,
          key: JSON.stringify([chatKey, tab.id, message.id]),
          dictationKey: JSON.stringify([chatKey, tab.id, 'message', message.id]),
          makeChatLink: context.makeChatLink,
          onEdit: onEdit ? text => onEdit(tab.id, message.id, text) : null,
          onSelectVersion: onSelectVersion ? version => onSelectVersion(tab.id, message.id, version) : null,
        }) });
        if (run && !replied.has(run.id) && lastUserByRun.get(run.id) === message) {
          const agent = run.agents?.find(item => item.id === tab.id) ?? run.agents?.[0];
          rows.push({ at: run.finishedAt ?? message.createdAt, model, runId: run.id,
            draw: () => makeResponse(record, tab, agent?.text, run, null, null, undefined, steers) });
        }
      } else if (message.role === 'assistant') {
        rows.push({ at: message.createdAt, model: run?.model, messageId: message.id, runId: run?.id,
          draw: () => makeResponse(record, tab, message.text, run, null, message, undefined, steers) });
      }
    }
    const children = [];
    let priorModel;
    for (const row of rows.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0))) {
      const previous = priorModel;
      if (context.showModelChange?.(previous, row.model)) {
        children.push({ draw: () => context.modelDivider(previous, row.model) });
      }
      if (row.model) priorModel = row.model;
      children.push(row);
    }
    for (const entry of pending.values()) {
      children.push({ draw: () => window.convokeFollowUpQueue.steeringMessage(entry, JSON.stringify([chatKey, tab.id, 'steering', entry.id])) });
    }
    for (const entry of unacknowledged) children.push({ draw: () => pendingUserMessage(tab, entry) });
    if (!children.length) {
      const empty = make('div', 'agent-conversation-empty');
      empty.append(make('h2', '', tab.label));
      children.push({ draw: () => empty });
    }
    record.messages.classList.toggle('empty', !rows.length && !pending.size && !unacknowledged.length);
    replaceTranscriptRows(record, children);
  }

  function paintRecoveredPane(record, tab) {
    const history = tab.history;
    if (record.history === history) return;
    record.history = history;
    const messages = history.messages ?? [];
    record.messages.classList.toggle('empty', !messages.length);
    if (!messages.length) {
      const empty = make('div', 'agent-conversation-empty');
      const status = history.error || (history.loading ? 'Loading worker history…' : 'No messages available.');
      const line = make('p', '', status);
      line.setAttribute('role', history.error ? 'alert' : 'status');
      empty.append(line);
      replaceTranscriptRows(record, [{ draw: () => empty }]);
      return;
    }
    const rows = messages.map(message => ({ messageId: message.id, draw: () => message.role === 'user'
      ? window.convokeMessageActions.user({ message, key: JSON.stringify([chatKey, tab.id, message.id]) })
      : makeResponse(record, tab, message.text, null, null, message) }));
    replaceTranscriptRows(record, rows);
  }

  function stopNativeWorkerPoll(record) {
    clearTimeout(record.nativeTimer);
    record.nativeTimer = undefined;
  }

  function refreshNativeWorker(record, tab) {
    const load = context.readCodexWorker;
    const { nativeState: state } = record;
    if (!load || document.hidden || state.request) return;
    if (!state.needsRead && state.attemptedRevision === tab.nativeRevision) {
      const interval = working.has(tab.status) ? nativePollActive : nativePollIdle;
      if (record.nativeTimer !== undefined && record.nativeInterval === interval) return;
      stopNativeWorkerPoll(record);
      record.nativeInterval = interval;
      record.nativeTimer = setTimeout(() => {
        record.nativeTimer = undefined;
        state.needsRead = true;
        paint();
      }, interval);
      return;
    }
    stopNativeWorkerPoll(record);
    const owner = layout;
    state.needsRead = false;
    state.attemptedRevision = tab.nativeRevision;
    state.request = Promise.resolve().then(() => load(tab.nativeWorkerId)).then(result => {
      if (state.needsRead) return;
      state.revision = tab.nativeRevision;
      state.result = result;
      state.readError = undefined;
      for (const message of result.messages ?? []) state.sent.delete(message.id);
    }).catch(error => {
      if (state.needsRead) return;
      state.readError = error?.message || 'Could not load worker history.';
    }).finally(() => {
      state.request = undefined;
      if (layout === owner) rebuildTabs();
    });
  }

  function paintNativeWorkerPane(record, tab) {
    const { nativeState: state } = record;
    if (!record.nativeVisible) {
      record.nativeVisible = true;
      if (!state.request) state.needsRead = true;
    }
    refreshNativeWorker(record, tab);
    const { lane } = tab;
    const steering = agentSteering(record, lane);
    paintWorkerComposer(record, tab, steering);
    const local = new Map(lane?.messages?.map(message => [message.id, message]));
    const history = state.result?.messages ?? [
      ...(tab.instructions ? [{ id: 'task', role: 'user', text: tab.instructions }] : []),
      ...(tab.text ? [{ id: 'report', role: 'assistant', text: tab.text, createdAt: tab.updatedAt }] : []),
    ];
    // The Codex history determines which rows belong to this child and their order.
    // The local lane adds attachment details when a row is persisted there.
    const messages = history.map(message => local.has(message.id) ? { ...message, ...local.get(message.id) } : message);
    const seen = new Set(messages.map(message => message.id));
    for (const message of state.sent.values()) {
      if (!seen.has(message.id)) {
        messages.push(local.get(message.id) ?? message);
        seen.add(message.id);
      }
    }
    const group = pendingAgentSends.get(record.key);
    const pending = window.convokeFollowUpQueue.pendingComposerMessages({ messages, queuedMessages: lane?.queuedMessages }, group);
    const optimistic = [...pending];
    if (record.optimisticAnswer && !seen.has(record.optimisticAnswer.id)) optimistic.push(record.optimisticAnswer);
    const pendingSteers = [...steering.pending.values()].filter(entry => !seen.has(entry.id));
    const loading = !state.result && !state.readError && Boolean(state.request);
    const live = working.has(tab.status);
    const question = window.convokeAgentQuestion.unanswered(lane)?.question;
    let progress = '';
    if (pending.length) progress = 'Sending message…';
    else if (question) progress = context.onAnswerQuestion && !context.conversation?.archived ? '' : question.prompt;
    else if (tab.status === 'queued') progress = 'Queued…';
    else if (live) progress = tab.progress || messages.at(-1)?.role === 'assistant' ? 'Responding…' : 'Thinking…';
    else if (tab.status === 'waiting_for_input') progress = 'Waiting for your input';
    if (record.nativeProgress !== progress || record.nativeStatus !== tab.status) {
      record.nativeProgress = progress;
      record.nativeStatus = tab.status;
      const mark = progress && context.statusTag?.(tab.status);
      if (mark) mark.setAttribute('aria-hidden', 'true');
      record.progress.replaceChildren(...(mark ? [mark, progress] : [progress]));
    }
    record.progress.hidden = !progress;
    const error = state.readError || state.result?.error;
    if (record.nativeError.textContent !== (error ?? '')) {
      record.nativeError.textContent = error ?? '';
    }
    record.nativeError.hidden = !error;
    const previous = record.nativeHistory;
    if (previous && previous.loading === loading && sameItems(previous.messages, messages) &&
        sameItems(previous.optimistic, optimistic) && sameItems(previous.pendingSteers, pendingSteers)) return;
    record.nativeHistory = { messages, optimistic, pendingSteers, loading };
    const rows = messages.map(message => ({ messageId: message.id, draw: () => message.role === 'user'
      ? window.convokeMessageActions.user({ message, key: JSON.stringify([chatKey, tab.id, message.id]), makeChatLink: context.makeChatLink })
      : makeResponse(record, tab, message.text, null, null, message) }));
    for (const entry of pendingSteers) {
      rows.push({ draw: () => window.convokeFollowUpQueue.steeringMessage(entry, JSON.stringify([chatKey, tab.id, 'steering', entry.id])) });
    }
    for (const message of optimistic) rows.push({ messageId: message.id, draw: () => pendingUserMessage(tab, message) });
    record.messages.classList.toggle('empty', !rows.length);
    if (!rows.length) {
      rows.push({ draw: () => {
        const empty = make('div', 'agent-conversation-empty');
        const line = make('p', '', loading ? 'Loading worker history…' : 'No messages available.');
        line.setAttribute('role', 'status');
        empty.append(line);
        return empty;
      } });
    }
    replaceTranscriptRows(record, rows);
  }

  function paint() {
    for (const [id, record] of agentPanes) {
      if (record.queueEdit && (layout.selected !== id || context.conversation?.archived || tabs.get(id)?.role === 'reviewer')) {
        cancelQueueEdit(record);
      }
    }
    const workbench = window.convokeWorkbench;
    workbench?.setDockedTools(layout.tools, chatKey);
    paintTabBar();
    deck.dataset.paneCount = String(layout.ids.filter(Boolean).length);
    for (const [index, slot] of slots.entries()) {
      const id = layout.ids[index];
      slot.element.hidden = !id;
      if (!id) continue;
      const tab = tabs.get(id);
      slot.title.textContent = tab.label;
      slot.element.setAttribute('aria-labelledby', tabId(id));
      slot.element.classList.toggle('focused', id === layout.selected);
      slot.element.classList.toggle('chat-pane-tool', Boolean(tab.tool));
      slot.returnTool.hidden = !tab.tool;
      if (tab.tool) {
        const label = 'Move ' + tab.label + ' to sidebar';
        slot.returnTool.setAttribute('aria-label', label);
        slot.returnTool.title = label;
      }
      let wanted = mainContent;
      let record;
      if (tab.tool) {
        wanted = tab.panel;
      } else if (id !== mainId) {
        if (!agentPanes.has(id)) agentPanes.set(id, tab.recovered && !tab.nativeWorkerId
          ? createTranscript() : createAgentPane(id, tab.nativeWorkerId));
        record = agentPanes.get(id);
        wanted = record.section;
      }
      if (slot.content.firstElementChild !== wanted) slot.content.replaceChildren(wanted);
      if (record) {
        if (tab.recovered && !tab.nativeWorkerId) paintRecoveredPane(record, tab);
        else {
          if (tab.role !== 'reviewer') enableDictation(record);
          paintAgentPane(record, tab);
        }
      }
    }
    for (const [id, tab] of tabs) {
      if (tab.tool && !layout.ids.includes(id) && tab.panel.parentElement !== storage) storage.append(tab.panel);
    }
    const showMain = layout.ids.includes(mainId);
    if (!showMain && mainContent.parentElement !== storage) storage.append(mainContent);
    if (mainVisible !== showMain) {
      mainVisible = showMain;
      context.onMainVisibility?.(showMain);
    }
    if (selectedChat !== chatKey || selectedTab !== layout.selected) {
      selectedChat = chatKey;
      selectedTab = layout.selected;
      context.onSelection?.(chatKey, selectedTab);
    }
    for (const [id, record] of agentPanes) {
      if (layout.ids.includes(id)) continue;
      if (record.nativeState) {
        record.nativeVisible = false;
        stopNativeWorkerPoll(record);
      }
      record.answerComposer?.close();
      if (record.dictation) disposeDictation(record);
    }
    void workbench?.syncBrowserViewport();
  }

  for (const [index, slot] of slots.entries()) {
    const moveBack = action('Move to sidebar', 'sidebar', 'chat-pane-return');
    moveBack.append(make('span', '', 'Move to sidebar'));
    moveBack.hidden = true;
    moveBack.addEventListener('click', () => returnTool(layout?.ids[index]));
    slot.close.before(moveBack);
    slot.returnTool = moveBack;
    slot.close.addEventListener('click', () => closePane(index));
    slot.element.addEventListener('focusin', () => {
      if (!layout?.ids[index] || layout.selected === layout.ids[index]) return;
      layout.selected = layout.ids[index];
      paint();
    });
  }

  function cancelPointer(event) {
    if (drag?.pointerId === event.pointerId) endDrag();
  }

  window.addEventListener('pointermove', moveDrag, true);
  function invalidateDragBounds() {
    tabTrack = undefined;
    if (drag) { drag.bounds = undefined; drag.lastDrop = undefined; }
  }
  const dragResize = new ResizeObserver(invalidateDragBounds);
  dragResize.observe(tabList);
  dragResize.observe(paneArea);
  window.addEventListener('resize', invalidateDragBounds);
  window.addEventListener('pointerup', releaseDrag, true);
  window.addEventListener('pointercancel', cancelPointer, true);
  window.addEventListener('lostpointercapture', event => {
    if (!event.buttons) cancelPointer(event);
  }, true);
  window.addEventListener('blur', endDrag);
  window.addEventListener('keydown', event => {
    if (drag && event.key === 'Escape') {
      suppressClick = drag.id;
      endDrag();
      event.preventDefault();
    }
  });

  function render(next) {
    context = next;
    const nextKey = next.conversation?.id ?? null;
    const changedChat = !layout || chatKey !== nextKey;
    if (changedChat) {
      workerMenu.hidePopover();
      for (const record of agentPanes.values()) {
        record.renderQuestion?.({});
        if (record.nativeState) stopNativeWorkerPoll(record);
        if (record.queueEdit) cancelQueueEdit(record);
        // The dictation result may arrive after this textarea and its current selection are gone.
        if (record.dictation?.busy || drafts.has(record.key)) drafts.set(record.key, readDraft(record.input));
        disposeDictation(record);
        record.section.remove();
      }
      agentPanes.clear();
      chatKey = nextKey;
      endDrag();
      clearToolDrop();
      stopTabSettling();
      if (!conversations.has(chatKey)) conversations.set(chatKey, {
        ids: [mainId, null, null], selected: mainId, order: [], closed: new Set(), tools: new Set(), recoveredWorkers: new Map(),
        questions: new Map(), nativeWorkerStates: new Map(),
      });
      layout = conversations.get(chatKey);
    }
    rebuildTabs();
    if (changedChat) {
      const button = tabElements.get(layout.selected).button;
      tabList.scrollLeft = Math.max(0, button.offsetLeft + button.offsetWidth - tabList.clientWidth);
    }
  }

  document.addEventListener('visibilitychange', () => {
    for (const record of agentPanes.values()) {
      if (!record.nativeVisible) continue;
      if (document.hidden) stopNativeWorkerPoll(record);
      else if (!record.nativeState.request) record.nativeState.needsRead = true;
    }
    if (!document.hidden && layout) paint();
  });

  function rebuildTabs() {
    tabs = buildTabs(context.conversation);
    const questions = new Map();
    for (const [id, { questionKey }] of tabs) {
      if (!questionKey) continue;
      questions.set(id, questionKey);
      if (layout.questions.get(id) !== questionKey) showTab(id);
    }
    layout.questions = questions;
    for (const id of layout.closed) if (!tabs.has(id)) layout.closed.delete(id);
    layout.order = [...new Set([...layout.order, ...tabs.keys()])].filter(id => tabs.has(id) && !layout.closed.has(id));
    syncLayout();
    paint();
    paintWorkerMenu();
  }

  function updateCodexWorkers(id, workers) {
    if (!layout || id !== chatKey) return;
    const signature = JSON.stringify(workers);
    if (layout.codexWorkerSignature === signature) return;
    layout.codexWorkerSignature = signature;
    layout.discoveredCodexWorkers = workers;
    rebuildTabs();
  }

  function codexWorkers(id) {
    if (!layout || id !== chatKey) return [];
    return [...tabs.values()].filter(tab => Boolean(tab.nativeWorkerId));
  }

  function openAgent(id) {
    selectTab(id);
  }

  function openRecoveredWorker(worker, load) {
    if (!chatKey || !worker?.id || typeof load !== 'function') return;
    const owner = layout;
    const id = 'recovered/' + worker.id;
    let tab = owner.recoveredWorkers.get(id);
    if (!tab) {
      tab = { id, label: worker.title || 'Claude worker', provider: worker.provider || 'claude', model: worker.model,
        status: worker.status || 'completed', recovered: true };
      owner.recoveredWorkers.set(id, tab);
      tabs.set(id, tab);
      owner.order.push(id);
    }
    if (tab.history && !tab.history.error) {
      selectTab(id, true);
      return;
    }
    tab.history = { loading: true };
    selectTab(id, true);
    return Promise.resolve().then(load).then(result => {
      tab.history = { messages: result.messages };
    }).catch(error => {
      tab.history = { error: error?.message || 'Could not load worker history. Select the worker to retry.' };
    }).finally(() => {
      if (layout === owner) paint();
    });
  }

  function selectedAgent(id) {
    return chatKey === id ? layout?.selected : undefined;
  }

  function dockAgent(id, position) {
    const index = positions.indexOf(position);
    if (index >= 0) dockTab(id, index);
  }

  function openTool(tool, focus) {
    selectTab('tool/' + tool, focus);
  }

  function restoreDrafts(entries) {
    for (const { conversationId, agentId, text } of entries) {
      drafts.set(JSON.stringify([conversationId, agentId]), { text, start: text.length, end: text.length, direction: 'none',
        scrollTop: 0, scrollLeft: 0 });
    }
  }

  return { render, restoreDrafts, openAgent, openRecoveredWorker, selectedAgent, workerSelection, dockAgent, dockTool, openTool,
    toolDropTarget, previewToolDrop, clearToolDrop, updateCodexWorkers, codexWorkers, renderThrough };
})();
