'use strict';
const {spawn, execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {existsSync} = require('node:fs');
const {once} = require('node:events');
const {setTimeout: delay} = require('node:timers/promises');

class TailscaleError extends Error {
  constructor(message, transient = false) {
    super(message);
    this.transient = transient;
  }
}

function serveError(output) {
  if (!/Serve is not enabled/i.test(output)) return;
  const link = output.match(/https:\/\/login\.tailscale\.com\/f\/serve\?node=[a-zA-Z0-9_-]+(?=\s)/)?.[0];
  if (!link) return;
  const error = new TailscaleError('Tailscale Serve is disabled on your network. Enable Serve, then try again. HTTPS certificates make the device DNS name public.');
  error.setupUrl = link;
  return error;
}

function tailOrigin(status) {
  const host = status.Self?.DNSName?.replace(/\.$/, '');
  if (status.BackendState !== 'Running') throw new TailscaleError(status.BackendState === 'NeedsLogin'
    ? 'Sign in to Tailscale, then try again.' : 'Connect Tailscale on this computer, then try again.',
    ['Starting', 'NoState', 'Stopped'].includes(status.BackendState));
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net$/.test(host || ''))
    throw new TailscaleError('Check the Tailscale device name and MagicDNS settings.');
  return new URL('https://' + host + ':8443');
}

// Foreground Serve owns just this session. Never reset other Serve routes or enable Funnel.
async function servePrivate(local, signal, onExit) {
  const cli = ['/Applications/Tailscale.app/Contents/MacOS/Tailscale','/opt/homebrew/bin/tailscale','/usr/local/bin/tailscale','/usr/bin/tailscale',
    'C:\\Program Files\\Tailscale\\tailscale.exe'].find(existsSync);
  if (!cli) throw new TailscaleError('Install Tailscale first.');
  const query = async (...args) => {
    try {
      return JSON.parse((await promisify(execFile)(cli,args,{signal,windowsHide:true,timeout:6000,maxBuffer:4194304})).stdout);
    } catch (error) {
      signal.throwIfAborted();
      if (/permission denied|access denied|not authorized/i.test(error.stderr ?? ''))
        throw new TailscaleError('Allow this account to use Tailscale Serve, then retry.');
      throw new TailscaleError('Could not read Tailscale status. Check that the Tailscale service is running.', true);
    }
  };
  const origin = tailOrigin(await query('status','--json'));
  const config = await query('serve','status','--json');
  if (config?.TCP?.['8443'] || config?.AllowFunnel?.[origin.host]) throw new TailscaleError('Tailscale port 8443 already has a route. Free it before retrying.');
  signal.throwIfAborted();
  const child = spawn(cli,['serve','--https=8443',local],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  const closed = once(child,'close').catch(()=>{});
  let reported = false;
  function report(error) {
    if (reported || signal.aborted) return;
    reported = true;
    onExit(error);
  }
  for (const stream of [child.stdout, child.stderr]) {
    let output = '';
    stream.setEncoding('utf8').on('data', chunk => {
      output = (output + chunk).slice(-4096);
      const error = serveError(output);
      if (error) report(error);
    });
  }
  closed.then(() => report(new TailscaleError('Tailscale Serve stopped. Check Serve permissions and port 8443, then try again.', true)));
  return {origin, async close(){
    if (child.exitCode !== null || child.signalCode) return;
    child.kill('SIGTERM');
    await Promise.race([closed,delay(2000,null,{ref:false})]);
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
  }};
}
module.exports = {tailOrigin, servePrivate, serveError, TailscaleError};
