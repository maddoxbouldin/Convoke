'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(require.resolve('./error-copy'), 'utf8');

function copySelection({ errorText, otherText = '', selectionText = '', includesIcon = true, errorClass = 'message-failure', editable = false }) {
  let onCopy;
  const clipboardData = new Map();
  const event = {
    target: { closest: () => editable },
    clipboardData: { setData(type, text) { clipboardData.set(type, text); } },
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
  let remainingError = errorText ?? '';
  let remainingIcon = includesIcon ? 'svg' : '';
  const error = { textContent: errorText, remove() { remainingError = ''; } };
  const icon = { remove() { remainingIcon = ''; } };
  const contents = {
    querySelector(selector) { return errorText && selector.split(', ').includes('.' + errorClass) ? error : null; },
    querySelectorAll(selector) { return includesIcon && selector.split(', ').includes('button svg') ? [icon] : []; },
    get textContent() { return remainingError + remainingIcon + otherText; },
  };
  const selection = {
    rangeCount: 1,
    isCollapsed: false,
    getRangeAt() { return { commonAncestorContainer: { nodeType: 1 }, cloneContents: () => contents }; },
    toString() { return selectionText; },
  };
  vm.runInNewContext(script, {
    Node: { TEXT_NODE: 3 },
    document: {
      addEventListener(type, listener) {
        assert.equal(type, 'copy');
        onCopy = listener;
      },
      getSelection: () => selection,
    },
  });
  onCopy(event);
  return { event, clipboardData };
}

test('a copied provider error excludes an adjacent composer icon', () => {
  const errorText = 'OpenCode returned HTTP 404. Check the selected model and provider settings.';
  const { event, clipboardData } = copySelection({ errorText, selectionText: errorText + '\n\n' });
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual([...clipboardData], [['text/plain', errorText]]);
});

test('an error selection keeps literal svg lines', () => {
  const errorText = 'Unexpected input:\nsvg\n<svg>';
  const { clipboardData } = copySelection({ errorText, errorClass: 'composer-error-message' });
  assert.equal(clipboardData.get('text/plain'), errorText);
});

test('an error selection retains other visible selected text in order', () => {
  const errorText = 'Provider error';
  const selectionText = 'Earlier message\n\n' + errorText;
  const { clipboardData } = copySelection({ errorText, selectionText, otherText: 'Earlier message' });
  assert.equal(clipboardData.get('text/plain'), selectionText);
});

test('copies missing an error or an icon use the browser clipboard behavior', () => {
  for (const options of [{ otherText: 'Ordinary copy' }, { errorText: 'Error', includesIcon: false }]) {
    const { event, clipboardData } = copySelection(options);
    assert.equal(event.defaultPrevented, false);
    assert.equal(clipboardData.size, 0);
  }
});

test('editing controls retain their native copy behavior', () => {
  const { event, clipboardData } = copySelection({ editable: true, errorText: 'Error' });
  assert.equal(event.defaultPrevented, false);
  assert.equal(clipboardData.size, 0);
});
