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

  function create({ onResume, onRemove, onSteer, onEdit, onRetry, onError }) {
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
      const attachmentCount = message.attachments?.length || 0;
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
      const blocked = Boolean(message.sending || editing || pending);
      const statusText = editing ? 'Editing' : pending === 'send' ? 'Sending…'
        : sender ? (message.sending ? 'Steering…' : message.deliveryStatus === 'unconfirmed' ? 'Delivery unconfirmed' : 'Not delivered') : '';
      if (status.textContent !== statusText) status.textContent = statusText;
      status.hidden = !statusText;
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
      preview.append(icon('chat'), description);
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
      const row = { message, item, label, author, status, send, steer, remove, more, menu, pending: null };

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
        if (next === row.item) return;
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

  function timelineSteers(lane, optimistic = []) {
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
      if (!lane.queuePaused && (entry.sending || !sender && entry.steerDeferred) && !seen.has(entry.id)) pending.set(entry.id, entry);
    }
    for (const entry of optimistic) {
      if (seen.has(entry.id) || queued.has(entry.id) && !entry.fromQueue) continue;
      if (!pending.has(entry.id)) pending.set(entry.id, entry);
    }
    return { byRun, pending };
  }

  function steeringMessage(entry, key) {
    const count = entry.attachmentCount ?? 0;
    const attachments = entry.attachments;
    const text = entry.text || (!attachments?.length && count ? (count === 1 ? '1 attachment' : count + ' attachments') : '');
    const message = window.convokeMessageActions.user({
      message: { ...entry, text }, key, deliveryStatus: entry.steerDeferred ? 'Queued for next turn' : 'Steering…',
    });
    message.classList.add('response-steer-message');
    return message;
  }

  window.convokeFollowUpQueue = { create, timelineSteers, steeringMessage };
})();
