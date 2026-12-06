'use strict';

const { randomUUID } = require('node:crypto');

const browserPartition = 'persist:convoke-workbench-browser';
const tabLimit = 24;

function webUrl(input) {
  if (typeof input !== 'string' || input.length > 16384) throw new Error('Enter an HTTP or HTTPS address.');
  let url;
  try { url = new URL(input); } catch { throw new Error('Enter a complete HTTP or HTTPS address.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Use an HTTP or HTTPS address without embedded credentials.');
  return url.href;
}

function createBrowsers(notify, getParentWindow) {
  const { WebContentsView, session } = require('electron');
  const groups = new Map();
  let viewport;
  let attached;
  const partition = session.fromPartition(browserPartition);
  partition.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  partition.setPermissionCheckHandler(() => false);
  partition.setDevicePermissionHandler(() => false);
  partition.on('will-download', denyDownload);
  function denyDownload(event) { event.preventDefault(); }

  function entries(group) {
    return [...(group?.tabs.values() || [])].map(tab => {
      const wc = tab.view.webContents;
      const history = wc.navigationHistory;
      return { id: tab.id, title: tab.title, url: tab.url, active: group.active === tab.id, error: tab.error,
        loading: wc.isLoadingMainFrame(), canGoBack: history.canGoBack(), canGoForward: history.canGoForward() };
    });
  }
  function publish(group) {
    notify(group.conversationId, 'browser');
  }
  function constrainBounds(owner, rect) {
    const [width, height] = owner.getContentSize();
    const zoom = owner.webContents.getZoomFactor();
    const left = Math.max(0, Math.ceil(rect.x * zoom));
    const top = Math.max(0, Math.ceil(rect.y * zoom));
    const right = Math.min(width, Math.floor((rect.x + rect.width) * zoom));
    const bottom = Math.min(height, Math.floor((rect.y + rect.height) * zoom));
    return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
  }
  function updatePresentation() {
    const group = groups.get(viewport?.conversationId);
    const tab = group?.tabs.get(group.active);
    const owner = getParentWindow?.();
    const bounds = viewport && owner && !owner.isDestroyed() ? constrainBounds(owner, viewport.bounds) : null;
    const show = bounds && tab && !tab.error;
    if (attached && (!show || attached.tab !== tab || attached.owner !== owner)) {
      if (!attached.owner.isDestroyed()) attached.owner.contentView.removeChildView(attached.tab.view);
      attached = undefined;
    }
    if (!show) return;
    tab.view.setBounds(bounds);
    if (!attached) {
      owner.contentView.addChildView(tab.view);
      attached = { owner, tab };
    }
  }
  function setViewport(conversationId, bounds) {
    if (bounds && !['x', 'y', 'width', 'height'].every(key => typeof bounds[key] === 'number' && Number.isFinite(bounds[key]))) {
      throw new Error('Invalid browser viewport.');
    }
    viewport = bounds ? { conversationId, bounds } : undefined;
    updatePresentation();
  }
  function groupFor(conversationId) {
    if (groups.has(conversationId)) return groups.get(conversationId);
    const group = { conversationId, tabs: new Map(), active: null };
    groups.set(conversationId, group);
    return group;
  }
  function lookup(conversationId, id) {
    const group = groups.get(conversationId);
    const tab = group?.tabs.get(id);
    if (!tab) throw new Error('Browser tab is no longer open.');
    return { group, tab };
  }
  function focus(conversationId, id) {
    const { group } = lookup(conversationId, id);
    group.active = id;
    updatePresentation();
    publish(group);
    return entries(group).find(entry => entry.id === id);
  }
  function navigate(conversationId, id, { url, action }) {
    const { group, tab } = lookup(conversationId, id);
    const wc = tab.view.webContents;
    if (url != null) {
      tab.url = webUrl(url);
      group.active = id;
    }
    else if (!['reload', 'back', 'forward'].includes(action)) throw new Error('Unknown browser navigation action.');
    tab.error = '';
    if (url != null || (action === 'reload' && wc.getURL() !== tab.url)) {
      const target = tab.url;
      tab.title = new URL(target).host;
      void wc.loadURL(target).catch(error => {
        if (!wc.isDestroyed() && tab.url === target && error.code !== 'ERR_ABORTED' && error.errno !== -3) {
          tab.error = 'Could not load this page. ' + (error.code || error.message);
          updatePresentation();
          publish(group);
        }
      });
    } else if (action === 'reload') wc.reload();
    else if (action === 'back') { if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); }
    else if (action === 'forward') { if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward(); }
    updatePresentation();
    publish(group);
    return entries(group).find(entry => entry.id === id);
  }
  function open(conversationId, input) {
    const url = webUrl(input);
    const group = groupFor(conversationId);
    if (group.tabs.size >= tabLimit) throw new Error('Close a browser tab before opening another.');
    const view = new WebContentsView({ webPreferences: { partition: browserPartition, sandbox: true, contextIsolation: true,
      nodeIntegration: false, nodeIntegrationInSubFrames: false, webviewTag: false, devTools: false, webSecurity: true,
      allowRunningInsecureContent: false, navigateOnDragDrop: false, safeDialogs: true, disableDialogs: true } });
    const wc = view.webContents;
    const tab = { id: randomUUID(), url, title: new URL(url).host, view, error: '' };
    group.tabs.set(tab.id, tab);
    const protect = (event, target) => {
      try { webUrl(target || event.url); } catch { event.preventDefault(); }
    };
    wc.on('will-frame-navigate', event => protect(event));
    wc.on('will-redirect', (event, target) => protect(event, target));
    wc.on('will-attach-webview', event => event.preventDefault());
    wc.setWindowOpenHandler(details => {
      if (!details.postBody && attached?.tab === tab && group.tabs.size < tabLimit) {
        try { open(conversationId, details.url); } catch { /* Unsupported link. */ }
      }
      return { action: 'deny' };
    });
    const navigated = (_event, target, mainFrame = true) => {
      if (!mainFrame) return;
      try { tab.url = webUrl(target); tab.error = ''; } catch { return; }
      updatePresentation();
      publish(group);
    };
    wc.on('did-navigate', (event, target) => navigated(event, target));
    wc.on('did-navigate-in-page', navigated);
    wc.on('page-title-updated', (_event, title) => { tab.title = title.slice(0, 180) || new URL(tab.url).host; publish(group); });
    wc.on('did-start-loading', () => publish(group));
    wc.on('did-stop-loading', () => publish(group));
    wc.on('did-fail-load', (_event, code, description, _url, mainFrame) => {
      if (mainFrame && code !== -3) fail('Could not load this page. ' + description);
    });
    wc.on('render-process-gone', () => fail('The page stopped responding. Reload to try again.'));
    function fail(message) {
      tab.error = message;
      updatePresentation();
      publish(group);
    }
    group.active = tab.id;
    const entry = navigate(conversationId, tab.id, { url });
    notify(conversationId, 'browser-open');
    return entry;
  }
  async function interact(conversationId, { name, tab: id, url, direction, label, signal }) {
    const { group, tab } = lookup(conversationId, id);
    const wc = tab.view.webContents;
    const expected = webUrl(url);
    signal.throwIfAborted();
    const owner = attached?.owner;
    if (group.active !== id || attached?.tab !== tab || !owner || owner.isDestroyed() || !owner.isVisible() || owner.isMinimized() || wc.getURL() !== expected ||
        wc.isLoadingMainFrame() || tab.error) throw new Error('The tab must be visible and fully loaded at the approved URL.');
    if (!['browser_read', 'browser_scroll', 'browser_click'].includes(name)) throw new Error('Unknown browser action.');
    owner.focus();
    wc.focus();
    // Only this fixed function runs in the isolated world. All model arguments are serialized data.
    function pageAction(action, address, scrollDirection, buttonLabel) {
      if (location.href !== address) throw new Error('Page changed after approval.');
      if (action === 'browser_scroll') {
        window.scrollBy({ top: (scrollDirection === 'up' ? -1 : 1) * Math.max(1, innerHeight - 60), behavior: 'instant' });
        return { scrollY };
      }
      const visible = (element, rect) => {
        if (!rect.width || !rect.height || rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight) return false;
        const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
        const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
        return element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && element.contains(document.elementFromPoint(x, y));
      };
      if (action === 'browser_click') {
        const matches = Array.from(document.querySelectorAll('button:not(:disabled), [role="button"]')).filter(button =>
          button.getAttribute('aria-disabled') !== 'true' && button.innerText?.trim() === buttonLabel && visible(button, button.getBoundingClientRect()));
        if (matches.length !== 1) throw new Error('Choose a unique visible enabled button label.');
        matches[0].click();
        return { clicked: buttonLabel };
      }
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      const parts = [];
      let length = 0;
      for (let count = 0; count < 20000 && length < 8000 && walker.nextNode(); count++) {
        const node = walker.currentNode;
        const element = node.parentElement;
        if (!element || element.closest('input,textarea,select,script,style,noscript,[contenteditable]') || !node.textContent.trim()) continue;
        range.selectNodeContents(node);
        if (Array.from(range.getClientRects()).some(rect => visible(element, rect))) {
          const part = node.textContent.trim().slice(0, 8000 - length);
          parts.push(part);
          length += part.length + 1;
        }
      }
      return { url: address, text: parts.join('\n').slice(0, 8000) };
    }
    const args = [name, expected, direction || '', label || ''].map(value => JSON.stringify(value)).join(',');
    const code = '(() => { try { return { result: (' + pageAction.toString() + ')(' + args +
      ') }; } catch (error) { return { error: String(error.message) }; } })()';
    const outcome = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
    if (outcome.error) throw new Error(outcome.error);
    return outcome.result;
  }
  function close(conversationId, id) {
    const { group, tab } = lookup(conversationId, id);
    group.tabs.delete(id);
    if (id === group.active) group.active = [...group.tabs.keys()].at(-1);
    if (!group.tabs.size) groups.delete(conversationId);
    updatePresentation();
    tab.view.webContents.close({ waitForBeforeUnload: false });
    publish(group);
    return { closed: true };
  }
  function disposeConversation(conversationId) {
    const group = groups.get(conversationId);
    if (!group) return;
    groups.delete(conversationId);
    updatePresentation();
    for (const tab of group.tabs.values()) tab.view.webContents.close({ waitForBeforeUnload: false });
    publish(group);
  }
  return {
    list: conversationId => entries(groups.get(conversationId)), open, close, focus, navigate, interact, setViewport,
    refreshViewport: updatePresentation,
    disposeConversation,
    dispose() {
      partition.removeListener('will-download', denyDownload);
      for (const conversationId of groups.keys()) disposeConversation(conversationId);
    },
  };
}

module.exports = { createBrowsers, webUrl };
