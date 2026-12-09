'use strict';

const crypto = require('node:crypto');
const net = require('node:net');
const os = require('node:os');
const { isDeepStrictEqual } = require('node:util');

const {createInternetOrigin, connectInternet, waitForRoute, HOST_PATTERN} = require('./live-room-internet');

const FRAME_LIMIT = 4 * 1024 * 1024;
const MAX_CHATS = 1000;
const TEXT_LIMIT = 64000;
const WORK_TIMEOUT = 5 * 60 * 1000;
const VERSION = 'convoke-live-room-v1';
const fail = message => { throw new Error(message); };
const check = (condition, message = 'Invalid room message.') => { if (!condition) fail(message); };

function field(value, limit) {
  check(typeof value === 'string' && value.trim().length && value.length <= limit);
  return value;
}

function localAddress(address) {
  if (!net.isIPv4(address)) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 169 && b === 254);
}

function liveRoomAddresses({ systemOrder = false } = {}) {
  const options = [];
  for (const [label,entries] of Object.entries(os.networkInterfaces())) {
    for (const {address} of entries || []) {
      if (!localAddress(address)) continue;
      let priority = 1;
      if (address.startsWith('127.')) priority = 4;
      else if (address.startsWith('169.254.')) priority = 3;
      else if (/virtual|vethernet|hyper-v|vmware|vbox|loopback|docker|wsl|tunnel|vpn|wireguard|tailscale|zerotier|utun/i.test(label)) priority = 2;
      else if (/wi-?fi|ethernet|wireless|^en[0-9ops]|^eth|^wl/i.test(label)) priority = 0;
      options.push({address,label:priority === 4 ? 'This computer only' : label,priority});
    }
  }
  // Keep physical adapters ahead of VPN and virtual adapters. Phone pairing
  // keeps the OS's interface order within each group for the default link.
  options.sort((a,b) => a.priority - b.priority || (systemOrder ? 0 : a.label.localeCompare(b.label)));
  const seen = new Set();
  return options.filter(({address}) => {
    if (seen.has(address)) return false;
    seen.add(address);
    return true;
  }).map(({address,label}) => ({address,label}));
}

function parseInvite(invite) {
  const value = field(invite, 256).trim();
  const internet = /^convoke:\/\/live-room\/v2\/([^/#]+)#([A-Za-z0-9_-]{43})$/.exec(value);
  if (internet && HOST_PATTERN.test(internet[1])) {
    return {transport:'internet',address:internet[1],key:Buffer.from(internet[2],'base64url')};
  }
  const match = /^convoke:\/\/live-room\/v1\/([\d.]+):(\d{1,5})#([A-Za-z0-9_-]{43})$/.exec(value);
  check(match && localAddress(match[1]) && +match[2] > 0 && +match[2] <= 65535, 'Invalid Live Room invite.');
  return {transport:'lan',address:match[1],port:+match[2],key:Buffer.from(match[3],'base64url')};
}

// Both endpoints contribute fresh nonces. Independent directional keys and counters
// authenticate the handshake transcript and prevent replay within or across sessions.
function channel(socket, key, hosting, onMessage, onClose) {
  const header = Buffer.alloc(4);
  let headerBytes = 0, payload, payloadBytes = 0;
  let readKey, writeKey, readSeq = 0n, writeSeq = 0n;
  const challenge = crypto.randomBytes(32);
  let authenticated = false, rate = 0, since = Date.now();
  const timer = setTimeout(() => socket.destroy(), 10000);
  function frame(body) {
    check(body.length <= FRAME_LIMIT && !socket.destroyed && socket.writable &&
      socket.writableLength < FRAME_LIMIT * 2, 'Room connection is unavailable.');
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length);
    socket.write(Buffer.concat([header, body]));
  }
  function send(message) {
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64BE(writeSeq++, 4);
    const cipher = crypto.createCipheriv('aes-256-gcm', writeKey, iv);
    const body = Buffer.from(JSON.stringify(message));
    frame(Buffer.concat([cipher.update(body), cipher.final(), cipher.getAuthTag()]));
  }
  function receive(body) {
    if (!readKey) {
      check(body.length === 32);
      const salt = hosting ? Buffer.concat([challenge,body]) : Buffer.concat([body,challenge]);
      const derive = side => Buffer.from(crypto.hkdfSync('sha256',key,salt,VERSION + side,32));
      readKey = derive(hosting ? 'guest' : 'host');
      writeKey = derive(hosting ? 'host' : 'guest');
      if (!hosting) onMessage(null); // client proves invite possession with encrypted hello
      return;
    }
    check(body.length > 16);
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64BE(readSeq++, 4);
    const decipher = crypto.createDecipheriv('aes-256-gcm',readKey,iv);
    decipher.setAuthTag(body.subarray(-16));
    const value = JSON.parse(Buffer.concat([decipher.update(body.subarray(0,-16)),decipher.final()]).toString('utf8'));
    check(value && typeof value === 'object' && !Array.isArray(value));
    clearTimeout(timer);
    onMessage(value);
    authenticated = true;
  }
  socket.setNoDelay?.(true);
  socket.setKeepAlive?.(true, 15000);
  socket.on('data', chunk => {
    try {
      let offset = 0;
      while (offset < chunk.length) {
        if (!payload) {
          const count = Math.min(4 - headerBytes, chunk.length - offset);
          chunk.copy(header,headerBytes,offset,offset + count);
          headerBytes += count;
          offset += count;
          if (headerBytes < 4) break;
          const size = header.readUInt32BE();
          const limit = hosting && !authenticated ? 512 : FRAME_LIMIT;
          check(readKey ? size > 16 && size <= limit : size === 32);
          payload = Buffer.allocUnsafe(size);
          payloadBytes = 0;
          headerBytes = 0;
        }
        const count = Math.min(payload.length - payloadBytes, chunk.length - offset);
        chunk.copy(payload,payloadBytes,offset,offset + count);
        payloadBytes += count;
        offset += count;
        if (payloadBytes === payload.length) {
          if (Date.now() - since >= 10000) { since = Date.now(); rate = 0; }
          check(++rate <= 500, 'Room traffic limit exceeded.');
          receive(payload);
          payload = undefined;
        }
      }
    } catch { socket.destroy(); }
  });
  socket.on('error', () => socket.destroy());
  socket.once('close', () => { clearTimeout(timer); onClose(); });
  frame(challenge);
  return {send, close:() => socket.destroy()};
}

function modelList(models) {
  check(Array.isArray(models) && models.length <= 40);
  return models.map(m => ({providerId:field(m.providerId,120),model:field(m.model,240)}));
}
function hasModel(peer, job) {
  return peer.models.some(m => m.providerId === job.providerId && m.model === job.model);
}
function cleanTranscript(input) {
  check(Array.isArray(input?.chats) && input.chats.length <= MAX_CHATS, 'Room project is too large.');
  const chats = input.chats.map(chat => {
    check(Array.isArray(chat.messages));
    return {id:field(chat.id,160),title:String(chat.title || 'Conversation').slice(0,240),
      messages:chat.messages.map(m => ({
        role:['user','assistant','system'].includes(m.role) ? m.role : 'assistant',
        content:typeof m.content === 'string' ? m.content : '',
        ...(typeof m.author === 'string' && {author:m.author.slice(0,100)})
      }))};
  });
  check(Buffer.byteLength(JSON.stringify(chats)) < FRAME_LIMIT - 256000, 'Shared transcript exceeds the Live Room size limit.');
  return {chats};
}

function offline() {
  return {role:'offline',selfId:'',invite:'',name:'',scope:null,revision:0,transcript:{chats:[]},peers:[]};
}

class LiveRoom {
  constructor(hooks = {}) {
    this.hooks = hooks;
    this.state = offline();
    this.connections = new Map();
    this.sockets = new Set();
    this.pending = new Map();
    this.activeJobs = new Map();
    this.queues = new Map();
    this.epoch = 0;
    this.snapshotSerial = 0;
  }
  getState() { return structuredClone(this.state); }
  notify() { this.hooks.changed?.(this.getState()); }
  broadcast() {
    this.state.revision++;
    const {name,scope,revision,transcript,peers} = this.state;
    for (const [id,link] of this.connections) {
      try { link.send({op:'state',selfId:id,name,scope,revision,transcript,peers}); }
      catch { link.close(); }
    }
    this.notify();
  }
  async refresh() {
    if (this.state.role !== 'host') return;
    const epoch = this.epoch, serial = ++this.snapshotSerial;
    const transcript = cleanTranscript(await this.hooks.snapshot(this.state.scope));
    if (epoch !== this.epoch || serial !== this.snapshotSerial) return;
    if (isDeepStrictEqual(transcript,this.state.transcript)) return;
    this.state.transcript = transcript;
    this.broadcast();
  }
  async host({name,scope,address,transport = 'lan'}) {
    check(['internet','lan'].includes(transport),'Choose a supported room connection.');
    check(!this.busy && this.state.role === 'offline', 'Leave the current room first.');
    check(['chat','project'].includes(scope?.type));
    const selection = {type:scope.type,id:field(scope.id,160),...(scope.title && {title:field(scope.title,240)})};
    name = field(name || 'Host',80);
    this.busy = true;
    const epoch = ++this.epoch;
    try {
      const transcript = cleanTranscript(await this.hooks.snapshot(selection));
      check(epoch === this.epoch,'Room closed.');
      const key = crypto.randomBytes(32);
      const canAccept = () => this.sockets.size < 16 && this.epoch === epoch && this.state.role === 'host';
      const accept = socket => this.accept(socket,key,epoch);
      let readiness;
      if (transport === 'internet') {
        address = '127.0.0.1';
        const origin = createInternetOrigin(canAccept,accept);
        this.server = origin.server;
        readiness = origin.readiness;
        this.tunnelController = new AbortController();
      } else {
        const options = liveRoomAddresses();
        address = address ?? this.hooks.address ?? options[0]?.address;
        check(options.some(option => option.address === address),'Choose an available local network interface.');
        this.server = net.createServer(socket => {
          if (!localAddress(socket.remoteAddress) || !canAccept()) return socket.destroy();
          accept(socket);
        });
      }
      const server = this.server;
      await new Promise((resolve,reject) => {
        server.once('error',reject);
        server.once('close',() => reject(new Error('Room closed.')));
        server.listen(0,address,resolve);
      });
      check(epoch === this.epoch,'Room closed.');
      server.on('error',() => { if (epoch === this.epoch) this.leave(); });
      let target = `v1/${address}:${server.address().port}`;
      if (transport === 'internet') {
        const startTunnel = this.hooks.startQuickTunnel ?? require('./quick-tunnel').startQuickTunnel;
        const signal = this.tunnelController.signal;
        const tunnel = await startTunnel(`http://127.0.0.1:${server.address().port}`, {
          cacheDir:this.hooks.tunnelCacheDir, signal,
          onExit:() => {
            if (this.epoch !== epoch) return;
            const active = this.state.role === 'host';
            this.leave();
            if (active) this.hooks.onError?.('The Internet room connection ended. Host again to create a new invite.');
          }
        });
        if (signal.aborted) {
          await tunnel.close();
          fail('Room closed.');
        }
        this.tunnel = tunnel;
        const url = new URL(tunnel.url);
        check(url.protocol === 'https:' && HOST_PATTERN.test(url.hostname) && url.origin === tunnel.url,
          'The Internet room service returned an invalid address.');
        await (this.hooks.waitForRoute ?? waitForRoute)(url.origin,readiness,signal);
        check(epoch === this.epoch,'Room closed.');
        target = 'v2/' + url.hostname;
      }
      const invite = `convoke://live-room/${target}#${key.toString('base64url')}`;
      this.state = {role:'host',transport,selfId:'host',invite,name,scope:selection,revision:0,transcript,peers:[{id:'host',name,models:[]}]};
      this.broadcast();
      return this.getState();
    } catch (err) { if (epoch === this.epoch) this.leave(); throw err; }
    finally { if (epoch === this.epoch) this.busy = false; }
  }
  accept(socket,key,epoch) {
    this.sockets.add(socket);
    const id = crypto.randomUUID();
    let member;
    const link = channel(socket,key,true,msg => {
      if (!member) {
        check(msg.op === 'hello' && msg.version === 1);
        member = {id,name:field(msg.name,80),models:[]};
        this.connections.set(id,link);
        this.state.peers.push(member);
        this.broadcast();
      } else if (msg.op === 'models') {
        member.models = modelList(msg.models);
        this.broadcast();
      } else if (msg.op === 'send') {
        const token = field(msg.token,80);
        try {
          this.enqueue(msg,member);
          link.send({op:'ack',token});
        } catch { link.send({op:'ack',token,error:'The message could not be queued.'}); }
      } else if (msg.op === 'result') {
        const task = this.pending.get(field(msg.token,80));
        if (!task || task.peerId !== id) return;
        if (msg.error) task.reject(new Error('Participant declined or could not complete the worker request.'));
        else task.resolve(field(msg.text,TEXT_LIMIT));
      } else fail('Unknown room message.');
    }, () => {
      this.sockets.delete(socket);
      if (epoch !== this.epoch || !member) return;
      this.connections.delete(id);
      this.state.peers = this.state.peers.filter(p => p.id !== id);
      for (const job of this.pending.values()) if (job.peerId === id) job.reject(new Error('Participant disconnected.'));
      this.broadcast();
    });
  }
  async join({invite,name}) {
    check(!this.busy && this.state.role === 'offline','Leave the current room first.');
    const {address,port,key,transport} = parseInvite(invite);
    name = field(name || 'Guest',80);
    this.busy = true;
    const epoch = ++this.epoch;
    try {
      const socket = transport === 'internet' ? (this.hooks.connectInternet ?? connectInternet)(address) : net.connect({host:address,port});
      this.sockets.add(socket);
      await new Promise((resolve,reject) => {
        const deadline = setTimeout(() => socket.destroy(),12000);
        socket.once('close', () => {clearTimeout(deadline); reject(new Error('Unable to join the Live Room. Check the invite, your connection, and that the host is still online.'));});
        this.link = channel(socket,key,false,msg => {
          if (!msg) return this.link.send({op:'hello',version:1,name});
          if (msg.op === 'state') {
            check(Number.isSafeInteger(msg.revision) && msg.revision > this.state.revision);
            check(['chat','project'].includes(msg.scope?.type) && Array.isArray(msg.peers) && msg.peers.length <= 17);
            const scope = {type:msg.scope.type,id:field(msg.scope.id,160),...(msg.scope.title && {title:field(msg.scope.title,240)})};
            const peers = msg.peers.map(p => ({id:field(p.id,80),name:field(p.name,80),models:modelList(p.models)}));
            this.state = {role:'guest',transport,invite:'',selfId:field(msg.selfId,80),name:field(msg.name,80),
              scope,revision:msg.revision,transcript:cleanTranscript(msg.transcript),peers};
            clearTimeout(deadline);
            this.notify();
            resolve();
          } else if (msg.op === 'ack') {
            const task = this.pending.get(field(msg.token,80));
            if (task) msg.error ? task.reject(new Error('Host could not queue this message.')) : task.resolve({accepted:true});
          } else if (msg.op === 'send-error') {
            this.hooks.onError?.('The host could not finish processing your shared chat message.');
          } else if (msg.op === 'worker') this.handleWorker(msg,epoch);
          else fail('Invalid room operation.');
        }, () => { if (this.epoch === epoch) this.leave(); });
      });
      return this.getState();
    } finally { if (epoch === this.epoch) this.busy = false; }
  }
  leave() {
    this.epoch++;
    this.busy = false;
    for (const job of this.pending.values()) job.reject(new Error('Room closed.'));
    for (const job of this.activeJobs.values()) job.abort();
    this.activeJobs.clear();
    this.queues.clear();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.connections.clear();
    this.link = null;
    this.grants = [];
    this.tunnelController?.abort();
    this.tunnelController = null;
    if (this.tunnel) Promise.resolve(this.tunnel.close()).catch(() => {});
    this.tunnel = null;
    this.server?.close();
    this.server?.closeAllConnections?.();
    this.server = null;
    this.state = offline();
    this.notify();
    return this.getState();
  }
  chat(id) {
    field(id,160);
    check(this.state.transcript.chats.some(c => c.id === id),'Chat is outside the shared room.');
  }
  messageChat(id) {
    if (id === null && this.state.scope?.type === 'project') return;
    this.chat(id);
  }
  enqueue({chatId,text},member) {
    this.messageChat(chatId);
    field(text,TEXT_LIMIT);
    const queue = this.queues.get(chatId) || {tail:Promise.resolve(),count:0};
    check(queue.count < 12,'Room message queue is full.');
    const epoch = this.epoch;
    queue.count++;
    queue.tail = queue.tail.then(async () => {
      if (this.epoch !== epoch) return;
      this.messageChat(chatId);
      await this.hooks.sendText(chatId,text,{id:member.id,name:member.name});
      if (this.epoch === epoch) await this.refresh();
    }).catch(() => {
      if (this.epoch !== epoch) return;
      const sender = this.connections.get(member.id);
      if (sender) {
        try { sender.send({op:'send-error'}); } catch { sender.close(); }
      }
      this.hooks.onError?.('Unable to finish processing a shared chat message.');
    }).finally(() => {
      if (!--queue.count && this.queues.get(chatId) === queue) this.queues.delete(chatId);
    });
    this.queues.set(chatId,queue);
    return {accepted:true};
  }
  waitFor(token,peerId,timeout,send) {
    return new Promise((resolve,reject) => {
      const done = fn => value => { this.pending.delete(token);clearTimeout(timer);fn(value); };
      const timer = setTimeout(() => this.pending.get(token)?.reject(new Error('Live Room request timed out.')),timeout);
      this.pending.set(token,{peerId,resolve:done(resolve),reject:done(reject)});
      try { send(); } catch (err) { this.pending.get(token).reject(err); }
    });
  }
  async send({chatId,text}) {
    this.messageChat(chatId);
    field(text,TEXT_LIMIT);
    if (this.state.role === 'host') return this.enqueue({chatId,text},this.state.peers[0]);
    check(this.state.role === 'guest' && this.pending.size < 16,'Room is unavailable.');
    const token = crypto.randomUUID();
    return this.waitFor(token,'host',10000,() => this.link.send({op:'send',token,chatId,text}));
  }
  contribute({models}) {
    check(this.state.role === 'guest','Join a room to contribute a model.');
    this.grants = modelList(models); // Local consent is independent of host-supplied rosters.
    for (const job of this.activeJobs.values()) if (!hasModel({models:this.grants},job)) job.abort();
    this.link.send({op:'models',models:this.grants});
    return this.getState();
  }
  validateJob(job) {
    this.chat(job.chatId);
    return {chatId:job.chatId,providerId:field(job.providerId,120),model:field(job.model,240),prompt:field(job.prompt,TEXT_LIMIT)};
  }
  async requestWorker(request) {
    check(this.state.role === 'host','Only the host can request a worker.');
    const job = this.validateJob(request);
    const peer = this.state.peers.find(p => p.id === request.peerId);
    check(peer && hasModel(peer,job),'The participant has not offered this model.');
    check(!Array.from(this.pending.values()).some(p => p.peerId === peer.id),'This participant already has a pending request.');
    const token = crypto.randomUUID(), epoch = this.epoch;
    const text = await this.waitFor(token,peer.id,WORK_TIMEOUT,() => this.connections.get(peer.id).send({op:'worker',token,...job}));
    check(epoch === this.epoch,'Room closed.');
    this.chat(job.chatId);
    await this.hooks.workerResult?.({...job,peerId:peer.id,name:peer.name,text});
    if (epoch === this.epoch) await this.refresh();
    return {text};
  }
  async handleWorker(msg,epoch) {
    const link = this.link;
    let controller, deadline;
    try {
      field(msg.token,80);
      const job = this.validateJob(msg);
      check(!this.activeJobs.size && hasModel({models:this.grants || []},job));
      controller = Object.assign(new AbortController(),{model:job.model,providerId:job.providerId});
      this.activeJobs.set(msg.token,controller);
      deadline = setTimeout(() => controller.abort(),WORK_TIMEOUT);
      const request = {...job,name:this.state.name,signal:controller.signal};
      check(await this.hooks.confirmWorker?.(request) === true);
      check(epoch === this.epoch && !controller.signal.aborted && hasModel({models:this.grants},job));
      const text = field(await this.hooks.runWorker(request),TEXT_LIMIT);
      check(!controller.signal.aborted && epoch === this.epoch);
      link.send({op:'result',token:msg.token,text});
    } catch {
      if (this.epoch === epoch) {
        try { link.send({op:'result',token:String(msg.token).slice(0,80),error:true}); } catch { link.close(); }
      }
    } finally {
      clearTimeout(deadline);
      if (controller && this.activeJobs.get(msg.token) === controller) this.activeJobs.delete(msg.token);
    }
  }
}

function isLiveRoomInvite(invite) {
  try { parseInvite(invite); return true; } catch { return false; }
}

module.exports = {LiveRoom,isLiveRoomInvite,liveRoomAddresses};



