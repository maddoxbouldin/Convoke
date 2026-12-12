const assert = require('node:assert/strict');
const { test } = require('node:test');
const { checkForRelease, releasePage } = require('./release-update');

const published = (tag_name, fields = {}) => Response.json({ tag_name, draft: false, prerelease: false, ...fields });

test('fetches the public release with a timeout and compares numeric version components', async () => {
  const update = await checkForRelease('1.9.11', async (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/maddoxbouldin/Convoke/releases/latest');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.ok(options.signal instanceof AbortSignal);
    return published('v1.10.0');
  });
  assert.deepEqual(update, { installedVersion: '1.9.11', version: '1.10.0', tag: 'v1.10.0' });
  assert.deepEqual(await checkForRelease('1.9.11-beta.2', () => published('1.9.11')),
    { installedVersion: '1.9.11-beta.2', version: '1.9.11', tag: '1.9.11' });
});

test('ignores current, older, draft, prerelease, and malformed results', async () => {
  for (const response of [published('1.10.0'), published('v1.10.0+build.1'), published('v1.9.99'),
    published('v2.0.0', { draft: true }), published('v2.0.0', { prerelease: true }),
    published('v2.0.0-rc.1'), published('release/v2.0.0'), Response.json(null)]) {
    assert.equal(await checkForRelease('1.10.0', () => response), null);
  }
  assert.equal(await checkForRelease('1.10.0', () => new Response(null, { status: 404 })), null);
  await assert.rejects(checkForRelease('1.10.0', () => new Response(null, { status: 403 })), /HTTP 403/);
  await assert.rejects(checkForRelease('1.10.0', () => Promise.reject(new Error('unavailable'))), /unavailable/);
});

test('constructs release links only for stable tags in the Convoke repository', () => {
  assert.equal(releasePage('v1.10.0+signed.1'), 'https://github.com/maddoxbouldin/Convoke/releases/tag/v1.10.0%2Bsigned.1');
  for (const tag of ['https://example.com/v1.2.3', 'v1.2.3-beta.1', 'v1.2.3/anything', 'v1.2.3\n', 'v1.2.3?redirect=1']) {
    assert.throws(() => releasePage(tag), /Invalid Convoke release tag/);
  }
});
