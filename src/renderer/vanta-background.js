'use strict';

window.convokeVanta = (() => {
  const root = document.documentElement;
  const app = document.getElementById('app');
  const layer = document.getElementById('vanta-background');
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const palettes = {
    light: { vantaColor: '#817571', vantaBackgroundColor: '#eee9e4' },
    dark: { vantaColor: '#575051', vantaBackgroundColor: '#01010f' },
  };
  const frameInterval = 1000 / 24;
  const fullCircle = Math.PI * 2;
  const points = Array.from({ length: 52 }, (_, i) => ({
    x: (i * 0.6180339887) % 1,
    y: (i * 0.7548776662) % 1,
    radius: 1.2 + i % 5 * 0.65,
    speed: 3 + i % 7,
  }));
  let desired;
  let effect;
  let netScripts;
  let starting = false;
  let unavailable;
  let idle = null;
  let timer = null;
  let animation = null;
  let needsResize = false;

  function loadScript(filename) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = new URL('../../assets/vendor/vanta/' + filename, document.baseURI).href;
      script.addEventListener('load', resolve, { once: true });
      script.addEventListener('error', () => {
        script.remove();
        reject(new Error('Convoke could not load the Vanta background.'));
      }, { once: true });
      document.head.append(script);
    });
  }

  function prepareNet() {
    if (window.VANTA?.NET) return Promise.resolve();
    netScripts ??= (window.THREE ? Promise.resolve() : loadScript('three-r134.min.js'))
      .then(() => loadScript('vanta-net-0.5.24.min.js'))
      .then(() => {
        if (!window.VANTA?.NET) throw new Error('The Vanta NET effect did not load.');
      })
      .catch(error => { netScripts = undefined; throw error; });
    return netScripts;
  }

  function renderScale() {
    const viewportPixels = Math.max(1, window.innerWidth * window.innerHeight);
    const displayRatio = window.devicePixelRatio || 1;
    const pixelRatio = Math.min(Math.max(1.15, displayRatio), 1.5, Math.sqrt(3_500_000 / viewportPixels));
    return displayRatio / pixelRatio;
  }

  function mountNet(config) {
    const original = window.THREE;
    const THREE = { ...original, WebGLRenderer: class extends original.WebGLRenderer {
      constructor(options) { super({ ...options, antialias: true, powerPreference: 'low-power', failIfMajorPerformanceCaveat: true }); }
    } };
    const scale = renderScale();
    const net = window.VANTA.NET({
      el: layer, THREE, color: config.color, backgroundColor: config.backgroundColor,
      mouseControls: false, touchControls: false, gyroControls: false,
      points: 7, maxDistance: 20, spacing: 15, showDots: true,
      minHeight: 1, minWidth: 1, scale, scaleMobile: scale,
    });
    const { renderer, linesMesh } = net;
    const canvas = renderer?.domElement;
    function lostContext() {
      unavailable = config;
      releaseEffect();
    }
    function dispose() {
      canvas?.removeEventListener('webglcontextlost', lostContext);
      cancelAnimationFrame(net.req);
      if (canvas?.parentNode === layer) net.destroy();
      linesMesh?.geometry.dispose();
      linesMesh?.material.dispose();
      renderer?.dispose();
      renderer?.forceContextLoss();
    }
    if (canvas?.parentNode !== layer || !net.camera) {
      dispose();
      throw new Error('Vanta did not initialize.');
    }
    // Fill the title and tab area without adding points to the NET animation.
    net.camera.zoom = 1.22;
    net.camera.updateProjectionMatrix();
    cancelAnimationFrame(net.req);
    window.removeEventListener('resize', net.resize);
    canvas.addEventListener('webglcontextlost', lostContext, { once: true });
    // NET uses its background in the line blending. Composite the finished canvas over the same color.
    renderer.setClearColor(config.backgroundColor, 1);
    return {
      resize() {
        net.options.scale = net.options.scaleMobile = renderScale();
        net.resize();
      },
      draw() {
        // NET updates its geometry on each tick. Use the app's cadence instead of the vendor's display-rate loop.
        net.onUpdate();
        renderer.render(net.scene, net.camera);
      },
      dispose,
    };
  }

  function drawDrift(context, width, height, time) {
    context.beginPath();
    context.globalAlpha = 0.72;
    for (const point of points) {
      const x = ((point.x * width + point.speed * time) % (width + 12)) - 6;
      const y = point.y * height + 8 * Math.sin(point.x * fullCircle + time * 0.42);
      context.moveTo(x + point.radius, y);
      context.arc(x, y, point.radius, 0, fullCircle);
    }
    context.fill();
  }

  function drawWaves(context, width, height, time) {
    const amplitude = Math.min(width * 0.1, height * 0.11);
    context.lineWidth = 1.8;
    for (let band = 0; band < 8; band++) {
      context.beginPath();
      context.globalAlpha = 0.72 - band * 0.04;
      for (let step = 0; step <= 40; step++) {
        const offset = step / 40;
        const phase = offset * fullCircle + time * 0.32 + band * 0.3;
        const center = height * (0.35 + band * 0.045);
        const y = center + amplitude * (Math.sin(phase) + Math.sin(phase * 1.7) * 0.25);
        if (step === 0) context.moveTo(0, y);
        else context.lineTo(width * offset, y);
      }
      context.stroke();
    }
  }

  const drawings = { drift: drawDrift, waves: drawWaves };

  function mountCanvas(config) {
    const canvas = document.createElement('canvas');
    canvas.className = 'animated-background-canvas';
    const context = canvas.getContext('2d', { alpha: true });
    if (!context) throw new Error('Canvas is unavailable.');
    const draw = drawings[config.style];
    let width;
    let height;
    let elapsed = 0;
    layer.append(canvas);
    function resize() {
      width = Math.max(1, window.innerWidth);
      height = Math.max(1, window.innerHeight);
      const scale = Math.min(window.devicePixelRatio || 1, 1, Math.sqrt(1_500_000 / (width * height)));
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      context.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
      context.fillStyle = context.strokeStyle = config.colorHex;
    }
    resize();
    return {
      resize,
      draw() {
        context.clearRect(0, 0, width, height);
        draw(context, width, height, elapsed);
        elapsed += frameInterval / 1000;
      },
      dispose() { canvas.remove(); },
    };
  }

  function stopFrames() {
    clearTimeout(timer);
    cancelAnimationFrame(animation);
    timer = animation = null;
  }

  function releaseEffect() {
    stopFrames();
    root.removeAttribute('data-vanta-background');
    layer.hidden = true;
    const previous = effect;
    effect = null;
    previous?.dispose();
    layer.replaceChildren();
    layer.style.removeProperty('background');
  }

  function canAnimate() {
    return desired && !motion.matches && unavailable !== desired && !document.hidden && document.hasFocus();
  }

  function scheduleFrame() {
    if (!effect || !canAnimate() || timer !== null || animation !== null) return;
    timer = setTimeout(() => {
      timer = null;
      animation = requestAnimationFrame(() => {
        animation = null;
        if (!effect || !canAnimate()) return;
        if (!root.matches('.docking-chat-tab, .dragging-workbench-tab') &&
            !app.classList.contains('sidebar-resizing') && !document.body.classList.contains('workbench-resizing')) {
          if (needsResize) {
            needsResize = false;
            effect.resize();
          }
          effect.draw();
        }
        scheduleFrame();
      });
    }, frameInterval);
  }

  function updateActivity() {
    if (!canAnimate()) {
      if (idle !== null) window.cancelIdleCallback(idle);
      idle = null;
      stopFrames();
      if (!desired || motion.matches) releaseEffect();
      return;
    }
    if (effect) { scheduleFrame(); return; }
    if (idle !== null || starting) return;
    idle = window.requestIdleCallback(deadline => {
      idle = null;
      if (!canAnimate()) return;
      if (deadline.timeRemaining() < 8) {
        updateActivity();
        return;
      }
      const config = desired;
      if (config.style === 'net' && !window.VANTA?.NET) {
        starting = true;
        void prepareNet().catch(() => {
          if (desired === config) unavailable = config;
        }).finally(() => {
          starting = false;
          updateActivity();
        });
        return;
      }
      try {
        layer.hidden = false;
        effect = config.style === 'net' ? mountNet(config) : mountCanvas(config);
        layer.style.backgroundColor = config.backgroundHex;
        effect.draw();
        root.setAttribute('data-vanta-background', '');
        needsResize = false;
        scheduleFrame();
      } catch {
        unavailable = config;
        releaseEffect();
      }
    });
  }

  function defaults(preferences, mode) {
    if (!preferences.themePreset || preferences.themePreset === 'default') return palettes[mode];
    const { backgroundColor, foregroundColor } = window.convokePalette.presetFor(preferences, mode);
    return { vantaColor: foregroundColor, vantaBackgroundColor: backgroundColor };
  }

  function apply(preferences, mode) {
    const palette = window.convokePalette;
    const fallback = defaults(preferences, mode);
    const hex = key => palette.isHexColor(preferences[key]) ? preferences[key] : fallback[key];
    const style = Object.hasOwn(palette.animationStyles, preferences.backgroundAnimation)
      ? preferences.backgroundAnimation : palette.defaultAnimation;
    const colorHex = hex('vantaColor');
    const backgroundHex = hex('vantaBackgroundColor');
    const opacity = preferences.backgroundAnimationOpacity ?? palette.defaultAnimationOpacity;
    layer.style.setProperty('--vanta-effect-opacity', String(opacity / 100));
    const next = preferences.vantaEnabled === true ? {
      style, colorHex, backgroundHex, color: parseInt(colorHex.slice(1), 16), backgroundColor: parseInt(backgroundHex.slice(1), 16),
    } : null;
    if (next?.style !== desired?.style || next?.color !== desired?.color || next?.backgroundColor !== desired?.backgroundColor) {
      desired = next;
      releaseEffect();
    }
    updateActivity();
  }

  function previewOpacity(opacity) {
    if (opacity == null) layer.style.removeProperty('--vanta-preview-opacity');
    else layer.style.setProperty('--vanta-preview-opacity', String(opacity / 100));
  }

  for (const name of ['focus', 'blur']) window.addEventListener(name, updateActivity);
  window.addEventListener('resize', () => { needsResize = true; });
  document.addEventListener('visibilitychange', updateActivity);
  motion.addEventListener('change', updateActivity);
  window.addEventListener('beforeunload', () => {
    desired = null;
    updateActivity();
  });
  return { apply, defaults, previewOpacity };
})();
