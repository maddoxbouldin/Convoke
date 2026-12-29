'use strict';

window.convokeMessageActions = (() => {
  const editors = new Map();
  const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', hour12: true });
  const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
  const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' });
  const absoluteDateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'long' });
  const locale = new Intl.Locale(clock.resolvedOptions().locale);
  const firstWeekday = (locale.getWeekInfo?.().firstDay ?? locale.weekInfo?.firstDay ?? 1) % 7;
  let readingKey = null;
  let speechRevision = 0;

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
  }

  function icon(id) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-' + id);
    svg.append(use);
    return svg;
  }

  function action(label, glyph, className) {
    const button = node('button', className);
    button.type = 'button';
    setAction(button, label, glyph);
    return button;
  }

  function setAction(button, label, glyph) {
    button.title = label;
    button.setAttribute('aria-label', label);
    button.replaceChildren(icon(glyph));
  }

  function timestamp(createdAt) {
    if (createdAt == null || createdAt === '') return null;
    const date = new Date(createdAt);
    if (Number.isNaN(date.valueOf())) return null;
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth();
    const day = now.getDate();
    const startOfToday = new Date(year, month, day);
    const startOfTomorrow = new Date(year, month, day + 1);
    const dayOfWeek = (now.getDay() - firstWeekday + 7) % 7;
    const startOfWeek = new Date(year, month, day - dayOfWeek);
    const startOfNextWeek = new Date(year, month, day - dayOfWeek + 7);
    const clockTime = clock.format(date);
    const dateLabel = date >= startOfToday && date < startOfTomorrow ? '' :
      (date >= startOfWeek && date < startOfNextWeek ? weekday : fullDate).format(date);
    const time = node('time', 'message-timestamp', dateLabel ? `${dateLabel} at ${clockTime}` : clockTime);
    time.dateTime = date.toISOString();
    time.title = absoluteDateTime.format(date);
    return time;
  }

  function confirmFork() {
    if (document.getElementById('fork-confirm-dialog')) return Promise.resolve(false);
    const dialog = node('dialog', 'fork-confirm-dialog');
    dialog.id = 'fork-confirm-dialog';
    dialog.setAttribute('aria-labelledby', 'fork-confirm-title');
    dialog.setAttribute('aria-describedby', 'fork-confirm-description');
    const content = node('div', 'dialog-form');
    const title = node('h2', '', 'Fork conversation?');
    title.id = 'fork-confirm-title';
    const description = node('p', 'fork-confirm-description', 'Start a new chat from this reply.');
    description.id = 'fork-confirm-description';
    const controls = node('div', 'dialog-actions');
    const cancel = node('button', 'outline-button', 'Cancel');
    cancel.type = 'button';
    cancel.autofocus = true;
    const confirm = node('button', 'primary-button', 'Fork chat');
    confirm.type = 'button';
    controls.append(cancel, confirm);
    content.append(title, description, controls);
    dialog.append(content);
    document.body.append(dialog);
    return new Promise(resolve => {
      const finish = confirmed => {
        dialog.close();
        dialog.remove();
        resolve(confirmed);
      };
      cancel.addEventListener('click', () => finish(false));
      confirm.addEventListener('click', () => finish(true));
      dialog.addEventListener('cancel', event => {
        event.preventDefault();
        finish(false);
      });
      dialog.showModal();
    });
  }

  function errorText(error) {
    return String(error?.message || error || 'The action could not be completed.')
      .replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
  }

  function synchronizeReader(button) {
    const active = readingKey !== null && readingKey === button.dataset.readKey;
    button.setAttribute('aria-pressed', String(active));
    setAction(button, active ? 'Stop reading' : 'Read aloud', active ? 'stop' : 'speaker');
  }

  function refreshReaders() {
    for (const button of document.querySelectorAll('.assistant-action-read')) synchronizeReader(button);
  }

  async function toggleRead(key, text) {
    const api = window.convoke;
    if (!api?.readAloud || !api.stopReadAloud) return;
    const previous = readingKey;
    const stopOnly = previous === key;
    const revision = ++speechRevision;
    readingKey = stopOnly ? null : key;
    refreshReaders();
    try {
      if (previous !== null) await api.stopReadAloud();
      if (stopOnly || revision !== speechRevision) return;
      await api.readAloud({ text });
    } finally {
      if (revision === speechRevision) {
        readingKey = null;
        refreshReaders();
      }
    }
  }

  async function copyText(text) {
    if (window.convoke?.copyText) await window.convoke.copyText({ text });
    else await navigator.clipboard.writeText(text);
  }

  function copyButton(text, onCopy, showError) {
    const copy = action('Copy', 'copy', 'message-action-button');
    let reset;
    copy.addEventListener('click', async () => {
      showError(null);
      try {
        await onCopy(text);
        setAction(copy, 'Copied', 'check');
        clearTimeout(reset);
        reset = window.setTimeout(() => setAction(copy, 'Copy', 'copy'), 1200);
      } catch (error) {
        showError(error);
      }
    });
    return copy;
  }

  function assistant({ text, key, createdAt, onCopy = copyText, onFork }) {
    const panel = node('div', 'assistant-message-actions');
    panel.dataset.replyKey = String(key);
    const toolbar = node('div', 'assistant-message-toolbar');
    toolbar.setAttribute('role', 'group');
    toolbar.setAttribute('aria-label', 'Reply actions');
    const status = node('div', 'message-action-error');
    status.setAttribute('role', 'status');
    status.hidden = true;
    const showError = error => {
      status.hidden = !error;
      status.textContent = error ? errorText(error) : '';
    };

    const copy = copyButton(text, onCopy, showError);

    const read = action('Read aloud', 'speaker', 'message-action-button assistant-action-read');
    read.dataset.readKey = String(key);
    read.disabled = !window.convoke?.readAloud || !window.convoke?.stopReadAloud;
    synchronizeReader(read);
    read.addEventListener('click', () => {
      showError(null);
      void toggleRead(read.dataset.readKey, text).catch(showError);
    });

    const fork = action('Fork', 'fork', 'message-action-button assistant-action-fork');
    fork.disabled = !onFork;
    fork.addEventListener('click', async () => {
      showError(null);
      fork.disabled = true;
      let confirmed = false;
      try {
        confirmed = await confirmFork();
        if (confirmed) await onFork();
      } catch (error) {
        showError(error);
      } finally {
        fork.disabled = false;
        if (!confirmed) {
          const current = panel.isConnected ? panel : [...document.querySelectorAll('.assistant-message-actions')]
            .find(reply => reply.dataset.replyKey === panel.dataset.replyKey);
          current?.querySelector('.assistant-action-fork')?.focus({ preventScroll: true });
        }
      }
    });
    const time = timestamp(createdAt);
    if (time) toolbar.append(time);
    toolbar.append(copy, read, fork);
    panel.append(toolbar, status);
    return panel;
  }

  function versionNavigator(message, onSelectVersion, showError) {
    const { version, versionCount, versionGroupId } = message;
    if (!onSelectVersion || versionCount < 2 || !Number.isSafeInteger(version) || !versionGroupId) return null;
    const group = node('div', 'message-version-nav');
    const label = `Message version ${version} of ${versionCount}`;
    group.dataset.versionGroup = versionGroupId;
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', label);
    const previous = action('Previous version', 'chevron-right', 'message-version-button message-version-previous');
    const next = action('Next version', 'chevron-right', 'message-version-button message-version-next');
    previous.hidden = version <= 1;
    next.hidden = version >= versionCount;
    const count = node('span', 'message-version-count', version);
    count.title = label;
    group.append(previous, count, next);

    async function select(target, direction) {
      const transcript = group.closest('.conversation-inner, .agent-conversation-messages');
      const scroll = transcript?.closest('.conversation-scroll, .agent-conversation-scroll');
      const top = group.getBoundingClientRect().top;
      const focused = group.contains(document.activeElement);
      previous.disabled = next.disabled = true;
      showError(null);
      try {
        await onSelectVersion(target);
        const replacement = transcript?.querySelector(`.message-version-nav[data-version-group="${CSS.escape(versionGroupId)}"]`);
        if (!replacement || replacement === group || !replacement.isConnected) return;
        if (scroll) scroll.scrollTop += replacement.getBoundingClientRect().top - top;
        if (focused && document.activeElement === document.body) {
          const button = replacement.querySelector(`.message-version-${direction}:not([hidden])`) ??
            replacement.querySelector('button:not([hidden])');
          button?.focus({ preventScroll: true });
        }
      } catch (error) {
        showError(error);
      } finally {
        previous.disabled = next.disabled = false;
      }
    }

    previous.addEventListener('click', () => { void select(version - 1, 'previous'); });
    next.addEventListener('click', () => { void select(version + 1, 'next'); });
    return group;
  }

  function crossChatSender(participant) {
    return participant?.id === 'convoke-agent' ? participant.name || 'another Convoke chat' : '';
  }

  function messageLine(message, { onEdit, onSelectVersion, deliveryStatus, makeChatLink } = {}, form = null) {
    const line = node('div', 'user-message-line user-message-layout');
    const bubble = form ?? node('div', 'user-bubble', message.text);
    if (!form) window.convokeLinks?.fill(bubble, message.text,
      url => typeof viewExternal === 'function' ? viewExternal(url) : window.convoke.openExternal({ url }));
    if (message.attachments?.length) bubble.prepend(window.convokeAttachments.gallery(message.attachments));
    const content = node('div', 'user-message-content');
    const sender = crossChatSender(message.participant);
    if (sender) {
      const { conversationId, agentId, runId } = message.participant;
      const caption = 'From ' + sender;
      const author = makeChatLink?.({ id: conversationId, agentId, runId }, caption, 'Open source chat') ??
        node('span', '', caption);
      author.classList.add('room-message-author', 'cross-chat-author');
      content.append(author);
    } else if (message.participant?.name) {
      content.append(node('span', 'room-message-author', message.participant.name));
    }
    content.append(bubble);
    const controls = node('div', 'user-message-controls');
    const status = node('p', 'message-action-error');
    status.setAttribute('role', 'status');
    status.hidden = true;
    const showError = error => {
      status.hidden = !error;
      status.textContent = error ? errorText(error) : '';
    };
    if (deliveryStatus) {
      const delivery = node('span', 'message-delivery-status', deliveryStatus);
      delivery.setAttribute('role', 'status');
      controls.append(delivery);
      if (message.cancelTarget) {
        const cancel = node('button', 'message-cancel-steer', 'Cancel');
        cancel.type = 'button';
        cancel.title = 'Cancel steering and remove this unsent message';
        cancel.setAttribute('aria-label', cancel.title);
        cancel.addEventListener('click', async () => {
          cancel.disabled = true;
          try { await window.convoke.removeQueuedMessage(message.cancelTarget); }
          catch (error) { cancel.disabled = false; showError(error); }
        });
        controls.append(cancel);
      }
    } else {
      controls.setAttribute('role', 'group');
      controls.setAttribute('aria-label', 'Message actions');
      const time = timestamp(message.createdAt);
      if (time) controls.append(time);
      controls.append(copyButton(message.text, copyText, showError));
      const versions = !form && versionNavigator(message, onSelectVersion, showError);
      if (versions) controls.append(versions);
    }
    line.append(content);
    if (onEdit) {
      const edit = action(form ? 'Focus message editor' : 'Edit message', 'pencil', 'icon-button user-message-edit');
      if (form) edit.setAttribute('aria-pressed', 'true');
      edit.addEventListener('click', onEdit);
      line.append(edit);
    }
    line.append(controls, status);
    return line;
  }

  function closeEditor(editor, restore) {
    editors.delete(editor.key);
    editor.dictation?.cancel();
    editor.dictation?.dispose();
    if (!editor.article.isConnected) return;
    const line = messageLine(editor.message, { ...editor.actions,
      onEdit: () => editMessage(editor.article, editor.message, editor.key, editor.actions) });
    editor.article.replaceChildren(line);
    markEditing(editor.article);
    if (restore) line.querySelector('.user-message-edit')?.focus({ preventScroll: true });
  }

  function markEditing(article) {
    const scroll = article.closest?.('.conversation-scroll, .agent-conversation-scroll');
    scroll?.classList.toggle('editing-message', Boolean(scroll.querySelector('.user-inline-editor')));
  }

  function editMessage(article, message, key, actions) {
    const form = node('form', 'user-inline-editor');
    const input = node('textarea');
    input.rows = 2;
    input.value = message.text ?? '';
    input.setAttribute('aria-label', 'Edit message');
    const tools = node('div', 'user-inline-editor-actions');
    const cancel = node('button', 'outline-button', 'Cancel edit');
    cancel.type = 'button';
    const send = node('button', 'primary-button', 'Confirm');
    send.type = 'submit';
    const error = node('p', 'message-action-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    tools.append(cancel, send);
    form.append(input, error, tools);
    const line = messageLine(message, { makeChatLink: actions.makeChatLink, onEdit: () => input.focus({ preventScroll: true }) }, form);
    const editor = { key, line, input, message, article, actions, pending: false };
    editors.set(key, editor);
    article.replaceChildren(line);
    markEditing(article);
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);

    const sync = () => {
      const text = input.value.trim();
      send.disabled = editor.pending || editor.dictation?.state === 'requesting' || (!text && !editor.message.attachments?.length && !editor.dictation?.busy);
      cancel.disabled = editor.pending;
      send.textContent = editor.pending ? 'Sending…' : 'Confirm';
      input.readOnly = editor.pending;
      if (mic) mic.disabled = editor.pending || editor.dictation?.state === 'transcribing';
    };
    const mic = actions.dictationKey && window.convokeDictation ? node('button', 'dictation-button') : null;
    if (mic) {
      tools.prepend(mic);
      editor.dictation = window.convokeDictation.attach({ key: actions.dictationKey, input, button: mic,
        onState(state) {
          if (state === 'requesting') error.hidden = true;
          sync();
        },
        onError(failure) {
          error.textContent = errorText(failure);
          error.hidden = false;
        },
      });
    }
    cancel.addEventListener('click', () => closeEditor(editor, true));
    input.addEventListener('input', sync);
    input.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        if (editor.pending) return;
        event.stopPropagation();
        event.preventDefault();
        closeEditor(editor, true);
      }
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      event.stopPropagation();
      if (send.disabled) return;
      editor.pending = true;
      error.hidden = true;
      sync();
      try {
        if (editor.dictation?.busy) {
          try { await editor.dictation.finish(); }
          catch { return; } // Dictation reports errors in the editor.
        }
        const text = input.value.trim();
        if (!text && !editor.message.attachments?.length) return;
        const result = await editor.actions.onEdit(text);
        if (result !== false) closeEditor(editor, false);
      } catch (failure) {
        error.textContent = errorText(failure);
        error.hidden = false;
      } finally {
        editor.pending = false;
        sync();
      }
    });
    sync();
  }

  function reuseEditor(article, message, actions, editor) {
    const focused = editor.line.contains(document.activeElement) ? document.activeElement : null;
    const selection = focused === editor.input ? [editor.input.selectionStart, editor.input.selectionEnd, editor.input.selectionDirection] : null;
    editor.article = article;
    editor.message = message;
    editor.actions = actions;
    article.append(editor.line);
    if (focused) queueMicrotask(() => {
      if (!article.isConnected || document.activeElement !== document.body) return;
      focused.focus({ preventScroll: true });
      if (selection) editor.input.setSelectionRange(...selection);
    });
  }

  function user({ message, key, onEdit, onSelectVersion, deliveryStatus, makeChatLink, dictationKey }) {
    const article = node('article', 'message user');
    const sender = crossChatSender(message.participant);
    article.setAttribute('aria-label', sender ? 'Message from ' + sender : 'Your message');
    if (message.id) article.dataset.messageId = message.id;
    if (message.runId) article.dataset.runId = message.runId;
    const editor = editors.get(key);
    const actions = { onEdit, onSelectVersion, deliveryStatus, makeChatLink, dictationKey };
    if (editor && onEdit) reuseEditor(article, message, actions, editor);
    else article.append(messageLine(message, { ...actions, onEdit: onEdit ? () => editMessage(article, message, key, actions) : null }));
    return article;
  }

  return { assistant, user, timestamp, confirmFork, crossChatSender };
})();
