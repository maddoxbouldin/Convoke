'use strict';

const assert = require('node:assert/strict');
const { createWriteStream, promises: fs } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const test = require('node:test');
const yazl = require('yazl');
const { readWebHistory } = require('./web-history');

async function fixture(t, name) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-web-history-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, name);
}

async function writeZip(file, files, compress = true) {
  const zip = new yazl.ZipFile();
  for (const [name, data] of Object.entries(files)) {
    zip.addBuffer(Buffer.from(data), name, { compress });
  }
  const written = pipeline(zip.outputStream, createWriteStream(file));
  zip.end();
  await written;
}

test('extracts only link metadata from local JSON with split UTF-8 and JSON escapes', async t => {
  const file = await fixture(t, 'conversations-000.json');
  const intro = '[{"mapping":{"transcript":"';
  const splitQuote = '\\"quoted[}', unicode = '🤖';
  const middle = ' still in the same value ';
  const content = intro + 'a'.repeat(65535 - intro.length) + splitQuote + middle +
    'b'.repeat(65536 - 1 - splitQuote.length - middle.length) + unicode +
    '","codex_task_id":"task_e_in_message"},"conversation_id":"chat-123","title":"  Hello 🤖  ","update_time":1700000000.125},' +
    '{"id":"../invalid","title":"unsafe"},null,{"id":"chat-456","create_time":1600000000}]';
  await fs.writeFile(file, content);
  assert.deepEqual(await readWebHistory(file), [
    { url: 'https://chatgpt.com/c/chat-123', title: 'Hello 🤖', updatedAt: 1700000000125, source: 'chatgpt' },
    { url: 'https://chatgpt.com/c/chat-456', title: 'Untitled conversation', updatedAt: 1600000000000, source: 'chatgpt' },
  ]);
});

test('reads every numbered ZIP member and retains newer metadata for duplicate links', async t => {
  const file = await fixture(t, 'account.zip');
  await writeZip(file, {
    'account/chat.html': 'Private transcript',
    'account/user.json': '{ignored}',
    'account/conversations-000.json': JSON.stringify([{ id: 'same', title: 'Old title', update_time: 1600000000 }]),
    'account/conversations-001.json': JSON.stringify([{ id: 'same', title: 'New title', update_time: 1700000000 }]),
    'account/conversations-002.json': JSON.stringify([{ id: 'extra', title: 'Additional chat', update_time: 1500000000 }]),
  });
  assert.deepEqual(await readWebHistory(file), [
    { url: 'https://chatgpt.com/c/same', title: 'New title', updatedAt: 1700000000000, source: 'chatgpt' },
    { url: 'https://chatgpt.com/c/extra', title: 'Additional chat', updatedAt: 1500000000000, source: 'chatgpt' },
  ]);
});

test('normalizes only explicit Codex Cloud metadata to task links', async t => {
  const file = await fixture(t, 'history.json');
  await fs.writeFile(file, JSON.stringify({
    conversations: [
      { id: 'chat', title: 'Chat', url: 'https://chatgpt.com.evil/codex/tasks/task_e_fake' },
      { title: 'Embedded task', codex_task_id: 'task_e_one', updated_at: '2025-02-01T00:00:00Z' },
    ],
    tasks: [
      { id: 'task_e_two', title: 'Cloud task', updated_at: 1735689600000 },
      { url: 'https://chatgpt.com/codex/tasks/task_i_three?tab=details', title: 'Earlier link', updated_at: '2024-01-01' },
      { id: 'unrecognized', url: 'https://other.example/codex/cloud/tasks/task_e_fake' },
    ],
  }));
  assert.deepEqual(await readWebHistory(file), [
    { url: 'https://chatgpt.com/codex/cloud/tasks/task_e_one', title: 'Embedded task', updatedAt: 1738368000000, source: 'cloud' },
    { url: 'https://chatgpt.com/codex/cloud/tasks/task_e_two', title: 'Cloud task', updatedAt: 1735689600000, source: 'cloud' },
    { url: 'https://chatgpt.com/codex/cloud/tasks/task_i_three', title: 'Earlier link', updatedAt: 1704067200000, source: 'cloud' },
    { url: 'https://chatgpt.com/c/chat', title: 'Chat', updatedAt: 0, source: 'chatgpt' },
  ]);
});

test('rejects truncated exports, damaged ZIP entries and ZIPs without history', async t => {
  const file = await fixture(t, 'conversations.json');
  const zip = path.join(path.dirname(file), 'account.zip');
  await fs.writeFile(file, '[{"id":"chat","mapping":{"transcript":"private payload"}},');
  await assert.rejects(readWebHistory(file), { message: 'The export contains invalid JSON.' });
  await fs.writeFile(file, '[{"id":"chat"},]');
  await assert.rejects(readWebHistory(file), { message: 'The export contains invalid JSON.' });
  await writeZip(zip, { 'user.json': '{}' });
  await assert.rejects(readWebHistory(zip), /does not contain a ChatGPT conversations JSON file/);
  await writeZip(zip, { 'conversations.json': '[{"id":"unique-conversation-id"}]' }, false);
  const damaged = await fs.readFile(zip);
  damaged[damaged.indexOf('unique-conversation-id')] = 0x58;
  await fs.writeFile(zip, damaged);
  await assert.rejects(readWebHistory(zip), /failed its integrity check/);
});
