'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { startQuickTunnel, QuickTunnelError } = require('./quick-tunnel');

const localOrigin = 'http://127.0.0.1:34567';
const publicOrigin = 'https://fixture-phone.trycloudflare.com';

class FakeRelay extends EventEmitter {
  pid = 1234;
  exitCode = null;
  signalCode = null;
  stdout = new PassThrough();
  stderr = new PassThrough();

  stop(code, signal = null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit('close', code, signal);
  }

  kill(signal = 'SIGTERM') {
    this.stop(null, signal);
    return true;
  }
}

function failWith(log) {
  return relay => {
    relay.stderr.write(log + '\n');
    relay.stop(1);
  };
}

function signalReady(relay) {
  relay.stderr.write(`INF | ${publicOrigin} |\n`);
  relay.stderr.write('INF Registered tunnel connection connIndex=0\n');
}

function fixture(steps, options = { retryProvisioning: true }, wait = async () => {}) {
  const children = [];
  const delays = [];
  let preparations = 0;
  const start = startQuickTunnel(localOrigin, options, {
    prepare: async () => {
      preparations++;
      return 'fixture/cloudflared.exe';
    },
    launch: (_file, args) => {
      assert.deepEqual(args.slice(-2), ['--url', localOrigin]);
      const retries = args.indexOf('--retries');
      if (options.keepConnected) assert.equal(args[retries + 1], '6');
      else assert.equal(retries, -1);
      const previous = children.at(-1);
      assert.ok(!previous || previous.exitCode !== null || previous.signalCode);
      const step = steps[children.length];
      assert.equal(typeof step, 'function');
      const relay = new FakeRelay();
      children.push(relay);
      queueMicrotask(() => step(relay));
      return relay;
    },
    wait: (ms, value, options) => {
      delays.push(ms);
      return wait(ms, value, options);
    }
  });
  return { start, children, delays, preparations: () => preparations };
}

test('retries three transient provisioning failures and exposes only the registered relay', async () => {
  const exits = [];
  const { start, children, delays, preparations } = fixture([
    failWith('quick tunnel provisioning failed with status 503: private diagnostics'),
    failWith('failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": context deadline exceeded'),
    failWith('quick tunnel provisioning failed with status 502'),
    signalReady
  ], { retryProvisioning: true, onExit: error => exits.push(error) });

  const tunnel = await start;
  assert.equal(tunnel.url, publicOrigin);
  assert.equal(preparations(), 1);
  assert.equal(children.length, 4);
  assert.deepEqual(delays, [500, 1000, 2000]);
  assert.deepEqual(exits, []);
  children.at(-1).stop(1);
  assert.equal(exits.length, 1);
  assert.match(exits[0].message, /relay stopped/);
  await tunnel.close();
});

test('limits retries and keeps raw provisioning diagnostics out of the error', async () => {
  const failure = failWith('quick tunnel provisioning failed with status 503: private diagnostics');
  const { start, children, delays } = fixture([failure, failure, failure, failure]);

  await assert.rejects(start, error => {
    assert.ok(error instanceof QuickTunnelError);
    assert.match(error.message, /service could not create the Internet link/);
    assert.doesNotMatch(error.message, /private diagnostics/);
    return true;
  });
  assert.equal(children.length, 4);
  assert.deepEqual(delays, [500, 1000, 2000]);
});

test('retries a transient edge registration failure without returning its unregistered URL', async () => {
  const { start, children, delays } = fixture([relay => {
    relay.stderr.write('INF | https://not-registered.trycloudflare.com |\n');
    failWith('ERR Failed to create new quic connection error="failed to dial to edge with quic: timeout: no recent network activity"')(relay);
  }, signalReady], { retryProvisioning: true, keepConnected: true });
  const tunnel = await start;
  assert.equal(tunnel.url, publicOrigin);
  assert.equal(children.length, 2);
  assert.deepEqual(delays, [500]);
  await tunnel.close();
});

test('does not retry rate limits, authentication failures, or a local launch failure', async t => {
  const cases = [
    ['rate limit', failWith('quick tunnel provisioning failed with status 429: private diagnostics'), /limiting new Internet links/],
    ['certificate failure', failWith('failed to request quick Tunnel: tls: x509: certificate signed by unknown authority'), /could not reach Cloudflare/],
    ['edge authorization failure', relay => {
      relay.stderr.write(`INF | ${publicOrigin} |\n`);
      failWith('ERR Register tunnel error from server side: Unauthorized: Failed to get tunnel')(relay);
    }, /relay stopped/],
    ['local launch failure', relay => {
      relay.emit('error', new Error('spawn EACCES'));
      relay.stop(1);
    }, /could not start the Cloudflare internet relay/]
  ];
  for (const [name, step, message] of cases) {
    await t.test(name, async () => {
      const { start, children, delays } = fixture([step]);
      await assert.rejects(start, message);
      assert.equal(children.length, 1);
      assert.deepEqual(delays, []);
    });
  }
});

test('keeps a single startup attempt for callers that do not opt into retries', async () => {
  const { start, children, delays } = fixture([failWith('quick tunnel provisioning failed with status 503')], {});
  await assert.rejects(start, /service could not create the Internet link/);
  assert.equal(children.length, 1);
  assert.deepEqual(delays, []);
});

test('does not start a replacement when the backoff would exceed the startup window', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const failure = failWith('quick tunnel provisioning failed with status 503');
  const { start, children, delays } = fixture([relay => {
    now = 44800;
    failure(relay);
  }]);
  await assert.rejects(start, /service could not create the Internet link/);
  assert.equal(children.length, 1);
  assert.deepEqual(delays, []);
});

test('cancels a pending retry without launching a replacement relay', async () => {
  const controller = new AbortController();
  const reason = new Error('Stopped phone access');
  const { start, children, delays } = fixture([
    failWith('quick tunnel provisioning failed with status 503')
  ], { retryProvisioning: true, signal: controller.signal }, (ms, value, options) => {
    assert.equal(options.signal, controller.signal);
    queueMicrotask(() => controller.abort(reason));
    return delay(ms, value, options);
  });
  await assert.rejects(start, { name: 'AbortError', cause: reason });
  assert.equal(children.length, 1);
  assert.deepEqual(delays, [500]);
});

test('shuts down a relay on cancellation before registration', async () => {
  const controller = new AbortController();
  const reason = new Error('Stopped phone access');
  const { start, children, delays } = fixture([relay => {
    relay.stderr.write(`INF | ${publicOrigin} |\n`);
    controller.abort(reason);
  }], { retryProvisioning: true, signal: controller.signal });
  await assert.rejects(start, reason);
  assert.equal(children[0].signalCode, 'SIGTERM');
  assert.deepEqual(delays, []);
});

test('rejects a relay that exits immediately after reporting readiness', async () => {
  const { start, children } = fixture([relay => {
    signalReady(relay);
    relay.stop(1);
  }]);
  await assert.rejects(start, /relay stopped/);
  assert.equal(children.length, 1);
});

test('does not report a deliberate close as an unexpected relay exit', async () => {
  let exits = 0;
  const { start, children } = fixture([signalReady], { onExit: () => { exits++; } });
  const tunnel = await start;
  await tunnel.close();
  assert.equal(children[0].signalCode, 'SIGTERM');
  assert.equal(exits, 0);
});
