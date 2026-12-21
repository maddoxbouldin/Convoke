'use strict';
const assert = require('node:assert/strict');
const {createWebPanel, partition, thread, allowed, servicePartition} = require('./web-panel');

async function run() {
  const {app, BrowserWindow, session} = require('electron');
  app.setPath('userData', process.argv[2]);
  await app.whenReady();
  const profile = session.fromPartition(partition);
  // Simulate sign-in without a user account or any network traffic.
  profile.protocol.handle('https', () => new Response('<title>Example chat</title>', {
    headers: {'Content-Type':'text/html'},
  }));
  for (const source of ['freebuff', 'freecode']) {
    session.fromPartition(servicePartition(source)).protocol.handle('https', () =>
      new Response('<title>Workspace</title>', {headers:{'Content-Type':'text/html'}}));
  }
  const owner = new BrowserWindow({show:false});
  const events = [];
  const send = createWebPanel(owner, (_, state) => events.push(state));
  const rect = {x:100,y:80,width:400,height:300};
  const open = async (source, url) => {
    await send({action:'open',source,url});
    await send({action:'bounds',rect});
    const wc = owner.contentView.children[0].webContents;
    if (wc.isLoading()) await require('node:events').once(wc,'did-stop-loading');
    assert.equal(wc.session,session.fromPartition(servicePartition(source)));
    assert.equal(await wc.executeJavaScript('typeof window.convoke'), 'undefined');
    return wc;
  };
  const chat = await open('chatgpt', 'https://chatgpt.com/c/example');
  assert.equal(events.at(-1).entry.url, 'https://chatgpt.com/c/example');
  if (process.argv[3] === 'first') {
    await profile.cookies.set({url:'https://chatgpt.com/', name:'example',value:'signed-in',secure:true,
      httpOnly:true, expirationDate:Math.floor(Date.now()/1000)+300});
    await profile.cookies.flushStore();
  }
  const cloud = await open('cloud', 'https://chatgpt.com/codex/cloud/tasks/task_test');
  assert.notEqual(cloud,chat);
  assert.equal(events.at(-1).entry.source,'cloud');
  assert.equal((await cloud.session.cookies.get({name:'example'}))[0].value,'signed-in');
  assert.deepEqual(await session.defaultSession.cookies.get({name:'example'}),[]);
  await send({action:'close'});
  assert.equal(owner.contentView.children.length,0);
  assert.equal(await open('chatgpt'),chat);
  await assert.rejects(send({action:'open',source:'chatgpt',url:'https://example.org/c/example'}));
  for (const [source,host] of [['freebuff','freebuff.com'],['freecode','freecode.sh']]) {
    const service = await open(source);
    assert.notEqual(service.session, profile);
    assert.equal(new URL(service.getURL()).hostname,host);
    assert.equal(events.at(-1).entry,undefined);
    if (process.argv[3] === 'first') {
      await service.session.cookies.set({url:'https://'+host+'/', name:'signed', value:source, secure:true,
        expirationDate:Math.floor(Date.now()/1000)+300});
      await service.session.cookies.flushStore();
    }
    assert.equal((await service.session.cookies.get({name:'signed'}))[0].value,source);
    await assert.rejects(send({action:'open',source,url:'https://chatgpt.com/c/example'}));
  }
  owner.destroy();
}

if (process.versions.electron) {
  run().then(() => require('electron').app.quit()).catch(error => {
    console.error(error);
    require('electron').app.exit(1);
  });
} else {
  const test = require('node:test');
  test('interactive provider profiles only accept their own HTTPS service and sign-in hosts',()=>{
    assert.notEqual(servicePartition('freecode'),servicePartition('freebuff'));
    assert.ok(allowed('https://freecode.sh/app','freecode'));
    assert.ok(allowed('https://freebuff.com/login','freebuff'));
    assert.ok(allowed('https://github.com/login','freebuff'));
    for(const url of ['https://freebuff.com.evil.test','http://freebuff.com','https://freecode.sh','https://chatgpt.com/c/x'])
      assert.equal(allowed(url,'freebuff'),false);
    assert.equal(allowed('https://freebuff.com/','chatgpt'),false);
  });
  test('only permanent OpenAI conversation links appear in the sidebar', () => {
    for (const url of ['https://chatgpt.com/auth/login?token=x','https://auth.openai.com/c/login',
      'https://chatgpt.com/','https://chatgpt.com.evil.test/c/a','https://chatgpt.com:8000/c/a']) assert.equal(thread(url),undefined);
    assert.equal(allowed('file:///example'),false);
    assert.equal(thread('https://chatgpt.com/g/g-abc/c/123?session=secret#private').url,'https://chatgpt.com/g/g-abc/c/123');
    assert.equal(thread('https://chatgpt.com/codex/cloud/tasks/task_123').source,'cloud');
  });
  test('web tabs share a persistent profile isolated from Convoke across two launches', {
    skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
  }, async t => {
    const fs = require('node:fs');
    const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'convoke-web-test-'));
    t.after(() => fs.rmSync(dir, {recursive:true,force:true,maxRetries:5}));
    for (const launch of ['first','second']) await require('node:util').promisify(require('node:child_process').execFile)(
      require('electron'), [__filename,dir,launch], {timeout:90000, windowsHide:true});
  });
}
