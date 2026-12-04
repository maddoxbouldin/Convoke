'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createSegments, joinTranscript } = require('../renderer/dictation');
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
