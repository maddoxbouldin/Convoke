'use strict';

(() => {
  const transcriptSelector = '.conversation-inner, .agent-conversation-messages';
  const messageSelector = 'article.message:is(.user, .assistant)';
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'transcript-selection-action';
  action.textContent = 'Add to chat';
  action.hidden = true;
  document.body.append(action);

  let selecting = false;
  let adding = false;
  let frame;
  let current;
  let dismissed;

  function elementAt(boundary) {
    return boundary?.nodeType === Node.ELEMENT_NODE ? boundary : boundary?.parentElement;
  }

  function sameSelection(left, right) {
    return Boolean(left && right && left.anchorNode === right.anchorNode &&
      left.anchorOffset === right.anchorOffset && left.focusNode === right.focusNode &&
      left.focusOffset === right.focusOffset);
  }

  function selectedRange() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const anchor = elementAt(selection.anchorNode);
    const focus = elementAt(selection.focusNode);
    const transcript = anchor?.closest(messageSelector)?.closest(transcriptSelector);
    if (!transcript || focus?.closest(messageSelector)?.closest(transcriptSelector) !== transcript) return null;
    const pane = transcript.closest('.chat-pane');
    const scroll = transcript.closest('.conversation-scroll, .agent-conversation-scroll');
    const form = pane?.querySelector('form.composer');
    if (!scroll || !form?.getClientRects().length || !window.convokeAttachments?.canAddSelection?.(form)) return null;
    return {
      transcript, pane, scroll, form, range: selection.getRangeAt(0),
      anchorNode: selection.anchorNode, anchorOffset: selection.anchorOffset,
      focusNode: selection.focusNode, focusOffset: selection.focusOffset,
    };
  }

  function hasSelectedText(range) {
    const { startContainer, startOffset, endContainer, endOffset } = range;
    if (startContainer === endContainer && startContainer.nodeType === Node.TEXT_NODE) {
      return /\S/.test(startContainer.data.slice(startOffset, endOffset));
    }
    return startContainer.nodeType === Node.TEXT_NODE && /\S/.test(startContainer.data.slice(startOffset)) ||
      endContainer.nodeType === Node.TEXT_NODE && /\S/.test(endContainer.data.slice(0, endOffset)) ||
      /\S/.test(window.getSelection().toString());
  }

  function endpointRect(range, start) {
    const endpoint = range.cloneRange();
    endpoint.collapse(start);
    const rect = endpoint.getBoundingClientRect();
    return rect.height ? rect : elementAt(endpoint.startContainer)?.getBoundingClientRect();
  }

  function place({ pane, scroll, range }) {
    const scroller = scroll.getBoundingClientRect();
    const bounds = pane.getBoundingClientRect();
    const left = Math.max(8, scroller.left, bounds.left);
    const right = Math.min(window.innerWidth - 8, scroller.right, bounds.right);
    const top = Math.max(8, scroller.top, bounds.top);
    const bottom = Math.min(window.innerHeight - 8, scroller.bottom, bounds.bottom);
    // A selection can cover thousands of lines. Read only its two endpoints.
    const first = endpointRect(range, true);
    const last = endpointRect(range, false);
    if (!first || !last) return false;
    const selectionTop = Math.min(first.top, last.top);
    const selectionBottom = Math.max(first.bottom, last.bottom);
    if (selectionTop >= bottom || selectionBottom <= top) return false;
    action.hidden = false;
    const { width, height } = action.getBoundingClientRect();
    if (right - left < width || bottom - top < height) return false;
    const above = selectionTop - height - 6;
    const below = selectionBottom + 6;
    const preferred = above >= top ? above : below;
    const x = first.bottom > top && first.top < bottom ? first.left : left;
    action.style.left = Math.min(right - width, Math.max(left, x)) + 'px';
    action.style.top = Math.min(bottom - height, Math.max(top, preferred)) + 'px';
    return true;
  }

  function update() {
    frame = undefined;
    if (adding || selecting) return;
    const next = selectedRange();
    if (next) next.hasText = sameSelection(next, current) ? current.hasText : hasSelectedText(next.range);
    current = next;
    if (dismissed && !sameSelection(current, dismissed)) dismissed = null;
    action.hidden = !current?.hasText || sameSelection(current, dismissed) || !place(current);
  }

  function schedule() {
    if (adding || selecting) return;
    frame ??= requestAnimationFrame(update);
  }

  function dismiss() {
    dismissed = current;
    action.hidden = true;
  }

  action.addEventListener('mousedown', event => event.preventDefault());
  action.addEventListener('click', async () => {
    if (adding) return;
    const selection = selectedRange();
    const text = selection && window.getSelection().toString();
    if (!text || !/\S/.test(text)) {
      schedule();
      return;
    }
    adding = true;
    action.disabled = true;
    action.setAttribute('aria-busy', 'true');
    try {
      const added = await window.convokeAttachments.addSelection(selection.form, text);
      const active = document.activeElement;
      if (added && sameSelection(window.getSelection(), selection)) {
        dismissed = selection;
        if (active === document.body || active === action) {
          window.getSelection().removeAllRanges();
          selection.form.querySelector('textarea')?.focus({ preventScroll: true });
        }
      }
    } finally {
      adding = false;
      action.disabled = false;
      action.removeAttribute('aria-busy');
      schedule();
    }
  });

  document.addEventListener('selectionchange', event => {
    // The composer's caret changes bubble from the textarea. Only a document
    // selection can contain message text these actions apply to.
    if (event.target === document) schedule();
  });
  document.addEventListener('pointerdown', event => {
    if (event.target === action) return;
    selecting = event.button === 0 && Boolean(event.target.closest?.(transcriptSelector));
    if (!action.hidden) dismiss();
  }, true);
  function finishSelection() {
    if (!selecting) return;
    selecting = false;
    schedule();
  }
  document.addEventListener('pointerup', finishSelection, true);
  document.addEventListener('pointercancel', finishSelection, true);
  document.addEventListener('scroll', ({ target }) => {
    if (current && (target.contains?.(current.scroll) || current.scroll.contains(target))) schedule();
  }, { capture: true, passive: true });
  window.addEventListener('resize', () => { if (current) schedule(); });
  document.addEventListener('keydown', event => {
    if (action.hidden || event.defaultPrevented || document.querySelector('dialog[open]')) return;
    if (event.key === 'Escape') {
      dismiss();
      event.preventDefault();
    } else if (event.key === 'Tab' && !event.shiftKey && event.target !== action &&
        (event.target === document.body || current?.transcript.contains(event.target))) {
      action.focus({ preventScroll: true });
      event.preventDefault();
    }
  });
})();
