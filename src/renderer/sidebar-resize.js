'use strict';

(() => {
  const widthPreference = 'convoke.sidebarWidth';
  const minWidth = 170;
  const maxWidth = 520;
  const minMainWidth = 500;
  const keyboardStep = 16;

  function readWidth() {
    try {
      const width = Number(localStorage.getItem(widthPreference));
      if (Number.isFinite(width) && width >= minWidth && width <= maxWidth) return Math.round(width);
    } catch { /* storage may be disabled */ }
    return null;
  }

  window.convokeSidebarResize = (app, handle) => {
    const compact = window.matchMedia('(max-width: 720px)');
    let preferredWidth = readWidth();
    let defaultWidth;
    let availableWidth;
    let visibleWidth;
    let drag;
    let frame = 0;

    function clamp(width) {
      return Math.max(minWidth, Math.min(availableWidth, Math.round(width)));
    }

    function showWidth(width) {
      const next = clamp(width ?? defaultWidth);
      if (next === visibleWidth) return;
      visibleWidth = next;
      app.style.setProperty('--sidebar-preferred-width', `${next}px`);
      handle.setAttribute('aria-valuenow', next);
      handle.setAttribute('aria-valuetext', `${next} pixels`);
    }

    function commitWidth(width) {
      preferredWidth = width;
      showWidth(preferredWidth);
      try {
        if (width === null) localStorage.removeItem(widthPreference);
        else localStorage.setItem(widthPreference, String(width));
      } catch { /* storage may be disabled */ }
    }

    function finishDrag(width) {
      if (!drag) return;
      const { pointerId, startWidth } = drag;
      drag = null;
      if (frame) window.cancelAnimationFrame(frame);
      frame = 0;
      app.classList.remove('sidebar-resizing');
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      if (width !== undefined && width !== startWidth) commitWidth(width);
      else showWidth(preferredWidth);
    }

    function cancel() {
      finishDrag();
    }

    function refreshBounds() {
      cancel();
      if (compact.matches) return;
      defaultWidth = Number.parseInt(getComputedStyle(app).getPropertyValue('--sidebar-default-width'), 10);
      availableWidth = Math.max(minWidth, Math.min(maxWidth, app.clientWidth - minMainWidth));
      handle.setAttribute('aria-valuemin', minWidth);
      handle.setAttribute('aria-valuemax', availableWidth);
      showWidth(preferredWidth);
    }

    handle.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0 || drag || compact.matches) return;
      const startWidth = visibleWidth;
      drag = { pointerId: event.pointerId, startX: event.clientX, startWidth, width: startWidth };
      handle.setPointerCapture(event.pointerId);
      app.classList.add('sidebar-resizing');
    });

    handle.addEventListener('pointermove', event => {
      if (event.pointerId !== drag?.pointerId) return;
      drag.width = clamp(drag.startWidth + event.clientX - drag.startX);
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        showWidth(drag.width);
      });
    });

    handle.addEventListener('pointerup', event => {
      if (event.pointerId === drag?.pointerId) finishDrag(clamp(drag.startWidth + event.clientX - drag.startX));
    });
    for (const type of ['pointercancel', 'lostpointercapture']) {
      handle.addEventListener(type, event => { if (event.pointerId === drag?.pointerId) cancel(); });
    }
    handle.addEventListener('dblclick', () => commitWidth(null));
    handle.addEventListener('keydown', event => {
      if (drag) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        }
        return;
      }
      let width;
      switch (event.key) {
        case 'ArrowLeft': width = clamp(visibleWidth - keyboardStep); break;
        case 'ArrowRight': width = clamp(visibleWidth + keyboardStep); break;
        case 'Home': width = minWidth; break;
        case 'End': width = availableWidth; break;
        case 'Enter': width = null; break;
        default: return;
      }
      event.preventDefault();
      if (width !== visibleWidth) commitWidth(width);
    });

    window.addEventListener('resize', refreshBounds);
    window.addEventListener('blur', cancel);
    refreshBounds();
    return { cancel };
  };
})();
