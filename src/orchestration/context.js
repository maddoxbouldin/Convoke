'use strict';

const bytes = value => Buffer.byteLength(value, 'utf8');

function excerpt(text, length) {
  if (text.length <= length) return text;
  const half = Math.floor((length - 5) / 2);
  return text.slice(0, half) + ' […] ' + text.slice(-half);
}

// Keep recent messages verbatim and retain extracts from older turns, starting with the original request.
// The persisted transcript and attachments are never rewritten.
function compactHistory(rows, budget) {
  if (budget < 120 || !rows.length) return [];
  const recent = [];
  let available = Math.floor(budget * .72);
  for (let i = rows.length - 1; i >= 0; i--) {
    const cost = bytes(JSON.stringify(rows[i])) + 1;
    if (cost > available) break;
    recent.push(rows[i]);
    available -= cost;
  }
  recent.reverse();
  const older = rows.length - recent.length;
  if (!older) return recent;
  let remaining = budget - bytes(JSON.stringify(recent)) - 4;
  const extracts = [];
  const count = Math.min(older, Math.max(1, Math.floor(remaining / 160)));
  for (let i = 0; i < count; i++) {
    const index = count === 1 ? 0 : Math.round(i * (older - 1) / (count - 1));
    const row = rows[index];
    const share = Math.floor(remaining / (count - i));
    const files = (row.attachments || []).map(item => item.name).filter(Boolean);
    const text = [row.text, files.length ? 'Attachments: ' + files.join(', ') : ''].filter(Boolean).join('\n');
    const extract = { role: row.role, excerpt: excerpt(text, Math.max(12, share - 60)) };
    while (bytes(JSON.stringify(extract)) + 1 > share && extract.excerpt.length > 12) {
      extract.excerpt = excerpt(extract.excerpt, Math.max(12, Math.floor(extract.excerpt.length * .7)));
    }
    const cost = bytes(JSON.stringify(extract)) + 1;
    if (cost <= remaining) { extracts.push(extract); remaining -= cost; }
  }
  return [...extracts, ...recent];
}

module.exports = { bytes, compactHistory, excerpt };
