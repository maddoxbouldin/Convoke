'use strict';

const { randomUUID } = require('node:crypto');

function createActivityScreenshots() {
  const frames = new Map();
  const maxBytes = 24 * 1024 * 1024;
  let bytes = 0;

  function remove(id, frame) {
    frames.delete(id);
    bytes -= frame.image.length;
  }

  function retain({ conversationId, image, mime }) {
    if (!Buffer.isBuffer(image) || !image.length || image.length > maxBytes ||
        !['image/png', 'image/jpeg'].includes(mime)) return undefined;
    while (frames.size >= 24 || bytes + image.length > maxBytes) remove(...frames.entries().next().value);
    const id = randomUUID();
    frames.set(id, { conversationId, image, mime });
    bytes += image.length;
    return id;
  }

  function preview({ id } = {}) {
    const frame = frames.get(id);
    return frame ? `data:${frame.mime};base64,${frame.image.toString('base64')}` : null;
  }

  function clearConversation(conversationId) {
    for (const [id, frame] of frames) {
      if (frame.conversationId === conversationId) remove(id, frame);
    }
  }

  return { retain, preview, clearConversation };
}

module.exports = { createActivityScreenshots };
