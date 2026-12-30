'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { makeWav } = require('../renderer/dictation');
const { createCloudDictation } = require('./cloud');

const key = 'mock-openai-key';
const encryptedKey = Buffer.from('mock-encrypted-key-bytes');
const wav = makeWav(new Int16Array(1600).fill(1200));

async function options(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-dictation-test-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  return {
    dataDir,
    async encrypt(value) {
      assert.equal(value, key);
      return encryptedKey;
    },
    async decrypt(value) {
      assert.deepEqual(value, encryptedKey);
      return key;
    },
    async fetch() {
      assert.fail('Unexpected transcription request');
    },
  };
}

test('the dictation key persists encrypted and only its presence is reported', async t => {
  const settings = await options(t);
  const api = createCloudDictation(settings);
  assert.deepEqual(await api.status(), { configured: false });
  await assert.rejects(api.setKey({ apiKey: 'first key\nsecond key' }), /valid OpenAI API key/);
  assert.deepEqual(await api.setKey({ apiKey: key }), { configured: true });
  const reopened = createCloudDictation(settings);
  assert.deepEqual(await fs.readFile(path.join(settings.dataDir, 'dictation-key.bin')), encryptedKey);
  assert.deepEqual(await reopened.status(), { configured: true });
  assert.deepEqual(await reopened.setKey({ apiKey: null }), { configured: false });
  assert.deepEqual(await reopened.status(), { configured: false });
  await assert.rejects(reopened.transcribe(wav), /Add an OpenAI API key/);
});

test('OpenAI dictation sends a canonical WAV and an allowed model to the fixed transcription endpoint', async t => {
  const settings = await options(t);
  const sentModels = [];
  const api = createCloudDictation({
    ...settings,
    async fetch(url, request) {
      assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
      assert.equal(request.method, 'POST');
      assert.equal(request.redirect, 'error');
      assert.equal(request.credentials, 'omit');
      assert.equal(request.headers.Authorization, 'Bearer ' + key);
      assert.equal(request.body.get('response_format'), 'json');
      sentModels.push(request.body.get('model'));
      const audio = request.body.get('file');
      assert.equal(audio.name, 'dictation.wav');
      assert.equal(audio.type, 'audio/wav');
      assert.deepEqual(new Uint8Array(await audio.arrayBuffer()), wav);
      return Response.json({ text: '  Generated\n transcript. ' });
    },
  });
  await api.setKey({ apiKey: key });
  assert.deepEqual(await api.transcribe(wav), { text: 'Generated transcript.' });
  assert.deepEqual(await api.transcribe(wav, { model: 'gpt-4o-mini-transcribe' }), { text: 'Generated transcript.' });
  await assert.rejects(api.transcribe(wav, { model: 'gpt-live-transcribe' }), /supported OpenAI dictation model/);
  assert.deepEqual(await api.transcribe(makeWav(new Int16Array(1600))), { text: '' });
  assert.deepEqual(sentModels, ['gpt-transcribe', 'gpt-4o-mini-transcribe']);
});

test('OpenAI dictation sends the earlier words and product names, and survives one dropped connection', async t => {
  const settings = await options(t);
  const bodies = [];
  const api = createCloudDictation({ ...settings, async fetch(_url, { body }) {
    bodies.push(body);
    if (bodies.length === 1) throw new Error('network changed');
    return Response.json({ text: 'Carried on.' });
  } });
  await api.setKey({ apiKey: key });

  assert.deepEqual(await api.transcribe(wav, { context: 'x'.repeat(700) + ' the earlier words' }), { text: 'Carried on.' });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].get('prompt').length, 600);
  assert.ok(bodies[1].get('prompt').endsWith('the earlier words'));
  assert.ok(bodies[1].getAll('keywords[]').includes('Convoke'));
  await api.transcribe(wav, { model: 'whisper-1' });
  assert.equal(bodies[2].get('prompt'), null);
  assert.deepEqual(bodies[2].getAll('keywords[]'), []);
});

test('OpenAI dictation retries a temporary server error once and keeps protocol failures distinct', async t => {
  const settings = await options(t);
  const replies = [
    new Response('unavailable', { status: 503 }),
    Response.json({ text: 'Recovered speech' }),
    Response.json({ text: ' ' }),
    Response.json({}),
    new Response('invalid audio', { status: 400 }),
    new Response('invalid audio', { status: 400 }),
    new Response('unavailable', { status: 502 }),
    new Response('unavailable', { status: 502 }),
  ];
  let calls = 0;
  const api = createCloudDictation({ ...settings, async fetch() { return replies[calls++]; } });
  await api.setKey({ apiKey: key });

  assert.deepEqual(await api.transcribe(wav), { text: 'Recovered speech' });
  assert.equal(calls, 2);
  assert.deepEqual(await api.transcribe(wav), { text: '' });
  await assert.rejects(api.transcribe(wav), /unreadable transcription response/);
  await assert.rejects(api.transcribe(wav), /HTTP 400/);
  assert.equal(calls, 6, 'a refused request is tried once more without the hints');
  await assert.rejects(api.transcribe(wav), /HTTP 502/);
  assert.equal(calls, 8);
});

test('OpenAI dictation hides server and transport diagnostics and honors cancellation', async t => {
  const settings = await options(t);
  const controller = new AbortController();
  let attempt = 0;
  const api = createCloudDictation({
    ...settings,
    async fetch(_url, { signal }) {
      attempt++;
      if (attempt === 1) return new Response('sensitive response ' + key, { status: 401 });
      if (attempt === 2 || attempt === 3) throw new Error('sensitive transport error ' + key);
      assert.ok(signal instanceof AbortSignal);
      controller.abort();
      signal.throwIfAborted();
    },
  });
  await api.setKey({ apiKey: key });
  await assert.rejects(api.transcribe(wav), { message: 'OpenAI rejected the dictation key. Check the key and its project permissions.' });
  await assert.rejects(api.transcribe(wav), { message: 'Could not reach OpenAI dictation or read its response. Try again.' });
  await assert.rejects(api.transcribe(wav, { signal: controller.signal }), { name: 'AbortError' });
});
