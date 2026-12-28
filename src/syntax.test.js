'use strict';
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// Most tests never load the desktop entry points, so a syntax error there would
// otherwise surface only when the packaged app fails to start.
test('every source file parses', () => {
  for (const name of fs.readdirSync(__dirname, { recursive: true })) {
    if (!name.endsWith('.js')) continue;
    const file = path.join(__dirname, name);
    new vm.Script('(function (exports, require, module, __filename, __dirname) {' +
      fs.readFileSync(file, 'utf8').replace(/^#!.*/, '') + '\n})', { filename: file });
  }
});
