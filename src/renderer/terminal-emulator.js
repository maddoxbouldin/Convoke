'use strict';

window.convokeTerminal = (() => {
  const fontSize = 15;
  const lineHeight = 1.15;
  const root = document.documentElement;
  const forcedColors = matchMedia('(forced-colors: active)');
  let loading;

  function loadAsset(tag, url) {
    return new Promise((resolve, reject) => {
      const asset = document.createElement(tag);
      asset.addEventListener('load', resolve, { once: true });
      asset.addEventListener('error', () => {
        asset.remove();
        reject(new Error('The terminal display could not be loaded.'));
      }, { once: true });
      if (tag === 'link') {
        asset.rel = 'stylesheet';
        asset.href = url;
      } else {
        asset.src = url;
      }
      document.head.append(asset);
    });
  }

  function load() {
    if (!loading) {
      const modules = '../../node_modules/@xterm/';
      loading = Promise.all([
        loadAsset('link', modules + 'xterm/css/xterm.css'),
        loadAsset('script', modules + 'xterm/lib/xterm.js'),
        loadAsset('script', modules + 'addon-fit/lib/addon-fit.js'),
      ]).catch(error => {
        loading = null;
        throw error;
      });
    }
    return loading;
  }

  function supportedSize(cols, rows) {
    return { cols: Math.max(2, Math.min(500, cols)), rows: Math.max(2, Math.min(250, rows)) };
  }

  function estimate(viewport) {
    if (!viewport.clientWidth || !viewport.clientHeight) return { cols: 80, rows: 24 };
    const cellWidth = fontSize * 0.6;
    const cellHeight = Math.ceil(fontSize * 1.2 * lineHeight);
    return supportedSize(Math.floor((viewport.clientWidth - 34) / cellWidth), Math.floor((viewport.clientHeight - 16) / cellHeight));
  }

  function selectionTheme() {
    const selection = getComputedStyle(root, '::selection');
    return { selectionBackground: selection.backgroundColor, selectionForeground: selection.color };
  }

  function create(host, size, { title, onInput, onError }) {
    const terminal = new window.Terminal({
      ...size,
      cursorBlink: !matchMedia('(prefers-reduced-motion: reduce)').matches,
      cursorStyle: 'bar',
      fontFamily: '"Cascadia Mono", Consolas, Menlo, monospace',
      fontSize,
      lineHeight,
      minimumContrastRatio: 4.5,
      scrollback: 4000,
      theme: {
        background: '#202221',
        foreground: '#eeece6',
        cursor: '#a9ceba',
        ...selectionTheme(),
      },
    });
    const fit = new window.FitAddon.FitAddon();
    terminal.loadAddon(fit);
    const updateSelectionTheme = () => {
      terminal.options.theme = { ...terminal.options.theme, ...selectionTheme() };
    };
    const themeObserver = new MutationObserver(updateSelectionTheme);
    terminal.loadAddon({
      activate() {
        themeObserver.observe(root, { attributeFilter: ['data-theme'] });
        forcedColors.addEventListener('change', updateSelectionTheme);
      },
      dispose() {
        themeObserver.disconnect();
        forcedColors.removeEventListener('change', updateSelectionTheme);
      },
    });
    terminal.open(host);
    terminal.textarea.setAttribute('aria-label', title + ' terminal input');
    terminal.onData(onInput);
    terminal.attachCustomKeyEventHandler(event => {
      if ((!event.ctrlKey && !event.metaKey) || event.altKey) return true;
      const key = event.key.toLowerCase();
      if (key === 'v') return false; // Let the browser dispatch paste with the user's clipboard.
      if (key !== 'c' || (!event.shiftKey && !event.metaKey && !terminal.hasSelection())) return true;
      if (event.type === 'keydown' && terminal.hasSelection()) {
        event.preventDefault();
        window.convoke.copyText({ text: terminal.getSelection() }).catch(onError);
      }
      return false;
    });
    return {
      terminal,
      measure() {
        const dimensions = fit.proposeDimensions();
        return dimensions && supportedSize(dimensions.cols, dimensions.rows);
      },
    };
  }

  return { load, estimate, create };
})();
