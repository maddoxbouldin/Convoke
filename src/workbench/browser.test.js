'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function checkSignIn() {
  const { app, BrowserWindow } = require('electron');
  app.setPath('userData', process.argv[2]);
  await app.whenReady();
  const { createBrowsers } = require('./browser');
  const owner = new BrowserWindow({ show: false, width: 720, height: 540 });
  const browser = createBrowsers(() => {}, () => owner);
  const servers = [];
  async function serve(handler) {
    const server = require('node:http').createServer(handler);
    servers.push(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + server.address().port;
  }
  const visible = () => owner.contentView.children[0]?.webContents;
  const tabs = () => browser.list('fixture');
  async function until(check, message) {
    const end = Date.now() + 15000;
    do {
      if (await check()) return;
      await delay(50);
    } while (Date.now() < end);
    assert.fail(message + ' ' + JSON.stringify(tabs()));
  }
  try {
    const provider = await serve((request, response) => {
      response.setHeader('Content-Type', 'text/html');
      response.end('<title>Provider</title><script>window.linked = !!window.opener</script>');
    });
    const attempts = new Map();
    const site = await serve((request, response) => {
      // Don't reuse idle sockets. Chromium internally replays stale socket reads.
      response.setHeader('Connection', 'close');
      if (request.url.startsWith('/drop')) {
        const count = (attempts.get(request.url) || 0) + 1;
        attempts.set(request.url, count);
        if (request.url !== '/drop-once' || count === 1) return request.socket.destroy();
        return response.end('<title>Recovered</title>');
      }
      if (request.url === '/redirect') {
        response.writeHead(302, { Location: '/drive?code=private#token' });
        return response.end();
      }
      if (request.url.startsWith('/drive?')) {
        response.setHeader('Content-Type', 'text/html');
        return response.end('<title>Drive</title><a href="/denied">Files</a><button aria-label="Upload" onclick="window.chosen=true">+</button><p>Folder</p>');
      }
      if (request.url === '/denied') {
        response.writeHead(403, { 'Content-Type': 'text/html' });
        return response.end('Denied');
      }
      if (request.url === '/post' && request.method === 'POST') {
        let body = '';
        request.on('data', chunk => { body += chunk; });
        request.on('end', () => response.end(body === 'state=test' ? '<title>Form received</title>' : 'Wrong body'));
        return;
      }
      if (request.url.startsWith('/__/auth/handler')) {
        response.writeHead(302, { Location: provider + '/login' });
        return response.end();
      }
      response.setHeader('Content-Type', 'text/html');
      response.end('<title>Sign in</title><script>window.addEventListener("message", event => { if (event.origin === "' +
        provider + '") window.received = event.data })</script>');
    });
    browser.setViewport('fixture', { x: 0, y: 0, width: 600, height: 400 });
    const first = browser.open('fixture', site);
    const parent = visible();
    await until(() => parent.getTitle() === 'Sign in', 'Sign-in page did not load');
    // Keep the test window hidden while exercising the foreground-only tools.
    owner.isVisible = () => true;
    await parent.executeJavaScript(`document.body.innerHTML = '<input hidden type=file accept="video/*"><input type=file>';
      document.onchange = e => window.selected = e.target.files[0].name; true`);
    const file = path.join(process.argv[2], 'test video.mp4');
    fs.writeFileSync(file, Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex'));
    const act = options => browser.interact('fixture', { tab: first.id, url: site, signal: new AbortController().signal,
      name: 'browser_attach_file', file, ...options });
    assert.equal((await act({ name: 'browser_read' })).fileFields[0].accept, 'video/*');
    await assert.rejects(act({ url: site + '/wrong' }), /approved URL/);
    await assert.rejects(act({}), /field number/);
    await act({ field: '1' });
    assert.equal(await parent.executeJavaScript('window.selected'), 'test video.mp4');
    assert.equal(parent.debugger.isAttached(), false);
    assert.doesNotMatch(parent.getUserAgent(), /Electron|Convoke/i);
    assert.match(parent.getUserAgent(), /Chrome\//);
    assert.equal(await parent.executeJavaScript("navigator.clipboard.writeText('copied').then(() => 'ok', e => e.name)", true), 'ok');
    // A status poll can legitimately return loading while the response is committed
    // but the renderer is still busy. Only assert the final page after it settles.
    async function status() {
      let result;
      await until(async () => {
        result = await browser.interact('fixture', { name: 'browser_status', signal: AbortSignal.timeout(10000) });
        return !result.loading;
      }, 'Browser status never settled');
      return result;
    }
    browser.navigate('fixture', first.id, { url: site + '/drop-once' });
    assert.equal((await status()).httpStatus, 200);
    assert.equal(parent.getTitle(), 'Recovered');
    assert.equal(attempts.get('/drop-once'), 2);
    browser.navigate('fixture', first.id, { url: site + '/drop-always' });
    assert.match((await status()).error, /ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET/);
    assert.equal(attempts.get('/drop-always'), 2);
    const failed = require('node:events').once(parent, 'did-fail-load');
    browser.navigate('fixture', first.id, { url: site + '/drop-cancel' });
    assert.equal((await failed)[3], site + '/drop-cancel');
    browser.navigate('fixture', first.id, { url: site + '/redirect' });
    const landed = await status();
    assert.equal(landed.httpStatus, 200);
    assert.equal(landed.url, site);
    assert.ok(landed.page);
    assert.doesNotMatch(JSON.stringify(landed), /private|token/);
    const target = { page: landed.page, url: landed.url };
    const read = await act({ ...target, name: 'browser_read' });
    assert.match(read.text, /Folder/);
    assert.deepEqual(read.controlLabels, ['Upload']);
    await parent.executeJavaScript('document.body.insertAdjacentHTML("beforeend", ' +
      JSON.stringify('<main style="height:280px;overflow:auto"><div style="height:1200px">Files</div></main>') + ')');
    const scrolled = await act({ ...target, name: 'browser_scroll', direction: 'down' });
    assert.equal(scrolled.nested, true);
    assert.ok(scrolled.scrollY > 0);
    assert.doesNotMatch(JSON.stringify(read), /private|token/);
    await assert.rejects(act({ ...target, url: provider, name: 'browser_read' }), /approved URL/);
    await act({ ...target, name: 'browser_click', label: 'Upload' });
    assert.equal(await parent.executeJavaScript('window.chosen'), true);
    await act({ ...target, name: 'browser_click', label: 'Files' });
    await until(() => parent.getURL() === site + '/denied', 'Link did not navigate');
    assert.equal((await status()).httpStatus, 403);
    await delay(450);
    assert.equal(attempts.get('/drop-cancel'), 1);
    assert.equal(parent.getURL(), site + '/denied');
    await assert.rejects(act({ ...target, name: 'browser_read' }), /approved URL/);
    browser.navigate('fixture', first.id, { url: site });
    await until(() => parent.getTitle() === 'Sign in', 'Return to login failed');
    delete owner.isVisible;
    await parent.executeJavaScript("window.child = window.open('/__/auth/handler?state=test', 'login'); true", true);
    await until(() => visible() !== parent && visible()?.getTitle() === 'Provider', 'Redirect did not finish');
    const popup = visible();
    assert.equal(popup.session, parent.session);
    assert.equal(await popup.executeJavaScript('window.linked'), true, 'The provider lost its opener');
    assert.equal(await parent.executeJavaScript('!!window.child && !window.child.closed'), true);
    assert.equal(await popup.executeJavaScript('typeof require'), 'undefined');
    await popup.executeJavaScript('opener.postMessage("approved", "' + site + '")');
    await until(() => parent.executeJavaScript('window.received === "approved"'), 'Missing sign-in result');
    await popup.executeJavaScript('setTimeout(() => window.close(), 25); true');
    await until(() => tabs().length === 1 && visible() === parent, 'Popup did not return to opener');
    assert.equal(tabs()[0].id, first.id);
    assert.equal(await parent.executeJavaScript('window.child.closed'), true);

    // A login SDK may reserve an empty window during the click and only
    // navigate it once the sign-in URL is ready.
    await parent.executeJavaScript("window.waiting = window.open('', 'waiting'); true", true);
    await until(() => tabs().length === 2 && visible() !== parent, 'No blank sign-in window');
    await parent.executeJavaScript("window.waiting.location.href = '/__/auth/handler'; true");
    await until(() => visible()?.getTitle() === 'Provider', 'Blank popup did not navigate');
    assert.equal(await visible().executeJavaScript('window.linked'), true);
    browser.close('fixture', tabs().find(tab => tab.active).id);
    await until(() => visible() === parent && parent.executeJavaScript('window.waiting.closed'), 'Manual close was not observed');

    await parent.executeJavaScript(`const form = document.createElement('form');
      form.method = 'POST'; form.action = '/post'; form.target = 'formPopup';
      const input = document.createElement('input');
      input.name = 'state'; input.value = 'test';
      form.append(input); document.body.append(form); form.submit(); true`, true);
    await until(() => visible()?.getTitle() === 'Form received', 'Popup lost the POST request');
    assert.equal(tabs().length, 2);
    browser.close('fixture', tabs().find(tab => tab.active).id);
    assert.equal(visible(), parent);

    for (const target of ['file:///tmp/blocked', 'data:text/html,invalid', 'https://user:pw@example.com']) {
      await parent.executeJavaScript('window.open(' + JSON.stringify(target) + '); true', true);
      assert.equal(tabs().length, 1);
    }
    // Closing the originating tab must not take ordinary links with it.
    await parent.executeJavaScript("window.open('/article', '_blank', 'noopener'); true", true);
    await until(() => visible() !== parent && visible()?.getTitle() === 'Sign in', 'New tab did not load');
    const article = visible();
    assert.equal(await article.executeJavaScript('window.opener === null'), true);
    browser.close('fixture', first.id);
    await until(() => parent.isDestroyed(), 'Parent tab did not close');
    assert.equal(visible(), article);
    assert.equal(article.isDestroyed(), false);
    browser.disposeConversation('fixture');
    assert.equal(tabs().length, 0);
    assert.equal(visible(), undefined);
  } finally {
    browser.dispose();
    owner.destroy();
    for (const server of servers) server.close();
  }
}

if (process.versions.electron) {
  const { app } = require('electron');
  checkSignIn().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
} else {
  const test = require('node:test');
  const { execFile } = require('node:child_process');
  test('embedded browser preserves the sign-in popup across an origin change and returns to its opener', {
    skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
  }, async t => {
    const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'convoke-browser-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
    await require('node:util').promisify(execFile)(require('electron'), [__filename, directory], {
      timeout: 150000, windowsHide: true,
    });
  });
}
