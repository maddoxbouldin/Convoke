'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFreeAiLogin } = require('./freeai-login');

const code = 'A-TEST-CODE';
const grant = { user_code: code, device_code: 'private', interval: 2, expires_in: 80,
  verification_uri_complete: 'https://www.freeai.com/cli/authorize?code=' + code };
const token = { token_type: 'bearer', access_token: 'fai_' + 'x'.repeat(32) };
function fixture(sequence) {
  let time = 0;
  const delays = [], opened = [], saved = [], requests = [];
  const login = createFreeAiLogin({
    now: () => time,
    sleep: async ms => { delays.push(ms); time += ms; },
    openExternal: async url => opened.push(url),
    connect(input) { saved.push(input); return { provider: { freeai: { connected: true } } }; },
    async request(url, options) {
      requests.push({ url, options });
      const body = await sequence.shift();
      return Response.json(body, { status: body.error ? 400 : 200 });
    },
  });
  return { login, delays, opened, saved, requests };
}

test('FreeAI device login polls only the verified service and keeps credentials out of the renderer', async () => {
  const { login, opened, delays, saved, requests } = fixture([grant,
    { error:'authorization_pending' }, { error:'slow_down' }, token]);
  const publicGrant = await login.start();
  assert.deepEqual(publicGrant, { code });
  assert.deepEqual(opened, [grant.verification_uri_complete]);
  assert.deepEqual(await login.finish(publicGrant), { provider:{ freeai:{ connected:true } } });
  assert.deepEqual(delays, [2000, 2000, 7000]);
  assert.equal(requests[0].url, 'https://www.freeai.com/api/cli/device?client=agent');
  for (const { url, options } of requests.slice(1)) {
    assert.equal(url, 'https://www.freeai.com/api/cli/token');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.deepEqual(JSON.parse(options.body), { device_code:'private' });
  }
  assert.deepEqual(saved, [{ kind:'opencode-cli', freeai:true, apiKey:token.access_token }]);
  await assert.rejects(login.finish(publicGrant), /new FreeAI/);
});

test('FreeAI rejects substituted sign-in URLs, denied, expired and invalid grants', async () => {
  const bad = fixture([{ ...grant, verification_uri_complete:'https://other.invalid/' }]);
  await assert.rejects(bad.login.start(), /invalid sign-in/);
  assert.deepEqual(bad.opened, []);
  for (const [result, error] of [[{ error:'access_denied' }, /declined/], [{ error:'expired_token' }, /expired/],
    [{ ...token, access_token:'wrong' }, /valid token/]]) {
    const { login, saved } = fixture([grant, result]);
    await assert.rejects(login.finish(await login.start()), error);
    assert.deepEqual(saved, []);
  }
});

test('FreeAI cancel during a pending authorization ignores late tokens and stale windows', async () => {
  const pending = Promise.withResolvers();
  const { login, saved, requests } = fixture([grant, pending.promise]);
  const event = await login.start();
  const connecting = login.finish(event);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 2);
  assert.equal(login.cancel({ code:'wrong' }), false);
  assert.equal(login.cancel(event), true);
  pending.resolve(token);
  await assert.rejects(connecting, /canceled/);
  assert.deepEqual(saved, []);
});
