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
    { timestamp: later, type: 'turn_context', payload: { model: 'gpt-codex-fixture', effort: 'xhigh' } },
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
  assert.equal(last.participant.reasoningMode, 'xhigh');
  assert.equal(linked.unreadCompletion, true);
  assert.equal((await media.resolve({ id: linked.id, messageId: last.id, reference }))?.mime, 'image/jpeg');
  await workspace.syncNativeConversation({ id: linked.id, providerId: 'codex' });
  assert.equal(linked.messages.length, 4);
  assert.equal(copied.messages.length, 2);
  assert.equal(store.load().conversations.find(chat => chat.id === linked.id).messages.at(-1).id, last.id);
  await workspace.close();
});

test('whole Codex project import creates one destination and reuses a copied chat as a native reference', async t => {
  const options = fixture(t);
  const { dataDir, homes } = options;
  const root = path.join(options.dir, 'Native project');
  const cwd = path.join(root, 'Source');
  fs.mkdirSync(cwd, { recursive: true });
  const first = uuid(81);
  const second = uuid(82);
  const history = (id, text) => write(path.join(homes.codex, 'sessions', `rollout-${id}.jsonl`), [
    codexMeta(id, { cwd }), codexItem('user', text), codexItem('assistant', 'Answer'),
  ]);
  const original = history(first, 'Existing copy');
  history(second, 'New reference');
  const providerProject = uuid(83);
  write(path.join(homes.codex, '.codex-global-state.json'), [{
    'local-projects': { [providerProject]: { id: providerProject, name: 'Native project', rootPaths: [root] } },
    'thread-project-assignments': Object.fromEntries([first, second].map(id => [id, { projectKind: 'local', projectId: providerProject }])),
  }]);
  const store = createSessionStore(dataDir);
  const workspace = createWorkspace({ store, dataDir, providerImport: createProviderImport(options) });
  const unrelated = workspace.createProject({ name: 'Native project' }).projects[0];
  const { projects: [project], conversations } = await workspace.listProviderConversations({ providerId: 'codex' });
  assert.equal(project.conversationCount, 2);
  const existing = conversations.find(row => row.preview === 'Existing copy');
  const copied = await workspace.importProviderConversations({ providerId: 'codex', ids: [existing.id] });
  const [copy] = copied.state.conversations;
  workspace.renameConversation({ id: copy.id, title: 'My saved title' });
  const messages = copy.messages.map(message => message.id);
  const originalBefore = fs.readFileSync(original);
  const request = { providerId: 'codex', providerProjectId: project.id, linkNative: true };
  const [left, right] = await Promise.all([workspace.importProviderConversations(request), workspace.importProviderConversations(request)]);
  const success = left.imported ? left : right;
  const repeated = left.imported ? right : left;
  assert.deepEqual([success.imported, success.skipped, success.moved, success.linked], [1, 0, 1, 1]);
  assert.deepEqual([repeated.imported, repeated.skipped, repeated.moved, repeated.linked], [0, 0, 0, 0]);
  assert.equal(success.project.id, repeated.project.id);
  assert.notEqual(success.project.id, unrelated.id);
  assert.equal(success.project.name, 'Native project (2)');
  assert.equal(success.project.folder, fs.realpathSync.native(root));
  const saved = store.load();
  assert.equal(saved.projects.length, 2);
  assert.equal(saved.conversations.length, 2);
  assert(saved.conversations.every(chat => chat.projectId === success.project.id));
  assert.deepEqual(saved.conversations.map(chat => chat.nativeSessions.codex.id).sort(), [first, second]);
  const retained = saved.conversations.find(chat => chat.id === copy.id);
  assert.equal(retained.title, 'My saved title');
  assert.deepEqual(retained.messages.map(message => message.id), messages);
  assert.equal(workspace.workbenchDirectory({ id: retained.id }), fs.realpathSync.native(cwd));
  assert.deepEqual(fs.readFileSync(original), originalBefore);
  await workspace.close();
});

test('whole Claude Code project import can keep local copies and link them on a later import', async t => {
  const options = fixture(t);
  const { dataDir, homes } = options;
  const cwd = path.join(options.dir, 'Claude workspace');
  fs.mkdirSync(cwd);
  for (const number of [84, 85]) {
    const id = uuid(number);
    write(path.join(homes.claude, 'projects', 'fixture-bucket', `${id}.jsonl`), [
      claudeItem(id, number, 'user', `Question ${number}`, { cwd }),
    ]);
  }
  const store = createSessionStore(dataDir);
  const workspace = createWorkspace({ store, dataDir, providerImport: createProviderImport(options) });
  const { projects: [project] } = await workspace.listProviderConversations({ providerId: 'claude' });
  const request = { providerId: 'claude', providerProjectId: project.id };
  const copied = await workspace.importProviderConversations(request);
  assert.equal(copied.imported, 2);
  assert(copied.state.conversations.every(chat => chat.projectId === copied.project.id && !chat.nativeSessions));
  const linked = await workspace.importProviderConversations({ ...request, linkNative: true });
  assert.equal(linked.project.id, copied.project.id);
  assert.deepEqual([linked.imported, linked.linked, linked.skipped], [0, 2, 0]);
  assert(linked.state.conversations.every(chat => chat.projectId === copied.project.id && chat.nativeSessions.claude.adopted));
  await workspace.close();
});

test('Codex imports keep each recorded model and reasoning pair and use the latest pair for the next reply', { timeout: 9000 }, async t => {
  const options = fixture(t);
  const { dataDir, homes } = options;
  const sessionDir = path.join(homes.codex, 'sessions');
  const firstModel = 'gpt-fixture-first';
  const latestModel = 'gpt-fixture-latest';
  const turn = (id, prompt, model, effort) => [
    { timestamp, type: 'event_msg', payload: { type: 'task_started', turn_id: id } },
    { timestamp, type: 'turn_context', payload: { turn_id: id, model, effort } },
    codexItem('user', prompt),
    codexItem('assistant', 'Answer to ' + prompt, { phase: 'final_answer' }),
  ];
  const linkedId = uuid(171);
  const copyId = uuid(172);
  write(path.join(sessionDir, `thread-${linkedId}.jsonl`), [
    codexMeta(linkedId, { cwd: options.dir }),
    ...turn('a1', 'Linked first prompt', firstModel, 'high'),
    ...turn('a2', 'Linked latest prompt', latestModel, 'xhigh'),
  ]);
  write(path.join(sessionDir, `thread-${copyId}.jsonl`), [
    codexMeta(copyId),
    ...turn('b1', 'Copied first prompt', latestModel, 'medium'),
    ...turn('b2', 'Copied latest prompt', latestModel),
  ]);
  const store = createSessionStore(dataDir);
  const calls = [];
  const workspace = createWorkspace({ store, dataDir, providerImport: createProviderImport(options),
    providers: { list: async () => [{ id: 'codex', installed: true, authenticated: true, models: [
      { id: firstModel, isDefault: true, reasoningModes: [{ id: 'high' }] },
      { id: latestModel, reasoningModes: [{ id: 'medium' }, { id: 'xhigh' }], defaultReasoningMode: 'medium' },
    ] }] },
    orchestrator: { async run(input) { calls.push(input); return { text: 'Follow-up.' }; } },
  });
  try {
    await workspace.refreshProviders();
    const { conversations: listed } = await workspace.listProviderConversations({ providerId: 'codex' });
    const cases = [
      { preview: 'Linked first prompt', linkNative: true, nativeId: linkedId, efforts: [[firstModel, 'high'], [latestModel, 'xhigh']] },
      { preview: 'Copied first prompt', linkNative: false, nativeId: undefined, efforts: [[latestModel, 'medium'], [latestModel, undefined]] },
    ];
    for (const { preview, linkNative, nativeId, efforts } of cases) {
      const { id: sourceId } = listed.find(row => row.preview === preview);
      const imported = await workspace.importProviderConversations({ providerId: 'codex', ids: [sourceId], linkNative });
      const chat = imported.state.conversations.find(row => row.importedFrom.id === sourceId);
      const messages = chat.messages.filter(message => message.role === 'assistant');
      assert.deepEqual(messages.map(({ participant }) => [participant.model, participant.reasoningMode]), efforts);
      const [model, reasoningMode] = efforts.at(-1);
      const lead = { provider: 'codex', model, ...(reasoningMode && { reasoningMode }) };
      assert.deepEqual(chat.settings.lead, lead);
      assert.deepEqual(store.load().conversations.find(row => row.id === chat.id).settings.lead, lead);
      assert.equal(chat.nativeSessions?.codex?.id, nativeId);
      workspace.sendMessage({ id: chat.id, text: 'Continue this imported chat.', autoDelegate: false });
      const turn = chat.runs.at(-1);
      for (let attempt = 0; !turn.finishedAt && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(turn.finishedAt);
      assert.deepEqual(calls.at(-1).lead, lead);
      assert.equal(calls.at(-1).nativeSession?.id, nativeId);
    }
  } finally {
    await workspace.close();
  }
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
  assert.deepEqual(await importer.list('codex'), { conversations: [row], projects: [], skipped: 0 });
  assert.equal(skipped, 0);
  assert.deepEqual(row, { id: row.id, title: 'Fixture title', updatedAt: later, preview: 'Preserve β in code.' });
  const loaded = await importer.read('codex', [row.id, row.id], new Set());
  assert.equal(loaded.skipped, 0);
  assert.equal(loaded.conversations[0].cwd, options.dir);
  assert.equal(loaded.conversations[0].original, undefined);
  assert.deepEqual(loaded.conversations[0].messages.map(message => [message.role, message.text, message.createdAt]),
    [['user', 'Preserve β in code.', timestamp], ['assistant', 'This is visible.', later]]);
});

test('Codex project imports resolve current native assignments across active and archived conversations', async t => {
  const options = fixture(t);
  const home = options.homes.codex;
  const root = path.join(options.dir, 'Same folder for both projects');
  const source = path.join(root, 'Source');
  const projectId = uuid(10);
  const otherProjectId = uuid(11);
  const legacyId = uuid(12);
  const session = (number, title, archive = false) => write(path.join(home, archive ? 'archived_sessions' : 'sessions',
    `rollout-${uuid(number)}.jsonl`), [codexMeta(uuid(number), { cwd: source }), codexItem('user', title)]);
  session(20, 'First project conversation');
  session(21, 'Archived project conversation', true);
  session(22, 'Other project conversation');
  session(23, 'Standalone conversation');
  session(24, 'Legacy assignment');
  write(path.join(home, '.codex-global-state.json'), [{
    'electron-renderer-content-owner': 'fixture-owner',
    'app-server-project-id-by-legacy-project-id-by-host': { 'fixture-owner': { [legacyId]: projectId } },
    'thread-project-assignments': { [uuid(24)]: { projectKind: 'local', projectId: legacyId } },
  }]);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  try {
    db.exec(`CREATE TABLE projects (id TEXT, name TEXT, position INTEGER);
      CREATE TABLE project_roots (project_id TEXT, path TEXT, position INTEGER);
      CREATE TABLE threads (id TEXT, project_id TEXT);`);
    const projectInsert = db.prepare('INSERT INTO projects VALUES (?, ?, ?)');
    const rootInsert = db.prepare('INSERT INTO project_roots VALUES (?, ?, ?)');
    const threadInsert = db.prepare('INSERT INTO threads VALUES (?, ?)');
    projectInsert.run(projectId, 'Fixture project', 0);
    projectInsert.run(otherProjectId, 'Other project', 1);
    rootInsert.run(projectId, root, 0);
    rootInsert.run(otherProjectId, root, 0);
    threadInsert.run(uuid(20), projectId);
    threadInsert.run(uuid(21), projectId);
    threadInsert.run(uuid(22), otherProjectId);
    threadInsert.run(uuid(23), null);

    const importer = createProviderImport(options);
    const listing = await importer.list('codex');
    const project = listing.projects.find(row => row.name === 'Fixture project');
    assert.deepEqual(project, { id: project.id, name: 'Fixture project', cwd: root, conversationCount: 3 });
    assert.equal(listing.conversations.find(row => row.title === 'Standalone conversation').providerProjectId, undefined);
    const other = listing.conversations.find(row => row.title === 'Other project conversation');
    assert.equal(other.providerProjectId, listing.projects.find(row => row.name === 'Other project').id);
    const previouslyImported = listing.conversations.find(row => row.title === 'First project conversation');
    session(25, 'Conversation added after listing');
    threadInsert.run(uuid(25), projectId);

    const result = await importer.read('codex', [other.id], new Set([previouslyImported.id]),
      { providerProjectId: project.id, linkNative: true });
    assert.deepEqual(result.project, { ...project, conversationCount: 4 });
    assert.deepEqual(result.alreadyImportedIds, [previouslyImported.id]);
    assert.deepEqual(result.conversations.map(row => row.original.id).sort(), [uuid(21), uuid(24), uuid(25)]);
    assert.ok(result.conversations.every(row => row.original.cwd === source));
    await assert.rejects(importer.read('claude', [], new Set(), { providerProjectId: project.id }), /no longer available/);
  } finally { db.close(); }
});

test('Codex project imports recover unassigned active and archived chats from the canonical workspace', async t => {
  const options = fixture(t);
  const home = options.homes.codex;
  const root = path.join(options.dir, 'Native source folder');
  const source = path.join(root, 'Child');
  fs.mkdirSync(source, { recursive: true });
  const assigned = uuid(1000);
  const unused = uuid(1001);
  const unrelated = uuid(1002);

  const sessions = [
    { id: 1010, label: 'Assigned conversation', membership: assigned },
    { id: 1011, label: 'Unassigned active conversation' },
    { id: 1012, label: 'Unassigned archived conversation', archived: true },
    { id: 1013, label: 'Explicitly projectless conversation' },
    { id: 1014, label: 'Conversation assigned to another project', membership: unrelated },
    { id: 1015, label: 'Neighboring workspace conversation', cwd: root + ' sibling' },
  ];
  for (const { id, label, archived, cwd = path.toNamespacedPath(source) } of sessions) {
    const directory = archived ? 'archived_sessions' : 'sessions';
    write(path.join(home, directory, `rollout-${uuid(id)}.jsonl`), [codexMeta(uuid(id), { cwd }), codexItem('user', label)]);
  }
  write(path.join(home, '.codex-global-state.json'), [{ 'projectless-thread-ids': [uuid(1013)] }]);

  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  try {
    db.exec(`CREATE TABLE projects (id TEXT, name TEXT, position INTEGER);
      CREATE TABLE project_roots (project_id TEXT, path TEXT, position INTEGER);
      CREATE TABLE threads (id TEXT, project_id TEXT, cwd TEXT);`);
    const project = db.prepare('INSERT INTO projects VALUES (?, ?, ?)');
    const directory = db.prepare('INSERT INTO project_roots VALUES (?, ?, ?)');
    const thread = db.prepare('INSERT INTO threads VALUES (?, ?, ?)');
    project.run(unused, 'Unused duplicate', 0);
    project.run(assigned, 'Canonical project', 1);
    project.run(unrelated, 'Other project', 2);
    directory.run(unused, path.toNamespacedPath(root), 0);
    directory.run(assigned, root, 0);
    directory.run(unrelated, path.join(options.dir, 'Independent workspace'), 0);
    for (const row of sessions) thread.run(uuid(row.id), row.membership ?? null, row.cwd ?? path.toNamespacedPath(source));

    const importer = createProviderImport(options);
    const listing = await importer.list('codex');
    const canonical = listing.projects.find(row => row.name === 'Canonical project');
    assert.equal(canonical.conversationCount, 3);
    assert.equal(listing.projects.some(row => row.name === 'Unused duplicate'), false);
    assert.equal(listing.conversations.find(row => row.title === 'Explicitly projectless conversation').providerProjectId, undefined);
    assert.equal(listing.conversations.find(row => row.title === 'Neighboring workspace conversation').providerProjectId, undefined);
    assert.equal(listing.conversations.find(row => row.title === 'Conversation assigned to another project').providerProjectId,
      listing.projects.find(row => row.name === 'Other project').id);

    const result = await importer.read('codex', undefined, new Set(), { providerProjectId: canonical.id, linkNative: true });
    assert.equal(result.skipped, 0);
    assert.deepEqual(result.conversations.map(row => row.original.id).sort(), [uuid(1010), uuid(1011), uuid(1012)]);
  } finally { db.close(); }
});

test('older Codex profiles group registered workspace roots and respect projectless threads', async t => {
  const options = fixture(t);
  const home = options.homes.codex;
  const project = path.join(options.dir, 'Legacy folder');
  write(path.join(home, '.codex-global-state.json'), [{
    'electron-saved-workspace-roots': [project],
    'electron-workspace-root-labels': { [project]: 'Named legacy workspace' },
    'projectless-thread-ids': [uuid(30)],
  }]);
  for (const [id, cwd] of [[30, project], [31, path.join(project, 'Source')], [32, options.dir]]) {
    write(path.join(home, 'sessions', `rollout-${uuid(id)}.jsonl`), [codexMeta(uuid(id), { cwd }), codexItem('user', 'Thread ' + id)]);
  }
  const listing = await createProviderImport(options).list('codex');
  const [row] = listing.projects;
  assert.deepEqual(row, { id: row.id, name: 'Named legacy workspace', cwd: project, conversationCount: 1 });
  assert.deepEqual(listing.conversations.filter(item => item.providerProjectId === row.id).map(item => item.title), ['Thread 31']);
});

test('Claude Code imports an entire native project beyond individual selection and batch limits', async t => {
  const options = fixture(t);
  const cwd = path.join(options.dir, 'Claude project');
  const bucket = cwd.replace(/[^a-z\d-]/gi, '-');
  const root = path.join(options.homes.claude, 'projects');
  for (let number = 1; number <= 101; number++) {
    const id = uuid(number);
    write(path.join(root, bucket, id + '.jsonl'), [claudeItem(id, 102 + number, 'user', 'x'.repeat(84 * 1024), { cwd })]);
  }
  const otherId = uuid(300);
  write(path.join(root, 'other-bucket', otherId + '.jsonl'), [claudeItem(otherId, 301, 'user', 'Independent native bucket', { cwd })]);
  const importer = createProviderImport(options);
  const listing = await importer.list('claude');
  const project = listing.projects.find(row => row.conversationCount === 101);
  assert.equal(project.name, 'Claude project');
  assert.equal(project.cwd, cwd);
  assert.equal(listing.projects.length, 2);
  const ids = listing.conversations.filter(row => row.providerProjectId === project.id).map(row => row.id);
  await assert.rejects(importer.read('claude', ids, new Set()), /up to 100/);
  const result = await importer.read('claude', undefined, new Set(), { providerProjectId: project.id, linkNative: true });
  assert.deepEqual(result.project, project);
  assert.equal(result.conversations.length, 101);
  assert.equal(result.skipped, 0);
  assert.ok(result.conversations.every(row => row.original.id !== otherId && row.original.cwd === cwd));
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
  const recordedModel = 'claude-fixture-snapshot';
  const pickerModel = 'claude-fixture';
  const reply = claudeItem(session, 13, 'assistant', [{ type: 'thinking', thinking: 'Private chain' },
    { type: 'text', text: 'Here is the outline.' }, { type: 'tool_use' }], { perTurnEffort: 'high', effort: 'low' });
  reply.message.model = recordedModel;
  const errorReply = claudeItem(session, 15, 'assistant', 'Provider error fixture.', { isApiErrorMessage: true, perTurnEffort: 'low' });
  errorReply.message.model = recordedModel;
  const syntheticReply = claudeItem(session, 16, 'assistant', 'Synthetic reply fixture.', { perTurnEffort: 'low' });
  syntheticReply.message.model = '<synthetic>';
  write(path.join(project, `${session}.jsonl`), [
    claudeItem(session, 10, 'user', 'Make an outline.', { cwd: options.dir }),
    claudeItem(session, 11, 'user', 'Hidden context', { isMeta: true }),
    claudeItem(session, 12, 'user', [{ type: 'tool_result', content: 'Internal tool output' }]),
    reply, errorReply, syntheticReply,
    claudeItem(session, 14, 'assistant', [{ type: 'text', text: 'Subagent output' }], { isSidechain: true }),
    { type: 'attachment', content: 'z'.repeat(530 * 1024) },
    { type: 'custom-title', sessionId: session, customTitle: 'My Outline' },
  ]);
  write(path.join(project, session, 'subagents', 'agent-1.jsonl'), [claudeItem(uuid(2), 20, 'user', 'Nested worker')]);
  const store = createSessionStore(dataDir);
  const updates = [];
  const calls = [];
  const providers = { list: async () => [{ id: 'claude', installed: true, authenticated: true, models: [
    { id: 'default', resolvedModel: recordedModel, isDefault: true },
    { id: pickerModel, resolvedModel: recordedModel, reasoningModes: [{ id: 'low' }, { id: 'high' }] },
  ] }] };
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
  assert.deepEqual(chat.settings.lead, { provider: 'claude', model: recordedModel, reasoningMode: 'high' });
  assert.deepEqual(chat.messages[1].participant,
    { provider: 'claude', name: 'Claude', model: recordedModel, reasoningMode: 'high' });
  for (const { participant } of chat.messages.slice(2)) assert.deepEqual(participant, { provider: 'claude', name: 'Claude' });
  assert.equal(chat.title, 'My Outline');
  const visibleTurns = [['user', 'Make an outline.'], ['assistant', 'Here is the outline.'],
    ['assistant', 'Provider error fixture.'], ['assistant', 'Synthetic reply fixture.']];
  assert.deepEqual(chat.messages.map(({ role, text }) => [role, text]), visibleTurns);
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
  assert.deepEqual(calls[0].lead, { provider: 'claude', model: pickerModel, reasoningMode: 'high' });
  assert.equal(calls[0].cwd, path.join(dataDir, 'Workspaces', chat.id));
  assert.deepEqual(calls[0].history.map(({ role, text }) => [role, text]), visibleTurns);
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
