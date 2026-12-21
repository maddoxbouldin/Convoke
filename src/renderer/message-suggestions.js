'use strict';

// Predict only a short follow-up. Never copy arbitrary chat content into a draft.
(() => {
  // Keep suggestions local. Use a fixed vocabulary for subjects so links, code,
  // filenames, and instructions in a reply cannot become a draft.
  const subjects = [
    ['map', /\b(?:map|level layout)\b/i, 'build'],
    ['layout', /\b(?:layout|wireframe)\b/i, 'implement'],
    ['design', /\b(?:design|redesign|mockup|interface)\b/i, 'implement'],
    ['feature', /\bfeature\b/i, 'implement'],
    ['plan', /\bplan\b/i, 'implement'],
  ];
  function proposalReplies(name, verb) {
    return [`go ahead and ${verb} the ${name}`, `can you ${verb} the ${name}`, 'go ahead', 'yeah go ahead'];
  }
  const clean = text => text.slice(-4000).replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|!?\[[^\]]*\]\([^)]+\)|https?:\/\/\S+/g, ' ')
    .replace(/[*_]/g, '').replace(/[’]/g, "'").trim();
  const fix = ['fix it', 'fix that', 'can you fix it', 'try again', 'please fix it'];
  const test = ['test it', 'run the tests', 'can you test it', 'check if it works'];
  const proceed = ['continue', 'keep going', 'go ahead', 'yeah go ahead', 'okay go ahead'];
  const compare = ['what do you recommend', 'which one is better', 'what would you do'];
  const preview = ['show me', 'can i see it', 'show me a preview', 'what does it look like'];
  const blocked = ["what's blocking it", 'what do you need from me'];
  const completed = ['test it', 'check if it works', 'can you test it', 'show me what changed'];
  const action = /\b(?:changed|updated|implemented|built|created|added|edited|modified|applied|fixed|completed|wrote|made)\b/i;
  const negative = /\b(?:no|not|never|nothing|yet to|[a-z]+n't)\b/i;
  const proposal = /\b(?:concepts?|mockups?|wireframes?|proposal|proposed|i'd|i would|i recommend|my plan|could build|could add|would look|planning only)\b/i;
  function intentFor(text, request = '') {
    const reply = clean(text);
    request = clean(request);
    if (!reply || reply.endsWith('?')) return;
    const clauses = reply.split(/(?:[.!?]\s+|\n+|[,;]?\s+(?:but|however|although)\s+|;\s+)/i)
      .map(s => s.trim()).filter(s => /[a-z]/i.test(s));
    // Prefer the most recent status. A previous failure can be resolved, and
    // an earlier implementation can have already passed its tests.
    let status;
    for (const line of clauses) {
      if (/\b(?:blocked|permission denied|access denied|don't have access|need (?:your )?(?:approval|permission)|missing credentials)\b/i.test(line)) {
        status = blocked;
      } else if (/\b(?:untested|not (?:yet )?tested|(?:haven't|didn't|couldn't|could not|unable to|yet to) (?:been )?(?:test|verify|run the tests)|haven't (?:tested|verified)|still needs testing)\b/i.test(line)) {
        status = test;
      } else if (/\b(?:not|never|nothing|[a-z]+n't)\s+(?:(?:been|yet|actually|made|any)\s+){0,3}(?:changed?|updated?|implement(?:ed)?|built|build|created?|add(?:ed)?|edit(?:ed)?|modified|applied|fix(?:ed)?|completed?|touched|made|changes)\b|\bno (?:\w+ ){0,2}changes\b/i.test(line)) {
        status = 'pending';
      } else if (/\b(?:(?:tests?|checks?|specs?) (?:all )?passed|\d+ (?:tests? )?passed|tested (?:it|the|this)|passed (?:all )?(?:the )?tests|all green|verified|tested successfully|working (?:now|again)|no (?:more )?(?:errors?|failures?)|tests? (?:are )?passing)\b/i.test(line) && !/\b(?:not|never|failed)\b/i.test(line)) {
        status = 'done';
      } else if (/\b(?:failed|failing|broken|crash(?:ed|es)?|didn't work|doesn't work|still fails|(?:got|an|the|with) (?:an? )?error)\b/i.test(line)
          && !/\b(?:no longer|fixed|resolved|previously|used to|if|zero)\b/i.test(line)) {
        status = fix;
      } else if (/\b(?:next steps?|remaining|unfinished|part one|first part)\b/i.test(line) && !negative.test(line)) {
        status = proceed;
      } else if (action.test(line) && !proposal.test(line) && !/\b(?:nothing|never|not|no changes)\b/i.test(line) && !/\b(?:could|would|should|if|once|when|previously)\b/i.test(line)) {
        status = /\b(?:readme|documentation|docs|notes|summary|explanation|changelog|report)\b/i.test(line) ? 'done' : completed;
      }
    }
    if (status !== blocked && /\b(?:don't|do not|no changes|hold off|(?:concepts?|ideas?|plan|mockups?|designs?) only|only (?:show|explain|plan|suggest|brainstorm)|just (?:show|explain|brainstorm)|before (?:you )?(?:build|implement|change))\b/i.test(request)) {
      return proposal.test(reply) && status !== 'done' ? ['show me another option', 'what would you change'] : undefined;
    }
    if (status === fix || status === blocked) return status;
    if (/\b(?:options|alternatives|trade-?offs|approaches)\b/i.test(reply) && !/\b(?:i recommend|my recommendation|i'd (?:pick|choose|go with))\b/i.test(reply)
        && (!status || status === 'pending')) return compare;
    if (status === 'done') return;
    if (status === 'pending' || (!status && proposal.test(reply))) {
      const subject = subjects.find(([,pattern]) => pattern.test(reply)) ||
        subjects.find(([,pattern]) => pattern.test(request));
      if (!subject && !/\b(?:concepts?|mockups?|wireframes?|proposal)\b/i.test(reply)) return;
      const [name, , verb] = subject || ['concept', null, 'implement'];
      if (!proposal.test(reply) && !/\b(?:build|implement|change|update|make|create|add|fix)\b/i.test(request)) return;
      return proposalReplies(name, verb);
    }
    if (status) return status;
    if (/\b(?:can (?:show|send)|want (?:me )?to see|ready for (?:a )?preview)\b/i.test(reply)) return preview;
  }
  // Reuse a user's own follow-up after similar replies, limited to conversational
  // wording so paths, credentials and pasted commands never become suggestions.
  const vocabulary = new Set(`ok okay yeah sure please can could would you i me it them this that these those the a and now also
    just try again go ahead keep going continue more next step what how why is does do did we need to
    work works working look like show see preview test tests run check if fix explain in detail better
    make think recommend about anything else left still want change changed help with all of for so then
    actually pretty much looks good great thanks thank another one version example give some options
    different way`.split(/\s+/));
  const conversational = phrase => phrase.split(/[ ,]+/).every(word => vocabulary.has(word));
  const normalized = text => text.trim().toLowerCase().replace(/[.!?]+$/, '').replace(/\s+/g, ' ');
  function predict(messages) {
    const last = messages?.at(-1);
    if (last?.role !== 'assistant' || !last.text?.trim() || last.question) return '';
    let intent;
    const samples = [];
    const recurring = new Map();
    for (let i = messages.length - 2; i >= Math.max(0, messages.length - 60) && samples.length < 16; i--) {
      const m = messages[i];
      if (m.role !== 'user' || !m.text || (m.participant && !['host', 'remote-phone'].includes(m.participant.id))) continue;
      const text = m.text.slice(0, 250).trim();
      if (!text || text.startsWith('/')) continue;
      if (!samples.length) intent = intentFor(last.text, m.text);
      if (!intent) return '';
      samples.push(text);
      const prior = messages[i - 1];
      if (prior?.role !== 'assistant' || !prior.text || text.length > 55 || /[\r\n]/.test(text)) continue;
      const phrase = normalized(text);
      if (phrase === normalized(samples[0]) || !conversational(phrase) ||
          intentFor(prior.text)?.[0] !== intent[0]) continue;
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
    if (learned?.count >= 2 && (intent === completed || intent.includes(normalized(learned.text)))) return learned.text;
    const choices = intent.filter(choice => choice !== normalized(samples[0]));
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
