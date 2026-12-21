'use strict';

document.addEventListener('copy', event => {
  if (event.target?.closest?.('input, textarea, [contenteditable]')) return;
  const selection = document.getSelection();
  if (event.defaultPrevented || !event.clipboardData || !selection?.rangeCount || selection.isCollapsed) return;

  const range = selection.getRangeAt(0);
  if (range.commonAncestorContainer.nodeType === Node.TEXT_NODE) return;
  const contents = range.cloneContents();
  const error = contents.querySelector('.message-failure, .composer-error-message, .response-activity-error, .message-action-error');
  if (!error) return;
  const icons = contents.querySelectorAll('button svg, svg[aria-hidden="true"]');
  if (!icons.length) return;

  // Rich-text paste can turn an adjacent interface icon into a stray "svg" label.
  for (const icon of icons) icon.remove();
  const errorText = error.textContent;
  error.remove();
  const text = contents.textContent.trim() ? selection.toString() : errorText;
  if (!text) return;
  event.clipboardData.setData('text/plain', text);
  event.preventDefault();
});
