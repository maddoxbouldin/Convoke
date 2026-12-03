'use strict';

(() => {
  let active;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function prompt() {
    return new Promise(resolve => {
      const dialog = element('dialog');
      const form = element('form', 'dialog-form');
      const heading = element('h2', '', 'Export all conversations');
      const option = element('label', 'conversation-export-option');
      const checkbox = element('input');
      const actions = element('div', 'dialog-actions');
      const cancel = element('button', 'outline-button', 'Cancel');
      const confirm = element('button', 'primary-button', 'Export…');

      heading.id = 'conversation-export-heading';
      dialog.setAttribute('aria-labelledby', heading.id);
      dialog.setAttribute('closedby', 'any');
      form.method = 'dialog';
      checkbox.type = 'checkbox';
      checkbox.autofocus = true;
      cancel.type = 'button';
      cancel.addEventListener('click', () => dialog.close());
      confirm.type = 'submit';
      confirm.value = 'export';
      option.append(checkbox, 'Only include chats stored in Convoke');
      actions.append(cancel, confirm);
      form.append(heading, option, actions);
      dialog.append(form);
      dialog.addEventListener('close', () => {
        const selection = dialog.returnValue === 'export' ? { localOnly: checkbox.checked } : null;
        dialog.remove();
        resolve(selection);
      }, { once: true });
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  function run() {
    active ??= prompt()
      .then(options => options ? window.convoke.exportAllConversations(options) : { saved: false })
      .finally(() => { active = undefined; });
    return active;
  }

  window.convokeConversationExport = { run };
})();
