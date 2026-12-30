'use strict';

(() => {
  const rate = 16000;
  // Local recognition works through short pieces while you speak. OpenAI gets long
  // ones, cut only at a real pause: a few seconds on their own lose the sentence
  // around them and come back garbled.
  const localPieces = { target: 5 * rate, limit: 7 * rate, pause: .18 * rate };
  const cloudPieces = { target: 30 * rate, limit: 75 * rate, pause: .6 * rate };
  const overlapLength = .65 * rate;
  const recordingLimit = 300 * rate;
  const silentPeak = 8;
  const labels = {
    idle: 'Start dictation',
    requesting: 'Cancel dictation startup',
    recording: 'Stop recording and transcribe',
    transcribing: 'Finishing transcription…',
  };
  let standbyGraph;
  let active;
  let queued;
  let microphoneOpening;
  const views = new Set();
  const listeners = new Set();
  let status = null;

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

  function closeStandbyGraph() {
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

  function createSegments(onChunk, minimumFrames = 0, pieces = () => localPieces) {
    let frames = 0;
    let pending = [];
    let overlap = 0;
    let quiet = 0;
    function emit(forced) {
      if (frames <= overlap) return;
      // Replayed context cannot make an otherwise silent remainder worth transcribing.
      if (!pending.slice(overlap ? 1 : 0).some(samples => samples.some(sample => Math.abs(sample) > silentPeak))) {
        pending = [];
        frames = overlap = quiet = 0;
        return;
      }
      // A stop just after a pause can leave only milliseconds of audio.
      // Preserve every sample and pad short clips with silence for the recognizer.
      const chunk = new Int16Array(Math.max(frames, minimumFrames));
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
      const { target, limit, pause } = pieces();
      if (quiet >= pause && frames >= target) emit(false);
      else if (frames >= limit) emit(true);
    }
    return { add, finish: () => emit(false) };
  }

  function joinTranscript(previous, next, overlapped) {
    next = next.trim();
    if (!previous || !next) return previous || next;
    if (!overlapped) return previous + ' ' + next;
    const words = text => [...text.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)];
    const previousWords = words(previous);
    const nextWords = words(next);
    const comparable = word => word[0].toLowerCase().replace(/['’]/g, '');
    const clippedStart = nextWords.length >= 5 && nextWords[0].index === 0 &&
      /^\s+$/.test(next.slice(nextWords[0][0].length, nextWords[1].index));
    for (let size = Math.min(previousWords.length, nextWords.length, 8); size > 0; size--) {
      const start = previousWords.length - size;
      const matches = offset => nextWords.length >= offset + size &&
        nextWords.slice(offset, offset + size).every((word, i) => comparable(word) === comparable(previousWords[start + i]));
      const preceding = previousWords[start - 1];
      const compound = preceding && /^[-‐‑]$/.test(previous.slice(preceding.index + preceding[0].length, previousWords[start].index));
      // A forced cut can mangle the start of a compound such as “sub-agents”.
      // Require the rest of the echoed phrase to match before discarding it.
      const skip = matches(0) ? 0 : clippedStart && compound && size >= 4 && matches(1) ? 1 : -1;
      if (skip < 0) continue;
      const last = nextWords[skip + size - 1];
      const remainder = next.slice(last.index + last[0].length);
      const punctuation = remainder.match(/^[.,:;?!…)\]”"’']+/)?.[0] ?? '';
      const continuation = remainder.slice(punctuation.length).trimStart();
      const previousPunctuation = previous.match(/[.,:;?!…)\]”"’']+$/)?.[0] ?? '';
      const compoundContinuation = /^[-‐‑][\p{L}\p{N}]/u.test(remainder);
      const head = previousPunctuation === '.' && !punctuation && (compoundContinuation || /^\p{Ll}/u.test(continuation))
        ? previous.slice(0, -1)
        : previous;
      return head + (previousPunctuation ? '' : punctuation) + (continuation && !compoundContinuation ? ' ' : '') + continuation;
    }
    return previous + ' ' + next;
  }

  function formatTranscript(value, start, end, text) {
    const before = value[start - 1];
    const after = value[end];
    const leadingSpace = before && !/[\s(\[{“‘]/.test(before) ? ' ' : '';
    const trailingSpace = after && !/[\s.,!?;:…)\]}”’]/.test(after) ? ' ' : '';
    return leadingSpace + text + trailingSpace;
  }

  function transcriptRange(value, start, end, anchor) {
    // Queue submits the whole draft, including edits made while speech was processing.
    if (anchor?.append) return { start: value.length, end: value.length };
    // Focus changes can move the caret while speech is being processed.
    // If the user edited the draft, use its current range instead of stale offsets.
    if (anchor && anchor.value === value) ({ start, end } = anchor);
    if (anchor && start === end && start > 0 && /[\p{L}\p{N}]/u.test(value[start - 1]) &&
        /[\p{L}\p{N}’']/u.test(value[start] ?? '')) start = end = value.length;
    return { start, end };
  }

  function mergeTranscript(value, start, end, text, anchor) {
    if (!text) return { value, selectionStart: start };
    ({ start, end } = transcriptRange(value, start, end, anchor));
    const insertion = formatTranscript(value, start, end, text);
    return { value: value.slice(0, start) + insertion + value.slice(end), selectionStart: start + insertion.length };
  }

  function insertTranscript(input, text, anchor) {
    if (!text) return;
    const { start, end } = transcriptRange(input.value, input.selectionStart, input.selectionEnd, anchor);
    input.setRangeText(formatTranscript(input.value, start, end, text), start, end, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function sessionFor(key) {
    if (active && active.key === key) return active;
    if (queued && queued.key === key) return queued;
  }

  function refreshViews(key) {
    for (const view of views) {
      if (view.getKey() === key) view.refresh();
    }
    const session = active ?? queued;
    if (status?.key === session?.key && status?.state === session?.state) return;
    status = session ? { key: session.key, state: session.state } : null;
    for (const listener of listeners) listener(status);
  }

  function subscribe(listener) {
    listeners.add(listener);
    listener(status);
    return () => listeners.delete(listener);
  }

  function setState(session, state) {
    session.state = state;
    refreshViews(session.key);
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
    } catch {
      // Capture has already flushed. Failure to park the graph for reuse
      // must not interrupt recognition of the remaining buffered audio.
      releaseAudio(session);
      return;
    } finally { clearTimeout(timeout); }
    check(session);
    if (!standbyGraph && context.state === 'suspended') {
      standbyGraph = { context, ready: Promise.resolve() };
      session.context = null;
    }
    releaseAudio(session);
  }

  function end(session, error) {
    if (active !== session) return session.failure ?? error;
    active = null;
    releaseAudio(session);
    const requestId = session.requestId;
    if (requestId) void Promise.resolve().then(() => session.cancelAudio({ requestId })).catch(() => {});
    refreshViews(session.key);
    if (error && error.name !== 'AbortError') {
      session.failure = session.text ?
        new Error('Part of your dictation was saved in your draft. A recording segment failed. Check the end of your draft.', { cause: error }) : error;
      if (session.text) session.onTranscript(session.text, session.key, session.anchor);
      session.onError(session.failure, session.key);
    }
    return session.failure ?? error;
  }

  function aborted() {
    return new DOMException('Dictation was cancelled.', 'AbortError');
  }

  function check(session) {
    if (active !== session) throw aborted();
  }

  function openMicrophone(session) {
    // A cancelled getUserMedia call can still produce a stream. Let it settle before opening another one.
    const opening = Promise.resolve(microphoneOpening).catch(() => {}).then(async () => {
      check(session);
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      } catch (error) { throw microphoneError(error); }
      if (session !== active) stopTracks(stream);
      check(session);
      session.stream = stream;
      return stream;
    });
    microphoneOpening = opening;
    const clearOpening = () => {
      if (microphoneOpening === opening) microphoneOpening = undefined;
    };
    void opening.then(clearOpening, clearOpening);
    return opening;
  }

  async function capture(session) {
    if (!captureSupported()) {
      throw new Error('Microphone recording is unavailable in this window.');
    }
    await paintDictationStatus();
    check(session);
    void Promise.resolve().then(session.prepare)
      .then(prepared => { if (prepared?.engine === 'openai') session.pieces = cloudPieces; })
      .catch(error => session.interrupt(error));
    // Opening the Windows audio engine can block the renderer even from an idle callback.
    const { context, ready } = standbyGraph ?? createAudioGraph();
    standbyGraph = undefined;
    session.context = context;
    const [stream] = await Promise.all([openMicrophone(session), ready]);
    check(session);
    const tracks = stream.getAudioTracks();
    if (!tracks.some(track => track.readyState === 'live')) throw new Error('The microphone did not become available.');
    for (const track of tracks) track.addEventListener('ended', () => {
      if (session === active && !session.finishing) void finish(session).catch(() => {});
    }, { once: true });
    const captureNode = new AudioWorkletNode(context, 'convoke-dictation', { channelCount: 1, channelCountMode: 'explicit' });
    captureNode.onprocessorerror = () => session.interrupt(new Error('The microphone recording was interrupted.'));
    captureNode.port.onmessage = ({ data }) => {
      if (data === null) return session.flush?.();
      if (session !== active || session.samples >= recordingLimit) return;
      const samples = data.subarray(0, recordingLimit - session.samples);
      if (!samples.length) return;
      const firstBlock = session.samples === 0;
      session.samples += samples.length;
      appendLevels(session.levels, samples);
      for (const view of views) {
        if (view.getKey() !== session.key) continue;
        if (firstBlock) view.refresh();
        else view.strip?.paint();
      }
      session.segments.add(samples);
      if (session.samples >= recordingLimit) void finish(session).catch(() => {});
    };
    session.capture = captureNode;
    session.source = context.createMediaStreamSource(stream);
    session.source.connect(captureNode).connect(context.destination);
    await context.resume();
    check(session);
    if (!session.finishing) setState(session, 'recording');
  }

  function queueChunk(session, wav, overlapped) {
    session.processing = session.processing.then(async () => {
      check(session);
      const requestId = session.requestId = crypto.randomUUID();
      try {
        // The words so far let the recognizer carry a sentence on into the next piece.
        const result = await session.transcribe({ wav, requestId, ...(session.text && { context: session.text.slice(-600) }) });
        check(session);
        const text = typeof result?.text === 'string' ? result.text.trim() : '';
        session.text = joinTranscript(session.text, text, overlapped && session.previousChunkRecognized);
        session.previousChunkRecognized = Boolean(text);
      } finally { session.requestId = null; }
    });
    void session.processing.catch(error => session.interrupt(error));
  }

  function start(session) {
    session.pieces = localPieces;
    session.segments = createSegments((wav, overlap) => queueChunk(session, wav, overlap), rate / 4, () => session.pieces);
    session.interruption = new Promise((_, reject) => { session.interrupt = reject; });
    active = session;
    session.interruption.catch(error => end(session, error));
    session.ready = Promise.race([capture(session), session.interruption]);
    session.ready.catch(error => end(session, error));
    refreshViews(session.key);
    return session.ready;
  }

  async function collect(session) {
    await session.ready;
    check(session);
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
    session.onTranscript(session.text, session.key, session.anchor);
    return session.text;
  }

  function finish(session) {
    if (!session) return Promise.resolve('');
    if (queued === session) return session.ready.then(() => active === session ? finish(session) : '');
    if (!session.finishing) {
      session.finishing = Promise.race([collect(session), session.interruption]).then(text => {
        end(session);
        return text;
      }, error => { throw end(session, error); });
      setState(session, 'transcribing');
    }
    return session.finishing;
  }

  function finishKey(key, { append = false } = {}) {
    const session = sessionFor(key);
    if (session && append) session.anchor = { append: true };
    return finish(session);
  }

  function cancel(key) {
    const session = sessionFor(key);
    if (!session) return;
    if (queued === session) {
      queued = null;
      session.skipStart();
      refreshViews(key);
    } else {
      session.interrupt(aborted());
      end(session);
    }
  }

  function request(key, handlers) {
    const session = { key, ...handlers, state: 'requesting', levels: [], samples: 0, text: '', processing: Promise.resolve() };
    if (queued) cancel(queued.key);
    if (!active) return start(session);
    // Keep the original draft owner through transcription before letting a different composer open the mic.
    const pending = Promise.withResolvers();
    session.ready = pending.promise;
    session.skipStart = pending.resolve;
    queued = session;
    void finish(active).catch(() => {}).then(() => {
      if (queued !== session) return;
      queued = null;
      pending.resolve(start(session));
    });
    refreshViews(key);
    return session.ready;
  }

  // The worklet delivers 100 ms of mono PCM at a time. Keep only levels,
  // never a separate recording, and move the newest pair in from the right.
  function appendLevels(levels, samples) {
    const step = rate / 20;
    for (let start = 0; start < samples.length; start += step) {
      const end = Math.min(samples.length, start + step);
      let energy = 0;
      for (let i = start; i < end; i++) energy += samples[i] ** 2;
      const rms = Math.sqrt(energy / (end - start));
      levels.push(Math.min(1, Math.sqrt(Math.max(0, rms - 70) / 3800)));
    }
    if (levels.length > 512) levels.splice(0, levels.length - 512);
  }

  function recordingStrip(input, button, getKey) {
    const toolbar = button.closest?.('.composer-toolbar');
    if (!toolbar) return;
    const form = input.form;
    const cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.className = 'dictation-cancel';
    cancelButton.title = 'Cancel dictation';
    cancelButton.setAttribute('aria-label', cancelButton.title);
    const ns = 'http://www.w3.org/2000/svg';
    const icon = document.createElementNS(ns, 'svg');
    const use = document.createElementNS(ns, 'use');
    use.setAttribute('href', '#i-close');
    icon.setAttribute('aria-hidden', 'true');
    icon.append(use);
    cancelButton.append(icon);
    const canvas = document.createElement('canvas');
    canvas.className = 'dictation-wave';
    canvas.setAttribute('aria-hidden', 'true');
    toolbar.prepend(cancelButton, canvas);
    const ctx = canvas.getContext('2d');
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let current, frame, startedAt;
    function draw(now) {
      if (!current) return;
      const width = canvas.clientWidth, height = canvas.clientHeight;
      if (!width || !height) return;
      const ratio = window.devicePixelRatio || 1;
      const w = Math.round(width * ratio), h = Math.round(height * ratio);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const progress = reduced.matches ? 1 : Math.min(1, (now - startedAt) / 100);
      const levels = current.levels;
      ctx.fillStyle = getComputedStyle(canvas).color;
      for (let i = 0, x = width - 3 + (1 - progress) * 12; x >= 0; i++, x -= 6) {
        const amplitude = levels.at(-1 - i) ?? 0;
        const size = 2.5 + amplitude * (height - 5);
        ctx.beginPath();
        ctx.roundRect(x - 1.25, (height - size) / 2, 2.5, size, 1.25);
        ctx.fill();
      }
      if (progress < 1) frame = requestAnimationFrame(draw);
    }
    function paint() {
      cancelAnimationFrame(frame);
      startedAt = performance.now();
      frame = requestAnimationFrame(draw);
    }
    const resize = new ResizeObserver(() => { if (current) paint(); });
    resize.observe(canvas);
    cancelButton.addEventListener('click', () => {
      cancel(getKey());
      input.focus({ preventScroll: true });
    });
    function show(session) {
      if (current === session) return;
      current = session;
      form.classList.toggle('dictating', Boolean(session));
      cancelAnimationFrame(frame);
      if (session) paint();
    }
    return { show, paint, dispose() {
      show(undefined);
      resize.disconnect();
      cancelButton.remove();
      canvas.remove();
    } };
  }

  function attach({ key = Symbol('dictation composer'), input, button, icon,
    onState = () => {}, onError = () => {}, onTranscript = (text, key, anchor) => insertTranscript(input, text, anchor),
    prepare = () => window.convoke.prepareDictation?.(),
    transcribe = payload => window.convoke.transcribeAudio(payload),
    cancelAudio = payload => window.convoke.cancelDictationAudio?.(payload) }) {
    const getKey = typeof key === 'function' ? key : () => key;
    const getState = () => sessionFor(getKey())?.state ?? 'idle';
    let disposed = false;
    let paintedState;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = icon?.localName === 'svg' ? icon : document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    if (svg !== icon) (icon || button).replaceChildren(svg);
    button.type = 'button';
    button.classList.add('dictation-button');

    const strip = recordingStrip(input, button, getKey);
    function refresh() {
      if (disposed) return;
      const session = sessionFor(getKey());
      const next = session?.state === 'recording' && !session.samples ? 'requesting' : session?.state ?? 'idle';
      // A permission grant or resumed audio graph alone doesn't confirm capture.
      // Silence is valid input, so wait for PCM rather than a volume threshold.
      strip?.show(session?.samples && next !== 'requesting' ? session : undefined);
      if (paintedState === next) return;
      paintedState = next;
      button.dataset.dictationState = next;
      button.title = labels[next];
      button.setAttribute('aria-label', labels[next]);
      button.setAttribute('aria-pressed', String(next === 'recording'));
      button.setAttribute('aria-busy', String(next === 'transcribing'));
      const symbol = document.createElementNS(ns, 'use');
      symbol.setAttribute('href', next === 'requesting' ? '#i-close' : next === 'recording' ? '#i-stop' : '#i-microphone');
      svg.replaceChildren(symbol);
      onState(next);
    }

    function toggle() {
      if (disposed) return Promise.resolve();
      const owner = getKey();
      const session = sessionFor(owner);
      if (!session) {
        const anchor = input && { value: input.value, start: input.selectionStart, end: input.selectionEnd };
        return request(owner, { anchor, onTranscript, onError, prepare, transcribe, cancelAudio });
      }
      if (session.state === 'requesting' || (session.state === 'recording' && !session.samples)) {
        cancel(owner);
        return Promise.resolve();
      }
      return finish(session);
    }

    const click = () => toggle().catch(() => {});
    const view = { getKey, refresh, strip };
    views.add(view);
    button.addEventListener('click', click);
    refresh();
    return {
      get busy() { return getState() !== 'idle'; },
      get recording() { return getState() === 'recording'; },
      get state() { return getState(); },
      finish: options => finishKey(getKey(), options),
      cancel: () => cancel(getKey()),
      toggle, refresh,
      dispose() {
        disposed = true;
        button.removeEventListener('click', click);
        strip?.dispose();
        views.delete(view);
      },
    };
  }

  if (typeof module === 'object') module.exports = { appendLevels, cloudPieces, createSegments, makeWav, joinTranscript, mergeTranscript, insertTranscript };
  else {
    window.convokeDictation = { attach, cancel, finish: finishKey, insertTranscript, mergeTranscript, subscribe };
    window.addEventListener('pagehide', () => {
      if (queued) cancel(queued.key);
      if (active) cancel(active.key);
      closeStandbyGraph();
    });
  }
})();
