'use strict';

// Only ActivityKit status counts cross the APNs boundary. Neither the signing
// key nor the invitation or chat identifiers are included in a push payload.
const http2 = require('node:http2');
const { readFile } = require('node:fs/promises');
const { createPrivateKey, sign } = require('node:crypto');
const { isAbsolute } = require('node:path');

function appleProvider(env) {
  const { CONVOKE_APNS_TEAM_ID: team, CONVOKE_APNS_KEY_ID: kid, CONVOKE_APNS_KEY_PATH: file,
    CONVOKE_APNS_BUNDLE_ID: bundle, CONVOKE_APNS_ENVIRONMENT: environment } = env;
  if (!/^[A-Z0-9]{10}$/.test(team ?? '') || !/^[A-Z0-9]{10}$/.test(kid ?? '') ||
    !file || !isAbsolute(file) || !/^[A-Za-z0-9.-]{3,180}$/.test(bundle ?? '') ||
    !['sandbox', 'production'].includes(environment)) return;
  const host = environment === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url');
  let access;
  async function authorize() {
    const iat = Math.floor(Date.now() / 1000);
    if (access && iat - access.iat < 3000) return access.token;
    const key = createPrivateKey(await readFile(file));
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('Invalid signing key.');
    const body = encode({ alg: 'ES256', kid }) + '.' + encode({ iss: team, iat });
    const signature = sign('sha256', Buffer.from(body), { key, dsaEncoding: 'ieee-p1363' });
    access = { iat, token: body + '.' + signature.toString('base64url') };
    return access.token;
  }
  return async (token, aps, signal) => {
    const auth = await authorize();
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const connection = http2.connect(host);
      const end = () => connection.destroy();
      const timer = setTimeout(end, 10000);
      signal.addEventListener('abort', end, { once: true });
      connection.once('close', () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', end);
        reject(new Error('APNs disconnected.'));
      });
      connection.on('error', end);
      const req = connection.request({
        ':method': 'POST', ':path': '/3/device/' + token, authorization: 'bearer ' + auth,
        'apns-topic': bundle + '.push-type.liveactivity', 'apns-push-type': 'liveactivity',
        'apns-priority': '5', 'apns-expiration': '0'
      });
      req.on('error', end);
      req.on('response', headers => { resolve(headers[':status']); end(); });
      req.end(JSON.stringify({ aps }));
    });
  };
}

function activityState(chats) {
  const statuses = chats.map(chat => chat.approval ? 'approval' :
    chat.status === 'waiting_for_input' ? 'input' : chat.status === 'running' ? 'working' : null).filter(Boolean);
  const attention = statuses.filter(status => status !== 'working');
  const rows = attention.concat(statuses.filter(status => status === 'working')).slice(0, 4).map(status => ({ status }));
  return { active: statuses.length, attention: attention.length, rows };
}

function createLiveUpdates({ snapshot, send = appleProvider(process.env), now = Date.now, interval = 10000 }) {
  if (!send) return;
  const subscribers = new Map();
  const versions = new Map();
  let timer;
  let stopped = false;
  function remove(id) {
    subscribers.get(id)?.lifetime.abort();
    subscribers.delete(id);
    if (!subscribers.size) { clearInterval(timer); timer = undefined; }
  }
  async function tick() {
    const stamp = Math.floor(now() / 1000);
    let state;
    for (const [id, slot] of subscribers) {
      if (slot.expires <= stamp) { remove(id); continue; }
      if (slot.busy || slot.after > stamp) continue;
      state ??= activityState(snapshot());
      const key = JSON.stringify(state);
      if (slot.last === key && stamp < slot.heartbeat) continue;
      const aps = { timestamp: stamp, event: state.active ? 'update' : 'end', 'content-state': state,
        ...(state.active ? { 'stale-date': stamp + 360 } : { 'dismissal-date': stamp + 30 }) };
      slot.busy = true;
      let code;
      try { code = await send(slot.token, aps, slot.lifetime.signal); } catch { /* retry with a fresh snapshot */ }
      if (subscribers.get(id) !== slot) continue;
      slot.busy = false;
      if ([400, 410].includes(code) || code === 200 && !state.active) { remove(id); continue; }
      if (code === 200) {
        slot.last = key;
        slot.heartbeat = stamp + 240;
      } else slot.after = stamp + 60;
    }
  }
  function register({ clientID, token, background, sequence }) {
    if (stopped || typeof clientID !== 'string' || !/^[a-f0-9-]{36}$/i.test(clientID)) return false;
    if (!Number.isSafeInteger(sequence) || sequence <= 0) return false;
    if ((versions.get(clientID) ?? 0) >= sequence) return true;
    // Keep tombstones for recent unregistrations to reject a late heartbeat.
    versions.delete(clientID);
    versions.set(clientID, sequence);
    if (versions.size > 256) versions.delete(versions.keys().next().value);
    if (token === null) { remove(clientID); return true; }
    if (typeof token !== 'string' || !/^(?:[0-9a-f]{2}){16,512}$/.test(token) || typeof background !== 'boolean') return false;
    const stamp = Math.floor(now() / 1000);
    if (subscribers.get(clientID)?.token !== token) {
      remove(clientID);
      if (subscribers.size >= 8) return false;
      subscribers.set(clientID, { token, expires: stamp + 8 * 3600, lifetime: new AbortController() });
    }
    // A foreground app owns the combined, multi-computer roster. Resume push
    // if iOS suspended it before its final background request could complete.
    const slot = subscribers.get(clientID);
    slot.after = stamp + (background ? 0 : 40);
    slot.last = null;
    if (!timer) {
      timer = setInterval(() => { void tick().catch(() => {}); }, interval);
      timer.unref();
    }
    return true;
  }
  return { register, tick, close() {
    stopped = true;
    for (const id of subscribers.keys()) remove(id);
  } };
}

module.exports = { createLiveUpdates, activityState };
