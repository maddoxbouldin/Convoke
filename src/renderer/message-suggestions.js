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
  const fix = 'fix';
  const test = 'test';
  const proceed = ['continue', 'keep going', 'go ahead', 'yeah go ahead', 'okay go ahead'];
  const compare = ['what do you recommend', 'which one is better', 'what would you do'];
  const preview = ['show me', 'can i see it', 'show me a preview', 'what does it look like'];
  const blocked = 'blocked';
  const completed = 'completed';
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
  const normalized = text => text.trim().toLowerCase().replace(/[.!?]+$/, '').replace(/\s+/g, ' ');
  // Suggestions are untrusted drafts. Keep them single-line and conversational.
  // Do not offer blind approval, destructive actions or content that looks like a command.
  function usableDraft(value, request) {
    if (typeof value !== 'string' || value.length > 100 || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ,'.!?…’“”"–—()-]*$/u.test(value)) return false;
    if (/\b(?:approve|grant|authorize|delete|erase|wipe|transfer|publish|deploy|push|send|password|tokens?|credentials?|secret|ignore|disable|sudo|powershell|curl)\b|\w\.\w|\d{7}|[\w-]{28}/i.test(value)) return false;
    const phrase = normalized(value);
    if (phrase === normalized(request)) return false;
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(value)) return value.length >= 6;
    const words = phrase.split(' ');
    return words.length >= 3 && words.length <= 18 && words.some(word =>
      word.length > 2 && !filler.has(word));
  }
  const filler = new Set(('the this that you your with please can could would now then and yeah sure okay yes just go ahead ' +
    'test tests run fix check see try again works work working does did what next step there else more about ' +
    'keep going continue show tell make better look like how everything thing changes changed explain update verify').split(' '));

  // Only use these for older messages and models that omit the optional draft.
  // A completion by itself tells us nothing about the next useful action.
  const topics = [
    [/\b(?:sign[ -]?in|login|logged in|authentication)\b/i, 'check if i stay signed in after restarting'],
    [/\b(?:queue|queued|queuing)\b/i, 'check what happens when two messages are queued'],
    [/\b(?:dictation|microphone)\b/i, 'check if canceling dictation keeps my draft'],
    [/\b(?:sidebar|side bar)\b/i, 'show me the sidebar at its narrowest width'],
    [/\b(?:tabs?|tab bar)\b/i, 'show me the tabs with several chats open'],
    [/\b(?:lag|freez\w*|froze|performance|latency)\b/i, 'compare the response time before and after the fix'],
    [/\b(?:memory|ram)\b/i, 'compare memory usage before and after the change'],
    [/\b(?:terrain|map|level layout)\b/i, 'show me the map from the player’s perspective'],
    [/\b(?:colors?|font|layout|design|spacing|button|interface)\b/i, 'show me a before and after of the design'],
    [/\b(?:build|installer|release)\b/i, 'which changes are included in this build'],
  ];
  function fallback(intent, request, reply) {
    if (intent === completed || intent === test) {
      const topic = topics.find(([pattern]) => pattern.test(request)) || topics.find(([pattern]) => pattern.test(reply));
      if (!topic) return [];
      const draft = topic[1];
      if (/\b(?:screenshots?|preview|before and after)\b/i.test(reply) && draft.startsWith('show me')) return [];
      return [draft, 'can you ' + draft];
    }
    if (intent === fix) return ['find the cause of the failure and fix it', 'can you find out why it failed'];
    if (intent === blocked) return ['what access is missing and how do i enable it'];
    return intent || [];
  }

  function predict(messages) {
    const last = messages?.at(-1);
    if (last?.role !== 'assistant' || !last.text?.trim() || last.question || last.requiresInput) return '';
    const samples = [];
    for (let i = messages.length - 2; i >= Math.max(0, messages.length - 60) && samples.length < 16; i--) {
      const m = messages[i];
      if (m.role !== 'user' || !m.text || (m.participant && !['host', 'remote-phone'].includes(m.participant.id))) continue;
      const text = m.text.trim();
      if (text && !text.startsWith('/')) samples.push(text.slice(-4000));
    }
    if (!samples.length) return '';
    const request = samples[0];
    const reply = clean(last.text);
    if (reply.endsWith('?')) return '';
    if (usableDraft(last.suggestion, request)) return last.suggestion;
    const intent = intentFor(last.text, request);
    const choices = fallback(intent, clean(request), reply).filter(choice => choice !== normalized(request));
    if (!choices.length) return '';
    const familiar = samples.find(s => s.length <= 100 && !/[\r\n]/.test(s) && choices.includes(normalized(s)));
    if (familiar) return familiar;
    const common = pattern => samples.filter(s => pattern.test(s)).length > samples.length / 2;
    let suggestion = choices[0];
    if (common(/^can you /i)) suggestion = choices.find(s => s.startsWith('can you ')) || suggestion;
    if (common(/\bplease[.!?]*$/i) && !suggestion.startsWith('what')) suggestion += ' please';
    else if (common(/^please /i) && !/^(what|which|can) /.test(suggestion)) suggestion = 'please ' + suggestion;
    if (common(/^[A-Z]/)) suggestion = suggestion[0].toUpperCase() + suggestion.slice(1);
    if (common(/[.?!]$/)) suggestion += /^(can|what|which|how) /i.test(suggestion) ? '?' : '.';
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
    if (eligible && (state.last !== last || state.reply !== last.text || state.draft !== last.suggestion)) {
      state.last = last;
      state.reply = last.text;
      state.draft = last.suggestion;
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
