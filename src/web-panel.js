'use strict';

const homes = { chatgpt: 'https://chatgpt.com/', cloud: 'https://chatgpt.com/codex/',
  freebuff: 'https://freebuff.com/login?callbackUrl=%2F', freecode: 'https://freecode.sh/app' };
function servicePartition(source) {
  if (source === 'freebuff' || source === 'freecode') return 'persist:convoke-' + source;
  return partition;
}
const partition = 'persist:convoke-chatgpt';
const authentication = new Set(['auth.openai.com', 'auth0.openai.com', 'auth.chatgpt.com',
  'accounts.google.com', 'appleid.apple.com', 'account.apple.com', 'login.live.com',
  'login.microsoftonline.com', 'github.com', 'www.github.com']);
function allowed(raw, source = 'chatgpt') {
  try {
    const url = new URL(raw);
    const domain = new URL(homes[source]).hostname;
    const serviceHost = url.hostname === domain || (domain !== 'chatgpt.com' && url.hostname.endsWith('.' + domain));
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      (serviceHost || (authentication.has(url.hostname) && (domain === 'chatgpt.com' || !url.hostname.endsWith('openai.com') && url.hostname !== 'auth.chatgpt.com')));
  } catch { return false; }
}

// Only save stable thread paths. Auth redirects, query strings and page contents
// never enter the local sidebar index or the agent-accessible browser.
function thread(raw, source) {
  if (!allowed(raw, source)) return;
  const { hostname, pathname } = new URL(raw);
  if (hostname !== 'chatgpt.com') return;
  const path = pathname.replace(/\/$/, '');
  if (/^\/remote\/task_[a-z0-9_-]+$/i.test(path) || /^\/codex\/(?:cloud\/tasks?|tasks?|cloud)\/[a-z0-9_-]+$/i.test(path)) source = 'cloud';
  else if (!/^\/(?:g\/[a-z0-9_-]+\/)?c\/[a-z0-9_-]+$/i.test(path)) return;
  return { url: 'https://chatgpt.com' + path, source: source === 'cloud' ? 'cloud' : 'chatgpt' };
}

function createWebPanel(owner, emit) {
  const { WebContentsView, session, dialog, shell } = require('electron');
  function webPreferences(source) {
    const partition = servicePartition(source);
    const profile = session.fromPartition(partition);
    profile.setPermissionRequestHandler((_contents, _permission, done) => done(false));
    profile.setPermissionCheckHandler(() => false);
    return { partition, sandbox: true, nodeIntegration: false, contextIsolation: true,
      webSecurity: true, webviewTag: false };
  }
  const pages = new Map();
  let active, visible, bounds;
  function detach() {
    if (visible && !owner.isDestroyed()) owner.contentView.removeChildView(visible.view);
    visible = null;
  }
  function layout() {
    if (!active || !bounds || active.error || owner.isDestroyed()) return detach();
    const zoom = owner.webContents.getZoomFactor();
    const [width, height] = owner.getContentSize();
    const x = Math.max(0, Math.round(bounds.x * zoom)), y = Math.max(0, Math.round(bounds.y * zoom));
    const w = Math.min(width - x, Math.round(bounds.width * zoom));
    const h = Math.min(height - y, Math.round(bounds.height * zoom));
    if (!(w > 0 && h > 0)) return detach();
    if (visible !== active) {
      detach();
      owner.contentView.addChildView(active.view);
      visible = active;
    }
    active.view.setBounds({x, y, width:w, height:h});
  }
  function publish(page) {
    if (!page || page !== active || page.wc.isDestroyed()) return;
    const {wc, source, error} = page;
    const url = wc.getURL();
    const item = thread(url, source);
    const history = wc.navigationHistory;
    emit('web-panel', {source, error, host: allowed(url, source) ? new URL(url).hostname : '',
      back: history.canGoBack(), forward: history.canGoForward(), loading: wc.isLoadingMainFrame(),
      entry: item && { ...item, title: wc.getTitle().slice(0, 240) }});
  }
  function guard(wc, source, preferences) {
    const check = (event, url) => {
      if (!allowed(url, source)) event.preventDefault();
    };
    wc.on('will-navigate', check);
    wc.on('will-redirect', (event, url, _inPlace, main) => { if (main) check(event, url); });
    wc.setWindowOpenHandler(({url}) => {
      if (allowed(url, source) || url === 'about:blank') return {
        action: 'allow', overrideBrowserWindowOptions: {autoHideMenuBar:true, webPreferences:preferences}
      };
      return {action:'deny'};
    });
    wc.on('did-create-window', popup => guard(popup.webContents, source, preferences));
  }
  function create(source) {
    const preferences = webPreferences(source);
    const view = new WebContentsView({webPreferences:preferences});
    const wc = view.webContents;
    const page = {source, view, wc, error:''};
    guard(wc, source, preferences);
    wc.on('did-start-loading', () => { page.error = ''; if (active === page) layout(); publish(page); });
    for (const event of ['did-navigate','did-navigate-in-page','page-title-updated','did-stop-loading'])
      wc.on(event, () => publish(page));
    wc.on('did-fail-load', (_e, code, _reason, _url, main) => {
      if (!main || code === -3) return;
      page.error = 'Could not load the page. Retry or open in your browser.';
      publish(page);
    });
    wc.on('render-process-gone', () => {
      page.error = 'This tab stopped responding. Reload to reconnect.';
      publish(page);
    });
    pages.set(source, page);
    return page;
  }
  function reset() {
    detach();
    active = bounds = null;
    for (const {wc} of pages.values()) if (!wc.isDestroyed()) wc.close();
    pages.clear();
  }
  owner.on('closed', reset);
  owner.on('resize', layout);
  owner.webContents.on('render-process-gone', reset);
  owner.webContents.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) reset();
  });
  return async ({action, source, url, rect} = {}) => {
    if (action === 'import') {
      const result = await dialog.showOpenDialog(owner, {title:'Choose a ChatGPT data export',
        filters:[{name:'ChatGPT export',extensions:['zip','json']}], properties:['openFile']});
      if (result.canceled) return;
      return require('./web-history').readWebHistory(result.filePaths[0]);
    }
    if (action === 'close') {
      detach();
      active = bounds = null;
      return;
    }
    if (action === 'open') {
      if (!Object.hasOwn(homes, source)) throw Error('Unknown service.');
      const target = url ? thread(url, source) : null;
      if (url && target?.source !== source) throw Error('Invalid conversation link.');
      active = pages.get(source) || create(source);
      layout();
      const {wc} = active;
      if ((target && target.url !== thread(wc.getURL(), source)?.url) || !wc.getURL()) {
        void wc.loadURL(target?.url || homes[source]).catch(() => {});
      }
      publish(active);
      return;
    }
    if (!active) return;
    const {wc} = active;
    if (action === 'bounds') {
      bounds = rect && ['x','y','width','height'].every(key => Number.isFinite(rect[key])) ? rect : null;
      layout();
    } else if (action === 'home') void wc.loadURL(homes[active.source]).catch(() => {});
    else if (action === 'back') wc.navigationHistory.goBack();
    else if (action === 'forward') wc.navigationHistory.goForward();
    else if (action === 'reload') wc.reload();
    else if (action === 'external') await shell.openExternal(thread(wc.getURL(), active.source)?.url || homes[active.source]);
  };
}
module.exports = {createWebPanel, thread, allowed, partition, servicePartition};
