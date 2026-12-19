'use strict';
// Private pipe to DesktopTests, never a terminal.
const { createRemoteControl } = require(process.env.CONVOKE_DESKTOP_SERVER);
const output = require('node:fs').fstatSync(1);
if (!output.isFIFO() && !output.isSocket()) process.exit(2);
const id = 'fixture';
const chat = {
  id, title: 'Fixture', updatedAt: '2026-01-01T12:00:00.000Z',
  agentChats: [{ id: 'worker', label: 'Worker', messages: [], runs: [] }],
  queuedMessages: ['queued','second'].map(id => ({ id, text: 'Fixture', participant: { id: 'remote-phone' } })),
  settings: { workers: [{ id: 'worker', label: 'Worker', provider: 'codex' }] },
  messages: [{ id: 'm', role: 'assistant', text: '[example](/tmp/example.pdf)' }],
  runs: [{ id: 'run1', status: 'running', events: [],
           pendingQuestion: { id: 'q1', prompt: 'Continue?', options: ['Yes', 'No'] } }]
};
const state = { conversations: [chat], pendingApprovals: [
  { id: 'ap1', conversationId: id, title: 'Synthetic', agentLabel: 'Fixture', details: 'No operation' }
] };
const workspaceMode = process.argv[2] === 'workspace';
let accessMode = 'ask';
state.projects = [{id: 'project', name: 'Fixture'}];
state.providers = [{id: 'codex', label: 'Fixture', installed: true,
  models: [{id: 'fixture-v1', label: 'Fixture', reasoningModes: [{id: 'low', label: 'Low'}]}]}];
const server = createRemoteControl({
  // Check the decoded bytes in memory. No desktop files or provider calls.
  attachmentStore: {
    stage({ name, bytes }) {
      if (name !== 'inline.bin' || !bytes.equals(Buffer.alloc(1024 * 1024, 255))) throw new Error();
      return { id: 'inline' };
    },
    persist(ids) {
      if (ids.length !== 1 || ids[0] !== 'inline') throw new Error();
      return [{ id: 'inline', name: 'inline.bin', mime: 'application/octet-stream' }];
    },
    sent() {}, sendFailed() {}, discard() {}
  },
  openConversation(next) {
    if (!state.conversations.some(item => item.id === next)) throw new Error();
  },
  openPhoneFile: async () => ({ size: 9, mime: "application/pdf", handle: {
    createReadStream: () => require("node:stream").Readable.from([Buffer.from("synthetic")])
  }}),
  networkAddresses: () => [{ address: '127.0.0.1', label: 'Loopback' }],
  workspace: {
    getState: () => state,
    remoteTurnAccess: () => ({accessMode, runId: 'run1'}),
    updateRemoteTurnAccess(payload) {
      if (payload.id !== id || payload.runId !== 'run1') throw new Error();
      accessMode = payload.accessMode;
    },
    renameConversation({title}) { chat.title = title.trim(); },
    setRemoteLeadModel({selection}) { return chat.settings.lead = selection; },
    createRemoteChat({projectId, text, selection, accessFor}) {
      if (projectId !== null || selection?.reasoningMode !== 'low') throw new Error();
      const next = 'new-chat';
      state.conversations.push({id: next, title: text, messages: [], runs: []});
      accessFor(next);
      return {id: next, finished: Promise.resolve()};
    },
    remoteLeadControls: () => ({ canStop: true, canSteer: true, stopRunId: 'run1' }),
    stopRemoteText({runId}) {
      if (runId !== 'run1') throw new Error();
      chat.runs[0].status = 'cancelled';
    },
    changeRemoteQueuedMessage({messageId, text, version}) {
      const item = chat.queuedMessages.find(entry => entry.id === messageId);
      if (!item || version !== (item.editRevision ?? 0)) throw new Error();
      if (!text) chat.queuedMessages = chat.queuedMessages.filter(entry => entry !== item);
      else item.text = text;
      return {version: item.editRevision = version + 1};
    },
    steerRemoteMessage({messageId}) {
      if (messageId !== 'second') throw new Error();
      chat.queuedMessages = [];
      return {};
    },
    canSendRemoteAgentText: ({agentId}) => agentId === 'worker',
    sendRemoteAgentText({text}) {
      chat.agentChats[0].messages.push({ id: 'm4', role: 'user', text });
      return {};
    },
    sendRemoteText({ text, questionRunId, questionId, followUpMode, attachments }) {
      if (!chat.runs[0].pendingQuestion) {
        if (attachments && (text !== '' || followUpMode !== 'queue')) throw new Error();
        chat.messages.push({ id: 'm' + (chat.messages.length+1), role: 'user', text, followUpMode,
          attachments, participant: { id: 'remote-phone' } });
        return {};
      }
      if (questionRunId !== 'run1' || questionId !== 'q1') throw new Error();
      delete chat.runs[0].pendingQuestion;
      chat.messages.push({ id: 'm2', role: 'user', text });
      return {};
    },
    resolveActionApproval({ id, decision }) {
      if (id !== 'ap1' || decision !== 'deny' || !state.pendingApprovals.length) throw new Error();
      state.pendingApprovals = [];
    }
  }
});
process.stdin.resume();
process.stdin.once('end', () => server.close());
setTimeout(() => process.exit(3), 30000).unref();
const ready = workspaceMode ? server.setWorkspaceEnabled({enabled: true})
  : server.setEnabled({ id, enabled: true, phoneApprovals: true });
ready.then(({ url }) => {
  if (workspaceMode) server.setWorkspaceChatActions({id, enabled: true});
  process.stdout.write(url + '\n');
}).catch(() => process.exit(1));
