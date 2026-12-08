'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { archivedMediaLocation, collectTransferMedia, mediaDirectory, restoreTransferMedia } = require('./conversation-transfer-media');
const { createReplyMedia } = require('./reply-media');

const foreignReference = 'X:/Previous Device/Exports/capture.png';
const pdfReference = '/Volumes/Project/Reports/summary.pdf';
const png = Buffer.from('89504e470d0a1a0a', 'hex');

async function temp(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-transfer-media-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  return folder;
}

test('export gathers verified linked artifacts from current replies and saved message versions', async t => {
  const folder = await temp(t);
  const source = path.join(folder, 'capture.png');
  await fs.writeFile(source, png);
  const text = '![Capture](<' + foreignReference + '>)';
  const oldText = '[Report](<' + pdfReference + '>)';
  const cloudText = '[External](https://example.com/report.pdf) [File](.ssh/private.txt) [Missing](missing.mp4)';
  const chat = { id: 'one', messages: [{ id: 'user', role: 'user', text: '[User](ignored.png)' },
    { id: 'new-message', role: 'assistant', runId: 'new', text }, { id: 'cloud', role: 'assistant', text: cloudText }],
  runs: [{ id: 'new', agents: [{ id: 'lead', role: 'lead', text }, { id: 'review', role: 'reviewer', text: '[Private](review.png)' }] }],
  messageVersions: [{ editions: [{ history: {
    runs: [{ id: 'old', agents: [{ id: 'lead', role: 'lead', text: oldText }] }],
    messages: [{ id: 'old-message', runId: 'old', role: 'assistant', text: oldText }],
  } }] }] };
  const requests = [];
  const { files, missing } = await collectTransferMedia([chat], { async openFile(query) {
    requests.push(query);
    return query.reference === 'missing.mp4' ? null : { file: source, handle: await fs.open(source) };
  } });

  assert.equal(missing, 1);
  assert.deepEqual(requests.map(request => request.reference), [foreignReference, 'missing.mp4', pdfReference]);
  assert.deepEqual(files.map(file => [file.descriptor.messageId, file.descriptor.runId, file.descriptor.reference]), [
    ['new-message', 'new', foreignReference], [undefined, 'new', foreignReference],
    ['old-message', 'old', pdfReference], [undefined, 'old', pdfReference],
  ]);
});

test('restored media resolves from archived files while keeping the source text', async t => {
  const folder = await temp(t);
  const store = path.join(folder, mediaDirectory);
  await fs.mkdir(store);
  const text = '![Capture](<' + foreignReference + '>) [Report](<' + pdfReference + '>)';
  const chat = { id: 'chat', messages: [{ role: 'assistant', id: 'answer', text }], runs: [],
    transferMedia: [{ reference: 'ignored.png', filename: '../invalid.png' }] };
  const image = randomUUID() + '.png';
  const report = randomUUID() + '.pdf';
  await fs.writeFile(path.join(store, image), png);
  await fs.writeFile(path.join(store, report), 'Portable PDF');
  const context = { conversationId: chat.id, messageId: 'answer' };
  restoreTransferMedia([chat], [{ ...context, reference: foreignReference, filename: image },
    { ...context, reference: pdfReference, filename: report }]);

  assert.equal(chat.messages[0].text, text);
  assert.deepEqual(chat.transferMedia.map(item => item.filename), [image, report]);
  const replyMedia = createReplyMedia({ directory: turn => archivedMediaLocation(chat, turn, folder) });
  const preview = await replyMedia.resolve({ messageId: 'answer', reference: foreignReference });
  assert.equal(preview.mime, 'image/png');
  assert.equal(preview.name, 'capture.png');
  const response = await replyMedia.serve(new Request(preview.url));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  const file = await replyMedia.openPhoneFile({ messageId: 'answer', reference: pdfReference });
  try { assert.equal(await file.handle.readFile('utf8'), 'Portable PDF'); }
  finally { await file.handle.close(); }
  assert.equal(await replyMedia.resolve({ messageId: 'unrelated', reference: foreignReference }), null);
  const reexport = await collectTransferMedia([chat], { openFile: replyMedia.openPhoneFile });
  assert.equal(reexport.missing, 0);
  assert.deepEqual(reexport.files.map(item => path.basename(item.sourcePath)), [image, report]);
  assert.deepEqual(reexport.files.map(item => item.descriptor.filename), ['capture.png', 'summary.pdf']);
});

test('ZIP media bindings reject changed extensions, unsafe filenames and unrelated references', () => {
  const chat = { id: 'chat', messages: [{ role: 'assistant', id: 'answer', text: '[Photo](photo.png)' }], runs: [] };
  const source = { conversationId: chat.id, messageId: 'answer', reference: 'photo.png', filename: randomUUID() + '.png' };
  for (const descriptor of [
    { ...source, filename: '../outside.png' }, { ...source, filename: randomUUID() + '.pdf' },
  ]) assert.throws(() => restoreTransferMedia([chat], [descriptor]), /invalid linked file/);
  assert.throws(() => restoreTransferMedia([chat], [{ ...source, reference: 'other.png' }]), /outside its conversation/);
  assert.throws(() => restoreTransferMedia([chat], [{ ...source, runId: 'other-run', agentId: 'lead' }]), /outside its conversation/);
  assert.throws(() => restoreTransferMedia([chat], [source, source]), /repeats a linked file/);
  assert.equal(chat.transferMedia, undefined);
});
