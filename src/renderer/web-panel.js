'use strict';

(() => {
  const api = window.convoke;
  if (!api?.webPanel || !api.onWebPanel) return;
  const main = document.querySelector('main.main');
  const panel = document.createElement('section');
  panel.className = 'web-service';
  panel.hidden = true;
  panel.setAttribute('aria-label', 'Web conversations');
  const bar = document.createElement('div');
  bar.className = 'web-service-bar';
  const host = document.createElement('span');
  const viewport = document.createElement('div');
  viewport.className = 'web-service-view';
  viewport.setAttribute('role', 'status');
  panel.append(bar, viewport);
  main.append(panel);

  const key = 'convoke.web-conversations.v1';
  const index = new Map();
  const services = {chatgpt:'ChatGPT', cloud:'Codex Cloud', freebuff:'Freebuff', freecode:'Freecode'};
  let activeSource, activeUrl, lastBounds, frame, error;
  const sidebar = () => window.convokeWebSidebar?.render({
    activeSource, activeUrl, entries: [...index.values()].sort((a,b) => b.updatedAt - a.updatedAt)
  });
  try {
    for (const item of JSON.parse(localStorage.getItem(key) || '[]')) {
      if (Object.hasOwn(services, item.source) && typeof item.title === 'string' && typeof item.url === 'string')
        index.set(item.url, item);
    }
  } catch { /* A corrupt local index should not block sign-in. */ }
  function save() {
    sidebar();
    try { localStorage.setItem(key, JSON.stringify([...index.values()])); }
    catch { window.alert('The conversation list is too large to save locally. New links will only appear during this session.'); }
  }
  function send(action, data) {
    return api.webPanel({action, ...data}).catch(e => {
      window.alert(e.message || 'Could not open this tab.');
    });
  }
  function control(action, label, text) {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.textContent = text;
    button.onclick = () => action === 'close' ? close() : send(action);
    bar.append(button);
    return button;
  }
  const back = control('back', 'Go back', '‹');
  const forward = control('forward', 'Go forward', '›');
  control('reload','Reload','↻');
  const home = control('home', 'Open service home', '');
  bar.append(host);
  control('external', 'Open in default browser', '↗');
  control('close', 'Back to Convoke', '×');

  function layout() {
    frame = null;
    if (!activeSource) return;
    const overlays = document.querySelectorAll('dialog[open], [popover]:popover-open, .popover:not([hidden]), [data-browser-overlay]:not([hidden])');
    const hidden = error || !viewport.checkVisibility({visibilityProperty:true}) ||
      [...overlays].some(el => el.checkVisibility({visibilityProperty:true}) && el.getBoundingClientRect().right > panel.getBoundingClientRect().left);
    const {x,y,width,height} = viewport.getBoundingClientRect();
    const rect = hidden ? null : {x,y,width,height};
    const signature = JSON.stringify(rect);
    if (signature === lastBounds) return;
    lastBounds = signature;
    send('bounds', {rect});
  }
  function schedule() {
    if (activeSource && !frame) frame = requestAnimationFrame(layout);
  }
  const observer = new MutationObserver(schedule);
  new ResizeObserver(schedule).observe(viewport);
  window.addEventListener('resize', schedule);
  document.addEventListener('toggle', schedule, true);
  document.addEventListener('transitionend', schedule, true);

  function close() {
    if (!activeSource) return;
    activeSource = activeUrl = lastBounds = null;
    observer.disconnect();
    panel.hidden = true;
    main.classList.remove('show-web-service');
    send('close');
    sidebar();
  }
  function open(source, url) {
    if (!Object.hasOwn(services, source)) return;
    activeSource = source;
    activeUrl = url || null;
    lastBounds = null;
    error = '';
    panel.hidden = false;
    main.classList.add('show-web-service');
    host.textContent = '';
    home.textContent = services[source];
    viewport.textContent = 'Opening ' + services[source] + '…';
    observer.observe(document.body, {subtree:true, childList:true, attributes:true, attributeFilter:['hidden','open','class']});
    send('open', {source,url});
    sidebar();
    schedule();
  }
  api.onWebPanel(state => {
    if (state.source !== activeSource) return;
    error = state.error;
    const loading = state.loading;
    back.disabled = !state.back;
    forward.disabled = !state.forward;
    host.textContent = state.host || (loading ? 'Connecting…' : '');
    viewport.textContent = error || '';
    schedule();
    const item = state.entry;
    if (loading || error) return;
    const previous = activeUrl;
    activeUrl = item?.url || null;
    if (!item) {
      if (previous !== activeUrl) sidebar();
      return;
    }
    const existing = index.get(item.url);
    const title = item.title.replace(/^(?:ChatGPT|Codex) [-–—] | [-–—] (?:ChatGPT|Codex)$/i, '').trim();
    const label = !title || /^(?:ChatGPT|Codex|New chat)$/i.test(title) ? existing?.title || services[item.source] : title;
    if (previous === activeUrl && existing?.title === label && existing.source === item.source) return;
    index.set(item.url, {...item, title:label, updatedAt:Date.now()});
    save();
  });
  window.convokeWeb = {
    open, close,
    forget(url) {
      if (activeUrl === url) close();
      index.delete(url);
      save();
    },
    async importHistory() {
      const items = await send('import');
      if (!items) return;
      const before = index.size;
      for (const item of items) {
        if (!index.has(item.url)) index.set(item.url, item);
      }
      save();
      window.alert('Added ' + (index.size - before) + ' conversation links. Sign in to the original account to open them.');
    }
  };
  sidebar();
})();
