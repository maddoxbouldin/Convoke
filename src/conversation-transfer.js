'use strict';

const fs = require('node:fs/promises');
const { createReadStream, constants } = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { writeConversationZip, openConversationZip } = require('./conversation-zip');
const { savedVersions } = require('./message-versions');

const format = 'Convoke conversation transfer';
const version = 1;
const chatId = /^[a-z0-9_-]{1,100}$/i;
const attachmentId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const assetFilename = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.[a-z0-9]{1,12}$/i;
const nativeProviders = new Set(['codex', 'claude']);
const manifestName = 'manifest.json';
const chatEntry = id => `conversations/${id}.json`;
const attachmentEntry = id => `attachments/${id}.blob`;
const mediaEntry = filename => `media/${filename}`;
const nativeEntry = ({ provider, relativePath }) => `native/${provider}/${relativePath}`;

function attachmentIds(conversations) {
  const ids = new Set();
  for (const chat of conversations) {
    for (const lane of [chat, ...(chat.agentChats ?? [])]) {
      for (const history of [lane, ...savedVersions(lane)]) {
        for (const entry of [...history.messages, ...(history.queuedMessages ?? [])]) {
          for (const file of entry.attachments ?? []) if (attachmentId.test(file.id)) ids.add(file.id);
        }
      }
    }
  }
  return ids;
}

function uniqueStrings(entries, pattern, label) {
  if (!Array.isArray(entries) || entries.some(entry => typeof entry !== 'string' || !pattern.test(entry)) ||
    new Set(entries).size !== entries.length) throw new Error(`Invalid ${label} in conversation ZIP.`);
  return entries;
}

function validLane(lane) {
  const messages = list => Array.isArray(list) && list.every(row => row && typeof row.id === 'string' &&
    typeof row.text === 'string' && (row.attachments == null || Array.isArray(row.attachments) &&
      row.attachments.every(file => file && typeof file.id === 'string')));
  const runs = list => Array.isArray(list) && list.every(run => run && typeof run.id === 'string' &&
    Array.isArray(run.events) && Array.isArray(run.agents));
  const versions = list => Array.isArray(list) && list.every(group => group && Array.isArray(group.editions) &&
    group.editions.every(edition => edition && (!edition.history || messages(edition.history.messages) && runs(edition.history.runs))));
  return Boolean(lane && messages(lane.messages) && runs(lane.runs) &&
    (lane.queuedMessages == null || messages(lane.queuedMessages)) &&
    (lane.messageVersions == null || versions(lane.messageVersions)));
}

function validateChat(chat, id) {
  if (!validLane(chat) || chat.id !== id || typeof chat.title !== 'string' || !chat.settings?.lead ||
    !Array.isArray(chat.settings.workers) || (chat.agentChats != null && (!Array.isArray(chat.agentChats) || !chat.agentChats.every(validLane)))) {
    throw new Error('Invalid conversation record in ZIP.');
  }
  return chat;
}

async function readJson(zip, name, maxBytes) {
  const entry = zip.entries.get(name);
  if (!entry || entry.size > maxBytes) throw new Error('Missing or oversized conversation ZIP entry: ' + name);
  const chunks = [];
  for await (const chunk of await zip.open(name)) chunks.push(chunk);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch (error) { throw new Error('Invalid conversation ZIP entry: ' + name, { cause: error }); }
}

async function digestStream(stream) {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

async function hashFile(file) {
  return digestStream(createReadStream(file, { flags: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) }));
}

function sameStamp(stat, stamp) {
  return stat?.isFile() && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(field => String(stat[field]) === stamp?.[field]);
}

async function sameNativeSource(file) {
  const canonical = await fs.realpath(file.sourcePath);
  return path.relative(file.sourcePath, canonical) === '' && sameStamp(await statFile(file.sourcePath), file.stamp);
}

async function statFile(filename) {
  return fs.lstat(filename, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
}

async function verifiedOriginals(filename, files) {
  const zip = await openConversationZip(filename);
  const byEntry = new Map(files.map(item => [nativeEntry(item), item]));
  const eligible = [];
  try {
    for (const name of zip.entries.keys()) {
      const archived = await digestStream(await zip.open(name));
      const file = byEntry.get(name);
      if (!file || !await sameNativeSource(file).catch(() => false)) continue;
      const actual = await hashFile(file.sourcePath);
      if (actual === archived && await sameNativeSource(file)) eligible.push(file);
    }
  } finally { await zip.close(); }
  return eligible;
}

async function exportConversationTransfer(filename, { snapshot, attachmentDirectory, collectNative,
  collectMedia = async () => ({ files: [] }), moveOriginals = false, mayMove }) {
  const { conversations, projects } = snapshot;
  const { files = [], missing = [] } = await collectNative(conversations);
  const attachments = [];
  const absent = [];
  for (const id of attachmentIds(conversations)) {
    const source = path.join(attachmentDirectory, id + '.blob');
    if ((await statFile(source))?.isFile()) attachments.push({ id, source });
    else absent.push(id);
  }
  const records = files.map(({ provider, nativeId, relativePath, title, updatedAt, parentId, relationship }) =>
    ({ provider, nativeId, relativePath, title, updatedAt, parentId, relationship }));
  const { files: mediaFiles, missing: mediaMissing } = await collectMedia(conversations);
  const mediaNames = new Map();
  const media = mediaFiles.map(({ descriptor, sourcePath }) => {
    if (!mediaNames.has(sourcePath)) {
      const extension = path.extname(descriptor.filename).toLowerCase();
      mediaNames.set(sourcePath, randomUUID() + (/^\.[a-z0-9]{1,12}$/.test(extension) ? extension : '.bin'));
    }
    return { ...descriptor, filename: mediaNames.get(sourcePath) };
  });
  const manifest = { format, version, exportedAt: new Date().toISOString(), projects, chats: conversations.map(chat => chat.id),
    attachments: attachments.map(item => item.id), native: records, media };
  const staging = await fs.mkdtemp(path.join(path.dirname(filename), '.convoke-transfer-data-'));
  const prepared = [];

  async function* entries() {
    yield { name: manifestName, data: JSON.stringify(manifest) };
    for (const [index, chat] of conversations.entries()) {
      const source = path.join(staging, index + '.json');
      prepared.push(source);
      await fs.writeFile(source, JSON.stringify(chat), { mode: 0o600, flag: 'wx' });
      yield { name: chatEntry(chat.id), path: source };
    }
    for (const item of attachments) yield { name: attachmentEntry(item.id), path: item.source, compress: false };
    for (const [sourcePath, name] of mediaNames) yield { name: mediaEntry(name), path: sourcePath, compress: false };
    for (const item of files) yield { name: nativeEntry(item), path: item.sourcePath };
  }

  try { await writeConversationZip(filename, entries()); }
  finally {
    await Promise.allSettled(prepared.map(file => fs.rm(file, { force: true })));
    await fs.rmdir(staging).catch(() => {});
  }
  const warnings = [];
  if (absent.length) warnings.push(`${absent.length} saved attachment files could not be found.`);
  if (missing.length) warnings.push(`${missing.length} linked provider sessions could not be found.`);
  if (mediaMissing) warnings.push(`${mediaMissing} linked output files could not be included.`);
  let movedCount = 0;
  if (moveOriginals) {
    const originals = files.filter(file => file.provider === 'codex');
    try {
      const verified = await verifiedOriginals(filename, originals);
      if (await mayMove()) {
        for (const item of verified) {
          try {
            if (!await sameNativeSource(item)) continue;
            await fs.unlink(item.sourcePath);
            movedCount++;
          } catch { /* A locked or changed original remains on this device. */ }
        }
      }
      if (movedCount !== originals.length) warnings.push(`${originals.length - movedCount} Codex session files were left in place because they are in use, changed, or could not be removed.`);
    } catch {
      warnings.push('The ZIP was written, but verification failed. All original files were kept.');
    }
  }
  return { conversationCount: conversations.length, nativeSessionCount: nativeSessionCount(records), movedCount, warnings };
}

function nativeSessionCount(files) {
  return new Set(files.map(item => `${item.provider}:${item.nativeId.toLowerCase()}`)).size;
}

async function installEntry(zip, name, destination) {
  const temporary = path.join(path.dirname(destination), '.convoke-restore-' + randomUUID());
  const handle = await fs.open(temporary, 'wx', 0o600);
  try {
    await pipeline(await zip.open(name), handle.createWriteStream({ flush: true }));
    const current = await statFile(destination);
    if (current) {
      if (!current.isFile()) throw new Error('The restore destination is not a regular file.');
      const [before, restored] = await Promise.all([hashFile(destination), hashFile(temporary)]);
      return before === restored ? 'identical' : 'conflict';
    }
    // Exclusive installation leaves files created by another application intact.
    try { await fs.link(temporary, destination); }
    catch (error) {
      // Filesystems without hard links still support exclusive installation.
      if (!['ENOTSUP', 'ENOSYS', 'EPERM', 'EXDEV'].includes(error.code)) throw error;
      await fs.copyFile(temporary, destination, constants.COPYFILE_EXCL);
    }
    return 'created';
  } finally {
    await handle.close().catch(() => {});
    await fs.rm(temporary, { force: true });
  }
}

async function importConversationTransfer(filename, { attachmentDirectory, mediaDirectory, restoreMedia = () => {},
  nativeDestination, rebaseLinks, installConversations, importUnlistedCodex, restoreCodexTitles = async () => {} }) {
  const zip = await openConversationZip(filename);
  const created = [];
  let installed = false;
  try {
    const manifest = await readJson(zip, manifestName, 32 * 1024 * 1024);
    if (manifest?.format !== format || manifest.version !== version || !Array.isArray(manifest.projects) ||
      !manifest.projects.every(project => typeof project?.id === 'string' && chatId.test(project.id) && typeof project.name === 'string') ||
      !Array.isArray(manifest.native)) throw new Error('This file is not a supported Convoke conversation ZIP.');
    const ids = uniqueStrings(manifest.chats, chatId, 'chat IDs');
    const attachments = uniqueStrings(manifest.attachments, attachmentId, 'attachment IDs');
    const media = manifest.media ?? [];
    if (!Array.isArray(media) || media.some(item => !ids.includes(item?.conversationId) || typeof item.filename !== 'string' ||
      !assetFilename.test(item.filename))) throw new Error('Invalid linked output files in conversation ZIP.');
    const mediaFiles = new Set(media.map(item => item.filename));
    const native = manifest.native;
    for (const item of native) {
      if (!nativeProviders.has(item?.provider) || typeof item.nativeId !== 'string' || !chatId.test(item.nativeId) ||
        typeof item.relativePath !== 'string') throw new Error('Invalid native session in conversation ZIP.');
    }
    const entryNames = [manifestName, ...ids.map(chatEntry), ...attachments.map(attachmentEntry), ...native.map(nativeEntry),
      ...Array.from(mediaFiles, mediaEntry)];
    if (new Set(entryNames).size !== entryNames.length || entryNames.length !== zip.entries.size || !entryNames.every(name => zip.entries.has(name))) {
      throw new Error('The conversation ZIP contents do not match its manifest.');
    }
    const conversations = [];
    for (const id of ids) conversations.push(validateChat(await readJson(zip, chatEntry(id), 512 * 1024 * 1024), id));
    const wanted = attachmentIds(conversations);
    if (attachments.some(id => !wanted.has(id))) throw new Error('The ZIP contains unreferenced attachments.');
    if (attachments.length) {
      await fs.mkdir(attachmentDirectory, { recursive: true });
      if (!(await fs.lstat(attachmentDirectory)).isDirectory()) throw new Error('The Convoke attachment folder is unavailable.');
    }
    for (const id of attachments) {
      const destination = path.join(attachmentDirectory, id + '.blob');
      const result = await installEntry(zip, attachmentEntry(id), destination);
      if (result === 'conflict') throw new Error('An attachment with the same ID contains different data. No chats were imported.');
      if (result === 'created') created.push(destination);
    }
    if (media.length) {
      await fs.mkdir(mediaDirectory, { recursive: true });
      if (!(await fs.lstat(mediaDirectory)).isDirectory()) throw new Error('The linked output folder is unavailable.');
      for (const name of mediaFiles) {
        const destination = path.join(mediaDirectory, name);
        const result = await installEntry(zip, mediaEntry(name), destination);
        if (result === 'conflict') throw new Error('A restored output file has the same ID and different data. No chats were imported.');
        if (result === 'created') created.push(destination);
      }
    }
    restoreMedia(conversations, media);
    const restored = [];
    const newNative = [];
    let conflicts = 0;
    for (const item of native) {
      const destination = await nativeDestination(item);
      const result = await installEntry(zip, nativeEntry(item), destination);
      if (result === 'created') {
        created.push(destination);
        newNative.push(item);
      }
      if (result === 'conflict') conflicts++;
      else restored.push(item);
    }
    const projects = manifest.projects;
    const links = await rebaseLinks(conversations, restored, projects);
    const imported = await installConversations({ conversations, projects });
    installed = true;
    const warnings = [];
    if (conflicts) warnings.push(`${conflicts} existing provider transcripts were kept because they have different contents.`);
    if (links?.missingProjects) warnings.push(`${links.missingProjects} project folders are unavailable on this device and can be linked again in Convoke.`);
    try {
      const titles = await restoreCodexTitles(newNative);
      if (titles?.unavailable) warnings.push('Some titles may appear after Codex refreshes its session index.');
    } catch { warnings.push('Some titles may appear after Codex refreshes its session index.'); }
    const extras = await importUnlistedCodex(restored).catch(() => {
      warnings.push('The Codex transcripts were restored. Some could not be listed in Convoke automatically.');
      return 0;
    });
    return { conversationCount: imported.migrated + extras, skippedCount: imported.skipped, nativeSessionCount: nativeSessionCount(restored), warnings };
  } finally {
    try { await zip.close(); }
    finally { if (!installed) await Promise.allSettled(created.map(file => fs.rm(file, { force: true }))); }
  }
}

module.exports = { exportConversationTransfer, importConversationTransfer };
