'use strict';

(() => {
  const root = document.documentElement;
  const params = new URLSearchParams(location.search);
  const theme = params.get('startupTheme');
  if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
  for (const [name, key] of [['background', 'startupBackground'], ['foreground', 'startupForeground']]) {
    const color = params.get(key);
    if (/^#[0-9a-f]{6}$/i.test(color)) root.style.setProperty('--startup-' + name, color);
  }

  function showFailure() {
    if (!root.hasAttribute('data-startup')) return;
    const status = document.getElementById('startup-status');
    const retry = document.getElementById('startup-retry');
    if (!status || !retry || !retry.hidden) return;
    status.textContent = 'Convoke couldn’t open the workspace.';
    retry.hidden = false;
    retry.addEventListener('click', () => location.reload(), { once: true });
  }

  window.convokeStartup = {
    fail: showFailure,
    finish() {
      document.getElementById('startup-screen').remove();
      const app = document.getElementById('app');
      app.inert = false;
      app.removeAttribute('aria-busy');
      root.removeAttribute('data-startup');
      root.style.removeProperty('--startup-background');
      root.style.removeProperty('--startup-foreground');
      performance.mark('convoke:startup:ready');
    },
  };

  window.addEventListener('error', event => {
    if (!root.hasAttribute('data-startup') || !event.filename?.endsWith('/app.js')) return;
    showFailure();
  });
})();
