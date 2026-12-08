'use strict';

const replyImageGroups = new WeakMap();

function attachReplyFileContext(button, turn) {
  if (!button) return;
  for (const key of ['id', 'runId', 'agentId', 'messageId']) {
    if (turn[key]) button.dataset['replyFile' + key[0].toUpperCase() + key.slice(1)] = turn[key];
  }
}

window.convokeReplyMedia = {
  format(source, openExternal, turn) {
    if (!(turn?.runId || turn?.messageId) || !window.convoke?.replyMedia) return markdown.render(source, openExternal);
    const images = [];
    const markup = markdown.render(source, openExternal, 0, (reference, label, localLink) => {
      const local = !/^[a-z][a-z0-9+.-]*:/i.test(reference) || /^(?:[a-z]:[\\/]|file:\/\/)/i.test(reference);
      if (!local) return null;
      const name = reference.split(/[\\/]/).at(-1);
      const extension = /\.[a-z0-9]+$/i.exec(name)?.[0].toLowerCase();
      const previewable = /\.(?:png|jpe?g|gif|webp|mp4|m4v|webm|mov)$/i.test(reference);
      if (!previewable) {
        const file = localLink ?? (markdown.portableFileExtensions.has(extension) ? markdown.localLink(reference, label || name) : null);
        attachReplyFileContext(file, turn);
        return file;
      }
      attachReplyFileContext(localLink, turn);

      const video = /\.(?:mp4|m4v|webm|mov)$/i.test(reference);
      const frame = document.createElement('span');
      frame.className = 'reply-media';
      const caption = document.createElement('span');
      caption.className = 'reply-media-caption';
      caption.append(localLink ?? (label || reference.split(/[\\/]/).at(-1)));
      frame.append(caption);

      const media = window.convoke.replyMedia({ ...turn, reference });
      const photo = video ? null : { name: caption.textContent, load: () => media.then(item => item?.url) };
      const imageIndex = images.length;
      if (photo) images.push(photo);
      const unavailable = () => {
        if (photo) photo.unavailable = true;
        frame.classList.add('reply-media-unavailable');
        caption.title = 'Preview unavailable';
      };
      media.then(item => {
        if (!item) return unavailable();
        const preview = document.createElement(video ? 'video' : 'img');
        let tile = preview;
        if (video) {
          preview.controls = true;
          preview.preload = 'metadata';
          preview.setAttribute('aria-label', label || item.name);
        } else {
          preview.loading = 'lazy';
          preview.alt = label || item.name;
          if (window.convokeImageViewer) {
            tile = document.createElement('button');
            tile.type = 'button';
            tile.className = 'reply-media-preview';
            tile.dataset.replyMediaIndex = imageIndex;
            tile.setAttribute('aria-label', 'View ' + preview.alt);
            tile.setAttribute('aria-haspopup', 'dialog');
            tile.append(preview);
            tile.addEventListener('click', () => {
              const row = tile.closest('.message.assistant');
              const transcript = row?.closest('.conversation-inner, .agent-conversation-messages');
              const roots = transcript ? [...transcript.querySelectorAll('.reply-media-gallery')] : [markup];
              const groups = roots.map(root => ({ root, images: replyImageGroups.get(root)?.filter(image => !image.unavailable) }))
                .filter(group => group.images?.length);
              const index = groups.findIndex(group => group.root === markup);
              if (index < 0) return;
              const messageId = row?.dataset.messageId;
              const runId = row?.dataset.runId;
              window.convokeImageViewer.open({ groups, index, imageIndex: groups[index].images.indexOf(photo), trigger: tile,
                restoreFocus() {
                  if ((!messageId && !runId) || !transcript?.isConnected) return null;
                  const replacement = [...transcript.children].find(child => messageId ? child.dataset.messageId === messageId
                    : child.classList.contains('assistant') && child.dataset.runId === runId);
                  return replacement?.querySelector(`.reply-media-preview[data-reply-media-index="${imageIndex}"]`);
                } });
            });
          }
        }
        preview.addEventListener('error', () => {
          tile.remove();
          unavailable();
        }, { once: true });
        preview.src = item.url;
        frame.prepend(tile);
      }).catch(unavailable);
      return frame;
    });
    if (images.length) {
      markup.classList.add('reply-media-gallery');
      replyImageGroups.set(markup, images);
    }
    return markup;
  },
};
