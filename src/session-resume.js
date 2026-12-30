'use strict';

// Which interrupted turns get continued: those cut off by Convoke closing or
// crashing, those that lost the internet, and those whose agent failed on its own.
//
// The message is deliberately plain, so the agent carries on with its work
// instead of investigating what happened.
const continueMessage = 'Continue.';
const maxRestarts = 3;
const restartDelays = [3_000, 15_000, 60_000];
// A restarted turn that lasted this long was working again, so it counts afresh.
const healthyRunMs = 10 * 60_000;
const queueNotices = ['Saved locally until you continue.', 'The previous turn failed.'];
// A turn still waiting for a connection after this long is left alone.
const connectionWaitLimitMs = 24 * 60 * 60_000;
// The connection to the model was lost. These wait until it is back.
const connectionLost = /\b(ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|ETIMEDOUT|ERR_(INTERNET_DISCONNECTED|NETWORK_CHANGED|NETWORK_IO_SUSPENDED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|TIMED_OUT|CONNECTION_\w+))\b|connection (error|dropped|closed|reset|refused|timed out|lost)|unable to connect|could not reach|failed to (connect|fetch)|fetch failed|network (error|is unreachable|changed)|socket (hang ?up|closed)|other side closed|stream (disconnected|ended before)|stopped sending data|error sending request|request timed out|timed out connecting|workspace routing discovery|aborted due to timeout|^terminated$/i;
// The service is having trouble. This usually clears, but it can take a while.
const serviceTrouble = /overloaded|internal server error|service unavailable|bad gateway|gateway time-?out|too many requests|rate[ -]limit|server_error|at capacity|temporarily unavailable|\bHTTP (429|500|502|503|504|529)\b|API Error: (429|500|502|503|504|529)\b/i;
const reconnectDelays = [3_000, 15_000, 60_000, 180_000, 300_000, 600_000];
const serviceDelays = [15_000, 60_000, 300_000, 900_000, 1_800_000];

// Another attempt cannot fix these; someone has to act first.
const needsPerson = /\b(sign(ed)?|log(ged)?)[ -]?in\b|authenticat|unauthori[sz]ed|forbidden|api[ -]key|credit|billing|quota|usage limit|not installed|unknown model|model\b.{0,60}\b(not found|unavailable|not supported|does not exist)|context (window|length)|prompt is too long|invalid request|\b40[0-4]\b|content policy|already (running|working)/i;

function earlierRestarts(run, now) {
  return now - Date.parse(run.createdAt) > healthyRunMs ? 0 : run.recovery ?? 0;
}

// A turn Convoke was running when the person quit, restarted or updated it.
function closedMarker(run) {
  return { reason: 'closed', attempt: run.recovery ?? 0 };
}

// A turn still marked running at startup, so Convoke never got to stop it.
function crashMarker(run, now = Date.now()) {
  const restarts = earlierRestarts(run, now);
  if (restarts < maxRestarts) return { reason: 'crash', attempt: restarts + 1 };
}

// Offline turns have their own setting. With it off they are ordinary failures.
function failureMarker(run, message, { now = Date.now(), delays, reconnect = false, crashRecovery = true, progressed = false } = {}) {
  const text = String(message ?? '');
  // A plain rate limit clears by itself, even when the message mentions credit.
  const throttled = /\bHTTP 429\b/.test(text);
  if (!throttled && needsPerson.test(text)) return;
  const reason = reconnect && connectionLost.test(text) ? 'offline' : crashRecovery ? 'failure' : null;
  if (!reason) return;
  // Getting work done before the connection dropped means it is not stuck in a loop.
  const restarts = reason === 'offline' && progressed ? 0 : earlierRestarts(run, now);
  const schedule = delays ?? (reason === 'offline' ? reconnectDelays
    : throttled || serviceTrouble.test(text) ? serviceDelays : restartDelays);
  if (restarts >= schedule.length) return;
  return { reason, attempt: restarts + 1, notBefore: now + schedule[restarts], ...(reason === 'offline' && { since: now }) };
}

// The toggle that was on when the turn stopped must still be on.
function markerAllowed(marker, { sessionTracking, crashRecovery, reconnect } = {}) {
  if (marker.reason === 'closed') return sessionTracking === true;
  if (marker.reason === 'offline') return reconnect === true && !(Date.now() - marker.since > connectionWaitLimitMs);
  if (marker.reason === 'failure') return crashRecovery === true;
  return sessionTracking === true || crashRecovery === true;
}

module.exports = { continueMessage, connectionWaitLimitMs, maxRestarts, queueNotices, closedMarker, crashMarker, failureMarker, markerAllowed };
