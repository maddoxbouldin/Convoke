'use strict';

const surface = new URLSearchParams(location.search).get('surface');

function nameText(value) {
  return typeof value === 'string' ? value.trim().slice(0, 120) : '';
}

function applyAppearance(appearance) {
  if (!appearance) return;
  const { theme, backgroundColor, foregroundColor } = appearance;
  const root = document.documentElement;
  root.dataset.theme = theme === 'light' ? 'light' : 'dark';
  const colors = [['--control-surface', backgroundColor], ['--control-ink', foregroundColor]];
  for (const [property, color] of colors) {
    if (/^#[\da-f]{6}$/i.test(color)) root.style.setProperty(property, color);
    else root.style.removeProperty(property);
  }
}

if (surface === 'effects') {
  const effects = document.getElementById('effects');
  const cursor = document.getElementById('cursor');
  const pointShape = document.getElementById('cursor-point');
  const image = document.getElementById('cursor-art');
  let firstPaint = true;
  window.pcOverlay.onPresentation(({ cursor: point, appearance, nativeCursor }) => {
    applyAppearance(appearance);
    effects.hidden = false;
    cursor.hidden = Boolean(nativeCursor) || !point;
    if (!cursor.hidden) {
      cursor.style.transform = `translate(${point.x}px, ${point.y}px)`;
      cursor.classList.toggle('point-left', innerWidth - point.x < 26);
      cursor.classList.toggle('point-above', innerHeight - point.y < 31);
    }
    if (firstPaint && (nativeCursor || point)) {
      firstPaint = false;
      const ready = nativeCursor ? Promise.resolve() : image.decode();
      ready.then(() => requestAnimationFrame(() => requestAnimationFrame(() => {
        if (effects.getClientRects().length && (nativeCursor || pointShape.getClientRects().length)) window.pcOverlay.painted();
      }))).catch(() => {});
    }
  });
} else if (surface === 'banner') {
  const banner = document.getElementById('banner');
  const model = document.getElementById('model-name');
  const agent = document.getElementById('agent-name');
  const monitor = document.getElementById('display-name');
  window.pcOverlay.onPresentation(({ modelName, agentName, displayName, target, appearance }) => {
    applyAppearance(appearance);
    model.textContent = nameText(modelName) || 'The selected model';
    const agentLabel = nameText(agentName);
    agent.textContent = agentLabel;
    agent.hidden = !agentLabel;
    monitor.textContent = target ? '' : `Controlling ${nameText(displayName) || 'the approved display'}`;
    monitor.hidden = target;
    banner.classList.toggle('passive-banner', !target);
    banner.hidden = false;
  });
} else if (surface === 'stop') {
  const button = document.getElementById('stop');
  const shortcutLabel = document.getElementById('stop-shortcut');
  button.addEventListener('click', () => window.pcOverlay.stop());
  window.pcOverlay.onPresentation(({ shortcut, appearance }) => {
    applyAppearance(appearance);
    shortcutLabel.hidden = !shortcut;
    shortcutLabel.textContent = shortcut?.label || '';
    if (shortcut) button.setAttribute('aria-keyshortcuts', shortcut.keys);
    else button.removeAttribute('aria-keyshortcuts');
    button.hidden = false;
  });
}
