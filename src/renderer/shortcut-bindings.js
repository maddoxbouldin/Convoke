'use strict';

(() => {
  const definitions = {
    settings: { label: 'Open Settings', accelerator: 'Ctrl+,' },
    search: { label: 'Search conversations', accelerator: 'Ctrl+Shift+F' },
    newChat: { label: 'New chat', accelerator: 'Ctrl+N' },
    sidebar: { label: 'Toggle sidebar', accelerator: 'Ctrl+B' },
    usage: { label: 'Open Usage', accelerator: 'Ctrl+Shift+U' },
    send: { label: 'Send message', description: 'Applies in the chat composer.', accelerator: 'Enter' },
  };

  if (typeof module === 'object') module.exports = definitions;
  else window.convokeShortcutBindings = definitions;
})();
