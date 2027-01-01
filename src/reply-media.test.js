'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { createReplyMedia, containsReplyMediaReference } = require('./reply-media');
const { createSessionStore } = require('./session-store');
const { createWorkspace } = require('./workspace');

function rendererFixture(resolveMedia) {
  function element(tag) {
    const listeners = {};
    const attributes = {};
    const node = {
      tagName: tag.toUpperCase(), children: [], dataset: {}, className: '', textContent: '', height: 100,
      classList: {
        add(value) { node.className += ' ' + value; },
        remove(value) { node.className = node.className.split(' ').filter(token => token !== value).join(' '); },
        contains(value) { return node.className.split(/\s+/).includes(value); },
      },
      get firstElementChild() { return this.children[0]; },
      get nextElementSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1]; },
      get isConnected() { return this === scroller || Boolean(this.parentNode?.isConnected); },
      setAttribute(key, value) { attributes[key] = value; },
      getAttribute(key) { return attributes[key]; },
      addEventListener(type, listener) { listeners[type] = listener; },
      dispatch(type) { listeners[type]?.(); },
      append(...nodes) { for (const child of nodes) this.insertBefore(child, null); },
      prepend(...nodes) { for (const child of nodes) this.insertBefore(child, this.firstElementChild); },
      insertBefore(child, cursor) {
        child.remove();
        const index = cursor ? this.children.indexOf(cursor) : this.children.length;
        this.children.splice(index, 0, child);
        child.parentNode = this;
      },
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
        this.parentNode = null;
      },
      moveBefore(node, cursor) { this.insertBefore(node, cursor); },
      matches(selector) {
        return selector.split(', ').some(part => part.slice(1).split('.')
          .every(name => this.className.split(/\s+/).includes(name)));
      },
      closest(selector) { return this.matches(selector) ? this : this.parentNode?.closest(selector); },
      querySelectorAll(selector) {
        return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
      },
      getBoundingClientRect() {
        if (this === scroller) return { top: 0, bottom: scroller.clientHeight };
        const top = transcript.children.slice(0, transcript.children.indexOf(this))
          .reduce((sum, row) => sum + row.height, 0) - scroller.scrollTop;
        return { top, bottom: top + this.height };
      },
    };
    return node;
  }

  const scroller = element('div');
  const transcript = element('div');
  transcript.className = 'conversation-inner';
  scroller.append(transcript);
  let scrollTop = 0;
  scroller.clientHeight = 100;
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => transcript.children.reduce((sum, row) => sum + row.height, 0) },
    scrollTop: { get: () => scrollTop, set: value => { scrollTop = Math.max(0, Math.min(value, scroller.scrollHeight - 100)); } },
  });
  const opened = [];
  const window = { convoke: { replyMedia: resolveMedia }, convokeImageViewer: { open: value => opened.push(value) } };
  const document = { createElement: element };
  const markdown = {
    fileTarget: require('./renderer/markdown').fileTarget,
    imagePathMarkup: source => source,
    localLink: (_reference, label) => Object.assign(element('button'), { textContent: label }),
    render(source, _openExternal, _depth, preview) {
      const node = element('div');
      for (const [, label, reference] of source.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)) node.append(preview(reference, label));
      return node;
    },
  };
  let resize;
  class ResizeObserver {
    constructor(callback) { resize = () => callback([], this); }
    observe() {}
    disconnect() {}
  }
  const context = vm.createContext({ window, document, markdown, ResizeObserver, setTimeout });
  for (const file of ['reply-media', 'transcript-pagination']) {
    vm.runInContext(readFileSync(require.resolve('./renderer/' + file), 'utf8'), context);
  }
  const pager = window.convokeTranscriptPagination.create(scroller, () => false, () => 0);

  function row(messageId, source, id = 'chat') {
    const article = element('article');
    article.className = 'message assistant';
    article.dataset.messageId = messageId;
    if (source) article.append(window.convokeReplyMedia.format(source, null, { id, runId: 'run', agentId: 'lead', messageId }));
    return article;
  }
  return { scroller, transcript, pager, opened, row, resize: () => resize() };
}

test('redrawing a turn with several replies keeps the reader on the same one', () => {
  for (const keyed of [true, false]) {
    const f = rendererFixture(async () => null);
    // A sub-agent's reports all belong to the turn that dispatched it.
    const draw = () => [1, 2, 3, 4, 5].map(number => {
      const row = f.row('');
      row.dataset.messageId = undefined;
      row.dataset.runId = 'run';
      if (keyed) row.dataset.rowKey = 'report' + number;
      return row;
    });
    f.pager.replace(f.transcript, draw(), { forceBottom: true });
    f.scroller.scrollTop = 250;
    const rows = draw();
    f.pager.replace(f.transcript, rows);
    assert.equal(f.scroller.scrollTop, 250);
    // Drawing can move a kept part out of the old rows before they are replaced.
    const view = f.pager.hold(f.transcript);
    const next = draw();
    for (const row of f.transcript.children) row.height = 67;
    f.pager.replace(f.transcript, next, { view });
    assert.equal(f.scroller.scrollTop, 250);
    // Earlier replies growing moves the view with the one being read.
    const grown = draw();
    grown[0].height = 160;
    f.pager.replace(f.transcript, grown);
    assert.equal(f.scroller.scrollTop, 310);
  }
});

test('a link that wrote spaces for a file\u2019s hyphens still finds the one file it means', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-reply-names-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  await fs.mkdir(path.join(directory, 'Gallery'));
  for (const name of ['10-Snowfall-charge.png', 'two-words.png', 'two_words.png']) {
    await fs.writeFile(path.join(directory, 'Gallery', name), png);
  }
  const media = createReplyMedia({ directory: () => directory });
  const preview = await media.resolve({ reference: 'Gallery/10-Snowfall%20charge.png' });
  assert.equal(preview.mime, 'image/png');
  assert.equal(path.basename((await media.item(preview.url)).file), '10-Snowfall-charge.png');
  assert.equal(path.basename(await media.desktopItem({ reference: 'Gallery/10-snowfall%20charge.png' })), '10-Snowfall-charge.png');
  // Two files could be meant, so neither is guessed. The phone gets exact names only.
  assert.equal(await media.resolve({ reference: 'Gallery/two%20words.png' }), null);
  assert.equal(await media.resolve({ reference: 'Gallery/missing.png' }), null);
  await assert.rejects(media.openPhoneFile({ reference: 'Gallery/10-Snowfall%20charge.png' }), { code: 'ENOENT' });
});

test('sending follows late layout changes until the reader scrolls up or switches chats', () => {
  const { scroller, transcript, pager, row, resize } = rendererFixture();
  const messages = [row('first'), row('second'), row('sent')];
  pager.replace(transcript, messages);
  scroller.scrollTop = 10;
  pager.jumpToBottom();
  assert.equal(scroller.scrollTop, 200);
  messages[2].height += 46;
  resize();
  assert.equal(scroller.scrollTop, 246);
  const response = row('response');
  pager.replace(transcript, [...messages, response]);
  assert.equal(scroller.scrollTop, 346);
  scroller.scrollTop = 180;
  scroller.dispatch('scroll');
  response.height += 20;
  resize();
  assert.equal(scroller.scrollTop, 180);
  pager.jumpToBottom();
  assert.equal(scroller.scrollTop, 366);
  pager.cancel();
  scroller.scrollTop = 12;
  resize();
  assert.equal(scroller.scrollTop, 12);
});

test('streaming transcript updates share pending requests and move loaded screenshots into the new gallery', async () => {
  const outputs = new Map();
  const requests = [];
  const { transcript, pager, opened, row } = rendererFixture(({ id, reference }) => {
    requests.push([id, reference]);
    if (!outputs.has(reference)) outputs.set(reference, Promise.withResolvers());
    return outputs.get(reference).promise;
  });
  const source = '[Daytime town](docs/v2/lead/town.jpg) · [Nighttime town](docs/v2/lead/night.jpg)';
  pager.replace(transcript, [row('answer', source)]);
  const second = row('answer', 'Screenshots ' + source);
  pager.replace(transcript, [second]);
  await new Promise(setImmediate);
  assert.deepEqual(requests, [['chat', 'docs/v2/lead/town.jpg'], ['chat', 'docs/v2/lead/night.jpg']]);
  for (const [name, output] of outputs) output.resolve({ name, url: 'convoke-media://file/' + path.basename(name) });
  await new Promise(setImmediate);

  const tiles = second.querySelectorAll('.reply-media-preview');
  assert.equal(tiles.length, 2);
  const third = row('answer', 'Updated [Daytime](docs/v2/lead/town.jpg) · [Nighttime](docs/v2/lead/night.jpg)');
  pager.replace(transcript, [third]);
  assert.deepEqual(third.querySelectorAll('.reply-media-preview'), tiles);
  assert.equal(tiles[0].getAttribute('aria-label'), 'View Daytime');
  tiles[1].parentNode.dispatch('click');
  assert.equal(opened[0].imageIndex, 1);
  assert.equal(await opened[0].groups[0].images[1].load(), 'convoke-media://file/night.jpg');
  assert.equal(opened[0].restoreFocus(), tiles[1]);
  assert.equal(requests.length, 2);

  const unrelated = row('answer', source, 'different-chat');
  pager.replace(transcript, [unrelated]);
  await new Promise(setImmediate);
  assert.notEqual(unrelated.querySelectorAll('.reply-media-preview')[0], tiles[0]);
  assert.deepEqual(requests.slice(2), [['different-chat', 'docs/v2/lead/town.jpg'], ['different-chat', 'docs/v2/lead/night.jpg']]);
});

test('a new stream update preserves the viewed row and follows only at the end', () => {
  const { scroller, transcript, pager, row } = rendererFixture(assert.fail);
  const older = row('older');
  const displayed = row('displayed');
  const latest = row('latest');
  pager.replace(transcript, [older, displayed, latest]);
  assert.equal(scroller.scrollTop, 200);
  scroller.scrollTop = 160;
  const taller = row('older');
  taller.height = 150;
  const replacement = row('displayed');
  pager.replace(transcript, [taller, replacement, latest]);
  assert.equal(scroller.scrollTop, 210);
  assert.equal(replacement.getBoundingClientRect().top, -60);

  scroller.scrollTop = scroller.scrollHeight;
  pager.replace(transcript, [taller, replacement, latest, row('next')]);
  assert.equal(scroller.scrollTop, 350);
});

test('an expired preview URL is refreshed after its thumbnail moves to a newer row', async () => {
  let requests = 0;
  const { transcript, pager, row } = rendererFixture(() => ({
    name: 'Daytime town',
    url: 'convoke-media://file/' + ++requests,
  }));
  const source = '[Daytime town](docs/v2/lead/town.jpg)';
  pager.replace(transcript, [row('answer', source)]);
  await new Promise(setImmediate);
  const prior = transcript.querySelectorAll('.reply-media-preview')[0].firstElementChild;
  const replacement = row('answer', source);
  pager.replace(transcript, [replacement]);
  prior.dispatch('error');
  await new Promise(setImmediate);
  assert.equal(requests, 2);
  const refreshed = replacement.querySelectorAll('.reply-media-preview')[0].firstElementChild;
  assert.equal(refreshed.src, 'convoke-media://file/2');

  refreshed.dispatch('error');
  await new Promise(setImmediate);
  assert.equal(requests, 2);
  assert.equal(replacement.querySelectorAll('.reply-media-unavailable').length, 1);
  replacement.querySelectorAll('.reply-media-retry')[0].dispatch('click');
  await new Promise(setImmediate);
  assert.equal(requests, 3);
  assert.equal(replacement.querySelectorAll('.reply-media-unavailable').length, 0);
  assert.equal(replacement.querySelectorAll('.reply-media-preview')[0].firstElementChild.src, 'convoke-media://file/3');
});

test('a missing preview is retried once without a transcript rerender', async () => {
  let requests = 0;
  const { transcript, pager, row } = rendererFixture(() => ++requests === 1 ? null : {
    name: 'test.png', url: 'convoke-media://file/ready',
  });
  pager.replace(transcript, [row('answer', '[test](test.png)')]);
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(requests, 2);
  assert.equal(transcript.querySelectorAll('.reply-media-preview')[0].firstElementChild.src, 'convoke-media://file/ready');
});

async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-reply-media-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('reply media recognizes the exact assistant Markdown reference including escaped Codex paths', () => {
  const reference = 'E:/Unreal Projects/Wendigo/Saved/Screenshots/tower-review.jpg';
  const normal = `![Tower review](<${reference}>)`;
  const escaped = String.raw`![Tower review]\(\<${reference.replace('.jpg', '\\.jpg')}>\)`;
  for (const text of [normal, escaped, `> **${normal}**`]) assert.equal(containsReplyMediaReference(text, reference), true);
  for (const text of [reference, '`' + normal + '`', '```md\n' + escaped + '\n```', `![Tower review](<${reference}.webp>)`]) {
    assert.equal(containsReplyMediaReference(text, reference), false);
  }
});

test('Claude image paths are recognized without treating code examples or network locations as previews', () => {
  const { imagePathMarkup, visitReferences } = require('./renderer/markdown');
  const windows = 'C:\\Game Art\\Shots\\map (1).PNG';
  const preview = 'shots/hero_01.webp';
  const references = text => {
    const items = [];
    visitReferences(imagePathMarkup(text), item => { items.push(item); });
    return items;
  };
  assert.deepEqual(references('Review ' + windows + '?'), [windows]);
  assert.deepEqual(references('See `' + windows + '` and **' + preview + '**?'), [windows, preview]);
  assert.deepEqual(references('Look at "gallery/Front view.jpeg" or /Users/me/view.gif.'), ['gallery/Front view.jpeg', '/Users/me/view.gif']);
  assert.deepEqual(references('![Preview](<' + windows + '>) or [map](' + preview + ')'), [windows, preview]);
  assert.deepEqual(references('![A](' + windows + ') [B](docs/Model (rev (2)).png)'), [windows, 'docs/Model (rev (2)).png']);
  for (const example of ['`[Example](shot.png)`', '```js\nconst path = "demo.png"\n```', 'https://example.org/demo.png',
    'data:image/png,shot.png', '\\\\server\\share\\shot.png', '../outside.png', 'foo.png.txt', '`report.pdf`']) {
    assert.deepEqual(references(example), [], example);
  }
});

test('question previews use the actual asking agent and the current or recorded question, with workspace checks', async t => {
  const dataDir = await temporaryDirectory(t);
  const folder = path.join(dataDir, 'project');
  const worker = path.join(dataDir, 'checkout');
  const reference = 'map preview.png';
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  await fs.mkdir(folder);
  await fs.mkdir(worker);
  await fs.writeFile(path.join(worker, reference), png);
  await fs.writeFile(path.join(worker, 'unrelated.png'), png);
  await fs.writeFile(path.join(dataDir, 'outside.png'), png);
  const store = createSessionStore(dataDir);
  const saved = store.load();
  saved.projects.push({ id: 'project', folder });
  const question = { id: 'q', agentId: 'lead', askedByAgentId: 'artist', prompt: 'Does `map preview.png` look good?' };
  const run = { id: 'run', agents: [{ id: 'lead', role: 'lead' }, { id: 'artist', role: 'worker' }],
    events: [{ type: 'provider_call_started', agentId: 'artist', cwd: worker }] };
  saved.conversations.push({ id: 'chat', projectId: 'project', messages: [], runs: [run] });
  const workspace = createWorkspace({ store, dataDir, savedState: saved });
  const media = createReplyMedia({ directory: workspace.replyMediaDirectory });
  const scope = { id: 'chat', runId: run.id, agentId: 'artist', reference };
  assert.equal(await media.resolve(scope), null);
  run.pendingQuestion = question;
  const item = await media.resolve(scope);
  assert.equal(item.mime, 'image/png');
  assert.deepEqual(Buffer.from(await (await media.serve(new Request(item.url))).arrayBuffer()), png);
  assert.equal(await media.resolve({ ...scope, agentId: 'lead' }), null);
  assert.equal(await media.resolve({ ...scope, runId: 'different' }), null);
  assert.equal(await media.resolve({ ...scope, reference: 'unrelated.png' }), null);
  run.pendingQuestion = { ...question, prompt: '![outside](../outside.png)' };
  assert.equal(await media.resolve({ ...scope, reference: '../outside.png' }), null);
  delete run.pendingQuestion;
  assert.equal(await media.resolve(scope), null);
  run.events.push({ type: 'user_question', agentId: 'lead', question });
  assert.equal((await media.resolve(scope)).mime, 'image/png');
  await workspace.close();
});

test('progress previews require an exact public commentary link in the requested agent and section', async t => {
  const dataDir = await temporaryDirectory(t);
  const project = path.join(dataDir, 'project');
  const reference = 'WreckHunters/GarageOwner/GarageOwner.png';
  const file = path.join(project, reference);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, Buffer.from('89504e470d0a1a0a', 'hex'));
  const store = createSessionStore(dataDir);
  const saved = store.load();
  const events = [];
  saved.projects.push({ id: 'project', folder: project });
  saved.conversations.push({ id: 'chat', projectId: 'project', messages: [], runs: [{
    id: 'run', agents: [{ id: 'lead', role: 'lead', text: 'Done' }, { id: 'worker', role: 'worker' }], events,
  }] });
  const workspace = createWorkspace({ store, dataDir, savedState: saved });
  const media = createReplyMedia({ directory: workspace.replyMediaDirectory });
  const scope = { id: 'chat', runId: 'run', agentId: 'lead', reference };
  const first = { type: 'assistant_commentary_delta', agentId: 'lead', callId: 'call', sectionId: 'first',
    text: '[Here’s the garage marker preview](' };
  const last = { ...first, text: reference + ').' };
  const text = first.text + last.text;
  events.push({ ...first, type: 'reasoning_delta', text }, { ...first, phase: 'planning', text },
    { ...first, phase: 'review', text }, first, { ...last, sectionId: 'other' }, { ...last, callId: 'other' });
  assert.equal(await media.resolve(scope), null);
  events.push(last);
  assert.equal((await media.resolve(scope))?.mime, 'image/png');
  assert.equal(await media.resolve({ ...scope, agentId: 'worker' }), null);
  events.push({ ...first, type: 'assistant_commentary', text: 'Corrected update' });
  assert.equal(await media.resolve(scope), null);
  events.push({ ...first, type: 'text_delta' }, { type: 'command_activity', agentId: 'lead' }, { ...last, type: 'text_delta' });
  assert.equal(await media.resolve(scope), null);
  events.push({ ...first, type: 'text_delta', sectionId: 'live' }, { ...last, type: 'text_delta', sectionId: 'live' });
  assert.equal((await media.resolve(scope))?.mime, 'image/png');
  assert.equal(await media.resolve({ ...scope, agentId: 'worker' }), null);
});

test('reply media is restricted to the recorded run and agent workspace', async t => {
  const dataDir = await temporaryDirectory(t);
  const project = path.join(dataDir, 'project');
  const checkout = path.join(dataDir, 'worker-checkout');
  const outside = path.join(dataDir, 'outside');
  await Promise.all([project, checkout, outside].map(folder => fs.mkdir(folder)));
  const filename = 'diagram 1.png';
  const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');
  const projectImage = Buffer.concat([pngHeader, Buffer.from('project')]);
  const workerImage = Buffer.concat([pngHeader, Buffer.from('worker')]);
  const outsideImage = path.join(outside, filename);
  const restricted = [outsideImage, '../outside/' + filename, 'linked/' + filename, 'misleading.png', 'unsupported.svg',
    'https://example.invalid/diagram.png', 'data:image/png;base64,AA', 'diagram%ZZ.png', 'diagram%00.png'];
  const workerReference = pathToFileURL(path.join(checkout, filename)).href;
  const reply = references => references.map(reference => `![Diagram](<${reference}>)`).join('\n');
  await Promise.all([
    fs.writeFile(path.join(project, filename), projectImage),
    fs.writeFile(path.join(checkout, filename), workerImage),
    fs.writeFile(outsideImage, pngHeader),
    fs.writeFile(path.join(project, 'unreferenced.png'), pngHeader),
    fs.writeFile(path.join(project, 'misleading.png'), 'not image bytes'),
    fs.writeFile(path.join(project, 'unsupported.svg'), '<svg/>'),
    fs.symlink(outside, path.join(project, 'linked'), process.platform === 'win32' ? 'junction' : 'dir'),
  ]);
  const store = createSessionStore(dataDir);
  const saved = store.load();
  saved.projects.push({ id: 'project', folder: project });
  saved.conversations.push({ id: 'chat', projectId: 'project', messages: [], runs: [{
    id: 'run', status: 'completed', agents: [
      { id: 'lead', role: 'lead', text: reply(['diagram%201.png', ...restricted]) },
      { id: 'worker', role: 'worker', text: reply([workerReference]) },
      { id: 'reviewer', role: 'reviewer', text: reply(['diagram%201.png']) },
    ],
    events: [{ type: 'provider_call_started', phase: 'worker', agentId: 'worker', cwd: checkout }],
  }] });
  store.save(saved);
  const workspace = createWorkspace({ store, dataDir });
  const media = createReplyMedia({ directory: workspace.replyMediaDirectory });
  const scope = { id: 'chat', runId: 'run', agentId: 'lead' };
  const lead = await media.resolve({ ...scope, reference: 'diagram%201.png' });
  const worker = await media.resolve({ ...scope, agentId: 'worker', reference: workerReference });
  assert.equal(lead.mime, 'image/png');
  assert.equal(lead.name, filename);
  assert.match(lead.url, /^convoke-media:\/\/file\/[\da-f-]{36}$/);
  assert.deepEqual(Buffer.from(await (await media.serve(new Request(lead.url))).arrayBuffer()), projectImage);
  assert.deepEqual(Buffer.from(await (await media.serve(new Request(worker.url))).arrayBuffer()), workerImage);

  for (const reference of [...restricted, 'unreferenced.png']) {
    assert.equal(await media.resolve({ ...scope, reference }), null, reference);
  }
  assert.equal(await media.resolve({ ...scope, agentId: 'worker', reference: 'diagram%201.png' }), null);
  for (const override of [{ id: 'another-chat' }, { runId: 'another-run' }, { agentId: 'unknown' }, { agentId: 'reviewer' }]) {
    assert.equal(await media.resolve({ ...scope, reference: 'diagram%201.png', ...override }), null);
  }
  await fs.writeFile(path.join(project, filename), 'replacement with invalid image bytes');
  assert.equal((await media.serve(new Request(lead.url))).status, 404);
});

test('Codex generation previews only exact output references recorded for the requesting agent', async t => {
  const dataDir = await temporaryDirectory(t);
  const home = path.join(dataDir, 'codex-home');
  const thread = '01910000-0000-7000-8000-000000000001';
  const anotherThread = '01910000-0000-7000-8000-000000000002';
  const facts = [
    `generated_images/${thread}/good.png`,
    `generated_images/${thread}/unrecorded.png`,
    `generated_images/${anotherThread}/outside.png`,
  ];
  const folder = path.join(home, 'generated_images', thread);
  const outside = path.join(dataDir, 'outside');
  await Promise.all([folder, outside].map(name => fs.mkdir(name, { recursive: true })));
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  await Promise.all([fs.writeFile(path.join(home, facts[0]), png), fs.writeFile(path.join(home, facts[1]), png),
    fs.writeFile(path.join(outside, 'outside.png'), png),
    fs.symlink(outside, path.join(home, 'generated_images', anotherThread), process.platform === 'win32' ? 'junction' : 'dir')]);
  const absolute = facts.map(reference => pathToFileURL(path.join(home, reference)).href);
  const text = [...facts, ...absolute].map(reference => `![Generated image](${reference})`).join('\n');
  const store = createSessionStore(dataDir);
  store.save({ ...store.load(), conversations: [{ id: 'chat', messages: [], runs: [{
    id: 'run', status: 'completed', agents: [{ id: 'lead', role: 'lead', text }, { id: 'worker', role: 'worker', text }],
    events: [facts[0], facts[2]].map(reference => ({ type: 'image_generation_activity', status: 'completed',
      provider: 'codex', agentId: 'lead', reference })),
  }] }] });
  const workspace = createWorkspace({ store, dataDir, sessionRoot: () => path.join(home, 'convoke', 'sessions') });
  const media = createReplyMedia({ directory: workspace.replyMediaDirectory });
  const scope = { id: 'chat', runId: 'run', agentId: 'lead' };
  const asset = await media.resolve({ ...scope, reference: facts[0] });
  assert.equal(asset?.mime, 'image/png');
  assert.equal((await media.resolve({ ...scope, reference: absolute[0] }))?.mime, 'image/png');
  for (const reference of absolute.slice(1)) assert.equal(await media.resolve({ ...scope, reference }), null);
  assert.equal(await media.resolve({ ...scope, agentId: 'worker', reference: absolute[0] }), null);
  const phone = await media.openPhoneFile({ ...scope, reference: facts[0] });
  assert.equal(phone?.mime, 'image/png');
  assert.deepEqual(await phone.handle.readFile(), png);
  await phone.handle.close();
  for (const reference of facts.slice(1)) assert.equal(await media.resolve({ ...scope, reference }), null);
  assert.equal(await media.resolve({ ...scope, agentId: 'worker', reference: facts[0] }), null);
  await workspace.close();
});

test('reply previews serve JPEG content saved with a PNG filename', async t => {
  const directory = await temporaryDirectory(t);
  const reference = 'WreckHunters/vfx/WashFeedback/WashSweep.png';
  const file = path.join(directory, reference);
  const jpeg = Buffer.from('ffd8ffe000104a464946000101000001', 'hex');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, jpeg);

  const media = createReplyMedia({ directory: () => directory });
  const preview = await media.resolve({ reference });
  assert.equal(preview?.mime, 'image/jpeg');
  assert.equal(preview.name, 'WashSweep.png');
  const response = await media.serve(new Request(preview.url));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), jpeg);
  const phone = await media.openPhoneFile({ reference });
  assert.equal(phone?.mime, 'image/jpeg');
  try {
    assert.deepEqual(await phone.handle.readFile(), jpeg);
  } finally {
    await phone.handle.close();
  }

  await fs.writeFile(file, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  assert.equal((await media.serve(new Request(preview.url))).status, 404);
  assert.equal(await media.resolve({ reference }), null);
  assert.equal(await media.openPhoneFile({ reference }), null);
});

test('reply media supports protected byte-range GET and HEAD requests', async t => {
  const directory = await temporaryDirectory(t);
  const video = Buffer.from('00000014667479706d703432000000006d703432', 'hex');
  await fs.writeFile(path.join(directory, 'clip.mp4'), video);
  const media = createReplyMedia({ directory: () => directory });
  const { url } = await media.resolve({ reference: 'clip.mp4' });
  const full = await media.serve(new Request(url));
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(full.headers.get('content-length'), String(video.length));
  assert.equal(full.headers.get('cache-control'), 'no-store');
  assert.equal(full.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), video);

  for (const [range, start, end] of [['bytes=3-7', 3, 7], ['bytes=12-', 12, 19], ['bytes=-5', 15, 19], ['bytes=18-99', 18, 19]]) {
    const partial = await media.serve(new Request(url, { headers: { Range: range } }));
    assert.equal(partial.status, 206, range);
    assert.equal(partial.headers.get('content-range'), `bytes ${start}-${end}/${video.length}`);
    assert.equal(partial.headers.get('content-length'), String(end - start + 1));
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), video.subarray(start, end + 1));
  }

  const head = await media.serve(new Request(url, { method: 'HEAD' }));
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(video.length));
  assert.equal(head.body, null);
  const partialHead = await media.serve(new Request(url, { method: 'HEAD', headers: { Range: 'bytes=5-9' } }));
  assert.equal(partialHead.status, 206);
  assert.equal(partialHead.headers.get('content-range'), `bytes 5-9/${video.length}`);
  assert.equal(partialHead.headers.get('content-length'), '5');
  assert.equal(partialHead.body, null);

  for (const range of ['bytes=999-', 'bytes=8-3', 'bytes=0-2,5-6', 'items=1-2', 'bytes=-0']) {
    const refused = await media.serve(new Request(url, { headers: { Range: range } }));
    assert.equal(refused.status, 416, range);
    assert.equal(refused.headers.get('content-range'), `bytes */${video.length}`);
    assert.equal(refused.body, null);
  }
  assert.equal((await media.serve(new Request(url, { method: 'POST' }))).status, 404);
  assert.equal((await media.serve(new Request(url + '?extra=1'))).status, 404);
  assert.equal((await media.serve(new Request('convoke-media://file/unknown'))).status, 404);
});

test('attachment preview streams large images through the media protocol', async t => {
  const directory = await temporaryDirectory(t);
  const file = path.join(directory, 'preview.blob');
  const id = '79c9e70a-e287-4b8b-8389-2729def55fb4';
  const wrongMimeId = 'ceaae9c6-e758-4150-9344-c126d8716050';
  const header = Buffer.from('89504e470d0a1a0a', 'hex');
  const size = 8 * 1024 * 1024;
  await fs.writeFile(file, header);
  await fs.truncate(file, size);
  const media = createReplyMedia({ openAttachment: async value => {
    if (value !== id && value !== wrongMimeId) return null;
    return { handle: await fs.open(file, 'r'), mime: value === id ? 'image/png' : 'text/html', size };
  } });
  const url = await media.resolveAttachment({ id });
  assert.equal(url, `convoke-media://attachment/${id}`);
  const head = await media.serve(new Request(url, { method: 'HEAD' }));
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(size));
  const first = await media.serve(new Request(url, { headers: { Range: 'bytes=0-7' } }));
  assert.equal(first.status, 206);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), header);
  assert.equal(await media.resolveAttachment({ id: wrongMimeId }), null);
  assert.equal((await media.serve(new Request(`convoke-media://attachment/${wrongMimeId}`))).status, 404);
  assert.equal((await media.serve(new Request(url + '?extra=1'))).status, 404);
  assert.equal(await media.resolveAttachment({ id: '../outside' }), null);
});

test('a run in a repository subfolder can preview an absolute GIF elsewhere in that worktree', async t => {
  const dataDir = await temporaryDirectory(t);
  const repo = path.join(dataDir, 'repo');
  const cwd = path.join(repo, 'Source');
  const output = path.join(repo, 'Saved');
  const outside = path.join(dataDir, 'outside');
  await Promise.all([cwd, output, outside, path.join(repo, '.git')].map(folder => fs.mkdir(folder, { recursive: true })));
  const bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const image = path.join(output, 'two storey.gif');
  const other = path.join(outside, 'outside.gif');
  const escaped = path.join(repo, 'linked', 'outside.gif');
  await Promise.all([image, other, path.join(cwd, 'frame.gif')].map(file => fs.writeFile(file, bytes)));
  await fs.symlink(outside, path.join(repo, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const target = pathToFileURL(image).href;
  const references = [target, 'frame.gif', '../Saved/two storey.gif', pathToFileURL(other).href, pathToFileURL(escaped).href];
  const store = createSessionStore(dataDir);
  store.save({ ...store.load(), conversations: [{ id: 'chat', messages: [], runs: [{
    id: 'run', status: 'completed', agents: [{ id: 'lead', role: 'lead', text: references.map(ref => `[Preview](<${ref}>)`).join('\n') }],
    events: [{ type: 'provider_call_started', agentId: 'lead', phase: 'direct', cwd }],
  }] }] });
  const workspace = createWorkspace({ store, dataDir });
  const media = createReplyMedia({ directory: workspace.replyMediaDirectory });
  const request = reference => media.resolve({ id: 'chat', runId: 'run', agentId: 'lead', reference });

  const gif = await request(target);
  assert.equal(gif?.mime, 'image/gif');
  assert.deepEqual(Buffer.from(await (await media.serve(new Request(gif.url))).arrayBuffer()), bytes);
  assert.equal((await request('frame.gif'))?.name, 'frame.gif');
  for (const reference of references.slice(2)) assert.equal(await request(reference), null);
  await workspace.close();
});

test('desktop previews can open images left in the same chat’s former managed workspace', async t => {
  const dataDir = await temporaryDirectory(t);
  const projectId = 'fe40703a-854a-45cb-9f2c-d786ec717999';
  const formerData = path.join(dataDir, 'old-profile', 'Data');
  const formerWorkspace = path.join(formerData, 'Workspaces', projectId);
  const cwd = path.join(dataDir, 'Workspaces', projectId);
  await Promise.all([formerWorkspace, cwd, path.join(formerData, '.git')].map(folder => fs.mkdir(folder, { recursive: true })));
  const image = path.join(formerWorkspace, 'Road revision.jpg');
  const outside = path.join(formerData, 'outside.jpg');
  const linked = path.join(formerWorkspace, 'linked', 'outside.jpg');
  const bytes = Buffer.from('ffd8ff', 'hex');
  await Promise.all([fs.writeFile(image, bytes), fs.writeFile(outside, bytes),
    fs.symlink(formerData, path.join(formerWorkspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')]);
  const event = cwd => ({ type: 'provider_call_started', agentId: 'lead', phase: 'direct', cwd });
  const store = createSessionStore(dataDir);
  store.save({ ...store.load(), projects: [{ id: projectId }], conversations: [{ id: 'chat', projectId, messages: [], runs: [
    { id: 'old', status: 'completed', agents: [{ id: 'lead', role: 'lead' }], events: [event(formerWorkspace)] },
    { id: 'new', status: 'completed', agents: [{ id: 'lead', role: 'lead', text: [image, outside, linked]
      .map(file => `[Preview](<${pathToFileURL(file).href}>)`).join('\n') }], events: [event(cwd)] },
  ] }] });
  const workspace = createWorkspace({ store, dataDir });
  const media = createReplyMedia({ directory: workspace.replyMediaDirectory });
  const query = file => ({ id: 'chat', runId: 'new', agentId: 'lead', reference: pathToFileURL(file).href });
  const preview = await media.resolve(query(image));
  assert.equal(preview?.mime, 'image/jpeg');
  assert.deepEqual(Buffer.from(await (await media.serve(new Request(preview.url))).arrayBuffer()), bytes);
  for (const file of [outside, linked]) assert.equal(await media.resolve(query(file)), null);
  assert.equal(await media.openPhoneFile({ ...query(image), previewPath: image }).catch(() => null), null);
  await workspace.close();
});

test('desktop previews and citations follow a relocated managed workspace without changing phone access', async t => {
  const dataDir = await temporaryDirectory(t);
  const id = 'chat';
  const current = path.join(dataDir, 'Workspaces', id);
  const old = path.join(dataDir, 'old', 'Data', 'Workspaces', id);
  const name = '100% (final).PNG';
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/tS8AAAAASUVORK5CYII=', 'base64');
  await fs.mkdir(current, { recursive: true });
  await fs.writeFile(path.join(current, name), bytes);
  await fs.writeFile(path.join(current, 'main.cpp'), 'source');
  const outside = path.join(dataDir, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, name), bytes);
  await fs.symlink(outside, path.join(current, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const absolute = pathToFileURL(path.join(old, name)).href;
  const references = [name, absolute, 'main.cpp:42:7', 'main.cpp#L10', '../outside/' + name, 'linked/' + name];
  const text = references.map(ref => '[file](<' + ref + '>)').join('\n');
  const store = createSessionStore(dataDir);
  store.save({ ...store.load(), conversations: [{ id, messages: [], runs: [{
    id: 'run', status: 'completed', agents: [{ id: 'lead', role: 'lead', text }],
    events: [{ type: 'provider_call_started', agentId: 'lead', phase: 'direct', cwd: old }],
  }] }] });
  const workspace = createWorkspace({ store, dataDir });
  const media = createReplyMedia({ directory: workspace.replyMediaDirectory });
  const query = reference => ({ id, runId: 'run', agentId: 'lead', reference });
  for (const ref of references.slice(0, 2)) {
    const preview = await media.resolve(query(ref));
    assert.equal(preview?.mime, 'image/png');
    assert.deepEqual(Buffer.from(await (await media.serve(new Request(preview.url))).arrayBuffer()), bytes);
    assert.equal(await media.openPhoneFile(query(ref)).catch(() => null), null);
  }
  for (const ref of references.slice(2, 4)) {
    assert.equal(await media.desktopItem(query(ref)), await fs.realpath(path.join(current, 'main.cpp')));
  }
  for (const ref of [...references.slice(4), 'main.cpp:21', 'main.cpp']) {
    assert.equal(await media.resolve(query(ref)), null);
    assert.equal(await media.desktopItem(query(ref)).catch(() => null), null);
  }
  await workspace.close();
});

test('desktop links reveal arbitrary files without granting remote downloads', async t => {
  const root = await temporaryDirectory(t);
  const media = createReplyMedia({ directory: () => root });
  const folder = 'WreckHunters/Chase';
  await fs.mkdir(path.join(root, folder), { recursive: true });
  for (const name of ['Gallery.html', 'mesh.new-format', 'README', '.env', 'broken.png']) {
    const reference = folder + '/' + name;
    const target = path.join(root, reference);
    await fs.writeFile(target, 'file');
    assert.equal(await media.desktopItem({ reference }), await fs.realpath(target));
    assert.equal(await media.resolve({ reference }), null);
    assert.equal(await media.openPhoneFile({ reference }), null);
  }
  await assert.rejects(media.desktopItem({ reference: '../private.txt' }), /outside/);
});
