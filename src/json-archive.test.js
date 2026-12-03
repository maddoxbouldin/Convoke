'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { writeJsonArchive } = require('./json-archive');
const { readUsageArchive, writeUsageArchive } = require('./usage-archive');

async function archivePath(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-json-archive-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return path.join(directory, 'archive.json');
}

test('writes archive metadata and items from an async iterable as valid JSON', async t => {
  const file = await archivePath(t);
  await fs.writeFile(file, '{}');
  const conversations = [{ title: 'Notes “quoted”\nnext line' }, { title: 'Résumé', messages: [] }];
  async function* items() {
    for (const conversation of conversations) {
      assert.equal(await fs.readFile(file, 'utf8'), '{}');
      yield conversation;
    }
  }

  await writeJsonArchive(file, { metadata: { version: 1 }, collectionKey: 'conversations', items: items() });

  const contents = await fs.readFile(file, 'utf8');
  assert.equal(contents, '{\n  "version": 1,\n  "conversations": [\n    ' +
    conversations.map(conversation => JSON.stringify(conversation)).join(',\n    ') + '\n  ]\n}\n');
  assert.deepEqual(JSON.parse(contents), { version: 1, conversations });
  assert.deepEqual(await fs.readdir(path.dirname(file)), ['archive.json']);
});

test('writes valid JSON for empty metadata and an empty collection', async t => {
  const file = await archivePath(t);

  await writeJsonArchive(file, { collectionKey: 'conversations', items: [] });

  const contents = await fs.readFile(file, 'utf8');
  assert.equal(contents, '{\n  "conversations": [\n  ]\n}\n');
  assert.deepEqual(JSON.parse(contents), { conversations: [] });
});

test('leaves an existing archive in place and removes the temporary file when serialization fails', async t => {
  const file = await archivePath(t);
  const original = '{"conversations":[]}\n';
  await fs.writeFile(file, original);
  const circular = {};
  circular.reference = circular;

  await assert.rejects(writeJsonArchive(file, {
    metadata: { version: 1 },
    collectionKey: 'conversations',
    items: [{ title: 'First' }, circular],
  }), /circular structure/);

  assert.equal(await fs.readFile(file, 'utf8'), original);
  assert.deepEqual(await fs.readdir(path.dirname(file)), ['archive.json']);
});

test('usage archives retain their version 1 format and can be read back', async t => {
  const file = await archivePath(t);
  const metadata = { format: 'Convoke usage', version: 1, exportedAt: '2026-12-03T00:00:00.000Z', providers: [] };
  const runs = [{
    id: 'run-1', status: 'completed', createdAt: metadata.exportedAt, finishedAt: metadata.exportedAt,
    model: {}, usage: { totalTokens: 8 }, agents: [], events: [],
  }];

  await writeUsageArchive(file, { ...metadata, runs });

  assert.equal(await fs.readFile(file, 'utf8'), JSON.stringify(metadata, null, 2).slice(0, -2) +
    ',\n  "runs": [\n    ' + JSON.stringify(runs[0]) + '\n  ]\n}\n');
  assert.deepEqual(await readUsageArchive(file), { providers: [], runs });
});
