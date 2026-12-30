'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createImageActions, fileName } = require('./image-actions');
const { createReplyMedia } = require('./reply-media');
const { createSessionStore } = require('./session-store');
const { createWorkspace } = require('./workspace');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAH2+W6QAAAABJRU5ErkJggg==', 'base64');

test('suggested file names are plain and match the picture type', () => {
  assert.equal(fileName('..\\..\\shot.png', 'image/png'), 'shot.png');
  assert.equal(fileName('photo.jpeg', 'image/jpeg'), 'photo.jpeg');
  assert.equal(fileName('wrong.png', 'image/webp'), 'wrong.webp');
  assert.equal(fileName('con', 'image/png'), '_con.png');
  assert.equal(fileName('', 'image/gif'), 'Picture.gif');
});

test('copy, save, reveal and drag work only from an address the window can show', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-image-actions-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = await fs.realpath(directory).then(root => path.join(root, 'r2.png'));
  await fs.writeFile(file, png);
  const media = createReplyMedia({ directory: () => null,
    viewedLocation: () => ({ root: path.dirname(file), requested: 'r2.png' }),
    openAttachment: async () => ({ handle: await fs.open(file, 'r'), size: png.length, mime: 'image/png' }) });
  const { url } = await media.resolve({ viewed: true, runId: 'run', reference: file });
  const popups = [], copied = [], shown = [], drags = [];
  const saved = path.join(directory, 'copy.png');
  const actions = createImageActions({ media, temporary: directory,
    Menu: { buildFromTemplate: template => ({ popup: () => popups.push(template) }) },
    dialog: { showSaveDialog: async () => ({ filePath: saved }), showErrorBox: assert.fail },
    shell: { showItemInFolder: target => shown.push(target) },
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    fileIcon: async () => 'file icon' });
  const owner = { webContents: { copyImageAt: (x, y) => copied.push([x, y]), startDrag: item => drags.push(item) } };
  const settle = async count => {
    for (let tries = 0; popups.length < count && tries < 500; tries++) await new Promise(resolve => setTimeout(resolve, 10));
  };

  assert.equal(actions.menu(owner, { mediaType: 'none' }), false);
  assert.equal(actions.menu(owner, { mediaType: 'image', srcURL: 'file:///C:/private.png' }), false);
  assert.equal(actions.menu(owner, { mediaType: 'image', srcURL: url, x: 3, y: 4 }), true);
  await settle(1);
  const [copy, save, reveal] = popups[0];
  copy.click();
  assert.deepEqual(copied, [[3, 4]]);
  reveal.click();
  assert.deepEqual(shown, [file]);
  await save.click();
  assert.deepEqual(await fs.readFile(saved), png);

  assert.equal(await actions.drag(owner, { url }), true);
  assert.deepEqual(drags.pop(), { file, icon: 'file icon' });
  for (const refused of [file, 'file:///' + file, 'convoke-media://file/unknown', undefined]) {
    assert.equal(await actions.drag(owner, { url: refused }), false);
  }
  assert.equal(drags.length, 0);

  // An attachment leaves private storage as a named copy, with no folder to open.
  const attachment = 'convoke-media://attachment/00000000-0000-0000-0000-000000000000';
  assert.equal(await actions.drag(owner, { url: attachment, name: '../pasted' }), true);
  assert.equal(path.basename(drags[0].file), 'pasted.png');
  assert.deepEqual(await fs.readFile(drags[0].file), png);
  actions.menu(owner, { mediaType: 'image', srcURL: attachment });
  await settle(2);
  assert.deepEqual(popups[1].map(item => item.label), ['Copy image', 'Save image as…']);
});

test('a viewed picture is allowed only from the exact path that agent read in that turn', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-viewed-')));
  const data = path.join(directory, 'data');
  const [seen, other, listed] = ['r2 #1%20.png', 'other.png', 'listed.png'].map(name => path.join(directory, name));
  for (const file of [seen, other, listed]) await fs.writeFile(file, png);
  const run = { id: 'run', status: 'completed', agents: [{ id: 'lead', role: 'lead' }, { id: 'worker', role: 'worker' }],
    events: [{ type: 'workspace_file', tool: 'Read', agentId: 'lead', path: seen },
      { type: 'workspace_file', tool: 'list_directory', agentId: 'lead', path: listed }] };
  await fs.mkdir(data);
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createSessionStore(data);
  const saved = store.load();
  saved.conversations.push({ id: 'chat', messages: [], runs: [run] });
  const workspace = createWorkspace({ store, dataDir: data, savedState: saved });
  const media = createReplyMedia({ directory: workspace.replyMediaDirectory, viewedLocation: workspace.viewedImageLocation });
  const ask = query => media.resolve({ viewed: true, runId: 'run', agentId: 'lead', reference: seen, ...query });

  const shown = await ask();
  assert.equal(shown.name, 'r2 #1%20.png');
  assert.equal((await media.serve(new Request(shown.url))).status, 200);
  assert.equal(await ask({ reference: other }), null);
  assert.equal(await ask({ reference: listed }), null);
  assert.equal(await ask({ agentId: 'worker' }), null);
  assert.equal(await ask({ runId: 'missing' }), null);
  assert.equal(await ask({ reference: path.basename(seen) }), null);
  // Without the viewed flag the ordinary reply rules still refuse it.
  assert.equal(await media.resolve({ id: 'chat', runId: 'run', agentId: 'lead', reference: seen }), null);
});
