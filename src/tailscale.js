'use strict';
const {spawn, execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {existsSync} = require('node:fs');
const {once} = require('node:events');
const {setTimeout: delay} = require('node:timers/promises');

function tailOrigin(status) {
  const host = status.Self?.DNSName?.replace(/\.$/, '');
  if (status.BackendState !== 'Running' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net$/.test(host || ''))
    throw Error('Sign in to Tailscale and enable MagicDNS.');
  return new URL('https://' + host + ':8443');
}

// Foreground Serve owns just this session. Never reset other Serve routes or enable Funnel.
async function servePrivate(local, signal, onExit) {
  const cli = ['/Applications/Tailscale.app/Contents/MacOS/Tailscale','/opt/homebrew/bin/tailscale','/usr/local/bin/tailscale','/usr/bin/tailscale',
    'C:\\Program Files\\Tailscale\\tailscale.exe'].find(existsSync);
  if (!cli) throw Error('Install Tailscale first.');
  const query = async (...args) => JSON.parse((await promisify(execFile)(cli,args,{signal,timeout:6000,maxBuffer:4194304})).stdout);
  const origin = tailOrigin(await query('status','--json'));
  const config = await query('serve','status','--json');
  if (config?.TCP?.['8443'] || config?.AllowFunnel?.[origin.host]) throw Error('Port in use');
  signal.throwIfAborted();
  const child = spawn(cli,['serve','--https=8443',local],{stdio:'ignore'});
  const closed = once(child,'close').catch(()=>{});
  closed.then(()=>{ if (!signal.aborted) onExit(); });
  return {origin, async close(){
    if (child.exitCode !== null || child.signalCode) return;
    child.kill('SIGTERM');
    await Promise.race([closed,delay(2000,null,{ref:false})]);
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
  }};
}
module.exports = {tailOrigin, servePrivate};
