'use strict';

// Which interrupted turns get continued: those cut off by Convoke closing or
// crashing, and those whose agent failed on its own.
//
// The message is deliberately plain, so the agent carries on with its work
// instead of investigating what happened.
const continueMessage = 'Continue.';
const maxRestarts = 3;
const restartDelays = [3_000, 15_000, 60_000];
// A restarted turn that lasted this long was working again, so it counts afresh.
const healthyRunMs = 10 * 60_000;
const queueNotices = ['Saved locally until you continue.', 'The previous turn failed.'];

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

function failureMarker(run, message, { now = Date.now(), delays = restartDelays } = {}) {
  const restarts = earlierRestarts(run, now);
  if (restarts >= maxRestarts || needsPerson.test(message ?? '')) return;
  return { reason: 'failure', attempt: restarts + 1, notBefore: now + delays[restarts] };
}

// The toggle that was on when the turn stopped must still be on.
function markerAllowed(marker, { sessionTracking, crashRecovery } = {}) {
  if (marker.reason === 'closed') return sessionTracking === true;
  if (marker.reason === 'failure') return crashRecovery === true;
  return sessionTracking === true || crashRecovery === true;
}

module.exports = { continueMessage, maxRestarts, queueNotices, closedMarker, crashMarker, failureMarker, markerAllowed };
