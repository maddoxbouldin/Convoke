'use strict';

// Ask for a frame only while the window is in use. A renderer can continue
// processing messages after Windows has stopped presenting its frames.
function watchWindowPaint(owner, { app, screen, powerMonitor }) {
  const contents = owner.webContents;
  let timer;
  let sequence = 0;
  let pending;
  let unthrottled = false;
  let loaded = false;
  const alive = () => !owner.isDestroyed() && !contents.isDestroyed() && !contents.isCrashed();
  const visible = () => loaded && alive() && owner.isVisible() && !owner.isMinimized();

  function restorePolicy() {
    if (!unthrottled) return;
    unthrottled = false;
    if (alive()) contents.setBackgroundThrottling(true);
  }

  function stop() {
    clearTimeout(timer);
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
    if (details.type === 'GPU') refresh();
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

module.exports = { watchWindowPaint };
