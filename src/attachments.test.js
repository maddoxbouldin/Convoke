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
  const file = store.stage({ name: 'notes.md', bytes: Buffer.from('Project notes') });
  const image = store.stage({ name: 'screenshot.png', bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) });
  const document = store.stage({ name: 'example.pdf', bytes: Buffer.from('%PDF-1.7\n') });
  await assert.rejects(store.persist([image.id, image.id]), /Invalid attachment list/);
  const saved = await store.persist([file.id, image.id, document.id]);
  assert.deepEqual(saved, [file, image, document]);
  assert.deepEqual(Object.keys(saved[0]), ['id', 'name', 'mime', 'size']);
  store.sent(saved.map(item => item.id));
  const reopened = createAttachmentStore(data);
  assert.match(await reopened.preview({ id: image.id }), /^data:image\/png;base64,/);
  const { media, textFiles } = await reopened.forProvider(saved);
  assert.deepEqual(textFiles, [{ file: 'notes.md', content: 'Project notes' }]);
  assert.deepEqual(anthropicContent('Read files', media).map(item => item.type), ['text', 'image', 'document']);
  assert.equal(chatImageContent('Read file', media.slice(0, 1))[1].image_url.url, await reopened.preview({ id: image.id }));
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
  const files = Array.from({ length: 9 }, (_, index) => store.stage({ name: `document-${index + 1}.pdf`, bytes }));
  const ids = files.map(file => file.id);
  const saved = await store.persist(ids);
  store.sent(ids);
  assert.deepEqual(saved, files);

  const previous = { id: 'previous', name: 'older.pdf', mime: 'application/pdf', size: bytes.length };
  const inputs = collectAttachments(saved, [{ attachments: [previous] }]);
  assert.equal(inputs.length, files.length);
  assert.ok(inputs.every(file => file.current));
  const { media } = await createAttachmentStore(data).forProvider(inputs);
  assert.deepEqual(media.map(file => file.name), files.map(file => file.name));
  assert.equal(media.reduce((sum, file) => sum + Buffer.byteLength(file.base64, 'base64'), 0), 18 * 1024 * 1024);
});

test('arbitrary byte files persist as inert data with optional local references and no active previews', async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-arbitrary-attachments-'));
  t.after(() => fs.rm(data, { recursive: true, force: true }));
  const store = createAttachmentStore(data);
  const script = '<svg xmlns="http://www.w3.org/2000/svg"><script>throw new Error("not rendered")</script></svg>';
  const svg = store.stage({ name: 'art.svg', bytes: Buffer.from(script) });
  const html = store.stage({ name: 'page.html', bytes: Buffer.from('<script>not rendered</script>') });
  const unknown = store.stage({ name: 'project.unusual', bytes: Buffer.from('Original settings') });
  const binary = Buffer.from([1, 0, 129, 255]);
  const archive = store.stage({ name: 'C:\\Private\\asset.pack', bytes: binary });
  const deceptive = store.stage({ name: 'binary.txt', bytes: binary });
  const empty = store.stage({ name: 'empty', bytes: Buffer.alloc(0) });
  const oversizedText = store.stage({ name: 'long.txt', bytes: Buffer.alloc(512 * 1024 + 1, 'a') });
  assert.throws(() => store.stage({ name: 'too-large.raw', bytes: Buffer.alloc(5 * 1024 * 1024 + 1) }), /5 MB/);
  const ids = [svg, html, unknown, archive, deceptive, empty, oversizedText].map(file => file.id);
  const saved = await store.persist(ids);
  store.sent(ids);
  const reopened = createAttachmentStore(data);
  for (const file of saved) assert.equal(await reopened.preview({ id: file.id }), null);
  const result = await reopened.forProvider(saved);
  assert.equal(result.media.length, 0);
  assert.deepEqual(result.textFiles.map(file => file.file), ['art.svg', 'page.html', 'project.unusual', 'empty']);
  assert.equal(result.textFiles[0].content, script);
  assert.equal(result.textFiles.at(-1).content, '');
  assert.deepEqual(result.binaryFiles, [
    { name: 'asset.pack', mime: 'application/octet-stream', size: 4 },
    { name: 'binary.txt', mime: 'application/octet-stream', size: 4 },
    { name: 'long.txt', mime: 'application/octet-stream', size: 512 * 1024 + 1 },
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

test('selected excerpts validate UTF-8 size and persist as ordered text attachments', async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-selections-'));
  t.after(() => fs.rm(data, { recursive: true, force: true }));
  const store = createAttachmentStore(data);
  for (const text of [null, '   ', 'abc\0def']) {
    assert.throws(() => store.stageSelection({ text }), /Choose some text/);
  }
  assert.throws(() => store.stageSelection({ text: '🌲'.repeat(8193) }), /32 KB/);

  const excerpts = ['  Keep the indentation.\n', 'Use the earlier 🌲 example.'];
  const staged = excerpts.map(text => store.stageSelection({ text }));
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

test('context prioritizes current files, deduplicates history and finds shared fork references', () => {
  const attachment = id => ({ id, name: `${id}.png`, size: 5 * 1024 * 1024, mime: 'image/png' });
  const first = attachment('first'), second = attachment('second'), third = attachment('third'), fourth = attachment('fourth');
  const history = [{ attachments: [fourth, third] }, { attachments: [first, second] }];
  assert.deepEqual(collectAttachments([first], history), [{ ...first, current: true }, second, fourth]);
  const branch = { messages: [history[0]], agentChats: [{ messages: [history[1]] }] };
  assert.deepEqual([...referencedAttachments([branch])], ['fourth', 'third', 'first', 'second']);
});
