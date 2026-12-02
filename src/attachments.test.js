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
  assert.throws(() => store.stage({ name: 'unsafe.svg', bytes: Buffer.from('<svg></svg>') }), /supported text file/);
  assert.throws(() => store.stage({ name: 'binary.txt', bytes: new Uint8Array([1, 0, 1]) }), /UTF-8/);
  await assert.rejects(store.persist([image.id, image.id]), /eight files/);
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

test('context prioritizes current files, deduplicates history and finds shared fork references', () => {
  const attachment = id => ({ id, name: `${id}.png`, size: 5 * 1024 * 1024, mime: 'image/png' });
  const first = attachment('first'), second = attachment('second'), third = attachment('third'), fourth = attachment('fourth');
  const history = [{ attachments: [fourth, third] }, { attachments: [first, second] }];
  assert.deepEqual(collectAttachments([first], history), [{ ...first, current: true }, second, fourth]);
  const branch = { messages: [history[0]], agentChats: [{ messages: [history[1]] }] };
  assert.deepEqual([...referencedAttachments([branch])], ['fourth', 'third', 'first', 'second']);
});
