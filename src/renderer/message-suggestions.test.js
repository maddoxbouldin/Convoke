'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { predict, update } = require('./message-suggestions');

const user = text => ({ role: 'user', text });
const assistant = text => ({ role: 'assistant', text });
const lane = { messages: [user('add tabs'), assistant('I added tabs.')] };

test('uses phrasing from this chat and matches case and punctuation', () => {
  assert.equal(predict(lane.messages), 'test it');
  assert.equal(predict([user('Can you add tabs?'), assistant('Added tabs.')]), 'Can you test it?');
  assert.equal(predict([user('keep going!'), user('start here'), assistant('Next step: layout')]), 'keep going!');
  assert.equal(predict([user('check this'), assistant('Here are three alternatives.')]), 'what do you recommend');
  assert.equal(predict([user('check this'), assistant('42')]), '');
  assert.equal(predict([user('continue')]), '');
});

test('learns a repeated personal follow-up for similar responses only', () => {
  const history = [user('start'), assistant('Updated the colors'), user('how does that look now?'),
    assistant('Added a button'), user('how does that look now?'), user('change the font')];
  assert.equal(predict([...history, assistant('Changed the font')]), 'how does that look now?');
  assert.equal(predict([...history, assistant('Tests failed')]), 'fix it');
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
  assert.equal(input.placeholder, 'test it');
  assert.deepEqual(input.hint.children.map(el => [el.tag, el.textContent]), [['span', 'test it'], ['kbd', 'Tab']]);
  assert.equal(input.hint.hidden, false);
  assert.ok(fire(input, 'keydown', { key: 'Tab', shiftKey: true }));
  assert.ok(fire(input, 'keydown', { key: 'Tab', isComposing: true }));
  assert.equal(fire(input, 'keydown', { key: 'Tab' }), false);
  assert.equal(input.value, 'test it');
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
    assert.equal(input.placeholder, 'test it');
    assert.equal(input.hint.children[1].textContent, 'Space');
    if (type === 'input') input.value = ' ';
    fire(input, type, { key: ' ', data: ' ', inputType: 'insertText' });
    assert.equal(input.value, 'test it');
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
  assert.equal(follow('I added the button. I haven’t tested it yet.'), 'test it');
  assert.equal(follow('I updated the layout. Tests failed.'), 'fix it');
  assert.equal(follow('I updated the README.'), '');
  assert.equal(follow('I added error handling. Access denied.'), "what's blocking it");
  assert.equal(follow('I fixed it. Should I deploy it?'), '');
  assert.equal(follow('I have not changed anything.'), '');
  assert.equal(follow('Nothing changed.'), '');
});

test('past wording cannot push a testing suggestion onto an unbuilt concept', () => {
  const history = [user('start'), assistant('I added tabs'), user('test it'),
    assistant('I built a component'), user('test it'), user('give me a design')];
  assert.equal(predict([...history, assistant('Here is the proposed design. I have not implemented it.')]), 'go ahead and implement the design');
});
