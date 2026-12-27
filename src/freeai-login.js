'use strict';

const { setTimeout: wait } = require('node:timers/promises');
const origin = 'https://www.freeai.com';

// FreeAI's agent device flow. Only the short comparison code crosses IPC.
// Both the device grant and the access token stay in the main process.
function createFreeAiLogin({ openExternal, connect, request = fetch, sleep = wait, now = Date.now }) {
  let current;
  function cancel({ code } = {}) {
    if (!current || (code !== undefined && current.code !== code)) return false;
    current.controller.abort();
    current = undefined;
    return true;
  }
  function check(attempt) {
    if (attempt !== current) throw new Error('FreeAI connection canceled.');
  }
  async function post(attempt, path, data, timeout) {
    const signal = AbortSignal.any([attempt.controller.signal, AbortSignal.timeout(timeout)]);
    try {
      const response = await request(origin + path, {
        method: 'POST', redirect: 'error', credentials: 'omit', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      });
      const result = await response.json().catch(() => null);
      check(attempt);
      if (response.ok && result) return result;
      if (data && response.status === 400 && result?.error) return { error: result.error };
      if (data && (response.status === 429 || response.status >= 500)) return { error: 'slow_down' };
    } catch {
      check(attempt);
      if (data) return { error: 'slow_down' };
    }
    throw new Error('Could not reach FreeAI. Try again or use an API token.');
  }
  async function start() {
    cancel();
    const attempt = current = { controller: new AbortController() };
    try {
      const grant = await post(attempt, '/api/cli/device?client=agent', undefined, 20000);
      check(attempt);
      const { device_code: device, user_code: code, interval, expires_in: seconds } = grant;
      const url = origin + '/cli/authorize?code=' + code;
      if (typeof code !== 'string' || !/^A-[A-Z]{4}-[A-Z]{4}$/.test(code) ||
          typeof device !== 'string' || !device || grant.verification_uri_complete !== url ||
          !Number.isSafeInteger(interval) || interval < 1 || interval > 120 ||
          !Number.isSafeInteger(seconds) || seconds <= interval) {
        throw new Error('FreeAI returned an invalid sign-in link. Try an API token instead.');
      }
      Object.assign(attempt, { code, device, delay: interval * 1000, expiry: now() + Math.min(1800, seconds) * 1000 });
      try { await openExternal(url); }
      catch { throw new Error('Could not open your browser. Try an API token instead.'); }
      check(attempt);
      return { code };
    } catch (error) {
      if (attempt === current) cancel();
      throw error;
    }
  }
  async function finish({ code } = {}) {
    const attempt = current;
    if (!code || code !== attempt?.code || attempt.polling) throw new Error('Start a new FreeAI connection.');
    attempt.polling = true;
    try {
      while (now() + attempt.delay < attempt.expiry) {
        await sleep(attempt.delay, undefined, { signal: attempt.controller.signal }).catch(() => check(attempt));
        check(attempt);
        const left = attempt.expiry - now();
        if (left <= 0) break;
        const result = await post(attempt, '/api/cli/token', { device_code: attempt.device }, Math.min(15000, left));
        check(attempt);
        if (now() >= attempt.expiry || result.error === 'expired_token') break;
        if (result.error === 'authorization_pending') continue;
        if (result.error === 'slow_down') { attempt.delay += 5000; continue; }
        if (result.error === 'access_denied') throw new Error('FreeAI connection declined.');
        if (result.token_type !== 'bearer' || typeof result.access_token !== 'string' ||
            !/^fai_[\w-]{32}$/.test(result.access_token)) throw new Error('FreeAI did not issue a valid token.');
        return connect({ kind: 'opencode-cli', freeai: true, apiKey: result.access_token });
      }
      throw new Error('The FreeAI sign-in link expired. Connect again to get a new code.');
    } finally {
      if (attempt === current) cancel();
    }
  }
  return { start, finish, cancel };
}

module.exports = { createFreeAiLogin };
