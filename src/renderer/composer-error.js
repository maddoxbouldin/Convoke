'use strict';

window.convokeComposerError = (banner, input) => {
  const message = document.createElement('span');
  message.className = 'composer-error-message';
  message.setAttribute('role', 'alert');
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'icon-button composer-error-close';
  dismiss.setAttribute('aria-label', 'Dismiss error');
  dismiss.title = 'Dismiss error';
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(icon.namespaceURI, 'use');
  icon.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-close');
  icon.append(use);
  dismiss.append(icon);
  banner.append(message, dismiss);

  const show = text => {
    banner.hidden = !text;
    message.textContent = text || '';
  };
  dismiss.addEventListener('click', () => {
    show('');
    input.focus({ preventScroll: true });
  });
  return show;
};
