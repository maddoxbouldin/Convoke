'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

async function writeJsonArchive(file, { metadata = {}, collectionKey, items }) {
  const temporary = path.join(path.dirname(file), '.convoke-archive-' + randomUUID() + '.tmp');
  const handle = await fs.open(temporary, 'wx');

  async function* contents() {
    const header = JSON.stringify(metadata, null, 2);
    yield (header === '{}' ? '{' : header.slice(0, -2) + ',') + '\n  ' + JSON.stringify(collectionKey) + ': [';
    let separator = '\n    ';
    for await (const item of items) {
      yield separator + (JSON.stringify(item) ?? 'null');
      separator = ',\n    ';
    }
    yield '\n  ]\n}\n';
  }

  try {
    await pipeline(contents(), handle.createWriteStream({ encoding: 'utf8', flush: true }));
    await fs.rename(temporary, file);
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

module.exports = { writeJsonArchive };
