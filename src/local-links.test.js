'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { openLocalLink, windowsLocalPath } = require('./local-links');

test('Windows Markdown paths support spaces, drive roots, and local file URLs', () => {
  const expected = String.raw`E:\Unreal Projects\Cinematic (v001)\shot.txt`;
  for (const reference of [
    expected,
    '/E:/Unreal Projects/Cinematic (v001)/shot.txt',
    '/E:/Unreal Projects/Cinematic (v001)/shot.txt:42:8',
    '/E:/Unreal Projects/Cinematic (v001)/shot.txt#L42-L50',
    'file:///E:/Unreal%20Projects/Cinematic%20(v001)/shot.txt#L42C8',
    'file:///E:/Unreal%20Projects/Cinematic%20(v001)/shot.txt',
    'file://localhost/E:/Unreal%20Projects/Cinematic%20(v001)/shot.txt',
  ]) {
    assert.equal(windowsLocalPath(reference), expected);
  }
  assert.equal(windowsLocalPath('E:/'), 'E:\\');
  for (const reference of [
    '', 'E:relative.txt', '../clip.mp4', 'https://example.invalid/clip.mp4',
    String.raw`\\server\share\clip.mp4`, String.raw`\\?\E:\clip.mp4`,
    'file://server/E:/clip.mp4', 'E:/clip.mp4:stream', 'E:/NUL.mp4',
    'file:///E:/clip%00.mp4', 'file:///E:/clip%2F.mp4', 'file:///E:/clip.mp4#part',
  ]) {
    assert.equal(windowsLocalPath(reference), null, reference);
  }
});

test('local links open directories and select files in Explorer', { skip: process.platform !== 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-local-link-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'render folder.zip');
  const file = path.join(directory, 'capture.exe');
  const literalPercent = path.join(root, 'render%20folder.zip');
  await fs.mkdir(directory);
  await fs.mkdir(literalPercent);
  await fs.writeFile(file, '');
  const opened = [];
  const revealed = [];
  const shell = {
    async openPath(value) {
      opened.push(value);
      return '';
    },
    showItemInFolder(value) {
      revealed.push(value);
    },
  };
  const slashDirectory = directory.replaceAll('\\', '/');
  const encodedDirectory = slashDirectory.replaceAll(' ', '%20');
  await openLocalLink(slashDirectory, shell);
  await openLocalLink(pathToFileURL(file).href, shell);
  await openLocalLink(encodedDirectory, shell);
  await openLocalLink(encodedDirectory + '/capture.exe', shell);
  await openLocalLink(encodedDirectory + '/capture.exe:20', shell);
  await assert.rejects(openLocalLink('src/missing.js:35', shell), /chat’s workspace/);
  await assert.rejects(openLocalLink(path.join(root, 'missing'), shell), /could not be found/);
  await assert.rejects(openLocalLink('E:/clip.exe:stream', shell), /absolute Windows drive path/);

  assert.deepEqual(opened, [
    (await fs.realpath(directory)) + '\\',
    (await fs.realpath(literalPercent)) + '\\',
  ]);
  assert.deepEqual(revealed, Array(3).fill(await fs.realpath(file)));
});
