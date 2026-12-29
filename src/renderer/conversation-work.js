'use strict';

(() => {
  const openTurns = new Set();
  const liveLabels = new Map();
  let clock;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function icon(name, className) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS(svg.namespaceURI, 'use');
    use.setAttribute('href', '#i-' + name);
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', className);
    svg.append(use);
    return svg;
  }

  function workDates(run, agentId, report) {
    if (!report) return { startedAt: Date.parse(run.createdAt), endedAt: Date.parse(run.finishedAt) };
    const events = (run.events ?? []).filter(event => event.agentId === agentId);
    const started = events.find(event => event.type === 'agent_status' && ['running', 'planning'].includes(event.status)) ??
      events.find(event => event.type === 'provider_call_started');
    const ended = events.findLast(event => event.type === 'agent_status' && ['completed', 'cancelled', 'failed', 'waiting_for_input'].includes(event.status)) ??
      events.findLast(event => event.type === 'provider_call_finished');
    return { startedAt: Date.parse(started?.at ?? run.createdAt), endedAt: Date.parse(ended?.at ?? run.finishedAt) };
  }

  function updateClock() {
    const now = Date.now();
    for (const [label, startedAt] of liveLabels) {
      if (!label.isConnected) {
        liveLabels.delete(label);
        continue;
      }
      const text = window.convokeResponseActivity.workLabel(Math.max(0, now - startedAt), true);
      if (label.textContent !== text) label.textContent = text;
    }
    if (!liveLabels.size) {
      clearInterval(clock);
      clock = undefined;
    }
  }

  function renderLive({ run, agentId, report }) {
    const { startedAt } = workDates(run, agentId, report);
    const elapsed = Number.isFinite(startedAt) ? Math.max(0, Date.now() - startedAt) : null;
    const text = elapsed == null ? 'Working' : window.convokeResponseActivity.workLabel(elapsed, true);
    const label = element('p', 'response-activity-toggle response-work-clock', text);
    if (elapsed != null) {
      liveLabels.set(label, startedAt);
      clock ??= setInterval(updateClock, 1000);
    }
    return label;
  }

  function create() {
    const turnViews = new Map();

    function renderTurn(key, record, { openSource, makeChatLink, makeSteerMessage, formatMarkup }) {
      const { run, agentId, text, steers, report } = record;
      if (!run) return null;
      const activity = window.convokeResponseActivity;
      const revision = JSON.stringify([run.status, run.finishedAt, Boolean(run.activityDeferred), run.events?.length, run.events?.at(-1)?.updatedAt, steers]);
      const previous = turnViews.get(key);
      const unchanged = previous?.revision === revision && previous.agentId === agentId && previous.text === text;
      const { startedAt, endedAt } = workDates(run, agentId, report);
      const exactElapsed = endedAt >= startedAt ? endedAt - startedAt : null;
      let info = record.workInfo ?? (unchanged ? previous.info : undefined);
      if (exactElapsed === null || steers?.length) info ??= activity.historyInfo({ ...record, omitTranscript: true });
      const entry = { revision, agentId, text, info, openSource, makeChatLink, makeSteerMessage, formatMarkup };
      turnViews.delete(key);
      turnViews.set(key, entry);
      if (turnViews.size > 800) turnViews.delete(turnViews.keys().next().value);
      const elapsed = exactElapsed ?? info?.elapsed;
      if (elapsed == null && !info?.hasWork) return null;
      if (info && !info.hasWork) return element('p', 'response-activity-toggle response-work-clock', activity.workLabel(elapsed));

      const previousBox = previous?.box?.deref();
      if (previousBox && unchanged && previous.openSource === openSource && previous.makeChatLink === makeChatLink &&
          previous.formatMarkup === formatMarkup && previous.makeSteerMessage === makeSteerMessage) {
        entry.box = previous.box;
        return previousBox;
      }
      const box = element('details', 'response-activity-history');
      const toggle = element('summary', 'response-activity-toggle');
      const body = element('div', 'response-activity-history-body');
      toggle.append(element('span', 'response-activity-label', activity.workLabel(elapsed)),
        icon('chevron-right', 'response-activity-caret'));
      box.append(toggle, body);
      box.dataset.workHistory = '';
      box.open = previousBox?.open ?? openTurns.has(key);
      entry.box = new WeakRef(box);
      let populated = false;
      function populate() {
        if (populated) return;
        populated = true;
        if (run.activityDeferred) {
          const notice = element('p', 'response-work-empty', 'Loading activity…');
          notice.setAttribute('role', 'status');
          body.replaceChildren(notice);
          // The reply redraws with the full turn once it arrives.
          window.convoke.loadRunActivity(run.activityDeferred).catch(() => {
            populated = false;
            notice.textContent = 'Could not load this activity. Close and reopen to try again.';
          });
          return;
        }
        const { body: work } = activity.history({ run, agentId, text, steers, key: key + '/work', openSource, makeChatLink, makeSteerMessage,
          formatMarkup, formatAnswer: record.formatAnswer, omitTranscript: true });
        if (work) body.append(...work.childNodes);
        else body.append(element('p', 'response-work-empty', 'No additional activity details.'));
      }
      if (box.open) populate();
      box.addEventListener('toggle', () => {
        if (!box.isConnected) return;
        if (box.open) {
          openTurns.add(key);
          populate();
        } else openTurns.delete(key);
      });
      return box;
    }

    return { renderTurn };
  }

  window.convokeConversationWork = { create, renderLive };
})();
