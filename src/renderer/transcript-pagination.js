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

    let tailObserver;
    function stopFollowing() {
      tailObserver?.disconnect();
      tailObserver = undefined;
    }

    function scrollToEnd() {
      // A programmatic scroll to the latest message should not request earlier pages.
      lastScroll = 0;
      scroller.scrollTop = Number.MAX_SAFE_INTEGER;
    }

    function jumpToBottom() {
      cancel();
      scrollToEnd();
      sync();
      // Sending replaces the pending row and resizes the sticky composer
      // independently. Follow both until the reader scrolls away.
      tailObserver = new ResizeObserver((_, observer) => {
        if (observer !== tailObserver) return;
        if (!scroller.isConnected) return stopFollowing();
        if (scroller.clientHeight) {
          scrollToEnd();
          sync();
        }
      });
      tailObserver.observe(scroller);
      for (const child of scroller.children) {
        if (child !== loading) tailObserver.observe(child, { box: 'border-box' });
      }
    }
    function cancel() {
      stopFollowing();
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      loading.hidden = true;
      scrollCorrection = 0;
    }

    // The composer queue hides while a message is being edited. Styles cannot
    // ask this cheaply with :has() on a long transcript, so note it here.
    function markEditing() {
      scroller.classList?.toggle?.('editing-message', Boolean(scroller.querySelector?.('.user-inline-editor')));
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

    function replace(container, nodes, { forceBottom = false } = {}) {
      const prior = [...container.children];
      const top = scroller.scrollTop;
      const following = forceBottom || tailObserver || scroller.scrollHeight - top - scroller.clientHeight <= 2;
      const wanted = new Set(nodes);
      let anchor;
      let anchorTop;
      if (!following) {
        const viewportTop = scroller.getBoundingClientRect().top;
        for (const row of prior) {
          const bounds = row.getBoundingClientRect();
          if (bounds.bottom <= viewportTop) continue;
          const { messageId, runId } = row.dataset;
          anchor = wanted.has(row) ? row : messageId && nodes.find(node => node.dataset.messageId === messageId);
          if (!anchor && runId && row.classList.contains('assistant')) {
            anchor = nodes.find(node => node.dataset.runId === runId && node.classList.contains('assistant'));
          }
          if (!anchor) continue;
          anchorTop = bounds.top;
          break;
        }
      }

      const removed = prior.filter(node => !wanted.has(node));
      const added = [];
      let cursor = container.firstElementChild;
      for (const node of nodes) {
        while (cursor && !wanted.has(cursor)) cursor = cursor.nextElementSibling;
        if (node === cursor) cursor = cursor.nextElementSibling;
        else {
          if (node.parentNode !== container) added.push(node);
          container.insertBefore(node, cursor);
        }
      }
      window.convokeReplyMedia?.reuse(removed, added);
      for (const node of removed) node.remove();
      markEditing();
      if (following) {
        scrollToEnd();
        if (tailObserver) sync();
      } else {
        scroller.scrollTop = anchor ? scroller.scrollTop + anchor.getBoundingClientRect().top - anchorTop : top;
        sync();
      }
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
      if (tailObserver && top < lastScroll && scroller.scrollHeight - top - scroller.clientHeight > 2) stopFollowing();
      const approachingStart = top < lastScroll && top <= nearStart;
      lastScroll = top;
      if (approachingStart) load();
    }, { passive: true });
    // A short first page may fit the viewport and never dispatch a scroll event.
    scroller.addEventListener('wheel', event => {
      if (event.deltaY < 0 && !event.ctrlKey) {
        stopFollowing();
        if (scroller.scrollTop <= 1) load();
      }
    }, { passive: true });
    scroller.addEventListener('keydown', event => {
      if (event.target === scroller && ['ArrowUp', 'PageUp', 'Home'].includes(event.key)) {
        stopFollowing();
        if (scroller.scrollTop <= 1) load();
      }
    });
    return { sync, cancel, insert, replace, jumpToBottom };
  }

  return { create, pageSize };
})();
