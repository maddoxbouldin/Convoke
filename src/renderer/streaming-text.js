'use strict';

window.convokeStreamingText = (() => {
  const turns = new Map();
  const words = new Intl.Segmenter(undefined, { granularity: 'word' });
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const duration = 135;
  const stagger = 18;
  const maxAnimatedText = 1600;

  function characterBoundary(text, index) {
    const code = text.charCodeAt(index);
    return code >= 0xdc00 && code <= 0xdfff && index > 0 ? index - 1 : index;
  }

  function unchangedLength(previous, text) {
    if (text.startsWith(previous)) return previous.length;
    const limit = Math.min(previous.length, text.length);
    let index = 0;
    while (index < limit && previous[index] === text[index]) index++;
    return index;
  }

  function highlight(markup, ranges, now) {
    if (!ranges.length) return;
    markup.style.setProperty('--stream-word-duration', duration + 'ms');
    const walker = document.createTreeWalker(markup, NodeFilter.SHOW_TEXT);
    // Collect affected text nodes before replacing them so the walker stays valid.
    const nodes = [];
    let offset = 0;
    for (let textNode = walker.nextNode(); textNode; textNode = walker.nextNode()) {
      const end = offset + textNode.length;
      if (end > ranges[0].start && offset < ranges.at(-1).end) nodes.push({ textNode, offset, end });
      offset = end;
    }

    for (const { textNode, offset, end } of nodes) {
      const fragment = document.createDocumentFragment();
      const text = textNode.data;
      let cursor = 0;
      for (const range of ranges) {
        const start = Math.max(0, range.start - offset);
        const stop = Math.min(text.length, range.end - offset);
        if (stop <= start || range.start >= end) continue;
        fragment.append(text.slice(cursor, start));
        const age = now - range.at;
        for (const { index, segment } of words.segment(text.slice(start, stop))) {
          const delay = Math.min(stagger, Math.floor((offset + start + index - range.start) / 8) * 3);
          if (!segment.trim() || age >= duration + delay) {
            fragment.append(segment);
            continue;
          }
          const word = document.createElement('span');
          word.className = 'streaming-word';
          word.style.setProperty('--stream-word-delay', (delay - age) + 'ms');
          word.textContent = segment;
          fragment.append(word);
        }
        cursor = stop;
      }
      fragment.append(text.slice(cursor));
      textNode.replaceWith(fragment);
    }
  }

  function forTurn(key, live) {
    const now = performance.now();
    let turn = turns.get(key);
    if (!turn && !live) return (_rowKey, markup) => markup;
    if (turn?.finishedAt != null && now - turn.finishedAt >= duration + stagger) {
      turns.delete(key);
      if (!live) return (_rowKey, markup) => markup;
      turn = null;
    }
    if (!turn) {
      turn = { rows: new Map(), finishedAt: null };
      turns.set(key, turn);
      if (turns.size > 32) turns.delete(turns.keys().next().value);
    }
    if (!live) turn.finishedAt ??= now;

    return (rowKey, markup) => {
      const text = markup.textContent;
      const prior = turn.rows.get(rowKey);
      const sameUntil = characterBoundary(text, unchangedLength(prior?.text ?? '', text));
      const tail = characterBoundary(text, Math.max(0, text.length - maxAnimatedText));
      const animate = !motion.matches;
      const ranges = animate && sameUntil > tail ? (prior?.ranges ?? [])
        .filter(range => range.end > tail && range.start < sameUntil && now - range.at < duration + stagger)
        .map(range => ({ ...range, start: Math.max(range.start, tail), end: Math.min(range.end, sameUntil) })) : [];
      if (animate && text.length > sameUntil) ranges.push({ start: Math.max(tail, sameUntil), end: text.length, at: now });
      turn.rows.set(rowKey, { text, ranges });
      highlight(markup, ranges, now);
      return markup;
    };
  }

  return { forTurn };
})();
