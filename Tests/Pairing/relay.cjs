'use strict';
// Explicit opt-in. Only an isolated in-memory synthetic conversation is shared.
const { spawn } = require('node:child_process');
const path = require('node:path');
if (process.env.CONVOKE_TEST_RELAY !== '1') throw new Error('Live relay test requires explicit opt-in');
const desktop = path.resolve(process.argv[2], 'src/remote-control.js');
const encoder = require('node:module').createRequire(desktop)('qrcode');
const { createRemoteControl } = require(desktop);
if (!['lan', 'internet'].includes(process.argv[4])) throw new Error('Specify lan or internet');
const local = process.argv[4] === 'lan';
const chat = { id: 'relaycheck', title: 'Synthetic', updatedAt: '2026-01-01T00:00:00Z', messages: [], runs: [] };
const server = createRemoteControl({
  onChange: ({ status, stage }) => {
    if (stage === 'checking-route') console.log('Checking public route');
    if (status === 'ready') console.log('Listener ready');
  },
  tunnelCacheDir: path.resolve('.build/relay'),
  workspace: {
    getState: () => ({ conversations: [chat], projects: [], pendingApprovals: [] }),
    sendRemoteText({ id, text }) {
      if (id !== chat.id || text !== 'Synthetic ping' || chat.messages.length) throw new Error();
      chat.messages.push({ id: 'ping', text, role: 'user' });
      return {};
    }
  }
});
let child;
let closing;
function close() {
  if (!closing) {
    child?.kill();
    closing = server.close();
  }
  return closing;
}
const timeout = setTimeout(() => { process.exitCode = 1; void close(); }, 85000);
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { process.exitCode = 1; void close(); });
async function main() {
  const state = await server.setWorkspaceEnabled({ enabled: true, mode: local ? 'lan' : 'internet' });
  if (state.status !== 'ready' || !state.url || closing) {
    const failure = ['limiting', 'could not reach the new HTTPS', 'lost its connection', 'could not reach Cloudflare',
      'could not create', 'rejected', 'could not start', 'timed out'].find(type => state.error?.includes(type));
    console.error('Desktop startup status:', failure || 'unavailable');
    throw new Error('relay');
  }
  console.log(local ? 'LAN listener ready' : 'Cloudflare route verified');
  const image = await encoder.toBuffer(state.url, { width: 320, margin: 4 });
  if (closing || !server.isCurrent(state)) throw new Error('Session changed');
  child = spawn(process.argv[3], local ? ['lan'] : [], { stdio: ['pipe', 'inherit', 'ignore'] });
  child.stdin.on('error', () => {});
  child.stdin.end(image);
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
  child = undefined;
  if (status !== 0 || chat.messages.length !== (local ? 0 : 1)) throw new Error();
}
main().catch(error => {
  const cause = String(error?.message || '');
  const kind = /download/.test(cause) ? 'relay download' : /SHA-256/.test(cause) ? 'digest' :
    /tunnel|relay|Cloudflare/i.test(cause) ? 'relay provisioning' : 'workflow';
  console.error('Relay check failed during ' + kind);
  process.exitCode = 1;
}).finally(async () => {
  clearTimeout(timeout);
  await close();
  console.log('Test listener and relay closed');
});
