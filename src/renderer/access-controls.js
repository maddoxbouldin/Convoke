'use strict';

window.convokeAccess = (() => {
  const byId = id => document.getElementById(id);
  const menu = byId('access-menu');
  const picker = byId('access-picker');
  const tray = byId('action-approval-tray');
  const dialog = byId('action-approval-dialog');
  const timingDialog = byId('access-timing-dialog');
  const modes = {
    ask: { name: 'Ask for approval', icon: 'shield', description: 'Allow built-in reads and screenshots. Ask before running shell commands, controlling the desktop, or installing integrations.' },
    auto: { name: 'Approve for me', icon: 'shield-check', description: 'Allow routine actions. Ask about actions that need your judgment.' },
    full: { name: 'Full access', icon: 'shield-alert', description: 'Allow all actions without Convoke approval prompts, including file uploads to websites, subagents and plugin installs.' },
  };
  let menuContext, approvalContext, selectedApproval;
  let updating = false;
  let deciding = false;
  let traySignature;
  const promptedComputerStarts = new Set();

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function icon(name) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS(node.namespaceURI, 'use');
    node.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#i-' + name);
    node.append(use);
    return node;
  }

  function button(label, className, action) {
    const node = element('button', className, label);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }

  const prompt = element('p', 'popover-title', 'Computer access for all chats');
  const options = Object.entries(modes).map(([id, mode]) => {
    const option = button('', 'access-option', () => saveSettings({ accessMode: id, reviewCommands: false }));
    option.dataset.mode = id;
    const text = element('span', 'access-option-text');
    text.append(element('span', 'access-option-label', mode.name), element('span', 'access-option-detail', mode.description));
    const checkmark = icon('check');
    checkmark.classList.add('access-option-check');
    option.append(icon(mode.icon), text, checkmark);
    return option;
  });
  const reviewer = element('section', 'access-review-control');
  const setup = button('', 'access-option access-review-toggle', toggleReviewer);
  const reviewText = element('span', 'access-option-text');
  const reviewLabel = element('span', 'access-option-label', 'Safety reviewer');
  reviewLabel.id = 'access-review-label';
  const reviewDescription = element('span', 'access-option-detail');
  reviewDescription.id = 'access-review-description';
  reviewText.append(reviewLabel, reviewDescription);
  const reviewStatus = icon('check');
  reviewStatus.classList.add('access-option-check');
  const caret = element('span', 'cvp-chevron');
  caret.setAttribute('aria-hidden', 'true');
  setup.append(icon('shield-check'), reviewText, reviewStatus, caret);
  setup.setAttribute('aria-labelledby', reviewLabel.id);
  setup.setAttribute('aria-describedby', reviewDescription.id);
  setup.setAttribute('aria-controls', 'access-review-models');
  const reviewerSetup = element('div', 'cvp-reveal');
  reviewerSetup.id = 'access-review-models';
  const clip = element('div', 'cvp-clip');
  const config = element('div', 'access-review-models');
  const selection = element('p', 'access-review-selection');
  const pickerHost = element('div');
  config.append(selection, pickerHost);
  clip.append(config);
  reviewerSetup.append(clip);
  reviewer.append(setup, reviewerSetup);
  setReviewerOpen(false);
  menu.append(prompt, ...options, reviewer);

  const navigation = [...options, setup];
  window.addEventListener('resize', () => {
    if (!menu.hidden) fitMenu();
  });
  menu.addEventListener('keydown', event => {
    const current = navigation.indexOf(event.target);
    if (current < 0 || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? navigation.length - 1
      : (current + (event.key === 'ArrowDown' ? 1 : navigation.length - 1)) % navigation.length;
    navigation[next].focus();
  });

  function renderMenu(context) {
    menuContext = context;
    const chosen = Object.hasOwn(modes, context.settings?.accessMode) ? context.settings.accessMode : 'ask';
    const reviewing = chosen !== 'full' && context.settings?.reviewCommands === true;
    const selectedModel = context.settings?.safetyReviewer;
    const reviewerName = selectedModel ? context.reviewerLabel(selectedModel) : 'Requesting agent’s model';
    picker.title = reviewing ? 'Safety reviewer · ' + reviewerName : 'Computer access · ' + modes[chosen].name;
    picker.dataset.accessMode = chosen;
    picker.dataset.reviewer = String(reviewing);
    picker.querySelector('use').setAttribute('href', '#i-' + (reviewing ? 'reviewer' : modes[chosen].icon));
    setup.setAttribute('aria-pressed', String(reviewing));
    for (const option of options) option.setAttribute('aria-pressed', String(!reviewing && option.dataset.mode === chosen));
    reviewDescription.textContent = reviewing ? reviewerName : 'Have a sub-agent review commands. Sensitive actions still ask you.';
    if (context.focus) {
      setReviewerOpen(false);
      fitMenu();
      menu.scrollTop = 0;
      (reviewing ? setup : options.find(option => option.dataset.mode === chosen)).focus({ preventScroll: true });
    }
    if (!reviewerSetup.inert) renderReviewer();
  }

  function toggleReviewer() {
    const open = reviewerSetup.inert;
    if (open) renderReviewer();
    setReviewerOpen(open);
    if (open) requestAnimationFrame(keepReviewerVisible);
  }

  function fitMenu() {
    const paneTop = menu.closest('.chat-panes')?.getBoundingClientRect().top ?? 0;
    const room = Math.max(0, picker.getBoundingClientRect().top - paneTop - 10);
    menu.style.setProperty('--access-menu-room', room + 'px');
  }

  function keepReviewerVisible() {
    if (reviewerSetup.inert || menu.hidden) return;
    const bounds = menu.getBoundingClientRect();
    const hiddenRoom = reviewerSetup.getBoundingClientRect().bottom - bounds.bottom;
    const rowOffset = setup.getBoundingClientRect().top - bounds.top;
    if (hiddenRoom > 0 && rowOffset > 5) menu.scrollTop += Math.min(hiddenRoom + 5, rowOffset - 5);
  }

  function setReviewerOpen(open) {
    setup.setAttribute('aria-expanded', String(open));
    reviewerSetup.classList.toggle('expanded', open);
    reviewerSetup.inert = !open;
    reviewerSetup.setAttribute('aria-hidden', String(!open));
  }

  function renderReviewer() {
    const model = menuContext.settings?.safetyReviewer;
    selection.textContent = 'Choose a model, then pick its reasoning level to activate it.';
    window.convokePickers.render(pickerHost, {
      providers: menuContext.providers, selection: model,
      onSelect: choice => saveSettings({ accessMode: 'auto', reviewCommands: true, safetyReviewer: choice }),
      onFindLocal: () => menuContext.onClose(),
    });
  }

  async function saveSettings(change) {
    if (!menuContext || updating) return;
    const context = menuContext;
    updating = true;
    menu.setAttribute('aria-busy', 'true');
    try {
      if (context.hasActiveTurns()) {
        context.onClose();
        const timing = await new Promise(resolve => {
          const listeners = new AbortController();
          const finish = value => {
            listeners.abort();
            timingDialog.close();
            resolve(value);
          };
          timingDialog.addEventListener('submit', event => {
            event.preventDefault();
            finish(event.submitter?.value ?? 'cancel');
          }, { signal: listeners.signal });
          timingDialog.addEventListener('cancel', event => {
            event.preventDefault();
            finish('cancel');
          }, { signal: listeners.signal });
          timingDialog.showModal();
        });
        if (timing === 'cancel') return;
        await context.onChange({ ...change, applyToActiveTurns: timing === 'now' });
      } else {
        await context.onChange(change);
        context.onClose();
      }
    } catch (error) {
      menuContext.onError(error);
      renderMenu({ ...menuContext, focus: false });
    } finally {
      updating = false;
      menu.removeAttribute('aria-busy');
    }
  }

  function renderApprovals(context) {
    approvalContext = context;
    const computer = context.approvals.find(approval => approval.kind === 'computer_start');
    const first = computer ?? context.approvals[0];
    if (dialog.open && !context.approvals.some(approval => approval.id === selectedApproval)) dialog.close();
    for (const id of promptedComputerStarts) {
      if (!context.approvals.some(approval => approval.id === id)) promptedComputerStarts.delete(id);
    }
    if (computer && !deciding && !promptedComputerStarts.has(computer.id) && !document.querySelector('dialog[open]')) {
      promptedComputerStarts.add(computer.id);
      openApproval(computer.id);
    }
    const signature = JSON.stringify(context.approvals.map(approval => approval.id));
    if (signature === traySignature) return;
    traySignature = signature;
    tray.hidden = !first;
    tray.replaceChildren();
    if (!first) return;
    const label = element('span', 'action-approval-label', computer ? 'PC Control needs your approval'
      : context.approvals.length === 1 ? 'Action needs approval' : context.approvals.length + ' actions need approval');
    label.setAttribute('role', 'status');
    const text = element('div', 'action-approval-text');
    text.append(label, element('span', 'action-approval-summary', [first.agentLabel, first.title].filter(Boolean).join(' · ')));
    tray.append(icon('shield-alert'), text, button(computer ? 'Review PC Control' : 'Review action', 'outline-button', () => openApproval(first.id)));
  }

  function showDetail(body, label, value, monospace = false) {
    if (value == null || value === '') return;
    const field = element('div', 'action-approval-field');
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    field.append(element('h3', '', label), element(monospace ? 'pre' : 'p', '', text));
    body.append(field);
  }

  function openApproval(id) {
    const approval = approvalContext.approvals.find(candidate => candidate.id === id);
    if (!approval || deciding) return;
    selectedApproval = id;
    const frame = element('div', 'dialog-form');
    const header = element('div', 'dialog-heading');
    const heading = element('h2', '', approval.kind === 'computer_start' ? 'Allow PC Control?' : 'Approve this action?');
    heading.id = 'action-approval-title';
    const close = button('', 'icon-button', () => dialog.close());
    close.title = 'Close';
    close.setAttribute('aria-label', 'Close');
    close.append(icon('close'));
    header.append(heading, close);
    const byline = element('p', 'action-approval-byline', [approval.agentLabel, approval.title].filter(Boolean).join(' · '));
    const body = element('div', 'action-approval-details');
    showDetail(body, 'Working directory', approval.cwd, true);
    showDetail(body, 'Command', approval.command, true);
    if (approval.details !== approval.command) showDetail(body, 'Requested action', approval.details, true);
    if (approval.justification !== approval.reason) showDetail(body, 'Agent’s purpose', approval.justification);
    showDetail(body, 'Reason for approval', approval.reason);
    const controls = element('div', 'dialog-actions');
    let focus;
    if (approval.rememberScope) {
      const scope = approval.rememberScope === 'project' ? 'project' : 'chat';
      const hint = element('p', 'action-approval-scope', `Always allow saves this exact command for the same provider and folder in this ${scope}.`);
      hint.id = 'action-approval-scope';
      body.append(hint);
      const choice = element('select', 'action-approval-choice');
      choice.setAttribute('aria-label', 'Decision');
      choice.setAttribute('aria-describedby', hint.id);
      const placeholder = new Option('Choose a decision', '', true, true);
      placeholder.disabled = true;
      choice.append(placeholder, new Option('Deny', 'deny'), new Option('Allow once', 'allow'), new Option('Always allow', 'always'));
      const confirm = button('Confirm', 'primary-button', () => decide(choice.value));
      confirm.disabled = true;
      choice.addEventListener('change', () => { confirm.disabled = !choice.value; });
      controls.append(choice, confirm);
      focus = choice;
    } else {
      const deny = button('Deny', 'outline-button', () => decide('deny'));
      controls.append(deny, button('Allow once', 'primary-button', () => decide('allow')));
      focus = deny;
    }
    frame.append(header, byline, body, controls);
    dialog.replaceChildren(frame);
    dialog.showModal();
    focus.focus();

    async function decide(decision) {
      if (deciding) return;
      deciding = true;
      dialog.close();
      try {
        if (decision === 'allow' || decision === 'always') await window.convokeWorkbench?.syncBrowserViewport?.();
        await approvalContext.onDecision({ id, conversationId: approval.conversationId, decision });
      } catch (failure) {
        approvalContext.onError(failure);
      } finally {
        deciding = false;
      }
    }
  }

  return { renderMenu, renderApprovals };
})();
