'use strict';

(() => {
  function matchPhrase(value, end) {
    if (!end || /^[\p{L}\p{N}_]/u.test(value.slice(end, end + 2))) return;
    return value.slice(Math.max(0, end - 12), end).match(/(?<![\p{L}\p{N}_])(mega ?cook|swarm it)$/iu)?.[1];
  }

  if (typeof document === 'undefined') {
    module.exports = matchPhrase;
    return;
  }

  // Textareas have no DOM ranges. Measure only on a hit, using the
  // editable width (without the scrollbar) and matching line wrapping.
  function positions(input, start, end) {
    const style = getComputedStyle(input);
    const box = input.getBoundingClientRect();
    const mirror = document.createElement('div');
    Object.assign(mirror.style, {
      position: 'fixed', visibility: 'hidden', pointerEvents: 'none',
      left: box.left + input.clientLeft - input.scrollLeft + 'px',
      top: box.top + input.clientTop - input.scrollTop + 'px',
      width: input.clientWidth + 'px', boxSizing: 'border-box',
      padding: style.padding, font: style.font, lineHeight: style.lineHeight,
      letterSpacing: style.letterSpacing, wordSpacing: style.wordSpacing,
      whiteSpace: style.whiteSpace, overflowWrap: 'break-word', wordBreak: style.wordBreak,
      tabSize: style.tabSize, direction: style.direction, textAlign: style.textAlign,
    });
    mirror.textContent = input.value;
    document.body.append(mirror);
    const range = document.createRange();
    const points = [];
    for (let i = start; i < end; i++) {
      if (input.value[i] === ' ') continue;
      range.setStart(mirror.firstChild, i);
      range.setEnd(mirror.firstChild, i + 1);
      const rect = range.getBoundingClientRect();
      if (rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1) points.push({ rect, char: input.value[i] });
    }
    mirror.remove();
    return points;
  }

  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let clear;
  document.addEventListener('input', event => {
    const input = event.target;
    if (!input.matches?.('.composer textarea, textarea#message, textarea#agent-message, #live-room-prompt')) return;
    if (event.isComposing || event.inputType !== 'insertText' || !event.data || reduced.matches) return;
    const end = input.selectionEnd;
    const phrase = matchPhrase(input.value, end);
    if (!phrase) return;
    clear?.();
    requestAnimationFrame(() => {
      const start = end - phrase.length;
      if (document.activeElement !== input || input.value.slice(start, end) !== phrase || reduced.matches) return;
      clear?.();
      const points = positions(input, start, end);
      if (!points.length) return;
      const layer = document.createElement('div');
      layer.setAttribute('aria-hidden', 'true');
      layer.inert = true;
      layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;overflow:hidden;z-index:10000';
      const hot = /^m/i.test(phrase);
      const font = getComputedStyle(input).font;
      for (const [i, { rect, char }] of points.entries()) {
        const delay = i * 36;
        const letter = document.createElement('span');
        Object.assign(letter.style, { position: 'absolute', left: rect.left + 'px', top: rect.top + 'px',
          font, lineHeight: rect.height + 'px', color: hot ? '#ffb02e' : '#42d8ff',
          textShadow: hot ? '0 -2px 5px #ff5126' : '0 0 6px #568aff' });
        letter.textContent = char;
        layer.append(letter);
        letter.animate([
          { opacity: 0 }, { opacity: 1, transform: 'translateY(-1px)', offset: .22 },
          { opacity: 1, transform: 'translateY(0)', offset: .45 }, { opacity: 0 },
        ], { duration: 640, delay: delay + (hot ? 0 : 240), fill: 'both' });

        const particle = document.createElement('span');
        particle.style.cssText = 'position:absolute;left:' + (rect.left + rect.width / 2) + 'px;top:' + (rect.top + 3) + 'px;';
        layer.append(particle);
        const side = i % 2 ? -1 : 1;
        if (hot) {
          particle.style.cssText += 'width:3px;height:5px;border-radius:80% 15%;background:#fff69c;box-shadow:0 0 4px 2px #ff7622';
          particle.animate([{ opacity: 0 }, { opacity: 1, offset: .2 },
            { opacity: 0, transform: 'translate(' + side * 7 + 'px,-' + (20 + i % 3 * 8) + 'px) scale(.2)' }],
          { duration: 680, delay, fill: 'both' });
        } else {
          particle.style.cssText += 'width:10px;height:14px;clip-path:polygon(0 0,100% 62%,58% 65%,84% 96%,63% 100%,39% 71%,9% 98%);background:' +
            ['#57dcff', '#aa8aff', '#5be8b0'][i % 3];
          const fly = 'translate(' + (i - 3) * 22 + 'px,' + side * (32 + i % 3 * 9) + 'px) rotate(' + (side > 0 ? 0 : 160) + 'deg)';
          particle.animate([{ opacity: 0, transform: fly }, { opacity: 1, offset: .2 },
            { opacity: 1, transform: 'translateY(-1px) rotate(160deg) scale(.8)', offset: .48 },
            { opacity: 0, transform: fly }], { duration: 690, delay, fill: 'both' });
        }
      }
      document.body.append(layer);
      const listeners = new AbortController();
      const timer = setTimeout(() => remove(), 1180);
      function remove() {
        clearTimeout(timer);
        listeners.abort();
        layer.remove();
        clear = undefined;
      }
      clear = remove;
      for (const [target, type] of [[input, 'blur'], [input, 'scroll'], [window, 'resize'], [input.form, 'submit'], [reduced, 'change']]) {
        target?.addEventListener(type, remove, { signal: listeners.signal });
      }
      input.addEventListener('input', () => {
        if (input.value.slice(start, end) !== phrase) remove();
      }, { signal: listeners.signal });
    });
  });
})();
