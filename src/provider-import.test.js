'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createProviderImport } = require('./provider-import');
const { createSessionStore } = require('./session-store');
const { createWorkspace } = require('./workspace');
const { openOriginal } = require('./providers/open-original');
const { createReplyMedia } = require('./reply-media');

const timestamp = '2026-09-03T12:00:00.000Z';
const later = '2026-09-03T12:01:00.000Z';
const uuid = number => '12345678-0000-4000-8000-' + String(number).padStart(12, '0');
const codexMeta = (id, fields = {}) => ({ timestamp, type: 'session_meta', payload: { id, timestamp, ...fields } });
const codexItem = (role, text, fields = {}) => ({ timestamp: role === 'user' ? timestamp : later, type: 'response_item',
  payload: { type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }], ...fields } });
const claudeItem = (sessionId, number, role, content, fields = {}) => ({ timestamp: role === 'user' ? timestamp : later,
  type: role, sessionId, uuid: uuid(number), message: { role, content }, ...fields });

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convoke-provider-import-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'data');
  return { dir, dataDir, homes: { codex: path.join(dir, 'codex'), claude: path.join(dir, 'claude') } };
}

function write(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n'));
  return file;
}

test('linked Codex notices new desktop replies automatically and both import modes render referenced images', { timeout: 9000 }, async t => {
  const options = fixture(t);
  const { dir, dataDir, homes } = options;
  const project = path.join(dir, 'Sample project');
  const cwd = path.join(project, 'Source');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(project, '.git'));
  const image = path.join(project, 'art review.jpg');
  const imageBytes = Buffer.from('ffd8ff000102', 'hex');
  fs.writeFileSync(image, imageBytes);
  const reference = image.replaceAll('\\', '/');
  const preview = '![Art review](<' + reference + '>)';
  const linkId = uuid(161);
  const copyId = uuid(162);
  const sessionDir = path.join(homes.codex, 'sessions');
  const linkedFile = write(path.join(sessionDir, 'thread-' + linkId + '.jsonl'), [
    codexMeta(linkId, { cwd }), codexItem('user', 'Linked original'), codexItem('assistant', preview),
  ]);
  const copiedFile = write(path.join(sessionDir, 'thread-' + copyId + '.jsonl'), [
    codexMeta(copyId, { cwd }), codexItem('user', 'Detached original'), codexItem('assistant', preview),
  ]);
  const store = createSessionStore(dataDir);
  let published = 0;
  const workspace = createWorkspace({ store, dataDir, providerImport: createProviderImport(options),
    publish: () => published++ });
  const media = createReplyMedia({ directory: workspace.replyMediaDirectory });
  const { conversations: rows } = await workspace.listProviderConversations({ providerId: 'codex' });
  for (const [name, linkNative] of [['Linked original', true], ['Detached original', false]]) {
    const { id } = rows.find(row => row.preview === name);
    await workspace.importProviderConversations({ providerId: 'codex', ids: [id], linkNative });
  }
  const { conversations } = workspace.getState();
  const linked = conversations.find(chat => chat.nativeSessions?.codex);
  const copied = conversations.find(chat => !chat.nativeSessions?.codex);
  for (const chat of [linked, copied]) {
    const messageId = chat.messages.at(-1).id;
    const resolved = await media.resolve({ id: chat.id, messageId, reference });
    assert.equal(resolved?.mime, 'image/jpeg');
    const response = await media.serve(new Request(resolved.url));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), imageBytes);
    assert.equal(await media.resolve({ id: chat.id, messageId: chat.messages[0].id, reference }), null);
    assert.equal(await media.resolve({ id: chat.id, messageId, reference: reference.replace('art review', 'unrelated') }), null);
  }
  workspace.selectConversation({ id: copied.id });
  const before = published;
  workspace.watchNativeSessions();
  const external = codexItem('assistant', 'This exact reply came from Codex Desktop.\n\n' + preview,
    { id: 'desktop-final', phase: 'final_answer' });
  const newRecords = [
    { timestamp: later, type: 'turn_context', payload: { model: 'gpt-codex-fixture' } },
    codexItem('user', 'Another message sent from the actual Codex chat', { id: 'desktop-user' }), external,
  ];
  for (const file of [linkedFile, copiedFile]) fs.appendFileSync(file, '\n' + newRecords.map(record => JSON.stringify(record)).join('\n') + '\n');
  for (let count = 0; count < 60 && linked.messages.length < 4; count++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(published, before + 1);
  assert.deepEqual(linked.messages.slice(-2).map(message => message.text),
    [newRecords[1].payload.content[0].text, external.payload.content[0].text]);
  const last = linked.messages.at(-1);
  assert.equal(last.participant.model, 'gpt-codex-fixture');
  assert.equal(linked.unreadCompletion, true);
  assert.equal((await media.resolve({ id: linked.id, messageId: last.id, reference }))?.mime, 'image/jpeg');
  await workspace.syncNativeConversation({ id: linked.id, providerId: 'codex' });
  assert.equal(linked.messages.length, 4);
  assert.equal(copied.messages.length, 2);
  assert.equal(store.load().conversations.find(chat => chat.id === linked.id).messages.at(-1).id, last.id);
  await workspace.close();
});

test('Codex catalog reads its title index, deduplicates archives and excludes Convoke and child thread records', async t => {
  const options = fixture(t);
  const { dataDir, homes } = options;
  const dateDir = path.join(homes.codex, 'sessions', '2026', '09', '03');
  const standard = [codexMeta(uuid(1), { cwd: options.dir }), codexItem('developer', 'Invisible context'),
    codexItem('user', '<environment_context>fixture</environment_context>'), codexItem('user', 'Preserve β in code.'),
    codexItem('assistant', 'Working on it.', { phase: 'commentary' }), '{truncated JSON',
    { timestamp: later, type: 'event_msg', payload: { type: 'agent_message', message: 'This is visible.', phase: 'final_answer' } },
    codexItem('assistant', 'This is visible.', { id: 'answer', phase: 'final_answer' })];
  write(path.join(dateDir, `rollout-${uuid(1)}.jsonl`), standard);
  write(path.join(homes.codex, 'archived_sessions', `rollout-${uuid(1)}.jsonl`), standard);
  write(path.join(dateDir, `rollout-${uuid(2)}.jsonl`), [codexMeta(uuid(2), { cwd: path.join(dataDir, 'provider-workspace') }), codexItem('user', 'Managed')]);
  write(path.join(dateDir, `rollout-${uuid(3)}.jsonl`), [codexMeta(uuid(3), { parent_thread_id: uuid(1), source: { subagent: {} } }), codexItem('user', 'Child')]);
  write(path.join(dateDir, `rollout-${uuid(4)}.jsonl`), [codexMeta(uuid(4)), codexItem('developer', 'You are working in Convoke. Use the allowed tools.'), codexItem('user', 'Legacy managed')]);
  write(path.join(homes.codex, 'convoke', 'sessions', 'history.jsonl'), [codexMeta(uuid(5)), codexItem('user', 'Convoke archive')]);
  write(path.join(homes.codex, 'session_index.jsonl'), [{ id: uuid(1), thread_name: 'Fixture title', updated_at: later }]);
  const importer = createProviderImport(options);
  const { conversations: [row], skipped } = await importer.list('codex');
  assert.deepEqual(await importer.list('codex'), { conversations: [row], skipped: 0 });
  assert.equal(skipped, 0);
  assert.deepEqual(row, { id: row.id, title: 'Fixture title', updatedAt: later, preview: 'Preserve β in code.' });
  const loaded = await importer.read('codex', [row.id, row.id], new Set());
  assert.equal(loaded.skipped, 0);
  assert.equal(loaded.conversations[0].cwd, options.dir);
  assert.equal(loaded.conversations[0].original, undefined);
  assert.deepEqual(loaded.conversations[0].messages.map(message => [message.role, message.text, message.createdAt]),
    [['user', 'Preserve β in code.', timestamp], ['assistant', 'This is visible.', later]]);
});

test('linked session lookup reads only the saved provider ID, even for Convoke-owned transcripts', async t => {
  const options = fixture(t);
  const { dataDir, homes } = options;
  const session = uuid(40);
  const other = uuid(41);
  const directory = path.join(homes.codex, 'sessions', '2026', '09', '03');
  write(path.join(directory, `rollout-${session}.jsonl`), [
    codexMeta(session, { cwd: path.join(dataDir, 'provider-workspace'), originator: 'convoke' }),
    codexItem('user', 'A local linked prompt', { id: 'native-user-id' }),
    codexItem('assistant', 'A final answer', { phase: 'final_answer' }),
  ]);
  write(path.join(directory, `rollout-${other}.jsonl`), [
    codexMeta(uuid(99), { cwd: path.join(dataDir, 'provider-workspace') }), codexItem('user', 'Different identity'),
  ]);
  const importer = createProviderImport(options);
  const original = await importer.linked('codex', { id: session });
  assert.equal(original.nativeId, session);
  assert.equal(original.messages[0].itemId, 'native-user-id');
  assert.equal(await importer.linked('codex', { id: other }), null);
  assert.deepEqual((await importer.list('codex')).conversations, []);
});

test('linked Codex transcript versions follow appends and archive moves while retaining final reply models', async t => {
  const options = fixture(t);
  const home = options.homes.codex;
  const session = uuid(44);
  const link = { id: session };
  const basename = `rollout-${session}.jsonl`;
  const file = write(path.join(home, 'sessions', basename), [
    codexMeta(session), codexItem('user', 'Original question'), codexItem('assistant', 'Original answer'),
  ]);
  const importer = createProviderImport(options);
  const original = await importer.linked('codex', link);
  assert.equal(original.file, fs.realpathSync(file));
  assert.match(original.version, /^[a-f0-9]{64}$/);
  assert.deepEqual(await importer.linked('codex', link, { after: original.version }), { unchanged: true, version: original.version });
  assert.equal((await importer.linked('codex', link)).messages.length, 2);

  const append = [
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'turn_context', payload: { model: 'gpt-fixture-alt' } },
    codexItem('user', 'A new question'),
    codexItem('assistant', 'Progress update', { phase: 'commentary' }),
    codexItem('assistant', 'A new answer', { phase: 'final_answer' }),
    { type: 'event_msg', payload: { type: 'task_started' } },
    codexItem('user', 'A later question'),
    codexItem('assistant', 'An answer without model information', { phase: 'final_answer' }),
  ];
  fs.appendFileSync(file, '\n' + append.map(row => JSON.stringify(row)).join('\n'));
  const changed = await importer.linked('codex', link, { after: original.version });
  assert.notEqual(changed.version, original.version);
  assert.deepEqual(changed.messages.slice(2).map(({ text, model }) => [text, model]), [
    ['A new question', undefined], ['A new answer', 'gpt-fixture-alt'],
    ['A later question', undefined], ['An answer without model information', undefined],
  ]);
  const archive = path.join(home, 'archived_sessions', basename);
  fs.mkdirSync(path.dirname(archive));
  fs.renameSync(file, archive);
  const moved = await importer.linked('codex', link, { after: changed.version });
  assert.equal(moved.file, fs.realpathSync(archive));
  assert.notEqual(moved.version, changed.version);
  assert.deepEqual(moved.messages, changed.messages);
  fs.unlinkSync(archive);
  assert.equal(await importer.linked('codex', link, { after: moved.version }), null);
});

test('a newly forked paginated Codex session resolves before its first child turn', async t => {
  const options = fixture(t);
  const id = uuid(158);
  const source = uuid(159);
  const sourceFolder = options.dir;
  const meta = codexMeta(id, { cwd: sourceFolder, forked_from_id: source, history_mode: 'paginated',
    forked_from_ordinal_exclusive: 14, history_base: { thread_id: source, end_ordinal_exclusive: 14 } });
  const file = write(path.join(options.homes.codex, 'sessions', `thread-${id}.jsonl`), [meta]);
  const importer = createProviderImport(options);
  const fork = await importer.linked('codex', { id });
  assert.equal(fork.cwd, sourceFolder);
  assert.equal(fork.historyBase, source);
  assert.deepEqual(fork.messages, []);
  write(file, [meta, codexItem('user', 'Question on the new thread'), codexItem('assistant', 'Only the reply on this thread')]);
  const newFork = await importer.linked('codex', { id }, { after: fork.version });
  assert.equal(newFork.historyBase, source);
  assert.deepEqual(newFork.messages.map(message => message.text), ['Question on the new thread', 'Only the reply on this thread']);
});

test('Codex and Claude imports can reference the original and sync later messages without copying earlier turns twice', async t => {
  const options = fixture(t);
  const { dataDir, homes } = options;
  const session = uuid(42);
  const messages = [
    { role: 'user', text: 'Original question' },
    { role: 'assistant', text: 'Original answer' },
  ];
  const extra = { role: 'user', text: 'Sent from the provider app' };
  const cwd = fs.mkdirSync(path.join(options.dir, 'Original project', 'Source'), { recursive: true });
  const routes = {
    codex: items => write(path.join(homes.codex, 'sessions', `thread-${session}.jsonl`),
      [codexMeta(session, { cwd }), ...items.map(item => codexItem(item.role, item.text))]),
    claude: items => write(path.join(homes.claude, 'projects', 'sample', `${session}.jsonl`),
      items.map((item, index) => claudeItem(session, 60 + index, item.role, item.text, { cwd }))),
  };
  const store = createSessionStore(dataDir);
  const calls = [];
  const providers = { list: async () => Object.keys(routes).map(id => ({
    id, installed: true, authenticated: true, models: [{ id: 'default', isDefault: true }],
  })) };
  const workspace = createWorkspace({ store, dataDir, providers, providerImport: createProviderImport(options),
    orchestrator: { async run(input) { calls.push(input); return { text: 'Shared response' }; } } });
  await workspace.refreshProviders();
  for (const [providerId, setFile] of Object.entries(routes)) {
    setFile(messages);
    const { conversations: [original] } = await workspace.listProviderConversations({ providerId });
    const useLink = providerId === 'codex';
    const result = await workspace.importProviderConversations({ providerId, ids: [original.id], linkNative: useLink });
    const chat = result.state.conversations.find(item => item.importedFrom?.providerId === providerId);
    const { id } = chat;
    assert.equal(chat.nativeSessions?.[providerId]?.id, useLink ? session : undefined);
    if (!useLink) await workspace.linkImportedConversation({ id });
    assert.equal(chat.nativeSessions[providerId].id, session);
    assert.equal(chat.nativeSessions[providerId].cwd, cwd);
    assert.equal(workspace.workbenchDirectory({ id }), fs.realpathSync.native(cwd));
    assert.equal(chat.projectId, null);
    setFile([...messages, extra]);
    await workspace.syncNativeConversation({ id, providerId });
    await workspace.syncNativeConversation({ id, providerId });
    assert.deepEqual(chat.messages.map(message => message.text), [...messages, extra].map(message => message.text));
    workspace.sendMessage({ id, text: 'Continue from Convoke.', lead: { provider: providerId, model: 'default' }, autoDelegate: false });
    const turn = chat.runs.at(-1);
    for (let attempt = 0; !turn.finishedAt && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.ok(turn.finishedAt);
    assert.equal(calls.at(-1).nativeSession.id, session);
    assert.deepEqual(calls.at(-1).nativeSession.history, []);
    assert.equal(calls.at(-1).cwd, fs.realpathSync.native(cwd));
  }
  assert.equal(fs.existsSync(path.join(dataDir, 'Workspaces')), false);
  await workspace.close();
});

test('Claude imports readable turns through workspace state, with persistent deduplication and continuation', async t => {
  const options = fixture(t);
  const { dataDir, homes } = options;
  const project = path.join(homes.claude, 'projects', 'fixture-project');
  const session = uuid(1);
  write(path.join(project, `${session}.jsonl`), [
    claudeItem(session, 10, 'user', 'Make an outline.', { cwd: options.dir }),
    claudeItem(session, 11, 'user', 'Hidden context', { isMeta: true }),
    claudeItem(session, 12, 'user', [{ type: 'tool_result', content: 'Internal tool output' }]),
    claudeItem(session, 13, 'assistant', [{ type: 'thinking', thinking: 'Private chain' }, { type: 'text', text: 'Here is the outline.' }, { type: 'tool_use' }]),
    claudeItem(session, 14, 'assistant', [{ type: 'text', text: 'Subagent output' }], { isSidechain: true }),
    { type: 'attachment', content: 'z'.repeat(530 * 1024) },
    { type: 'custom-title', sessionId: session, customTitle: 'My Outline' },
  ]);
  write(path.join(project, session, 'subagents', 'agent-1.jsonl'), [claudeItem(uuid(2), 20, 'user', 'Nested worker')]);
  const store = createSessionStore(dataDir);
  const updates = [];
  const calls = [];
  const providers = { list: async () => [{ id: 'claude', installed: true, authenticated: true, models: [{ id: 'default' }] }] };
  const orchestrator = { async run(input) { calls.push(input); return { text: 'Follow-up.' }; } };
  const optionsFor = () => ({ store, dataDir, providerImport: createProviderImport(options), providers, orchestrator, publish: state => updates.push(state) });
  let workspace = createWorkspace(optionsFor());
  const list = await workspace.listProviderConversations({ providerId: 'claude' });
  assert.equal(list.conversations.length, 1);
  const [row] = list.conversations;
  assert.equal(row.title, 'My Outline');
  assert.equal(row.imported, false);
  const selected = { providerId: 'claude', ids: [row.id] };
  const [first, second] = await Promise.all([workspace.importProviderConversations(selected), workspace.importProviderConversations(selected)]);
  const success = first.imported ? first : second;
  const duplicate = first.imported ? second : first;
  assert.equal(success.imported, 1);
  assert.deepEqual(success.importedIds, [row.id]);
  assert.deepEqual(duplicate.alreadyImportedIds, [row.id]);
  assert.equal(duplicate.skipped, 1);
  assert.equal(updates.length, 1);
  const [chat] = success.state.conversations;
  assert.equal(success.state.activeConversationId, chat.id);
  assert.equal(chat.settings.lead.provider, 'claude');
  assert.equal(chat.title, 'My Outline');
  assert.deepEqual(chat.messages.map(({ role, text }) => [role, text]), [['user', 'Make an outline.'], ['assistant', 'Here is the outline.']]);
  assert.equal(calls.length, 0);
  assert.equal(workspace.workbenchDirectory({ id: chat.id }), path.join(dataDir, 'Workspaces', chat.id));
  await workspace.close();
  workspace = createWorkspace(optionsFor());
  assert.deepEqual(await workspace.originalConversation({ id: chat.id, nativeId: uuid(99) }),
    { providerId: 'claude', nativeId: session, home: fs.realpathSync(homes.claude), cwd: options.dir });
  await assert.rejects(workspace.originalConversation({ id: row.id }), /could not be found/);
  assert.equal((await workspace.listProviderConversations({ providerId: 'claude' })).conversations[0].imported, true);
  assert.equal((await workspace.importProviderConversations(selected)).imported, 0);
  await workspace.refreshProviders();
  workspace.sendMessage({ id: chat.id, text: 'Continue the outline.' });
  await workspace.close();
  assert.equal(calls[0].cwd, path.join(dataDir, 'Workspaces', chat.id));
  assert.deepEqual(calls[0].history.map(({ role, text }) => [role, text]), [['user', 'Make an outline.'], ['assistant', 'Here is the outline.']]);
});

test('import only opens enumerated IDs under the chosen provider and skips files changed after listing', async t => {
  const options = fixture(t);
  const { dir, homes } = options;
  const file = write(path.join(homes.codex, 'sessions', `rollout-${uuid(1)}.jsonl`), [codexMeta(uuid(1)), codexItem('user', 'Listed')]);
  const outside = write(path.join(dir, `outside-${uuid(2)}.jsonl`), [codexMeta(uuid(2)), codexItem('user', 'Unlisted')]);
  try { fs.symlinkSync(outside, path.join(path.dirname(file), `outside-${uuid(2)}.jsonl`), 'file'); }
  catch (error) { if (!['EPERM', 'EACCES'].includes(error.code)) throw error; }
  const importer = createProviderImport(options);
  await assert.rejects(importer.list('ollama'), /Choose Codex or Claude Code/);
  await assert.rejects(importer.read('codex', [outside], new Set()), /from the import list/);
  const [row, extra] = (await importer.list('codex')).conversations;
  assert.equal(extra, undefined);
  assert.equal((await importer.read('claude', [row.id], new Set())).skipped, 1);
  fs.renameSync(file, file + '.old');
  fs.renameSync(outside, file);
  assert.equal((await importer.read('codex', [row.id], new Set())).skipped, 1);
  await assert.rejects(importer.original('codex', row.id), /no longer available/);
});

test('indexed Codex sessions are selectable when the first user message is beyond the preview range', async t => {
  const options = fixture(t);
  const home = options.homes.codex;
  const id = uuid(1);
  write(path.join(home, 'sessions', `rollout-${id}.jsonl`), [codexMeta(id),
    { type: 'response_item', payload: { type: 'custom_tool_call_output', output: 'x'.repeat(768 * 1024) } },
    codexItem('user', 'Included after the large record')]);
  write(path.join(home, 'session_index.jsonl'), [{ id, thread_name: 'Indexed title', updated_at: later }]);
  const importer = createProviderImport(options);
  const [row] = (await importer.list('codex')).conversations;
  assert.equal(row.title, 'Indexed title');
  assert.equal(row.preview, '');
  assert.equal((await importer.original('codex', row.id)).nativeId, id);
  assert.equal((await importer.read('codex', [row.id], new Set())).conversations[0].messages[0].text, 'Included after the large record');
});

test('opening an original uses only a typed desktop link or the local Claude handoff', async t => {
  const sessionId = uuid(3);
  const links = [];
  const openExternal = url => links.push(url);
  const codexSource = { providerId: 'codex', nativeId: sessionId };
  await openOriginal(codexSource, { openExternal });
  await assert.rejects(openOriginal({ ...codexSource, nativeId: '../abc' }, { openExternal }), /Invalid/);
  assert.deepEqual(links, ['codex://threads/' + sessionId]);
  const { dir } = fixture(t);
  const claudeSource = { providerId: 'claude', nativeId: sessionId, home: dir };
  const fixtureCli = path.join(dir, 'claude.cjs');
  fs.writeFileSync(fixtureCli, `
    const assert = require('node:assert/strict');
    assert.ok(process.stdin.isTTY && process.stdout.isTTY);
    assert.deepEqual(process.argv.slice(2), ['--desktop', '--resume', ${JSON.stringify(sessionId)}]);
    assert.equal(process.env.CLAUDE_CONFIG_DIR, ${JSON.stringify(dir)});
  `);
  const locateCli = async () => ({ file: process.execPath, prefix: [fixtureCli], asNode: true });
  await openOriginal(claudeSource, { openExternal, locateCli });
  fs.writeFileSync(fixtureCli, 'console.error("This session is open in another terminal."); process.exitCode = 1;');
  await assert.rejects(openOriginal(claudeSource, { openExternal, locateCli }), /open in another terminal/);
  await assert.rejects(openOriginal(claudeSource, { openExternal, locateCli: async () => null }), /Install Claude/);
});
