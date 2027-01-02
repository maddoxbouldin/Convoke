'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const browserPartition = 'persist:convoke-workbench-browser';
const tabLimit = 24;
// Chromium network changes, temporary DNS failures, closed/reset connections,
// timeouts and empty responses. Never retry HTTP refusals or TLS failures.
const transientErrors = new Set([-21, -105, -100, -101, -7, -118, -324]);

function webUrl(input) {
  if (typeof input !== 'string' || input.length > 16384) throw new Error('Enter an HTTP or HTTPS address.');
  let url;
  try { url = new URL(input); } catch { throw new Error('Enter a complete HTTP or HTTPS address.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Use an HTTP or HTTPS address without embedded credentials.');
  return url.href;
}

function createBrowsers(notify, getParentWindow) {
  const { WebContentsView, session, dialog } = require('electron');
  const groups = new Map();
  let viewport;
  let attached;
  const partition = session.fromPartition(browserPartition);
  // Use Chromium's browser identity and version only in the web pane.
  const ua = partition.getUserAgent().replace(/ (\S+\/\S+ )?Chrome\/([\d.]+) Electron\/[\d.]+ /, ' Chrome/$2 ');
  partition.setUserAgent(ua);
  function visible(wc) {
    const owner = attached?.owner;
    return !!owner && !owner.isDestroyed() && owner.isVisible() && !owner.isMinimized() &&
      attached.tab.view.webContents === wc && !wc.isDestroyed();
  }
  const storageGrants = new Set();
  function storagePair(wc, permission, requester) {
    if (permission !== 'storage-access' || !visible(wc)) return;
    try {
      const site = new URL(wc.getURL()), frame = new URL(requester);
      if (site.protocol === 'https:' && frame.protocol === 'https:') return [site.origin, frame.origin];
    } catch {}
  }
  // Chrome lets a visible page copy text without prompting. Reading the clipboard stays blocked.
  const copies = (wc, permission) => permission === 'clipboard-sanitized-write' && !!wc && visible(wc);
  partition.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (copies(wc, permission)) return callback(true);
    const pair = storagePair(wc, permission, details.requestingUrl);
    if (!pair) return callback(false);
    const [site, frame] = pair;
    const key = pair.join(' ');
    if (site === frame || storageGrants.has(key)) return callback(true);
    const page = attached.tab.page;
    dialog.showMessageBox(attached.owner, {
      type: 'question', buttons: ['Block', 'Allow for this session'], defaultId: 0, cancelId: 0,
      message: 'Allow ' + frame + ' to use its cookies on ' + site + '?',
      detail: 'This can keep you signed in across sites and can also let the embedded site track your activity.',
    }).then(({ response }) => {
      const granted = response === 1 && visible(wc) && attached.tab.page === page;
      if (granted) storageGrants.add(key);
      callback(granted);
    }, () => callback(false));
  });
  partition.setPermissionCheckHandler((wc, permission, origin) => {
    if (copies(wc, permission)) return true;
    const pair = storagePair(wc, permission, origin);
    return !!pair && (pair[0] === pair[1] || storageGrants.has(pair.join(' ')));
  });
  partition.setDevicePermissionHandler(() => false);
  partition.on('will-download', download);
  function download(event, item, wc) {
    if (!visible(wc)) return event.preventDefault();
    // Let Chromium show the native Save As dialog. Never choose a path or open the file automatically.
    const origin = URL.parse(wc.getURL())?.host;
    item.setSaveDialogOptions({ title: origin ? 'Save download from ' + origin : 'Save download' });
  }

  function browserPreferences() {
    return { partition: browserPartition, sandbox: true, contextIsolation: true,
      nodeIntegration: false, nodeIntegrationInSubFrames: false, webviewTag: false, devTools: false, webSecurity: true,
      allowRunningInsecureContent: false, navigateOnDragDrop: false, safeDialogs: true };
  }

  function entries(group) {
    return [...(group?.tabs.values() || [])].map(tab => {
      const wc = tab.view.webContents;
      const history = wc.navigationHistory;
      return { id: tab.id, title: tab.title, url: tab.url, active: group.active === tab.id, error: tab.error,
        loading: !!tab.retrying || wc.isLoadingMainFrame(), canGoBack: history.canGoBack(), canGoForward: history.canGoForward() };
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
  // Electron may reject loadURL before or after did-fail-load. Both paths
  // must claim the same request so the order cannot skip or duplicate recovery.
  function retryNavigation(group, tab, code, target) {
    if (tab.retrying?.target === target) return true;
    if (!transientErrors.has(code) || !tab.request?.canRetry || tab.request.target !== target) return false;
    const attempt = tab.request;
    tab.request = null;
    tab.retrying = attempt;
    setTimeout(() => {
      if (tab.retrying !== attempt || tab.view.webContents.isDestroyed() || group.tabs.get(tab.id) !== tab ||
          groups.get(group.conversationId) !== group) return;
      navigate(group.conversationId, tab.id, { url: target }, true);
    }, 400);
    publish(group);
    return true;
  }
  function navigate(conversationId, id, { url, action }, retry = false) {
    const { group, tab } = lookup(conversationId, id);
    const wc = tab.view.webContents;
    if (url != null) {
      tab.url = webUrl(url);
      if (!retry) group.active = id;
    }
    else if (!['reload', 'back', 'forward'].includes(action)) throw new Error('Unknown browser navigation action.');
    tab.error = '';
    tab.retrying = null;
    tab.request = null;
    if (url != null || (action === 'reload' && wc.getURL() !== tab.url)) {
      const target = tab.url;
      tab.title = new URL(target).host;
      const request = { target, canRetry: !retry && url != null };
      tab.request = request;
      void wc.loadURL(target).catch(error => {
        if (tab.request === request && !wc.isDestroyed() && !tab.error && tab.url === target && error.code !== 'ERR_ABORTED' && error.errno !== -3) {
          if (retryNavigation(group, tab, error.errno, target)) return;
          tab.error = 'Could not load ' + new URL(target).host + '. ' + (error.code || 'Navigation failed');
          updatePresentation();
          publish(group);
        }
      }).finally(() => {
        if (tab.request === request) tab.request = null;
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
    const tab = addTab(group, url, new WebContentsView({ webPreferences: browserPreferences() }));
    const entry = navigate(conversationId, tab.id, { url });
    notify(conversationId, 'browser-open');
    return entry;
  }
  function addTab(group, url, view, openerId) {
    const wc = view.webContents;
    const tab = { id: randomUUID(), page: randomUUID(), url, title: new URL(url).host || 'New tab', view, openerId, error: '' };
    group.tabs.set(tab.id, tab);
    wc.once('destroyed', () => removeTab(group, tab));
    const protect = (event, target) => {
      try { webUrl(target || event.url); } catch { event.preventDefault(); }
    };
    wc.on('will-frame-navigate', event => {
      // Embedded sign-in helpers and document viewers use blank or in-memory frames.
      if (!event.isMainFrame && /^(?:about:(?:blank|srcdoc)(?:[?#].*)?|blob:https?:\/\/.+)$/.test(event.url)) return;
      protect(event);
    });
    wc.on('will-redirect', (event, target) => {
      if (event.isMainFrame && tab.request) tab.request.canRetry = false;
      protect(event, target);
    });
    wc.on('will-attach-webview', event => event.preventDefault());
    wc.setWindowOpenHandler(details => {
      if (attached?.tab !== tab || group.tabs.size >= tabLimit) return { action: 'deny' };
      // Some providers open a blank popup synchronously and assign its URL later.
      let target;
      try { target = details.url === 'about:blank' ? details.url : webUrl(details.url); }
      catch { return { action: 'deny' }; }
      return {
        action: 'allow',
        outlivesOpener: true, // A normal link can stay open after its source tab closes.
        overrideBrowserWindowOptions: { webPreferences: browserPreferences() },
        createWindow(options) {
          // Adopt Chromium's child so window.opener, postMessage, form bodies
          // and window.close() stay connected through every redirect.
          const child = new WebContentsView(options);
          const popup = addTab(group, target, child, tab.id);
          group.active = popup.id;
          updatePresentation();
          notify(group.conversationId, 'browser-open');
          return child.webContents;
        },
      };
    });
    const navigated = (_event, target, mainFrame = true) => {
      if (!mainFrame) return;
      try { tab.url = webUrl(target); tab.error = ''; tab.page = randomUUID(); } catch { return; }
      updatePresentation();
      publish(group);
    };
    wc.on('did-navigate', (event, target, status) => {
      tab.status = status;
      navigated(event, target);
    });
    wc.on('did-navigate-in-page', navigated);
    wc.on('page-title-updated', (_event, title) => { tab.title = title.slice(0, 180) || new URL(tab.url).host; publish(group); });
    wc.on('did-start-loading', () => publish(group));
    wc.on('did-stop-loading', () => publish(group));
    wc.on('did-start-navigation', event => {
      if (event.isMainFrame) tab.retrying = null;
      if (event.isMainFrame && !event.isSameDocument) {
        tab.page = randomUUID();
        tab.status = undefined;
      }
    });
    wc.on('did-fail-load', (_event, code, description, target, mainFrame) => {
      if (mainFrame && code !== -3) {
        // Only replay a URL we explicitly opened with GET, never a form,
        // upload, history navigation, or a redirected sign-in request.
        if (retryNavigation(group, tab, code, target)) return;
        let host;
        try { host = new URL(target).host; } catch {}
        fail('Could not load ' + (host || 'this page') + '. ' + (description || 'Network error') + ' (' + code + ')');
      }
    });
    wc.on('render-process-gone', () => fail('The page stopped responding. Reload to try again.'));
    function fail(message) {
      tab.retrying = null;
      tab.error = message;
      updatePresentation();
      publish(group);
    }
    return tab;
  }
  async function settle(tab, signal, timeout) {
    const wc = tab.view.webContents;
    const end = Date.now() + timeout;
    // Ignore slow subresources. Give client-side redirects a chance to replace the document.
    let stable;
    do {
      signal.throwIfAborted();
      if (wc.isDestroyed()) throw new Error('Browser tab closed. Use browser_status to check the active tab.');
      if (tab.error) return;
      const ready = !tab.retrying && !wc.isLoadingMainFrame() && wc.getURL() && wc.getURL() !== 'about:blank' && visible(wc);
      if (ready && stable === tab.page) return;
      stable = ready ? tab.page : null;
      await delay(100, undefined, { signal });
    } while (Date.now() < end);
  }
  async function interact(conversationId, { name, tab: id, url, page, direction, label, file, field, signal }) {
    if (name === 'browser_status') {
      const current = groups.get(conversationId);
      if (!current?.active) throw new Error('No browser tab is open in this conversation.');
      const { tab } = lookup(conversationId, id || current.active);
      await settle(tab, signal, id ? 10000 : 2500);
      const wc = tab.view.webContents;
      if (wc.isDestroyed()) throw new Error('Browser tab closed. Check browser_status again.');
      const result = { id: tab.id, tab: tab.id, active: current.active === tab.id, visible: visible(wc),
        loading: !!tab.retrying || wc.isLoadingMainFrame(), httpStatus: tab.status };
      if (tab.error) return { ...result, error: tab.error };
      if (!result.active || !result.visible || result.loading || !/^https?:/.test(wc.getURL())) return result;
      // Keep OAuth codes, signed download links and other URL secrets inside the browser.
      // The reference expires on navigation, including history and fragment changes.
      return { ...result, url: new URL(webUrl(wc.getURL())).origin, page: tab.page };
    }
    const { group, tab } = lookup(conversationId, id);
    const wc = tab.view.webContents;
    if (tab.retrying || wc.isLoadingMainFrame() || !attached) await settle(tab, signal, 2500);
    const address = webUrl(url);
    const expected = page && !wc.isDestroyed() ? wc.getURL() : address;
    signal.throwIfAborted();
    const owner = attached?.owner;
    const checkTab = () => {
      signal.throwIfAborted();
      if (tab.error) throw new Error(tab.error);
      if (attached?.owner !== owner || group.active !== id || !visible(wc)) throw new Error('Tab is not visible. Use browser_status to check the active tab.');
      if (tab.retrying || wc.isLoadingMainFrame()) throw new Error('Page is still loading. Use browser_status before trying again.');
      if (wc.getURL() !== expected || (page && (tab.page !== page || new URL(expected).origin !== new URL(address).origin))) {
        throw new Error('The page changed from the approved URL. Use browser_status for the current tab, url and page.');
      }
    };
    checkTab();
    if (name === 'browser_attach_file') {
      const fs = require('node:fs/promises');
      if (!(await fs.stat(file)).isFile()) throw new Error('Select a regular file.');
      await fs.access(file, fs.constants.R_OK);
      checkTab();
      const client = wc.debugger;
      if (client.isAttached()) throw new Error('Close the tab debugger before attaching files.');
      client.attach();
      try {
        // Node IDs belong to this document and expire on navigation.
        const { root } = await client.sendCommand('DOM.getDocument', { depth: 0 });
        if (root.documentURL !== expected) throw new Error('Upload page changed.');
        const { nodeIds } = await client.sendCommand('DOM.querySelectorAll', {
          nodeId: root.nodeId, selector: 'input[type=file]:enabled',
        });
        if (!nodeIds.length) throw new Error('Open the upload form first. No enabled file field found.');
        if (!field && nodeIds.length !== 1) throw new Error('Use browser_read and specify a file field number.');
        const nodeId = nodeIds[Number(field || 1) - 1];
        if (!nodeId) throw new Error('File field unavailable.');
        checkTab();
        await client.sendCommand('DOM.setFileInputFiles', { nodeId, files: [file] });
        return { attached: require('node:path').basename(file) };
      } finally {
        if (!wc.isDestroyed() && client.isAttached()) client.detach();
      }
    }
    if (!['browser_read', 'browser_scroll', 'browser_click'].includes(name)) throw new Error('Unknown browser action.');
    owner.focus();
    wc.focus();
    // Only this fixed function runs in the isolated world. All model arguments are serialized data.
    function pageAction(action, address, scrollDirection, buttonLabel) {
      if (location.href !== address) throw new Error('Page changed after approval.');
      if (action === 'browser_scroll') {
        const sign = scrollDirection === 'up' ? -1 : 1;
        // Web apps commonly put the file list inside a fixed-height layout.
        let pane = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
        for (; pane && pane !== document.scrollingElement; pane = pane.parentElement) {
          if (pane.scrollHeight <= pane.clientHeight || !/^(auto|scroll|overlay)$/.test(getComputedStyle(pane).overflowY)) continue;
          const previous = pane.scrollTop;
          pane.scrollBy({ top: sign * Math.max(1, pane.clientHeight - 60), behavior: 'instant' });
          if (pane.scrollTop !== previous) return { scrollY: pane.scrollTop, nested: true };
        }
        window.scrollBy({ top: sign * Math.max(1, innerHeight - 60), behavior: 'instant' });
        return { scrollY };
      }
      const visible = (element, rect) => {
        if (!rect.width || !rect.height || rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight) return false;
        const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
        const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
        return element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && element.contains(document.elementFromPoint(x, y));
      };
      const controls = 'button, [role="button"], a[href], [role="link"], [role="menuitem"], input[type=submit], input[type=button]';
      if (action === 'browser_click') {
        const matches = Array.from(document.querySelectorAll(controls)).filter(button =>
          !button.matches(':disabled') && button.getAttribute('aria-disabled') !== 'true' &&
          [button.innerText, button.getAttribute('aria-label'), button instanceof HTMLInputElement && button.value]
            .some(text => text && text.trim() === buttonLabel) && visible(button, button.getBoundingClientRect()));
        if (matches.length !== 1) throw new Error('Choose a unique visible enabled control label.');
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
      const fileFields = Array.from(document.querySelectorAll('input[type=file]:enabled')).slice(0, 50)
        .map((input, i) => ({ field: String(i + 1), accept: input.accept.slice(0, 200),
          label: (input.getAttribute('aria-label') || input.name || input.id).slice(0, 120) }));
      const labels = [];
      for (const button of document.querySelectorAll(controls)) {
        const label = button.getAttribute('aria-label')?.trim();
        if (label && label.length <= 160 && !button.matches(':disabled,[aria-disabled="true"]') &&
            visible(button, button.getBoundingClientRect()) && label !== button.innerText?.trim()) labels.push(label);
        if (labels.length >= 30) break;
      }
      return { url: address, ...(labels.length && { controlLabels: labels }), ...(fileFields.length && { fileFields }), text: parts.join('\n').slice(0, 8000) };
    }
    const args = [name, expected, direction || '', label || ''].map(value => JSON.stringify(value)).join(',');
    const code = '(() => { try { return { result: (' + pageAction.toString() + ')(' + args +
      ') }; } catch (error) { return { error: String(error.message) }; } })()';
    const outcome = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code }], name === 'browser_click');
    if (outcome.error) throw new Error(outcome.error);
    if (page && name === 'browser_read') outcome.result.url = new URL(address).origin;
    return outcome.result;
  }
  function removeTab(group, tab) {
    if (groups.get(group.conversationId) !== group || !group.tabs.delete(tab.id)) return;
    if (group.active === tab.id) {
      group.active = group.tabs.has(tab.openerId) ? tab.openerId : [...group.tabs.keys()].at(-1);
    }
    if (!group.tabs.size) groups.delete(group.conversationId);
    updatePresentation();
    publish(group);
  }
  function close(conversationId, id) {
    const { group, tab } = lookup(conversationId, id);
    removeTab(group, tab);
    tab.view.webContents.close({ waitForBeforeUnload: false });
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
      partition.removeListener('will-download', download);
      for (const conversationId of groups.keys()) disposeConversation(conversationId);
    },
  };
}

module.exports = { createBrowsers, webUrl };
