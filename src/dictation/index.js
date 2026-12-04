'use strict';

const { spawn } = require('node:child_process');
const os = require('node:os');
const { ensureRuntime } = require('./runtime');
const { readWav } = require('./wav');

function recognize(runtime, audio, signal) {
  return new Promise((resolve, reject) => {
    const threads = String(Math.max(1, Math.min(8, os.availableParallelism())));
    // Use a shorter encoder window for quick dictation with five seconds of padding.
    // Longer recordings retain the model's full window.
    const shortFrames = Math.ceil((audio.seconds + 5) * 50 / 64) * 64;
    const context = audio.seconds <= 10 ? String(Math.min(768, Math.max(384, shortFrames))) : '0';
    const args = ['-m', runtime.model, '-l', 'en', '-t', threads, '-ac', context, '-ng', '-nf', '-bs', '1', '-bo', '1',
      '-sns', '-nt', '-np', '-otxt', '-of', '-', '-f', '-'];
    const child = spawn(runtime.executable, args, { cwd: runtime.dir, signal, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let text = '';
    let details = '';
    let failure;
    const timeout = setTimeout(() => {
      failure = new Error('Local voice transcription timed out.');
      child.kill();
    }, Math.max(30000, (audio.seconds * 2 + 15) * 1000));
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (text.length > 131072) {
        failure = new Error('The transcriber returned an unexpectedly large response.');
        child.kill();
      } else text += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { details = (details + chunk).slice(-3000); });
    child.on('error', err => { failure = err; });
    child.stdin.on('error', err => { if (err.code !== 'EPIPE') { failure = err; child.kill(); } });
    child.on('close', code => {
      clearTimeout(timeout);
      if (failure) return reject(failure);
      if (code !== 0 || /^error:/im.test(details)) {
        return reject(new Error('Local voice transcription failed. ' + details.trim().slice(-350)));
      }
      resolve({ text: text.trim().replace(/\s+/g, ' ') });
    });
    child.stdin.end(audio.bytes);
  });
}

function createTranscriber() {
  const active = new Map();
  let preparing;
  function prepare() {
    if (!preparing) {
      preparing = ensureRuntime().catch(err => {
        preparing = undefined;
        throw err;
      });
    }
    return preparing;
  }
  async function transcribe(wav, { requestId, signal } = {}) {
    const controller = requestId === undefined ? null : new AbortController();
    if (controller) {
      if (typeof requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(requestId) || active.has(requestId)) {
        throw new Error('Invalid dictation request.');
      }
      if (active.size >= 4) throw new Error('Wait for the current dictation to finish.');
      active.set(requestId, controller);
      signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    }
    try {
      signal?.throwIfAborted();
      const audio = readWav(wav);
      if (!audio.bytes) return { text: '' };
      const runtime = await prepare();
      signal?.throwIfAborted();
      return await recognize(runtime, audio, signal);
    } finally {
      if (controller) active.delete(requestId);
    }
  }

  function cancel(requestId) {
    active.get(requestId)?.abort();
  }

  function cancelAll() {
    for (const controller of active.values()) controller.abort();
  }
  return { transcribe, prepare, cancel, cancelAll };
}

module.exports = { createTranscriber };
