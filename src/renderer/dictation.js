'use strict';

(() => {
  const rate = 16000;
  const labels = {
    idle: 'Start dictation',
    requesting: 'Starting microphone…',
    recording: 'Stop recording and transcribe',
    transcribing: 'Transcribing recording…',
  };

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

  async function makeWav(blob) {
    if (!blob.size) throw new Error('The recording was empty. Try speaking for a moment before stopping.');
    // decodeAudioData resamples to the context rate without connecting to an audio output.
    const decoder = new OfflineAudioContext(1, 1, rate);
    const decoded = await decoder.decodeAudioData(await blob.arrayBuffer());
    const frames = decoded.length;
    if (!frames) throw new Error('The recording was empty.');
    const channels = Array.from({ length: decoded.numberOfChannels }, (_, i) => decoded.getChannelData(i));
    const bytes = new Uint8Array(44 + frames * 2);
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
    view.setUint32(40, frames * 2, true);
    let hasAudio = false;
    for (let i = 0; i < frames; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i];
      sample = Math.max(-1, Math.min(1, sample / channels.length));
      const pcm = Math.round(sample * (sample < 0 ? 32768 : 32767));
      if (pcm) hasAudio = true;
      view.setInt16(44 + i * 2, pcm, true);
    }
    if (!hasAudio) throw new Error('The recording contained no sound. Check your microphone and try again.');
    return bytes;
  }

  function attach({ input, button, icon, onState = () => {}, onError = () => {},
    prepare = () => window.convoke.prepareDictation?.(),
    transcribe = payload => window.convoke.transcribeAudio(payload) }) {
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

    function release(session) {
      if (session.recorder?.state === 'recording') {
        try { session.recorder.stop(); } catch { /* The input may have just disconnected. */ }
      }
      stopTracks(session.stream);
      session.chunks.length = 0;
    }

    function end(session, error) {
      if (current !== session) return;
      current = null;
      release(session);
      setState('idle');
      if (error && error.name !== 'AbortError') onError(error);
    }

    function check(session) {
      if (current !== session) throw new DOMException('Dictation was cancelled.', 'AbortError');
    }

    async function capture(session) {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
        throw new Error('Microphone recording is unavailable in this window.');
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false }).catch(error => {
        throw microphoneError(error);
      });
      if (session !== current) {
        stopTracks(stream);
        check(session);
      }
      session.stream = stream;
      const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(type => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      session.recorder = recorder;
      recorder.ondataavailable = event => {
        if (session === current && event.data.size) session.chunks.push(event.data);
      };
      session.stopped = new Promise(resolve => {
        recorder.onstop = () => {
          stopTracks(stream);
          resolve();
          if (current === session && !session.finishing) finish().catch(() => {});
        };
      });
      recorder.onerror = event => {
        const error = event.error || new Error('The microphone recording was interrupted.');
        session.interrupt(error);
        end(session, error);
      };
      if (!stream.getAudioTracks().some(track => track.readyState === 'live')) {
        throw new Error('The microphone did not become available.');
      }
      const started = new Promise(resolve => recorder.addEventListener('start', resolve, { once: true }));
      recorder.start();
      await started;
      check(session);
      setState('recording');
      // Verify or install the local model while the user is speaking.
      void Promise.resolve().then(prepare).catch(() => {});
    }

    function start() {
      const session = { chunks: [] };
      session.interruption = new Promise((_, reject) => { session.interrupt = reject; });
      current = session;
      setState('requesting');
      session.ready = Promise.race([capture(session), session.interruption]);
      session.ready.catch(error => end(session, error));
      return session.ready;
    }

    async function collect(session) {
      await session.ready;
      check(session);
      setState('transcribing');
      if (session.recorder.state === 'recording') session.recorder.stop();
      await session.stopped;
      check(session);
      const wav = await makeWav(new Blob(session.chunks, { type: session.recorder.mimeType }));
      session.chunks.length = 0;
      check(session);
      const result = await transcribe({ wav });
      check(session);
      const text = typeof result?.text === 'string' ? result.text.trim() : '';
      if (!text) throw new Error('No speech was recognized. Try again.');
      // Read the latest draft after transcription, including any edits made while waiting.
      const space = input.value && !/\s$/.test(input.value) ? ' ' : '';
      input.value += space + text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return text;
    }

    function finish() {
      const session = current;
      if (!session) return Promise.resolve('');
      if (!session.finishing) {
        session.finishing = Promise.race([collect(session), session.interruption]).then(text => {
          end(session);
          return text;
        }, error => {
          end(session, error);
          throw error;
        });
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

  window.convokeDictation = { attach };
})();
