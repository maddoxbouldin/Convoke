'use strict';

(() => {
  const galleries = new WeakMap();
  const frames = new WeakMap();
  const lookups = new Map();
  const cacheSize = 256;
  const retryDelay = 750;

  function attachReplyFileContext(button, turn) {
    for (const key of ['id', 'runId', 'agentId', 'messageId']) {
      if (turn[key]) button.dataset['replyFile' + key[0].toUpperCase() + key.slice(1)] = turn[key];
    }
  }

  function lookup(state) {
    let entry = lookups.get(state.lookupKey);
    lookups.delete(state.lookupKey);
    if (!entry || entry.retryAt <= Date.now()) {
      entry = {};
      entry.result = Promise.resolve().then(() => window.convoke.replyMedia(state.query))
        .catch(() => null).then(item => {
          if (!item) entry.retryAt = Date.now() + retryDelay;
          return item;
        });
    }
    lookups.set(state.lookupKey, entry);
    if (lookups.size > cacheSize) lookups.delete(lookups.keys().next().value);
    return entry;
  }

  function placePreview(state, tile, media, item) {
    state.tile = tile;
    state.media = media;
    state.item = item;
    const name = state.label || item.name;
    if (state.video) media.setAttribute('aria-label', name);
    else {
      media.alt = name;
      if (tile !== media) tile.setAttribute('aria-label', 'View ' + name);
    }
    if (state.slot.isConnected && tile.isConnected && state.slot.moveBefore) state.slot.moveBefore(tile, null);
    else state.slot.append(tile);
  }

  function markUnavailable(state) {
    state.tile?.remove();
    state.tile = null;
    state.media = null;
    if (state.photo) state.photo.unavailable = true;
    state.frame.classList.add('reply-media-unavailable');
    state.caption.title = 'Preview unavailable';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'reply-media-retry';
    retry.textContent = 'Retry preview';
    retry.addEventListener('click', () => {
      retry.remove();
      state.frame.classList.remove('reply-media-unavailable');
      state.caption.title = '';
      if (state.photo) state.photo.unavailable = false;
      if (lookups.get(state.lookupKey) === state.entry) lookups.delete(state.lookupKey);
      state.retried = false;
      loadPreview(state);
    });
    state.caption.append(retry);
  }

  function loadPreview(state) {
    const entry = state.entry = lookup(state);
    entry.result.then(item => {
      if (state.discarded || state.tile || state.entry !== entry) return;
      if (!item) {
        // A streaming message can arrive just before the screenshot is saved.
        if (state.retried) return markUnavailable(state);
        state.retried = true;
        setTimeout(() => {
          if (!state.discarded && state.frame.isConnected && !state.tile && state.entry === entry) loadPreview(state);
        }, retryDelay + 50);
        return;
      }
      const media = document.createElement(state.video ? 'video' : 'img');
      let tile = media;
      if (state.video) {
        media.controls = true;
        media.preload = 'metadata';
      } else {
        media.loading = 'lazy';
        if (window.convokeImageViewer) {
          tile = document.createElement('button');
          tile.type = 'button';
          tile.className = 'reply-media-preview';
          tile.setAttribute('aria-haspopup', 'dialog');
          tile.append(media);
        }
      }
      media.addEventListener('error', () => {
        // Tokens can expire while a preview is lazy-loading or a video is paused.
        const current = frames.get(media.closest('.reply-media'));
        if (current?.media !== media) return;
        if (current.retried) {
          current.entry.result = Promise.resolve(null);
          current.entry.retryAt = Date.now() + retryDelay;
          markUnavailable(current);
          return;
        }
        if (lookups.get(current.lookupKey) === current.entry) lookups.delete(current.lookupKey);
        current.retried = true;
        tile.remove();
        current.tile = null;
        loadPreview(current);
      }, { once: true });
      placePreview(state, tile, media, item);
      media.src = item.url;
    });
  }

  function reuse(removed, added) {
    const available = new Map();
    for (const row of removed) {
      for (const frame of row.querySelectorAll('.reply-media')) {
        const state = frames.get(frame);
        if (!state) continue;
        state.discarded = true;
        if (!state.tile || state.photo?.unavailable) continue;
        if (!available.has(state.lookupKey)) available.set(state.lookupKey, []);
        available.get(state.lookupKey).push(state);
      }
    }
    if (!available.size) return;
    for (const row of added) {
      for (const frame of row.querySelectorAll('.reply-media')) {
        const state = frames.get(frame);
        const previous = state && available.get(state.lookupKey)?.shift();
        if (!previous) continue;
        state.entry = previous.entry;
        state.retried = previous.retried;
        placePreview(state, previous.tile, previous.media, previous.item);
      }
    }
  }

  // Pictures that agents opened join the replies' gallery, one group per row.
  function register(root, images) {
    root.classList.add('reply-media-gallery');
    galleries.set(root, images);
  }

  function open({ tile, photo, root = tile.closest('.reply-media-gallery'), restoreFocus }) {
    if (!window.convokeImageViewer || !root) return;
    const row = tile.closest('.message.assistant');
    const transcript = row?.closest('.conversation-inner, .agent-conversation-messages');
    const roots = transcript ? [...transcript.querySelectorAll('.reply-media-gallery')] : [root];
    const groups = roots.map(node => ({ root: node, images: galleries.get(node)?.filter(image => !image.unavailable) }))
      .filter(group => group.images?.length);
    const index = groups.findIndex(group => group.root === root);
    if (index < 0) return;
    const images = groups[index].images;
    // A viewed picture's row and its preview describe it separately.
    const imageIndex = Math.max(images.indexOf(photo), images.findIndex(image => image.name === photo.name), 0);
    window.convokeImageViewer.open({ groups, index, imageIndex, trigger: tile,
      restoreFocus: restoreFocus && (() => restoreFocus(transcript, row)) });
  }

  function format(source, openExternal, turn) {
    if (!(turn?.runId || turn?.messageId) || !window.convoke?.replyMedia) return markdown.render(source, openExternal);
    const images = [];
    const markup = markdown.render(markdown.imagePathMarkup(source), openExternal, 0, (reference, label, localLink) => {
      const local = !/^[a-z][a-z0-9+.-]*:/i.test(reference) || /^(?:[a-z]:[\\/]|file:\/\/)/i.test(reference);
      if (!local || !reference || /^(?:#|\?|[\\/]{2})/.test(reference)) return null;
      const name = reference.split(/[\\/]/).filter(Boolean).at(-1);
      const file = localLink ?? markdown.localLink(reference, label || name || reference);
      attachReplyFileContext(file, turn);
      const target = markdown.fileTarget(reference);
      if (!/\.(?:png|jpe?g|gif|webp|mp4|m4v|webm|mov)$/i.test(target)) return file;

      const video = /\.(?:mp4|m4v|webm|mov)$/i.test(target);
      const frame = document.createElement('span');
      frame.className = video ? 'reply-media' : 'reply-media reply-media-image';
      const slot = document.createElement('span');
      slot.className = 'reply-media-slot';
      const caption = document.createElement('span');
      caption.className = 'reply-media-caption';
      caption.append(file);
      frame.append(slot, caption);

      const query = { ...turn, reference };
      const lookupKey = JSON.stringify([turn.id, turn.runId, turn.agentId, turn.messageId, reference]);
      const state = { frame, slot, caption, video, label, query, lookupKey };
      frames.set(frame, state);
      if (!video) {
        const photo = state.photo = { name: caption.textContent, load: () => state.entry.result.then(item => item?.url) };
        images.push(photo);
        slot.addEventListener('click', () => {
          const tile = state.tile;
          if (tile?.tagName !== 'BUTTON') return;
          open({ tile, photo, root: markup,
            restoreFocus(transcript, row) {
              const { messageId, runId } = row?.dataset ?? {};
              if ((!messageId && !runId) || !transcript?.isConnected) return null;
              const replacement = [...transcript.children].find(child => messageId ? child.dataset.messageId === messageId
                : child.classList.contains('assistant') && child.dataset.runId === runId);
              return [...(replacement?.querySelectorAll('.reply-media') ?? [])]
                .map(node => frames.get(node)).find(other => other?.lookupKey === lookupKey)?.tile;
            } });
        });
      }
      loadPreview(state);
      return frame;
    });
    if (images.length) {
      markup.classList.add('reply-media-gallery');
      galleries.set(markup, images);
    }
    return markup;
  }

  window.convokeReplyMedia = { format, reuse, register, open };
})();
