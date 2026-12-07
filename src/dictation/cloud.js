'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { readWav } = require('./wav');

const endpoint = 'https://api.openai.com/v1/audio/transcriptions';
const transientStatuses = new Set([408, 500, 502, 503, 504]);
const maxKeyLength = 1024;
const defaultOpenAiModel = 'gpt-transcribe';
const openAiPricingUrl = 'https://developers.openai.com/api/docs/pricing';
const legacyDescription = 'Scheduled to retire February 26, 2027.';
const openAiModels = Object.freeze([
  { id: defaultOpenAiModel, label: 'GPT-Transcribe', rate: '$0.0045/min', description: 'High-accuracy transcription.' },
  { id: 'gpt-4o-mini-transcribe', label: 'GPT-4o Mini Transcribe', rate: 'About $0.003/min',
    description: 'Billed by tokens. ' + legacyDescription, deprecated: true },
  { id: 'gpt-4o-transcribe', label: 'GPT-4o Transcribe', rate: 'About $0.006/min',
    description: 'Billed by tokens. ' + legacyDescription, deprecated: true },
  { id: 'whisper-1', label: 'Whisper-1', rate: '$0.006/min', description: legacyDescription, deprecated: true },
]);

function readKey(value) {
  const apiKey = typeof value === 'string' ? value.trim() : '';
  if (!apiKey || apiKey.length > maxKeyLength || /[^\x21-\x7e]/.test(apiKey)) {
    throw new Error('Enter a valid OpenAI API key.');
  }
  return apiKey;
}

function createCloudDictation({ dataDir, encrypt, decrypt, fetch = globalThis.fetch }) {
  const keyFile = path.join(dataDir, 'dictation-key.bin');
  let mutations = Promise.resolve();

  async function readEncryptedKey() {
    try {
      const stat = await fs.lstat(keyFile);
      if (!stat.isFile() || stat.size < 1 || stat.size > 65536) throw new Error();
      return await fs.readFile(keyFile);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error('The saved dictation key could not be read. Save your key again.');
    }
  }

  async function status() {
    await mutations;
    return { configured: Boolean(await readEncryptedKey()) };
  }

  function setKey({ apiKey } = {}) {
    const next = mutations.then(async () => {
      if (apiKey === null) {
        await fs.rm(keyFile, { force: true });
        return { configured: false };
      }
      const value = readKey(apiKey);
      let encrypted;
      try {
        encrypted = await encrypt(value);
      } catch {
        throw new Error('Secure storage is unavailable for the dictation key.');
      }
      if (!Buffer.isBuffer(encrypted) || !encrypted.length || encrypted.length > 65536) {
        throw new Error('Secure storage is unavailable for the dictation key.');
      }
      await fs.mkdir(dataDir, { recursive: true });
      const temporary = keyFile + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(temporary, encrypted, { mode: 0o600, flag: 'wx', flush: true });
        await fs.rename(temporary, keyFile);
      } finally {
        await fs.rm(temporary, { force: true });
      }
      return { configured: true };
    });
    mutations = next.catch(() => {});
    return next;
  }

  async function transcribe(wav, { signal, model = defaultOpenAiModel } = {}) {
    signal?.throwIfAborted();
    if (!openAiModels.some(option => option.id === model)) throw new Error('Choose a supported OpenAI dictation model in Settings.');
    const audio = readWav(wav);
    if (!audio.bytes) return { text: '' };
    await mutations;
    const encrypted = await readEncryptedKey();
    if (!encrypted) throw new Error('Add an OpenAI API key in Settings → Personalization → Dictation.');
    let key;
    try {
      key = readKey(await decrypt(encrypted));
    } catch {
      throw new Error('The saved dictation key could not be unlocked. Save your key again.');
    }
    signal?.throwIfAborted();
    const body = new FormData();
    body.set('model', model);
    body.set('response_format', 'json');
    body.set('file', new Blob([audio.bytes], { type: 'audio/wav' }), 'dictation.wav');
    const timeout = AbortSignal.timeout(15000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        requestSignal.throwIfAborted();
        response = await fetch(endpoint, {
          method: 'POST', body, headers: { Authorization: 'Bearer ' + key },
          redirect: 'error', credentials: 'omit', signal: requestSignal,
        });
        if (response.ok) break;
        await response.body?.cancel().catch(() => {});
        if (!transientStatuses.has(response.status)) break;
      }
    } catch {
      signal?.throwIfAborted();
      if (timeout.aborted) throw new Error('OpenAI dictation timed out. Try again.');
      throw new Error('Could not reach OpenAI dictation or read its response. Try again.');
    }
    signal?.throwIfAborted();
    if (response.status === 401 || response.status === 403) {
      throw new Error('OpenAI rejected the dictation key. Check the key and its project permissions.');
    }
    if (response.status === 404) throw new Error('OpenAI could not find the selected dictation model. Check model access or choose another model in Settings.');
    if (response.status === 429) throw new Error('OpenAI dictation reached an API rate or billing limit.');
    if (!response.ok) throw new Error('OpenAI could not transcribe this audio (HTTP ' + response.status + '). Try again.');
    const result = await response.json().catch(() => null);
    signal?.throwIfAborted();
    if (timeout.aborted) throw new Error('OpenAI dictation timed out. Try again.');
    if (typeof result?.text !== 'string' || result.text.length > 131072) {
      throw new Error('OpenAI returned an unreadable transcription response. Try again.');
    }
    return { text: result.text.trim().replace(/\s+/g, ' ') };
  }

  return { status, setKey, transcribe };
}

module.exports = { createCloudDictation, defaultOpenAiModel, openAiModels, openAiPricingUrl };
