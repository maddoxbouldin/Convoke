'use strict';

window.convokeApplicationMenu = (host, menus, { createItem, onOpen }) => {
  const api = window.convoke;
  // The macOS menu bar and the Windows tray icon send commands here.
  const unsubscribe = api?.onMenuCommand?.(command => {
    if (typeof command !== 'string' || document.documentElement.hasAttribute('data-startup')) return;
    const item = [...menus.file(), ...menus.view()].find(item => item.command === command);
    if (!item || item.disabled) return;
    onOpen();
    item.run();
  });
  if (unsubscribe) window.addEventListener('beforeunload', unsubscribe, { once: true });
  if (api?.platform === 'darwin') return;

  const triggers = [...host.querySelectorAll('[data-application-menu]')];
  let active;
  let previousFocus = document.activeElement;
  let selectionRange;

  function rememberSelection() {
    const target = document.activeElement;
    if (target && !host.contains(target)) previousFocus = target;
    const selection = window.getSelection();
    selectionRange = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0).cloneRange() : null;
  }

  function restoreEditTarget() {
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    if (selectionRange?.startContainer.isConnected && selectionRange.endContainer.isConnected) {
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(selectionRange);
    }
  }

  function close(refocus = false) {
    if (!active) return;
    const { trigger, popup } = active;
    active = null;
    popup.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (refocus) trigger.focus({ preventScroll: true });
  }

  function open(trigger, which = 0) {
    close();
    onOpen();
    const name = trigger.dataset.applicationMenu;
    const popup = document.getElementById(trigger.getAttribute('aria-controls'));
    const items = menus[name]().map(({ label, run, disabled }) => {
      const button = createItem(label, () => {
        close(name !== 'edit');
        if (name === 'edit') restoreEditTarget();
        run();
      }, disabled);
      button.setAttribute('role', 'menuitem');
      button.tabIndex = -1;
      return button;
    });
    const available = items.filter(item => !item.disabled);
    popup.replaceChildren(...items);
    active = { trigger, popup, available };
    popup.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    (available.at(which) ?? trigger).focus({ preventScroll: true });
  }

  for (const trigger of triggers) {
    trigger.addEventListener('pointerenter', event => {
      if (event.pointerType === 'mouse' && active && active.trigger !== trigger) open(trigger);
    });
    trigger.addEventListener('pointerdown', () => { if (!active) rememberSelection(); });
    trigger.addEventListener('click', event => {
      if (active?.trigger === trigger) close(true);
      else {
        if (!active && event.detail === 0) rememberSelection();
        open(trigger);
      }
    });
  }

  host.addEventListener('keydown', event => {
    const trigger = active?.trigger ?? event.target.closest('[data-application-menu]');
    if (!trigger) return;
    const { key } = event;
    if (key === 'Tab' && active) {
      close(true);
      return;
    }
    if (key === 'Escape' && active) close(true);
    else if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const next = triggers[(triggers.indexOf(trigger) + (key === 'ArrowRight' ? 1 : -1) + triggers.length) % triggers.length];
      if (active) open(next);
      else next.focus();
    } else if (!active && (key === 'ArrowDown' || key === 'ArrowUp')) {
      rememberSelection();
      open(trigger, key === 'ArrowUp' ? -1 : 0);
    } else if (active && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) {
      const { available } = active;
      if (!available.length) return;
      const current = available.indexOf(document.activeElement);
      const next = key === 'Home' ? 0 : key === 'End' ? -1
        : (current + (key === 'ArrowDown' ? 1 : -1) + available.length) % available.length;
      available.at(next)?.focus();
    } else return;
    event.preventDefault();
  });

  document.addEventListener('focusin', event => {
    if (host.contains(event.target)) return;
    previousFocus = event.target;
    close();
  });
  document.addEventListener('click', event => { if (!host.contains(event.target)) close(); });
};
