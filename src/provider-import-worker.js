'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { createProviderImport } = require('./provider-import');

const importer = createProviderImport(workerData);
let currentPass;
let directoryCache;

parentPort.on('message', async ({ requestId, link, after, pass }) => {
  // Reuse the index across lookups within one poll. The next poll must see new
  // and moved rollouts, even when the provider did not update its database.
  if (pass !== currentPass) {
    currentPass = pass;
    directoryCache = new Map();
  }
  try {
    const result = await importer.linked('codex', link, { after, directoryCache });
    parentPort.postMessage({ requestId, result });
  } catch (error) {
    parentPort.postMessage({ requestId, error: error.message || 'Could not read the linked Codex history.' });
  }
});
