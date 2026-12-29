'use strict';

// How full the lead agent's context is, from the latest model call that
// reported it. Only recent turns are read, so long chats stay cheap to draw.
function contextUsage(chat, windowFor = () => undefined) {
  const runs = (chat?.runs ?? []).slice(-3).reverse();
  let latest;
  for (const run of runs) {
    latest = run.events?.findLast(event => event.type === 'usage' && event.agentId === 'lead' && event.context > 0);
    if (latest) break;
  }
  if (!latest) return null;
  // Providers that report the window do so with the call it applies to.
  let window;
  for (const run of runs) {
    window = run.events?.findLast(event => event.type === 'context_window' && event.tokens > 0 &&
      event.provider === latest.provider && event.model === latest.model)?.tokens;
    if (window) break;
  }
  window ||= windowFor(latest.provider, latest.model) || 0;
  const used = latest.context;
  const percent = window ? Math.min(100, Math.round(used / window * 100)) : null;
  return { used, window, percent };
}

function shortTokens(count) {
  if (count >= 999500) return Math.round(count / 100000) / 10 + 'M';
  return count >= 1000 ? Math.round(count / 1000) + 'k' : String(count);
}

function describeContext(usage) {
  if (!usage) return null;
  const { used, window, percent } = usage;
  return {
    label: percent === null ? shortTokens(used) : percent + '%',
    detail: percent === null ? shortTokens(used) + ' tokens' : `${shortTokens(used)} / ${shortTokens(window)} · ${percent}%`,
    title: percent === null ? `Context used: ${shortTokens(used)} tokens`
      : `Context used: ${shortTokens(used)} of ${shortTokens(window)} tokens (${percent}%)`,
    percent: percent ?? 0,
    high: percent >= 80,
  };
}

if (typeof module !== 'undefined') module.exports = { contextUsage, shortTokens, describeContext };