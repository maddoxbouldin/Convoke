const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { installEditMenu } = require('./edit-menu');

test('the native edit menu reflects the field at the time of each invocation', () => {
  const owner = { webContents: new EventEmitter() };
  const popups = [];
  installEditMenu(owner, {
    buildFromTemplate(template) {
      return { popup: options => popups.push({ template, options }) };
    },
  });

  owner.webContents.emit('context-menu', {}, { isEditable: false });
  owner.webContents.emit('context-menu', {}, { isEditable: false, selectionText: ' \n' });
  assert.equal(popups.length, 0);

  owner.webContents.emit('context-menu', {}, { isEditable: false, selectionText: 'a question', menuSourceType: 'mouse' });
  assert.deepEqual(popups.pop(), {
    template: [{ role: 'copy', accelerator: 'CommandOrControl+C' }],
    options: { window: owner, sourceType: 'mouse' },
  });

  owner.webContents.emit('context-menu', {}, {
    isEditable: true,
    editFlags: { canCut: false, canCopy: false, canPaste: true, canSelectAll: true },
    menuSourceType: 'mouse',
  });
  assert.deepEqual(popups[0], {
    template: [
      { role: 'cut', accelerator: 'CommandOrControl+X', enabled: false },
      { role: 'copy', accelerator: 'CommandOrControl+C', enabled: false },
      { role: 'paste', accelerator: 'CommandOrControl+V', enabled: true },
      { role: 'selectAll', accelerator: 'CommandOrControl+A', enabled: true },
    ],
    options: { window: owner, sourceType: 'mouse' },
  });

  owner.webContents.emit('context-menu', {}, {
    isEditable: true,
    editFlags: { canCut: true, canCopy: true, canPaste: false, canSelectAll: false },
    menuSourceType: 'keyboard',
  });
  assert.deepEqual(popups[1].template.map(item => item.enabled), [true, true, false, false]);
  assert.deepEqual(popups[1].options, { window: owner, sourceType: 'keyboard' });
});
