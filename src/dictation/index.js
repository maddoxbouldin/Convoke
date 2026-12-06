'use strict';

const { spawn } = require('node:child_process');
const { addAbortListener } = require('node:events');
const os = require('node:os');
const { ensureRuntime } = require('./runtime');
const { readWav } = require('./wav');

const timeoutCode = 'DICTATION_TIMEOUT';
const acceleratorCode = 'DICTATION_ACCELERATOR_UNAVAILABLE';

function recognize(runtime, audio, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const threads = String(Math.max(1, Math.min(8, os.availableParallelism())));
    // Use a shorter encoder window for quick dictation with five seconds of padding.
    // Longer recordings retain the model's full window.
    const shortFrames = Math.ceil((audio.seconds + 5) * 50 / 64) * 64;
    const context = audio.seconds <= 10 ? String(Math.min(768, Math.max(384, shortFrames))) : '0';
    const options = runtime.accelerated
      ? ['-t', '4', '-bs', '5', '-bo', '5', ...(runtime.device == null ? [] : ['-dev', String(runtime.device)])]
      : ['-t', threads, '-ac', context, '-ng', '-nf', '-bs', '1', '-bo', '1', '-np'];
    const args = ['-m', runtime.model, '-l', 'en', ...options, '-sns', '-nt', '-otxt', '-of', '-', '-f', '-'];
    const child = spawn(runtime.executable, args, { cwd: runtime.dir, signal, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let text = '';
    let details = '';
    let failure;
    let gpuReady = false;
    const timeout = setTimeout(() => {
      failure ??= Object.assign(new Error('Local voice transcription timed out.'), { code: timeoutCode });
      child.kill();
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (text.length > 131072) {
        failure ??= new Error('The transcriber returned an unexpectedly large response.');
        child.kill();
      } else text += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      const output = details + chunk;
      if (runtime.accelerated && !gpuReady) {
        gpuReady = /whisper_backend_init_gpu: using .+ backend/i.test(output);
        if (/whisper_backend_init_gpu: no (?:suitable )?gpu found/i.test(output)) {
          failure ??= Object.assign(new Error('Accelerated dictation could not use the graphics device.'), { code: acceleratorCode });
          child.kill();
        }
      }
      details = output.slice(-3000);
    });
    child.on('error', err => { failure ??= err; });
    child.stdin.on('error', err => { if (err.code !== 'EPIPE') { failure ??= err; child.kill(); } });
    child.on('close', code => {
      clearTimeout(timeout);
      if (failure) return reject(failure);
      if (runtime.accelerated && (!gpuReady || code !== 0)) {
        return reject(Object.assign(new Error('Accelerated dictation could not use the graphics device.'), { code: acceleratorCode }));
      }
      if (code !== 0 || /^error:/im.test(details)) {
        return reject(new Error('Local voice transcription failed. ' + details.trim().slice(-350)));
      }
      resolve({ text: text.trim().replace(/\s+/g, ' ') });
    });
    child.stdin.end(audio.bytes);
  });
}

function createTranscriber({ prepareRuntime = ensureRuntime, runRecognition = recognize } = {}) {
  const active = new Map();
  let preparing;
  let preflight;
  let recognitionTail = Promise.resolve();

  function warmInstalled() {
    if (!preparing && !preflight) preflight = prepareRuntime({ installedOnly: true }).catch(() => null);
  }

  function prepare() {
    if (!preparing) {
      preparing = (preflight ?? Promise.resolve(null)).then(installed => installed ?? prepareRuntime()).catch(err => {
        preparing = undefined;
        throw err;
      });
    }
    return preparing;
  }

  async function enqueue(audio, signal) {
    // Each CLI invocation loads the model and uses several CPU threads. Serialize chunks
    // across chat lanes so simultaneous recordings do not contend for the same resources.
    const work = recognitionTail.then(async () => {
      signal?.throwIfAborted();
      let runtime = await prepare();
      signal?.throwIfAborted();
      const timeoutMs = Math.max(30000, (audio.seconds * 2 + 15) * 1000);
      try {
        return await runRecognition(runtime, audio, signal, timeoutMs);
      } catch (error) {
        signal?.throwIfAborted();
        if (runtime.accelerated && error.code === acceleratorCode) {
          // Keep the recording available if the device disappears or runs out of memory.
          preparing = prepareRuntime({ cpuOnly: true });
          try {
            runtime = await preparing;
          } catch (error) {
            preparing = undefined;
            throw error;
          }
          signal?.throwIfAborted();
        } else if (error.code !== timeoutCode) throw error;
      }
      try {
        return await runRecognition(runtime, audio, signal, timeoutMs + 15000);
      } catch (error) {
        signal?.throwIfAborted();
        if (error.code !== timeoutCode) throw error;
        throw new Error('Local voice transcription timed out after a retry.', { cause: error });
      }
    });
    recognitionTail = work.catch(() => {});
    if (!signal) return work;
    // Let a cancelled request return immediately even if a different chunk is ahead of it.
    // The serial tail still waits for the native process to close before starting the next one.
    const { promise: aborted, reject } = Promise.withResolvers();
    const listener = addAbortListener(signal, () => reject(signal.reason));
    try { return await Promise.race([work, aborted]); }
    finally { listener[Symbol.dispose](); }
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
      return await enqueue(audio, signal);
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
  return { transcribe, prepare, warmInstalled, cancel, cancelAll };
}

module.exports = { createTranscriber };
