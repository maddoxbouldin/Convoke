'use strict';

const path = require('node:path');
const os = require('node:os');

const homeVariables = { codex: 'CODEX_HOME', claude: 'CLAUDE_CONFIG_DIR' };
const providerIdPattern = /^[a-z][a-z0-9-]{0,95}$/;

// A CLI-reported directory takes precedence over environment defaults, e.g.
// Claude Code's auth status.configDirectory when managed settings select a home.
// Resolve relative environment overrides against the same cwd as the CLI.
function providerSessionRoot(provider, { reportedHome, cwd = process.cwd() } = {}) {
  if (!Object.hasOwn(homeVariables, provider)) throw new Error('Unknown session provider.');
  const home = reportedHome || process.env[homeVariables[provider]] || path.join(os.homedir(), '.' + provider);
  return path.resolve(cwd, home, 'convoke', 'sessions');
}

function convokeSessionRoot(dataDir, provider, cwd) {
  if (Object.hasOwn(homeVariables, provider)) {
    return providerSessionRoot(provider, { cwd: provider === 'codex' ? path.join(dataDir, 'provider-workspace') : cwd });
  }
  if (typeof provider !== 'string' || !providerIdPattern.test(provider)) throw new Error('Unknown session provider.');
  return path.resolve(dataDir, 'provider-sessions', provider, 'convoke', 'sessions');
}

module.exports = { providerSessionRoot, convokeSessionRoot, providerIdPattern };
