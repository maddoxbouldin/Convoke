'use strict';

const stateNames = { running: 'running', waiting_for_input: 'needs your answer', offline: 'waiting for internet' };

// The window is only a view of the work running in the main process. A tray icon
// keeps that work reachable after the window is closed, frozen or lost.
function createBackgroundTray({ Tray, Menu, icon, isEnding, show, newChat, openSettings, stopAgents, reload, quit,
  chats = () => ({ active: [], recent: [] }), openChat = () => {} }) {
  let tray;
  let explained = false;

  function open() { show(); }

  function chatItem({ id, title, state }) {
    const short = title.length > 60 ? title.slice(0, 59).trimEnd() + '…' : title;
    // A single & marks a keyboard shortcut in a Windows menu.
    const label = short.replace(/&/g, '&&');
    return { label: state ? '● ' + label + '  —  ' + stateNames[state] : label, click: () => openChat(id) };
  }

  // What a click on the icon shows: what is running, then the latest other chats.
  function chatList() {
    let rows = { active: [], recent: [] };
    try { rows = chats(); } catch (error) { console.warn('Could not list the chats:', error.message); }
    return [
      { label: 'Running', enabled: false },
      ...(rows.active.length ? rows.active.map(chatItem) : [{ label: 'Nothing is running', enabled: false }]),
      ...(rows.recent.length ? [{ type: 'separator' }, { label: 'Recent', enabled: false }, ...rows.recent.map(chatItem)] : []),
      { type: 'separator' },
      { label: 'Open Convoke', click: open },
      { label: 'New chat', click: newChat },
    ];
  }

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
    tray.on('click', () => tray.popUpContextMenu(Menu.buildFromTemplate(chatList())));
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
        content: 'It stays in the tray and agents keep working. Click the icon to see your chats, or right-click it to quit.' });
    });
  }

  return { attach, destroy() { tray?.destroy(); tray = undefined; } };
}

module.exports = { createBackgroundTray };
