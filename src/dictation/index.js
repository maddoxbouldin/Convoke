'use strict';

const { spawn } = require('node:child_process');
const { addAbortListener } = require('node:events');
const os = require('node:os');
const { ensureRuntime, acceleratorReady, localModelIds } = require('./runtime');
const { readWav } = require('./wav');

const timeoutCode = 'DICTATION_TIMEOUT';
const acceleratorCode = 'DICTATION_ACCELERATOR_UNAVAILABLE';

function recognize(runtime, audio, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const threads = String(Math.max(1, Math.min(8, os.availableParallelism())));
    // Keep five seconds of padding for the shorter encoder window.
    const shortFrames = Math.ceil((audio.seconds + 5) * 50 / 64) * 64;
    const context = shortFrames < 1500 ? String(Math.max(384, shortFrames)) : '0';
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

function createTranscriber({ prepareRuntime = ensureRuntime, runRecognition = recognize,
  checkAccelerator = acceleratorReady, getModel = () => 'auto', getTrimSilence = () => false, runCloudRecognition } = {}) {
  const active = new Map();
  const prepared = new Map();
  const preflight = new Map();
  let recognitionTail = Promise.resolve();

  function selectedModel() {
    const model = getModel();
    return model === 'openai' || localModelIds.includes(model) ? model : 'auto';
  }

  function warmInstalled() {
    const model = selectedModel();
    if (model === 'openai') return;
    if (!prepared.has(model) && !preflight.has(model)) {
      preflight.set(model, prepareRuntime({ modelId: model, installedOnly: true }).catch(() => null));
    }
  }

  function prepareModel(model, cpuOnly = false) {
    const key = cpuOnly ? 'cpu:' + model : model;
    if (!prepared.has(key)) {
      const job = Promise.resolve(cpuOnly ? null : preflight.get(model)).then(installed =>
        installed ?? prepareRuntime({ modelId: model, ...(cpuOnly && { cpuOnly: true }) })
      ).catch(error => {
        if (prepared.get(key) === job) prepared.delete(key);
        throw error;
      });
      prepared.set(key, job);
    }
    return prepared.get(key);
  }

  function prepare() {
    const model = selectedModel();
    return model === 'openai' ? Promise.resolve() : prepareModel(model);
  }

  async function prepareCpu(model) {
    const previous = prepared.get(model);
    const cpu = await prepareModel('auto', true);
    if (previous && prepared.get(model) === previous) prepared.set(model, Promise.resolve(cpu));
    return cpu;
  }

  function refreshInstalledModels() {
    prepared.clear();
    preflight.clear();
  }

  async function enqueue(audio, signal, context) {
    const model = selectedModel();
    if (model === 'openai') {
      signal?.throwIfAborted();
      if (!runCloudRecognition) throw new Error('OpenAI dictation is unavailable.');
      return runCloudRecognition(audio.bytes, { signal, ...(typeof context === 'string' && context && { context }) });
    }
    // Each CLI invocation loads the model and uses several CPU threads. Serialize chunks
    // across chat lanes so simultaneous recordings do not contend for the same resources.
    const work = recognitionTail.then(async () => {
      signal?.throwIfAborted();
      let runtime = await prepareModel(model);
      if (runtime.accelerated && !await checkAccelerator(runtime)) runtime = await prepareCpu(model);
      signal?.throwIfAborted();
      const cpuTimeout = selected => ['medium', 'turbo', 'large-v3'].includes(selected.modelId)
        ? Math.max(16000, (audio.seconds * 2.3 + 7) * 1000) : Math.max(8000, (audio.seconds * 1.25 + 6) * 1000);
      const timeout = runtime.accelerated ? Math.max(6500, (audio.seconds * .65 + 4.5) * 1000) : cpuTimeout(runtime);
      try {
        return await runRecognition(runtime, audio, signal, timeout);
      } catch (error) {
        signal?.throwIfAborted();
        if (!runtime.accelerated || error.code !== acceleratorCode && error.code !== timeoutCode) throw error;
        // Keep the complete audio and switch engines when CUDA fails or stalls.
        runtime = await prepareCpu(model);
        signal?.throwIfAborted();
        return await runRecognition(runtime, audio, signal, cpuTimeout(runtime));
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

  async function transcribe(wav, { requestId, signal, context } = {}) {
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
      const audio = readWav(wav, { trimSilence: getTrimSilence() === true });
      if (!audio.bytes) return { text: '' };
      return await enqueue(audio, signal, context);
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
  return { transcribe, prepare, warmInstalled, refreshInstalledModels, cancel, cancelAll };
}

module.exports = { createTranscriber };
