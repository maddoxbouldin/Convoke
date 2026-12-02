'use strict';

window.convokeTabUnderline = strip => {
  const underline = document.createElement('span');
  underline.className = 'tab-underline';
  underline.hidden = true;
  underline.setAttribute('aria-hidden', 'true');
  strip.append(underline);

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let selected;
  let positioned;
  let frame;
  let animation;

  function position() {
    frame = undefined;
    const width = selected?.offsetWidth;
    if (!width) {
      underline.hidden = true;
      animation?.cancel();
      positioned = undefined;
      return;
    }
    const inset = Math.min(6, width / 4);
    const transform = `translateX(${selected.offsetLeft + inset}px) scaleX(${width - inset * 2})`;
    if (transform !== underline.style.transform) {
      const slide = positioned && positioned !== selected && !reducedMotion.matches;
      const from = slide && getComputedStyle(underline).transform;
      animation?.cancel();
      underline.style.transform = transform;
      if (slide) animation = underline.animate({ transform: [from, transform] }, { duration: 160, easing: 'ease-out' });
    }
    positioned = selected;
    underline.hidden = false;
  }

  function schedulePosition() {
    if (frame === undefined) frame = requestAnimationFrame(position);
  }

  const observer = new ResizeObserver(schedulePosition);
  observer.observe(strip);
  reducedMotion.addEventListener('change', () => animation?.cancel());
  return tab => {
    if (tab !== selected) {
      if (selected) observer.unobserve(selected);
      selected = tab;
      if (selected) observer.observe(selected);
    }
    schedulePosition();
  };
};
