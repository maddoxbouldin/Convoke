'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { LiveRoom, isLiveRoomInvite } = require('./live-room');

async function until(predicate) {
  for (let tries = 0; tries < 200; tries++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for room state');
}

test('LAN peers synchronize the allowed transcript, queue turns, and approve local workers', async t => {
  const messages = [];
  let active = 0, maxActive = 0, approvals = 0, runs = 0, allow = false, completed;
  const host = new LiveRoom({
    address:'127.0.0.1',
    snapshot:() => ({workspace:'secret',chats:[{id:'c',title:'Chat',messages,workspacePath:'private'}]}),
    sendText:async (id,text,author) => {
      assert.equal(id,'c');
      maxActive = Math.max(maxActive,++active);
      await delay(10);
      messages.push({role:'user',content:text,author:author.name,attachments:['secret']});
      active--;
    },
    workerResult: value => { completed = value; }
  });
  const guest = new LiveRoom({
    confirmWorker: () => { approvals++; return allow; },
    runWorker: ({prompt}) => { runs++; return 'Mock result for ' + prompt; }
  });
  const other = new LiveRoom();
  t.after(() => { host.leave();guest.leave();other.leave(); });
  const {invite} = await host.host({name:'Host',scope:{type:'chat',id:'c'}});
  assert.ok(isLiveRoomInvite(invite));
  assert.ok(!isLiveRoomInvite(invite.replace('127.0.0.1','8.8.8.8')));
  const [a,b] = await Promise.all([guest.join({name:'Alice',invite}),other.join({name:'Bob',invite})]);
  assert.notEqual(a.selfId,b.selfId);
  await Promise.all([guest.send({chatId:'c',text:'A'}),other.send({chatId:'c',text:'B'})]);
  await until(() => guest.getState().transcript.chats[0].messages.length === 2 && other.getState().transcript.chats[0].messages.length === 2);
  assert.equal(maxActive,1);
  assert.deepEqual(guest.getState().transcript,other.getState().transcript);
  assert.ok(!JSON.stringify(guest.getState()).includes('secret'));
  assert.equal(guest.getState().invite,'');
  await assert.rejects(guest.send({chatId:null,text:'Wrong scope'}));
  await assert.rejects(guest.send({chatId:'private',text:'Wrong chat'}));
  const job = {peerId:a.selfId,chatId:'c',providerId:'test-provider',model:'test-model',prompt:'question'};
  await assert.rejects(host.requestWorker(job),/not offered/);
  guest.contribute({models:[job]});
  await until(() => host.getState().peers.find(p => p.id === a.selfId).models.length);
  await assert.rejects(host.requestWorker(job),/declined/);
  assert.equal(runs,0);
  allow = true;
  assert.deepEqual(await host.requestWorker(job),{text:'Mock result for question'});
  assert.equal(completed.name,'Alice');
  assert.equal(runs,1);
  assert.equal(approvals,2);
  guest.contribute({models:[]});
  await until(() => !host.getState().peers.find(p => p.id === a.selfId).models.length);
  await assert.rejects(host.requestWorker(job),/not offered/);
  host.leave();
  await until(() => guest.getState().role === 'offline' && other.getState().role === 'offline');
});

test('wrong invite secrets fail before disclosure, and guests can post to an empty shared project', async t => {
  let received;
  const host = new LiveRoom({address:'127.0.0.1', snapshot:() => ({chats:[]}),sendText:(id,text) => {received = {id,text};}});
  const guest = new LiveRoom();
  t.after(() => { host.leave();guest.leave(); });
  const {invite} = await host.host({name:'Host',scope:{type:'project',id:'p'}});
  await assert.rejects(guest.join({name:'Guest',invite:invite.split('#')[0] + '#' + 'A'.repeat(43)}));
  assert.equal(host.getState().peers.length,1);
  await guest.join({name:'Guest',invite});
  await guest.send({chatId:null,text:'Start'});
  await until(() => received);
  assert.deepEqual(received,{id:null,text:'Start'});
});
test('only an eligible local interface can host and queued turn failures reach their sender', async t => {
  const { liveRoomAddresses } = require('./live-room');
  const options = liveRoomAddresses();
  assert.ok(options.some(option => option.address === '127.0.0.1' && option.label));
  const notices = [];
  const guest = new LiveRoom({onError:message => notices.push(message)});
  const host = new LiveRoom({
    snapshot:() => ({chats:[{id:'c',title:'Chat',messages:[]}]}),
    sendText:() => { throw new Error('Private workspace path in underlying error'); }
  });
  t.after(() => { host.leave(); guest.leave(); });
  const scope = {type:'chat',id:'c'};
  await assert.rejects(host.host({scope,address:'0.0.0.0'}),/network interface/);
  const {invite} = await host.host({scope,address:'127.0.0.1'});
  assert.match(invite,/127\.0\.0\.1:/);
  await guest.join({invite});
  const before = host.getState().revision;
  await host.refresh();
  assert.equal(host.getState().revision,before);
  assert.deepEqual(await guest.send({chatId:'c',text:'test'}),{accepted:true});
  await until(() => notices.length === 1);
  assert.match(notices[0],/host could not finish/i);
  assert.doesNotMatch(notices[0],/private/i);
});

test('Internet invites use a loopback-only WebSocket origin and the encrypted room protocol', async t => {
  const { WebSocket, createWebSocketStream } = require('ws');
  const { ROOM_PATH } = require('./live-room-internet');
  const label = 'fixture-room.trycloudflare.com';
  const observer = [];
  const notices = [];
  const messages = [{role:'user',content:'Private fixture content'}];
  let origin, stopTunnel, closed = 0;
  const host = new LiveRoom({
    snapshot:() => ({chats:[{id:'c',title:'Fixture',messages}]}),
    startQuickTunnel:async (url, {onExit}) => {
      origin = url;
      stopTunnel = onExit;
      assert.equal(new URL(url).hostname,'127.0.0.1');
      return {url:'https://' + label,close:async () => { closed++; }};
    },
    waitForRoute:async (url, nonce) => {
      assert.equal(url,'https://' + label);
      const res = await fetch(origin + ROOM_PATH + '/ready', {method:'HEAD'});
      assert.equal(res.status,204);
      assert.equal(res.headers.get('x-convoke-room'),nonce);
    },
    sendText:(id,text) => messages.push({role:'user',content:text}),
    onError:error => notices.push(error)
  });
  const guest = new LiveRoom({connectInternet:hostname => {
    assert.equal(hostname,label);
    const ws = new WebSocket(origin.replace('http:', 'ws:') + ROOM_PATH);
    ws.on('message', (data, binary) => {
      assert.ok(binary);
      observer.push(data);
    });
    const stream = createWebSocketStream(ws);
    stream.on('end', () => stream.destroy());
    return stream;
  }});

  t.after(() => { guest.leave(); host.leave(); });
  const {invite,transport} = await host.host({transport:'internet',scope:{type:'chat',id:'c'}});
  assert.equal(transport,'internet');
  assert.ok(isLiveRoomInvite(invite));
  assert.match(invite,/^convoke:\/\/live-room\/v2\/fixture-room\.trycloudflare\.com#/);
  for (const invalid of ['localhost','evil.com','host.trycloudflare.com.example.com',
    'foo@fixture-room.trycloudflare.com',label + ':443',label + '/other',label + '?data=1']) {
    assert.ok(!isLiveRoomInvite(invite.replace(label,invalid)));
  }
  assert.equal((await fetch(origin + '/')).status,404);
  await assert.rejects(guest.join({invite:invite.split('#')[0] + '#' + 'A'.repeat(43)}));
  assert.equal(host.getState().peers.length,1);
  const joined = await guest.join({invite});
  assert.equal(joined.transport,'internet');
  assert.deepEqual(joined.transcript.chats[0].messages,messages);
  await guest.send({chatId:'c',text:'A shared fixture reply'});
  await until(() => guest.getState().transcript.chats[0].messages.length === 2);
  assert.ok(!Buffer.concat(observer).includes('Private fixture content'));
  assert.ok(!Buffer.concat(observer).includes(invite.split('#')[1]));
  stopTunnel(new Error('test disconnect'));
  await until(() => guest.getState().role === 'offline');
  assert.equal(host.getState().role,'offline');
  assert.equal(notices.length,1);
  assert.equal(closed,1);
});
