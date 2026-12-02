'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const exec = require('node:util').promisify(execFile);

function localKeys(models, link) {
  const keys = new Set();
  const ambiguous = new Set();
  for (const model of models) {
    const key = model.modelKey;
    if (!key || model.type !== 'llm') continue;
    const onDevice = model.deviceIdentifier === null ||
      (typeof link?.deviceIdentifier === 'string' && model.deviceIdentifier === link.deviceIdentifier) ||
      (model.deviceIdentifier === undefined && model.verifiedLocalFile === true);
    (onDevice ? keys : ambiguous).add(key);
  }
  // LM Link can resolve the same key on different machines. A loaded remote alias can also shadow a local key.
  for (const peer of link?.peers || []) {
    for (const alias of peer.loadedModels || []) ambiguous.add(alias);
  }
  for (const id of ambiguous) keys.delete(id);
  return keys;
}

async function legacyFileExists(relativeFile) {
  if (typeof relativeFile !== 'string' || !relativeFile || path.isAbsolute(relativeFile)) return false;
  const home = os.homedir();
  for (const root of [path.join(home,'.lmstudio','models'), path.join(home,'.cache','lm-studio','models')]) {
    const file = path.resolve(root, relativeFile);
    if (!file.startsWith(root + path.sep)) continue;
    if (await fs.stat(file).then(s => s.isFile() && s.size > 0, () => false)) return true;
  }
  return false;
}

async function lmStudioInventory() {
  const home = os.homedir();
  const executable = process.platform === 'win32' ? 'lms.exe' : 'lms';
  const folders = [path.join(home,'.lmstudio','bin'),path.join(home,'.cache','lm-studio','bin'),
    ...(process.env.PATH || '').split(path.delimiter).map(p => p.replace(/^"|"$/g,''))];
  const cliError = 'Convoke needs the LM Studio CLI (lms) to verify which models are installed on this PC.';
  let cli;
  for (const dir of folders.filter(p => path.isAbsolute(p))) {
    const file = path.join(dir, executable);
    if (await fs.stat(file).then(s => s.isFile(), () => false)) { cli = file; break; }
  }
  if (!cli) throw new Error(cliError);
  async function read(args) {
    // Specifying the port and leaving host unset uses the CLI's local identity without starting a daemon.
    const { stdout } = await exec(cli,[...args,'--json','--port','1234'],{ windowsHide:true, timeout:5000, maxBuffer:4*1024*1024 });
    return JSON.parse(stdout);
  }
  const [inventory, status] = await Promise.allSettled([read(['ls','--llm']),read(['link','status'])]);
  if (inventory.status !== 'fulfilled' || !Array.isArray(inventory.value)) throw new Error(cliError);
  const models = await Promise.all(inventory.value.map(async m => {
    if (m.deviceIdentifier !== undefined) return m;
    // Before LM Link, the CLI returned the file path without a device field.
    return { ...m, verifiedLocalFile: await legacyFileExists(m.path) };
  }));
  return localKeys(models,status.status === 'fulfilled' ? status.value : null);
}

module.exports = { lmStudioInventory, localKeys };
