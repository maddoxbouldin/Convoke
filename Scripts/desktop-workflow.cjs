'use strict';

// DesktopWorkflowTests reads the synthetic invite from a private pipe.
const output = require('node:fs').fstatSync(1);
if (!output.isFIFO() && !output.isSocket()) process.exit(2);
const { createRemoteControl } = require(process.env.CONVOKE_DESKTOP_SERVER);
const chat = { id: 'fixture', title: 'Fixture', updatedAt: '2026-01-01T00:00:00Z', messages: [], runs: [] };
chat.agentChats = [{ id: 'worker', label: 'Worker', messages: [], runs: [] }];
chat.settings = { workers: [{ id: 'worker', label: 'Worker', provider: 'codex' }] };
chat.queuedMessages = [{ id: 'queued', text: 'Draft', participant: { id: 'remote-phone' } }];
const state = { conversations: [chat], pendingApprovals: [] };
let port;
let conflictOnce = true;
const server = createRemoteControl({
  attachmentStore: {
    stage({ name, bytes }) {
      if (name !== 'note.txt' || !bytes.equals(Buffer.from('fixture'))) throw new Error();
      return { id: 'upload' };
    },
    persist(ids) {
      if (ids.length !== 1 || ids[0] !== 'upload') throw new Error();
      return [{ id: 'upload', name: 'note.txt', mime: 'text/plain' }];
    },
    sent() {}, sendFailed() {}, discard() {}
  },
  networkAddresses: () => [],
  async startTunnel(local) {
    const origin = new URL(local);
    if (origin.hostname !== '127.0.0.1' || origin.protocol !== 'http:') throw new Error();
    port = Number(origin.port);
    return { url: 'https://workflow.trycloudflare.com', close() {} };
  },
  verifyTunnel: async () => {},
  probeTunnel: async () => true,
  workspace: {
    getState: () => state,
    canSendRemoteAgentText: ({ agentId }) => agentId === 'worker',
    sendRemoteAgentText({ agentId, text }) {
      if (agentId !== 'worker') throw new Error();
      chat.agentChats[0].messages.push({ id: 'worker-1', role: 'user', text });
      return {};
    },
    changeRemoteQueuedMessage({ messageId, text, version }) {
      const item = chat.queuedMessages[0];
      if (messageId !== item.id || version !== (item.editRevision ?? 0)) throw new Error();
      item.text = text;
      return { version: item.editRevision = version + 1 };
    },
    sendRemoteText({ id, text, questionRunId, questionId, attachments }) {
      if (text === 'Reply') {
        if (questionRunId !== 'run1' || questionId !== 'q1') throw new Error();
        delete chat.runs.at(-1).pendingQuestion;
      }
      if (id !== chat.id) throw new Error();
      if (text === 'Conflict' && conflictOnce) {
        conflictOnce = false;
        throw new Error();
      }
      chat.messages.push({ id: 'message' + chat.messages.length, role: 'user', text, attachments, participant: { id: 'remote-phone' } });
      chat.runs.push({ id: 'run' + chat.messages.length, status: 'running', events: [] });
      if (text === 'Ask') chat.runs.at(-1).pendingQuestion = { id: 'q1', prompt: 'Continue?' };
      state.pendingApprovals = ['allow', 'deny'].map(decision => ({
        id: 'ask-' + decision, conversationId: id, title: 'Synthetic request',
        agentLabel: 'Fixture', details: text === 'Long request' ? 'x'.repeat(10001) : 'Initial sample', justification: 'Test only'
      }));
      return {};
    },
    resolveActionApproval({ conversationId, id, decision }) {
      if (conversationId !== chat.id || id !== 'ask-' + decision || state.pendingApprovals[0]?.id !== id)
        throw new Error();
      state.pendingApprovals.shift();
      // The next request keeps its identity but changes after the user first saw it.
      if (state.pendingApprovals.length) state.pendingApprovals[0].details = 'Revised sample';
    },
    remoteLeadControls: () => ({ canStop: true, stopRunId: chat.runs.at(-1).id }),
    stopRemoteText({ id, runId }) {
      const run = chat.runs.at(-1);
      if (id !== chat.id || run.status !== 'running' || run.id !== runId) throw new Error();
      run.status = 'cancelled';
      state.pendingApprovals = [];
    }
  }
});

process.stdin.resume();
process.stdin.once('end', () => server.close());
setTimeout(() => process.exit(3), 30000).unref();

async function workspaceQR() {
  const encoder = require('node:module').createRequire(process.env.CONVOKE_DESKTOP_SERVER)('qrcode');
  const snapshot = await server.setWorkspaceEnabled({ enabled: true, mode: 'internet' });
  if (!snapshot.enabled || snapshot.status !== 'ready' || !snapshot.url) throw new Error();
  // Match remoteControlSnapshot in desktop main.js without starting Electron.
  const image = await encoder.toDataURL(snapshot.url, { width: 320, margin: 4 });
  if (!server.isCurrent(snapshot)) throw new Error();
  process.stdout.write(JSON.stringify({ port, qr: image.split(',')[1] }) + '\n');
}

async function start() {
  if (process.argv[2] === '--recorded-patch') {
    chat.messages.push({ id: 'reply', role: 'assistant', text: 'Changed', runId: 'completed' });
    chat.runs.push({ id: 'completed', status: 'completed', events: [{
      type: 'command_activity', files: [{ action: 'edited', path: 'private/example.swift',
        added: 1, removed: 1, patch: '@@ -2 +2 @@\n-old\n+new' }]
    }] });
  }
  if (process.argv[2] === '--workspace-qr') {
    const rotate = require('node:events').once(process.stdin, 'data');
    await workspaceQR();
    await rotate;
    const disabled = await server.setWorkspaceEnabled({ enabled: false });
    if (disabled.enabled || disabled.url || disabled.status !== 'off') throw new Error();
    return workspaceQR();
  }
  const { url } = await server.setEnabled({ id: chat.id, enabled: true, mode: 'internet', phoneApprovals: true });
  process.stdout.write(JSON.stringify({ port, url }) + '\n');
}

start().catch(() => process.exit(1));
