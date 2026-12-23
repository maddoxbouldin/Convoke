'use strict';

window.convokeWorkbench = (() => {
  const api = window.convoke;
  const initialOrder = ['files', 'git', 'agents', 'terminals', 'browsers', 'remote-control'];
  const tabNames = { chats: 'Chats', files: 'Files', git: 'Git', agents: 'Agents', terminals: 'Terminals', browsers: 'Browser', 'remote-control': 'Remote Control' };
  const tabIcons = { chats: 'chat', files: 'folder', git: 'branch', agents: 'agents', terminals: 'terminal', browsers: 'browser', 'remote-control': 'phone' };
  const remoteStartupMessages = {
    listening: 'Opening the phone connection…',
    'starting-relay': 'Connecting to the Internet relay…',
    'checking-route': 'Checking that the phone link is reachable…',
    'waiting-dns': 'Cloudflare is still publishing the link. This can take several minutes. You can leave this panel open or come back later.',
    'waiting-route': 'Waiting for the Internet relay to respond. Convoke will keep checking in the background.',
    'retrying-relay': 'The Internet relay didn’t respond. Trying a new link…',
  };
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const buttons = new Map();
  const panels = new Map();
  const boards = new Map();
  const animations = new Map();
  const selectedTerminals = new Map();
  const pending = new Set();
  const { order, leftTools } = storedLayout();
  let docked = new Set();
  let layoutConversationId;
  let live;
  let terminalView;
  let browserView;
  let gitView;
  let remoteView;
  let sideConversationsView;
  let recoveredClaudeWorkersView;
  let codexWorkersView;
  let detailsDialog;
  let scope;
  let tools;
  let git;
  let toolRequest = 0;
  let gitRequest = 0;
  let toolRefreshTimer;
  let terminalRefreshFrame;
  let drag;
  let ignoredClick;
  let tabGhost;
  let returnGeometry;
  let viewportSignature;
  let viewportRequest;

  function storedLayout() {
    try {
      const saved = JSON.parse(localStorage.getItem('convoke.workbenchLayout'));
      const oldOrder = saved?.order ?? JSON.parse(localStorage.getItem('convoke.workbenchOrder'));
      const order = Array.isArray(oldOrder) ? oldOrder.filter(id => initialOrder.includes(id)) : [];
      const left = Array.isArray(saved?.leftTools) ? saved.leftTools.filter(id => initialOrder.includes(id)) : [];
      return { order: [...new Set([...order, ...initialOrder])], leftTools: new Set(left) };
    } catch { /* Preferences may be unavailable. */ }
    return { order: [...initialOrder], leftTools: new Set() };
  }

  function saveLayout() {
    try { localStorage.setItem('convoke.workbenchLayout', JSON.stringify({ order, leftTools: [...leftTools] })); }
    catch { /* Preferences may be unavailable. */ }
  }

  function sideFor(id) {
    return id === 'chats' || leftTools.has(id) ? 'left' : 'right';
  }

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
  }

  function glyph(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-hidden', 'true');
    if (name === 'browser' || name === 'branch') {
      svg.setAttribute('viewBox', '0 0 24 24');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', name === 'browser'
        ? 'M3.5 6.5h17v12h-17zM3.5 10.5h17M7 8.5h.01m3 0h.01'
        : 'M6 8v8m0-3c.5-3 3.75-4 6.5-4H16M8 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm0 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM20 9a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z');
      svg.append(path);
    } else {
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', '#i-' + name);
      svg.append(use);
    }
    return svg;
  }

  function button(label, image, handler, className = 'icon-button compact', visibleLabel = false) {
    const control = node('button', className);
    control.type = 'button';
    control.title = label;
    control.setAttribute('aria-label', label);
    if (image) control.append(glyph(image));
    if (visibleLabel) control.append(node('span', '', label));
    if (handler) control.addEventListener('click', handler);
    return control;
  }

  function message(element, error) {
    const text = error ? String(error.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '';
    element.textContent = text;
    element.hidden = !text;
  }

  function errorNotice() {
    const element = node('p', 'workbench-error');
    element.hidden = true;
    element.setAttribute('role', 'alert');
    return element;
  }

  function request(method, payload = {}, conversationId = scope?.id) {
    if (!conversationId) return Promise.reject(new Error('Start a chat to use workspace tools.'));
    if (typeof api?.[method] !== 'function') return Promise.reject(new Error('This workspace tool is unavailable.'));
    return api[method]({ conversationId, ...payload });
  }

  function guarded(key, notice, operation) {
    if (pending.has(key)) return;
    pending.add(key);
    message(notice, null);
    void Promise.resolve().then(operation).catch(error => message(notice, error)).finally(() => pending.delete(key));
  }

  function mountBoard(side, host, label, selected) {
    host.classList.add('workbench');
    host.dataset.side = side;
    const strip = node('div', 'workbench-tabs');
    strip.id = 'workbench-tabs-' + side;
    strip.setAttribute('role', 'tablist');
    strip.setAttribute('aria-label', label);
    const hint = node('span', 'workbench-return-hint', 'Move to right panel');
    hint.hidden = true;
    hint.setAttribute('aria-hidden', 'true');
    const slot = node('span', 'workbench-tab workbench-return-slot');
    slot.hidden = true;
    slot.setAttribute('aria-hidden', 'true');
    const underline = window.convokeTabUnderline(strip);
    strip.append(hint, slot);
    host.prepend(strip);
    boards.set(side, { side, host, strip, hint, slot, underline, selected, returnIndex: null });
  }

  function enableRightResize(host) {
    const widthPreference = 'convoke.workbenchWidth';
    const minimum = 170;
    const maximum = 790;
    const compact = matchMedia('(max-width: 510px)');
    const body = host.parentElement;
    const handle = node('div', 'workbench-width-handle');
    handle.tabIndex = 0;
    handle.title = 'Drag to resize right panel. Double-click to reset.';
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-label', 'Right panel width');
    handle.setAttribute('aria-orientation', 'vertical');
    handle.setAttribute('aria-controls', host.id);
    handle.setAttribute('aria-valuemin', minimum);
    host.before(handle);
    let preferred = null;
    let drag;
    let frame = 0;
    try {
      const value = Number(localStorage.getItem(widthPreference));
      if (Number.isFinite(value) && value >= minimum && value <= maximum) preferred = Math.round(value);
    } catch { /* Preferences may be unavailable. */ }

    const limit = () => Math.max(minimum, Math.min(maximum, body.clientWidth - 320));
    const clamp = width => Math.max(minimum, Math.min(limit(), Math.round(width)));
    const widthAt = x => clamp(drag.width + drag.x - x);

    function showWidth(width) {
      host.classList.toggle('workbench-custom-width', width !== null);
      if (width === null) host.style.removeProperty('--workbench-width');
      else host.style.setProperty('--workbench-width', clamp(width) + 'px');
      const shown = Math.round(host.getBoundingClientRect().width);
      if (!shown || compact.matches) return;
      handle.setAttribute('aria-valuemax', Math.max(shown, limit()));
      handle.setAttribute('aria-valuenow', shown);
      handle.setAttribute('aria-valuetext', shown + ' pixels');
    }

    function commitWidth(width) {
      preferred = width;
      showWidth(width);
      try {
        if (width === null) localStorage.removeItem(widthPreference);
        else localStorage.setItem(widthPreference, String(width));
      } catch { /* Preferences may be unavailable. */ }
    }

    function finishDrag(width) {
      if (!drag) return;
      const { pointerId, width: start } = drag;
      drag = null;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      handle.removeAttribute('data-browser-overlay');
      body.classList.remove('workbench-resizing');
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      if (width !== undefined && width !== clamp(start)) commitWidth(width);
      else showWidth(preferred);
      void syncBrowserViewport();
    }

    handle.addEventListener('pointerdown', event => {
      if (drag || compact.matches || !event.isPrimary || event.button !== 0) return;
      drag = { pointerId: event.pointerId, x: event.clientX, width: host.getBoundingClientRect().width };
      handle.setPointerCapture(event.pointerId);
      handle.setAttribute('data-browser-overlay', '');
      body.classList.add('workbench-resizing');
      void syncBrowserViewport();
      event.preventDefault();
    });
    handle.addEventListener('pointermove', event => {
      if (event.pointerId !== drag?.pointerId) return;
      drag.next = widthAt(event.clientX);
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        showWidth(drag.next);
      });
    });
    handle.addEventListener('pointerup', event => {
      if (event.pointerId === drag?.pointerId) finishDrag(widthAt(event.clientX));
    });
    for (const type of ['pointercancel', 'lostpointercapture']) {
      handle.addEventListener(type, event => { if (event.pointerId === drag?.pointerId) finishDrag(); });
    }
    window.addEventListener('blur', () => finishDrag());
    handle.addEventListener('dblclick', () => commitWidth(null));
    handle.addEventListener('keydown', event => {
      if (drag) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          finishDrag();
        }
        return;
      }
      const width = host.getBoundingClientRect().width;
      let next;
      switch (event.key) {
        case 'ArrowLeft': next = clamp(width + 16); break;
        case 'ArrowRight': next = clamp(width - 16); break;
        case 'Home': next = minimum; break;
        case 'End': next = limit(); break;
        case 'Enter': next = null; break;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
      commitWidth(next);
    });
    const observer = new ResizeObserver(() => {
      if (compact.matches) finishDrag();
      if (!drag) showWidth(preferred);
    });
    observer.observe(body);
    observer.observe(host);
    showWidth(preferred);
  }

  function mount() {
    const left = document.getElementById('sidebar-workbench');
    const right = document.getElementById('workspace-panel');
    const chatsPanel = document.getElementById('workbench-panel-chats');
    const filesSection = document.getElementById('workspace-files')?.closest('.workspace-panel-section');
    const agentsSection = document.getElementById('workspace-agents')?.closest('.workspace-panel-section');
    if (!left || !right || !chatsPanel || !filesSection || !agentsSection) return false;
    mountBoard('left', left, 'Left panel tabs', 'chats');
    mountBoard('right', right, 'Right panel tabs', 'files');
    enableRightResize(right);
    tabGhost = node('div', 'chat-tab chat-tab-ghost');
    tabGhost.hidden = true;
    tabGhost.setAttribute('aria-hidden', 'true');
    document.body.append(tabGhost);
    const geometryObserver = new ResizeObserver(() => {
      returnGeometry = undefined;
      if (drag) drag.geometry = undefined;
    });
    geometryObserver.observe(left);
    geometryObserver.observe(right);
    live = node('p', 'sr-only');
    live.setAttribute('role', 'status');
    right.after(live);
    terminalView = makeTerminalView();
    browserView = makeBrowserView();
    gitView = makeGitView();
    remoteView = makeRemoteControlView();
    sideConversationsView = makeHistoryView('Side conversations', 'side-conversations-heading', refreshSideConversations);
    recoveredClaudeWorkersView = makeHistoryView('External Claude workers', 'recovered-claude-workers-heading', refreshRecoveredClaudeWorkers);
    codexWorkersView = makeHistoryView('Codex sub-agents', 'codex-workers-heading', refreshCodexWorkers);
    const agentsPanel = node('div');
    agentsPanel.append(agentsSection, codexWorkersView.root, recoveredClaudeWorkersView.root, sideConversationsView.root);
    const children = {
      files: filesSection, git: gitView.root, agents: agentsPanel, terminals: terminalView.root,
      browsers: browserView.root, 'remote-control': remoteView.root,
    };
    for (const id of ['chats', ...initialOrder]) {
      const panel = id === 'chats' ? chatsPanel : node('div');
      panel.classList.add('workbench-tab-panel');
      panel.id = 'workbench-panel-' + id;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', 'workbench-tab-' + id);
      if (id !== 'chats') panel.append(children[id]);
      panels.set(id, panel);
      const tab = button(tabNames[id], tabIcons[id], event => {
        if (ignoredClick === id && event.detail > 0) return;
        selectTab(id);
      }, 'workbench-tab', true);
      tab.id = 'workbench-tab-' + id;
      tab.dataset.tool = id;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', panel.id);
      tab.addEventListener('keydown', event => tabKey(event, id));
      if (id !== 'chats') {
        tab.title = tabNames[id] + ' · Drag to another panel or use Ctrl+Shift+Left or Right.';
        tab.addEventListener('pointerdown', event => startDrag(event, id));
        tab.addEventListener('lostpointercapture', event => finishDrag(event, true));
        tab.addEventListener('dragstart', event => event.preventDefault());
      }
      buttons.set(id, tab);
    }
    document.addEventListener('pointermove', moveDrag);
    document.addEventListener('pointerup', event => finishDrag(event));
    document.addEventListener('pointercancel', event => finishDrag(event, true));
    window.addEventListener('blur', cancelDrag);
    window.addEventListener('keydown', event => {
      if (drag && event.key === 'Escape') {
        cancelDrag();
        event.preventDefault();
      }
    });
    watchBrowserViewport();
    api?.onRemoteControlState?.(remoteControlChanged);
    api?.onWorkbenchChange?.(event => {
      if (event?.conversationId !== scope?.id) return;
      if (event.type === 'browser-open') {
        selectTab('browsers');
        void refreshTools();
        return;
      }
      if (event.type === 'terminal') {
        if (!terminalRefreshFrame) terminalRefreshFrame = requestAnimationFrame(() => {
          terminalRefreshFrame = null;
          void refreshTools();
        });
        return;
      }
      if (toolRefreshTimer) return;
      toolRefreshTimer = setTimeout(() => {
        toolRefreshTimer = null;
        void refreshTools();
      }, 45);
    });
    syncSidePanels();
    return true;
  }

  function sideOrder(side, includeDocked = false) {
    const ids = order.filter(id => sideFor(id) === side && (includeDocked || !docked.has(id)));
    if (side === 'left') ids.unshift('chats');
    return ids;
  }

  function syncSidePanels() {
    returnGeometry = undefined;
    const focused = document.activeElement;
    for (const board of boards.values()) {
      const { side, host, strip, hint, slot, underline } = board;
      const ids = sideOrder(side);
      if (!ids.includes(board.selected)) board.selected = ids[0];
      host.classList.toggle('workbench-browser-open', board.selected === 'browsers');
      host.classList.toggle('workbench-terminal-open', board.selected === 'terminals');
      let next = strip.firstElementChild;
      for (const id of sideOrder(side, true)) {
        const tab = buttons.get(id);
        const panel = panels.get(id);
        const isDocked = docked.has(id);
        if (next === slot) next = slot.nextElementSibling;
        if (next !== tab) strip.insertBefore(tab, next);
        next = tab.nextElementSibling;
        tab.hidden = isDocked;
        tab.setAttribute('aria-selected', String(board.selected === id));
        tab.tabIndex = board.selected === id ? 0 : -1;
        panel.hidden = !isDocked && board.selected !== id;
        if (isDocked) {
          panel.removeAttribute('role');
          panel.removeAttribute('aria-labelledby');
        } else {
          panel.setAttribute('role', 'tabpanel');
          panel.setAttribute('aria-labelledby', tab.id);
          if (panel.parentElement !== host) host.append(panel);
        }
      }
      host.hidden = !ids.length && hint.hidden && slot.hidden;
      underline(buttons.get(board.selected));
    }
    if (focused !== document.activeElement && focused?.matches('.workbench-tab:not([hidden])')) focused.focus({ preventScroll: true });
  }

  function setDockedTools(ids, conversationId) {
    layoutConversationId = conversationId;
    if (!boards.size || (docked.size === ids.size && [...docked].every(id => ids.has(id)))) return;
    if (drag && ids.has(drag.id)) cancelDrag();
    if (drag) drag.geometry = null;
    const remoteWasVisible = remoteControlMayBeVisible();
    const agentsWereVisible = toolMayBeVisible('agents');
    docked = new Set(ids);
    syncSidePanels();
    if (scope?.id === conversationId) {
      if (!tools && toolsMayBeVisible()) void refreshTools();
      if (!git && toolMayBeVisible('git')) void refreshGit();
      if (!agentsWereVisible && toolMayBeVisible('agents')) refreshAgentHistory();
    }
    if (remoteView.id === conversationId && !remoteWasVisible && remoteControlMayBeVisible()) void refreshRemoteControl();
  }

  function getTool(id) {
    const panel = id !== 'chats' && panels.get(id);
    if (panel) return { label: tabNames[id], panel, icon: () => glyph(tabIcons[id]) };
  }

  function selectTab(id, focus = false) {
    if (!buttons.has(id)) return;
    if (id === 'agents') refreshAgentHistory();
    if (docked.has(id)) {
      window.convokeAgentTabs?.openTool(id, focus);
      return;
    }
    boards.get(sideFor(id)).selected = id;
    syncSidePanels();
    if (focus) buttons.get(id).focus({ preventScroll: true });
    void syncBrowserViewport();
    if (scope?.id && id === 'git') void refreshGit();
    if (scope?.id && (id === 'terminals' || id === 'browsers') && !tools) void refreshTools();
    if (id === 'remote-control') void refreshRemoteControl();
  }

  function tabKey(event, id) {
    const direction = { ArrowLeft: 0, ArrowDown: 1, ArrowRight: 2 }[event.key];
    const side = sideFor(id);
    if (event.ctrlKey && event.shiftKey && (direction === 0 || direction === 2) && id !== 'chats') {
      event.preventDefault();
      const targetSide = direction === 0 ? 'left' : 'right';
      if (side !== targetSide) moveAcrossPanels(id, { side: targetSide, index: sideOrder(targetSide).length });
      return;
    }
    if (event.ctrlKey && event.altKey && direction !== undefined) {
      if (id === 'chats') return;
      event.preventDefault();
      window.convokeAgentTabs?.dockTool(id, { pane: direction });
      return;
    }
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const ids = sideOrder(side);
    const index = ids.indexOf(id);
    const offset = event.key === 'ArrowLeft' ? -1 : 1;
    if (event.altKey && event.key.startsWith('Arrow')) {
      if (id === 'chats') return;
      const target = Math.max(side === 'left' ? 1 : 0, Math.min(ids.length - 1, index + offset));
      if (index === target) return;
      const left = tabPositions(side);
      moveTab(id, { side, index: target });
      settleOrder(boards.get(side), left, true);
      return;
    }
    const next = event.key === 'Home' ? ids[0] : event.key === 'End' ? ids.at(-1) : ids[(index + offset + ids.length) % ids.length];
    selectTab(next, true);
  }

  function tabPositions(side) {
    return new Map(sideOrder(side).map(id => [id, buttons.get(id).getBoundingClientRect().left]));
  }

  function moveTab(id, { side, index }) {
    const ids = sideOrder(side).filter(name => name !== id);
    if (side === 'left') leftTools.add(id);
    else leftTools.delete(id);
    order.splice(order.indexOf(id), 1);
    const next = ids[index];
    const previous = ids[index - 1];
    const insertion = next && next !== 'chats' ? order.indexOf(next)
      : previous && previous !== 'chats' ? order.indexOf(previous) + 1 : order.length;
    order.splice(insertion, 0, id);
    saveLayout();
  }

  function placeReturnedTool(id, target) {
    if (target && docked.has(id)) moveTab(id, target);
  }

  function animatePositions(side, previous) {
    const positions = tabPositions(side);
    for (const [name, left] of previous) {
      if (positions.has(name)) animatePosition(name, left - positions.get(name));
    }
  }

  function moveAcrossPanels(id, target, previous = tabPositions(target.side)) {
    moveTab(id, target);
    selectTab(id, true);
    animatePositions(target.side, previous);
    live.textContent = tabNames[id] + ' moved to the ' + target.side + ' panel.';
  }

  function animatePosition(id, delta) {
    animations.get(id)?.cancel();
    if (Math.abs(delta) < 1 || reducedMotion.matches) return;
    const motion = buttons.get(id).animate(
      [{ transform: 'translateX(' + delta + 'px)' }, { transform: 'translateX(0)' }],
      { duration: 150, easing: 'cubic-bezier(.19,.63,.33,1)' }
    );
    animations.set(id, motion);
  }

  function settleOrder(board, position, reordered) {
    board.strip.classList.remove('reordering-workbench-tabs');
    for (const id of sideOrder(board.side)) {
      const element = buttons.get(id);
      animations.get(id)?.cancel();
      element.style.translate = '';
      element.classList.remove('dragging');
    }
    if (reordered) syncSidePanels();
    if (position.size) animatePositions(board.side, position);
    board.underline(buttons.get(board.selected));
  }

  function readDragGeometry(side, tab) {
    const { strip } = boards.get(side);
    const ids = sideOrder(side);
    const bounds = strip.getBoundingClientRect();
    const lefts = ids.map(name => buttons.get(name).offsetLeft);
    const centers = ids.map((name, index) => lefts[index] + buttons.get(name).offsetWidth / 2);
    return { bounds, tabWidth: tab.offsetWidth, ids, lefts, centers };
  }

  function startDrag(event, id) {
    if (event.button !== 0 || !event.isPrimary || drag) return;
    const tab = buttons.get(id);
    const bounds = tab.getBoundingClientRect();
    const side = sideFor(id);
    drag = {
      id, tab, side, pointerId: event.pointerId, x: event.clientX, y: event.clientY,
      holdX: event.clientX - bounds.left, holdY: event.clientY - bounds.top,
    };
    tab.setPointerCapture(event.pointerId);
  }

  function onRail(x, y, bounds) {
    return x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom;
  }

  function readReturnGeometry(sourceSide) {
    const candidates = [];
    for (const board of boards.values()) {
      const { side, host, strip, hint, slot } = board;
      const ids = sideOrder(side);
      const sidebar = side === 'left' ? host.closest('.sidebar') : null;
      if (sourceSide === side || host.inert || sidebar?.closest('.sidebar-collapsed')) continue;
      if (host.hidden) host.hidden = false;
      if (!ids.length && slot.hidden) hint.hidden = false;
      candidates.push({ board, ids, sidebar });
    }
    return candidates.filter(({ board }) => board.strip.checkVisibility({ visibilityProperty: true }))
      .map(({ board, ids, sidebar }) => {
        const bounds = board.strip.getBoundingClientRect();
        if (board.returnTrack?.width !== bounds.width) {
          const centers = ids.map(id => {
            const tab = buttons.get(id);
            return tab.offsetLeft + tab.offsetWidth / 2;
          });
          board.returnTrack = { width: bounds.width, centers };
        }
        return { board, ids, bounds, sidebarBounds: sidebar?.getBoundingClientRect() };
      });
  }

  function setReturnTarget(board, ids, target, animate) {
    const { strip, hint, slot, side } = board;
    const hideHint = Boolean(ids.length || target !== null);
    if (hint.hidden !== hideHint) hint.hidden = hideHint;
    if (board.returnIndex === target) return;
    const positions = animate && !reducedMotion.matches ? tabPositions(side) : null;
    for (const id of ids) animations.get(id)?.cancel();
    board.returnIndex = target;
    slot.hidden = target === null;
    strip.classList.toggle('workbench-return-target', target !== null);
    if (target !== null) strip.insertBefore(slot, buttons.get(ids[target]) ?? hint);
    if (positions?.size) animatePositions(side, positions);
  }

  function previewReturn(active, x, y, sourceSide, animate = true) {
    if (!active) {
      if (!returnGeometry && ![...boards.values()].some(board => board.returnTrack || !board.hint.hidden)) return null;
      returnGeometry = undefined;
      for (const board of boards.values()) {
        const ids = sideOrder(board.side);
        setReturnTarget(board, ids, null, animate);
        board.returnTrack = undefined;
        if (!board.hint.hidden) board.hint.hidden = true;
        if (board.host.hidden === Boolean(ids.length)) board.host.hidden = !ids.length;
      }
      return null;
    }
    if (!returnGeometry || returnGeometry.sourceSide !== sourceSide) {
      returnGeometry = { sourceSide, candidates: readReturnGeometry(sourceSide) };
    }
    let destination = null;
    for (const { board, ids, bounds, sidebarBounds } of returnGeometry.candidates) {
      const { side, strip } = board;
      const overRail = bounds.width && onRail(x, y, bounds);
      let target = null;
      if (overRail || (sidebarBounds && onRail(x, y, sidebarBounds))) {
        const localX = x - bounds.left + strip.scrollLeft;
        const insertBefore = overRail ? board.returnTrack.centers.findIndex(center => localX < center) : -1;
        target = Math.max(side === 'left' ? 1 : 0, insertBefore < 0 ? ids.length : insertBefore);
        destination = { side, index: target };
      }
      setReturnTarget(board, ids, target, animate);
    }
    return destination;
  }

  function paintDrag(x, y, previewDock = true) {
    const { tab, id, side } = drag;
    const { strip } = boards.get(side);
    if (!drag.geometry) {
      drag.geometry = readDragGeometry(side, tab);
      drag.target = undefined;
    }
    const { bounds, ids, tabWidth, lefts, centers } = drag.geometry;
    if (!drag.started) {
      drag.started = true;
      for (const animation of animations.values()) animation.cancel();
      strip.classList.add('reordering-workbench-tabs');
      document.documentElement.classList.add('dragging-workbench-tab');
      void syncBrowserViewport();
    }
    const stayed = onRail(x, y, bounds);
    if (!stayed) {
      if (!drag.lifted) {
        drag.lifted = true;
        tabGhost.replaceChildren(glyph(tabIcons[id]), node('span', 'chat-tab-label', tabNames[id]));
      }
      tabGhost.style.transform = 'translate3d(' + (x - drag.holdX) + 'px,' + (y - drag.holdY) + 'px,0)';
      if (drag.stayed !== false) {
        tabGhost.hidden = false;
        tab.classList.add('chat-tab-source');
      }
      drag.stayed = false;
      drag.sideTarget = previewReturn(true, x, y, side);
      if (drag.sideTarget && drag.previewedDock) {
        window.convokeAgentTabs?.clearToolDrop();
        drag.previewedDock = false;
      } else if (!drag.sideTarget && previewDock) {
        window.convokeAgentTabs?.previewToolDrop(x, y);
        drag.previewedDock = true;
      }
      return false;
    }

    const from = ids.indexOf(id);
    const center = x - drag.holdX + tabWidth / 2 - bounds.left;
    let target = side === 'left' ? 1 : 0;
    for (let index = target + 1; index < centers.length; index++) {
      if (center < (centers[index - 1] + centers[index]) / 2) break;
      target = index;
    }
    if (!drag.stayed) {
      if (drag.lifted) tabGhost.hidden = true;
      previewReturn(false);
      drag.sideTarget = null;
      window.convokeAgentTabs?.clearToolDrop();
      tab.classList.remove('chat-tab-source');
      tab.classList.add('dragging');
    }
    drag.stayed = true;
    if (target !== drag.target) {
      drag.target = target;
      for (const [index, name] of ids.entries()) {
        if (name === id) continue;
        const slot = index > from && index <= target ? index - 1 : index < from && index >= target ? index + 1 : index;
        buttons.get(name).style.translate = slot === index ? '' : (lefts[slot] - lefts[index]) + 'px';
      }
    }
    const left = Math.max(bounds.left, Math.min(bounds.right - tabWidth, x - drag.holdX));
    const offset = left - bounds.left - lefts[from];
    if (offset !== drag.offset) {
      drag.offset = offset;
      tab.style.translate = offset + 'px';
    }
    return true;
  }

  function moveDrag(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (event.pointerType === 'mouse' && !(event.buttons & 1)) {
      finishDrag(event, true);
      return;
    }
    const { clientX, clientY } = event;
    if (!drag.moved && Math.hypot(clientX - drag.x, clientY - drag.y) < 6) return;
    if (clientX === drag.moveX && clientY === drag.moveY) return;
    drag.moved = true;
    drag.moveX = clientX;
    drag.moveY = clientY;
    if (!drag.frame) drag.frame = requestAnimationFrame(() => {
      drag.frame = undefined;
      paintDrag(drag.moveX, drag.moveY);
      drag.paintedX = drag.moveX;
      drag.paintedY = drag.moveY;
    });
  }

  function finishDrag(event, cancel = false) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const item = drag;
    cancelAnimationFrame(item.frame);
    const stayed = item.moved && !cancel && (item.paintedX === event.clientX && item.paintedY === event.clientY
      ? item.stayed : paintDrag(event.clientX, event.clientY, false));
    drag = null;
    if (item.tab.hasPointerCapture(event.pointerId)) item.tab.releasePointerCapture(event.pointerId);
    if (!item.moved) return;
    ignoredClick = item.id;
    setTimeout(() => { ignoredClick = null; }, 0);
    if (!item.started) return;
    const sideTarget = !cancel && !stayed ? item.sideTarget : null;
    const target = !cancel && !stayed && !sideTarget ? window.convokeAgentTabs?.toolDropTarget(event.clientX, event.clientY) : null;
    const previousTarget = sideTarget ? tabPositions(sideTarget.side) : null;
    const left = sideTarget ? new Map() : tabPositions(item.side);
    const reordered = stayed && item.target !== sideOrder(item.side).indexOf(item.id);
    if (reordered) moveTab(item.id, { side: item.side, index: item.target });
    tabGhost.hidden = true;
    item.tab.classList.remove('chat-tab-source');
    previewReturn(false, undefined, undefined, undefined, !sideTarget);
    window.convokeAgentTabs?.clearToolDrop();
    document.documentElement.classList.remove('dragging-workbench-tab');
    settleOrder(boards.get(item.side), left, reordered);
    if (sideTarget) moveAcrossPanels(item.id, sideTarget, previousTarget);
    else if (target) window.convokeAgentTabs?.dockTool(item.id, target);
    else if (reordered) live.textContent = tabNames[item.id] + ' moved to position ' + (sideOrder(item.side).indexOf(item.id) + 1) + '.';
    void syncBrowserViewport();
  }

  function cancelDrag() {
    if (drag) finishDrag({ pointerId: drag.pointerId }, true);
  }

  function empty(text) {
    return node('p', 'workspace-empty', text);
  }

  function field(placeholder, label) {
    const input = node('input', 'workbench-input');
    input.type = 'text';
    input.placeholder = placeholder;
    input.setAttribute('aria-label', label);
    return input;
  }

  function patchList(host, signature, rows) {
    if (host.signature === signature) return;
    const focused = host.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
    host.signature = signature;
    host.replaceChildren(...rows());
    if (focused) [...host.querySelectorAll('[data-focus-key]')].find(control => control.dataset.focusKey === focused)?.focus({ preventScroll: true });
  }

  function terminalForScope() {
    const id = selectedTerminals.get(scope?.id);
    return tools?.terminals?.find(terminal => terminal.id === id) ?? tools?.terminals?.[0];
  }

  function makeTerminalView() {
    const root = node('section', 'workbench-terminals');
    root.setAttribute('aria-label', 'Terminals');
    const error = errorNotice();
    const strip = node('div', 'workbench-terminal-strip');
    const tabs = node('div', 'workbench-terminal-tabs');
    tabs.setAttribute('role', 'group');
    tabs.setAttribute('aria-label', 'Terminal tabs');
    const add = button('Add terminal', 'plus', addTerminal, 'workbench-mini-button workbench-terminal-add', true);
    strip.append(tabs, add);
    strip.addEventListener('wheel', event => {
      if (!event.deltaX && tabs.scrollWidth > tabs.clientWidth && !event.ctrlKey) {
        tabs.scrollLeft += event.deltaY;
        event.preventDefault();
      }
    }, { passive: false });

    const toolbar = node('div', 'workbench-terminal-toolbar');
    const cwd = node('span', 'workbench-terminal-cwd');
    const status = node('span', 'workbench-terminal-status');
    status.setAttribute('role', 'status');
    const rename = button('Rename terminal', 'pencil', renameTerminal);
    const interrupt = button('Interrupt command', 'stop', interruptTerminal);
    toolbar.append(cwd, status, rename, interrupt);

    const viewport = node('div', 'workbench-terminal-viewport');
    const placeholder = node('div', 'workbench-terminal-placeholder');
    const hint = node('p');
    placeholder.setAttribute('role', 'status');
    placeholder.append(glyph('terminal'), hint);
    viewport.append(placeholder);
    root.append(strip, toolbar, error, viewport);
    new ResizeObserver(() => {
      const terminal = terminalForScope();
      const record = terminalView.sessions.get(terminal?.id);
      if (record?.snapshot.interactive) prepareTerminal(record);
    }).observe(viewport, { box: 'device-pixel-content-box' });
    return { root, error, tabs, add, toolbar, cwd, status, interrupt, viewport, placeholder, hint, sessions: new Map() };
  }

  function addTerminal() {
    const conversationId = scope?.id;
    const { add, error, viewport } = terminalView;
    guarded('terminalOpen:' + conversationId, error, async () => {
      add.disabled = true;
      try {
        await window.convokeTerminal.load();
        if (scope?.id !== conversationId) return;
        const titles = new Set(tools?.terminals?.map(terminal => terminal.title));
        let number = 1;
        while (titles.has('Terminal ' + number)) number++;
        const size = window.convokeTerminal.estimate(viewport);
        const terminal = await request('terminalOpen', { title: 'Terminal ' + number, interactive: true, ...size }, conversationId);
        selectedTerminals.set(conversationId, terminal.id);
        if (scope?.id !== conversationId) return;
        await refreshTools();
        if (terminalForScope()?.id === terminal.id) focusTerminal();
      } finally {
        add.disabled = !scope?.id || (tools?.terminals?.length ?? 0) >= 32;
      }
    });
  }

  function chooseTerminal(id) {
    selectedTerminals.set(scope.id, id);
    message(terminalView.error, null);
    drawTerminalView();
    focusTerminal();
  }

  function closeTerminal(id) {
    const conversationId = scope?.id;
    const { add, error, tabs } = terminalView;
    guarded('terminalClose:' + id, error, async () => {
      const terminals = tools?.terminals ?? [];
      const index = terminals.findIndex(terminal => terminal.id === id);
      await request('terminalClose', { id }, conversationId);
      if (scope?.id !== conversationId) return;
      const moveFocus = tabs.contains(document.activeElement);
      if (terminalForScope()?.id === id) {
        const next = terminals[index + 1] ?? terminals[index - 1];
        if (next) selectedTerminals.set(conversationId, next.id);
        else selectedTerminals.delete(conversationId);
      }
      await refreshTools();
      if (moveFocus && document.activeElement === document.body) {
        if (terminalForScope()) focusTerminal();
        else add.focus();
      }
    });
  }

  function renameTerminal() {
    const terminal = terminalForScope();
    if (!terminal) return;
    const conversationId = scope?.id;
    const view = dialogForm('Rename terminal', 'Rename');
    const name = field('Enter a name', 'Terminal name');
    name.value = terminal.title;
    name.required = true;
    name.maxLength = 80;
    view.fields.append(fieldLabel('Name', name));
    submitDialog(view, async () => {
      await request('terminalRename', { id: terminal.id, title: name.value }, conversationId);
      if (scope?.id === conversationId) await refreshTools();
    });
    view.dialog.showModal();
    name.focus();
    name.select();
  }

  function interruptTerminal() {
    const terminal = terminalForScope();
    if (!terminal) return;
    const conversationId = scope?.id;
    const record = terminalView.sessions.get(terminal.id);
    if (terminal.interactive) {
      queueTerminalInput(record, '\x03');
      focusTerminal();
      return;
    }
    guarded('terminalStop:' + terminal.id, terminalView.error, async () => {
      await request('terminalStop', { id: terminal.id }, conversationId);
      if (scope?.id === conversationId) await refreshTools();
    });
  }

  function focusTerminal() {
    const record = terminalView.sessions.get(terminalForScope()?.id);
    if (record?.emulator) record.emulator.terminal.focus();
    else if (record?.input) record.input.focus();
    else if (record) {
      record.requestFocus = true;
      record.loadFailed = false;
      prepareTerminal(record);
    }
  }

  function terminalError(record, error) {
    if (!record.disposed && terminalForScope()?.id === record.id) message(terminalView.error, error);
  }

  function prepareTerminal(record) {
    if (record.disposed || record.frame.hidden || !record.frame.clientWidth || !record.frame.clientHeight) return;
    if (record.emulator) {
      resizeTerminal(record);
      return;
    }
    if (record.loading || record.loadFailed) return;
    record.loading = true;
    void window.convokeTerminal.load().then(() => {
      if (record.disposed || record.frame.hidden || !record.frame.clientHeight) return;
      const size = window.convokeTerminal.estimate(record.frame);
      record.emulator = window.convokeTerminal.create(record.frame, size, {
        title: record.snapshot.title,
        onInput: data => queueTerminalInput(record, data),
        onError: error => terminalError(record, error),
      });
      updateTerminalSession(record, record.snapshot);
      resizeTerminal(record);
      if (record.requestFocus) {
        record.requestFocus = false;
        record.emulator.terminal.focus();
      }
    }).catch(error => {
      record.loadFailed = true;
      terminalError(record, error);
    }).finally(() => { record.loading = false; });
  }

  function resizeTerminal(record) {
    const size = record.emulator.measure();
    if (!size) return;
    const { terminal } = record.emulator;
    if (terminal.cols !== size.cols || terminal.rows !== size.rows) terminal.resize(size.cols, size.rows);
    const signature = size.cols + ':' + size.rows;
    if (record.snapshot.status !== 'open' || record.size === signature) return;
    record.size = signature;
    void request('terminalResize', { id: record.id, ...size }, record.conversationId).catch(error => {
      if (record.size === signature) record.size = null;
      terminalError(record, error);
    });
  }

  function queueTerminalInput(record, data) {
    if (!record || record.disposed || record.snapshot.status !== 'open') return;
    record.inputBuffer += data;
    if (record.inputTimer) return;
    record.inputTimer = setTimeout(async () => {
      try {
        while (!record.disposed && record.inputBuffer) {
          let end = Math.min(65536, record.inputBuffer.length);
          if (end < record.inputBuffer.length && /[\uD800-\uDBFF]/.test(record.inputBuffer[end - 1])) end--;
          const pendingData = record.inputBuffer.slice(0, end);
          record.inputBuffer = record.inputBuffer.slice(end);
          await request('terminalInput', { id: record.id, data: pendingData }, record.conversationId);
        }
      } catch (error) {
        record.inputBuffer = '';
        terminalError(record, error);
      } finally {
        record.inputTimer = null;
      }
    }, 6);
  }

  async function readTerminal(record) {
    if (!record.emulator || record.reading || record.offset >= record.snapshot.outputOffset) return;
    record.reading = true;
    try {
      while (!record.disposed && record.offset < record.snapshot.outputOffset) {
        const chunk = await request('terminalRead', { id: record.id, offset: record.offset }, record.conversationId);
        if (record.disposed || chunk.nextOffset <= record.offset) return;
        record.offset = chunk.nextOffset;
        record.emulator.terminal.write((chunk.truncated ? '\x1bc' : '') + chunk.output);
      }
    } catch (error) {
      terminalError(record, error);
    } finally {
      record.reading = false;
    }
  }

  function makeTerminalSession(snapshot) {
    const frame = node('div', snapshot.interactive ? 'workbench-terminal-emulator' : 'workbench-terminal-legacy');
    const record = { id: snapshot.id, conversationId: scope.id, snapshot, frame, offset: 0, inputBuffer: '' };
    if (!snapshot.interactive) {
      const output = node('pre', 'workbench-terminal-output');
      output.tabIndex = 0;
      output.setAttribute('aria-label', 'Terminal output');
      const form = node('form', 'workbench-inline-form');
      const input = field('Enter a command…', 'Terminal command');
      input.autocomplete = 'off';
      input.spellcheck = false;
      const run = button('Run command', 'arrow-up', null, 'workbench-run-button');
      run.type = 'submit';
      form.append(input, run);
      frame.append(output, form);
      input.addEventListener('input', () => { run.disabled = !input.value.trim(); });
      form.addEventListener('submit', event => {
        event.preventDefault();
        const command = input.value.trim();
        if (!command || record.snapshot.status === 'running') return;
        guarded('terminalRun:' + record.id, terminalView.error, async () => {
          await request('terminalRun', { id: record.id, command }, record.conversationId);
          if (input.value.trim() === command) input.value = '';
          if (!record.disposed) await refreshTools();
        });
      });
      Object.assign(record, { output, input, run });
    }
    terminalView.viewport.append(frame);
    terminalView.sessions.set(snapshot.id, record);
    return record;
  }

  function updateTerminalSession(record, snapshot) {
    record.snapshot = snapshot;
    if (snapshot.interactive) {
      const terminal = record.emulator?.terminal;
      if (terminal) {
        terminal.options.disableStdin = snapshot.status !== 'open';
        terminal.textarea.setAttribute('aria-label', snapshot.title + ' terminal input');
        void readTerminal(record);
      }
      return;
    }
    const logs = String(snapshot.output ?? '')
      .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, '')
      .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\x00-\x08\x0B-\x1A\x1C-\x1F]/g, '');
    const { output, input, run } = record;
    if (output.textContent !== logs) {
      const following = output.scrollHeight - output.scrollTop - output.clientHeight < 25;
      output.textContent = logs;
      if (following) output.scrollTop = output.scrollHeight;
    }
    input.disabled = snapshot.status === 'running';
    run.disabled = input.disabled || !input.value.trim();
  }

  function drawTerminalView() {
    const { add, tabs, toolbar, cwd, status, interrupt, placeholder, hint, sessions } = terminalView;
    const terminal = terminalForScope();
    const terminals = tools?.terminals ?? [];
    const selectedId = terminal?.id;
    add.disabled = !scope?.id || terminals.length >= 32 || pending.has('terminalOpen:' + scope?.id);
    patchList(tabs, JSON.stringify([scope?.id, selectedId, terminals.map(({ id, title }) => [id, title])]), () =>
      terminals.map(item => {
        const row = node('div', 'workbench-terminal-tab');
        row.classList.toggle('active', item.id === selectedId);
        const name = item.title || 'Terminal';
        const choose = button(name, 'terminal', () => chooseTerminal(item.id), 'workbench-terminal-tab-title', true);
        choose.dataset.focusKey = item.id;
        choose.setAttribute('aria-pressed', String(item.id === selectedId));
        const close = button('Close ' + name, 'close', () => closeTerminal(item.id));
        close.dataset.focusKey = 'close-' + item.id;
        row.append(choose, close);
        return row;
      })
    );
    if (terminalView.selectedId !== selectedId) {
      terminalView.selectedId = selectedId;
      tabs.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    for (const [id, record] of sessions) {
      const snapshot = terminals.find(item => item.id === id);
      if (!snapshot) {
        record.disposed = true;
        clearTimeout(record.inputTimer);
        record.emulator?.terminal.dispose();
        record.frame.remove();
        sessions.delete(id);
        continue;
      }
      record.frame.hidden = id !== selectedId;
      updateTerminalSession(record, snapshot);
    }
    toolbar.hidden = !terminal;
    placeholder.hidden = Boolean(terminal);
    if (!terminal) {
      hint.textContent = scope?.id ? 'No open terminals' : 'Start a chat to open a terminal.';
      return;
    }
    if (cwd.textContent !== terminal.cwd) {
      cwd.textContent = terminal.cwd;
      cwd.title = (terminal.interactive ? 'Starting folder · ' : '') + terminal.cwd;
    }
    const label = { open: '', idle: 'Ready', running: 'Running', stopping: 'Stopping', stopped: 'Stopped', exited: 'Exited' }[terminal.status] ?? terminal.status;
    const detail = terminal.exitCode == null ? label : 'Exit ' + terminal.exitCode;
    if (status.textContent !== detail) status.textContent = detail;
    interrupt.disabled = !['open', 'running'].includes(terminal.status);
    const record = sessions.get(selectedId) ?? makeTerminalSession(terminal);
    if (terminal.interactive) prepareTerminal(record);
    else updateTerminalSession(record, terminal);
  }

  function makeBrowserView() {
    const error = errorNotice();
    const root = node('section', 'workbench-browser');
    root.setAttribute('aria-label', 'Browser');
    const strip = node('div', 'workbench-browser-strip');
    const tabs = node('div', 'workbench-browser-tabs');
    tabs.setAttribute('role', 'group');
    tabs.setAttribute('aria-label', 'Browser tabs');
    const newTab = button('New browser tab', 'plus', () => {
      browserView.draft = true;
      browserView.addressTarget = null;
      browserView.addressRevision++;
      input.value = '';
      message(error, null);
      drawBrowserView();
      input.focus();
    }, 'icon-button compact workbench-browser-new');
    strip.append(tabs, newTab);

    const navigation = node('div', 'workbench-browser-navigation');
    const back = button('Back', 'chevron-right', () => navigateBrowser('back'), 'icon-button compact workbench-back');
    const forward = button('Forward', 'chevron-right', () => navigateBrowser('forward'));
    const reload = button('Reload page', 'refresh', () => navigateBrowser('reload'));
    const form = node('form', 'workbench-browser-address');
    const input = field('Enter an address', 'Browser address');
    input.inputMode = 'url';
    input.maxLength = 16384;
    input.autocomplete = 'off';
    input.spellcheck = false;
    const go = button('Go to address', 'chevron-right', null);
    go.type = 'submit';
    form.append(glyph('globe'), input, go);
    navigation.append(back, forward, reload, form);

    const viewport = node('div', 'workbench-browser-viewport');
    const placeholder = node('div', 'workbench-browser-placeholder');
    const stateTitle = node('strong');
    const stateDetail = node('p');
    placeholder.setAttribute('role', 'status');
    placeholder.append(glyph('browser'), stateTitle, stateDetail);
    viewport.append(placeholder);
    root.append(strip, navigation, error, viewport);

    form.addEventListener('submit', event => {
      event.preventDefault();
      const address = input.value;
      const url = address.trim();
      if (!url) return;
      const { addressTarget, addressRevision, active, draft } = browserView;
      const target = !draft && addressTarget === undefined ? active?.id : addressTarget;
      const tab = tools?.browserTabs?.find(item => item.id === target);
      changeBrowser(tab ? 'browserNavigate' : 'browserOpen', { id: tab?.id, url }, () => {
        if (browserView.addressRevision !== addressRevision || input.value !== address) return false;
        browserView.addressTarget = undefined;
        input.blur();
      });
    });
    input.addEventListener('focus', () => {
      browserView.addressRevision++;
      if (browserView.addressTarget === undefined) browserView.addressTarget = browserView.draft ? null : browserView.active?.id ?? null;
    });
    input.addEventListener('blur', event => {
      if (event.relatedTarget !== go) browserView.addressTarget = undefined;
    });
    go.addEventListener('blur', event => {
      if (event.relatedTarget !== input) browserView.addressTarget = undefined;
    });
    input.addEventListener('input', () => {
      browserView.addressRevision++;
      const disabled = !input.value.trim();
      if (go.disabled !== disabled) go.disabled = disabled;
    });
    input.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      browserView.addressRevision++;
      browserView.draft = false;
      input.value = browserView.active?.url ?? '';
      input.blur();
      message(error, null);
      drawBrowserView();
    });
    strip.addEventListener('wheel', event => {
      if (!event.deltaX && tabs.scrollWidth > tabs.clientWidth) {
        tabs.scrollLeft += event.deltaY;
        event.preventDefault();
      }
    }, { passive: false });
    return { root, error, input, newTab, go, tabs, back, forward, reload, viewport, placeholder, stateTitle, stateDetail, draft: false, addressRevision: 0 };
  }

  function displayHost(url) {
    try { return new URL(url).host || url; }
    catch { return url || ''; }
  }

  function drawBrowserView() {
    const { input, newTab, go, tabs, back, forward, reload, viewport, placeholder, stateTitle, stateDetail } = browserView;
    const browsers = tools?.browserTabs ?? [];
    const active = browsers.find(tab => tab.active);
    const changed = active?.id !== browserView.active?.id;
    const editingAddress = document.activeElement === input ||
      document.activeElement === go && browserView.addressTarget !== undefined;
    if (changed && !editingAddress) browserView.draft = false;
    browserView.active = active;
    const draft = browserView.draft;
    const address = active?.url ?? '';
    const restoreAddress = !draft && !editingAddress && input.value !== address;
    // Terminal output also refreshes tool snapshots. Leave the address field and
    // native viewport alone when nothing in the browser has changed.
    const signature = JSON.stringify([scope?.id, draft, browsers]);
    if (browserView.signature === signature && !restoreAddress) return;
    browserView.signature = signature;
    if (restoreAddress) input.value = address;
    input.disabled = !scope?.id;
    input.title = draft ? '' : active?.url ?? '';
    newTab.disabled = !scope?.id || browsers.length >= 24;
    go.disabled = input.disabled || !input.value.trim();
    back.disabled = draft || !active?.canGoBack;
    forward.disabled = draft || !active?.canGoForward;
    reload.disabled = draft || !active;

    patchList(tabs, JSON.stringify([scope?.id, draft, browsers.map(tab => [tab.id, tab.title, tab.url, tab.active])]), () => {
      const rows = browsers.map(tab => {
        const row = node('div', 'workbench-browser-tab');
        row.classList.toggle('active', tab.active && !draft);
        const title = tab.title || displayHost(tab.url) || 'Browser tab';
        const focus = button(title, 'globe', () => changeBrowser('browserFocus', { id: tab.id }), 'workbench-browser-tab-title', true);
        focus.title = tab.url || title;
        focus.dataset.focusKey = tab.id;
        focus.setAttribute('aria-pressed', String(tab.active && !draft));
        const close = button('Close ' + title, 'close', () => changeBrowser('browserClose', { id: tab.id }));
        close.dataset.focusKey = 'close-' + tab.id;
        row.append(focus, close);
        return row;
      });
      if (draft || !browsers.length) {
        const row = node('div', 'workbench-browser-tab active workbench-browser-draft');
        row.append(glyph('globe'), node('span', '', 'New tab'));
        rows.push(row);
      }
      return rows;
    });
    if (changed || draft) tabs.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    viewport.setAttribute('aria-busy', String(!draft && Boolean(active?.loading)));
    placeholder.hidden = Boolean(active && !draft && !active.error);
    stateTitle.textContent = !draft && active?.error ? 'Page unavailable' : 'Open a website';
    stateDetail.textContent = (!draft && active?.error) || (scope?.id ? 'Enter a URL in the address bar.' : 'Start a chat to open a browser tab.');
    void syncBrowserViewport();
  }

  function changeBrowser(method, payload, afterChange) {
    const conversationId = scope?.id;
    guarded(method + ':' + conversationId + ':' + (payload.id || ''), browserView.error, async () => {
      await request(method, payload, conversationId);
      if (scope?.id !== conversationId) return;
      if (afterChange?.() !== false) browserView.draft = false;
      await refreshTools();
    });
  }

  function navigateBrowser(action) {
    if (browserView.active && !browserView.draft) changeBrowser('browserNavigate', { id: browserView.active.id, action });
  }

  function syncBrowserViewport() {
    if (!api?.browserViewport || !browserView) return;
    let bounds = null;
    let conversationId = null;
    if (browserView.active && scope?.id && scope.id === layoutConversationId && !browserView.draft && !document.fullscreenElement &&
      !document.documentElement.matches('.docking-chat-tab, .dragging-workbench-tab') &&
      browserView.viewport.checkVisibility({ visibilityProperty: true }) &&
      !browserView.viewport.closest('.sidebar-collapsed .sidebar, .showing-settings .sidebar')) {
      const overlays = document.querySelectorAll('dialog[open], .popover:not([hidden]), select:open, [popover]:popover-open, [data-browser-overlay]:not([hidden])');
      if (![...overlays].some(overlay => overlay.checkVisibility({ visibilityProperty: true }))) {
        const viewport = browserView.viewport;
        const rect = viewport.getBoundingClientRect();
        const paneScroller = viewport.closest('.chat-panes');
        const clip = paneScroller?.getBoundingClientRect();
        const x = clip ? Math.max(rect.left, clip.left) : rect.left;
        const y = clip ? Math.max(rect.top, clip.top) : rect.top;
        const width = (clip ? Math.min(rect.right, clip.left + paneScroller.clientWidth) : rect.right) - x;
        const height = (clip ? Math.min(rect.bottom, clip.top + paneScroller.clientHeight) : rect.bottom) - y;
        if (x >= 0 && width > 0 && height > 0) {
          bounds = { x, y, width, height };
          conversationId = scope.id;
        }
      }
    }
    const signature = JSON.stringify([conversationId, bounds]);
    if (signature === viewportSignature) return viewportRequest;
    viewportSignature = signature;
    const updated = api.browserViewport({ conversationId, bounds }).catch(error => {
      if (viewportRequest === updated) {
        viewportSignature = undefined;
        message(browserView.error, error);
      }
    });
    viewportRequest = updated;
    return updated;
  }

  function watchBrowserViewport() {
    let frame = 0;
    function scheduleViewport() {
      if (frame || !browserView.active) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        void syncBrowserViewport();
      });
    }
    new ResizeObserver(scheduleViewport).observe(browserView.viewport);
    new MutationObserver(records => {
      if (records.some(({ target }) => target.contains(browserView.viewport) ||
        target.matches('dialog, .popover, [data-browser-overlay]'))) scheduleViewport();
    }).observe(document.body, { subtree: true, attributeFilter: ['hidden', 'open'] });
    new MutationObserver(scheduleViewport).observe(document.getElementById('app'), { attributeFilter: ['class'] });
    document.getElementById('sidebar').addEventListener('transitionend', event => {
      if (event.target === event.currentTarget && event.propertyName === 'translate') void syncBrowserViewport();
    });
    window.addEventListener('resize', scheduleViewport);
    document.addEventListener('scroll', ({ target }) => {
      if (target === document || target instanceof Element && target.contains(browserView.viewport)) scheduleViewport();
    }, true);
    document.addEventListener('toggle', scheduleViewport, true);
    document.addEventListener('fullscreenchange', syncBrowserViewport);
    let pickerFrame = 0;
    function checkPicker() {
      pickerFrame = 0;
      void syncBrowserViewport();
      if (browserView.active && document.querySelector('select:open')) pickerFrame = requestAnimationFrame(checkPicker);
    }
    function trackPicker(event) {
      if (browserView.active && !pickerFrame && event.target instanceof Element && event.target.closest('select')) pickerFrame = requestAnimationFrame(checkPicker);
    }
    document.addEventListener('pointerdown', trackPicker, true);
    document.addEventListener('keydown', trackPicker, true);
  }

  async function refreshTools() {
    const id = scope?.id;
    if (!id || typeof api?.toolsState !== 'function') return;
    const requestId = ++toolRequest;
    try {
      const snapshot = await request('toolsState', {}, id);
      if (scope?.id !== id || requestId !== toolRequest) return;
      const finished = tools?.terminals?.some(previous => ['running', 'open'].includes(previous.status) &&
        snapshot.terminals?.some(terminal => terminal.id === previous.id && !['running', 'open'].includes(terminal.status)));
      tools = snapshot;
      drawTerminalView();
      drawBrowserView();
      if (finished && toolMayBeVisible('git')) void refreshGit();
    } catch (error) {
      if (scope?.id === id && requestId === toolRequest) {
        message(terminalView.error, error);
        message(browserView.error, error);
      }
    }
  }

  function makeRemoteControlView() {
    const root = node('section', 'workbench-remote');
    const heading = node('div', 'workspace-panel-heading');
    const title = node('h2', 'workbench-remote-title', 'Remote Control');
    title.id = 'workbench-remote-title';
    title.prepend(glyph('phone'));
    heading.append(title);
    root.setAttribute('aria-labelledby', title.id);

    const status = node('p', 'workbench-remote-detail');
    status.setAttribute('role', 'status');
    const controls = node('div', 'workbench-remote-controls');
    const toggle = node('input', 'settings-switch');
    toggle.type = 'checkbox';
    toggle.setAttribute('role', 'switch');
    const toggleLabel = node('label', 'workbench-remote-toggle');
    toggleLabel.append(node('span', '', 'Enable this chat’s phone link'), toggle);
    toggle.addEventListener('change', () => void updateRemoteControl(toggle.checked, approvals.checked));
    const approvals = node('input', 'settings-switch');
    approvals.type = 'checkbox';
    approvals.checked = true;
    approvals.setAttribute('role', 'switch');
    const approvalsLabel = node('label', 'workbench-remote-toggle');
    approvalsLabel.append(node('span', '', 'Allow desktop actions from this chat link'), approvals);
    const approvalsNote = node('p', 'workbench-remote-detail', 'Anyone with the link can start turns that use this chat’s project files and tools under its current permissions. They can also steer or stop turns, approve actions, and change turn permissions.');
    approvalsNote.id = 'workbench-remote-approvals-note';
    approvals.setAttribute('aria-describedby', approvalsNote.id);
    approvals.addEventListener('change', () => {
      if (toggle.checked) void updateRemoteControl(true, approvals.checked);
    });

    const workspaceControls = node('div', 'workbench-remote-controls');
    const workspaceActions = node('input', 'settings-switch');
    workspaceActions.type = 'checkbox';
    workspaceActions.setAttribute('role', 'switch');
    const workspaceActionsLabel = node('label', 'workbench-remote-toggle');
    workspaceActionsLabel.append(node('span', '', 'Allow desktop actions from the workspace phone link'), workspaceActions);
    const workspaceNote = node('p', 'workbench-remote-detail', 'Anyone with the workspace phone link can use this chat’s project files and tools under its current permissions, steer or stop turns, approve actions, and change turn permissions.');
    workspaceNote.id = 'workbench-remote-workspace-actions-note';
    workspaceActions.setAttribute('aria-describedby', workspaceNote.id);
    workspaceActions.addEventListener('change', () => void updateWorkspacePhoneActions(workspaceActions.checked));
    const workspaceError = errorNotice();
    workspaceControls.append(workspaceActionsLabel, workspaceNote, workspaceError);

    const mode = node('select', 'workbench-input');
    const lanOption = new Option('Local network', 'lan');
    mode.append(new Option('Internet', 'internet'), lanOption);
    const address = node('select', 'workbench-input');
    const addressLabel = fieldLabel('Local network address', address);
    const connection = node('p', 'workbench-remote-detail');
    connection.id = 'workbench-remote-connection';
    mode.setAttribute('aria-describedby', connection.id);
    const accessNote = node('p', 'workbench-remote-detail', 'Anyone with the link can use enabled chats. Turn this chat off to revoke access.');
    accessNote.id = 'workbench-remote-access-note';
    toggle.setAttribute('aria-describedby', accessNote.id);
    mode.addEventListener('change', () => changeRemoteConnection(mode.value, ''));
    address.addEventListener('change', () => changeRemoteConnection(mode.value, address.value));
    controls.append(toggleLabel, fieldLabel('Connection', mode), addressLabel, connection, accessNote, approvalsLabel, approvalsNote);

    const error = errorNotice();
    const retry = button('Try again', 'refresh', () => {
      if (remoteView.state?.enabled && remoteView.state.status === 'error') void updateRemoteControl(true);
      else void refreshRemoteControl();
    }, 'workbench-mini-button', true);
    const qr = node('img', 'workbench-remote-qr');
    qr.alt = 'Scan to open Remote Control on your phone';
    qr.width = 156;
    qr.height = 156;
    const link = node('input', 'workbench-input workbench-remote-url');
    link.type = 'text';
    link.readOnly = true;
    link.spellcheck = false;
    link.setAttribute('aria-label', 'Phone access link');
    const copy = button('Copy link', 'copy', () => void copyRemoteControlLink(), 'workbench-mini-button', true);
    const linkRow = node('div', 'workbench-inline-form');
    linkRow.append(link, copy);
    const copied = node('p', 'workbench-remote-detail workbench-remote-copy-status');
    copied.setAttribute('role', 'status');
    const access = node('div', 'workbench-remote-access');
    access.append(qr, linkRow, copied);
    root.append(heading, controls, status, error, retry, access, workspaceControls);
    return {
      root, controls, status, toggle, approvals, approvalsLabel, approvalsNote, mode, lanOption, address, addressLabel, connection,
      workspaceControls, workspaceActions, workspaceError,
      error, retry, access, qr, link, copied, revision: 0, draftMode: 'internet', draftAddress: '',
      available: typeof api?.remoteControlState === 'function' && typeof api?.remoteControlSetEnabled === 'function',
    };
  }

  function remoteControlMayBeVisible() {
    return toolMayBeVisible('remote-control');
  }

  function remoteControlChanged(change) {
    if (!change) return;
    const view = remoteView;
    const workspaceChanged = change.scope === 'workspace';
    if (workspaceChanged) {
      if (change.revision <= Math.max(view.workspaceChange?.revision ?? -1, view.state?.workspaceRevision ?? -1)) return;
      view.workspaceChange = change;
    } else {
      if (change.revision <= Math.max(view.change?.revision ?? -1, view.state?.revision ?? -1)) return;
      view.change = change;
    }
    if (remoteControlMayBeVisible() || view.state) {
      drawRemoteControlView();
      void refreshRemoteControl(workspaceChanged);
    }
  }

  function renderRemoteControlScope(chat) {
    const view = remoteView;
    const id = chat?.id ?? null;
    const archived = chat?.archived === true;
    if (view.id === id && view.archived === archived) return;
    view.approvals.checked = true;
    Object.assign(view, {
      id, archived, state: null, readError: null, actionError: null, draftMode: 'internet', draftAddress: '',
      workspaceUpdate: null, workspaceActionError: null,
    });
    ++view.revision;
    drawRemoteControlView();
    if (remoteControlMayBeVisible()) void refreshRemoteControl();
  }

  function drawRemoteControlView() {
    const view = remoteView;
    const { id, archived, available, state, update, workspaceUpdate } = view;
    const usable = Boolean(id && !archived && available);
    const busy = Boolean(update);
    const currentUpdate = update?.id === id ? update : null;
    const newerChange = view.change?.revision > (state?.revision ?? -1) ? view.change : null;
    const progress = newerChange ?? state;
    const enabled = state?.enabled === true;
    const connected = state?.enabledCount > 0;
    const editable = Boolean(state && progress?.status !== 'starting' && !busy && !newerChange && (!connected || enabled));
    const failure = view.readError || view.actionError || state?.error;
    view.controls.hidden = !usable || !state;
    view.toggle.checked = currentUpdate?.enabled ?? enabled;
    view.toggle.disabled = !usable || !state || (busy ? !currentUpdate?.enabled : Boolean(newerChange));
    view.approvalsLabel.hidden = view.approvalsNote.hidden = false;
    if (enabled || currentUpdate) view.approvals.checked = currentUpdate?.phoneApprovals ?? (state?.phoneApprovals === true);
    view.approvals.disabled = !usable || !state || busy || Boolean(newerChange);

    const newerWorkspaceChange = view.workspaceChange?.revision > (state?.workspaceRevision ?? -1) ? view.workspaceChange : null;
    const workspaceLinkEnabled = state?.workspaceLinkEnabled === true && newerWorkspaceChange?.status !== 'off';
    view.workspaceControls.hidden = !usable || !workspaceLinkEnabled;
    view.workspaceActions.checked = workspaceUpdate?.enabled ?? (state?.workspaceDesktopActions === true);
    view.workspaceActions.disabled = !usable || !workspaceLinkEnabled || Boolean(workspaceUpdate || newerWorkspaceChange) ||
      typeof api?.remoteControlSetWorkspaceChatActions !== 'function';
    message(view.workspaceError, workspaceLinkEnabled && view.workspaceActionError);

    view.mode.disabled = !editable;
    const addresses = Array.isArray(state?.addresses) ? state.addresses : [];
    view.lanOption.disabled = !addresses.length;
    view.mode.value = (currentUpdate?.enabled ? currentUpdate.mode : null) ?? (connected ? state.mode : addresses.length ? view.draftMode : 'internet');
    patchList(view.address, JSON.stringify(addresses), () => addresses.map(({ address, label }) =>
      new Option(label && label !== address ? `${label} (${address})` : address, address)));
    const selectedAddress = currentUpdate?.address ?? (connected ? state.address : view.draftAddress);
    view.address.value = addresses.some(({ address }) => address === selectedAddress) ? selectedAddress : addresses[0]?.address ?? '';
    view.addressLabel.hidden = view.mode.value !== 'lan' || addresses.length < 2;
    view.address.disabled = !editable;
    view.connection.textContent = view.mode.value === 'internet' ? 'Any network. Keep Convoke open.' : state?.lanHelp ?? 'Same Wi-Fi.';

    const url = usable && !busy && !newerChange && enabled && typeof state.url === 'string' ? state.url : '';
    const qr = url && typeof state.qr === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(state.qr) ? state.qr : '';
    let status;
    if (!id) status = 'Select or start a chat to enable phone access.';
    else if (archived) status = 'Restore this chat to enable phone access.';
    else if (!available) status = 'Remote Control is unavailable.';
    else if (currentUpdate) {
      const change = view.change?.revision > currentUpdate.revision ? view.change : null;
      if (!currentUpdate.enabled) status = 'Turning off phone access…';
      else if (change?.status === 'ready') status = 'Preparing the QR code…';
      else status = remoteStartupMessages[change?.stage] ?? 'Starting phone access…';
    }
    else if (!state) status = failure ? 'Phone access status is unavailable.' : 'Checking phone access…';
    else if (!enabled) status = workspaceLinkEnabled ? 'This chat is available through the workspace phone link.' : 'This chat’s phone link is off.';
    else if (progress.status === 'starting') status = remoteStartupMessages[progress.stage] ?? 'Starting phone access…';
    else if (progress.status === 'reconnecting') status = 'Reconnecting to the Internet relay…';
    else if (url && state.linkRenewed) status = 'The Internet link changed. Scan the new QR code or copy the new link.';
    else if (url) status = qr ? 'Scan the code or open the link on your phone.' : 'Open the link on your phone.';
    else status = 'Phone access is enabled. The connection is unavailable.';
    if (view.status.textContent !== status) view.status.textContent = status;
    message(view.error, usable && failure);
    view.retry.hidden = !usable || busy || !(view.readError || enabled && state.status === 'error');

    view.access.hidden = !url;
    if (view.link.value !== url) {
      view.link.value = url;
      view.copied.textContent = '';
    }
    if (qr && view.qr.getAttribute('src') !== qr) view.qr.src = qr;
    if (!qr) view.qr.removeAttribute('src');
    view.qr.hidden = !qr;
  }

  async function refreshRemoteControl(workspaceChanged = false) {
    const view = remoteView;
    const { id, archived, available } = view;
    if (!id || archived || !available || (!workspaceChanged && view.update?.id === id && view.state)) return;
    const revision = ++view.revision;
    try {
      const state = await api.remoteControlState({ id });
      if (revision !== view.revision) return;
      if (state?.id !== id) throw new Error('Could not read phone access for this chat.');
      if (remoteControlResultIsStale(view, state)) return;
      view.state = state;
      view.readError = null;
    } catch (error) {
      if (revision !== view.revision) return;
      view.state = null;
      view.readError = error;
    }
    drawRemoteControlView();
  }

  function remoteControlResultIsStale(view, result) {
    return result.revision < Math.max(view.change?.revision ?? -1, view.state?.revision ?? -1) ||
      (result.workspaceRevision ?? -1) < Math.max(view.workspaceChange?.revision ?? -1, view.state?.workspaceRevision ?? -1);
  }

  function changeRemoteConnection(mode, address) {
    const view = remoteView;
    if (view.state?.enabled) {
      void updateRemoteControl(true);
    } else if (!view.state?.enabledCount) {
      view.draftMode = mode;
      view.draftAddress = address;
      drawRemoteControlView();
    }
  }

  async function updateRemoteControl(enabled, phoneApprovals) {
    const view = remoteView;
    const { id, mode, address, archived, state, update } = view;
    if (!id || archived || !state || (update && (update.id !== id || enabled || !update.enabled))) return;
    const payload = { id, enabled, mode: mode.value };
    if (typeof phoneApprovals === 'boolean') payload.phoneApprovals = phoneApprovals;
    if (payload.mode === 'lan' && address.value) payload.address = address.value;
    const operation = { ...payload, revision: Math.max(view.change?.revision ?? -1, state.revision ?? -1) };
    view.update = operation;
    view.actionError = null;
    ++view.revision;
    drawRemoteControlView();
    let result, failure;
    try {
      result = await api.remoteControlSetEnabled(payload);
      if (result?.id !== id) throw new Error('Could not update phone access for this chat.');
    } catch (error) {
      failure = error;
    }
    if (view.update !== operation) return;
    view.update = null;
    const sameChat = view.id === id && !view.archived;
    let refresh = false;
    if (sameChat) {
      ++view.revision;
      if (failure) view.actionError = failure;
      refresh = Boolean(failure || remoteControlResultIsStale(view, result));
      if (!refresh) {
        view.state = result;
        view.readError = null;
      }
    }
    drawRemoteControlView();
    if (refresh) void refreshRemoteControl();
  }

  async function updateWorkspacePhoneActions(enabled) {
    const view = remoteView;
    const { id, workspaceActions } = view;
    if (workspaceActions.disabled) return;
    const operation = { id, enabled };
    view.workspaceUpdate = operation;
    view.workspaceActionError = null;
    ++view.revision;
    drawRemoteControlView();
    let refresh = false;
    try {
      const result = await api.remoteControlSetWorkspaceChatActions(operation);
      if (view.workspaceUpdate !== operation) return;
      if (result?.id !== id) throw new Error('Could not update workspace phone access for this chat.');
      refresh = remoteControlResultIsStale(view, result);
      if (!refresh) {
        view.state = result;
        view.readError = null;
      }
    } catch (error) {
      if (view.workspaceUpdate !== operation) return;
      view.workspaceActionError = error;
      refresh = true;
    }
    view.workspaceUpdate = null;
    drawRemoteControlView();
    if (refresh) void refreshRemoteControl(true);
  }

  async function copyRemoteControlLink() {
    const { id, link, copied, access } = remoteView;
    const url = link.value;
    if (!url || access.hidden) return;
    let status;
    try {
      if (api.copyText) await api.copyText({ text: url });
      else await navigator.clipboard.writeText(url);
      status = 'Link copied.';
    } catch {
      status = 'Could not copy. Select the link to copy it manually.';
    }
    if (remoteView.id === id && link.value === url && !access.hidden) copied.textContent = status;
  }


  function makeGitView() {
    const root = node('section', 'workbench-git');
    const heading = node('div', 'workspace-panel-heading');
    const title = node('h2', 'workbench-git-title');
    title.append(glyph('branch'), 'Git');
    const refresh = button('Refresh Git status', 'refresh', () => void refreshGit());
    heading.append(title, refresh);
    const error = errorNotice();
    const body = node('div', 'workbench-git-body');
    root.append(heading, error, body);
    return { root, refresh, error, body };
  }

  function gitFileStatus(file) {
    const index = String(file.index ?? '').trim();
    const worktree = String(file.worktree ?? '').trim();
    return (index + worktree).replace(/\./g, '') || 'M';
  }

  function filePathName(path) {
    return path?.split(/[\\/]/).filter(Boolean).at(-1) || path || '';
  }

  function fold(title, content) {
    const details = node('details', 'workbench-fold');
    details.dataset.fold = title;
    const summary = node('summary', '', title);
    summary.prepend(glyph('chevron-right'));
    details.append(summary, content);
    return details;
  }

  function drawGitView() {
    const { refresh, body } = gitView;
    refresh.disabled = !scope?.id || typeof api?.gitStatus !== 'function';
    const folded = new Map([...body.querySelectorAll('details')].map(details => [details.dataset.fold, details.open]));
    if (!scope?.id || !git?.isRepo) {
      body.replaceChildren(empty(git?.message || (scope?.id ? 'No Git repository' : 'No repository selected')));
      return;
    }
    const repository = node('div', 'workbench-repository');
    const repositoryName = node('strong', '', filePathName(git.root) || 'Repository');
    repositoryName.title = git.root || '';
    const branch = node('div', 'workbench-git-branch');
    const name = node('span', '', git.branch || 'Detached HEAD');
    name.title = git.upstream ? 'Tracks ' + git.upstream : name.textContent;
    branch.append(glyph('branch'), name);
    if (git.ahead || git.behind) branch.append(node('span', 'workbench-git-sync', [git.ahead ? '↑' + git.ahead : '', git.behind ? '↓' + git.behind : ''].filter(Boolean).join(' ')));
    repository.append(repositoryName, branch);

    const actions = node('div', 'workbench-git-actions');
    const diff = button('Diff', 'file', () => openDiff(), 'workbench-mini-button', true);
    const pr = button('Pull request', null, openPullRequest, 'workbench-mini-button', true);
    pr.disabled = !git.remoteUrl || typeof api?.pullRequest !== 'function';
    if (!git.remoteUrl) pr.title = 'No Git remote configured';
    actions.append(diff, pr);
    const onBranch = (git.branches ?? []).some(item => item.current);
    if (onBranch && typeof api?.mergeBranch === 'function' && (git.branches ?? []).some(item => !item.remote && !item.current)) {
      actions.append(button('Merge branch', 'branch', openMerge, 'workbench-mini-button', true));
    }
    if (onBranch && git.remoteConfigured && typeof api?.pushBranch === 'function') {
      actions.append(button('Push branch', 'arrow-up', openPush, 'workbench-mini-button', true));
    }

    const files = git.files ?? [];
    const fileRows = node('div', 'workbench-git-list');
    if (!files.length) fileRows.append(empty('Working tree clean'));
    for (const file of files) {
      const status = gitFileStatus(file);
      const row = button(status + ' ' + file.path, null, () => openDiff(file), 'workbench-git-file');
      row.title = file.originalPath ? file.originalPath + ' → ' + file.path : file.path;
      row.append(node('span', 'workbench-git-code', status), node('span', 'workbench-truncate', file.path));
      fileRows.append(row);
    }
    const changes = fold(files.length ? 'Changes (' + files.length + ')' : 'Changes', fileRows);
    changes.dataset.fold = 'changes';
    changes.open = folded.get('changes') ?? true;

    const branchRows = node('div', 'workbench-git-list');
    for (const item of git.branches ?? []) {
      const row = node('div', 'workbench-git-entry');
      row.title = item.name;
      row.append(item.current ? glyph('check') : glyph('branch'), node('span', 'workbench-truncate', item.name));
      branchRows.append(row);
    }
    if (!branchRows.childElementCount) branchRows.append(empty('No branches'));
    const branches = fold('Branches', branchRows);
    branches.open = folded.get('Branches') ?? false;

    const worktreeRows = node('div', 'workbench-git-list');
    for (const item of git.worktrees ?? []) {
      const row = node('div', 'workbench-git-entry');
      row.title = item.path;
      row.append(glyph('folder'), node('span', 'workbench-truncate', item.branch || filePathName(item.path) || item.head));
      worktreeRows.append(row);
    }
    if (typeof api?.createWorktree === 'function') {
      worktreeRows.append(button('New worktree', 'plus', openWorktree, 'workbench-mini-button', true));
    }
    const worktrees = fold('Worktrees', worktreeRows);
    worktrees.open = folded.get('Worktrees') ?? false;
    body.replaceChildren(repository, actions, changes, branches, worktrees);
  }

  async function refreshGit() {
    const id = scope?.id;
    if (!id || typeof api?.gitStatus !== 'function') return;
    const revision = ++gitRequest;
    message(gitView.error, null);
    try {
      const status = await request('gitStatus', {}, id);
      if (scope?.id !== id || revision !== gitRequest) return;
      git = status;
      drawGitView();
    } catch (error) {
      if (scope?.id === id && revision === gitRequest) message(gitView.error, error);
    }
  }

  function makeHistoryView(headingText, headingId, refreshHistory) {
    const root = node('section', 'workspace-panel-section side-conversations');
    root.hidden = true;
    const heading = node('div', 'workspace-panel-heading');
    const title = node('h2', '', headingText);
    title.id = headingId;
    root.setAttribute('aria-labelledby', title.id);
    const refresh = button('Refresh ' + headingText.toLowerCase(), 'refresh', () => void refreshHistory());
    heading.append(title, refresh);
    const status = node('p', 'workspace-empty');
    status.setAttribute('role', 'status');
    const error = errorNotice();
    const list = node('ul', 'workspace-panel-list side-conversation-list');
    root.append(heading, status, error, list);
    return { root, status, error, list };
  }

  function refreshAgentHistory() {
    void refreshSideConversations();
    void refreshRecoveredClaudeWorkers();
  }

  function renderSideConversationsScope(context) {
    const { conversation, formatMarkup, onOpenConversation } = context;
    const view = sideConversationsView;
    const link = conversation?.nativeSessions?.codex;
    const linkedId = (link?.kind ?? 'codex') === 'codex' ? link?.id : null;
    const importedId = conversation?.importedFrom?.providerId === 'codex' ? conversation.importedFrom.id : null;
    const id = conversation?.id;
    const key = id && (linkedId || importedId) && api?.listCodexSideConversations && api?.readCodexSideConversation
      ? JSON.stringify([id, linkedId, link?.home, importedId]) : null;
    view.formatMarkup = formatMarkup;
    view.onOpenConversation = onOpenConversation;
    if (view.parent?.key === key) return;
    if (detailsDialog?.open && detailsDialog.classList.contains('side-conversation-dialog')) detailsDialog.close();
    view.parent = { key, id };
    view.root.hidden = !key;
    view.status.textContent = '';
    view.list.replaceChildren();
    view.list.removeAttribute('aria-busy');
    message(view.error, null);
    if (key && toolMayBeVisible('agents')) void refreshSideConversations();
  }

  function sideConversationRow(parent, item) {
    return historyRow(item, {
      fallback: 'Side conversation', icon: 'chat', dataKey: 'sideConversationId', opensDialog: true,
      onOpen: () => void openSideConversation(parent, item),
    });
  }

  function historyRow(item, { fallback, icon, dataKey, subtitle, opensDialog, onOpen, status }) {
    const row = node('li');
    const title = item.title || fallback;
    const open = button(title, icon, onOpen, 'workspace-agent-row side-conversation-row');
    open.removeAttribute('aria-label');
    if (opensDialog) open.setAttribute('aria-haspopup', 'dialog');
    open.dataset[dataKey] = item.id;
    const details = node('span', 'workspace-agent-details');
    details.append(node('span', 'workspace-agent-name', title));
    if (subtitle) details.append(node('span', 'workspace-agent-branch', subtitle));
    const date = new Date(item.updatedAt);
    if (item.updatedAt && Number.isFinite(+date)) {
      const time = node('time', 'workspace-agent-branch', date.toLocaleString([], {
        month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
      }));
      time.dateTime = date.toISOString();
      details.append(time);
    }
    open.append(details);
    if (status) open.append(status);
    open.append(glyph('chevron-right'));
    row.append(open);
    return row;
  }

  async function refreshSideConversations() {
    const view = sideConversationsView;
    const parent = view?.parent;
    if (!parent?.key || parent.loading) return;
    parent.loading = true;
    view.list.setAttribute('aria-busy', 'true');
    if (!view.list.childElementCount) view.status.textContent = 'Loading side conversations…';
    message(view.error, null);
    try {
      const items = await api.listCodexSideConversations({ id: parent.id });
      if (view.parent !== parent) return;
      const signature = JSON.stringify(items);
      if (parent.signature !== signature) {
        const focusedId = view.list.contains(document.activeElement) ? document.activeElement.dataset.sideConversationId : null;
        view.list.replaceChildren(...items.map(item => sideConversationRow(parent, item)));
        if (focusedId) {
          const focusedRow = [...view.list.querySelectorAll('[data-side-conversation-id]')]
            .find(control => control.dataset.sideConversationId === focusedId);
          focusedRow?.focus({ preventScroll: true });
        }
        parent.signature = signature;
      }
      view.status.textContent = items.length ? '' : 'No side conversations';
    } catch (error) {
      if (view.parent !== parent) return;
      view.status.textContent = '';
      message(view.error, error);
    } finally {
      parent.loading = false;
      if (view.parent === parent) view.list.removeAttribute('aria-busy');
    }
  }

  async function openSideConversation(parent, item) {
    const view = sideConversationsView;
    if (view.parent !== parent) return;
    const { dialog, content, label } = openDialog(item.title || 'Side conversation', 'side-conversation-dialog');
    const status = node('p', 'workspace-empty', 'Loading side conversation…');
    status.setAttribute('role', 'status');
    const error = errorNotice();
    const transcript = node('div', 'side-conversation-transcript');
    content.setAttribute('aria-label', 'Side conversation transcript');
    content.setAttribute('role', 'region');
    const imported = button('Open imported chat', 'chat', async () => {
      imported.disabled = true;
      try {
        await view.onOpenConversation(importedId);
        if (dialog.open) dialog.close();
      } catch (failure) {
        message(error, failure);
      } finally { imported.disabled = false; }
    }, 'workspace-mini-button', true);
    let importedId = item.localConversationId;
    imported.hidden = !importedId || !view.onOpenConversation;
    content.append(imported, status, error, transcript);
    dialog.showModal();
    try {
      const result = await api.readCodexSideConversation({ id: parent.id, sideId: item.id });
      if (!dialog.open || view.parent !== parent) return;
      if (result.title) label.textContent = result.title;
      importedId = result.localConversationId ?? importedId;
      imported.hidden = !importedId || !view.onOpenConversation;
      status.textContent = result.messages.length ? '' : 'No messages available';
      appendReadOnlyMessages(transcript, result.messages, view.formatMarkup, 'Codex', 'codex', 'You');
      if (result.messages.length) content.tabIndex = 0;
    } catch (failure) {
      if (!dialog.open || view.parent !== parent) return;
      status.textContent = '';
      message(error, failure);
    }
  }

  function renderRecoveredClaudeScope({ conversation, onOpenRecoveredWorker }) {
    const view = recoveredClaudeWorkersView;
    const id = api?.listRecoveredClaudeWorkers && api?.readRecoveredClaudeWorker ? conversation?.id : undefined;
    const latest = conversation?.runs?.at(-1);
    const completedRunId = latest?.status === 'completed' ? latest.id : undefined;
    view.onOpen = onOpenRecoveredWorker;
    if (view.parent?.id === id) {
      if (id && completedRunId && view.parent.completedRunId !== completedRunId && toolMayBeVisible('agents')) {
        if (view.parent.loading) view.parent.refreshAfterLoad = true;
        else void refreshRecoveredClaudeWorkers();
      }
      if (view.parent) view.parent.completedRunId = completedRunId;
      return;
    }
    view.parent = { id, completedRunId };
    view.root.hidden = true;
    view.status.textContent = '';
    message(view.error, null);
    view.list.replaceChildren();
    view.list.removeAttribute('aria-busy');
    if (id && toolMayBeVisible('agents')) void refreshRecoveredClaudeWorkers();
  }

  function renderCodexWorkerScope({ conversation, onOpenAgent, statusTag }) {
    const view = codexWorkersView;
    const id = conversation?.id ?? null;
    const link = conversation?.nativeSessions?.codex;
    const imported = conversation?.importedFrom;
    const nativeId = (link?.kind ?? 'codex') === 'codex' ? link?.id : undefined;
    const importedId = imported?.providerId === 'codex' ? imported.id : undefined;
    const key = id && api?.listCodexWorkers && (nativeId || importedId)
      ? JSON.stringify([id, nativeId, link?.home, importedId]) : null;
    view.onOpen = onOpenAgent;
    view.statusTag = statusTag;
    if (view.parent?.id !== id || view.parent?.key !== key) {
      clearTimeout(view.parent?.timer);
      view.parent = { id, key };
      view.signature = undefined;
      view.list.removeAttribute('aria-busy');
      message(view.error, null);
      if (key) void refreshCodexWorkers();
    }
    drawCodexWorkers();
  }

  function drawCodexWorkers() {
    const view = codexWorkersView;
    const parent = view.parent;
    const workers = window.convokeAgentTabs.codexWorkers(parent.id);
    const signature = JSON.stringify(workers.map(({ id, label, model, status, updatedAt }) => [id, label, model, status, updatedAt]));
    if (view.signature === signature) return;
    view.signature = signature;
    const focused = view.list.contains(document.activeElement) && document.activeElement.dataset.codexWorkerId;
    view.list.replaceChildren(...workers.map(worker => historyRow({ ...worker, title: worker.label }, {
      fallback: 'Codex sub-agent', icon: 'codex', dataKey: 'codexWorkerId', subtitle: worker.model,
      status: worker.status && view.statusTag?.(worker.status), onOpen: () => view.onOpen?.(worker.id),
    })));
    if (focused) [...view.list.querySelectorAll('[data-codex-worker-id]')]
      .find(control => control.dataset.codexWorkerId === focused)?.focus({ preventScroll: true });
    view.root.hidden = !workers.length;
  }

  async function refreshCodexWorkers() {
    const view = codexWorkersView;
    const parent = view?.parent;
    if (!parent?.key || parent.loading || document.hidden) return;
    stopCodexWorkerRefresh();
    parent.loading = true;
    view.list.setAttribute('aria-busy', 'true');
    try {
      const workers = await api.listCodexWorkers({ id: parent.id });
      if (view.parent !== parent) return;
      window.convokeAgentTabs.updateCodexWorkers(parent.id, workers);
      message(view.error, null);
      drawCodexWorkers();
    } catch (error) {
      if (view.parent === parent && !view.root.hidden) message(view.error, error);
    } finally {
      parent.loading = false;
      if (view.parent === parent) {
        view.list.removeAttribute('aria-busy');
        scheduleCodexWorkerRefresh();
      }
    }
  }

  function stopCodexWorkerRefresh() {
    const parent = codexWorkersView?.parent;
    if (!parent) return;
    clearTimeout(parent.timer);
    parent.timer = undefined;
  }

  function scheduleCodexWorkerRefresh() {
    const parent = codexWorkersView?.parent;
    if (!parent?.key || parent.loading || parent.timer !== undefined || document.hidden) return;
    parent.timer = setTimeout(() => {
      parent.timer = undefined;
      void refreshCodexWorkers();
    }, 5000);
  }

  window.addEventListener('pagehide', stopCodexWorkerRefresh);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopCodexWorkerRefresh();
    // Keep the normal polling cadence so returning to the chat doesn't start a history scan.
    else scheduleCodexWorkerRefresh();
  });

  async function refreshRecoveredClaudeWorkers() {
    const view = recoveredClaudeWorkersView;
    const parent = view?.parent;
    if (!parent?.id || parent.loading) return;
    parent.loading = true;
    view.list.setAttribute('aria-busy', 'true');
    message(view.error, null);
    try {
      const items = await api.listRecoveredClaudeWorkers({ id: parent.id });
      if (view.parent !== parent) return;
      const signature = JSON.stringify(items);
      if (parent.signature !== signature) {
        const focused = view.list.contains(document.activeElement) && document.activeElement.dataset.recoveredWorkerId;
        view.list.replaceChildren(...items.map(item => historyRow(item, {
          fallback: 'Claude worker', icon: 'claude', dataKey: 'recoveredWorkerId', subtitle: item.model,
          onOpen: () => {
            if (view.parent !== parent) return;
            view.onOpen?.(item, () => api.readRecoveredClaudeWorker({ id: parent.id, workerId: item.id }));
          },
        })));
        if (focused) {
          [...view.list.querySelectorAll('[data-recovered-worker-id]')]
            .find(control => control.dataset.recoveredWorkerId === focused)?.focus({ preventScroll: true });
        }
        parent.signature = signature;
      }
      view.root.hidden = items.length === 0;
    } catch (error) {
      if (view.parent === parent && !view.root.hidden) message(view.error, error);
    } finally {
      parent.loading = false;
      if (view.parent === parent) {
        view.list.removeAttribute('aria-busy');
        if (parent.refreshAfterLoad) {
          parent.refreshAfterLoad = false;
          if (toolMayBeVisible('agents')) void refreshRecoveredClaudeWorkers();
        }
      }
    }
  }

  function appendReadOnlyMessages(transcript, messages, formatMarkup, provider, providerIcon, userLabel) {
    for (const entry of messages) {
      const user = entry.role === 'user';
      const row = node('article', user ? 'message user' : 'message assistant');
      if (user) {
        row.append(node('span', 'sr-only', userLabel), node('div', 'user-bubble', entry.text));
      } else {
        const heading = node('div', 'message-heading');
        const icon = glyph(providerIcon);
        icon.classList.add('provider-icon');
        heading.append(icon, node('strong', '', provider));
        row.append(heading, formatMarkup(entry.text));
      }
      transcript.append(row);
    }
  }

  function openDialog(title, className = '') {
    if (detailsDialog?.open) detailsDialog.close();
    const dialog = node('dialog', 'workbench-dialog ' + className);
    const heading = node('div', 'agent-work-heading');
    const label = node('h2', '', title);
    label.id = 'workbench-dialog-title';
    dialog.setAttribute('aria-labelledby', label.id);
    heading.append(label, button('Close', 'close', () => dialog.close()));
    const content = node('div', 'workbench-dialog-content');
    dialog.append(heading, content);
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (detailsDialog === dialog) detailsDialog = null;
    }, { once: true });
    document.body.append(dialog);
    detailsDialog = dialog;
    return { dialog, content, label };
  }

  function openDiff(file) {
    const id = scope?.id;
    const { dialog, content } = openDialog(file ? file.path : 'Working tree diff', 'workbench-diff-dialog');
    const selector = node('select', 'workbench-input');
    selector.setAttribute('aria-label', 'Diff source');
    selector.append(new Option('Unstaged', 'unstaged'), new Option('Staged', 'staged'));
    if (file && !/[^ .]/.test(file.worktree ?? '') && /[^ ?.\s]/.test(file.index ?? '')) selector.value = 'staged';
    const error = errorNotice();
    const output = node('pre', 'workbench-diff-output');
    output.tabIndex = 0;
    output.setAttribute('aria-label', 'Git diff');
    content.append(selector, error, output);
    let revision = 0;
    const load = async () => {
      const requestId = ++revision;
      message(error, null);
      output.textContent = 'Loading…';
      try {
        const diff = await request('gitDiff', { path: file?.path, staged: selector.value === 'staged' }, id);
        if (!dialog.open || requestId !== revision) return;
        const fragment = document.createDocumentFragment();
        if (!diff.text) fragment.append('No tracked changes in this diff.');
        for (const line of String(diff.text || '').split('\n')) {
          const style = line.startsWith('@@') ? 'workbench-diff-hunk' : line.startsWith('+') ? 'workbench-diff-added' : line.startsWith('-') ? 'workbench-diff-removed' : '';
          fragment.append(style ? node('span', style, line + '\n') : line + '\n');
        }
        if (diff.truncated) fragment.append('\nDiff output truncated.');
        output.replaceChildren(fragment);
        output.scrollTop = 0;
      } catch (failure) {
        if (dialog.open && requestId === revision) {
          output.textContent = '';
          message(error, failure);
        }
      }
    };
    selector.addEventListener('change', load);
    dialog.showModal();
    void load();
  }

  function fieldLabel(label, input) {
    const field = node('label', 'workbench-dialog-field');
    field.append(node('span', '', label), input);
    return field;
  }

  function branchChoices(options, fallback, placeholder) {
    const select = node('select', 'workbench-input');
    if (placeholder) select.append(new Option(placeholder, ''));
    const values = [...new Set(options.filter(Boolean))];
    for (const value of values) select.append(new Option(value, value));
    if (fallback && values.includes(fallback)) select.value = fallback;
    return select;
  }

  function dialogForm(title, submitLabel) {
    const { dialog, content } = openDialog(title);
    const form = node('form', 'workbench-dialog-form');
    const fields = node('div', 'workbench-dialog-fields');
    const error = errorNotice();
    const actions = node('div', 'dialog-actions');
    const submit = button(submitLabel, null, null, 'primary-button', true);
    submit.type = 'submit';
    actions.append(button('Cancel', null, () => dialog.close(), 'outline-button', true), submit);
    form.append(fields, error, actions);
    content.append(form);
    return { dialog, form, fields, error, submit };
  }

  function submitDialog(view, operation) {
    view.form.addEventListener('submit', async event => {
      event.preventDefault();
      if (view.submit.disabled) return;
      message(view.error, null);
      view.submit.disabled = true;
      try {
        await operation();
        if (view.dialog.open) view.dialog.close();
      } catch (error) {
        message(view.error, error);
      } finally {
        view.submit.disabled = false;
      }
    });
  }

  function openWorktree() {
    const id = scope?.id;
    const view = dialogForm('New worktree', 'Create worktree');
    const branch = field('feature/name', 'Worktree branch');
    branch.value = git.preferences?.branchPrefix || '';
    branch.required = true;
    const refs = (git.branches ?? []).map(item => item.name);
    const preferred = git.preferences?.defaultBranch;
    const defaultBase = preferred && [preferred, `${git.remoteName}/${preferred}`].find(ref => refs.includes(ref));
    const base = branchChoices(refs, defaultBase, 'Current HEAD');
    view.fields.append(fieldLabel('New branch', branch), fieldLabel('Base', base));
    submitDialog(view, async () => {
      await request('createWorktree', { branch: branch.value.trim(), base: base.value || undefined }, id);
      if (scope?.id === id) await refreshGit();
    });
    view.dialog.showModal();
    branch.focus();
  }

  function openMerge() {
    const id = scope?.id;
    const into = git.branch;
    const method = git.preferences?.mergeMethod || 'merge';
    const choices = (git.branches ?? []).filter(item => !item.remote && !item.current).map(item => item.name);
    const branch = branchChoices(choices, '', 'Choose a branch');
    branch.required = true;
    const strategies = { merge: 'Create a merge commit', squash: 'Stage a squash merge for review', 'ff-only': 'Fast-forward only' };
    const view = dialogForm('Merge into ' + into, 'Merge branch');
    view.fields.append(fieldLabel('Source branch', branch), node('p', 'workspace-empty', strategies[method]));
    submitDialog(view, async () => {
      try { await request('mergeBranch', { branch: branch.value, into, method }, id); }
      finally { if (scope?.id === id) await refreshGit(); }
    });
    view.dialog.showModal();
  }

  function openPush() {
    const id = scope?.id;
    const branch = git.branch;
    const remote = git.remoteName;
    const forceLease = git.preferences?.forcePush === true;
    const expectedTip = (git.branches ?? []).find(item => item.remote && item.name === `${remote}/${branch}`)?.commit || '';
    const view = dialogForm('Push ' + branch, 'Push branch');
    view.fields.append(node('p', '', `Push this branch to ${remote}.`));
    if (forceLease) view.fields.append(node('p', 'workspace-empty', expectedTip
      ? `Force-with-lease protects the last known remote commit (${expectedTip.slice(0, 8)}).`
      : 'Force-with-lease requires this branch to be new on the remote.'));
    submitDialog(view, async () => {
      await request('pushBranch', { branch, remote, expectedTip, forceLease }, id);
      if (scope?.id === id) await refreshGit();
    });
    view.dialog.showModal();
  }

  function openPullRequest() {
    const id = scope?.id;
    const view = dialogForm('Pull request', 'Open in browser');
    const local = (git.branches ?? []).filter(item => !item.remote).map(item => item.name);
    const remote = (git.branches ?? []).filter(item => item.remote).map(item => item.name.replace(/^[^/]+\//, ''));
    const base = branchChoices([git.defaultBranch, ...remote, ...local], git.defaultBranch, 'Default branch');
    const head = branchChoices([git.branch, ...local], git.branch, '');
    const title = field('Pull request title', 'Pull request title');
    const body = node('textarea', 'workbench-input');
    body.rows = 4;
    body.setAttribute('aria-label', 'Pull request description');
    view.fields.append(fieldLabel('Base branch', base), fieldLabel('Compare branch', head), fieldLabel('Title', title), fieldLabel('Description', body));
    submitDialog(view, async () => {
      const { url } = await request('pullRequest', {
        base: base.value || undefined,
        head: head.value || undefined,
        title: title.value.trim() || undefined,
        body: body.value.trim() || undefined,
      }, id);
      await request('browserOpen', { url }, id);
      if (scope?.id === id) {
        selectTab('browsers');
        await refreshTools();
      }
    });
    view.dialog.showModal();
  }

  function render(next) {
    if (!boards.size && !mount()) return;
    renderRemoteControlScope(next.conversation);
    renderSideConversationsScope(next);
    renderRecoveredClaudeScope(next);
    renderCodexWorkerScope(next);
    const nextScope = {
      id: next.conversation?.id ?? null,
      projectId: next.project?.id ?? null,
      folder: next.project?.folder ?? null
    };
    if (JSON.stringify(scope) === JSON.stringify(nextScope)) return;
    cancelDrag();
    if (detailsDialog?.open) detailsDialog.close();
    scope = nextScope;
    git = null;
    tools = null;
    if (toolRefreshTimer) clearTimeout(toolRefreshTimer);
    toolRefreshTimer = null;
    if (terminalRefreshFrame) cancelAnimationFrame(terminalRefreshFrame);
    terminalRefreshFrame = null;
    message(gitView.error, null);
    message(terminalView.error, null);
    message(browserView.error, null);
    browserView.draft = false;
    browserView.addressTarget = undefined;
    browserView.addressRevision++;
    browserView.input.value = '';
    drawTerminalView();
    drawBrowserView();
    drawGitView();
    if (toolMayBeVisible('git')) void refreshGit();
    if (toolsMayBeVisible()) void refreshTools();
  }

  function toolsMayBeVisible() {
    return toolMayBeVisible('terminals') || toolMayBeVisible('browsers');
  }

  function toolMayBeVisible(id) {
    return docked.has(id) || boards.get(sideFor(id))?.selected === id;
  }

  return {
    mount, render, syncBrowserViewport, getTool, setDockedTools, previewReturn, placeReturnedTool, selectTab,
    showChats: () => selectTab('chats'),
    showTerminal(conversationId, terminalId) {
      selectedTerminals.set(conversationId, terminalId);
      selectTab('terminals', true);
      if (scope?.id === conversationId) void refreshTools();
    },
    refreshConfiguration: () => { if (gitView && toolMayBeVisible('git')) void refreshGit(); }
  };
})();
