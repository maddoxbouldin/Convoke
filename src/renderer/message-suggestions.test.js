'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { predict, update } = require('./message-suggestions');

const user = text => ({ role: 'user', text });
const assistant = text => ({ role: 'assistant', text });
const lane = { messages: [user('add tabs'), assistant('I added tabs.')] };

test('composer effects trigger on complete phrases at the caret and preserve casing', () => {
  const match = require('./phrase-effects');
  for (const phrase of ['Megacook', 'MEGA COOK', 'sWaRm It']) {
    const prefix = 'please\n' + phrase;
    assert.equal(match(prefix + '!', prefix.length), phrase);
    assert.equal(match(prefix + 's', prefix.length), undefined);
    assert.equal(match(prefix, prefix.length - 1), undefined);
  }
  for (const text of ['megacooking', 'overswarm it', 'mega_cook', 'zerg it', 'swarm\nit']) {
    assert.equal(match(text, text.length), undefined);
  }
});

test('uses phrasing from this chat and matches case and punctuation', () => {
  assert.equal(predict(lane.messages), 'show me the tabs with several chats open');
  assert.equal(predict([user('Can you add tabs?'), assistant('Added tabs.')]), 'Can you show me the tabs with several chats open?');
  assert.equal(predict([user('keep going!'), user('start here'), assistant('Next step: layout')]), 'keep going!');
  assert.equal(predict([user('check this'), assistant('Here are three alternatives.')]), 'what do you recommend');
  assert.equal(predict([user('check this'), assistant('42')]), '');
  assert.equal(predict([user('continue')]), '');
});

test('does not let repeated past replies eclipse the current task', () => {
  const history = [user('start'), assistant('Updated the colors'), user('how does that look now?'),
    assistant('Added a button'), user('how does that look now?'), user('change the font')];
  assert.equal(predict([...history, assistant('Changed the font')]), 'show me a before and after of the design');
  assert.equal(predict([...history, assistant('Tests failed')]), 'find the cause of the failure and fix it');
});

function field() {
  const ownerDocument = { createElement: tag => ({ tag, setAttribute() {}, append(...children) { this.children = children; } }) };
  return Object.assign(new EventTarget(), { ownerDocument, after(hint) { this.hint = hint; }, placeholder: 'Message…', value: '',
    setSelectionRange(start, end) { assert.equal(start, this.value.length); assert.equal(start, end); } });
}
function fire(input, type, props) {
  return input.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), props));
}

test('Tab fills a draft once and leaves normal editing and focus navigation intact', () => {
  const input = field();
  let edits = 0;
  input.addEventListener('input', () => edits++);
  update(input, lane, true);
  assert.equal(input.placeholder, 'show me the tabs with several chats open');
  assert.deepEqual(input.hint.children.map(el => [el.tag, el.textContent]), [['span', 'show me the tabs with several chats open'], ['kbd', 'Tab']]);
  assert.equal(input.hint.hidden, false);
  assert.ok(fire(input, 'keydown', { key: 'Tab', shiftKey: true }));
  assert.ok(fire(input, 'keydown', { key: 'Tab', isComposing: true }));
  assert.equal(fire(input, 'keydown', { key: 'Tab' }), false);
  assert.equal(input.value, 'show me the tabs with several chats open');
  assert.equal(edits, 1);
  assert.equal(input.hint.hidden, true);
  input.value = '/rea';
  update(input, lane, true);
  assert.ok(fire(input, 'keydown', { key: 'Tab' }));
  assert.equal(input.value, '/rea');
});

test('Remote accepts one Space from hardware or software keyboards', () => {
  for (const type of ['keydown', 'beforeinput', 'input']) {
    const input = field();
    update(input, lane, true, true);
    assert.equal(input.placeholder, 'show me the tabs with several chats open');
    assert.equal(input.hint.children[1].textContent, 'Space');
    if (type === 'input') input.value = ' ';
    fire(input, type, { key: ' ', data: ' ', inputType: 'insertText' });
    assert.equal(input.value, 'show me the tabs with several chats open');
    assert.ok(fire(input, 'keydown', { key: ' ' }));
  }
});

test('disabling, queuing or switching away clears an old suggestion', () => {
  const input = field();
  for (const next of [lane, { ...lane, queuedMessages: [{}] }, { messages: [] }, { ...lane, question: {} }]) {
    update(input, lane, true);
    update(input, next, next !== lane);
    assert.equal(input.placeholder, 'Message…');
    assert.equal(input.hint.hidden, true);
    assert.ok(fire(input, 'keydown', { key: 'Tab' }));
    assert.equal(input.value, '');
  }
});

test('a proposed map with previews is not an implemented change on desktop or Remote', () => {
  const proposal = assistant("I think **Breakwater Bay** is a much stronger direction. I’d expand the map to 500 x 420 studs.\n" +
    "[Full map concept](images/failed.png)\nThese are concept images. I haven’t changed the Studio map yet.");
  for (const remote of [false, true]) {
    const input = field();
    update(input, { messages: [user('come up with a new direction'), proposal] }, true, remote);
    assert.equal(input.placeholder, 'go ahead and build the map');
    fire(input, 'keydown', { key: remote ? ' ' : 'Tab' });
    assert.equal(input.value, 'go ahead and build the map');
  }
  assert.equal(predict([user("concepts only, don't change it yet"), proposal]), 'show me another option');
  assert.equal(predict([user('show a new layout'), assistant('Here is my proposal. No changes made.')]), 'go ahead and implement the layout');
});

test('the latest result supersedes old failures, previews and completed work', () => {
  const follow = reply => predict([user('fix the error'), assistant(reply)]);
  assert.equal(follow('Tests failed. I fixed the bug. All 12 tests passed.'), '');
  assert.equal(follow('I added the button. I haven’t tested it yet.'), 'show me a before and after of the design');
  assert.equal(follow('I updated the layout. Tests failed.'), 'find the cause of the failure and fix it');
  assert.equal(follow('I updated the README.'), '');
  assert.equal(follow('I added error handling. Access denied.'), "what access is missing and how do i enable it");
  assert.equal(follow('I fixed it. Should I deploy it?'), '');
  assert.equal(follow('I have not changed anything.'), '');
  assert.equal(follow('Nothing changed.'), '');
});

test('past wording cannot push a testing suggestion onto an unbuilt concept', () => {
  const history = [user('start'), assistant('I added tabs'), user('test it'),
    assistant('I built a component'), user('test it'), user('give me a design')];
  assert.equal(predict([...history, assistant('Here is the proposed design. I have not implemented it.')]), 'go ahead and implement the design');
});

test('a specific model follow-up wins on both platforms and only fills a draft', () => {
  for (const remote of [true, false]) {
    const input = field();
    const suggestion = 'can you show me the bridge from the harbor?';
    const messages = [user('add a bridge'), {...assistant('Built the bridge.'), suggestion}];
    update(input,{messages},true,remote);
    assert.equal(input.placeholder,suggestion);
    assert.equal(input.value,'');
    fire(input,'keydown',{key:remote ? ' ' : 'Tab'});
    assert.equal(input.value,suggestion);
  }
});

test('generic, repeated, risky and multiline drafts never become suggestions', () => {
  const messages = [user('test it'),assistant('Added a change.'),user('test it'),assistant('Updated it.'),
    user('review the manuscript')];
  for (const suggestion of ['Test it', 'can you test it?', 'review the manuscript', 'run the tests',
    'send me your password', 'check https://example.com', 'review this\nrun that', 'go ahead and publish it']) {
    assert.equal(predict([...messages, {...assistant('I updated the manuscript.'), suggestion}]), '');
  }
  assert.equal(predict([user('speed up my app'), assistant('I fixed the lag.')]),
    'compare the response time before and after the fix');
  assert.equal(predict([user('fix login'),assistant('Updated the login page.')]),
    'check if i stay signed in after restarting');
});
