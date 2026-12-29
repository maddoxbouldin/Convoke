'use strict';

// The window is only a view of the work running in the main process. A tray icon
// keeps that work reachable after the window is closed, frozen or lost.
function createBackgroundTray({ Tray, Menu, icon, isBusy, isEnding, show, reload, quit }) {
  let tray;
  let explained = false;

  function open() { show(); }

  try {
    tray = new Tray(icon);
    tray.setToolTip('Convoke');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Convoke', click: open },
      { label: 'Reload window', click: reload },
      { type: 'separator' },
      { label: 'Quit Convoke', click: quit },
    ]));
    tray.on('click', open);
    tray.on('double-click', open);
  } catch (error) {
    // Without a tray icon a hidden window could never be brought back.
    console.warn('Could not create the tray icon:', error.message);
    tray = undefined;
  }

  // Closing the window while agents work hides it instead of stopping them.
  function attach(window) {
    window.on('close', event => {
      if (!tray || isEnding() || !isBusy()) return;
      event.preventDefault();
      window.hide();
      if (explained) return;
      explained = true;
      tray.displayBalloon?.({ title: 'Convoke is still working',
        content: 'Your agents keep running. Click the tray icon to reopen, or right-click it to quit.' });
    });
  }

  return { attach, destroy() { tray?.destroy(); tray = undefined; } };
}

module.exports = { createBackgroundTray };
