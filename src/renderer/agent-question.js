'use strict';

(() => {
  let nextId = 0;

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

  function button(label, className, type = 'button') {
    const node = document.createElement('button');
    node.type = type;
    node.className = className;
    node.textContent = label;
    return node;
  }

  function view(question, asker) {
    const section = document.createElement('section');
    const attribution = document.createElement('span');
    const prompt = document.createElement('p');
    const choices = document.createElement('div');
    const form = document.createElement('form');
    const input = document.createElement('textarea');
    const status = document.createElement('div');
    const other = button('Other', 'outline-button');
    const send = button('Send', 'primary-button', 'submit');
    const id = ++nextId;
    let answer;
    let onError;
    let pending = false;
    let submitted = false;
    let answerPending = false;

    section.className = 'agent-question';
    section.tabIndex = -1;
    section.setAttribute('aria-labelledby', 'agent-question-prompt-' + id);
    attribution.className = 'agent-question-attribution';
    attribution.textContent = asker ? 'From ' + asker : '';
    prompt.className = 'agent-question-prompt';
    prompt.id = 'agent-question-prompt-' + id;
    prompt.textContent = question.prompt;
    choices.className = 'agent-question-choices';
    form.className = 'agent-question-custom';
    form.id = 'agent-question-custom-' + id;
    input.rows = 2;
    input.placeholder = 'Type your answer';
    input.setAttribute('aria-label', 'Custom answer');
    other.setAttribute('aria-controls', form.id);
    other.setAttribute('aria-expanded', 'false');
    status.className = 'agent-question-status';
    status.setAttribute('role', 'status');

    const options = (question.options ?? []).map((text, index) => {
      const recommended = index === question.recommended;
      const option = button(text, recommended ? 'primary-button' : 'outline-button');
      if (recommended) option.setAttribute('aria-description', 'Recommended');
      option.addEventListener('click', () => void submit(text, option));
      return option;
    });
    form.hidden = options.length > 0;

    function refresh() {
      const locked = pending || submitted || answerPending;
      for (const control of options) control.disabled = locked;
      other.disabled = input.disabled = locked;
      send.disabled = locked || !input.value.trim();
      const label = answerPending ? 'Answer queued…' : pending ? 'Sending answer…' : '';
      if (status.textContent !== label) status.textContent = label;
      status.hidden = !label;
    }

    async function submit(text, focusTarget) {
      if (pending || submitted || answerPending || !text.trim()) return;
      pending = true;
      refresh();
      try {
        await answer(text);
        submitted = true;
      } catch (error) {
        onError(error);
      } finally {
        pending = false;
        refresh();
        if (!submitted && !answerPending && focusTarget.isConnected && document.activeElement === document.body) focusTarget.focus();
      }
    }

    other.addEventListener('click', () => {
      form.hidden = !form.hidden;
      other.setAttribute('aria-expanded', String(!form.hidden));
      if (!form.hidden) input.focus();
    });
    input.addEventListener('input', refresh);
    form.addEventListener('submit', event => {
      event.preventDefault();
      void submit(input.value.trim(), input);
    });

    if (options.length) choices.append(...options, other);
    form.append(input, send);
    section.append(...(asker ? [attribution] : []), prompt, ...(options.length ? [choices] : []), form, status);
    return {
      section,
      update(question, onAnswer, reportError) {
        answer = onAnswer;
        onError = reportError;
        answerPending = question.answerPending === true;
        refresh();
      },
    };
  }

  function create(host) {
    let current;
    return function update({ id, lane, archived, describeAsker, onAnswer, onError }) {
      const entry = archived || !onAnswer ? null : questionForLane(lane);
      if (!entry) {
        if (current) host.replaceChildren();
        current = undefined;
        host.hidden = true;
        return;
      }
      const { runId, question } = entry;
      const key = JSON.stringify([id, lane.agentId ?? null, runId, question.id]);
      if (current?.key !== key) {
        current = { key, ...view(question, question.askedByAgentId && describeAsker?.(question.askedByAgentId)) };
        host.replaceChildren(current.section);
      }
      current.update(question, text => onAnswer({ runId, questionId: question.id, text }), onError);
      host.hidden = false;
    };
  }

  if (typeof module === 'object' && module.exports) module.exports = { questionForLane, unanswered };
  else window.convokeAgentQuestion = { create, questionForLane, unanswered };
})();
