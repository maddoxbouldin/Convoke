'use strict';

const { createReadStream } = require('node:fs');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { crc32 } = require('node:zlib');
const yauzl = require('yauzl');

const chatEntry = /^conversations(?:-\d+)?\.json$/i;
const taskEntry = /^codex[-_]tasks(?:-\d+)?\.json$/i;
const chatId = /^(?!task_)[a-z\d][a-z\d_-]{0,255}$/i;
const taskId = /^task_[a-z\d_-]{1,250}$/i;
const taskLink = /^https:\/\/chatgpt\.com\/(?:codex\/(?:cloud\/)?tasks\/|remote\/)(task_[a-z\d_-]{1,250})\/?(?:[?#].*)?$/i;
const recordLimit = 128 * 1024 * 1024;

function timestamp(value) {
  if (typeof value === 'string') {
    if (!value.trim()) return undefined;
    const number = Number(value);
    if (Number.isNaN(number)) {
      const date = Date.parse(value);
      return Number.isNaN(date) ? undefined : date;
    }
    value = number;
  }
  if (!Number.isFinite(value) || value < 0 || value > 8.64e15) return undefined;
  return Math.round(value < 1e11 ? value * 1000 : value);
}

function title(value, fallback) {
  return (typeof value === 'string' && value.trim().slice(0, 240)) || fallback;
}

function collectLinks(record, add, tasks = false) {
  if (!record || typeof record !== 'object') return;
  const updatedAt = timestamp(record.update_time) ?? timestamp(record.updated_at) ?? timestamp(record.updatedAt) ??
    timestamp(record.create_time) ?? timestamp(record.created_at) ?? timestamp(record.createdAt) ?? 0;
  const task = record.codex_task ?? record.codexTask;
  const id = [record.codex_task_id, record.codexTaskId, record.task_id, record.taskId, task?.id, task?.task_id,
    record.metadata?.codex_task_id, record.id]
    .find(value => typeof value === 'string' && taskId.test(value));
  const linkId = [record.codex_task_url, record.codexTaskUrl, record.task_url, record.taskUrl, record.url, task?.url]
    .map(value => typeof value === 'string' ? taskLink.exec(value)?.[1] : undefined).find(Boolean);
  const cloudId = linkId ?? id;
  if (cloudId) {
    add({ url: `https://chatgpt.com/codex/cloud/tasks/${cloudId}`, title: title(task?.title ?? record.title, 'Untitled Codex task'),
      updatedAt, source: 'cloud' });
  }
  const conversationId = [record.conversation_id, record.conversationId, tasks || cloudId ? undefined : record.id]
    .find(value => typeof value === 'string' && chatId.test(value));
  if (conversationId) {
    add({ url: `https://chatgpt.com/c/${conversationId}`, title: title(record.title, 'Untitled conversation'),
      updatedAt, source: 'chatgpt' });
  }
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error('The export contains invalid JSON.');
  }
}

// Normal ChatGPT exports are arrays. Frame each member before parsing so a
// large export only holds one conversation's message data in memory at a time.
async function readJson(stream, add, tasks, entry) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let checksum = 0;
  let kind;
  let record = '';
  let depth = 0;
  let inString = false;
  let escaped = false;
  let ended = false;
  let needsItem = false;
  const symbols = /["\\[\]{},]/g;

  function append(part) {
    if (record.length + part.length > recordLimit) throw new Error('An export JSON record is too large to read.');
    record += part;
  }

  function readChunk(chunk) {
    if (!kind) {
      chunk = chunk.replace(/^[\t\r\n ]+/, '');
      if (!chunk) return;
      kind = chunk[0];
      if (kind === '[') chunk = chunk.slice(1);
      else if (kind !== '{') throw new Error('Choose a ChatGPT conversations JSON file or export ZIP.');
    }
    if (kind === '{') {
      append(chunk);
      return;
    }
    let start = 0;
    if (!chunk) return;
    symbols.lastIndex = escaped ? 1 : 0;
    escaped = false;
    for (let match; !ended && (match = symbols.exec(chunk));) {
      const character = match[0];
      const index = match.index;
      if (inString) {
        if (character === '\\') {
          // The escaped character may arrive in the next chunk.
          if (index + 1 === chunk.length) escaped = true;
          else symbols.lastIndex += 1;
        } else if (character === '"') inString = false;
      } else if (character === '"') inString = true;
      else if (character === '{' || character === '[') depth += 1;
      else if (depth === 0 && (character === ',' || character === ']')) {
        append(chunk.slice(start, index));
        if (/[^\t\r\n ]/.test(record)) collectLinks(parseJson(record), add, tasks);
        else if (needsItem || character === ',') throw new Error('The export contains invalid JSON.');
        record = '';
        needsItem = character === ',';
        ended = !needsItem;
        start = index + 1;
      } else if (character === '}' || character === ']') depth -= 1;
    }
    if (ended) {
      if (/[^\t\r\n ]/.test(chunk.slice(start))) throw new Error('The export contains invalid JSON.');
    } else append(chunk.slice(start));
  }

  for await (const bytes of stream) {
    if (entry) checksum = crc32(bytes, checksum);
    readChunk(decoder.decode(bytes, { stream: true }));
  }
  readChunk(decoder.decode());
  if (entry && checksum !== entry.crc32) throw new Error('A conversation ZIP entry failed its integrity check.');
  if (ended) return;
  if (kind !== '{') throw new Error('The export contains invalid JSON.');
  const data = parseJson(record);
  const collections = [data.conversations, data.codex_tasks, data.codexTasks, data.tasks];
  if (!collections.some(Array.isArray)) throw new Error('Choose a ChatGPT conversations JSON file or export ZIP.');
  collections.forEach((items, index) => {
    if (Array.isArray(items)) items.forEach(item => collectLinks(item, add, index > 0));
  });
}

async function readZip(filename, add) {
  const zip = await yauzl.openPromise(filename, { autoClose: false, lazyEntries: true, strictFileNames: true });
  const closed = new Promise(resolve => zip.once('close', resolve));
  let found = false;
  try {
    for await (const entry of zip.eachEntry()) {
      const name = path.posix.basename(entry.fileName);
      if (entry.fileName.endsWith('/') || (!chatEntry.test(name) && !taskEntry.test(name))) continue;
      found = true;
      await readJson(await zip.openReadStreamPromise(entry), add, taskEntry.test(name), entry);
    }
  } finally {
    zip.close();
    await closed;
  }
  if (!found) throw new Error('The ZIP does not contain a ChatGPT conversations JSON file.');
}

async function readExport(filename) {
  const rows = new Map();
  const add = row => {
    const current = rows.get(row.url);
    if (!current || current.updatedAt < row.updatedAt) rows.set(row.url, row);
  };
  const extension = path.extname(filename).toLowerCase();
  if (extension === '.zip') await readZip(filename, add);
  else if (extension === '.json') await readJson(createReadStream(filename), add, taskEntry.test(path.basename(filename)));
  else throw new Error('Choose a ChatGPT conversations JSON file or export ZIP.');
  return [...rows.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

async function readWebHistory(filename) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { webHistoryFilename: filename }, resourceLimits: { maxOldGenerationSizeMb: 512 } });
    worker.once('message', ({ rows, error }) => error ? reject(new Error(error)) : resolve(rows));
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('Reading the ChatGPT export stopped before it finished.')));
  });
}

if (!isMainThread && Object.hasOwn(workerData ?? {}, 'webHistoryFilename')) {
  void readExport(workerData.webHistoryFilename).then(
    rows => parentPort.postMessage({ rows }),
    error => parentPort.postMessage({ error: error.message }),
  );
}

module.exports = { readWebHistory };
