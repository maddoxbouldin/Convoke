'use strict';

(() => {
  const openTurns = new Set();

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

  function create() {
    const turnViews = new Map();

    function renderTurn(key, record, { openSource, formatMarkup }) {
      const { run, agentId, text, steers } = record;
      if (!run) return null;
      const activity = window.convokeResponseActivity;
      const revision = JSON.stringify([run.status, run.finishedAt, run.events?.length, run.events?.at(-1)?.updatedAt, steers]);
      const previous = turnViews.get(key);
      const unchanged = previous?.revision === revision && previous.agentId === agentId && previous.text === text;
      const info = unchanged ? previous.info : activity.historyInfo(record);
      const entry = { revision, agentId, text, info, openSource, formatMarkup };
      turnViews.delete(key);
      turnViews.set(key, entry);
      if (turnViews.size > 800) turnViews.delete(turnViews.keys().next().value);
      if (!info.hasWork) return null;

      const previousBox = previous?.box?.deref();
      if (previousBox && unchanged && previous.openSource === openSource && previous.formatMarkup === formatMarkup) {
        entry.box = previous.box;
        return previousBox;
      }
      const box = element('details', 'response-activity-history');
      const toggle = element('summary', 'response-activity-toggle');
      const body = element('div', 'response-activity-history-body');
      toggle.append(element('span', 'response-activity-label', activity.workLabel(info.elapsed)),
        icon('chevron-right', 'response-activity-caret'));
      box.append(toggle, body);
      box.dataset.workHistory = '';
      box.open = previousBox?.open ?? openTurns.has(key);
      entry.box = new WeakRef(box);
      let populated = false;
      function populate() {
        if (populated) return;
        populated = true;
        const { body: work } = activity.history({ run, agentId, text, steers, key: key + '/work', openSource, formatMarkup });
        if (work) body.append(...work.childNodes);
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

  window.convokeConversationWork = { create };
})();
