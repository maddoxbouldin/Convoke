'use strict';

(() => {
  // Punctuation that ends a sentence or wraps a link is not part of it.
  function trimLink(link) {
    for (;;) {
      const last = link.at(-1);
      if (/[.,;:!?'"*_~]/.test(last)) { link = link.slice(0, -1); continue; }
      const open = { ')': '(', ']': '[', '}': '{' }[last];
      if (open && link.split(open).length < link.split(last).length) { link = link.slice(0, -1); continue; }
      return link;
    }
  }

  // Alternating plain text and web links, in order.
  function split(value) {
    const text = String(value ?? '');
    const parts = [];
    let from = 0;
    for (const match of text.matchAll(/\bhttps?:\/\/[^\s<>"`]+/gi)) {
      const link = trimLink(match[0]);
      if (/^https?:\/*$/i.test(link)) continue;
      if (match.index > from) parts.push({ text: text.slice(from, match.index) });
      parts.push({ text: link, link: true });
      from = match.index + link.length;
    }
    if (from < text.length) parts.push({ text: text.slice(from) });
    return parts;
  }

  if (typeof document === 'undefined') {
    module.exports = { split };
    return;
  }

  function fill(node, value, open) {
    node.replaceChildren(...split(value).map(part => {
      if (!part.link) return document.createTextNode(part.text);
      const link = document.createElement('a');
      link.className = 'text-link';
      link.textContent = link.title = part.text;
      link.href = part.text;
      link.addEventListener('click', event => {
        event.preventDefault();
        open(part.text);
      });
      link.addEventListener('auxclick', event => event.preventDefault());
      return link;
    }));
    return node;
  }

  // A textarea cannot color part of its text, so a matching layer draws the
  // links over it and leaves the rest invisible.
  function highlight(input) {
    const layer = document.createElement('div');
    layer.className = 'link-highlights';
    layer.setAttribute('aria-hidden', 'true');
    layer.hidden = true;
    // Before the textarea, so its "next sibling" styles keep working.
    input.before(layer);
    let frame;

    function draw() {
      frame = undefined;
      const parts = input.value.includes('://') ? split(input.value) : [];
      layer.hidden = !parts.some(part => part.link) || !input.clientWidth;
      if (layer.hidden) return layer.replaceChildren();
      const style = getComputedStyle(input);
      for (const name of ['font', 'lineHeight', 'letterSpacing', 'wordSpacing', 'padding', 'textAlign', 'textIndent',
        'textTransform', 'tabSize', 'direction', 'wordBreak']) layer.style[name] = style[name];
      Object.assign(layer.style, {
        left: input.offsetLeft + input.clientLeft + 'px', top: input.offsetTop + input.clientTop + 'px',
        width: input.clientWidth + 'px', height: input.clientHeight + 'px',
      });
      // The trailing space keeps a final empty line as tall as in the textarea.
      layer.replaceChildren(...parts.map(part => {
        const span = document.createElement('span');
        if (part.link) span.className = 'text-link';
        span.textContent = part.text;
        return span;
      }), ' ');
      layer.scrollTop = input.scrollTop;
    }

    const schedule = () => { frame ??= requestAnimationFrame(draw); };
    input.addEventListener('input', schedule);
    input.addEventListener('scroll', () => { layer.scrollTop = input.scrollTop; });
    new ResizeObserver(schedule).observe(input);
    // Drafts, history and dictation set the value without an input event.
    const value = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    Object.defineProperty(input, 'value', {
      configurable: true,
      get() { return value.get.call(this); },
      set(next) {
        value.set.call(this, next);
        schedule();
      },
    });
    schedule();
  }

  window.convokeLinks = { split, fill, highlight };
})();
