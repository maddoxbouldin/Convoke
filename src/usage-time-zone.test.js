'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tokscaleTimeZone } = require('./usage-time-zone');

test("days are counted in Tokscale's time zone when it has saved one", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-tokscale-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const read = (env = {}, platform = 'linux') => tokscaleTimeZone({ env, platform, home });
  const write = (folder, text) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'settings.json'), text);
  };
  assert.equal(read(), undefined);
  write(path.join(home, '.config', 'tokscale'), JSON.stringify({ scanner: { bucketTimezone: 'Asia/Seoul' } }));
  assert.equal(read(), 'Asia/Seoul');
  assert.equal(read({}, 'darwin'), 'Asia/Seoul');
  const appData = path.join(home, 'roaming');
  write(path.join(appData, 'tokscale'), JSON.stringify({ scanner: { bucketTimezone: 'America/New_York' } }));
  assert.equal(read({ APPDATA: appData }, 'win32'), 'America/New_York');
  const override = path.join(home, 'override');
  write(override, JSON.stringify({ scanner: { bucketTimezone: 'Nowhere/Here' } }));
  assert.equal(read({ TOKSCALE_CONFIG_DIR: override }), undefined);
  write(override, '{');
  assert.equal(read({ TOKSCALE_CONFIG_DIR: override }), undefined);
});
