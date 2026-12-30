'use strict';

// The window is only a view of the work running in the main process. A tray icon
// keeps that work reachable after the window is closed, frozen or lost.
function createBackgroundTray({ Tray, Menu, icon, isEnding, show, newChat, openSettings, stopAgents, reload, quit }) {
  let tray;
  let explained = false;

  function open() { show(); }

  try {
    tray = new Tray(icon);
    tray.setToolTip('Convoke');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Convoke', click: open },
      { label: 'New chat', click: newChat },
      { label: 'Settings', click: openSettings },
      { type: 'separator' },
      { label: 'Stop all agents', click: stopAgents },
      { label: 'Reload window', click: reload },
      { type: 'separator' },
      { label: 'Fully quit Convoke', click: quit },
    ]));
    tray.on('click', open);
    tray.on('double-click', open);
  } catch (error) {
    // Without a tray icon a hidden window could never be brought back.
    console.warn('Could not create the tray icon:', error.message);
    tray = undefined;
  }

  // Closing the window keeps Convoke in the tray. Only Quit ends it.
  function attach(window) {
    window.on('close', event => {
      if (!tray || isEnding()) return;
      event.preventDefault();
      window.hide();
      if (explained) return;
      explained = true;
      tray.displayBalloon?.({ title: 'Convoke is still running',
        content: 'It stays in the tray and agents keep working. Click the icon to reopen, or right-click it to quit.' });
    });
  }

  return { attach, destroy() { tray?.destroy(); tray = undefined; } };
}

module.exports = { createBackgroundTray };
