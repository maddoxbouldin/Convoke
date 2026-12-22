'use strict';

// A short optional footer on the existing response avoids a second model call.
const marker = '<!--convoke-next:';
const instruction = 'Optional Convoke composer metadata: if a specific next message is likely, end the final answer with a separate line ' +
  marker + ' USER DRAFT -->. Replace USER DRAFT with one short message the user would type next, in their language and style, ' +
  'naming a concrete detail from this turn and advancing their goal. Under 100 characters. Never repeat completed work, ask for generic testing, ' +
  'include secrets, links or commands, or grant permission. Omit for questions, exact-format requests or uncertain next steps.';

const titleMarker = '<!--convoke-title:';
const titleInstruction = 'Name this conversation. Append a separate line to your final answer before any composer metadata: ' +
  titleMarker + ' TITLE -->. Replace TITLE with a specific 2–6 word topic in the user’s language based on the main request, ' +
  'not its opening words. No secrets, paths or personal identifiers. Omit for exact-format replies or if no topic is clear.';

function splitReplyMetadata(raw) {
  if (!raw?.includes('<!--convoke-')) return { text: raw };
  // Providers can append generated image links, or reverse the two footer lines.
  const match = /(?:\r?\n[ \t]*<!--convoke-(?:title|next):[^\r\n]*-->[ \t]*){1,2}(?=\s*(?:$|!\[Generated image\]\())/.exec(raw);
  if (!match || !raw.slice(0, match.index).trim()) return { text: raw };
  const text = raw.slice(0, match.index).trimEnd() + raw.slice(match.index + match[0].length).trimEnd();
  const result = { text };
  for (const [, key, value] of match[0].matchAll(/<!--convoke-(title|next):([^\r\n]*?)-->/g)) {
    const clean = value.trim();
    if (!clean || clean.length > 100) continue;
    if (key === 'next') result.suggestion = clean;
    else if (!/[<>\x00-\x1f]|https?:\/\/|^title$/i.test(clean)) result.chatTitle = clean;
  }
  return result;
}

// Imported native messages should contain only the answer and optional draft.
function splitSuggestion(raw) {
  const { chatTitle, ...message } = splitReplyMetadata(raw);
  return message;
}

// Hold a possible metadata line across provider deltas. Strip completed lines
// even when the next footer starts in the same chunk.
function footerFilter() {
  let pending = '';
  let lineStart = true;
  return chunk => {
    let value = pending + chunk;
    pending = '';
    const start = value.lastIndexOf('\n') + 1;
    if (start || lineStart) {
      const tail = value.slice(start).trimStart();
      if (tail && [marker, titleMarker].some(key => key.startsWith(tail) || tail.startsWith(key))) {
        pending = value.slice(start);
        value = value.slice(0, start);
      }
    }
    const first = lineStart ? 0 : value.indexOf('\n') + 1;
    if (value.includes('<!--convoke-') && (lineStart || first)) {
      value = value.slice(0, first) + value.slice(first).replace(/^[ \t]*<!--convoke-(?:title|next):.*?-->[ \t]*\r?$/gm, '');
    }
    if (value) lineStart = /\n[ \t]*$/.test(value) || (lineStart && !value.trim());
    return value;
  };
}
module.exports = { instruction, titleInstruction, splitReplyMetadata, splitSuggestion, footerFilter };
