'use strict';

// Keep provider display summaries separate from answer text and encrypted blocks.
// A completion can replay the whole block after its individual deltas.
function createReasoningFeed(onEvent) {
  const groups = new Map();
  const claudeMessages = new Map();
  const claudeSnapshots = new Map();
  let activeMessage;

  function group(id) {
    if (!groups.has(id)) {
      groups.set(id, { parts: new Map(), finished: false });
      onEvent({ type: 'reasoning_status', status: 'started', sectionId: id, text: 'Thinking…' });
    }
    return groups.get(id);
  }

  function finish(id) {
    const section = group(id);
    if (section.finished) return;
    section.finished = true;
    onEvent({ type: 'reasoning_status', status: 'completed', sectionId: id });
  }

  function append(id, index, text, snapshot = false) {
    const section = group(id);
    const { parts } = section;
    if (!parts.has(index)) parts.set(index, { text: '' });
    const part = parts.get(index);
    if (typeof text !== 'string' || !text) return;
    if (snapshot) {
      if (!text.startsWith(part.text)) return;
      text = text.slice(part.text.length);
      if (!text) return;
    }
    part.text += text;
    const separator = section.lastPart && section.lastPart !== part ? '\n\n' : '';
    onEvent({ type: 'reasoning_delta', sectionId: id, text: separator + text });
    section.lastPart = part;
  }

  function codex(method, p) {
    const item = p.item;
    if (method === 'item/started' && item?.type === 'reasoning') group(item.id);
    if (method === 'item/reasoning/summaryTextDelta') append(p.itemId, p.summaryIndex, p.delta);
    if (method === 'item/completed' && item?.type === 'reasoning') {
      group(item.id);
      if (Array.isArray(item.summary)) item.summary.forEach((text, i) => append(item.id, i, text, true));
      finish(item.id);
    }
  }

  function claude(message, summariesRequested) {
    const event = message.event;
    if (message.type === 'stream_event' && event) {
      if (event.type === 'message_start') {
        activeMessage = event.message?.id;
        if (activeMessage && !claudeMessages.has(activeMessage)) claudeMessages.set(activeMessage, new Map());
      }
      if (!activeMessage) return;
      const streamed = claudeMessages.get(activeMessage);
      if (event.type === 'content_block_start') {
        const block = event.content_block;
        if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
          const id = JSON.stringify([activeMessage, event.index]);
          streamed.set(event.index, { id, type: block.type });
          group(id);
          if (summariesRequested && block.type === 'thinking') append(id, 0, block.thinking, true);
        }
      }
      const block = streamed.get(event.index);
      if (event.type === 'content_block_delta' && block?.type === 'thinking' &&
          summariesRequested && event.delta?.type === 'thinking_delta') {
        append(block.id, 0, event.delta.thinking);
      }
      if (event.type === 'content_block_stop' && block) finish(block.id);
      if (event.type === 'message_stop') activeMessage = undefined;
      return;
    }
    if (message.type !== 'assistant' || !Array.isArray(message.message?.content)) return;
    const id = message.message.id || message.uuid;
    if (!id) return;
    const streamed = claudeMessages.get(id);
    const used = new Set();
    message.message.content.forEach((block, index) => {
      if (block.type !== 'thinking' && block.type !== 'redacted_thinking') return;
      const text = summariesRequested && block.type === 'thinking' ? block.thinking : undefined;
      const snapshot = JSON.stringify([id, message.uuid ?? null, index, block.type]);
      // Claude may deliver a completed single-block assistant message with its
      // array index reset to zero. Match its streamed prefix when that happens.
      let section = claudeSnapshots.get(snapshot);
      if (!section) {
        const candidates = [...(streamed ?? [])].filter(([, item]) => item.type === block.type && !used.has(item.id));
        const matches = candidates.map(([i, item]) => {
          const prefix = groups.get(item.id).parts.get(0)?.text || '';
          return { i, id: item.id, prefix };
        }).filter(({ prefix }) => !prefix || typeof text === 'string' && text.startsWith(prefix));
        matches.sort((a, b) => b.prefix.length - a.prefix.length || Number(b.i === index) - Number(a.i === index));
        section = matches[0]?.id || snapshot;
        claudeSnapshots.set(snapshot, section);
      }
      used.add(section);
      append(section, 0, text, true);
      finish(section);
    });
  }
  return { codex, claude };
}

module.exports = { createReasoningFeed };
