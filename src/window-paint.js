'use strict';

// Ask for a frame only while the window is in use. A renderer can continue
// processing messages after Windows has stopped presenting its frames.
function watchWindowPaint(owner, { app, screen, powerMonitor, report = () => {} }) {
  const contents = owner.webContents;
  let timer;
  let sequence = 0;
  let pending;
  let unthrottled = false;
  let loaded = false;
  let misses = 0;
  const alive = () => !owner.isDestroyed() && !contents.isDestroyed() && !contents.isCrashed();
  const visible = () => loaded && alive() && owner.isVisible() && !owner.isMinimized();

  function restorePolicy() {
    if (!unthrottled) return;
    unthrottled = false;
    if (alive()) contents.setBackgroundThrottling(true);
  }

  function stop() {
    clearTimeout(timer);
    misses = 0;
    pending = undefined;
    restorePolicy();
  }

  function probe() {
    if (!visible() || !owner.isFocused()) return stop();
    pending = ++sequence;
    timer = setTimeout(recover, 1250);
    contents.send('convoke:check-paint', pending);
  }

  function recover() {
    if (!visible() || !owner.isFocused()) return stop();
    if (++misses === 3) report('paint-stalled');
    // A covered or sleeping window can retain its throttled state. Wake it
    // without reloading the page or disturbing the composer and active turns.
    if (!unthrottled && contents.getBackgroundThrottling()) {
      contents.setBackgroundThrottling(false);
      unthrottled = true;
    }
    contents.invalidate();
    // Keep only one outstanding probe even if JavaScript itself is blocked.
    timer = setTimeout(recover, 4000);
  }

  function painted(event, id) {
    if (pending === undefined || pending !== id || event.senderFrame !== contents.mainFrame) return;
    if (misses >= 3) report('paint-resumed');
    stop();
    if (visible() && owner.isFocused()) timer = setTimeout(probe, 2000);
  }

  function refresh() {
    stop();
    if (!visible()) return;
    contents.invalidate();
    if (owner.isFocused()) timer = setTimeout(probe, 100);
  }

  function reset() {
    loaded = false;
    stop();
  }

  function childGone(_event, details) {
    if (details.type !== 'GPU') return;
    report('gpu-exit', { reason: details.reason, exitCode: details.exitCode });
    refresh();
  }

  contents.ipc.on('convoke:painted', painted);
  contents.on('did-finish-load', () => { loaded = true; refresh(); });
  contents.on('render-process-gone', reset);
  for (const event of ['focus', 'show', 'restore', 'maximize', 'unmaximize', 'responsive']) owner.on(event, refresh);
  for (const event of ['blur', 'hide', 'minimize']) owner.on(event, stop);
  app.on('child-process-gone', childGone);
  screen.on('display-metrics-changed', refresh);
  powerMonitor.on('resume', refresh);
  powerMonitor.on('unlock-screen', refresh);
  powerMonitor.on('suspend', stop);
  powerMonitor.on('lock-screen', stop);
  owner.once('closed', () => {
    reset();
    app.off('child-process-gone', childGone);
    screen.off('display-metrics-changed', refresh);
    powerMonitor.off('resume', refresh);
    powerMonitor.off('unlock-screen', refresh);
    powerMonitor.off('suspend', stop);
    powerMonitor.off('lock-screen', stop);
  });
}

// Keep agents running in the main process. Retry an exited renderer once per
// incident, then require a minute of stable operation before automatic retry.
function watchRendererRecovery(owner, { rendererUrl, stopping, onGone, report, dialog }) {
  const contents = owner.webContents;
  const active = () => !stopping() && !owner.isDestroyed() && !contents.isDestroyed();
  let loaded = false;
  let retryAllowed = true;
  let stableTimer;
  let hangTimer;
  let prompt;
  let manual = false;
  let generation = 0;

  function dismiss() {
    clearTimeout(hangTimer);
    hangTimer = undefined;
    prompt?.abort();
    prompt = undefined;
  }

  async function offerRetry(hung) {
    if (!active() || prompt) return;
    const controller = new AbortController();
    prompt = controller;
    try {
      const { response } = await dialog.showMessageBox(owner, {
        type: 'warning', title: 'Convoke', signal: controller.signal,
        message: hung ? 'Convoke’s window isn’t responding.' : 'Convoke couldn’t restore the window.',
        detail: 'Reloading the window keeps active agents running. Unsaved typing and dictation may be lost.',
        buttons: ['Reload window', hung ? 'Keep waiting' : 'Dismiss'], defaultId: hung ? 1 : 0, cancelId: 1,
      });
      if (!active() || controller.signal.aborted || response !== 0) return;
      report('manual-reload');
      if (hung && !contents.isCrashed()) {
        // A blocked renderer cannot handle an ordinary reload. Its exit
        // event performs the same cleanup and reload as a real crash.
        manual = true;
        contents.forcefullyCrashRenderer();
      } else reload();
    } catch (error) {
      manual = false;
      if (!controller.signal.aborted) report('prompt-failed', { code: error.code ?? error.name });
    } finally {
      if (prompt === controller) prompt = undefined;
    }
  }

  function reload() {
    retryAllowed = false;
    const attempt = ++generation;
    setImmediate(async () => {
      if (!active() || generation !== attempt) return;
      try {
        await owner.loadURL(rendererUrl);
        if (active() && generation === attempt) report('window-reloaded');
      } catch (error) {
        if (!active() || generation !== attempt) return;
        report('reload-failed', { code: error.code ?? error.name });
        void offerRetry(false);
      }
    });
  }

  contents.on('did-finish-load', () => {
    loaded = true;
    dismiss();
    clearTimeout(stableTimer);
    if (!retryAllowed) stableTimer = setTimeout(() => { retryAllowed = true; }, 60_000);
  });
  contents.on('render-process-gone', (_event, { reason, exitCode }) => {
    if (!active() || reason === 'clean-exit') return;
    generation++;
    clearTimeout(stableTimer);
    dismiss();
    const recover = manual || (loaded && retryAllowed &&
      ['abnormal-exit', 'killed', 'crashed', 'oom', 'memory-eviction'].includes(reason));
    manual = false;
    report('renderer-exit', { reason, exitCode, recover });
    onGone();
    // The initial load has its own startup error handler.
    if (!loaded) return;
    if (recover) reload();
    else void offerRetry(false);
  });
  owner.on('unresponsive', () => {
    if (!loaded || !active() || hangTimer || prompt) return;
    report('unresponsive');
    hangTimer = setTimeout(() => {
      if (active() && !contents.isCrashed()) void offerRetry(true);
    }, 30_000);
  });
  owner.on('responsive', () => {
    if (!hangTimer) return;
    report('responsive');
    dismiss();
  });
  owner.once('closed', () => {
    generation++;
    clearTimeout(stableTimer);
    dismiss();
  });

  // For the tray: recover a window that is blank or frozen, keeping agents running.
  function reloadWindow() {
    if (!active()) return;
    dismiss();
    report('manual-reload');
    if (contents.isCrashed()) return reload();
    manual = true;
    contents.forcefullyCrashRenderer();
  }

  return { reload: reloadWindow };
}

module.exports = { watchWindowPaint, watchRendererRecovery };
