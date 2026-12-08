'use strict';

window.convokeTranscriptPagination = (() => {
  const pageSize = 12;
  const nearStart = 144;
  const frameBudget = 5;

  function create(scroller, hasEarlier, addEarlier) {
    const loading = document.createElement('div');
    loading.className = 'transcript-history-loading';
    loading.setAttribute('role', 'status');
    loading.setAttribute('aria-label', 'Loading earlier messages');
    loading.hidden = true;
    const spinner = document.createElement('span');
    spinner.className = 'agent-state-mark running';
    spinner.setAttribute('aria-hidden', 'true');
    loading.append(spinner);
    scroller.prepend(loading);

    let frame;
    let lastScroll = scroller.scrollTop;
    let scrollCorrection = 0;
    function sync(top = scroller.scrollTop) { lastScroll = top; }

    function jumpToBottom() {
      // A programmatic scroll to the latest message should not request earlier pages.
      lastScroll = 0;
      scroller.scrollTop = Number.MAX_SAFE_INTEGER;
    }
    function cancel() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      loading.hidden = true;
      scrollCorrection = 0;
    }

    function insert(container, ...nodes) {
      const anchor = container.firstElementChild;
      const before = anchor?.getBoundingClientRect().top;
      container.prepend(...nodes);
      if (!anchor) return;
      const position = scroller.scrollTop + anchor.getBoundingClientRect().top - before + scrollCorrection;
      scroller.scrollTop = position;
      // Chromium rounds scrollTop. Carry the fraction across batches to prevent drift.
      scrollCorrection = position - scroller.scrollTop;
    }

    function load() {
      if (frame !== undefined || !hasEarlier()) return;
      loading.hidden = false;
      let left = pageSize;
      function batch() {
        if (!scroller.isConnected || !hasEarlier()) return cancel();
        // The work completed in a frame depends on how expensive its messages are to render.
        const count = addEarlier(Math.min(4, left), performance.now() + frameBudget);
        sync();
        left -= count;
        if (count && left && hasEarlier()) frame = requestAnimationFrame(batch);
        else cancel();
      }
      // Let the spinner paint before rendering the first batch.
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(batch); });
    }

    scroller.addEventListener('scroll', () => {
      const top = scroller.scrollTop;
      const approachingStart = top < lastScroll && top <= nearStart;
      lastScroll = top;
      if (approachingStart) load();
    }, { passive: true });
    // A short first page may fit the viewport and never dispatch a scroll event.
    scroller.addEventListener('wheel', event => {
      if (event.deltaY < 0 && !event.ctrlKey && scroller.scrollTop <= 1) load();
    }, { passive: true });
    scroller.addEventListener('keydown', event => {
      if (event.target === scroller && ['ArrowUp', 'PageUp', 'Home'].includes(event.key) && scroller.scrollTop <= 1) load();
    });
    return { sync, cancel, insert, jumpToBottom };
  }

  return { create, pageSize };
})();
