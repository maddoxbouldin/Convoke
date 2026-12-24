'use strict';

const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const MAX_FRAME = 4 * 1024 * 1024;
const replaced = Symbol('viewer replaced');

// Use a topology-specific identifier. Never switch to a different display
// just because it inherited the old display's index or Windows display id.
function monitors(screen) {
  const primary = screen.getPrimaryDisplay().id;
  const displays = screen.getAllDisplays().filter(d => d.id !== -1 && d.id !== -10);
  const layout = JSON.stringify(displays.map(d => [d.id, d.label, d.bounds, d.rotation, d.scaleFactor]));
  return displays.map((display, index) => {
    const { width, height } = display.bounds;
    const scale = display.scaleFactor || 1;
    const id = createHash('sha256').update(layout + ':' + index).digest('hex').slice(0, 24);
    const name = display.label?.trim();
    return { display, info: { id, label: 'Display ' + (index + 1) + (name ? ' · ' + name : ''),
      primary: display.id === primary, width: Math.round(width * scale), height: Math.round(height * scale) } };
  });
}

function frameInterval(config, bytes) {
  // kb/s equals bits per millisecond. Use actual encoded size, including
  // framing, so motion slows down instead of accumulating queued frames.
  return Math.max(1000 / config.fps, (bytes + 4) * 8 / config.bandwidthKbps);
}

function createScreenStreaming({ screen, powerMonitor, settings, open }) {
  let config = settings();
  let active, closed = false, suspended = false;
  let locked = powerMonitor.getSystemIdleState(1) === 'locked';
  const stop = () => active?.abort();
  const events = [
    [powerMonitor, 'suspend', () => { suspended = true; stop(); }],
    [powerMonitor, 'resume', () => { suspended = false; locked = powerMonitor.getSystemIdleState(1) === 'locked'; }],
    [powerMonitor, 'lock-screen', () => { locked = true; stop(); }],
    [powerMonitor, 'unlock-screen', () => { locked = false; }],
    ...['display-added', 'display-removed', 'display-metrics-changed'].map(event => [screen, event, stop]),
  ];
  for (const [source, name, handler] of events) source.on(name, handler);

  function refresh() {
    config = settings();
    if (!config?.enabled) stop();
  }

  async function serve({ id, signal: session, res, headers, reply, onViewing }) {
    if (closed || session.aborted || res.destroyed) return;
    if (!config?.enabled) return reply(403, { error: 'Turn on Screen streaming in Convoke Settings → Remote Control on your computer.' });
    if (locked || suspended || powerMonitor.getSystemIdleState(1) === 'locked') {
      return reply(503, { error: 'Wake and unlock your computer to view its screens.' });
    }
    const entries = monitors(screen);
    if (!id) {
      const { fps, bandwidthKbps, quality, maxWidth } = config;
      return reply(200, { displays: entries.map(item => item.info), fps, bandwidthKbps, maxWidth, quality });
    }
    const target = entries.find(item => item.info.id === id);
    if (!target) return reply(409, { error: 'Display layout changed. Choose a monitor again.' });

    // One active viewer per workspace. A switch cancels outstanding capture,
    // timers and backpressure waits before opening the next source.
    active?.abort(replaced);
    const controller = active = new AbortController();
    const signal = AbortSignal.any([session, controller.signal]);
    const disconnect = () => controller.abort();
    const revoke = () => {
      if (active === controller) onViewing?.(undefined);
      if (res.destroyed) return;
      // End a superseded stream cleanly so two browsers don't keep
      // reconnecting and taking the monitor back from one another.
      if (signal.reason === replaced) {
        if (res.headersSent) res.end();
        else reply(409, { replaced: true });
      } else res.destroy();
    };
    res.once('close', disconnect);
    signal.addEventListener('abort', revoke, { once: true });
    try {
      const frame = await open(target.display, config, signal);
      signal.throwIfAborted();
      while (!signal.aborted) {
        const start = performance.now();
        const bytes = await frame(config);
        signal.throwIfAborted();
        if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_FRAME) throw Error('Invalid frame.');
        if (!res.headersSent) {
          onViewing?.(target.info.label);
          res.writeHead(200, { ...headers, 'Content-Type': 'application/octet-stream', 'X-Convoke-Phone': '1',
            'X-Accel-Buffering': 'no', 'Cache-Control': 'private, no-store, no-transform' });
        }
        const prefix = Buffer.allocUnsafe(4);
        prefix.writeUInt32BE(bytes.length);
        const packet = Buffer.concat([prefix, bytes]);
        if (!res.write(packet)) await once(res, 'drain', { signal });
        const wait = Math.ceil(frameInterval(config, bytes.length) - (performance.now() - start));
        if (wait > 0) await delay(wait, undefined, { signal });
      }
    } catch (error) {
      if (!signal.aborted && !res.destroyed) {
        if (res.headersSent) res.destroy();
        else reply(503, { error: error.publicMessage || 'Cannot capture this display. Check screen recording permission and try again.' });
      }
    } finally {
      signal.removeEventListener('abort', revoke);
      res.off('close', disconnect);
      controller.abort();
      if (active === controller) {
        active = undefined;
        onViewing?.(undefined);
      }
    }
  }

  function close() {
    closed = true;
    stop();
    for (const [source, name, handler] of events) source.off(name, handler);
  }

  return { serve, refresh, close };
}

module.exports = { createScreenStreaming, frameInterval };
