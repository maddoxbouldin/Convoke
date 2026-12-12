'use strict';

(() => {
  const dialog = document.getElementById('release-update');
  const description = document.getElementById('release-update-description');
  const status = document.getElementById('release-update-status');
  const suppress = document.getElementById('release-update-suppress');
  const open = document.getElementById('release-update-open');
  const retry = document.getElementById('release-update-retry');
  const close = document.getElementById('release-update-close');
  let release;
  let checking = false;

  const storageKey = version => `convoke.dismissed-release.${version}`;

  function isSuppressed(version) {
    try {
      return localStorage.getItem(storageKey(version)) === '1';
    } catch {
      return false;
    }
  }

  function showWhenReady() {
    const root = document.documentElement;
    if (!root.hasAttribute('data-startup')) {
      dialog.showModal();
      return;
    }
    const observer = new MutationObserver(() => {
      if (root.hasAttribute('data-startup')) return;
      observer.disconnect();
      dialog.showModal();
    });
    observer.observe(root, { attributes: true, attributeFilter: ['data-startup'] });
  }

  async function check(manual = false) {
    if (checking) return;
    checking = true;
    if (manual) {
      retry.setAttribute('aria-disabled', 'true');
      status.textContent = 'Checking GitHub…';
    }
    try {
      const next = await window.convoke.checkForRelease();
      if (manual && !dialog.open) return;
      if (!next || (next.version !== release?.version && isSuppressed(next.version))) {
        if (manual) dialog.close();
        return;
      }
      if (next.version !== release?.version) suppress.checked = false;
      release = next;
      description.textContent = `Convoke ${release.version} is ready to download. You’re using version ${release.installedVersion}.`;
      if (manual) status.textContent = `Convoke ${release.version} is the latest public release.`;
      else showWhenReady();
    } catch {
      if (manual && dialog.open) status.textContent = 'Couldn’t check GitHub. Try again.';
    } finally {
      checking = false;
      if (manual) retry.removeAttribute('aria-disabled');
    }
  }

  suppress.addEventListener('change', () => {
    const key = storageKey(release.version);
    try {
      if (suppress.checked) localStorage.setItem(key, '1');
      else localStorage.removeItem(key);
    } catch {
      suppress.checked = !suppress.checked;
      status.textContent = 'Couldn’t save your preference.';
    }
  });

  open.addEventListener('click', async () => {
    if (open.hasAttribute('aria-disabled')) return;
    open.setAttribute('aria-disabled', 'true');
    try {
      await window.convoke.openReleasePage({ tag: release.tag });
      if (dialog.open) dialog.close();
    } catch {
      if (dialog.open) status.textContent = 'Couldn’t open GitHub in your browser.';
    } finally {
      open.removeAttribute('aria-disabled');
    }
  });

  close.addEventListener('click', () => dialog.close());
  retry.addEventListener('click', () => void check(true));
  void check();
})();
