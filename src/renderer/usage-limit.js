'use strict';

(() => {
  function render({ limit, error, onToggle, onContinue, onError }) {
    const card = document.createElement('section');
    const message = document.createElement('p');
    card.className = 'message-usage-limit';
    card.setAttribute('aria-label', 'Usage limit');
    message.className = 'message-failure';
    message.textContent = error || 'The provider usage limit has been reached.';
    card.append(message);
    if (!onContinue || limit.continuationMessageId) return card;

    const label = document.createElement('label');
    const check = document.createElement('input');
    const detail = document.createElement('p');
    const button = document.createElement('button');
    const resetKnown = Number.isFinite(Date.parse(limit.resetAt));
    let pending = false;
    let continued = false;

    label.className = 'usage-limit-auto';
    check.type = 'checkbox';
    check.checked = limit.autoContinue === true;
    label.append(check, 'Automatically continue when my usage returns');
    detail.className = 'usage-limit-detail';
    detail.textContent = limit.continuationError ? 'Automatic continuation could not start. ' + limit.continuationError
      : resetKnown ? '' : 'The provider did not report a reset time.';
    detail.hidden = !detail.textContent;
    button.type = 'button';
    button.className = 'outline-button usage-limit-continue';
    button.textContent = 'Continue';
    card.append(label, detail, button);

    function refresh() {
      check.disabled = pending || continued || !onToggle || (!resetKnown && !check.checked);
      button.disabled = pending || continued;
      card.setAttribute('aria-busy', String(pending));
    }

    async function submit(action, onSuccess, onFailure) {
      if (pending || continued) return;
      pending = true;
      refresh();
      try {
        await action();
        onSuccess?.();
      } catch (error) {
        onFailure?.();
        onError(error);
      } finally {
        pending = false;
        refresh();
      }
    }

    check.addEventListener('change', () => {
      const enabled = check.checked;
      void submit(() => onToggle(enabled), null, () => { check.checked = !enabled; });
    });
    button.addEventListener('click', () => {
      void submit(onContinue, () => { continued = true; });
    });
    refresh();
    return card;
  }

  window.convokeUsageLimit = { render };
})();
