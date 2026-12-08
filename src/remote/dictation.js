"use strict";

(() => {
  const sampleRate = 16000;
  const recordingSeconds = 300;
  const sampleLimit = sampleRate * recordingSeconds;

  function resample(input, rate) {
    if (rate === sampleRate) return input;
    const output = new Int16Array(Math.round(input.length * sampleRate / rate));
    const step = input.length / output.length;
    // Average over each output interval so high frequencies do not fold into speech.
    for (let i = 0; i < output.length; i++) {
      const start = i * step;
      const end = Math.min((i + 1) * step, input.length);
      let sum = 0;
      for (let j = Math.floor(start); j < end; j++) {
        sum += input[j] * (Math.min(j + 1, end) - Math.max(j, start));
      }
      output[i] = Math.round(sum / step);
    }
    return output;
  }

  function makeWav(chunks, frames) {
    const bytes = new Uint8Array(44 + frames * 2);
    const header = new DataView(bytes.buffer);
    const tag = (offset, value) => bytes.set(Array.from(value, char => char.charCodeAt(0)), offset);
    tag(0, "RIFF");
    header.setUint32(4, bytes.length - 8, true);
    tag(8, "WAVEfmt ");
    header.setUint32(16, 16, true);
    header.setUint16(20, 1, true);
    header.setUint16(22, 1, true);
    header.setUint32(24, sampleRate, true);
    header.setUint32(28, sampleRate * 2, true);
    header.setUint16(32, 2, true);
    header.setUint16(34, 16, true);
    tag(36, "data");
    header.setUint32(40, frames * 2, true);
    const pcm = new Int16Array(bytes.buffer, 44);
    let offset = 0;
    for (const chunk of chunks) {
      pcm.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  }

  function insertTranscript(value, selection, text, limit) {
    let { value: original, start, end } = selection;
    if (original !== value) {
      let prefix = 0;
      let suffix = 0;
      const common = Math.min(original.length, value.length);
      while (prefix < common && original[prefix] === value[prefix]) prefix++;
      while (suffix < common - prefix && original.at(-1 - suffix) === value.at(-1 - suffix)) suffix++;
      if (start >= original.length - suffix) {
        const delta = value.length - original.length;
        start += delta;
        end += delta;
      } else if (end > prefix || start === prefix) {
        // Edits touched the selection. Insert after them and preserve what the user typed.
        start = end = value.length - suffix;
      }
    }
    const leading = start && !/[\s(\[{“‘]/.test(value[start - 1]) ? " " : "";
    const trailing = end < value.length && !/[\s.,!?;:…)\]}”’]/.test(value[end]) ? " " : "";
    const available = limit - (value.length - (end - start));
    const insertion = (leading + text + trailing).slice(0, available > 0 ? available : 0).replace(/[\uD800-\uDBFF]$/, "");
    if (!insertion.trim()) return { value, caret: start };
    return { value: value.slice(0, start) + insertion + value.slice(end), caret: start + insertion.length };
  }

  function unavailableReason() {
    if (!window.isSecureContext) return "Open an Internet (HTTPS) phone link to use the microphone.";
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext || !window.AudioWorkletNode) {
      return "Microphone recording is unavailable in this browser.";
    }
    return "";
  }

  function microphoneError(error) {
    if (error?.name === "NotAllowedError") return "Allow microphone access in this browser’s site settings and try again.";
    if (error?.name === "NotFoundError") return "This device has no available microphone.";
    return "Could not start the microphone. Check your device and try again.";
  }

  function releaseAudio(job) {
    clearTimeout(job.limitTimer);
    job.flush?.();
    job.source?.disconnect();
    job.capture?.disconnect();
    job.capture?.port.close();
    job.stream?.getTracks().forEach(track => track.stop());
    if (job.context) void job.context.close().catch(() => {});
    job.context = job.capture = job.source = job.stream = null;
  }

  function create({ transcribe, onText, onChange, onLevel }) {
    let session = null;
    let openingMicrophone = false;
    let message = "";

    function clear(note = "") {
      const old = session;
      session = null;
      if (old) {
        old.request?.abort();
        releaseAudio(old);
      }
      message = note;
      onChange();
    }

    async function submit(job) {
      if (session !== job) return;
      job.state = "transcribing";
      message = "";
      onChange();
      job.request = new AbortController();
      const timeout = setTimeout(() => job.request.abort(), 90000);
      try {
        const text = await transcribe(job.owner, job.wav, job.request.signal);
        if (session !== job) return;
        clear(text ? "" : "No speech was recognized. Try recording again.");
        if (text) onText(job.owner, text);
        return Boolean(text);
      } catch (error) {
        if (session !== job) return;
        if (error?.retryable === false) {
          clear(error.message);
        } else {
          job.state = "retry";
          message = error?.message || "Could not transcribe the recording. Try again.";
          onChange();
        }
      } finally {
        clearTimeout(timeout);
      }
    }

    async function stop({ upload = true } = {}) {
      const job = session;
      if (!job) return;
      if (job.state === "starting") return clear();
      if (job.state !== "recording") return;
      job.state = "transcribing";
      onChange();
      await new Promise(resolve => {
        const timeout = setTimeout(() => job.flush?.(), 350);
        job.flush = () => {
          clearTimeout(timeout);
          job.flush = null;
          resolve();
        };
        job.capture.port.postMessage("flush");
      });
      if (session !== job) return;
      releaseAudio(job);
      if (!job.frames) return clear("No audio was captured. Try recording again.");
      job.wav = makeWav(job.chunks, job.frames);
      job.chunks = [];
      if (upload) return submit(job);
      job.state = "retry";
      message = "Your recording is ready to transcribe.";
      onChange();
    }

    async function start(owner) {
      if (session) return;
      const unavailable = unavailableReason();
      if (unavailable) return clear(unavailable);
      if (openingMicrophone) return clear("Close the browser’s microphone prompt and try again.");
      const job = session = { owner, state: "starting", chunks: [], frames: 0 };
      message = "";
      onChange();
      try {
        const context = job.context = new AudioContext();
        const streamReady = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false });
        openingMicrophone = true;
        const stream = streamReady.then(stream => {
          if (session === job) job.stream = stream;
          else stream.getTracks().forEach(track => track.stop());
          return stream;
        }).finally(() => { openingMicrophone = false; });
        await Promise.all([stream, context.resume(), context.audioWorklet.addModule("/remote/dictation-worklet.js")]);
        if (session !== job) return;
        const tracks = job.stream.getAudioTracks();
        if (!tracks.some(track => track.readyState === "live")) return clear("This device has no available microphone.");
        const capture = job.capture = new AudioWorkletNode(context, "convoke-dictation", { channelCount: 1, channelCountMode: "explicit" });
        capture.onprocessorerror = () => {
          if (session === job) void stop();
        };
        capture.port.onmessage = ({ data }) => {
          if (session !== job) return;
          if (data === null) return job.flush?.();
          const samples = resample(data, context.sampleRate).subarray(0, sampleLimit - job.frames);
          if (!samples.length) return;
          job.chunks.push(samples);
          job.frames += samples.length;
          if (job.state === "recording" && onLevel) {
            let power = 0;
            const step = Math.max(1, Math.floor(samples.length / 64));
            for (let i = 0; i < samples.length; i += step) power += (samples[i] / 32768) ** 2;
            onLevel(Math.min(1, Math.sqrt(power * step / samples.length) * 5));
          }
          if (job.frames === sampleLimit) void stop();
        };
        job.source = context.createMediaStreamSource(job.stream);
        job.source.connect(capture).connect(context.destination);
        for (const track of tracks) track.addEventListener("ended", () => {
          if (session === job) void stop();
        }, { once: true });
        job.limitTimer = setTimeout(() => void stop(), recordingSeconds * 1000);
        job.state = "recording";
        onChange();
      } catch (error) {
        if (session === job) clear(microphoneError(error));
      }
    }

    return {
      get state() { return session?.state ?? "idle"; },
      get owner() { return session?.owner; },
      get message() { return message; },
      start, stop, clear,
      retry() { if (session?.state === "retry") return submit(session); }
    };
  }

  const api = { create, insertTranscript, unavailableReason };
  if (typeof module === "object") module.exports = { ...api, resample, makeWav };
  else window.phoneDictation = api;
})();
