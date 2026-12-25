'use strict';

(() => {
  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS(svg.namespaceURI, 'use');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  function iconButton(label, name) {
    const button = element('button', 'icon-button composer-queue-icon');
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.append(icon(name));
    return button;
  }

  // Keep unsaved rows local to their conversation, even if a pane is recreated.
  const staging = new Map();
  function stage(key, id, text, attachmentCount, lane) {
    staging.set(id, { key, id, text, attachmentCount, saving: true, previousCount: lane?.messages?.length ?? 0 });
    return () => staging.delete(id);
  }

  function moveStagedMessages(from, to) {
    for (const entry of staging.values()) {
      if (entry.key === from) entry.key = to;
    }
  }

  function pendingIds(lane, optimistic) {
    const ids = new Set();
    for (const entry of lane?.queuedMessages ?? []) {
      const sender = window.convokeMessageActions.crossChatSender(entry.participant);
      if ((!lane.queuePaused && (entry.sending || !sender && entry.steerDeferred)) ||
          optimistic.get(entry.id)?.fromQueue) ids.add(entry.id);
    }
    return ids;
  }

  function visibleMessages(key, lane, pending) {
    const messages = lane?.queuedMessages?.filter(entry => !pending.has(entry.id)) ?? [];
    for (const entry of staging.values()) {
      if (entry.key !== key || pending.has(entry.id)) continue;
      const index = messages.findIndex(message => message.id === entry.id);
      if (index >= 0) messages[index] = { ...messages[index], saving: true };
      else {
        // A turn may finish and dispatch this follow-up before the send acknowledgment.
        const history = lane?.messages ?? [];
        let i = entry.previousCount;
        while (i < history.length && history[i].id !== entry.id) i++;
        if (i >= history.length) messages.push(entry);
      }
    }
    return messages;
  }

  function create({ onReorder, onResume, onRemove, onSteer, onEdit, onRetry, onError }) {
    const box = element('section', 'composer-queue');
    const notice = element('div', 'composer-queue-notice');
    const list = element('ul', 'composer-queue-list');
    const resume = element('button', 'tool-button composer-queue-resume', 'Continue previous work');
    const rows = new Map();
    const removing = new Set();
    let snapshot = { messages: [] };
    let resuming = false;
    let canSteer = false;
    let editingId;
    let paused;
    resume.type = 'button';
    resume.title = 'Continue with the saved messages in order';
    box.setAttribute('aria-label', 'Queued messages');
    list.setAttribute('role', 'list');
    const reason = element('span', 'composer-queue-reason');
    reason.setAttribute('role', 'status');
    notice.append(reason, resume);
    box.append(notice, list);
    box.hidden = true;

    let drag;
    let saving = false;

    function animateShift(item, delta) {
      if (!delta || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      item.getAnimations().forEach(animation => animation.cancel());
      item.animate([{ transform: 'translateY(' + delta + 'px)' }, { transform: 'none' }],
        { duration: 155, easing: 'ease-out' });
    }

    async function saveMove(item, target) {
      saving = true;
      try { await onReorder(item.dataset.messageId, target.dataset.messageId); }
      catch (error) { onError(error); }
      finally {
        saving = false;
        paint();
      }
    }

    function positionDrag() {
      const { item, y, grab } = drag;
      const bounds = list.getBoundingClientRect();
      const last = list.lastElementChild;
      const limit = last.offsetTop + last.offsetHeight - item.offsetHeight;
      const top = Math.max(0, Math.min(limit, y - bounds.top + list.scrollTop - grab));
      // Compare layout positions, independent of any in-flight animations.
      const up = top < item.offsetTop;
      while (true) {
        const sibling = up ? item.previousElementSibling : item.nextElementSibling;
        if (!sibling || rows.get(sibling.dataset.messageId).grip.disabled) break;
        const middle = sibling.offsetTop + sibling.offsetHeight / 2;
        if (up ? top >= middle : top + item.offsetHeight <= middle) break;
        const before = sibling.getBoundingClientRect().top;
        list.moveBefore(sibling, up ? item.nextElementSibling : item);
        animateShift(sibling, before - bounds.top - sibling.offsetTop + list.scrollTop);
      }
      item.style.transform = 'translateY(' + (top - item.offsetTop) + 'px)';
    }

    function trackDrag(now) {
      drag.frame = null;
      const { y } = drag;
      const bounds = list.getBoundingClientRect();
      const scroll = list.scrollTop;
      const step = Math.max(1, Math.min(40, (now - drag.lastFrame || 16) * .35));
      drag.lastFrame = now;
      if (y < bounds.top + 20) list.scrollTop -= step;
      else if (y > bounds.bottom - 20) list.scrollTop += step;
      positionDrag();
      if (list.scrollTop !== scroll) drag.frame = requestAnimationFrame(trackDrag);
    }

    function finishDrag(commit) {
      const { item, grip, pointer, frame, original } = drag;
      drag = null;
      cancelAnimationFrame(frame);
      if (grip.hasPointerCapture(pointer)) grip.releasePointerCapture(pointer);
      const before = item.getBoundingClientRect().top;
      item.classList.remove('is-dragging');
      item.style.transform = '';
      const target = original[Array.prototype.indexOf.call(list.children, item)];
      if (commit && target && target !== item) void saveMove(item, target);
      else paint();
      animateShift(item, before - item.getBoundingClientRect().top);
    }

    function bindGrip(grip, item) {
      grip.addEventListener('pointerdown', event => {
        if (saving || drag || event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        grip.focus({ preventScroll: true });
        grip.setPointerCapture(event.pointerId);
        drag = { item, grip, pointer: event.pointerId, y: event.clientY,
          grab: event.clientY - item.getBoundingClientRect().top, original: [...list.children] };
        item.getAnimations().forEach(animation => animation.cancel());
        item.classList.add('is-dragging');
      });
      grip.addEventListener('pointermove', event => {
        if (drag?.pointer !== event.pointerId) return;
        if (Math.abs(drag.y - event.clientY) >= 2) drag.moved = true;
        if (!drag.moved) return;
        drag.y = event.clientY;
        drag.frame ??= requestAnimationFrame(trackDrag);
      });
      for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        grip.addEventListener(type, event => {
          if (drag?.pointer !== event.pointerId) return;
          if (type === 'pointerup') {
            drag.y = event.clientY;
            positionDrag();
          }
          finishDrag(type === 'pointerup');
        });
      }
      grip.addEventListener('keydown', event => {
        if (drag && event.key === 'Escape') return finishDrag(false);
        if (drag || saving || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        const up = event.key === 'ArrowUp';
        const target = up ? item.previousElementSibling : item.nextElementSibling;
        if (!target || rows.get(target.dataset.messageId).grip.disabled) return;
        const delta = item.offsetTop - target.offsetTop;
        list.moveBefore(target, up ? item.nextElementSibling : item);
        animateShift(item, delta);
        animateShift(target, -delta);
        item.scrollIntoView({ block: 'nearest' });
        void saveMove(item, target);
      });
    }

    function focusComposer() {
      box.closest('.composer-area, .agent-composer-area')?.querySelector('.composer textarea')?.focus();
    }

    resume.addEventListener('click', async () => {
      if (resuming || !paused) return;
      resuming = true;
      resume.setAttribute('aria-disabled', 'true');
      try { await onResume(); }
      catch (error) { onError(error); }
      finally {
        resuming = false;
        resume.removeAttribute('aria-disabled');
      }
    });

    function updateRow(row) {
      const { message, label, author, status, send, steer, remove, more, menu, pending } = row;
      const attachmentCount = message.attachments?.length || message.attachmentCount || 0;
      const text = message.text || (attachmentCount > 1 ? `${attachmentCount} attachments` : 'Attachment');
      if (label.textContent !== text) label.textContent = label.title = text;
      const sender = window.convokeMessageActions.crossChatSender(message.participant);
      const attribution = sender ? 'From ' + sender : '';
      if (author.textContent !== attribution) author.textContent = author.title = attribution;
      author.hidden = !sender;
      steer.hidden = Boolean(sender);
      more.hidden = Boolean(sender);
      const manual = Boolean(sender && onRetry && (message.deliveryStatus === 'manual' || message.deliveryStatus === 'unconfirmed'));
      const editing = message.id === editingId || message.editing === true;
      const blocked = Boolean(message.saving || message.sending || editing || pending);
      row.grip.disabled = blocked || !onReorder || snapshot.messages.length < 2;
      row.grip.setAttribute('aria-label', 'Reorder message: ' + text.slice(0, 70));
      const statusText = message.saving ? 'Saving…' : editing ? 'Editing' : pending === 'send' ? 'Sending…'
        : sender ? (message.sending ? 'Steering…' : message.deliveryStatus === 'unconfirmed' ? 'Delivery unconfirmed' : 'Not delivered') : '';
      if (status.textContent !== statusText) status.textContent = statusText;
      status.hidden = !statusText;
      row.item.classList.toggle('is-saving', Boolean(message.saving));
      row.item.classList.toggle('is-editing', editing);
      row.item.classList.toggle('composer-queue-manual', manual);
      send.hidden = !manual;
      send.setAttribute('aria-disabled', String(blocked || !manual));
      const steerRestriction = (blocked || !onSteer || sender) ? 'Steering is unavailable for this message'
        : paused ? 'Continue previous work to steer'
        : !canSteer ? 'Steering requires an active turn' : '';
      steer.title = steerRestriction || 'Send as soon as the model can accept this message';
      steer.setAttribute('aria-description', steer.title);
      steer.setAttribute('aria-disabled', String(Boolean(steerRestriction)));
      remove.title = sender ? 'Dismiss undelivered message' : 'Delete queued message';
      remove.setAttribute('aria-label', remove.title);
      remove.setAttribute('aria-disabled', String(blocked));
      more.setAttribute('aria-disabled', String(blocked || !onEdit || Boolean(sender)));
      if ((blocked || sender) && menu.matches(':popover-open')) menu.hidePopover();
    }

    function createRow(message) {
      const item = element('li', 'composer-queue-item');
      item.dataset.messageId = message.id;
      const label = element('span', 'composer-queue-text');
      const author = element('span', 'composer-queue-author');
      const status = element('span', 'composer-queue-status');
      const preview = element('div', 'composer-queue-preview');
      const description = element('div', 'composer-queue-description');
      const actions = element('div', 'composer-queue-actions');
      const send = element('button', 'tool-button composer-queue-send', 'Send');
      const steer = element('button', 'tool-button composer-queue-steer', 'Steer');
      const remove = iconButton('Delete queued message', 'trash');
      const more = iconButton('More queued message actions', 'ellipsis');
      const menu = element('div', 'popover composer-queue-popover');
      const edit = element('button', 'menu-choice');
      description.append(author, label, send);
      const grip = element('button', 'composer-queue-grip');
      grip.type = 'button';
      grip.title = 'Drag to reorder or use the up and down arrow keys';
      grip.append(icon('ellipsis'));
      bindGrip(grip, item);
      preview.append(grip, description);
      status.setAttribute('role', 'status');
      send.type = steer.type = edit.type = 'button';
      menu.setAttribute('popover', 'auto');
      edit.autofocus = true;
      edit.append(icon('pencil'), 'Edit message');
      menu.append(edit);
      more.popoverTargetElement = menu;
      more.addEventListener('click', event => {
        if (more.getAttribute('aria-disabled') === 'true') event.preventDefault();
      });
      menu.addEventListener('focusout', event => {
        const nextFocus = event.relatedTarget;
        if (nextFocus && nextFocus !== more && !menu.contains(nextFocus) && menu.matches(':popover-open')) menu.hidePopover();
      });
      actions.append(steer, remove, more, menu);
      item.append(preview, status, actions);
      const row = { message, item, grip, label, author, status, send, steer, remove, more, menu, pending: null };

      function canAct(button) {
        return rows.get(row.message.id) === row && button.getAttribute('aria-disabled') !== 'true';
      }

      function action(button, kind, run, trigger = button) {
        button.addEventListener('click', async () => {
          if (!canAct(trigger)) return;
          row.pending = kind;
          updateRow(row);
          try { await run(row.message); }
          catch (error) { onError(error); }
          finally {
            row.pending = null;
            updateRow(row);
          }
        });
      }
      action(send, 'send', entry => onRetry(entry.id));
      action(steer, 'steer', entry => onSteer(entry.id));
      action(edit, 'edit', onEdit, more);
      remove.addEventListener('click', async () => {
        if (!canAct(remove)) return;
        const id = row.message.id;
        removing.add(id);
        paint();
        try {
          await onRemove(id);
          snapshot.messages = snapshot.messages.filter(message => message.id !== id);
        } catch (error) {
          onError(error);
        } finally {
          removing.delete(id);
          paint();
        }
      });
      return row;
    }

    function render(messages = [], queuePaused, fallback, options = {}) {
      ({ canSteer = false, editingId } = options);
      snapshot = { messages, queuePaused, fallback };
      paint();
    }

    function paint() {
      const { queuePaused, fallback } = snapshot;
      const messages = removing.size ? snapshot.messages.filter(message => !removing.has(message.id)) : snapshot.messages;
      paused = queuePaused && messages.some(message => !window.convokeMessageActions.crossChatSender(message.participant)) ? queuePaused : undefined;
      const focused = document.activeElement;
      const detail = messages.length ? paused || fallback || '' : '';
      const noticeText = paused && detail ? `Queue paused${typeof paused === 'string' ? `. ${paused}` : ''}` : detail;
      notice.hidden = !noticeText;
      if (reason.textContent !== noticeText) reason.textContent = noticeText;
      resume.hidden = !paused;

      if (drag && (messages.length !== drag.original.length || messages.some((message, i) =>
        message.id !== drag.original[i].dataset.messageId || message.sending || message.editing || message.id === editingId))) {
        return finishDrag(false);
      }
      const ids = new Set(messages.map(message => message.id));
      let removedFocus = false;
      for (const [id, row] of rows) {
        if (ids.has(id)) continue;
        removedFocus ||= row.item.contains(focused);
        row.item.remove();
        rows.delete(id);
      }
      messages.forEach((message, index) => {
        let row = rows.get(message.id);
        if (!row) {
          row = createRow(message);
          rows.set(message.id, row);
        }
        row.message = message;
        updateRow(row);
        const next = list.children[index] || null;
        if (next === row.item || drag) return;
        if (row.item.parentNode) list.moveBefore(row.item, next);
        else list.insertBefore(row.item, next);
      });
      box.hidden = !messages.length;
      if (removedFocus || (focused === resume && (!paused || box.hidden))) {
        const nextAction = list.querySelector('button[aria-disabled="false"]:not([hidden])');
        if (nextAction) nextAction.focus();
        else focusComposer();
      }
    }

    return { box, render };
  }

  function timelineSteers(lane, optimistic = [], conversationId = lane?.id, agentId = 'lead') {
    const byRun = new Map();
    const seen = new Set();
    const queued = new Set();
    const pending = new Map();
    for (const message of lane?.messages ?? []) {
      seen.add(message.id);
      const runId = message.runId ?? message.sourceRunId;
      if (message.followUpMode !== 'steer' || !runId) continue;
      const rows = byRun.get(runId) ?? [];
      rows.push(message.steeredAt ? { ...message, createdAt: message.steeredAt } : message);
      byRun.set(runId, rows);
    }
    for (const entry of lane?.queuedMessages ?? []) {
      queued.add(entry.id);
      const sender = window.convokeMessageActions.crossChatSender(entry.participant);
      if (!lane.queuePaused && (entry.sending || !sender && entry.steerDeferred) && !seen.has(entry.id)) {
        pending.set(entry.id, conversationId && !entry.steerSubmitted ? { ...entry,
          cancelTarget: { id: conversationId, agentId, messageId: entry.id, cancelSteer: true },
        } : entry);
      }
    }
    for (const entry of optimistic) {
      if (seen.has(entry.id) || queued.has(entry.id) && !entry.fromQueue) continue;
      if (!pending.has(entry.id)) pending.set(entry.id, entry);
    }
    return { byRun, pending };
  }

  // Only move a pending bubble into the live timeline once its dispatch
  // boundary exists. A queued message's creation time can be minutes earlier.
  function anchorPendingSteers(run, byRun, pending) {
    if (!pending.size || run?.status !== 'running') return pending;
    const tail = new Map(pending);
    const events = run.events ?? [];
    for (let i = events.length - 1; i >= 0 && tail.size; i--) {
      const event = events[i];
      if (event.type !== 'user_steer_pending') continue;
      const entry = tail.get(event.messageId);
      if (!entry || entry.steerDeferred) continue;
      const rows = byRun.get(run.id) ?? [];
      rows.push({ ...entry, createdAt: event.at, deliveryStatus: entry.steerSubmitted ? 'Awaiting confirmation…' : 'Steering…' });
      byRun.set(run.id, rows);
      tail.delete(entry.id);
    }
    return tail;
  }

  function steeringMessage(entry, key) {
    const count = entry.attachmentCount ?? 0;
    const attachments = entry.attachments;
    const text = entry.text || (!attachments?.length && count ? (count === 1 ? '1 attachment' : count + ' attachments') : '');
    const message = window.convokeMessageActions.user({
      message: { ...entry, text }, key, deliveryStatus: entry.steerDeferred ? 'Queued for next turn' :
        entry.steerSubmitted ? 'Awaiting confirmation…' : 'Steering…',
    });
    message.classList.add('response-steer-message');
    return message;
  }

  function enqueueComposerSend(group, entry, dispatch) {
    group.entries.set(entry.id, entry);
    const operation = (group.tail ?? Promise.resolve()).then(dispatch).finally(() => group.entries.delete(entry.id));
    group.tail = operation.catch(() => {});
    return operation;
  }

  const noPendingMessages = Object.freeze([]);
  function pendingComposerMessages(lane, group) {
    if (!group?.entries.size) return noPendingMessages;
    const pending = [];
    const messages = lane?.messages ?? noPendingMessages;
    for (const entry of group.entries.values()) {
      if (!entry.deliveryStatus || lane?.queuedMessages?.some(message => message.id === entry.id)) continue;
      // A fresh client message can only appear after the last message seen at submit.
      let index = messages.length - 1;
      while (index >= 0 && messages[index].id !== entry.after && messages[index].id !== entry.id) index--;
      if (messages[index]?.id !== entry.id) pending.push(entry);
    }
    return pending;
  }

  window.convokeFollowUpQueue = {
    create, stage, moveStagedMessages, pendingIds, visibleMessages, timelineSteers, anchorPendingSteers, steeringMessage,
    enqueueComposerSend, pendingComposerMessages,
  };
})();
