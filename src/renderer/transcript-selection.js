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

  function selectedText() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const anchor = elementAt(selection.anchorNode);
    const focus = elementAt(selection.focusNode);
    const transcript = anchor?.closest(messageSelector)?.closest(transcriptSelector);
    if (!transcript || focus?.closest(messageSelector)?.closest(transcriptSelector) !== transcript) return null;
    const form = transcript.closest('.chat-pane')?.querySelector('form.composer');
    const text = selection.toString();
    if (!text.trim() || !form?.getClientRects().length || !window.convokeAttachments?.canAddSelection?.(form)) return null;
    return {
      transcript, form, text, range: selection.getRangeAt(0),
      anchorNode: selection.anchorNode, anchorOffset: selection.anchorOffset,
      focusNode: selection.focusNode, focusOffset: selection.focusOffset,
    };
  }

  function place({ transcript, range }) {
    const scroll = transcript.closest('.conversation-scroll, .agent-conversation-scroll');
    const pane = transcript.closest('.chat-pane');
    if (!scroll || !pane) return false;
    const scroller = scroll.getBoundingClientRect();
    const bounds = pane.getBoundingClientRect();
    const left = Math.max(8, scroller.left, bounds.left);
    const right = Math.min(window.innerWidth - 8, scroller.right, bounds.right);
    const top = Math.max(8, scroller.top, bounds.top);
    const bottom = Math.min(window.innerHeight - 8, scroller.bottom, bounds.bottom);
    const lines = Array.from(range.getClientRects()).filter(rect => rect.width && rect.height &&
      rect.right > left && rect.left < right && rect.bottom > top && rect.top < bottom);
    if (!lines.length) return false;
    action.hidden = false;
    const { width, height } = action.getBoundingClientRect();
    if (right - left < width || bottom - top < height) return false;
    const above = lines[0].top - height - 6;
    const below = lines.at(-1).bottom + 6;
    const preferred = above >= top ? above : below;
    action.style.left = Math.min(right - width, Math.max(left, lines[0].left)) + 'px';
    action.style.top = Math.min(bottom - height, Math.max(top, preferred)) + 'px';
    return true;
  }

  function update() {
    frame = undefined;
    if (adding) return;
    current = selectedText();
    if (dismissed && !sameSelection(current, dismissed)) dismissed = null;
    action.hidden = !current || selecting || sameSelection(current, dismissed) || !place(current);
  }

  function schedule() {
    frame ??= requestAnimationFrame(update);
  }

  function dismiss() {
    dismissed = current;
    action.hidden = true;
  }

  action.addEventListener('mousedown', event => event.preventDefault());
  action.addEventListener('click', async () => {
    if (adding) return;
    const selection = selectedText();
    if (!selection) {
      schedule();
      return;
    }
    adding = true;
    action.disabled = true;
    action.setAttribute('aria-busy', 'true');
    try {
      const added = await window.convokeAttachments.addSelection(selection.form, selection.text);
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

  document.addEventListener('selectionchange', schedule);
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
  document.addEventListener('scroll', () => { if (current) schedule(); }, { capture: true, passive: true });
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
