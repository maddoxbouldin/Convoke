'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { digest } = require('../native-conversations');
const { usageWindow } = require('./capabilities');

const minute = 60_000;
const periods = new Map([
  ['five_hour', ['5h', 300]], ['seven_day', ['Weekly', 10080]],
  ['seven_day_opus', ['Weekly · Opus', 10080]], ['seven_day_sonnet', ['Weekly · Sonnet', 10080]],
]);

function identity(auth) {
  if (!auth?.email) return null;
  return digest(JSON.stringify([auth.email, auth.orgId, auth.profileSubscriptionType || auth.subscriptionType, auth.apiProvider]));
}

// Claude's /usage command can succeed with rate_limits: null when the usage
// service throttles it. Don't issue another network request after every turn.
function createClaudeQuota(dataDir, now = Date.now, onObserve) {
  const file = dataDir && path.join(dataDir, 'claude-usage-cache.json');
  const live = new Map();
  let cache;

  function observe(auth, info) {
    const key = identity(auth);
    const period = periods.get(info?.rateLimitType);
    if (!key || !period || !Number.isFinite(info.resetsAt)) return;
    const reset = info.resetsAt * 1000;
    if (reset <= now() || reset > now() + period[1] * minute + minute) return;
    const fraction = info.status === 'rejected' ? 1 : info.utilization;
    if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) return;
    const row = usageWindow(...period, fraction * 100, new Date(reset).toISOString());
    live.set(info.rateLimitType, { key, at: now(), row });
    // Only the account whose limits are on screen may update them right away.
    if (cache?.key === key) onObserve?.(row);
  }

  async function read(auth, request, { fresh = false } = {}) {
    const key = identity(auth);
    if (!key) return request();
    if (!cache && file) {
      try {
        const saved = JSON.parse(await fs.readFile(file, 'utf8'));
        if (saved.key === key && Array.isArray(saved.windows) && Number.isFinite(saved.at) &&
            Number.isFinite(saved.next) && Number.isInteger(saved.failures) && saved.failures >= 0 &&
            saved.at <= now() && saved.next <= now() + 30 * minute) cache = saved;
      } catch { /* First run or damaged cache. Ask Claude directly. */ }
    }
    if (cache?.key !== key) cache = { key, at: 0, next: 0, windows: [], failures: 0 };
    const start = now();
    // A finished turn or a click on Refresh wants newer numbers than the timer
    // would ask for. A failing service still gets its full backoff.
    if (start >= cache.next || fresh && !cache.failures && start - cache.at >= 20_000) {
      let report;
      try { report = await request(); }
      catch (error) {
        if (error.name === 'AbortError' && !cache.windows.length && !live.size) throw error;
        report = { status: 'unavailable', windows: [] };
      }
      if (report.status === 'ready' && report.windows.length) {
        cache = { key, at: start, windows: report.windows, failures: 0, next: start + 1.5 * minute };
      } else {
        if (report.message && !report.transient) return report;
        const failures = Math.min(4, (cache.failures || 0) + 1);
        cache = { ...cache, failures, next: start + Math.min(16, 2 ** failures) * minute };
      }
      if (file) await fs.writeFile(file, JSON.stringify(cache), { mode: 0o600 }).catch(() => {});
    }

    const windows = cache.windows.filter(row => row && typeof row.label === 'string' &&
      Number.isFinite(row.remainingPercent) && row.remainingPercent >= 0 && row.remainingPercent <= 100 &&
      now() - cache.at < 60 * minute && (!row.resetAt || Date.parse(row.resetAt) > now()));
    let cached = windows.length;
    for (const { key: owner, at, row } of live.values()) {
      if (owner !== key || at < cache.at || now() - at >= 60 * minute || Date.parse(row.resetAt) <= now()) continue;
      const index = windows.findIndex(item => item.label === row.label);
      if (index < 0) windows.push(row);
      else { windows[index] = row; cached--; }
    }
    if (!windows.length) return { status: 'unavailable', windows,
      message: 'Claude hasn’t returned usage limits yet. Convoke will retry automatically.' };
    if (cache.failures && cached) return { status: 'stale', windows,
      message: 'Claude couldn’t refresh usage. Showing the last reported limits.' };
    return { status: 'ready', windows };
  }
  return { read, observe };
}

module.exports = { createClaudeQuota };
