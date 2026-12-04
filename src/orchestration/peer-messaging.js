'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');

const messageLimit = 16;

function createPeerMessaging() {
  const groups = new Map();

  function connect(scope, { id, label, onMessage }, signal) {
    if (signal?.aborted) return null;
    let group = groups.get(scope);
    if (!group) groups.set(scope, group = new Map());
    if (group.has(id)) return null;
    const member = { id, label, onMessage, inbox: [], sent: 0, change: new AbortController() };
    group.set(id, member);

    const active = () => !signal?.aborted && group.get(id) === member;
    function wake(target) {
      target.change.abort();
      target.change = new AbortController();
    }

    function list() {
      if (!active()) return { agents: [], unread: 0 };
      const agents = [...group.values()].filter(peer => peer !== member)
        .map(peer => ({ id: peer.id, label: peer.label, status: 'running' }));
      return { agents, unread: member.inbox.length };
    }

    function send({ agentId, message }) {
      const peer = group.get(agentId);
      if (!active() || !peer || peer === member) return { status: 'unavailable', agentId };
      if (member.sent >= messageLimit || peer.inbox.length >= messageLimit) return { status: 'limit_reached', agentId };
      const messageId = randomUUID();
      const note = { id: messageId, from: id, label, message };
      member.sent += 1;
      peer.inbox.push(note);
      wake(peer);
      onMessage({ id: messageId, peerId: peer.id, peerLabel: peer.label, direction: 'sent', text: message });
      peer.onMessage({ id: messageId, peerId: id, peerLabel: label, direction: 'received', text: message });
      return { status: 'queued', agentId, messageId };
    }

    async function receive({ waitSeconds = 0, signal: requestSignal } = {}) {
      requestSignal?.throwIfAborted();
      if (active() && !member.inbox.length && group.size > 1 && waitSeconds > 0) {
        const changed = member.change.signal;
        // An abort of the local notification is a wake-up. Tool cancellation is propagated.
        try { await wait(waitSeconds * 1000, undefined, { signal: requestSignal ? AbortSignal.any([changed, requestSignal]) : changed }); }
        catch (error) { if (!changed.aborted) throw error; }
      }
      requestSignal?.throwIfAborted();
      return active() ? member.inbox.splice(0) : [];
    }

    function close() {
      if (group.get(id) !== member) return;
      group.delete(id);
      signal?.removeEventListener('abort', close);
      wake(member);
      if (!group.size) groups.delete(scope);
      else if (group.size === 1) wake(group.values().next().value);
    }
    signal?.addEventListener('abort', close, { once: true });
    return { list, send, receive, close };
  }

  return { connect };
}

module.exports = { createPeerMessaging };
