'use strict';

const { requestsComputerUse } = require('./computer-turn');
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
    const extract = { role: row.role, excerpt: excerpt(text, Math.max(12, share - 60)),
      ...(row.fromConvokeAgent && { fromConvokeAgent: true }) };
    while (bytes(JSON.stringify(extract)) + 1 > share && extract.excerpt.length > 12) {
      extract.excerpt = excerpt(extract.excerpt, Math.max(12, Math.floor(extract.excerpt.length * .7)));
    }
    const cost = bytes(JSON.stringify(extract)) + 1;
    if (cost <= remaining) { extracts.push(extract); remaining -= cost; }
  }
  return [...extracts, ...recent];
}

function limitText(text, limit) {
  const buffer = Buffer.from(text);
  if (buffer.length <= limit) return text;
  if (limit < 9) return '';
  const side = Math.floor((limit - bytes(' […] ')) / 2);
  const start = buffer.subarray(0, side).toString().replace(/\uFFFD$/, '');
  const end = buffer.subarray(-side).toString().replace(/^\uFFFD+/, '');
  return start + ' […] ' + end;
}

const singleLine = text => text.replace(/\s+/g, ' ').trim();

function handoffRow(row, budget, latestExchange) {
  const entry = { role: row.role, text: '', ...(latestExchange && { latestExchange: true }),
    ...(row.fromConvokeAgent && { fromConvokeAgent: true }),
    ...(row.computerUse && { computerUse: true }) };
  for (const key of ['provider', 'speaker']) {
    if (typeof row[key] === 'string' && row[key].trim()) entry[key] = limitText(singleLine(row[key]), 100);
  }
  const attachments = [];
  for (const item of Array.isArray(row.attachments) ? row.attachments : []) {
    if (typeof item?.id !== 'string' || typeof item.name !== 'string' || typeof item.mime !== 'string' ||
        !Number.isSafeInteger(item.size)) continue;
    const { id, name, mime, size } = item;
    const next = [...attachments, { id, name, mime, size, ...(item.kind === 'selection' && { kind: 'selection' }) }];
    if (bytes(JSON.stringify({ ...entry, attachments: next })) <= budget - 400) attachments.push(next.at(-1));
  }
  if (attachments.length) entry.attachments = attachments;
  const original = row.text.trim();
  let allowance = budget - bytes(JSON.stringify(entry));
  if (allowance < 0) return null;
  entry.text = limitText(original, allowance);
  let excess = bytes(JSON.stringify(entry)) - budget;
  while (excess > 0) {
    allowance -= excess;
    entry.text = limitText(original, allowance);
    excess = bytes(JSON.stringify(entry)) - budget;
  }
  return entry;
}

function compactProviderHandoff(rows, { previousProvider = '', request = '' } = {}) {
  const exchanges = [];
  for (const row of rows) {
    if (!['user', 'assistant'].includes(row?.role) || typeof row.text !== 'string') continue;
    if (row.role === 'user' || !exchanges.length) exchanges.push({ index: exchanges.length, desktop: false });
    const exchange = exchanges.at(-1);
    exchange[row.role] = row;
    exchange.desktop ||= row.computerUse === true;
  }
  const latest = exchanges.pop();
  if (!latest) return { history: [], handoff: '' };
  const earlierDesktop = !latest.desktop && requestsComputerUse(request) && /\b(?:again|resume|repeat|continue|previous|same|retry)\b/i.test(request)
    ? exchanges.findLast(exchange => exchange.desktop) : undefined;
  const recent = exchanges.filter(exchange => !exchange.desktop).slice(-4).reverse();
  const selected = [latest, ...(earlierDesktop ? [earlierDesktop] : []), ...recent];
  const compacted = [];
  let remaining = 16_000 - 2;
  for (const exchange of selected) {
    const budget = exchange === latest ? 3900 : 1350;
    const messages = [];
    for (const row of [exchange.user, exchange.assistant]) {
      if (!row || remaining < 120) continue;
      const entry = handoffRow(row, Math.min(remaining - 1, budget), exchange === latest);
      if (!entry) continue;
      remaining -= bytes(JSON.stringify(entry)) + 1;
      messages.push(entry);
    }
    compacted.push({ index: exchange.index, messages });
  }
  const history = compacted.sort((left, right) => left.index - right.index).flatMap(item => item.messages);
  const provider = limitText(singleLine(previousProvider), 100);
  const visible = [];
  for (const row of [latest.user, latest.assistant]) {
    if (!row) continue;
    const text = singleLine(row.text.replace(/!?\[([^\]\r\n]*)\]\\?\((?:\\?<[^>\r\n]*>|[^)\r\n]*)\)/g, '$1'));
    const speaker = row.fromConvokeAgent ? 'Convoke agent' : row.role === 'user' ? 'User' : 'Assistant';
    if (text) visible.push(speaker + ': ' + limitText(text, 1050));
  }
  const handoff = visible.length ? [provider ? 'Convoke handoff from ' + provider : 'Convoke handoff', 'Most recent exchange:', ...visible,
    'For a repeat that leaves the task unspecified, use this exchange as the reference.'].join('\n') : '';
  return { history, handoff };
}

module.exports = { bytes, compactHistory, compactProviderHandoff, excerpt };
