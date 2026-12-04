'use strict';

class DictationCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.blockSize = Math.round(sampleRate / 10);
    this.samples = new Int16Array(this.blockSize);
    this.length = 0;
    this.stopped = false;
    this.port.onmessage = () => {
      this.stopped = true;
      this.flush();
      this.port.postMessage(null);
    };
  }

  flush() {
    if (!this.length) return;
    const samples = this.length === this.blockSize ? this.samples : this.samples.slice(0, this.length);
    this.port.postMessage(samples, [samples.buffer]);
    this.samples = new Int16Array(this.blockSize);
    this.length = 0;
  }

  process(inputs) {
    if (this.stopped) return false;
    for (const sample of inputs[0]?.[0] ?? []) {
      const value = Math.max(-1, Math.min(1, sample));
      this.samples[this.length++] = Math.round(value * (value < 0 ? 32768 : 32767));
      if (this.length === this.blockSize) this.flush();
    }
    return true;
  }
}

registerProcessor('convoke-dictation', DictationCapture);
