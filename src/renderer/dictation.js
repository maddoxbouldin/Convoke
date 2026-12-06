'use strict';

(() => {
  const rate = 16000;
  const segmentTarget = 5 * rate;
  const segmentLimit = 7 * rate;
  const pauseLength = .18 * rate;
  const overlapLength = .65 * rate;
  const recordingLimit = 300 * rate;
  const labels = {
    idle: 'Start dictation',
    requesting: 'Starting microphone…',
    recording: 'Stop recording and transcribe',
    transcribing: 'Finishing transcription…',
  };
  let standbyGraph;
  let warmup;

  function captureSupported() {
    return navigator.mediaDevices?.getUserMedia && window.AudioContext && window.AudioWorkletNode;
  }

  function createAudioGraph() {
    // Capture only needs a clock to drive the worklet, so avoid opening a speaker device.
    const context = new AudioContext({ sampleRate: rate, sinkId: { type: 'none' } });
    const ready = Promise.resolve().then(() => Promise.all([
      context.suspend(),
      context.audioWorklet.addModule(new URL('./dictation-worklet.js', document.baseURI)),
    ]));
    return { context, ready };
  }

  function cancelWarmup() {
    if (warmup === undefined) return;
    window.cancelIdleCallback(warmup);
    warmup = undefined;
  }

  function warmAudioGraph() {
    if (!captureSupported() || standbyGraph || warmup !== undefined) return;
    warmup = window.requestIdleCallback(() => {
      warmup = undefined;
      try {
        const graph = standbyGraph = createAudioGraph();
        void graph.ready.catch(() => {
          if (standbyGraph !== graph) return;
          standbyGraph = undefined;
          void graph.context.close().catch(() => {});
        });
      } catch { /* Retry on the user's next microphone click. */ }
    });
  }

  function closeStandbyGraph() {
    cancelWarmup();
    if (standbyGraph) void standbyGraph.context.close().catch(() => {});
    standbyGraph = undefined;
  }

  function paintDictationStatus() {
    // Let the status paint before starting or finalizing native audio work.
    return new Promise(resolve => {
      const frame = window.requestAnimationFrame(() => {
        clearTimeout(fallback);
        setTimeout(resolve, 0);
      });
      const fallback = setTimeout(() => {
        window.cancelAnimationFrame(frame);
        resolve();
      }, 50);
    });
  }

  function microphoneError(error) {
    const messages = {
      NotAllowedError: 'Microphone access was denied. Allow Convoke to use the microphone in system settings.',
      NotFoundError: 'No microphone is available.',
      NotReadableError: 'The microphone could not be opened. Check that it is connected and available.',
    };
    return messages[error?.name] ? new Error(messages[error.name], { cause: error }) : error;
  }

  function stopTracks(stream) {
    for (const track of stream?.getTracks() || []) track.stop();
  }

  function makeWav(samples) {
    const bytes = new Uint8Array(44 + samples.length * 2);
    const view = new DataView(bytes.buffer);
    function tag(offset, text) {
      for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
    }
    tag(0, 'RIFF');
    view.setUint32(4, bytes.length - 8, true);
    tag(8, 'WAVE');
    tag(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    tag(36, 'data');
    view.setUint32(40, samples.length * 2, true);
    new Int16Array(bytes.buffer, 44).set(samples);
    return bytes;
  }

  function createSegments(onChunk) {
    let frames = 0;
    let pending = [];
    let overlap = 0;
    let quiet = 0;
    function emit(forced) {
      if (frames <= overlap) return;
      const chunk = new Int16Array(frames);
      let offset = 0;
      for (const samples of pending) {
        chunk.set(samples, offset);
        offset += samples.length;
      }
      onChunk(makeWav(chunk), overlap > 0);
      const tail = forced ? chunk.slice(-overlapLength) : null;
      pending = tail ? [tail] : [];
      frames = overlap = tail?.length ?? 0;
      quiet = 0;
    }
    function add(samples) {
      if (!samples.length) return;
      pending.push(samples);
      frames += samples.length;
      let energy = 0;
      for (const sample of samples) energy += sample * sample;
      quiet = energy <= samples.length * 220 ** 2 ? quiet + samples.length : 0;
      if (quiet >= pauseLength && frames >= segmentTarget) emit(false);
      else if (frames >= segmentLimit) emit(true);
    }
    return { add, finish: () => emit(false) };
  }

  function joinTranscript(previous, next, overlapped) {
    next = next.trim();
    if (!previous || !next) return previous || next;
    if (!overlapped) return previous + ' ' + next;
    const previousWords = previous.split(/\s+/);
    const nextWords = next.split(/\s+/);
    const comparable = word => word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    for (let size = Math.min(previousWords.length, nextWords.length, 5); size > 0; size--) {
      const start = previousWords.length - size;
      if (!nextWords.slice(0, size).every((word, i) => comparable(word) && comparable(word) === comparable(previousWords[start + i]))) continue;
      const left = previousWords.at(-1);
      const right = nextWords[size - 1];
      if (/[.,:;?!]$/.test(right) && !/[.,:;?!]$/.test(left)) previousWords[previousWords.length - 1] = left + right.at(-1);
      return [...previousWords, ...nextWords.slice(size)].join(' ');
    }
    return previous + ' ' + next;
  }

  function attach({ input, button, icon, onState = () => {}, onError = () => {},
    prepare = () => window.convoke.prepareDictation?.(),
    transcribe = payload => window.convoke.transcribeAudio(payload),
    cancelAudio = payload => window.convoke.cancelDictationAudio?.(payload) }) {
    let current = null;
    let state = 'idle';
    let disposed = false;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = icon?.localName === 'svg' ? icon : document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    if (svg !== icon) (icon || button).replaceChildren(svg);
    button.type = 'button';
    button.classList.add('dictation-button');

    function setState(next) {
      state = next;
      button.dataset.dictationState = next;
      button.title = labels[next];
      button.setAttribute('aria-label', labels[next]);
      button.setAttribute('aria-pressed', String(next === 'recording'));
      button.setAttribute('aria-busy', String(next === 'requesting' || next === 'transcribing'));
      const symbol = document.createElementNS(ns, 'use');
      symbol.setAttribute('href', next === 'recording' ? '#i-stop' : '#i-microphone');
      svg.replaceChildren(symbol);
      onState(next);
    }

    function disconnectCapture(session) {
      session.source?.disconnect();
      session.source = null;
      session.capture?.disconnect();
      session.capture?.port.close();
      session.capture = null;
      session.flush?.();
    }

    function releaseAudio(session) {
      disconnectCapture(session);
      stopTracks(session.stream);
      session.stream = null;
      if (session.context) void session.context.close().catch(() => {});
      session.context = null;
    }

    async function finishAudio(session) {
      disconnectCapture(session);
      const context = session.context;
      // Let the silent graph release its capture source before stopping the track.
      let timeout;
      try {
        await Promise.race([context.suspend(), new Promise(resolve => { timeout = setTimeout(resolve, 100); })]);
      } finally { clearTimeout(timeout); }
      check(session);
      if (!standbyGraph && context.state === 'suspended') {
        standbyGraph = { context, ready: Promise.resolve() };
        session.context = null;
      }
      releaseAudio(session);
    }

    function appendTranscript(text) {
      if (!text) return;
      // Read the latest draft so typing while the audio is processed is preserved.
      const space = input.value && !/\s$/.test(input.value) ? ' ' : '';
      input.value += space + text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function end(session, error) {
      if (current !== session) return session.failure ?? error;
      current = null;
      releaseAudio(session);
      if (session.requestId) void Promise.resolve(cancelAudio({ requestId: session.requestId })).catch(() => {});
      setState('idle');
      if (error && error.name !== 'AbortError') {
        session.failure = session.text ? new Error(error.message + ' The recognized text was kept in your draft.', { cause: error }) : error;
        appendTranscript(session.text);
        onError(session.failure);
      }
      return session.failure ?? error;
    }

    function check(session) {
      if (current !== session) throw new DOMException('Dictation was cancelled.', 'AbortError');
    }

    async function capture(session) {
      if (!captureSupported()) {
        throw new Error('Microphone recording is unavailable in this window.');
      }
      await paintDictationStatus();
      check(session);
      void Promise.resolve().then(prepare).catch(() => {});
      cancelWarmup();
      const { context, ready } = standbyGraph ?? createAudioGraph();
      standbyGraph = undefined;
      session.context = context;
      const microphone = Promise.resolve().then(() => navigator.mediaDevices.getUserMedia({ audio: true, video: false })).then(stream => {
        if (session !== current) stopTracks(stream);
        check(session);
        session.stream = stream;
        return stream;
      }, error => { throw microphoneError(error); });
      const [stream] = await Promise.all([microphone, ready]);
      check(session);
      const tracks = stream.getAudioTracks();
      if (!tracks.some(track => track.readyState === 'live')) throw new Error('The microphone did not become available.');
      for (const track of tracks) track.addEventListener('ended', () => {
        if (session === current && !session.finishing) void finish().catch(() => {});
      }, { once: true });
      const captureNode = new AudioWorkletNode(context, 'convoke-dictation', { channelCount: 1, channelCountMode: 'explicit' });
      captureNode.onprocessorerror = () => session.interrupt(new Error('The microphone recording was interrupted.'));
      captureNode.port.onmessage = ({ data }) => {
        if (data === null) return session.flush?.();
        if (session !== current || session.samples >= recordingLimit) return;
        const samples = data.subarray(0, recordingLimit - session.samples);
        session.samples += samples.length;
        session.segments.add(samples);
        if (session.samples >= recordingLimit) void finish().catch(() => {});
      };
      session.capture = captureNode;
      session.source = context.createMediaStreamSource(stream);
      session.source.connect(captureNode).connect(context.destination);
      await context.resume();
      check(session);
      setState('recording');
    }

    function queueChunk(session, wav, overlapped) {
      session.processing = session.processing.then(async () => {
        check(session);
        const requestId = session.requestId = crypto.randomUUID();
        try {
          const result = await transcribe({ wav, requestId });
          check(session);
          session.text = joinTranscript(session.text, typeof result?.text === 'string' ? result.text : '', overlapped);
        } finally { session.requestId = null; }
      });
      void session.processing.catch(error => session.interrupt(error));
    }

    function start() {
      const session = { samples: 0, text: '', processing: Promise.resolve() };
      session.segments = createSegments((wav, overlap) => queueChunk(session, wav, overlap));
      session.interruption = new Promise((_, reject) => { session.interrupt = reject; });
      current = session;
      setState('requesting');
      session.interruption.catch(error => end(session, error));
      session.ready = Promise.race([capture(session), session.interruption]);
      session.ready.catch(error => end(session, error));
      return session.ready;
    }

    async function collect(session) {
      await session.ready;
      check(session);
      if (state !== 'transcribing') setState('transcribing');
      const flushed = new Promise(resolve => {
        const timer = setTimeout(() => session.flush(), 750);
        session.flush = () => { clearTimeout(timer); session.flush = null; resolve(); };
        session.capture.port.postMessage('flush');
      });
      await Promise.all([flushed, paintDictationStatus()]);
      check(session);
      session.segments.finish();
      await Promise.all([finishAudio(session), session.processing]);
      check(session);
      if (!session.text) throw new Error('No speech was recognized. Try again.');
      appendTranscript(session.text);
      return session.text;
    }

    function finish() {
      const session = current;
      if (!session) return Promise.resolve('');
      if (!session.finishing) {
        if (state === 'recording') setState('transcribing');
        session.finishing = Promise.race([collect(session), session.interruption]).then(text => {
          end(session);
          return text;
        }, error => { throw end(session, error); });
      }
      return session.finishing;
    }

    function cancel() {
      if (!current) return;
      const session = current;
      session.interrupt(new DOMException('Dictation was cancelled.', 'AbortError'));
      end(session);
    }

    function toggle() {
      if (disposed) return Promise.resolve();
      if (state === 'requesting') {
        cancel();
        return Promise.resolve();
      }
      return state === 'idle' ? start() : finish();
    }

    const click = () => toggle().catch(() => {});
    button.addEventListener('click', click);
    window.addEventListener('pagehide', cancel);
    setState('idle');
    warmAudioGraph();
    return {
      get busy() { return state !== 'idle'; },
      get recording() { return state === 'recording'; },
      get state() { return state; },
      finish, toggle, cancel,
      dispose() {
        disposed = true;
        cancel();
        button.removeEventListener('click', click);
        window.removeEventListener('pagehide', cancel);
      },
    };
  }

  if (typeof module === 'object') module.exports = { createSegments, makeWav, joinTranscript };
  else {
    window.convokeDictation = { attach };
    window.addEventListener('pagehide', closeStandbyGraph);
  }
})();
