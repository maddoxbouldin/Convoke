'use strict';

const { isUint8Array } = require('node:util/types');

const rate = 16000;
const byteRate = rate * 2;
const maxAudioBytes = byteRate * 300;
const quietFrameBytes = byteRate / 50;
const longPauseBytes = byteRate;
const pausePaddingBytes = byteRate * .375;
const quietPeak = 16;

function pauseCuts(samples) {
  if (samples.length <= longPauseBytes) return [];
  const cuts = [];
  let quietStart = 0;
  let audibleFrame = false;
  function removeMiddle(end) {
    if (end - quietStart > longPauseBytes) {
      cuts.push({ start: quietStart + pausePaddingBytes, end: end - pausePaddingBytes });
    }
  }
  for (let start = 0; start < samples.length; start += quietFrameBytes) {
    const end = Math.min(start + quietFrameBytes, samples.length);
    let offset = start;
    while (offset < end && Math.abs(samples.readInt16LE(offset)) <= quietPeak) offset += 2;
    if (offset === end) continue;
    audibleFrame = true;
    removeMiddle(start);
    quietStart = end;
  }
  // Preserve extremely quiet recordings when there is no clear signal to distinguish from a pause.
  if (!audibleFrame) return [];
  removeMiddle(samples.length);
  return cuts;
}

// Parse RIFF chunks and forward a canonical header plus PCM samples. Ancillary
// metadata from the microphone library never reaches the native decoder.
function readWav(wav, { trimSilence = false } = {}) {
  if (!isUint8Array(wav) || wav.byteLength < 44 || wav.byteLength > maxAudioBytes + 65536) {
    throw new Error('Send a PCM WAV recording of up to five minutes.');
  }
  const input = Buffer.from(wav);
  if (input.toString('latin1', 0, 4) !== 'RIFF' || input.toString('latin1', 8, 12) !== 'WAVE' ||
      input.readUInt32LE(4) !== input.length - 8) throw new Error('Invalid WAV header.');
  let format = false;
  let samples;
  let offset = 12;
  while (offset + 8 <= input.length) {
    const type = input.toString('latin1', offset, offset + 4);
    const size = input.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > input.length) throw new Error('The WAV recording is incomplete.');
    if (type === 'fmt ') {
      if (format || size < 16 || input.readUInt16LE(start) !== 1 || input.readUInt16LE(start + 2) !== 1 ||
          input.readUInt32LE(start + 4) !== rate || input.readUInt32LE(start + 8) !== byteRate ||
          input.readUInt16LE(start + 12) !== 2 || input.readUInt16LE(start + 14) !== 16) {
        throw new Error('Dictation requires mono 16 kHz, 16-bit PCM audio.');
      }
      format = true;
    } else if (type === 'data') {
      if (samples || size % 2 || size > maxAudioBytes) throw new Error('Invalid WAV audio length.');
      samples = input.subarray(start, end);
    }
    offset = end + (size % 2);
  }
  if (!format || !samples || offset !== input.length) throw new Error('Invalid WAV recording.');
  let audible = false;
  for (let i = 0; i < samples.length && !audible; i += 2) audible = Math.abs(samples.readInt16LE(i)) > 8;
  if (!audible) return { bytes: null, seconds: 0 };
  const cuts = trimSilence ? pauseCuts(samples) : [];
  const sampleBytes = samples.length - cuts.reduce((removed, cut) => removed + cut.end - cut.start, 0);
  const bytes = Buffer.allocUnsafe(44 + sampleBytes);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(byteRate, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(sampleBytes, 40);
  let outputOffset = 44;
  let inputOffset = 0;
  for (const cut of cuts) {
    outputOffset += samples.copy(bytes, outputOffset, inputOffset, cut.start);
    inputOffset = cut.end;
  }
  samples.copy(bytes, outputOffset, inputOffset);
  return { bytes, seconds: sampleBytes / byteRate };
}

module.exports = { readWav };
