'use strict';

window.convokeImageViewer = (() => {
  const dialog = document.createElement('dialog');
  dialog.className = 'image-viewer';
  dialog.setAttribute('aria-label', 'Image viewer');
  dialog.innerHTML = `
    <header class="image-viewer-header">
      <div class="image-viewer-details" role="status">
        <h2 data-part="name" class="image-viewer-name"></h2>
        <p data-part="position" class="image-viewer-position" hidden></p>
      </div>
      <button data-part="close" class="icon-button" type="button" aria-label="Close image viewer" title="Close (Esc)" autofocus>
        <svg aria-hidden="true"><use href="#i-close"></use></svg>
      </button>
    </header>
    <div class="image-viewer-body">
      <button data-part="previous" class="image-viewer-message-button image-viewer-previous" type="button" aria-label="Previous message with images" title="Previous message with images">
        <svg aria-hidden="true"><use href="#i-chevron-right"></use></svg>
      </button>
      <div data-part="stage" class="image-viewer-stage"></div>
      <button data-part="next" class="image-viewer-message-button" type="button" aria-label="Next message with images" title="Next message with images">
        <svg aria-hidden="true"><use href="#i-chevron-right"></use></svg>
      </button>
    </div>
    <div data-part="thumbnails" class="image-viewer-thumbnails" role="group" aria-label="Images in this message" hidden></div>`;
  document.body.append(dialog);
  const parts = Object.fromEntries([...dialog.querySelectorAll('[data-part]')].map(node => [node.dataset.part, node]));

  let gallery = [];
  let groupIndex = 0;
  let photoIndex = 0;
  const sources = new Map();
  let returnFocus;
  let findReturnFocus;
  let backdropDown = false;

  function nameOf(photo) { return photo.name || 'Attached image'; }

  function status(text) {
    const message = document.createElement('p');
    message.className = 'image-viewer-status';
    message.setAttribute('role', 'status');
    message.textContent = text;
    return message;
  }

  function loadSource(photo) {
    if (!sources.has(photo)) {
      sources.set(photo, Promise.resolve().then(() => photo.src || photo.load()).catch(() => null));
    }
    return sources.get(photo);
  }

  function showImage(photo, name) {
    const loading = status('Loading image…');
    parts.stage.replaceChildren(loading);
    void loadSource(photo).then(source => {
      if (loading.parentNode !== parts.stage) return;
      if (!source) {
        loading.textContent = 'This image could not be loaded.';
        return;
      }
      const image = document.createElement('img');
      image.alt = name;
      image.draggable = false;
      image.addEventListener('load', () => {
        if (loading.parentNode === parts.stage) loading.replaceWith(image);
      }, { once: true });
      image.addEventListener('error', () => {
        loading.textContent = 'This image could not be loaded.';
      }, { once: true });
      image.src = source;
    });
  }

  function renderImage() {
    const { photos } = gallery[groupIndex];
    const photo = photos[photoIndex];
    const name = nameOf(photo);
    parts.name.textContent = name;
    parts.name.title = name;
    const position = [];
    if (gallery.length > 1) position.push(`Message ${groupIndex + 1} of ${gallery.length}`);
    if (photos.length > 1) position.push(`Image ${photoIndex + 1} of ${photos.length}`);
    parts.position.textContent = position.join(' · ');
    parts.position.hidden = !position.length;
    if (gallery.length === 1) {
      parts.previous.setAttribute('aria-disabled', String(photoIndex === 0));
      parts.next.setAttribute('aria-disabled', String(photoIndex === photos.length - 1));
    }

    showImage(photo, name);
    [...parts.thumbnails.children].forEach((button, index) => {
      button.setAttribute('aria-current', String(index === photoIndex));
    });
    if (dialog.open) revealSelectedThumbnail();
  }

  function revealSelectedThumbnail() {
    parts.thumbnails.children[photoIndex]?.scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' });
  }

  function renderGroup() {
    const { photos } = gallery[groupIndex];
    const multipleGroups = gallery.length > 1;
    sources.clear();
    parts.previous.hidden = !multipleGroups && photos.length <= 1;
    parts.next.hidden = parts.previous.hidden;
    const previous = multipleGroups ? 'Previous message with images' : 'Previous image';
    const next = multipleGroups ? 'Next message with images' : 'Next image';
    parts.previous.setAttribute('aria-label', previous);
    parts.next.setAttribute('aria-label', next);
    parts.previous.title = previous;
    parts.next.title = next;
    parts.previous.setAttribute('aria-disabled', String(groupIndex === 0));
    parts.next.setAttribute('aria-disabled', String(groupIndex === gallery.length - 1));
    parts.thumbnails.hidden = photos.length <= 1;
    parts.thumbnails.replaceChildren(...(photos.length > 1 ? photos.map((photo, index) => {
      const name = nameOf(photo);
      const button = document.createElement('button');
      button.type = 'button';
      button.title = name;
      button.setAttribute('aria-label', `Image ${index + 1}, ${name}`);
      const fallback = document.createElement('span');
      fallback.textContent = String(index + 1);
      fallback.setAttribute('aria-hidden', 'true');
      button.append(fallback);
      void loadSource(photo).then(source => {
        if (!source || button.parentNode !== parts.thumbnails) return;
        const image = document.createElement('img');
        image.alt = '';
        image.draggable = false;
        image.addEventListener('load', () => fallback.replaceWith(image), { once: true });
        image.src = source;
      });
      button.addEventListener('click', () => selectImage(index));
      return button;
    }) : []));
    renderImage();
  }

  function selectImage(index) {
    if (index < 0 || index >= gallery[groupIndex].photos.length || index === photoIndex) return;
    const thumbnailFocused = parts.thumbnails.contains(document.activeElement);
    photoIndex = index;
    renderImage();
    if (thumbnailFocused) parts.thumbnails.children[photoIndex]?.focus({ preventScroll: true });
  }

  function stepMessage(direction) {
    const next = groupIndex + direction;
    if (next < 0 || next >= gallery.length) return;
    groupIndex = next;
    photoIndex = 0;
    renderGroup();
  }

  function move(direction) {
    if (gallery.length > 1) stepMessage(direction);
    else selectImage(photoIndex + direction);
  }

  function open({ groups, index = 0, imageIndex = 0, trigger, restoreFocus } = {}) {
    if (!Array.isArray(groups) || !Array.isArray(groups[index]?.images)) return;
    const validPhotos = images => images.flatMap((photo, originalIndex) => (
      (typeof photo?.src === 'string' && photo.src.trim()) || typeof photo?.load === 'function'
        ? [{ ...photo, originalIndex }] : []
    ));
    const nextGallery = groups.flatMap((group, originalIndex) => {
      const photos = Array.isArray(group?.images) ? validPhotos(group.images) : [];
      return photos.length ? [{ photos, originalIndex }] : [];
    });
    const nextGroup = nextGallery.findIndex(group => group.originalIndex === index);
    if (nextGroup < 0) return;
    gallery = nextGallery;
    groupIndex = nextGroup;
    photoIndex = Math.max(0, gallery[groupIndex].photos.findIndex(photo => photo.originalIndex === imageIndex));
    returnFocus = trigger ?? (dialog.open ? returnFocus : document.activeElement);
    findReturnFocus = restoreFocus;
    renderGroup();
    if (!dialog.open) dialog.showModal();
    parts.close.focus({ preventScroll: true });
    revealSelectedThumbnail();
  }

  function reset() {
    if (dialog.open || !gallery.length) return;
    gallery = [];
    sources.clear();
    parts.stage.replaceChildren();
    parts.thumbnails.replaceChildren();
    const focusTarget = returnFocus?.isConnected ? returnFocus : findReturnFocus?.();
    if (focusTarget?.isConnected) focusTarget.focus({ preventScroll: true });
    returnFocus = null;
    findReturnFocus = null;
    backdropDown = false;
  }

  function close() {
    dialog.close();
    reset();
  }

  parts.close.addEventListener('click', close);
  parts.previous.addEventListener('click', () => move(-1));
  parts.next.addEventListener('click', () => move(1));
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    selectImage(photoIndex + (event.key === 'ArrowLeft' ? -1 : 1));
  });

  function onBackdrop(event) {
    if (event.target !== dialog) return false;
    const rect = dialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom;
  }

  dialog.addEventListener('pointerdown', event => { backdropDown = onBackdrop(event); });
  dialog.addEventListener('click', event => {
    if (backdropDown && onBackdrop(event)) close();
    backdropDown = false;
  });
  dialog.addEventListener('close', reset);

  return { open };
})();
