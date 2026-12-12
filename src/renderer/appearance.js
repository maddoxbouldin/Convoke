'use strict';

window.convokeAppearance = (() => {
  const root = document.documentElement;
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const palette = window.convokePalette;
  const vanta = window.convokeVanta;
  let preferences = {};
  let loaded = false;
  let backgroundReady = false;

  function fontFamily(name) {
    return typeof name === 'string' && /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]{0,59}$/u.test(name) ? `"${name}"` : '';
  }

  function apply(next) {
    preferences = next ?? {};
    loaded ||= next != null;
    const theme = preferences.theme ?? 'dark';
    const mode = theme === 'system' ? (system.matches ? 'dark' : 'light') : theme;
    root.dataset.theme = mode;
    root.dataset.providerLayout = preferences.providerLayout ?? 'compact';
    const base = palette.presetFor(preferences, mode);
    const colors = palette.forMode(preferences, mode);
    const { backgroundColor, foregroundColor } = colors.readable ? colors : base;
    const customized = backgroundColor !== palette.defaults[mode].backgroundColor || foregroundColor !== palette.defaults[mode].foregroundColor;
    root.toggleAttribute('data-custom-palette', customized);
    const set = (name, value) => value ? root.style.setProperty(name, value) : root.style.removeProperty(name);
    set('--custom-window', customized ? backgroundColor : '');
    set('--custom-ink', customized ? foregroundColor : '');
    set('--palette-blend', customized ? String(palette.blendScale(backgroundColor, foregroundColor)) : '');
    const font = fontFamily(preferences.fontFamily);
    set('--custom-font', font ? `${font}, var(--default-ui)` : '');
    if (loaded && backgroundReady) vanta.apply(preferences, mode);
  }

  system.addEventListener('change', () => apply(loaded ? preferences : undefined));
  return {
    apply, fontFamily, vantaDefaults: vanta.defaults,
    startBackground() {
      backgroundReady = true;
      if (loaded) vanta.apply(preferences, root.dataset.theme);
    },
  };
})();
