'use strict';

const assert = require('node:assert/strict');
const { createWriteStream, promises: fs } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buffer } = require('node:stream/consumers');
const { pipeline } = require('node:stream/promises');
const test = require('node:test');
const yazl = require('yazl');
const { openConversationZip, writeConversationZip } = require('./conversation-zip');

async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-conversation-zip-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('conversation ZIP streams files and metadata and verifies the restored bytes', async t => {
  const dir = await temp(t);
  const file = path.join(dir, 'transfer.zip');
  const native = path.join(dir, 'native.jsonl');
  const content = Buffer.from('Conversation from a provider\n'.repeat(100_000));
  await fs.writeFile(native, content);
  async function* entries() {
    yield { name: 'manifest.json', data: '{"version":1}' };
    yield { name: 'native/codex/2026/12/08/sessão.jsonl', path: native };
  }
  await writeConversationZip(file, entries());
  const zip = await openConversationZip(file);
  try {
    assert.equal(zip.entries.get('native/codex/2026/12/08/sessão.jsonl').size, content.length);
    assert.deepEqual(await buffer(await zip.open('native/codex/2026/12/08/sessão.jsonl')), content);
    assert.equal(String(await buffer(await zip.open('manifest.json'))), '{"version":1}');
    await assert.rejects(zip.open('unlisted.json'), /entry is missing/);
  } finally { await zip.close(); }
});

test('failed exports leave an existing archive intact', async t => {
  const dir = await temp(t);
  const target = path.join(dir, 'transfer.zip');
  await writeConversationZip(target, [{ name: 'manifest.json', data: 'original' }]);
  const original = await fs.readFile(target);
  for (const name of ['/absolute', 'C:/other', '../outside', 'nested/../../other', 'nested/aux.txt', 'trailing.']) {
    await assert.rejects(writeConversationZip(target, [{ name, data: 'invalid' }]), /unsafe entry name/);
  }
  await assert.rejects(writeConversationZip(target, [
    { name: 'Native/index.json', data: 'one' }, { name: 'native/index.json', data: 'two' },
  ]), /duplicate entry names/);
  await assert.rejects(writeConversationZip(target, [
    { name: 'missing.json', path: path.join(dir, 'missing.json') },
  ]), { code: 'ENOENT' });
  assert.deepEqual(await fs.readFile(target), original);
  assert.deepEqual(await fs.readdir(dir), ['transfer.zip']);
});

test('ZIP reader rejects links, duplicate destinations, and damaged entry data', async t => {
  const dir = await temp(t);
  const target = path.join(dir, 'invalid.zip');
  async function store(entries) {
    const zip = new yazl.ZipFile();
    for (const { name, data, ...options } of entries) zip.addBuffer(Buffer.from(data), name, options);
    const written = pipeline(zip.outputStream, createWriteStream(target));
    zip.end();
    await written;
  }
  await store([{ name: 'link.txt', data: 'file.txt', mode: 0o120777 }]);
  await assert.rejects(openConversationZip(target), /only regular files/);
  await store([{ name: 'F/abc', data: 'first' }, { name: 'f/abc', data: 'second' }]);
  await assert.rejects(openConversationZip(target), /duplicate entry names/);
  await store([{ name: 'entry.txt', data: 'test body', compress: false }]);
  const distorted = await fs.readFile(target);
  distorted[distorted.indexOf('test body')] = 0x58;
  await fs.writeFile(target, distorted);
  const zip = await openConversationZip(target);
  try { await assert.rejects(buffer(await zip.open('entry.txt')), /integrity check/); }
  finally { await zip.close(); }
});
