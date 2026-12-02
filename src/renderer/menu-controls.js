'use strict';

document.addEventListener('beforetoggle', event => {
  if (event.newState === 'open' && event.target instanceof HTMLDialogElement) {
    event.target.setAttribute('closedby', 'any');
  }
}, true);
