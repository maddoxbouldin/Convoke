'use strict';

if (window.convoke?.platform === 'darwin') document.documentElement.dataset.platform = 'darwin';

window.addEventListener('DOMContentLoaded', () => {
  const api = window.convoke;
  if (!api?.getWindowState || !api.onWindowState || !api.minimizeWindow || !api.toggleWindowMaximize || !api.closeWindow) return;

  const onMac = api.platform === 'darwin';
  const root = document.documentElement;
  const controls = document.getElementById('window-controls');
  const minimize = document.getElementById('window-minimize');
  const maximize = document.getElementById('window-maximize');
  const close = document.getElementById('window-close');
  const maximizeIcon = maximize.querySelector('use');
  let receivedState = false;

  function fitNativeTitleBar() {
    const zoom = api.getPageZoom?.() || 1;
    root.style.setProperty('--mac-toolbar-height', `${48 / zoom}px`);
    root.style.setProperty('--mac-traffic-light-space', `${90 / zoom}px`);
  }

  function showState({ maximized = false, fullscreen = false } = {}) {
    if (onMac) {
      root.toggleAttribute('data-fullscreen', fullscreen);
      return;
    }
    const label = maximized ? 'Restore window' : 'Maximize window';
    maximize.setAttribute('aria-label', label);
    maximize.title = label;
    maximizeIcon.setAttribute('href', maximized ? '#i-window-restore' : '#i-window-maximize');
  }

  function bind(button, command) {
    button.addEventListener('click', async () => {
      try {
        await command();
      } catch (error) {
        console.warn('Window control:', error);
      }
    });
  }

  const unsubscribe = api.onWindowState(state => {
    receivedState = true;
    showState(state);
  });
  window.addEventListener('beforeunload', unsubscribe, { once: true });
  api.getWindowState().then(state => {
    if (!receivedState) showState(state);
  }).catch(error => console.warn('Window state:', error));

  if (onMac) {
    fitNativeTitleBar();
    window.addEventListener('resize', fitNativeTitleBar);
  } else {
    bind(minimize, api.minimizeWindow);
    bind(maximize, api.toggleWindowMaximize);
    bind(close, api.closeWindow);
    controls.hidden = false;
  }
  if (api.onComputerControlState && api.getComputerControlState && api.stopComputerControl) {
    const indicator = document.getElementById('window-computer-use');
    const label = document.getElementById('window-computer-status');
    const stop = document.getElementById('window-computer-stop');
    let hideTimer;
    let receivedComputerState = false;
    function showComputerState(state) {
      clearTimeout(hideTimer);
      if (!state) { indicator.hidden = true; return; }
      stop.hidden = !state.active;
      const summary = [state.movements && `${state.movements} pointer ${state.movements === 1 ? 'move' : 'moves'}`,
        state.minimized && `${state.minimized} ${state.minimized === 1 ? 'window' : 'windows'} minimized`].filter(Boolean);
      const controller = [state.modelName || 'Convoke agent', state.agentName].filter(Boolean).join(' · ');
      const title = state.active ? `${controller} is controlling your computer · ${state.displayName}`
        : ['Computer Use ended', ...summary].join(' · ');
      if (label.textContent !== title) label.textContent = label.title = title;
      indicator.hidden = false;
      if (!state.active) hideTimer = setTimeout(() => { indicator.hidden = true; }, 4500);
    }
    const unsubscribeComputer = api.onComputerControlState(state => {
      receivedComputerState = true;
      showComputerState(state);
    });
    api.getComputerControlState().then(state => {
      if (!receivedComputerState) showComputerState(state);
    }).catch(error => console.warn('Computer Use state:', error));
    bind(stop, api.stopComputerControl);
    window.addEventListener('beforeunload', unsubscribeComputer, { once: true });
  }
}, { once: true });
