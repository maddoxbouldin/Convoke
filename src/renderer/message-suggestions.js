'use strict';

// Predict only a short follow-up. Never copy arbitrary chat content into a draft.
(() => {
  const intents = [
    [/\b(fail(?:ed|ure|ing)?|errors?|broken|crash(?:ed|es)?|didn.t work)\b/i,
      ['fix it', 'fix that', 'can you fix it', 'try again', 'please fix it']],
    [/\b(untested|not tested|haven.t tested|didn.t test|couldn.t verify|run the tests)\b/i,
      ['test it', 'run the tests', 'can you test it', 'check if it works']],
    [/\b(next step|remaining|unfinished|continue|part one|first part)\b/i,
      ['continue', 'keep going', 'go ahead', 'yeah go ahead', 'okay go ahead']],
    [/\b(preview|mockup|screenshot|rendered|design|visually)\b/i,
      ['show me', 'can i see it', 'show me a preview', 'what does it look like']],
    [/\b(fixed|implemented|updated|added|changed|completed|built|created)\b/i,
      ['test it', 'check if it works', 'can you test it', 'show me what changed']],
    [/\b(options?|alternatives?|trade-?offs?|approaches)\b/i,
      ['what do you recommend', 'which one is better', 'what would you do']],
  ];
  // Reuse a user's own follow-up after similar replies, limited to conversational
  // wording so paths, credentials and pasted commands never become suggestions.
  const vocabulary = new Set(`ok okay yeah sure please can could would you i me it them this that these those the a and now also
    just try again go ahead keep going continue more next step what how why is does do did we need to
    work works working look like show see preview test tests run check if fix explain in detail better
    make think recommend about anything else left still want change changed help with all of for so then
    actually pretty much looks good great thanks thank another one version example give some options
    different way`.split(/\s+/));
  const conversational = phrase => phrase.split(/[ ,]+/).every(word => vocabulary.has(word));
  const intentFor = text => intents.find(([pattern]) => pattern.test(text));
  const normalized = text => text.trim().toLowerCase().replace(/[.!?]+$/, '').replace(/\s+/g, ' ');
  function predict(messages) {
    const last = messages?.at(-1);
    if (last?.role !== 'assistant' || !last.text?.trim() || last.question) return '';
    const reply = last.text.slice(-1800).replace(/```[\s\S]*?```/g, '');
    const intent = intentFor(reply);
    const samples = [];
    const recurring = new Map();
    for (let i = messages.length - 2; i >= Math.max(0, messages.length - 60) && samples.length < 16; i--) {
      const m = messages[i];
      if (m.role !== 'user' || !m.text || (m.participant && !['host', 'remote-phone'].includes(m.participant.id))) continue;
      const text = m.text.slice(0, 250).trim();
      if (!text || text.startsWith('/')) continue;
      samples.push(text);
      const prior = messages[i - 1];
      if (!intent || prior?.role !== 'assistant' || !prior.text || text.length > 55 || /[\r\n]/.test(text)) continue;
      const phrase = normalized(text);
      if (phrase === normalized(samples[0]) || !conversational(phrase) ||
          intentFor(prior.text.slice(-1800)) !== intent) continue;
      const match = recurring.get(phrase) || { text, count: 0 };
      match.count++;
      recurring.set(phrase, match);
    }
    if (!samples.length) return '';
    const votes = new Map();
    // Learn recurring short replies, giving more recent wording the tie-break.
    for (const text of samples) {
      const key = normalized(text);
      votes.set(key, (votes.get(key) || 0) + 1);
    }
    const learned = [...recurring.values()].sort((a, b) => b.count - a.count)[0];
    if (learned?.count >= 2) return learned.text;
    const candidates = intent?.[1];
    if (!candidates) return '';
    const choices = candidates.filter(choice => choice !== normalized(samples[0]));
    choices.sort((a, b) => (votes.get(b) || 0) - (votes.get(a) || 0));
    const familiar = samples.find(s => normalized(s) === choices[0] && s.length < 55 && !/[\r\n]/.test(s));
    if (familiar) return familiar;
    const common = pattern => samples.filter(s => pattern.test(s)).length > samples.length / 2;
    let suggestion = choices[0];
    if (common(/^can you /i) && choices.some(s => s.startsWith('can you '))) suggestion = choices.find(s => s.startsWith('can you '));
    if (common(/\bplease[.!?]*$/i) && !suggestion.startsWith('what')) suggestion += ' please';
    if (common(/^please /i) && !/^(what|which|can) /.test(suggestion)) suggestion = 'please ' + suggestion;
    if (common(/^[A-Z]/)) suggestion = suggestion[0].toUpperCase() + suggestion.slice(1);
    if (common(/[.?!]$/)) suggestion += /^(can|what|which) /i.test(suggestion) ? '?' : '.';
    return suggestion;
  }

  const fields = new WeakMap();
  function update(input, lane, enabled, remote = false) {
    let state = fields.get(input);
    if (!state) {
      const hint = input.ownerDocument.createElement('span');
      hint.className = 'message-suggestion';
      hint.setAttribute('aria-hidden', 'true');
      hint.hidden = true;
      const copy = input.ownerDocument.createElement('span');
      const key = input.ownerDocument.createElement('kbd');
      key.textContent = remote ? 'Space' : 'Tab';
      hint.append(copy, key);
      input.after(hint);
      state = { placeholder: input.placeholder, hint, copy };
      input.addEventListener('input', () => {
        if (input.value) hint.hidden = true;
      });
      fields.set(input, state);
      function accept(event) {
        if (!state.text || event.defaultPrevented || event.isComposing || input.value || input.disabled || input.readOnly) return;
        event.preventDefault();
        input.value = state.text;
        state.text = '';
        input.setSelectionRange(input.value.length, input.value.length);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      input.addEventListener('keydown', event => {
        if (event.repeat || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.keyCode === 229) return;
        if (event.key === (remote ? ' ' : 'Tab')) accept(event);
      }, true);
      if (remote) input.addEventListener('beforeinput', event => {
        if (event.cancelable && event.inputType === 'insertText' && event.data === ' ') accept(event);
      });
      // Some mobile keyboards only deliver a non-cancelable edit.
      if (remote) input.addEventListener('input', event => {
        if (event.inputType !== 'insertText' || event.data !== ' ' || event.isComposing ||
            input.value !== ' ' || !state.text || input.disabled || input.readOnly) return;
        input.value = state.text;
        state.text = '';
        input.setSelectionRange(input.value.length, input.value.length);
      }, true);
    }
    if (input.placeholder !== state.label) state.placeholder = input.placeholder;
    const last = lane?.messages?.at(-1);
    const eligible = enabled && !input.value && !lane?.question && !lane?.queue?.length && !lane?.queuedMessages?.length && last?.role === 'assistant';
    if (eligible && (state.last !== last || state.reply !== last.text)) {
      state.last = last;
      state.reply = last.text;
      state.prediction = predict(lane.messages);
    }
    state.text = eligible ? state.prediction : '';
    state.label = state.text || state.placeholder;
    if (input.placeholder !== state.label) input.placeholder = state.label;
    if (state.copy.textContent !== state.text) state.copy.textContent = state.text;
    state.hint.hidden = !state.text;
  }
  if (typeof module === 'object') module.exports = { predict, update };
  else window.convokeSuggestions = { update };
})();
