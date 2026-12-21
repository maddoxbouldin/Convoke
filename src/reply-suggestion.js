'use strict';

// A short optional footer on the existing response avoids a second model call.
const marker = '<!--convoke-next:';
const instruction = 'Optional Convoke composer metadata: if a specific next message is likely, end the final answer with a separate line ' +
  marker + ' USER DRAFT -->. Replace USER DRAFT with one short message the user would type next, in their language and style, ' +
  'naming a concrete detail from this turn and advancing their goal. Under 100 characters. Never repeat completed work, ask for generic testing, ' +
  'include secrets, links or commands, or grant permission. Omit for questions, exact-format requests or uncertain next steps.';

function splitSuggestion(raw) {
  if (!raw?.includes(marker)) return {text:raw};
  // Codex may append generated image links after the model's last line.
  const match = /\r?\n[ \t]*<!--convoke-next:([^\r\n]*)-->(?=\s*(?:$|!\[Generated image\]\())/.exec(raw);
  if (!match || !raw.slice(0, match.index).trim()) return {text:raw};
  const text = raw.slice(0, match.index).trimEnd() + raw.slice(match.index + match[0].length).trimEnd();
  const suggestion = match[1].trim();
  return { text, ...(suggestion && suggestion.length <= 100 && {suggestion}) };
}

// Hold only a possible metadata line, even when split across provider deltas.
// The authoritative final reply is parsed separately after streaming ends.
function footerFilter() {
  let pending = '';
  return chunk => {
    const value = pending + chunk;
    pending = '';
    const start = value.lastIndexOf('\n');
    if (start === -1 && value === chunk && !value.startsWith('<')) return value;
    const tail = value.slice(start + 1).trimStart();
    if (tail.startsWith(marker) || (tail && marker.startsWith(tail))) {
      pending = value.slice(start + 1);
      return value.slice(0, start + 1);
    }
    if (value.includes(marker)) return value.replace(/^[ \t]*<!--convoke-next:.*?-->[ \t]*\r?$/gm, '');
    return value;
  };
}
module.exports = {instruction, splitSuggestion, footerFilter};
