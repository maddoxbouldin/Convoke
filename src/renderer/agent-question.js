'use strict';

(() => {
  let nextId = 0;
  const submissions = new Map();

  function questionForLane(lane) {
    const run = lane?.runs?.at(-1);
    if (!run || run.inherited) return null;
    if (run.status === 'running' && run.pendingQuestion?.prompt) return { runId: run.id, question: run.pendingQuestion };
    if (run?.status !== 'waiting_for_input') return null;
    const message = lane.messages?.findLast(message => message.role === 'assistant' && message.runId === run.id);
    let question = message?.question;
    if (!question && message?.requiresInput && typeof message.text === 'string') {
      const text = message.text.trim();
      const prompt = (text.split(/\r?\n/).findLast(line => line.trim().endsWith('?')) ?? text.split(/\n\s*\n/).at(-1)).trim();
      if (prompt && prompt.length <= 1500 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(prompt)) question = { prompt };
    }
    return question?.prompt ? { runId: run.id, question } : null;
  }

  function unanswered(lane) {
    const entry = questionForLane(lane);
    return entry && !entry.question.answerPending ? entry : null;
  }

  function composerReply(lane, text) {
    const entry = text && unanswered(lane);
    if (entry) return { runId: entry.runId, questionId: entry.question.id };
  }

  function queueShortcut(event, lane) {
    if (event.key !== 'Enter' || !event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
        event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return;
    const entry = unanswered(lane);
    if (entry) return { runId: entry.runId, questionId: entry.question.id, queueOnly: true };
  }

  function button(label, className, type = 'button') {
    const node = document.createElement('button');
    node.type = type;
    node.className = className;
    node.textContent = label;
    return node;
  }

  function createComposer({ input, canOpen, canSubmit = () => true, getDictation = () => undefined,
    getAttachments = () => undefined, onChange, onStatusChange = onChange }) {
    const banner = document.createElement('div');
    const status = document.createElement('span');
    const cancel = button('Cancel', 'tool-button');
    const form = input.form;
    let active;

    banner.className = 'composer-answer-mode';
    banner.hidden = true;
    status.textContent = 'Answering a question';
    status.setAttribute('role', 'status');
    cancel.setAttribute('aria-label', 'Cancel answer');
    banner.append(status, cancel);
    input.before(banner);
    if (!input.id) input.id = 'agent-question-composer-' + ++nextId;

    function close(editor, focus = false) {
      if (!active || (editor && active.editor !== editor)) return;
      const { draft, selection, scroll, description } = active;
      getDictation()?.cancel();
      active.editor.button.setAttribute('aria-expanded', 'false');
      active = undefined;
      input.value = draft;
      input.setSelectionRange(...selection);
      [input.scrollTop, input.scrollLeft] = scroll;
      if (description === null) input.removeAttribute('aria-describedby');
      else input.setAttribute('aria-describedby', description);
      banner.hidden = true;
      form.classList.remove('composer-answering');
      onChange();
      if (focus) input.focus({ preventScroll: true });
    }

    function open(editor, text = '') {
      if (active?.editor === editor) {
        input.focus({ preventScroll: true });
        return;
      }
      if (!canOpen()) return;
      close();
      const selection = [input.selectionStart, input.selectionEnd, input.selectionDirection];
      active = { editor, dictationId: ++nextId, draft: input.value, selection, scroll: [input.scrollTop, input.scrollLeft],
        description: input.getAttribute('aria-describedby') };
      editor.button.setAttribute('aria-expanded', 'true');
      input.setAttribute('aria-describedby', editor.promptId);
      form.classList.add('composer-answering');
      banner.hidden = false;
      input.value = text;
      input.setSelectionRange(text.length, text.length);
      onChange();
      input.focus({ preventScroll: true });
    }

    function cancelAnswer() {
      if (!active) return;
      const { editor } = active;
      editor.discard();
      close(undefined, true);
      getAttachments()?.discard(editor);
    }

    async function submit() {
      const answer = active;
      const voice = getDictation();
      if (!answer || answer.transcribing || !canSubmit() || voice?.state === 'requesting') return;
      if (voice?.busy) {
        answer.transcribing = true;
        onStatusChange();
        try { await voice.finish(); }
        catch { return; } // The dictation controller displays capture errors.
        finally {
          answer.transcribing = false;
          if (active === answer) onStatusChange();
        }
      }
      if (active !== answer || !canSubmit() || !input.value.trim()) return;
      const controller = getAttachments();
      const attachments = controller?.visible() ?? [];
      const finish = controller?.beginSend(attachments.map(file => file.id));
      let sent;
      try { sent = await answer.editor.submit(input.value, input, attachments); }
      finally {
        finish?.(sent);
        onStatusChange();
      }
    }

    cancel.addEventListener('click', cancelAnswer);
    return {
      input,
      get active() { return Boolean(active); },
      get attachmentKey() { return active?.editor; },
      get dictationId() { return active?.dictationId; },
      get transcribing() { return active?.transcribing === true; },
      open,
      close,
      dispose(editor) {
        close(editor);
        getAttachments()?.discard(editor);
      },
      submit,
      handleKey(event, matchesSend) {
        if (!active) return false;
        if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return true;
        if (event.key === 'Escape') {
          event.preventDefault();
          cancelAnswer();
        } else if (matchesSend(event)) {
          event.preventDefault();
          void submit();
        }
        return true;
      },
    };
  }

  function selects(node) {
    const selection = window.getSelection?.();
    return Boolean(selection && !selection.isCollapsed && selection.containsNode(node, true));
  }

  function view(question, asker, key, composer, host, markup) {
    const section = document.createElement('section');
    const attribution = document.createElement('span');
    const prompt = document.createElement(markup ? 'div' : 'p');
    const choices = document.createElement('div');
    const form = composer ? null : document.createElement('form');
    const input = composer?.input ?? document.createElement('textarea');
    const status = document.createElement('div');
    const other = button(question.options?.length ? 'Other' : 'Answer', 'outline-button');
    const send = button('Send', 'primary-button', 'submit');
    const id = ++nextId;
    let answer;
    let onError;
    let submitted = false;
    let answerPending = false;
    let retryText = '';

    section.className = 'agent-question';
    section.tabIndex = -1;
    section.setAttribute('aria-labelledby', 'agent-question-prompt-' + id);
    attribution.className = 'agent-question-attribution';
    attribution.textContent = asker ? 'From ' + asker : '';
    prompt.className = 'agent-question-prompt';
    prompt.id = 'agent-question-prompt-' + id;
    if (markup) prompt.append(markup);
    else prompt.textContent = question.prompt;
    choices.className = 'agent-question-choices';
    if (form) {
      form.className = 'agent-question-custom';
      form.id = 'agent-question-custom-' + id;
      input.rows = 2;
      input.placeholder = 'Type your answer';
      input.setAttribute('aria-label', 'Custom answer');
    }
    other.setAttribute('aria-controls', form?.id ?? input.id);
    other.setAttribute('aria-expanded', 'false');
    status.className = 'agent-question-status';
    status.setAttribute('role', 'status');

    const options = (question.options ?? []).map((text, index) => {
      const recommended = index === question.recommended;
      const option = button(text, recommended ? 'primary-button' : 'outline-button');
      if (recommended) option.setAttribute('aria-description', 'Recommended');
      option.addEventListener('click', event => {
        // Dragging across an answer highlights it for copying. Don't send it as well.
        if (event?.detail && selects(option)) return;
        void submit(text, option);
      });
      return option;
    });
    if (form) form.hidden = options.length > 0;
    const editor = { button: other, promptId: prompt.id, submit, discard() { retryText = ''; } };

    function refresh() {
      const pending = submissions.has(key);
      const locked = pending || submitted || answerPending;
      for (const control of options) control.disabled = locked;
      other.disabled = locked;
      if (form) {
        input.disabled = locked;
        send.disabled = locked || !input.value.trim();
      }
      if (host.firstElementChild === section) host.hidden = Boolean(composer && locked);
      if (locked) composer?.close(editor);
      const label = answerPending ? 'Answer queued…' : pending ? 'Sending answer…' : '';
      if (status.textContent !== label) status.textContent = label;
      status.hidden = !label;
    }

    async function submit(value, focusTarget, attachments = []) {
      const text = value.trim();
      if (submissions.has(key) || submitted || answerPending || !text) return;
      if (composer && focusTarget === input) retryText = value;
      const focused = document.activeElement === focusTarget || (composer && document.activeElement?.form === input.form);
      const pendingViews = new Set([refresh]);
      submissions.set(key, pendingViews);
      refresh();
      if (composer && focused) input.focus({ preventScroll: true });
      try {
        await answer(text, attachments);
        retryText = '';
        submitted = true;
      } catch (error) {
        onError(error);
      } finally {
        submissions.delete(key);
        for (const repaint of pendingViews) repaint();
        if (!submitted && !answerPending && focusTarget.isConnected && document.activeElement === document.body) focusTarget.focus();
      }
      return submitted;
    }

    other.addEventListener('click', () => {
      if (submissions.has(key) || submitted || answerPending) return;
      if (composer) composer.open(editor, retryText);
      else {
        form.hidden = !form.hidden;
        other.setAttribute('aria-expanded', String(!form.hidden));
        if (!form.hidden) input.focus();
      }
    });
    if (form) {
      input.addEventListener('input', refresh);
      form.addEventListener('submit', event => {
        event.preventDefault();
        void submit(input.value, input);
      });
      form.append(input, send);
    }

    if (options.length || composer) choices.append(...options, other);
    section.append(...(asker ? [attribution] : []), prompt, ...(choices.childElementCount ? [choices] : []), ...(form ? [form] : []), status);
    return {
      section,
      dispose() {
        submissions.get(key)?.delete(refresh);
        composer?.dispose(editor);
      },
      update(question, onAnswer, reportError) {
        answer = onAnswer;
        onError = reportError;
        if (answerPending && !question.answerPending) submitted = false;
        answerPending = question.answerPending === true;
        submissions.get(key)?.add(refresh);
        refresh();
      },
    };
  }

  function create(host, composer) {
    let current;
    return function update({ id, lane, archived, describeAsker, onAnswer, onError, formatReplyMarkup }) {
      const entry = archived || !onAnswer ? null : composer ? unanswered(lane) : questionForLane(lane);
      if (!entry) {
        if (current) {
          current.dispose();
          host.replaceChildren();
        }
        current = undefined;
        host.hidden = true;
        return;
      }
      const { runId, question } = entry;
      const agentId = question.askedByAgentId ?? question.agentId ?? (lane.id && lane.id !== id ? lane.id : 'lead');
      const key = JSON.stringify([id, runId, question.id, agentId, question.prompt]);
      if (current?.key !== key) {
        current?.dispose();
        const markup = /\.(?:png|jpe?g|webp|gif)\b/i.test(question.prompt) &&
          formatReplyMarkup?.(question.prompt, { id, runId, agentId });
        current = { key, ...view(question, question.askedByAgentId && describeAsker?.(question.askedByAgentId), key, composer, host, markup) };
        host.replaceChildren(current.section);
      }
      current.update(question, (text, attachments) => onAnswer({ runId, questionId: question.id, text,
        ...(attachments.length ? { attachments } : {}) }), onError);
    };
  }

  if (typeof module === 'object' && module.exports) module.exports = { questionForLane, unanswered };
  else window.convokeAgentQuestion = { create, createComposer, composerReply, queueShortcut, questionForLane, unanswered };
})();
