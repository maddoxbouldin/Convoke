'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { endpoint } = require('./hosted-catalog');
const { accountUsage, discover, streamTurn } = require('./hosted-http');

const conn = { kind: 'kilo', baseUrl: endpoint('kilo') };
const catalog = { data: [
  { id: 'vendor/paid', isFree: false },
  { id: 'vendor/promotional', name: 'Promotional model', isFree: true },
  { id: 'vendor/chat:free' },
  { id: 'vendor/old:free', isFree: false },
  { id: 'vendor/image', isFree: true, architecture: { output_modalities: ['image'] } },
] };

test('anonymous Kilo connections discover free chat models and stream using chat completions', async t => {
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(new Headers(options.headers).has('authorization'), false);
    if (url === conn.baseUrl + '/models') return Response.json(catalog);
    assert.equal(url, conn.baseUrl + '/chat/completions');
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'vendor/promotional');
    assert.equal(body.stream_options.include_usage, true);
    assert.deepEqual(body.messages, [{ role: 'user', content: 'hello' }]);
    return new Response('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n');
  });
  const rows = await discover(conn);
  assert.deepEqual(rows.map(m => m.id), ['vendor/promotional', 'vendor/chat:free']);
  assert.equal(rows[0].isDefault, true);
  assert.equal(rows[0].label, 'Promotional model (free)');
  assert.equal((await streamTurn(conn, { model: rows[0].id, prompt: 'hello' })).text, 'hello');
});

test('Kilo verifies a supplied token independently of its public catalog', async t => {
  const authed = { ...conn, apiKey: 'example' };
  const routes = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    routes.push(url);
    if (options.headers.Authorization !== 'Bearer example') return new Response('', { status: 401 });
    if (url.endsWith('/profile')) return Response.json({ account: { id: 'account' }, balance: { credits: 0 } });
    return Response.json(catalog);
  });
  assert.throws(() => endpoint('kilo', 'https://example.com'), /fixed API endpoint/);
  const rows = await discover(authed);
  assert.deepEqual(routes, [conn.baseUrl + '/profile', conn.baseUrl + '/models']);
  assert.deepEqual(rows.map(m => m.isFree), [false, true, true, false]);
  assert.equal((await accountUsage(authed)).balance.remaining, 0);
  await assert.rejects(discover({ ...authed, apiKey: 'wrong' }), /HTTP 401/);
});
