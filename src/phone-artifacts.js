'use strict';

const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { phoneReference, byteRange } = require('./reply-media');
const { visitReferences, imagePathMarkup } = require('./renderer/markdown');
const { questionForLane } = require('./renderer/agent-question');

const imageMime = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const itemLimit = 24;
const sign = (key, value) => createHmac('sha256', key).update(value).digest('base64url');

// Live questions have no transcript index yet. Rebuild the signed source
// from the current question on every read, including after opening the file.
function artifactSource(chat, index) {
  if (index !== 'q') return chat?.messages?.[index];
  const entry = questionForLane(chat);
  if (!entry || entry.question.answerPending) return;
  const { runId, question } = entry;
  const agentId = question.askedByAgentId ?? question.agentId ?? 'lead';
  return { role: 'question', id: JSON.stringify([question.id, agentId, question.prompt]), runId, agentId, text: question.prompt };
}

function items(message, text) {
  const result = [];
  if (message?.role === 'user') {
    for (const entry of message.attachments ?? []) {
      if (typeof entry?.id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(entry.id) ||
          !imageMime.has(entry.mime) || typeof entry.name !== 'string') continue;
      result.push({ attachment: entry.id, name: entry.name.split(/[\\/]/).at(-1).slice(0, 240), kind: 'image' });
      if (result.length === itemLimit) break;
    }
  } else if (message?.role === 'assistant' || message?.role === 'question') {
    const seen = new Set();
    visitReferences(imagePathMarkup(text), reference => {
      if (seen.has(reference)) return false;
      const info = phoneReference(reference);
      if (info && (message.role !== 'question' || info.kind === 'image')) {
        seen.add(reference);
        result.push({ ...info, reference });
      }
      return result.length >= itemLimit;
    });
  }
  return result;
}

function createPhoneArtifacts({ openPhoneFile, openPhoneImage }) {
  const keys = new Map();

  function prefix(key, message, index, item, slot) {
    const identity = [message.id, message.role, message.runId, item.reference, item.attachment];
    return index + '-' + slot + '-' + sign(key, JSON.stringify(identity)).slice(0, 22);
  }

  function project(chatId, message, index, text) {
    const found = items(message, text);
    if (!found.length) return [];
    if (!keys.has(chatId)) keys.set(chatId, randomBytes(32));
    const key = keys.get(chatId);
    return found.map((item, slot) => {
      const { attachment, ...data } = item;
      const payload = prefix(key, message, index, item, slot);
      const id = payload + '-' + sign(key, payload);
      return { ...data, id, ...(item.kind !== 'folder' && { url: '/remote/api/chats/' + chatId + '/artifacts/' + id }) };
    });
  }

  function authenticate(chatId, token) {
    const key = keys.get(chatId);
    const match = /^(q|\d{1,10})-(\d{1,2})-([A-Za-z0-9_-]{22})-([A-Za-z0-9_-]{43})$/.exec(token);
    if (!key || !match) return null;
    const payload = token.slice(0, -44);
    if (!timingSafeEqual(Buffer.from(match[4]), Buffer.from(sign(key, payload)))) return null;
    return { key, payload, index: match[1] === 'q' ? 'q' : Number(match[1]), slot: Number(match[2]) };
  }

  async function serve(req, res, chat, grant, access, headers, currentChat) {
    const { key, payload, index, slot } = grant;
    const message = artifactSource(chat, index);
    const item = items(message, message?.text)[slot];
    if (!item || prefix(key, message, index, item, slot) !== payload || item.kind === 'folder') return false;
    let media;
    try {
      if (item.attachment) media = await openPhoneImage?.(item.attachment);
      else media = await openPhoneFile?.({ id: chat.id, runId: message.runId,
        ...(index === 'q' ? { agentId: message.agentId } : { messageId: message.id, agentId: 'lead' }),
        reference: item.reference });
      if (!media || res.destroyed || !access.active() || keys.get(chat.id) !== key) return false;
      const latest = artifactSource(currentChat(), index);
      const currentItem = items(latest, latest?.text)[slot];
      if (!currentItem || prefix(key, latest, index, currentItem, slot) !== payload) return false;
      const range = req.headers.range;
      const selection = byteRange(range, media.size);
      if (!selection) {
        res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + media.size });
        res.end();
        return true;
      }
      const { start, end } = selection;
      const disposition = item.kind === 'file' ? 'attachment' : 'inline';
      const encoded = encodeURIComponent(item.name.toWellFormed()).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
      res.writeHead(range ? 206 : 200, { ...headers, 'Content-Type': media.mime, 'Accept-Ranges': 'bytes',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Disposition': disposition + "; filename*=UTF-8''" + encoded, 'Content-Length': end - start + 1,
        ...(range && { 'Content-Range': 'bytes ' + start + '-' + end + '/' + media.size }) });
      if (req.method === 'HEAD' || !media.size) res.end();
      else {
        const stream = media.handle.createReadStream({ start, end, signal: access.signal });
        media = null;
        await pipeline(stream, res);
      }
      return true;
    } catch {
      if (res.headersSent) { res.destroy(); return true; }
      return false;
    } finally { await media?.handle.close().catch(() => {}); }
  }

  function questionImages(chat) {
    const message = artifactSource(chat, 'q');
    return message ? project(chat.id, message, 'q', message.text) : [];
  }

  return { project, questionImages, authenticate, serve, revoke: id => keys.delete(id) };
}

module.exports = { createPhoneArtifacts };
