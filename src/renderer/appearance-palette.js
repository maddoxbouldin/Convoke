'use strict';

(() => {
  const hexColorPattern = /^#[\da-f]{6}$/i;
  const minimumContrast = 4.5;
  const defaults = {
    light: { backgroundColor: '#fcfbf9', foregroundColor: '#232321' },
    dark: { backgroundColor: '#171818', foregroundColor: '#ececea' },
  };
  const presets = {
    default: { label: 'Convoke default', ...defaults },
    paper: { label: 'Paper',
      light: { backgroundColor: '#f6efe2', foregroundColor: '#33291e' },
      dark: { backgroundColor: '#211c17', foregroundColor: '#f6e9d3' } },
    ocean: { label: 'Ocean',
      light: { backgroundColor: '#e8f5fa', foregroundColor: '#16333f' },
      dark: { backgroundColor: '#111f2b', foregroundColor: '#d9f3fc' } },
    forest: { label: 'Forest',
      light: { backgroundColor: '#eaf3e9', foregroundColor: '#223a2b' },
      dark: { backgroundColor: '#15231c', foregroundColor: '#e0f0df' } },
    lavender: { label: 'Lavender',
      light: { backgroundColor: '#f3edfb', foregroundColor: '#3b2a4e' },
      dark: { backgroundColor: '#221a30', foregroundColor: '#f0e5fc' } },
    sunset: { label: 'Sunset',
      light: { backgroundColor: '#fff0e8', foregroundColor: '#492e29' },
      dark: { backgroundColor: '#2c1c21', foregroundColor: '#ffe5d8' } },
    slate: { label: 'Slate',
      light: { backgroundColor: '#edf1f7', foregroundColor: '#263448' },
      dark: { backgroundColor: '#191e29', foregroundColor: '#e5ebf8' } },
  };
  const animationStyles = { net: 'Vanta NET', drift: 'Drift', waves: 'Waves' };
  const defaultAnimation = 'drift';
  const defaultAnimationOpacity = 50;

  function isHexColor(color) {
    return typeof color === 'string' && hexColorPattern.test(color);
  }

  function channels(hex) {
    return [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255);
  }

  function luminance(rgb) {
    const [red, green, blue] = rgb.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return red * 0.2126 + green * 0.7152 + blue * 0.0722;
  }

  function contrastRatio(first, second) {
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  }

  function presetFor(preferences, mode) {
    const key = Object.hasOwn(presets, preferences.themePreset) ? preferences.themePreset : 'default';
    return presets[key][mode];
  }

  function forMode(preferences, mode) {
    const base = presetFor(preferences, mode);
    const backgroundColor = isHexColor(preferences.backgroundColor) ? preferences.backgroundColor : base.backgroundColor;
    const foregroundColor = isHexColor(preferences.foregroundColor) ? preferences.foregroundColor : base.foregroundColor;
    const ratio = contrastRatio(luminance(channels(backgroundColor)), luminance(channels(foregroundColor)));
    return { backgroundColor, foregroundColor, readable: ratio >= minimumContrast };
  }

  function checks(preferences) {
    const modes = Object.hasOwn(defaults, preferences.theme) ? [preferences.theme] : ['light', 'dark'];
    return modes.map(mode => ({ mode, ...forMode(preferences, mode) }));
  }

  function mixLuminance(from, to, amount) {
    return luminance(from.map((value, index) => value + (to[index] - value) * amount));
  }

  function blendScale(backgroundColor, foregroundColor) {
    const background = channels(backgroundColor);
    const foreground = channels(foregroundColor);
    // Keep text readable on the surface mixes in appearance.css, including inverted buttons on hover.
    for (let step = 10; step >= 0; step -= 1) {
      const scale = step / 10;
      const surfaces = [0, 0.03, 0.04, 0.06, 0.09, 0.13].map(amount => mixLuminance(background, foreground, amount * scale));
      const text = [0, 0.28, 0.38].map(amount => mixLuminance(foreground, background, amount * scale));
      const onHover = [0.14, 0.16].map(amount => mixLuminance(foreground, background, amount * scale));
      if (onHover.every(button => contrastRatio(surfaces[0], button) >= minimumContrast) &&
        text.every(ink => surfaces.every(surface => contrastRatio(ink, surface) >= minimumContrast))) return scale;
    }
    return 0;
  }

  const palette = { defaults, presets, animationStyles, defaultAnimation, defaultAnimationOpacity,
    presetFor, isHexColor, forMode, checks, blendScale, minimumContrast };
  if (typeof module === 'object') module.exports = palette;
  else window.convokePalette = palette;
})();
