'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { createSegments, joinTranscript, makeWav } = require('../renderer/dictation');
const { createTranscriber } = require('./index');
const { readWav } = require('./wav');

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

test('transcript merging removes overlaps without dropping repeated words across pauses', () => {
  assert.equal(joinTranscript('Open the blue folder', 'Blue folder, then check the notes.', true),
    'Open the blue folder, then check the notes.');
  assert.equal(joinTranscript('Wait.', 'Wait again.', false), 'Wait. Wait again.');
  assert.equal(joinTranscript('Previous phrase.', '', true), 'Previous phrase.');
});

const audibleWav = () => makeWav(new Int16Array(1600).fill(1000));
const timedOut = () => Object.assign(new Error('Local voice transcription timed out.'), { code: 'DICTATION_TIMEOUT' });

test('startup checks the installed accelerator and only prepares missing files on demand', async () => {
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
  assert.deepEqual(requests, [{ installedOnly: true }]);
  assert.deepEqual(await transcriber.transcribe(audibleWav()), { text: 'Recognized' });
  assert.deepEqual(requests, [{ installedOnly: true }, undefined]);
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
  assert.deepEqual(prepared, [undefined, { cpuOnly: true }]);
  assert.deepEqual(attempted.map(({ runtime }) => runtime), [accelerated, cpu, cpu]);
  assert.equal(attempted[0].audio, attempted[1].audio);
});

test('a timed-out chunk retries once with the same audio and a longer deadline', async () => {
  const runtime = {};
  const attempts = [];
  const transcriber = createTranscriber({ prepareRuntime: async () => runtime,
    async runRecognition(selected, audio, _signal, timeout) {
      assert.equal(selected, runtime);
      attempts.push({ audio, timeout });
      if (attempts.length === 1) throw timedOut();
      return { text: 'Recovered transcript' };
    },
  });

  assert.deepEqual(await transcriber.transcribe(audibleWav()), { text: 'Recovered transcript' });
  assert.deepEqual(attempts.map(attempt => attempt.timeout), [30000, 45000]);
  assert.equal(attempts[0].audio, attempts[1].audio);
});

test('a second timeout reports failure and errors other than timeout do not retry', async () => {
  let failure = timedOut();
  let attempts = 0;
  const transcriber = createTranscriber({ prepareRuntime: async () => ({}),
    async runRecognition() { attempts++; throw failure; },
  });

  await assert.rejects(transcriber.transcribe(audibleWav()), /timed out after a retry/);
  assert.equal(attempts, 2);
  failure = new Error('Cannot open model');
  await assert.rejects(transcriber.transcribe(audibleWav()), failure);
  assert.equal(attempts, 3);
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
