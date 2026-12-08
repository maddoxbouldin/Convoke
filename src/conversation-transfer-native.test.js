'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { zstdCompressSync } = require('node:zlib');
const { createProviderImport } = require('./provider-import');
const { collectNativeTransferFiles, nativeTransferDestination, nativeTransferFileId, rebaseNativeTransferLinks } = require('./conversation-transfer-native');

const uuid = number => 'a0000000-0000-4000-8000-' + String(number).padStart(12, '0');
const timestamp = '2025-03-05T10:15:20.000Z';

async function fixture(t) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-native-transfer-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  return { temporary, dataDir: path.join(temporary, 'Convoke'), homes: {
    codex: path.join(temporary, 'codex'), claude: path.join(temporary, 'claude'),
  } };
}

async function write(filename, contents) {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, contents);
}

function codexTranscript(id, payload = {}) {
  return JSON.stringify({ type: 'session_meta', timestamp, payload: { id, ...payload } }) + '\n' +
    JSON.stringify({ type: 'event_msg', timestamp, payload: { type: 'user_message', message: 'A real chat' } }) + '\n';
}

test('collects regular Codex rollouts including archived and compressed segments, and only linked Claude history', async t => {
  const options = await fixture(t);
  const { homes } = options;
  const providerImport = createProviderImport(options);
  t.after(providerImport.closeBackground);
  const root = ['sessions', '2025', '03', '05'];
  const main = uuid(1);
  const archive = uuid(2);
  const child = uuid(3);
  const claude = uuid(4);
  const missing = uuid(5);
  const mainFile = 'rollout-2025-03-05T10-15-20-' + main + '.jsonl';
  const archiveFile = 'rollout-' + archive + '.jsonl';
  const childFile = 'rollout-' + child + '.jsonl';
  const segment = 'rollout-' + main + '_' + uuid(6) + '.jsonl.zst';
  await write(path.join(homes.codex, ...root, mainFile), codexTranscript(main));
  await write(path.join(homes.codex, ...root, segment), zstdCompressSync(Buffer.from(codexTranscript(main))));
  await write(path.join(homes.codex, ...root, childFile), codexTranscript(child, { attached_thread: true, parent_thread_id: main }));
  await write(path.join(homes.codex, 'archived_sessions', archiveFile), codexTranscript(archive));
  await write(path.join(homes.codex, 'session_index.jsonl'), JSON.stringify({ id: main, thread_name: 'Original title', updated_at: timestamp }) + '\n');
  await write(path.join(homes.codex, 'auth.json'), 'not part of a chat');
  await write(path.join(homes.codex, ...root, 'rollout-' + uuid(7) + '.jsonl'), codexTranscript(uuid(8)));
  await write(path.join(homes.claude, 'projects', 'workspace', claude + '.jsonl'), '{"type":"user"}\n');
  await write(path.join(homes.claude, 'projects', 'workspace', claude, 'subagents', 'agent-alpha.jsonl'), '{"type":"user"}\n');
  await write(path.join(homes.claude, 'projects', 'workspace', uuid(9) + '.jsonl'), '{"type":"user"}\n');
  const conversations = [{ nativeSessions: { claude: { id: claude }, codex: { id: missing } }, runs: [] }];
  const found = await collectNativeTransferFiles(conversations, { ...options, providerImport });
  assert.equal(found.files.length, 6);
  assert.deepEqual(found.missing, [{ provider: 'codex', nativeId: missing }]);
  assert.deepEqual(new Set(found.files.map(file => file.relativePath)), new Set([
    [...root, mainFile].join('/'), [...root, segment].join('/'), [...root, childFile].join('/'), 'archived_sessions/' + archiveFile,
    'projects/workspace/' + claude + '.jsonl', 'projects/workspace/' + claude + '/subagents/agent-alpha.jsonl',
  ]));
  const mainEntry = found.files.find(file => file.sourcePath.endsWith(mainFile));
  assert.equal(mainEntry.title, 'Original title');
  assert.equal(mainEntry.updatedAt, timestamp);
  assert.equal(mainEntry.stamp.size, String(Buffer.byteLength(codexTranscript(main))));
  assert.equal(found.files.find(file => file.nativeId === child).parentId, main);

  const newDevice = { ...options, homes: { codex: path.join(options.temporary, 'restored-codex'), claude: path.join(options.temporary, 'restored-claude') } };
  for (const { provider, relativePath, sourcePath } of found.files) {
    await fs.copyFile(sourcePath, await nativeTransferDestination(provider, relativePath, { ...newDevice, createDirectories: true }));
  }
  const restored = createProviderImport(newDevice);
  t.after(restored.closeBackground);
  const { conversations: discovered } = await restored.list('codex');
  assert.equal(discovered.length, 2, 'the destination discovers the main and archived conversations without listing side chats as separate main chats');
  const linked = await restored.linked('codex', { id: main });
  assert.ok(linked.messages.some(message => message.text === 'A real chat'));
});

test('validates native destinations, stops symlink escapes, and rebases only restored chats', async t => {
  const options = await fixture(t);
  const nativeId = uuid(1);
  const relativePath = 'sessions/2025/03/05/rollout-' + nativeId + '.jsonl';
  const existing = await nativeTransferDestination('codex', relativePath, { ...options, createDirectories: true });
  assert.equal(existing, path.join(await fs.realpath(options.homes.codex), ...relativePath.split('/')));
  for (const invalid of ['../' + relativePath, '/' + relativePath, 'sessions/2025/../x/' + path.basename(relativePath),
    'sessions/2025/CON/x/' + path.basename(relativePath), 'sessions/2025/x /05/' + path.basename(relativePath), 'auth.json']) {
    assert.throws(() => nativeTransferFileId('codex', invalid), /native conversation/);
  }
  const outside = path.join(options.temporary, 'outside');
  await fs.mkdir(outside);
  await fs.symlink(outside, path.join(options.homes.codex, 'archived_sessions'), 'junction');
  await assert.rejects(nativeTransferDestination('codex', 'archived_sessions/rollout-' + nativeId + '.jsonl', options), /is a link/);
  const restorable = { id: nativeId, home: '/previous/codex', handedOff: true, adopted: true, cwd: path.join(options.temporary, 'missing') };
  const untouched = { id: uuid(2), home: '/previous/claude' };
  const alternate = { id: nativeId, home: '/previous/codex', kind: 'codex', adopted: true, cwd: outside };
  const rows = [{ nativeSessions: { codex: restorable, claude: untouched }, runs: [],
    messageVersions: [{ editions: [{ history: { nativeSessions: { other: alternate } } }] }] }];
  await rebaseNativeTransferLinks(rows, [{ provider: 'codex', relativePath }], options);
  assert.deepEqual(restorable, { id: nativeId, home: options.homes.codex, adopted: false });
  assert.equal(alternate.home, options.homes.codex);
  assert.equal(alternate.cwd, outside);
  assert.equal(alternate.adopted, true);
  assert.equal(untouched.home, '/previous/claude');
});
