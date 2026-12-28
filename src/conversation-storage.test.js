const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createConversationStorage } = require('./conversation-storage');
const { createSessionStore } = require('./session-store');

async function fixture(t) {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-conversation-storage-'));
  t.after(() => fs.rm(sandbox, { recursive: true, force: true }));
  const root = await fs.realpath(sandbox);
  const makeFolder = async name => {
    const directory = path.join(root, name);
    await fs.mkdir(directory);
    return directory;
  };
  return { root, profile: await makeFolder('profile'), makeFolder };
}

function save(folder, conversations, projects = []) {
  const store = createSessionStore(folder);
  store.save({ ...store.load(), conversations, projects });
}

function chat(id, fields = {}) {
  return { id, title: id, messages: [], runs: [], ...fields };
}

test('changing folders remembers the legacy session file and migrates only selected original chat records', async t => {
  const { profile, makeFolder } = await fixture(t);
  const target = await makeFolder('destination');
  const selected = chat('selected', {
    projectId: 'project', archived: true, updatedAt: '2026-12-01T10:00:00Z',
    messages: [{ role: 'user', content: 'Keep my chat intact', attachments: [{ id: 'attachment' }] }],
    agentChats: [{ id: 'worker', runs: [], messages: [{ role: 'assistant', content: 'Worker result' }] }],
  });
  const oldOnly = chat('leave-in-source');
  const duplicate = chat('duplicate');
  const project = { id: 'project', name: 'Selected project', folder: profile };
  save(profile, [selected, oldOnly, duplicate], [project]);
  save(target, [{ ...duplicate, title: 'Existing local copy' }]);
  const original = await fs.readFile(path.join(profile, 'sessions.json'));
  const originalTarget = await fs.readFile(path.join(target, 'sessions.json'));
  const first = createConversationStorage(profile);
  assert.equal(first.directory, profile);
  assert.equal(first.hasPreviousDirectories, false);
  assert.deepEqual(await first.status([]), { directory: profile, previousCount: 0, unavailable: [] });
  let checked = false;
  assert.equal(await first.changeDirectory(target, () => { checked = true; }), target);
  assert.equal(checked, true);
  assert.equal(first.directory, profile, 'an already-mounted workspace keeps its directory until restart');

  const reopened = createConversationStorage(profile);
  const active = createSessionStore(target).load().conversations;
  assert.equal(reopened.directory, target);
  assert.equal(reopened.hasPreviousDirectories, true);
  assert.equal(reopened.isStorageDirectory(profile), true);
  assert.equal(reopened.isStorageDirectory(target), true);
  assert.equal(reopened.isStorageDirectory(path.join(target, 'other')), false);
  assert.deepEqual(await reopened.status(active), { directory: target, previousCount: 2, unavailable: [] });
  const { conversations } = await reopened.migrationCandidates(active);
  assert.deepEqual(conversations.map(item => item.id), ['selected', 'leave-in-source']);
  assert.equal(conversations[0].project, 'Selected project');
  assert.equal(conversations[0].archived, true);
  assert.deepEqual(await reopened.readSelected([conversations[0]], active), { conversations: [selected], projects: [project] });
  assert.deepEqual(await reopened.readSelected([conversations[0]], [...active, selected]), { conversations: [], projects: [] });
  assert.deepEqual(await reopened.previousConversationData(), { conversations: [selected, oldOnly, duplicate], unavailable: [] });
  assert.deepEqual(await fs.readFile(path.join(profile, 'sessions.json')), original);
  assert.deepEqual(await fs.readFile(path.join(target, 'sessions.json')), originalTarget);
});

test('migration chooses the latest prior copy and rejects unknown source tokens', async t => {
  const { profile, makeFolder } = await fixture(t);
  const second = await makeFolder('second');
  const third = await makeFolder('third');
  save(profile, [chat('duplicate', { title: 'Earlier', updatedAt: '2025-01-01' }), chat('legacy')]);
  save(second, [chat('duplicate', { title: 'Latest', updatedAt: '2026-01-01' })]);
  await createConversationStorage(profile).changeDirectory(second);
  await createConversationStorage(profile).changeDirectory(third);
  const current = createConversationStorage(profile);
  const { conversations } = await current.migrationCandidates([]);
  assert.deepEqual(conversations.map(item => item.title), ['Latest', 'legacy']);
  const [selected] = conversations;
  assert.deepEqual((await current.readSelected([selected, selected], [])).conversations.map(item => item.title), ['Latest']);
  await assert.rejects(current.readSelected([{ ...selected, sourceId: 'unconfigured' }], []), /no longer available/);
  assert.equal((await current.previousConversationData()).conversations.length, 3);
  await current.changeDirectory(profile);
  const defaultMount = createConversationStorage(profile);
  assert.equal(defaultMount.directory, profile);
  assert.equal(defaultMount.hasPreviousDirectories, true);
});

test('unavailable prior locations are surfaced without creating them or hiding other chats', async t => {
  const { profile, makeFolder } = await fixture(t);
  const second = await makeFolder('second');
  const third = await makeFolder('third');
  save(profile, [chat('legacy')]);
  await createConversationStorage(profile).changeDirectory(second);
  await createConversationStorage(profile).changeDirectory(third);
  await fs.rmdir(second);
  const current = createConversationStorage(profile);
  const { conversations, unavailable } = await current.migrationCandidates([]);
  assert.deepEqual(conversations.map(item => item.id), ['legacy']);
  assert.deepEqual(unavailable, [second]);
  assert.deepEqual(await current.status([]), { directory: third, previousCount: 1, unavailable: [second] });
  assert.deepEqual((await current.previousConversationData()).unavailable, [second]);
  await assert.rejects(fs.stat(second), { code: 'ENOENT' });
});

test('invalid targets and a failed pre-commit guard keep the prior storage setting', async t => {
  const { root, profile, makeFolder } = await fixture(t);
  const invalid = await makeFolder('invalid');
  const valid = await makeFolder('valid');
  await fs.writeFile(path.join(invalid, 'sessions.json'), '{invalid');
  const storage = createConversationStorage(profile);
  await assert.rejects(storage.changeDirectory(invalid), /could not read its session file/);
  await assert.rejects(storage.changeDirectory(path.join(root, 'missing')), { code: 'ENOENT' });
  await assert.rejects(storage.changeDirectory(valid, () => { throw new Error('A turn is running'); }), /A turn is running/);
  assert.equal(createConversationStorage(profile).directory, profile);
  assert.deepEqual(await fs.readdir(profile), []);
  assert.deepEqual(await fs.readdir(valid), []);
  assert.equal(await storage.changeDirectory(valid), valid);
});

test('separate profiles cannot mount the same custom conversation directory at once', async t => {
  const { profile, makeFolder } = await fixture(t);
  const otherProfile = await makeFolder('other-profile');
  const target = await makeFolder('destination');
  await createConversationStorage(profile).changeDirectory(target);
  await createConversationStorage(otherProfile).changeDirectory(target);
  const first = createConversationStorage(profile);
  const second = createConversationStorage(otherProfile);
  await first.acquire();
  try {
    await assert.rejects(second.acquire(), /Another Convoke instance/);
    assert.equal((await fs.readdir(target)).length, 1, 'a rejected mount removes its own marker');
  } finally {
    await first.release();
  }
  await second.acquire();
  await second.release();
  assert.deepEqual(await fs.readdir(target), []);
});

test('Windows checks the process creation token as well as the PID', { skip: process.platform !== 'win32' }, async t => {
  const { profile } = await fixture(t);
  const owner = createConversationStorage(profile);
  await owner.acquire();
  const [name] = await fs.readdir(profile);
  const marker = path.join(profile, name);
  const token = await fs.readFile(marker, 'utf8');
  assert.match(token, /^[0-9a-f]{16}$/);
  const contender = createConversationStorage(profile);
  await assert.rejects(contender.acquire(), /Another Convoke instance/);
  await fs.writeFile(marker, 'partial');
  await assert.rejects(contender.acquire(), /Another Convoke instance/);
  await fs.writeFile(marker, '');
  await assert.rejects(contender.acquire(), /Another Convoke instance/);
  const previousCreation = BigInt('0x' + token) - 1n;
  await fs.writeFile(marker, previousCreation.toString(16).padStart(16, '0'));
  await contender.acquire();
  await contender.release();
  await owner.release();
});

test('Windows ignores a legacy marker that predates the live process using its PID', { skip: process.platform !== 'win32' }, async t => {
  const { profile } = await fixture(t);
  const storage = createConversationStorage(profile);
  await storage.acquire();
  const [name] = await fs.readdir(profile);
  await storage.release();
  const legacy = path.join(profile, 'old-marker');
  await fs.writeFile(legacy, '');
  // Ensure the filesystem age difference exceeds the legacy timestamp precision allowance.
  await new Promise(resolve => setTimeout(resolve, 2200));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  await once(child, 'spawn');
  try {
    const recycledName = name.replace('-' + process.pid + '-', '-' + child.pid + '-');
    await fs.rename(legacy, path.join(profile, recycledName));
    await storage.acquire();
    await storage.release();
    assert.deepEqual(await fs.readdir(profile), [recycledName]);
  } finally {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
});

test('migrated chats keep the access permissions saved for their old folder', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-access-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile'), target = path.join(root, 'target');
  await fs.mkdir(profile);
  await fs.mkdir(target);
  await fs.writeFile(path.join(profile, 'sessions.json'), JSON.stringify({ version: 1, projects: [],
    accessSettings: { accessMode: 'full', reviewCommands: false, safetyReviewer: null },
    conversations: [{ id: 'recent', settings: { lead: { provider: 'codex' } }, messages: [], runs: [] }] }));
  await createConversationStorage(profile).changeDirectory(target);
  const storage = createConversationStorage(profile);
  const { conversations: [listed] } = await storage.migrationCandidates();
  const { conversations: [chat] } = await storage.readSelected([{ id: listed.id, sourceId: listed.sourceId }]);
  assert.equal(chat.settings.accessMode, 'full');
  assert.deepEqual(chat.settings.lead, { provider: 'codex' });
});
