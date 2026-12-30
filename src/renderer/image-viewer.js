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
      <div class="image-viewer-tools">
        <button data-part="drag" class="icon-button" type="button" draggable="true" aria-label="Drag the picture file out" title="Drag this onto a folder or another app to drop the file there" hidden>
          <svg aria-hidden="true"><use href="#i-drag-out"></use></svg>
        </button>
        <button data-part="zoomOut" class="icon-button" type="button" aria-label="Zoom out" title="Zoom out (-)">
          <svg aria-hidden="true"><use href="#i-minus"></use></svg>
        </button>
        <button data-part="zoomReset" class="image-viewer-zoom" type="button" title="Fit to window (0)">100%</button>
        <button data-part="zoomIn" class="icon-button" type="button" aria-label="Zoom in" title="Zoom in (+)">
          <svg aria-hidden="true"><use href="#i-plus"></use></svg>
        </button>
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
  const maxZoom = 8;
  let zoom = 1, panX = 0, panY = 0;
  let pan;
  let dragSource;

  const shownImage = () => parts.stage.querySelector?.('img');

  // The picture's offset is kept so an edge never leaves the side of the stage
  // it has already passed.
  function applyZoom() {
    const image = shownImage();
    if (zoom === 1 || !image) panX = panY = 0;
    else {
      const width = parts.stage.clientWidth, height = parts.stage.clientHeight;
      const fit = Math.min(width / image.naturalWidth, height / image.naturalHeight) || 0;
      const limitX = Math.max(0, (image.naturalWidth * fit * zoom - width) / 2);
      const limitY = Math.max(0, (image.naturalHeight * fit * zoom - height) / 2);
      panX = Math.min(limitX, Math.max(-limitX, panX));
      panY = Math.min(limitY, Math.max(-limitY, panY));
    }
    if (image) {
      image.style.transform = zoom === 1 ? '' : `translate(${panX}px, ${panY}px) scale(${zoom})`;
      // At fit a drag takes the file out; zoomed in it moves around the picture.
      image.draggable = zoom === 1 && Boolean(dragSource);
      image.title = dragSource && zoom === 1 ? 'Scroll to zoom. Drag to drop the file elsewhere.' : '';
    }
    parts.stage.dataset.zoomed = String(zoom > 1);
    parts.zoomReset.textContent = Math.round(zoom * 100) + '%';
    parts.zoomOut.setAttribute('aria-disabled', String(zoom === 1));
    parts.zoomIn.setAttribute('aria-disabled', String(zoom === maxZoom));
  }

  // Keeps the spot under the pointer, or the middle, where it is.
  function zoomTo(next, point) {
    if (!shownImage()) return;
    next = Math.min(maxZoom, Math.max(1, next));
    if (next < 1.01) next = 1;
    const rect = point && parts.stage.getBoundingClientRect();
    const x = rect ? point.clientX - rect.left - rect.width / 2 : 0;
    const y = rect ? point.clientY - rect.top - rect.height / 2 : 0;
    panX = x - (x - panX) * next / zoom;
    panY = y - (y - panY) * next / zoom;
    zoom = next;
    applyZoom();
  }

  function resetZoom() {
    zoom = 1;
    pan = null;
    applyZoom();
  }

  function offerDrag(photo, source) {
    dragSource = window.convoke?.dragImage && source?.startsWith('convoke-media:') ? { url: source, name: nameOf(photo) } : null;
    parts.drag.hidden = !dragSource;
  }

  function dragOut(event) {
    event.preventDefault();
    if (dragSource) void window.convoke.dragImage(dragSource).catch(() => {});
  }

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
    offerDrag(photo, null);
    resetZoom();
    void loadSource(photo).then(source => {
      if (loading.parentNode !== parts.stage) return;
      if (!source) {
        loading.textContent = 'This image could not be loaded.';
        return;
      }
      const image = document.createElement('img');
      image.alt = name;
      image.draggable = false;
      image.addEventListener('dragstart', dragOut);
      image.addEventListener('load', () => {
        if (loading.parentNode !== parts.stage) return;
        loading.replaceWith(image);
        offerDrag(photo, source);
        applyZoom();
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
  parts.drag.addEventListener('dragstart', dragOut);
  parts.zoomIn.addEventListener('click', () => zoomTo(zoom * 1.5));
  parts.zoomOut.addEventListener('click', () => zoomTo(zoom / 1.5));
  parts.zoomReset.addEventListener('click', resetZoom);
  parts.stage.addEventListener('wheel', event => {
    event.preventDefault();
    // A line-based wheel reports far smaller numbers than a pixel-based one.
    zoomTo(zoom * Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.05 : 0.002)), event);
  }, { passive: false });
  parts.stage.addEventListener('dblclick', event => {
    if (zoom > 1) resetZoom();
    else zoomTo(2.5, event);
  });
  parts.stage.addEventListener('pointerdown', event => {
    // Cancelling this event would also cancel the double-click that resets.
    if (event.button !== 0 || zoom === 1) return;
    pan = { id: event.pointerId, x: event.clientX - panX, y: event.clientY - panY };
    parts.stage.setPointerCapture(event.pointerId);
    parts.stage.dataset.panning = '';
  });
  parts.stage.addEventListener('pointermove', event => {
    if (pan?.id !== event.pointerId) return;
    panX = event.clientX - pan.x;
    panY = event.clientY - pan.y;
    applyZoom();
  });
  const endPan = () => {
    pan = null;
    delete parts.stage.dataset.panning;
  };
  parts.stage.addEventListener('pointerup', endPan);
  parts.stage.addEventListener('pointercancel', endPan);
  parts.stage.addEventListener('lostpointercapture', endPan);
  parts.previous.addEventListener('click', () => move(-1));
  parts.next.addEventListener('click', () => move(1));
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (['+', '=', '-', '0'].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === '0') resetZoom();
      else zoomTo(event.key === '-' ? zoom / 1.5 : zoom * 1.5);
      return;
    }
    if (event.shiftKey) return;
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
