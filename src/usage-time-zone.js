'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Tokscale counts a day in the time zone saved in its settings. Use the same one,
// so a day in Convoke covers the same hours.
function tokscaleSettings({ env, platform, home }) {
  if (env.TOKSCALE_CONFIG_DIR) return [path.join(env.TOKSCALE_CONFIG_DIR, 'settings.json')];
  const folder = platform === 'win32' ? env.APPDATA || path.join(home, 'AppData', 'Roaming')
    : platform === 'linux' && env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [path.join(folder, 'tokscale', 'settings.json'),
    // Older Tokscale releases on macOS.
    ...(platform === 'darwin' ? [path.join(home, 'Library', 'Application Support', 'tokscale', 'settings.json')] : [])];
}

function tokscaleTimeZone({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  for (const file of tokscaleSettings({ env, platform, home })) {
    try {
      const zone = JSON.parse(fs.readFileSync(file, 'utf8'))?.scanner?.bucketTimezone;
      if (typeof zone !== 'string' || !zone) return undefined;
      return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
    } catch (error) {
      // A missing, half-written or unknown setting leaves this computer's time zone.
      if (error.code !== 'ENOENT') return undefined;
    }
  }
  return undefined;
}

module.exports = { tokscaleTimeZone };
