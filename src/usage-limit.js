'use strict';

const quotaCodes = new Set(['usageLimitExceeded', 'usage_limit_exceeded', 'usage_limit_reached', 'insufficient_quota']);
const quotaMessage = /(?:^|\n)\s*(?:you(?:['’]ve| have) (?:hit|reached) your (?:(?:usage|session|weekly|rate) )?limit\b|you (?:hit|reached) your (?:(?:usage|session|weekly) limit|spend cap)\b|(?:your )?usage limit (?:was )?(?:reached|exceeded)\b|you(?:['’]re| are) out of extra usage\b|your workspace is out of credits\b)/i;
const spendOrCredits = /\b(?:spend cap|(?:workspace is )out of credits)\b/i;
const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function resetTime(value) {
  const time = typeof value === 'number' && Number.isSafeInteger(value) ? (value < 1e12 ? value * 1000 : value)
    : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : NaN;
  return time >= Date.UTC(2000, 0, 1) && time < Date.UTC(2100, 0, 1) ? time : undefined;
}

function resetFromCodexNotice(message, failedAt) {
  // Codex includes a date when its reset is on a different local day.
  const match = /\btry again at (?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})(?:st|nd|rd|th)?,\s*(\d{4})\s+)?(\d{1,2}):(\d{2})\s*(AM|PM)(?:\.|$)/i.exec(message);
  if (!match) return;
  const [, monthName, day, year, hour, minute, period] = match;
  if (+hour < 1 || +hour > 12 || +minute > 59) return;
  const date = new Date(failedAt);
  const month = monthName ? months.indexOf(monthName.toLowerCase()) : date.getMonth();
  const dayOfMonth = day ? Number(day) : date.getDate();
  const hours = +hour % 12 + (period.toUpperCase() === 'PM' ? 12 : 0);
  date.setFullYear(year ? Number(year) : date.getFullYear(), month, dayOfMonth);
  date.setHours(hours, +minute, 0, 0);
  if (date.getMonth() !== month || date.getDate() !== dayOfMonth || date.getHours() !== hours) return;
  // A repeated clock hour lacks enough information to pick the correct offset.
  const anHourLater = new Date(date.getTime() + 60 * 60_000);
  if (anHourLater.getHours() === hours && anHourLater.getMinutes() === +minute) return;
  return resetTime(date.getTime());
}

function detectUsageLimit(error, quota, failedAt = Date.now()) {
  let limited = false;
  let noTimedRecovery = false;
  const resetCandidates = [];
  for (let cause = error, depth = 0; cause && depth < 5; cause = cause.cause, depth++) {
    const message = typeof cause === 'string' ? cause : cause.message;
    if (!cause.usageLimit && !quotaCodes.has(cause.code) && !quotaMessage.test(message || '')) continue;
    limited = true;
    noTimedRecovery ||= spendOrCredits.test(message || '');
    const iso = /\b(?:try again (?:after|at)|resets?(?: at)?)\s+(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))/i.exec(message || '');
    resetCandidates.push(resetTime(cause.usageLimit?.resetAt), resetTime(iso?.[1]), resetFromCodexNotice(message || '', failedAt));
  }
  if (!limited) return null;
  if (noTimedRecovery) return {};

  const reportedResets = [];
  for (const window of quota?.windows ?? []) {
    if (window.remainingPercent !== 0) continue;
    const time = resetTime(window.resetAt);
    if (window.windowMinutes > 0 && time - window.windowMinutes * 60_000 > failedAt) continue;
    reportedResets.push(time);
  }
  const directResets = resetCandidates.filter(time => time >= failedAt - 60_000);
  if (!directResets.length && reportedResets.some(time => time === undefined)) return {};
  const reset = Math.max(...directResets, ...reportedResets.filter(time => time >= failedAt));
  return Number.isFinite(reset) ? { resetAt: new Date(reset).toISOString() } : {};
}

module.exports = { detectUsageLimit };
