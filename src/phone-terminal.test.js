'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');
const http = require('node:http');
const { createPhoneTerminal } = require('./phone-terminal');

function fixture(t, opts = {}) {
  let sequence = 0;
  const terms = new Map();
  const inputs = [];
  const terminals = {
    open(key, cwd, options) {
      assert.equal(cwd, process.cwd());
      assert.equal(options.interactive, true);
      const id = 'pty-' + ++sequence;
      terms.set(key, { id, status: 'open' });
      return { id };
    },
    list(key) { return [terms.get(key)]; },
    read(key, id, offset) {
      assert.equal(terms.get(key).id, id);
      if (offset > 5) throw new Error('Invalid offset');
      return { output: 'shell'.slice(offset), nextOffset: 5, truncated: false };
    },
    input(key, id, text) { inputs.push(text); },
    async close(key) { terms.delete(key); },
  };
  const api = createPhoneTerminal({ terminals, ...opts });
  const call = (action, input = {}, fields = {}) => api.run({
    clientID: 'phone', chatID: 'chat', cwd: process.cwd(), action, input, ...fields,
  });
  t.after(() => api.close());
  return { call, api, terms, inputs };
}

test('phone terminal isolates chats, clients, and workspace changes', async t => {
  const { call, api, terms } = fixture(t);
  assert.equal((await call('status')).status, 'closed');
  assert.equal(terms.size, 0);
  const { id } = await call('open');
  assert.equal((await call('open')).id, id);
  assert.equal((await call('read', { id, offset: 3 })).output, 'll');
  await call('open', {}, { chatID: 'other' });
  await call('open', {}, { clientID: 'second' });
  await assert.rejects(call('read', { id }, { clientID: 'second' }));
  await assert.rejects(call('input', { id, sequence: 1, text: 'hi' }, { chatID: 'other' }));
  await assert.rejects(call('read', { id }, { cwd: process.execPath }));
  assert.equal(terms.size, 2);
  await api.close('phone');
  assert.equal(terms.size, 1);
  await api.close();
  assert.equal(terms.size, 0);
});

test('lost response cannot cause duplicate input and invalid offsets do not write', async t => {
  const { call, inputs } = fixture(t);
  const { id } = await call('open');
  const input = { id, sequence: 1, text: 'echo hi\r' };
  await assert.rejects(call('input', { ...input, offset: 8 }));
  await assert.rejects(call('input', { ...input, text: 'a'.repeat(8193) }));
  await call('input', input);
  await assert.rejects(call('input', input));
  assert.equal((await call('read', { id })).sequence, 1);
  assert.deepEqual(inputs, [input.text]);
});

test('unused PTYs expire', async t => {
  const { call, terms } = fixture(t, { idleMs: 10 });
  await call('open');
  await wait(60);
  assert.equal(terms.size, 0);
});

test('preview only reaches the selected desktop port and never forwards credentials, redirects or oversized data', async t => {
  const { call } = fixture(t);
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req);
    if (req.url === '/redirect') res.writeHead(302, { location: '/other' }).end();
    else if (req.url === '/large') res.writeHead(200, { 'Content-Type': 'text/plain' }).end('x'.repeat(2097153));
    else res.writeHead(200, { 'Content-Type': 'text/html; charset=UTF-8', 'Set-Cookie': 'untrusted' }).end('<h1>Fixture</h1>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const { id, previewPort } = await call('open', {}, { previewPort: port });
  assert.equal(port, previewPort);
  const input = { id, port, path: '/?q=hello', headers: { authorization: 'not-real' } };
  await assert.rejects(call('preview', input));
  await assert.rejects(call('preview', { ...input, port: 80 }, { previewPort: 80 }));
  await assert.rejects(call('preview', { ...input, port: port + 1 }, { previewPort }));
  for (const path of ['//other/', '/a%0a', 'http://localhost/', '/\\host', '/a#b']) {
    await assert.rejects(call('preview', { ...input, path }, { previewPort }));
  }
  assert.deepEqual(await call('preview', input, { previewPort }),
    { mime: 'text/html', data: Buffer.from('<h1>Fixture</h1>').toString('base64') });
  assert.equal(seen[0].headers.authorization, undefined);
  assert.equal(seen[0].headers.cookie, undefined);
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].url, input.path);
  for (const path of ['/redirect', '/large']) {
    await assert.rejects(call('preview', { ...input, path }, { previewPort }));
  }
  assert.equal(seen.length, 3);
});
