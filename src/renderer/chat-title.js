'use strict';

const genericChatTitle = /^(?:new (?:chat|conversation)|untitled(?: chat| conversation)?)$/i;
const codeFence = /^(`{3,}|~{3,})/;
function topicTitle(text, legacy = false) {
  if (typeof text !== 'string') return '';
  let fence;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const marker = codeFence.exec(line)?.[0];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence) continue;
    let topic = line.replace(/^[#>*"`]+\s*/, '')
      .replace(/^(?:(?:hi|hello|hey|okay|ok|yeah|so|well|um|uh)[,.!?]\s*|(?:can|could|would) you\s+|please\s+|help me\s+)+/i, '')
      .split(/[.!?]\s+/, 1)[0].replace(/[\s?!.:"`]+$/, '').trim();
    if (!legacy) {
      const subject = topic.replace(/^(?:do you think(?: that)?|i (?:was wondering|wonder) (?:if|whether))\s+/i, '');
      const description = subject !== topic
        ? subject.replace(/\s+(?:(?:has|have) (?:a lot|a ton) of|(?:is|would be) a good idea)\b.*$/i, '')
        : subject;
      topic = (description || topic).replace(/\byoutube\b/gi, 'YouTube').replace(/\bchatgpt\b/gi, 'ChatGPT');
    }
    if (!/[\p{L}\p{N}]/u.test(topic) || genericChatTitle.test(topic)) continue;
    const words = topic.split(/\s+/).slice(0, 8).join(' ');
    const shortened = words.length > 55 ? words.slice(0, 54).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…' : words;
    return shortened[0].toUpperCase() + shortened.slice(1);
  }
  return '';
}

function firstMessageTitle(text, attachments = []) {
  const title = topicTitle(text);
  if (title) return title;
  if (!attachments.length) return codeFence.test(text?.trimStart() ?? '') ? 'Code snippet' : 'New request';
  if (attachments.every(item => item.kind === 'selection')) return 'Review selected text';
  return topicTitle(attachments[0]?.name) || 'Review attachments';
}

function titleIsUnset(chat) {
  return !chat?.titleEdited && (!chat?.title?.trim() || genericChatTitle.test(chat.title.trim()));
}

const chatTitle = { topicTitle, firstMessageTitle, titleIsUnset };
if (typeof module === 'object' && module.exports) module.exports = chatTitle;
else window.convokeChatTitle = chatTitle;
