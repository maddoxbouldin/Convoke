'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// A desktop launcher's output reader can exit while Electron is still running.
function guardConsolePipes() {
  const failures = new Map();
  let diagnosticFile;

  function saveDiagnostics() {
    if (!diagnosticFile || !failures.size) return;
    const temporary = diagnosticFile + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporary, [...failures.values()].join('\n\n') + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, diagnosticFile);
    } catch {
      // Reporting a closed output pipe must never cause another console write.
      try { fs.unlinkSync(temporary); } catch {}
    }
  }

  for (const name of ['stdout', 'stderr']) {
    process[name].on('error', error => {
      if (error.code !== 'EPIPE') throw error;
      if (failures.has(name)) return;
      failures.set(name, '[' + new Date().toISOString() + '] ' + name + ' disconnected\n' +
        String(error.stack || error.message).slice(0, 2048));
      saveDiagnostics();
    });
  }
  return dataDir => {
    diagnosticFile = path.join(dataDir, 'console-pipe.log');
    saveDiagnostics();
  };
}

module.exports = { guardConsolePipes };
