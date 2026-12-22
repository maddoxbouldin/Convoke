'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createAttachmentStore, collectAttachments, referencedAttachments, anthropicContent, chatImageContent } = require('./attachments');

test('attachments persist as separate files, survive reopening, and return typed provider input', async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-attachments-'));
  t.after(() => fs.rm(data, { recursive: true, force: true }));
  const store = createAttachmentStore(data);
  const file = await store.stage({ name: 'notes.md', bytes: Buffer.from('Project notes') });
  const image = await store.stage({ name: 'screenshot.png', bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) });
  const document = await store.stage({ name: 'example.pdf', bytes: Buffer.from('%PDF-1.7\n') });
  await assert.rejects(store.persist([image.id, image.id]), /Invalid attachment list/);
  const saved = await store.persist([file.id, image.id, document.id]);
  assert.deepEqual(saved, [file, image, document]);
  assert.deepEqual(Object.keys(saved[0]), ['id', 'name', 'mime', 'size']);
  store.sent(saved.map(item => item.id));
  const reopened = createAttachmentStore(data);
  const { handle, size, mime } = await reopened.openPreview(image.id);
  assert.equal(mime, 'image/png');
  assert.equal(size, image.size);
  const imageBytes = await handle.readFile();
  await handle.close();
  const { media, textFiles } = await reopened.forProvider(saved);
  assert.deepEqual(textFiles, [{ file: 'notes.md', content: 'Project notes' }]);
  assert.deepEqual(anthropicContent('Read files', media).map(item => item.type), ['text', 'image', 'document']);
  assert.equal(chatImageContent('Read file', media.slice(0, 1))[1].image_url.url, `data:image/png;base64,${imageBytes.toString('base64')}`);
  await reopened.remove([file.id]);
  const former = await reopened.forProvider([file]);
  assert.deepEqual(former.missing, [file.name]);
});

test('every explicitly attached file reaches the provider beyond eight files and 16 MB', async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-multiple-attachments-'));
  t.after(() => fs.rm(data, { recursive: true, force: true }));
  const store = createAttachmentStore(data);
  const bytes = Buffer.alloc(2 * 1024 * 1024);
  bytes.write('%PDF-1.7\n');
  const files = await Promise.all(Array.from({ length: 9 }, (_, index) => store.stage({ name: `document-${index + 1}.pdf`, bytes })));
  const previous = await store.stage({ name: 'older.pdf', bytes });
  const ids = files.map(file => file.id);
  const saved = await store.persist(ids);
  store.sent(ids);
  await store.persist([previous.id]);
  store.sent([previous.id]);
  assert.deepEqual(saved, files);

  const inputs = collectAttachments(saved, [{ attachments: [previous] }]);
  assert.equal(inputs.length, files.length + 1);
  assert.ok(inputs.slice(0, -1).every(file => file.current));
  assert.deepEqual(inputs.at(-1), previous);
  const { media } = await createAttachmentStore(data).forProvider(inputs);
  assert.deepEqual(media.map(file => file.name), [...files, previous].map(file => file.name));
  assert.equal(media.reduce((sum, file) => sum + Buffer.byteLength(file.base64, 'base64'), 0), 20 * 1024 * 1024);
});

test('arbitrary byte files persist as inert data with optional local references and no active previews', async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-arbitrary-attachments-'));
  t.after(() => fs.rm(data, { recursive: true, force: true }));
  const store = createAttachmentStore(data);
  const script = '<svg xmlns="http://www.w3.org/2000/svg"><script>throw new Error("not rendered")</script></svg>';
  const svg = await store.stage({ name: 'art.svg', bytes: Buffer.from(script) });
  const html = await store.stage({ name: 'page.html', bytes: Buffer.from('<script>not rendered</script>') });
  const unknown = await store.stage({ name: 'project.unusual', bytes: Buffer.from('Original settings') });
  const binary = Buffer.from([1, 0, 129, 255]);
  const archive = await store.stage({ name: 'C:\\Private\\asset.pack', bytes: binary });
  const deceptive = await store.stage({ name: 'binary.txt', bytes: binary });
  const empty = await store.stage({ name: 'empty', bytes: Buffer.alloc(0) });
  const longTextBytes = Buffer.concat([Buffer.alloc(64 * 1024 - 1, 'a'), Buffer.from('🌲'), Buffer.alloc(512 * 1024, 'a')]);
  const longText = await store.stage({ name: 'long.txt', bytes: longTextBytes });
  const ids = [svg, html, unknown, archive, deceptive, empty, longText].map(file => file.id);
  const saved = await store.persist(ids);
  store.sent(ids);
  const reopened = createAttachmentStore(data);
  for (const file of saved) assert.equal(await reopened.openPreview(file.id), null);
  const result = await reopened.forProvider(saved);
  assert.equal(result.media.length, 0);
  assert.deepEqual(result.textFiles.map(file => file.file), ['art.svg', 'page.html', 'project.unusual', 'empty', 'long.txt']);
  assert.equal(result.textFiles[0].content, script);
  assert.equal(result.textFiles[3].content, '');
  assert.equal(result.textFiles.at(-1).content, longTextBytes.toString());
  assert.deepEqual(result.binaryFiles, [
    { name: 'asset.pack', mime: 'application/octet-stream', size: 4 },
    { name: 'binary.txt', mime: 'application/octet-stream', size: 4 },
  ]);
  const { binaryFiles } = await reopened.forProvider(saved, { binaryReferences: true });
  assert.equal(binaryFiles[0].path, path.join(data, 'Attachments', archive.id + '.blob'));
  assert.deepEqual(await fs.readFile(binaryFiles[0].path), binary);
  assert.doesNotMatch(JSON.stringify(binaryFiles), /Private|base64/);
  await assert.rejects(reopened.forProvider([{ ...archive, id: '../outside', current: true }], { binaryReferences: true }), /Invalid attachment/);
  const oldLog = { ...deceptive, name: 'old.log', mime: 'text/plain' };
  const ansiLog = '\x1b[31mHistoric build warning\x1b[0m';
  await fs.writeFile(path.join(data, 'Attachments', oldLog.id + '.blob'), ansiLog);
  assert.deepEqual((await reopened.forProvider([oldLog])).textFiles, [{ file: oldLog.name, content: ansiLog }]);
});

test('selected excerpts validate text and preserve large selections intact', async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-selections-'));
  t.after(() => fs.rm(data, { recursive: true, force: true }));
  const store = createAttachmentStore(data);
  for (const text of [null, '   ', 'abc\0def']) {
    await assert.rejects(store.stageSelection({ text }), /Choose some text/);
  }

  const excerpts = ['  Keep the indentation.\n', 'Use the earlier 🌲 example.', '🌲'.repeat(8193)];
  const staged = await Promise.all(excerpts.map(text => store.stageSelection({ text })));
  for (const [index, selection] of staged.entries()) {
    const { id, ...metadata } = selection;
    assert.ok(id);
    assert.deepEqual(metadata, { name: 'Selection', mime: 'text/plain', size: Buffer.byteLength(excerpts[index]), kind: 'selection' });
  }
  const ids = staged.map(item => item.id);
  const saved = await store.persist(ids);
  store.sent(ids);
  const reopened = createAttachmentStore(data);
  assert.deepEqual(await reopened.forProvider(saved), { media: [], textFiles: [], selections: excerpts, missing: [] });
  await reopened.remove([ids[0]]);
  assert.deepEqual((await reopened.forProvider(saved)).selections, excerpts.slice(1));
});

test('disk uploads exceed the former per-file, draft-byte and draft-count caps', async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-large-attachments-'));
  t.after(() => fs.rm(data, { recursive: true, force: true }));
  const store = createAttachmentStore(data);
  const name = 'large-' + 'x'.repeat(240) + '.zip';
  const { id } = await store.begin({ name });
  const chunk = Buffer.alloc(1024 * 1024);
  for (let index = 0; index < 49; index++) {
    chunk.writeUInt32LE(index);
    await store.append({ id, bytes: chunk });
  }
  await assert.rejects(store.persist([id]), /no longer available/);
  const huge = await store.finish({ id });
  assert.deepEqual(huge, { id, name, mime: 'application/octet-stream', size: 49 * chunk.length });
  const ids = [id];
  for (let index = 0; index < 97; index++) {
    ids.push((await store.stage({ name: `${index}.txt`, bytes: Buffer.alloc(0) })).id);
  }
  const saved = await store.persist(ids);
  assert.equal(saved.length, 98);
  await assert.rejects(store.persist([id]), /already being sent/);
  await store.discard({ id });
  assert.equal((await store.forProvider([huge], { binaryReferences: true })).binaryFiles[0].size, huge.size);
  store.sendFailed(ids);
  assert.deepEqual(await store.persist(ids), saved);
  store.sent(ids);
  const unfinished = await store.begin({ name: 'abandoned' });
  const reopened = createAttachmentStore(data);
  await reopened.cleanup();
  assert.deepEqual(await fs.readdir(path.join(data, 'Attachments', '.drafts')), []);
  const { binaryFiles } = await reopened.forProvider([huge], { binaryReferences: true });
  const handle = await fs.open(binaryFiles[0].path, 'r');
  try {
    const bytes = Buffer.alloc(4);
    await handle.read(bytes, 0, 4, 48 * chunk.length);
    assert.equal(bytes.readUInt32LE(), 48);
  } finally { await handle.close(); }
  await assert.rejects(reopened.append({ id: unfinished.id, bytes: chunk }), /no longer being written/);
});

test('Windows phone uploads accept missing path volume IDs but reject conflicting IDs', { skip: process.platform !== 'win32' }, async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-volume-'));
  const store = createAttachmentStore(data);
  t.after(async () => { await store.close(); await fs.rm(data, { recursive: true, force: true }); });
  const lstat = fs.lstat;
  let volume = 0n;
  t.mock.method(fs, 'lstat', async (name, options) => {
    const entry = await lstat(name, options);
    if (options?.bigint && entry.isFile()) entry.dev = volume;
    return entry;
  });
  const file = await store.stage({ name: 'photo.png', bytes: Buffer.from('89504e470d0a1a0a', 'hex') });
  await store.persist([file.id]);
  store.sent([file.id]);
  const opened = await store.openPreview(file.id, true);
  assert.equal(opened.mime, 'image/png');
  await opened.handle.close();
  volume = -1n;
  await assert.rejects(store.openPreview(file.id, true), /attachment changed on disk/);
});

test('discard cleans incomplete drafts and uploads reject a replaced staging path', async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-aborted-attachments-'));
  t.after(() => fs.rm(data, { recursive: true, force: true }));
  const store = createAttachmentStore(data);
  const { id } = await store.begin({ name: 'draft.txt' });
  const draft = path.join(data, 'Attachments', '.drafts', id + '.part');
  await store.append({ id, bytes: Buffer.from('unaccepted') });
  await store.discard({ id });
  await assert.rejects(fs.stat(draft), { code: 'ENOENT' });
  const replacement = await store.begin({ name: 'replacement' });
  const replaced = path.join(data, 'Attachments', '.drafts', replacement.id + '.part');
  await fs.rename(replaced, replaced + '.old');
  await fs.writeFile(replaced, 'leave intact');
  await assert.rejects(store.append({ id: replacement.id, bytes: Buffer.from('no') }), /attachment changed on disk/);
  await assert.rejects(store.finish(replacement), /attachment changed on disk/);
  assert.equal(await fs.readFile(replaced, 'utf8'), 'leave intact');
  await store.close();
});

test('context prioritizes current files, deduplicates history and finds shared fork references', () => {
  const attachment = id => ({ id, name: `${id}.png`, size: 5 * 1024 * 1024, mime: 'image/png' });
  const first = attachment('first'), second = attachment('second'), third = attachment('third'), fourth = attachment('fourth');
  const history = [{ attachments: [fourth, third] }, { attachments: [first, second] }];
  assert.deepEqual(collectAttachments([first], history), [{ ...first, current: true }, second, fourth, third]);
  const branch = { messages: [history[0]], agentChats: [{ messages: [history[1]] }] };
  assert.deepEqual([...referencedAttachments([branch])], ['fourth', 'third', 'first', 'second']);
});
