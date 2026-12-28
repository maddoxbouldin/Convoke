'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { withYouTube, prepareMedia } = require('./youtube');
const { screenshotResult } = require('./screenshot-result');
const { mediaBinaries } = require('./media-binaries');
const id = 'AbC-1234_xY';
const url = 'https://www.youtube.com/watch?v=' + id;
const name = 'download_youtube';

async function workspace(t) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-video-test-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  return cwd;
}

test('YouTube validates before approval and never provisions on denial or cancellation', async t => {
  const cwd = await workspace(t);
  const approvals = [];
  const original = { tools: [{ name: 'other' }], execute: () => 'ok' };
  assert.equal(withYouTube(original, { cwd, accessMode: 'ask' }), original);
  const tools = withYouTube(original, { cwd, accessMode: 'ask', binaries: () => assert.fail(),
    approveAction: action => { approvals.push(action); return false; } });
  assert.equal(await tools.execute('other', {}), 'ok');
  for (const bad of ['https://youtube.com.evil.com/watch?v=' + id, 'https://user@youtu.be/' + id,
    'file:///test', 'https://youtube.com/playlist?list=1', url + ';echo', 'https://youtu.be/short']) {
    await assert.rejects(tools.execute(name, { url: bad, format: 'mp3' }), /one video/);
  }
  await assert.rejects(tools.execute(name, { url, format: 'mp4', path: '../bad' }), /only url/);
  await assert.rejects(tools.execute(name, { url, format: 'mp3' }, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(approvals.length, 0);
  for (const raw of [url + '&list=123', 'https://youtu.be/' + id + '?t=42', 'https://m.youtube.com/shorts/' + id]) {
    await assert.rejects(tools.execute(name, { url: raw, format: 'mp3' }), /declined/);
    assert.equal(approvals.at(-1).details.split('\n')[0], url);
  }
});

test('YouTube stages isolated outputs, returns typed video frames and converts audio without overwriting', async t => {
  const cwd = await workspace(t);
  const dirs = [], events = [];
  const tools = withYouTube(null, { cwd, accessMode: 'full', preview: true, onEvent: e => events.push(e),
    binaries: async () => ({ ytdlp: 'yt', ffmpeg: 'ff' }),
    prepare: (bin, input, dir, signal) => prepareMedia(bin, input, dir, signal, async (program, args) => {
      if (program === 'yt') {
        dirs.push(dir);
        assert.deepEqual(args.slice(-2), ['--', url]);
        for (const arg of ['--ignore-config', '--no-playlist', '--no-plugin-dirs']) assert.ok(args.includes(arg));
        const ext = input.format === 'mp3' ? 'm4a' : 'mp4';
        await fs.writeFile(path.join(dir, 'source.' + ext), 'sample');
        assert.ok(args[args.indexOf('--print') + 1].includes('license'));
        return { stdout: JSON.stringify({ id, ext, duration: 40, title: '../unsafe',
          license: input.format === 'mp3' ? 'Creative Commons Attribution' : undefined }) };
      }
      assert.equal(program, 'ff');
      await fs.writeFile(path.join(dir, args.at(-1)), 'converted');
      return { stderr: 'mean_volume: -20 dB' };
    }) });
  const image = screenshotResult(name, await tools.execute(name, { url, format: 'mp4' }));
  assert.equal(image.mime, 'image/jpeg');
  const mp4 = JSON.parse(image.text);
  assert.equal(mp4.license, 'Unavailable');
  assert.equal(path.dirname(mp4.path), cwd);
  assert.equal(await fs.readFile(mp4.path, 'utf8'), 'sample');
  const audio = await Promise.all([1, 2].map(async () => JSON.parse(await tools.execute(name, { url, format: 'mp3' }))));
  assert.notEqual(audio[0].path, audio[1].path);
  assert.equal(audio[0].license, 'Creative Commons Attribution');
  assert.equal(audio[0].meanVolumeDb, -20);
  assert.equal(await fs.readFile(audio[1].path, 'utf8'), 'converted');
  assert.equal(events.filter(e => e.status === 'succeeded').length, 3);
  for (const dir of dirs) await assert.rejects(fs.stat(dir), { code: 'ENOENT' });
});

test('YouTube rejects altered helper binaries and cleans up aborted downloads', async t => {
  const cwd = await workspace(t);
  t.mock.method(global, 'fetch', async () => new Response('wrong binary'));
  await assert.rejects(mediaBinaries(cwd, new AbortController().signal), /verification failed/);
  const controller = new AbortController();
  let temp;
  const tools = withYouTube(null, { cwd, accessMode: 'full', signal: controller.signal, binaries: () => ({}),
    async prepare(_, input, dir) {
      temp = dir;
      await fs.writeFile(path.join(dir, 'partial'), 'unfinished');
      controller.abort();
      return {};
    } });
  await assert.rejects(tools.execute(name, { url, format: 'mp4' }), { name: 'AbortError' });
  await assert.rejects(fs.stat(temp), { code: 'ENOENT' });
});
