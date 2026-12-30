'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const { cloudPieces, createSegments, joinTranscript, makeWav, insertTranscript, mergeTranscript } = require('../renderer/dictation');
const { createTranscriber } = require('./index');
const { ensureRuntime, listLocalModels, downloadLocalModel, localModelIds } = require('./runtime');
const { readWav } = require('./wav');

test('microphone waveform tracks 50 ms levels in order and bounds its history', () => {
  const { appendLevels } = require('../renderer/dictation');
  const levels = [];
  const samples = new Int16Array(1600);
  samples.fill(4000, 800);
  appendLevels(levels, samples);
  assert.deepEqual(levels, [0, 1]);
  appendLevels(levels, new Int16Array(800 * 512).fill(-500));
  assert.equal(levels.length, 512);
  assert.ok(levels.every(value => value > 0 && value < 1));
});


function collect() {
  const chunks = [];
  const segments = createSegments((wav, overlap) => chunks.push({ ...readWav(wav), overlap }));
  return { chunks, segments };
}

test('dictation sends completed phrases during recording and flushes the remainder at stop', () => {
  const { chunks, segments } = collect();
  const block = value => new Int16Array(1600).fill(value);
  for (let i = 0; i < 49; i++) segments.add(block(1000));
  segments.add(block(0));
  assert.equal(chunks.length, 0);
  segments.add(block(0));
  assert.deepEqual(chunks.map(({ seconds, overlap }) => [seconds, overlap]), [[5.1, false]]);
  segments.add(block(2000));
  segments.finish();
  assert.deepEqual(chunks.map(({ seconds, overlap }) => [seconds, overlap]), [[5.1, false], [.1, false]]);
  assert.equal(chunks[1].bytes.readInt16LE(44), 2000);
});

test('OpenAI dictation keeps a sentence whole through short pauses', () => {
  const chunks = [];
  const segments = createSegments(wav => chunks.push(readWav(wav).seconds), 0, () => cloudPieces);
  const speak = seconds => { for (let i = 0; i < seconds * 10; i++) segments.add(new Int16Array(1600).fill(1000)); };
  const rest = seconds => { for (let i = 0; i < seconds * 10; i++) segments.add(new Int16Array(1600)); };
  speak(20); rest(1); speak(8); rest(.3); speak(3);
  assert.deepEqual(chunks, [], 'a short pause or an early one does not cut');
  rest(1);
  assert.deepEqual(chunks, [32.9]);
  speak(76);
  assert.deepEqual(chunks, [32.9, 75], 'speech without a pause is still cut eventually');
});

test('a forced cut overlaps samples once and avoids sending overlap alone at stop', () => {
  const { chunks, segments } = collect();
  for (let i = 0; i < 70; i++) segments.add(new Int16Array(1600).fill(1000 + i));
  assert.deepEqual(chunks.map(({ seconds, overlap }) => [seconds, overlap]), [[7, false]]);
  segments.finish();
  assert.equal(chunks.length, 1);
  segments.add(new Int16Array(1600).fill(2100));
  segments.finish();
  assert.deepEqual(chunks.map(({ seconds, overlap }) => [seconds, overlap]), [[7, false], [.75, true]]);
  assert.deepEqual(chunks[1].bytes.subarray(44, 44 + 20800), chunks[0].bytes.subarray(-20800));
  assert.equal(chunks[1].bytes.readInt16LE(44 + 20800), 2100);
});

test('a silent remainder does not replay the previous audio and quiet new speech is still sent', () => {
  const { chunks, segments } = collect();
  segments.add(new Int16Array(7 * 16000).fill(1000));
  segments.add(new Int16Array(1600).fill(8));
  segments.finish();
  assert.deepEqual(chunks.map(({ seconds, overlap }) => [seconds, overlap]), [[7, false]]);
  segments.add(new Int16Array(1600).fill(9));
  segments.finish();
  assert.deepEqual(chunks.map(({ seconds, overlap }) => [seconds, overlap]), [[7, false], [.1, false]]);
});

test('transcript merging removes overlaps without dropping repeated words across pauses', () => {
  assert.equal(joinTranscript('Open the blue folder', 'Blue folder, then check the notes.', true),
    'Open the blue folder, then check the notes.');
  assert.equal(joinTranscript('Wait.', 'Wait again.', false), 'Wait. Wait again.');
  assert.equal(joinTranscript('Previous phrase.', '', true), 'Previous phrase.');
  assert.equal(joinTranscript('You can use sub-agents if you want.', 'of agents if you want to help.', true),
    'You can use sub-agents if you want to help.');
  assert.equal(joinTranscript('You can use sub-agents if you want.', 'of agents if you want.', true),
    'You can use sub-agents if you want.');
  assert.equal(joinTranscript('You can use sub-agents if you want.', 'No, agents if you want.', true),
    'You can use sub-agents if you want. No, agents if you want.');
  assert.equal(joinTranscript('We will try it again.', 'No we will try it again.', true),
    'We will try it again. No we will try it again.');
  assert.equal(joinTranscript('We chose blue', 'blue-green paint.', true), 'We chose blue-green paint.');
  assert.equal(joinTranscript('Pause…', 'pause… then continue.', true), 'Pause… then continue.');
  assert.equal(joinTranscript('We can run it again.', 'We can run it again.', false),
    'We can run it again. We can run it again.');
});

test('dictation inserts at the current caret or replaces the selection without losing surrounding text', () => {
  const input = new EventTarget();
  const insertions = [];
  input.setRangeText = (...range) => insertions.push(range);
  let updates = 0;
  input.addEventListener('input', event => {
    assert.equal(event.bubbles, true);
    updates++;
  });

  Object.assign(input, { value: 'left right', selectionStart: 4, selectionEnd: 4 });
  insertTranscript(input, 'spoken');
  Object.assign(input, { value: 'left old right', selectionStart: 5, selectionEnd: 8 });
  insertTranscript(input, 'replacement');
  Object.assign(input, { value: 'left.', selectionStart: 4, selectionEnd: 4 });
  insertTranscript(input, 'spoken');
  Object.assign(input, { value: 'right', selectionStart: 0, selectionEnd: 0 });
  insertTranscript(input, 'spoken');
  Object.assign(input, { value: 'left', selectionStart: 4, selectionEnd: 4 });
  insertTranscript(input, 'spoken');
  insertTranscript(input, '');

  assert.deepEqual(insertions, [
    [' spoken', 4, 4, 'end'],
    ['replacement', 5, 8, 'end'],
    [' spoken', 4, 4, 'end'],
    ['spoken ', 0, 0, 'end'],
    [' spoken', 4, 4, 'end'],
  ]);
  assert.equal(updates, 5);
  assert.deepEqual(mergeTranscript('left old right', 5, 8, 'replacement'), {
    value: 'left replacement right', selectionStart: 16,
  });
});

const rendererScript = readFileSync(require.resolve('../renderer/dictation'), 'utf8');
const composerKey = (conversationId, agentId = null) => JSON.stringify([conversationId, agentId]);

function rendererDictation(t, { onOpen, onAudioGraph, onSuspend } = {}) {
  const events = [];
  const captures = [];
  let opens = 0;
  let live = 0;
  class AudioContext {
    constructor() { onAudioGraph?.(); }
    audioWorklet = { addModule: async () => {} };
    async suspend() { onSuspend?.(this.state); this.state = 'suspended'; }
    async resume() { this.state = 'running'; }
    async close() { this.state = 'closed'; }
    createMediaStreamSource() {
      return { connect: node => node, disconnect() {} };
    }
  }
  class AudioWorkletNode {
    constructor() { captures.push(this.port); }
    port = {
      postMessage: () => this.port.onmessage({ data: null }),
      close() {},
    };
    connect() {}
    disconnect() {}
  }
  async function getUserMedia() {
    opens++;
    await onOpen?.(opens);
    assert.equal(live, 0, 'the previous microphone track should be stopped first');
    live++;
    events.push('open');
    const track = Object.assign(new EventTarget(), { readyState: 'live', stop() {
      assert.equal(this.readyState, 'live');
      this.readyState = 'ended';
      live--;
      events.push('stop');
    } });
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  }
  const window = Object.assign(new EventTarget(), {
    AudioContext, AudioWorkletNode, requestAnimationFrame: setImmediate, cancelAnimationFrame: clearImmediate,
  });
  const element = () => Object.assign(new EventTarget(), {
    classList: { add() {} }, dataset: {}, replaceChildren() {}, setAttribute() {},
  });
  runInNewContext(rendererScript, {
    window, AudioContext, AudioWorkletNode, Event, DOMException, setTimeout, clearTimeout, crypto: { randomUUID },
    document: { baseURI: 'file:///renderer/index.html', createElementNS: element }, URL,
    navigator: { mediaDevices: { getUserMedia } },
  });
  t.after(() => window.dispatchEvent(new Event('pagehide')));
  return {
    ...window.convokeDictation, events,
    get opens() { return opens; },
    attach(options) {
      const button = element();
      const view = window.convokeDictation.attach({ button, prepare() {}, cancelAudio() {}, ...options });
      return { button, view };
    },
    sample(frames = 1600, level = 1500) { captures.at(-1).onmessage({ data: new Int16Array(frames).fill(level) }); },
  };
}

test('stopping after an overlapped cut saves the spoken sentence once with either pause trim setting', async t => {
  for (const trimSilence of [false, true]) {
    await t.test('trim pauses ' + (trimSilence ? 'on' : 'off'), async t => {
      const dictation = rendererDictation(t);
      const durations = [];
      const transcripts = [];
      const phrase = 'You can use sub-agents if you want.';
      const { view } = dictation.attach({
        async transcribe({ wav }) {
          durations.push(readWav(wav, { trimSilence }).seconds);
          return { text: durations.length === 1 ? phrase : 'of agents if you want to.' };
        },
        onTranscript: text => transcripts.push(text),
      });
      await view.toggle();
      dictation.sample(22400, 0);
      dictation.sample(88000);
      dictation.sample(1600, 0);
      dictation.sample(1600, 0);
      assert.equal(await view.finish(), phrase);
      assert.deepEqual(transcripts, [phrase]);
      assert.deepEqual(durations, [trimSilence ? 6.35 : 7]);
    });
  }
});

test('the OpenAI engine records one long piece and hands each later piece the words before it', async t => {
  const dictation = rendererDictation(t);
  const sent = [];
  const { view } = dictation.attach({
    prepare: async () => ({ engine: 'openai' }),
    transcribe: async ({ wav, context }) => {
      sent.push({ seconds: readWav(wav).seconds, context });
      return { text: sent.length === 1 ? 'First thought,' : 'and the rest of it.' };
    },
    onTranscript() {},
  });
  await view.toggle();
  dictation.sample(31 * 16000);
  for (let i = 0; i < 10; i++) dictation.sample(1600, 0);
  dictation.sample(8 * 16000);
  assert.equal(await view.finish(), 'First thought, and the rest of it.');
  assert.deepEqual(sent, [{ seconds: 31.6, context: undefined }, { seconds: 8.4, context: 'First thought,' }]);
});

test('an empty chunk does not hide speech repeated after it', async t => {
  const dictation = rendererDictation(t);
  const results = ['Try again.', '', 'Try again.'];
  const { view } = dictation.attach({
    transcribe: async () => ({ text: results.shift() }),
    onTranscript() {},
  });
  await view.toggle();
  dictation.sample(7 * 16000);
  dictation.sample(7 * 16000);
  dictation.sample();
  assert.equal(await view.finish(), 'Try again. Try again.');
  assert.deepEqual(results, []);
});

test('switching a composer key leaves the original capture running and restores its Stop button', async t => {
  const dictation = rendererDictation(t);
  const source = composerKey('first');
  const destination = composerKey('second');
  let shown = source;
  const final = [];
  const { button, view } = dictation.attach({ key: () => shown,
    transcribe: async () => ({ text: 'recognized' }), onTranscript: (text, key) => final.push([key, text]),
  });
  await view.toggle();
  dictation.sample();
  assert.equal(button.title, 'Stop recording and transcribe');
  shown = destination;
  view.refresh();
  assert.equal(button.title, 'Start dictation');
  assert.equal(await view.finish(), '');
  assert.deepEqual(dictation.events, ['open']);
  shown = source;
  view.refresh();
  assert.equal(button.title, 'Stop recording and transcribe');
  shown = destination;
  view.refresh();
  assert.equal(await dictation.finish(source), 'recognized');
  assert.deepEqual(final, [[source, 'recognized']]);
  assert.deepEqual(dictation.events, ['open', 'stop']);
});

test('handoff saves a detached composer transcript before opening the next microphone', async t => {
  const dictation = rendererDictation(t);
  const source = composerKey('first', 'worker');
  const destination = composerKey('second');
  const recognition = Promise.withResolvers();
  const recognizing = Promise.withResolvers();
  const status = [];
  const unsubscribe = dictation.subscribe(value => status.push(value ? [value.key, value.state] : null));
  const first = dictation.attach({ key: source,
    transcribe() { recognizing.resolve(); return recognition.promise; },
    onTranscript: (text, key) => dictation.events.push([key, text]),
  }).view;
  await first.toggle();
  dictation.sample();
  first.dispose();
  const reopened = dictation.attach({ key: source }).view;
  assert.equal(reopened.recording, true);
  reopened.dispose();

  const next = dictation.attach({ key: destination }).view;
  const starting = next.toggle();
  await recognizing.promise;
  assert.equal(next.state, 'requesting');
  assert.equal(dictation.opens, 1);
  assert.deepEqual(status, [null, [source, 'requesting'], [source, 'recording'], [source, 'transcribing']]);

  recognition.resolve({ text: 'first draft' });
  await starting;
  assert.equal(next.recording, true);
  assert.deepEqual(dictation.events, ['open', 'stop', [source, 'first draft'], 'open']);
  assert.deepEqual(status.slice(-2), [[destination, 'requesting'], [destination, 'recording']]);
  unsubscribe();
  next.cancel();
  assert.deepEqual(status.at(-1), [destination, 'recording']);
});

test('superseded or cancelled queued dictation starts do not open a microphone', async t => {
  const dictation = rendererDictation(t);
  const recognition = Promise.withResolvers();
  const first = dictation.attach({ key: composerKey('first'), transcribe: () => recognition.promise, onTranscript() {} }).view;
  const second = dictation.attach({ key: composerKey('second') }).view;
  const third = dictation.attach({ key: composerKey('third') }).view;
  await first.toggle();
  dictation.sample();
  const secondStart = second.toggle();
  const thirdStart = third.toggle();
  await secondStart;
  assert.equal(second.state, 'idle');
  assert.equal(third.state, 'requesting');
  await third.toggle();
  await thirdStart;
  recognition.resolve({ text: 'first draft' });
  assert.equal(await first.finish(), 'first draft');
  assert.deepEqual(dictation.events, ['open', 'stop']);
});

test('a failed handoff keeps partial speech in the old draft and reports the error there', async t => {
  const dictation = rendererDictation(t);
  const source = composerKey('first');
  const failure = new Error('Transcription unavailable');
  let chunks = 0;
  const errors = [];
  const first = dictation.attach({ key: source,
    async transcribe() {
      if (++chunks === 1) return { text: 'recognized first phrase' };
      throw failure;
    },
    onTranscript: (text, key) => dictation.events.push([key, text]),
    onError: (error, key) => errors.push([key, error]),
  }).view;
  const second = dictation.attach({ key: composerKey('second') }).view;
  await first.toggle();
  dictation.sample(7 * 16000);
  dictation.sample();
  await second.toggle();
  assert.deepEqual(dictation.events, ['open', 'stop', [source, 'recognized first phrase'], 'open']);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], source);
  assert.equal(errors[0][1].cause, failure);
  assert.match(errors[0][1].message, /^Part of your dictation was saved in your draft\./);
  assert.equal(second.recording, true);
});

test('cancelling during microphone permission waits for the late track to close before reopening', async t => {
  const requested = Promise.withResolvers();
  const permission = Promise.withResolvers();
  const nextGraph = Promise.withResolvers();
  let graphs = 0;
  const dictation = rendererDictation(t, {
    onOpen: count => {
      if (count === 1) {
        requested.resolve();
        return permission.promise;
      }
    },
    onAudioGraph: () => { if (++graphs === 2) nextGraph.resolve(); },
  });
  const first = dictation.attach({ key: composerKey('first') }).view;
  const second = dictation.attach({ key: composerKey('second') }).view;
  const firstStart = first.toggle();
  await requested.promise;
  first.cancel();
  await assert.rejects(firstStart, { name: 'AbortError' });

  const secondStart = second.toggle();
  await nextGraph.promise;
  await new Promise(setImmediate);
  assert.equal(dictation.opens, 1);
  permission.resolve();
  await secondStart;
  assert.deepEqual(dictation.events, ['open', 'stop', 'open']);
  assert.equal(second.recording, true);
});

const audibleWav = () => makeWav(new Int16Array(1600).fill(1000));
const timedOut = () => Object.assign(new Error('Local voice transcription timed out.'), { code: 'DICTATION_TIMEOUT' });

function wavWithLevels(...levels) {
  const length = levels.reduce((samples, [seconds]) => samples + seconds * 16000, 0);
  const samples = new Int16Array(length);
  let offset = 0;
  for (const [seconds, level] of levels) {
    const end = offset + seconds * 16000;
    samples.fill(level, offset, end);
    offset = end;
  }
  return makeWav(samples);
}

test('pause trimming shortens only gaps longer than one second and preserves the PCM format', () => {
  const wav = wavWithLevels([.2, 500], [.6, 0], [.2, -300], [1, 0], [.2, 500], [1.6, 12], [.2, -300]);
  const expected = wavWithLevels([.2, 500], [.6, 0], [.2, -300], [1, 0], [.2, 500], [.75, 12], [.2, -300]);
  assert.deepEqual(readWav(wav).bytes, Buffer.from(wav));
  const trimmed = readWav(wav, { trimSilence: true });
  assert.equal(trimmed.seconds, 3.15);
  assert.deepEqual(trimmed.bytes, Buffer.from(expected));
  assert.deepEqual(readWav(trimmed.bytes), trimmed);
});

test('pause trimming preserves low-level recordings and isolated transients', () => {
  const lowLevel = wavWithLevels([2, 12]);
  assert.deepEqual(readWav(lowLevel, { trimSilence: true }), readWav(lowLevel));
  const samples = new Int16Array(32000);
  samples[0] = 500;
  samples[16000] = -17;
  samples[31999] = -300;
  const transient = makeWav(samples);
  assert.deepEqual(readWav(transient, { trimSilence: true }), readWav(transient));
  assert.deepEqual(readWav(wavWithLevels([2, 0]), { trimSilence: true }), { bytes: null, seconds: 0 });
});

test('the optional pause trim applies to both local and OpenAI dictation', async () => {
  const wav = wavWithLevels([1.4, 0], [.2, 500], [1.2, 0]);
  const expected = Buffer.from(wavWithLevels([.75, 0], [.2, 500], [.75, 0]));
  const seen = [];
  let trimSilence = false;
  let model = 'small';
  const transcriber = createTranscriber({
    getModel: () => model,
    getTrimSilence: () => trimSilence,
    prepareRuntime: async () => ({}),
    async runRecognition(_runtime, audio) {
      seen.push(audio.bytes);
      return { text: 'Local transcript' };
    },
    async runCloudRecognition(bytes) {
      seen.push(bytes);
      return { text: 'OpenAI transcript' };
    },
  });

  await transcriber.transcribe(wav);
  trimSilence = true;
  await transcriber.transcribe(wav);
  model = 'openai';
  await transcriber.transcribe(wav);
  assert.deepEqual(seen, [Buffer.from(wav), expected, expected]);
});

test('startup checks the installed accelerator and retries selection when recording starts', async () => {
  const runtime = { accelerated: true };
  const requests = [];
  const transcriber = createTranscriber({
    async prepareRuntime(options) {
      requests.push(options);
      return options?.installedOnly ? null : runtime;
    },
    async runRecognition(selected) {
      assert.equal(selected, runtime);
      return { text: 'Recognized' };
    },
  });
  transcriber.warmInstalled();
  transcriber.warmInstalled();
  assert.deepEqual(requests, [{ modelId: 'auto', installedOnly: true }]);
  assert.deepEqual(await transcriber.transcribe(audibleWav()), { text: 'Recognized' });
  assert.deepEqual(requests, [{ modelId: 'auto', installedOnly: true }, { modelId: 'auto' }]);
});

test('an unavailable GPU retries its audio with the CPU runtime and keeps that runtime for the next chunk', async () => {
  const accelerated = { accelerated: true };
  const cpu = { accelerated: false };
  const prepared = [];
  const attempted = [];
  const transcriber = createTranscriber({
    async prepareRuntime(options) {
      prepared.push(options);
      return options?.cpuOnly ? cpu : accelerated;
    },
    async runRecognition(runtime, audio) {
      attempted.push({ runtime, audio });
      if (runtime.accelerated) throw Object.assign(new Error('Device unavailable'), { code: 'DICTATION_ACCELERATOR_UNAVAILABLE' });
      return { text: 'Recognized' };
    },
  });

  assert.deepEqual(await transcriber.transcribe(audibleWav()), { text: 'Recognized' });
  assert.deepEqual(await transcriber.transcribe(audibleWav()), { text: 'Recognized' });
  assert.deepEqual(prepared, [{ modelId: 'auto' }, { modelId: 'auto', cpuOnly: true }]);
  assert.deepEqual(attempted.map(({ runtime }) => runtime), [accelerated, cpu, cpu]);
  assert.equal(attempted[0].audio, attempted[1].audio);
});

test('a CUDA timeout switches to CPU with the same complete audio and a bounded deadline', async () => {
  const accelerator = { accelerated: true };
  const cpu = { accelerated: false };
  const attempts = [];
  const transcriber = createTranscriber({ prepareRuntime: async options => options?.cpuOnly ? cpu : accelerator,
    async runRecognition(runtime, audio, _signal, timeout) {
      attempts.push({ runtime, audio, timeout });
      if (runtime.accelerated) throw timedOut();
      return { text: 'Recovered transcript' };
    },
  });

  assert.deepEqual(await transcriber.transcribe(audibleWav()), { text: 'Recovered transcript' });
  assert.deepEqual(attempts.map(attempt => [attempt.runtime, attempt.timeout]), [[accelerator, 6500], [cpu, 8000]]);
  assert.equal(attempts[0].audio, attempts[1].audio);
});

test('CPU transcriptions report a timeout without re-running the same failed chunk', async () => {
  let failure = timedOut();
  let attempts = 0;
  const transcriber = createTranscriber({ prepareRuntime: async () => ({}),
    async runRecognition() { attempts++; throw failure; },
  });

  await assert.rejects(transcriber.transcribe(audibleWav()), failure);
  assert.equal(attempts, 1);
  failure = new Error('Cannot open model');
  await assert.rejects(transcriber.transcribe(audibleWav()), failure);
  assert.equal(attempts, 2);
});

test('a saved GPU runtime checks available memory before it starts a process', async () => {
  const accelerator = { accelerated: true, device: 0 };
  const cpu = { accelerated: false };
  const requests = [];
  const transcriber = createTranscriber({
    async prepareRuntime(options) {
      requests.push(options);
      return options?.cpuOnly ? cpu : accelerator;
    },
    async checkAccelerator(runtime) {
      assert.equal(runtime, accelerator);
      return false;
    },
    async runRecognition(runtime) {
      assert.equal(runtime, cpu);
      return { text: 'CPU result' };
    },
  });
  assert.deepEqual(await transcriber.transcribe(audibleWav()), { text: 'CPU result' });
  assert.deepEqual(requests, [{ modelId: 'auto' }, { modelId: 'auto', cpuOnly: true }]);
});

test('changing the speech model chooses the current runtime and OpenAI requires explicit selection', async () => {
  let model = 'openai';
  const calls = [];
  const transcriber = createTranscriber({
    getModel: () => model,
    async prepareRuntime(options) {
      calls.push(['prepare', options]);
      return { accelerated: options.modelId === 'turbo' };
    },
    async runRecognition(runtime) {
      calls.push(['local', runtime.accelerated]);
      return { text: 'Local' };
    },
    async runCloudRecognition(wav, { signal }) {
      calls.push(['cloud']);
      assert.equal(signal?.aborted, false);
      assert.deepEqual(wav, readWav(audibleWav()).bytes);
      return { text: 'OpenAI' };
    },
  });

  transcriber.warmInstalled();
  await transcriber.prepare();
  assert.deepEqual(await transcriber.transcribe(audibleWav(), { requestId: randomUUID() }), { text: 'OpenAI' });
  assert.deepEqual(calls, [['cloud']]);
  model = 'small';
  assert.deepEqual(await transcriber.transcribe(audibleWav()), { text: 'Local' });
  model = 'turbo';
  assert.deepEqual(await transcriber.transcribe(audibleWav()), { text: 'Local' });
  model = 'medium';
  assert.deepEqual(await transcriber.transcribe(audibleWav()), { text: 'Local' });
  assert.deepEqual(calls, [['cloud'], ['prepare', { modelId: 'small' }], ['local', false],
    ['prepare', { modelId: 'turbo' }], ['local', true], ['prepare', { modelId: 'medium' }], ['local', false]]);
});

test('an installed model download refreshes Automatic selection', async () => {
  let model = 'small';
  const transcriber = createTranscriber({
    async prepareRuntime() { return { modelId: model }; },
    async runRecognition(runtime) { return { text: runtime.modelId }; },
  });
  assert.deepEqual(await transcriber.transcribe(audibleWav()), { text: 'small' });
  model = 'turbo';
  transcriber.refreshInstalledModels();
  assert.deepEqual(await transcriber.transcribe(audibleWav()), { text: 'turbo' });
});

test('the local catalog lists missing weights and recording never downloads them implicitly', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-whisper-test-'));
  const original = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  t.after(async () => {
    if (original === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = original;
    await fs.rmdir(root);
  });
  const models = await listLocalModels();
  assert.ok(models.length > 2);
  assert.deepEqual(models.map(model => model.id), localModelIds);
  assert.ok(models.every(model => model.installed === false && model.sizeBytes > 0));
  assert.equal(await ensureRuntime({ installedOnly: true, cpuOnly: true }), null);
  await assert.rejects(ensureRuntime({ cpuOnly: true }), /Download a Whisper model/);
  await assert.rejects(ensureRuntime({ modelId: 'base' }), /Download Whisper Base/);
  await assert.rejects(downloadLocalModel('../outside'), /Unknown Whisper model/);
  assert.deepEqual(await fs.readdir(root), []);
});

test('overlapping dictations serialize native work and scheduled chunks can be cancelled', async () => {
  const firstChild = Promise.withResolvers();
  const firstStarted = Promise.withResolvers();
  const first = randomUUID();
  const waiting = randomUUID();
  let calls = 0;
  const transcriber = createTranscriber({ prepareRuntime: async () => ({}),
    async runRecognition() {
      calls++;
      if (calls === 1) {
        firstStarted.resolve();
        await firstChild.promise;
        throw timedOut();
      }
      return { text: 'Next chunk' };
    },
  });

  const started = transcriber.transcribe(audibleWav(), { requestId: first });
  await firstStarted.promise;
  const queued = transcriber.transcribe(audibleWav(), { requestId: waiting });
  const next = transcriber.transcribe(audibleWav(), { requestId: randomUUID() });
  transcriber.cancel(waiting);
  transcriber.cancel(first);
  await assert.rejects(queued, { name: 'AbortError' });
  await assert.rejects(started, { name: 'AbortError' });
  assert.equal(calls, 1);
  firstChild.resolve();
  assert.deepEqual(await next, { text: 'Next chunk' });
  assert.equal(calls, 2);
});

test('a silent tail after a natural pause and a failed graph suspend do not flag a partial draft', async t => {
  const mic = rendererDictation(t, { onSuspend(state) { if (state === 'running') throw new Error('Already closed'); } });
  const received = [];
  const { view } = mic.attach({
    async transcribe() { received.push('chunk'); return { text: 'Every word.' }; },
    onTranscript: text => received.push(text), onError: assert.fail,
  });
  await view.toggle();
  mic.sample(5 * 16000);
  mic.sample(3200, 0);
  mic.sample(120, 0);
  assert.equal(await view.finish(), 'Every word.');
  assert.deepEqual(received, ['chunk', 'Every word.']);
});

test('tiny audible tails are padded without dropping the last word', async t => {
  const mic = rendererDictation(t);
  const durations = [];
  const { view } = mic.attach({
    async transcribe({ wav }) {
      const audio = readWav(wav);
      durations.push(audio.seconds);
      if (audio.seconds < 0.1) throw new Error('Too short');
      return { text: durations.length === 1 ? 'The last' : 'word.' };
    },
    onTranscript() {}, onError: assert.fail,
  });
  await view.toggle();
  mic.sample(5 * 16000);
  mic.sample(3200, 0);
  mic.sample(400, 9);
  assert.equal(await view.finish(), 'The last word.');
  assert.deepEqual(durations, [5.2, 0.25]);
});

test('dictation preserves the initial caret across focus changes and avoids splitting contractions', async t => {
  const dictation = rendererDictation(t);
  const value = "I don't want to lose this.";
  const input = {
    value, selectionStart: value.length, selectionEnd: value.length,
    setRangeText(text, start, end) { this.value = this.value.slice(0, start) + text + this.value.slice(end); },
    dispatchEvent() {},
  };
  const { view } = dictation.attach({ input, transcribe: async () => ({ text: 'Continue.' }) });
  await view.toggle();
  dictation.sample();
  input.selectionStart = input.selectionEnd = 5;
  await view.finish();
  assert.equal(input.value, value + ' Continue.');
  assert.equal(mergeTranscript(value, 5, 5, 'Continue.', { value, start: 5, end: 5 }).value, input.value);
  assert.equal(mergeTranscript('New draft', 9, 9, 'Continue.', { value, start: 0, end: 5 }).value, 'New draft Continue.');
  assert.equal(mergeTranscript(value, 0, 0, 'do', { value, start: 2, end: 7 }).value, 'I do want to lose this.');
});

test('a second mic click cancels during permission and before the first audio block', async t => {
  const permission = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const dictation = rendererDictation(t, { onOpen() { requested.resolve(); return permission.promise; } });
  const { view, button } = dictation.attach({ transcribe: () => assert.fail('cancelled') });
  const start = view.toggle();
  await requested.promise;
  button.dispatchEvent(new Event('click'));
  await assert.rejects(start, { name: 'AbortError' });
  assert.equal(view.state, 'idle');
  permission.resolve();
  await view.toggle();
  assert.match(button.title, /Cancel/);
  button.dispatchEvent(new Event('click'));
  assert.equal(view.state, 'idle');
  assert.deepEqual(dictation.events, ['open', 'stop', 'open', 'stop']);
});

test('queue waits for the final speech and appends once without replacing the selected draft', async t => {
  const mic = rendererDictation(t);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const input = {
    value: 'My typed draft.', selectionStart: 3, selectionEnd: 8,
    setRangeText(text, start, end) { this.value = this.value.slice(0, start) + text + this.value.slice(end); },
    dispatchEvent() {},
  };
  let calls = 0;
  const { view } = mic.attach({ input, transcribe: async () => {
    if (++calls === 1) return { text: 'First part.' };
    started.resolve();
    return pending.promise;
  } });
  await view.toggle();
  mic.sample(7 * 16000);
  mic.sample();
  const stopping = view.finish();
  await started.promise;
  const queue = view.finish({ append: true });
  assert.equal(input.value, 'My typed draft.');
  input.value += ' More typing.';
  pending.resolve({ text: 'Last words.' });
  await Promise.all([stopping, queue]);
  assert.equal(input.value, 'My typed draft. More typing. First part. Last words.');
  assert.equal(calls, 2);
  assert.equal(view.state, 'idle');
});
