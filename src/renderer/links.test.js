'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { split } = require('./links');

const links = text => split(text).filter(part => part.link).map(part => part.text);

test('web links are found without the punctuation around them', () => {
  assert.deepEqual(links('See https://github.com/a/b. Then (http://localhost:3000/x?q=1), ok'),
    ['https://github.com/a/b', 'http://localhost:3000/x?q=1']);
  assert.deepEqual(links('https://en.wikipedia.org/wiki/Cat_(animal)'), ['https://en.wikipedia.org/wiki/Cat_(animal)']);
});

test('other text is unchanged and never treated as a link', () => {
  const text = 'file:///c:/x javascript:alert(1) https:// and\nplain words';
  assert.deepEqual(links(text), []);
  assert.equal(split(text).map(part => part.text).join(''), text);
  const mixed = 'a https://x.dev/y, b';
  assert.equal(split(mixed).map(part => part.text).join(''), mixed);
});
