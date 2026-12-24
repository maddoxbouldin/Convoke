'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const between = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));
const flush = () => new Promise(resolve => setImmediate(resolve));

function packet(...bytes) {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, Buffer.from(bytes)]);
}

function framesFrom(...parts) {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    }
  });
}

test('a superseded viewer pauses instead of taking back the screen', async t => {
  const headers = { 'x-convoke-phone': '1' };
  const viewer = createViewer(async url => url.endsWith('/screens')
    ? Response.json({ displays: [{ id: 'primary', label: 'Monitor', width: 640, height: 480 }] }, { headers })
    : new Response(framesFrom(packet(1)), { headers: { ...headers, 'content-type': 'application/octet-stream' } }));
  t.after(() => viewer.sync(false));
  viewer.sync(true);
  await flush();
  assert.equal(viewer.ui.screenViewerStatus.textContent, 'Paused');
  assert.equal(viewer.ui.screenFrame.hidden, true);
});

test('phone screen framing supports fragmented headers, partial JPEGs, and coalesced frames', async () => {
  const readScreenFrames = vm.runInNewContext(`
    const screenFrameLimit = 4 * 1024 * 1024;
    ${between('async function readScreenFrames(', 'async function paintScreenFrame(')}
    readScreenFrames;
  `);
  const input = Buffer.concat([packet(1, 2, 3), packet(4), packet(5, 6)]);
  for (let index = 1; index < input.length; index++) {
    const stream = framesFrom(input.subarray(0, index), input.subarray(index));
    const frames = [];
    await readScreenFrames(stream, frame => frames.push([...frame]));
    assert.deepEqual(frames, [[1, 2, 3], [4], [5, 6]]);
    assert.equal(stream.locked, false);
  }
  for (const length of [0, 4 * 1024 * 1024 + 1]) {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(length);
    await assert.rejects(readScreenFrames(framesFrom(header), assert.fail), /Invalid screen frame length/);
  }
  await assert.rejects(readScreenFrames(framesFrom(packet(1, 2).subarray(0, 5)), assert.fail), /Incomplete screen frame/);
});

function createViewer(fetch) {
  const callbacks = new Map();
  const objectUrls = new Map();
  const drawn = [];
  const ui = Object.fromEntries([
    'appHeader', 'showChats', 'showScreens', 'screenViewer', 'screenDisplay', 'screenPlayback', 'screenFullscreen',
    'screenFrame', 'screenViewerEmpty', 'screenViewerMessage', 'screenViewerDetail', 'screenViewerStatus', 'screenViewerSize', 'screenRetry'
  ].map(name => [name, {
    hidden: true,
    dataset: {},
    setAttribute() {},
    removeAttribute() {},
    hasAttribute: () => false,
    querySelector: () => ({ setAttribute() {} }),
    replaceChildren(...options) { this.options = options; },
    addEventListener(event, listener) { callbacks.set(`${name}:${event}`, listener); }
  }]));
  ui.screenFrame.getContext = () => ({ drawImage: image => { drawn.push(image.bytes[0]); } });
  const sync = vm.runInNewContext(`
    let token = 'phone-test-token';
    ${between('let screenActive = false;', 'function loadSession(')}
    ${between('async function fetchPhoneResponse(', 'async function fetchRemote(')}
    ${between('function setScreenStatus(', 'function pollDelay(')}
    ${between('ui.showChats.addEventListener(', 'ui.openChats.addEventListener(')}
    syncScreenViewer;
  `, {
    ui, fetch, Blob, AbortController, setTimeout, clearTimeout,
    document: { addEventListener() {} },
    Option: class { constructor(label, value) { Object.assign(this, { label, value }); } },
    URL: {
      createObjectURL(blob) { const url = Symbol(); objectUrls.set(url, blob); return url; },
      revokeObjectURL(url) { objectUrls.delete(url); }
    },
    Image: class {
      naturalWidth = 1280;
      naturalHeight = 720;
      removeAttribute() { this.src = undefined; }
      async decode() { this.bytes = new Uint8Array(await objectUrls.get(this.src).arrayBuffer()); }
    }
  });
  return { ui, sync, objectUrls, drawn, fire: (name, event) => callbacks.get(`${name}:${event}`)() };
}

test('phone screens authenticate both requests, release the previous stream, and resume after pause', async t => {
  const requests = [];
  const capture = [];
  const viewer = createViewer(async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer phone-test-token');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'no-referrer');
    requests.push(url);
    if (url === '/remote/api/chats/screens') {
      return Response.json({ displays: [
        { id: 'side', label: 'Side display', width: 1440, height: 2560 },
        { id: 'main', label: 'Main display', width: 1920, height: 1080, primary: true }
      ] }, { headers: { 'x-convoke-phone': '1' } });
    }
    const body = new ReadableStream({
      start(controller) {
        const item = { signal: options.signal, controller };
        capture.push(item);
        item.signal.addEventListener('abort', () => controller.error(item.signal.reason), { once: true });
      }
    });
    return new Response(body, { headers: { 'x-convoke-phone': '1', 'content-type': 'application/octet-stream' } });
  });
  t.after(() => viewer.sync(false));
  viewer.sync(true);
  await flush();
  assert.deepEqual(requests, ['/remote/api/chats/screens', '/remote/api/chats/screens/main']);
  capture[0].controller.enqueue(Buffer.concat([packet(1), packet(2), packet(3)]));
  await flush();
  assert.deepEqual(viewer.drawn, [1, 3]);
  assert.equal(viewer.objectUrls.size, 0);
  assert.equal(viewer.ui.screenViewerStatus.textContent, 'Live');

  viewer.ui.screenDisplay.value = 'side';
  viewer.fire('screenDisplay', 'change');
  await flush();
  assert.equal(requests.at(-1), '/remote/api/chats/screens/side');
  assert.equal(capture[0].signal.aborted, true);
  assert.equal(viewer.ui.screenFrame.hidden, true);
  capture[1].controller.enqueue(packet(4));
  await flush();

  viewer.fire('screenPlayback', 'click');
  assert.equal(capture[1].signal.aborted, true);
  assert.equal(viewer.ui.screenFrame.hidden, true);
  assert.equal(viewer.ui.screenViewerStatus.textContent, 'Paused');
  viewer.fire('screenPlayback', 'click');
  await flush();
  capture[2].controller.enqueue(packet(5));
  await flush();
  assert.equal(viewer.ui.screenViewerStatus.textContent, 'Live');
  viewer.sync(false);
  assert.equal(capture[2].signal.aborted, true);
  assert.equal(viewer.ui.screenFrame.hidden, true);
  assert.deepEqual(viewer.drawn, [1, 3, 4, 5]);
});

test('phone screen permission errors show the desktop setting without starting a stream', async t => {
  const requests = [];
  const viewer = createViewer(async url => {
    requests.push(url);
    return Response.json({ error: 'Screen streaming is off.' }, { status: 403, headers: { 'x-convoke-phone': '1' } });
  });
  t.after(() => viewer.sync(false));
  viewer.sync(true);
  await flush();
  assert.deepEqual(requests, ['/remote/api/chats/screens']);
  assert.match(viewer.ui.screenViewerDetail.textContent, /Settings.*Remote Control.*Screen streaming/);
  assert.equal(viewer.ui.screenRetry.hidden, false);
  assert.equal(viewer.ui.screenFrame.hidden, true);
});

test('phone screens reload the display list after a monitor is removed', { timeout: 4000 }, async t => {
  let enumerations = 0;
  const replacement = Promise.withResolvers();
  const viewer = createViewer(async (url, options) => {
    const headers = { 'x-convoke-phone': '1' };
    if (url.endsWith('/screens')) {
      const id = ++enumerations === 1 ? 'removed' : 'replacement';
      return Response.json({ displays: [{ id, label: id, width: 1280, height: 720, primary: true }] }, { headers });
    }
    if (url.endsWith('/removed')) return Response.json({ error: 'Display unavailable' }, { status: 409, headers });
    assert.match(url, /\/replacement$/);
    replacement.resolve(options.signal);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(packet(9));
        options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true });
      }
    });
    return new Response(body, { headers: { ...headers, 'content-type': 'application/octet-stream' } });
  });
  t.after(() => viewer.sync(false));
  viewer.sync(true);
  await flush();
  assert.equal(viewer.ui.screenViewerStatus.textContent, 'Reconnecting');
  const signal = await replacement.promise;
  await flush();
  assert.equal(viewer.ui.screenDisplay.value, 'replacement');
  assert.equal(viewer.ui.screenViewerStatus.textContent, 'Live');
  assert.deepEqual(viewer.drawn, [9]);
  viewer.sync(false);
  assert.equal(signal.aborted, true);
});
