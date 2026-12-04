'use strict';

(() => {
  function attach({ input, messages, onChange, enabled = () => true }) {
    let history;

    function reset() {
      history = undefined;
    }

    function write(text, caret) {
      input.value = text;
      input.setSelectionRange(caret, caret);
      onChange();
    }

    function restore() {
      if (!history) return;
      const recalled = input.value === history.entries[history.index];
      reset();
      if (recalled) write('', 0);
    }

    input.addEventListener('input', reset);
    input.addEventListener('keydown', event => {
      const older = event.key === 'ArrowUp';
      if (!enabled() || (!older && event.key !== 'ArrowDown') || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || input.readOnly || input.disabled) return;

      const caret = input.selectionStart;
      if (caret !== input.selectionEnd) return;
      if (!history) {
        if (!older || input.value !== '') return;
        const entries = messages().filter(text => typeof text === 'string' && text.trim());
        if (!entries.length) return;
        history = { entries, index: entries.length };
      } else if (input.value !== history.entries[history.index] || caret !== 0 && caret !== input.value.length) {
        return;
      }

      event.preventDefault();
      const next = Math.max(0, history.index + (older ? -1 : 1));
      if (next >= history.entries.length) {
        restore();
      } else if (next !== history.index) {
        history.index = next;
        const text = history.entries[next];
        write(text, text.length);
      }
    });

    return { reset, restore };
  }

  window.convokeComposerHistory = { attach };
})();
