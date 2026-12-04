'use strict';

(() => {
  let nextId = 0;

  function button(label, className, type = 'button') {
    const node = document.createElement('button');
    node.type = type;
    node.className = className;
    node.textContent = label;
    return node;
  }

  function render({ question, onAnswer, onError, showPrompt = false }) {
    if (!question?.options?.length) return null;

    const section = document.createElement('section');
    const choices = document.createElement('div');
    const form = document.createElement('form');
    const input = document.createElement('textarea');
    const other = button('Other', 'outline-button');
    const send = button('Send', 'primary-button', 'submit');
    let pending = false;
    let answered = false;

    section.className = 'agent-question';
    section.setAttribute('aria-label', 'Answer the agent’s question');
    choices.className = 'agent-question-choices';
    form.className = 'agent-question-custom';
    form.id = `agent-question-custom-${++nextId}`;
    form.hidden = true;
    input.rows = 2;
    input.placeholder = 'Type your answer';
    input.setAttribute('aria-label', 'Custom answer');
    other.setAttribute('aria-controls', form.id);
    other.setAttribute('aria-expanded', 'false');

    const options = question.options.map((text, index) => {
      const recommended = index === question.recommended;
      const option = button(text, recommended ? 'primary-button' : 'outline-button');
      if (recommended) option.setAttribute('aria-description', 'Recommended');
      option.addEventListener('click', () => void submit(text, option));
      return option;
    });

    function refresh() {
      const locked = pending || answered;
      for (const control of options) control.disabled = locked;
      other.disabled = input.disabled = locked;
      send.disabled = locked || !input.value.trim();
      section.setAttribute('aria-busy', String(pending));
    }

    async function submit(text, focusTarget) {
      if (pending || answered || !text.trim()) return;
      pending = true;
      refresh();
      try {
        await onAnswer(text);
        answered = true;
      } catch (error) {
        onError(error);
      } finally {
        pending = false;
        refresh();
        if (!answered && focusTarget.isConnected && document.activeElement === document.body) focusTarget.focus();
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

    choices.append(...options, other);
    form.append(input, send);
    if (showPrompt && question.prompt) {
      const prompt = document.createElement('p');
      prompt.textContent = question.prompt;
      section.append(prompt);
    }
    section.append(choices, form);
    refresh();
    return section;
  }

  window.convokeAgentQuestion = { render };
})();
