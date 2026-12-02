'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createProviderImport } = require('./provider-import');
const { createSessionStore } = require('./session-store');
const { createWorkspace } = require('./workspace');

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

test('Codex catalog reads its title index, deduplicates archives and excludes Convoke and child thread records', async t => {
  const options = fixture(t);
  const { dataDir, homes } = options;
  const dateDir = path.join(homes.codex, 'sessions', '2026', '09', '03');
  const standard = [codexMeta(uuid(1)), codexItem('developer', 'Invisible context'),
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
  assert.deepEqual(loaded.conversations[0].messages.map(message => [message.role, message.text, message.createdAt]),
    [['user', 'Preserve β in code.', timestamp], ['assistant', 'This is visible.', later]]);
});

test('Claude imports readable turns through workspace state, with persistent deduplication and continuation', async t => {
  const options = fixture(t);
  const { dataDir, homes } = options;
  const project = path.join(homes.claude, 'projects', 'fixture-project');
  const session = uuid(1);
  write(path.join(project, `${session}.jsonl`), [
    claudeItem(session, 10, 'user', 'Make an outline.'),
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
  await workspace.close();
  workspace = createWorkspace(optionsFor());
  assert.equal((await workspace.listProviderConversations({ providerId: 'claude' })).conversations[0].imported, true);
  assert.equal((await workspace.importProviderConversations(selected)).imported, 0);
  await workspace.refreshProviders();
  workspace.sendMessage({ id: chat.id, text: 'Continue the outline.' });
  await workspace.close();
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
  assert.equal((await importer.read('codex', [row.id], new Set())).conversations[0].messages[0].text, 'Included after the large record');
});
