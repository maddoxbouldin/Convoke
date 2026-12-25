'use strict';

function checklistDots() {
  const dots = document.createElement('span');
  dots.className = 'checklist-dots';
  dots.setAttribute('aria-hidden', 'true');
  dots.append(document.createElement('span'), document.createElement('span'), document.createElement('span'));
  return dots;
}

window.ConvokeChecklist = {
  render(items, { live = false } = {}) {
    if (!Array.isArray(items) || !items.length) return null;
    const group = document.createElement('section');
    group.className = 'response-checklist';
    group.setAttribute('aria-label', 'Task checklist');
    group.toggleAttribute('data-live', live);
    if (live) {
      // Keep the phase continuous when streaming replaces the checklist DOM.
      group.style.setProperty('--checklist-dot-phase', `${-1000 - performance.now() % 1000}ms`);
    }
    const states = { pending: 'Pending', in_progress: 'In progress', completed: 'Completed' };
    const list = document.createElement('ul');
    let completed = 0;
    // Saved checklists can still contain several historical active rows.
    const current = live && items.findLast(item => item?.status === 'in_progress' &&
      typeof item.text === 'string' && item.text.trim());
    for (const item of items) {
      if (!item || !Object.hasOwn(states, item.status) || typeof item.text !== 'string' || !item.text.trim()) continue;
      const row = document.createElement('li');
      const status = item.status === 'in_progress' && item !== current ? 'pending' : item.status;
      row.dataset.status = status;
      const icon = document.createElement('span');
      icon.className = 'checklist-state';
      icon.setAttribute('aria-hidden', 'true');
      if (status === 'in_progress') icon.append(checklistDots());
      const state = document.createElement('span');
      state.className = 'sr-only';
      state.textContent = states[status] + '. ';
      const text = document.createElement('span');
      text.textContent = item.text;
      row.append(icon, state, text);
      list.append(row);
      if (item.status === 'completed') completed++;
    }
    if (!list.childElementCount) return null;
    const heading = document.createElement('strong');
    heading.textContent = 'Checklist';
    const count = document.createElement('span');
    count.className = 'checklist-count';
    count.textContent = `${completed} of ${list.childElementCount} complete`;
    group.append(heading, count);
    // Claude can keep its unfinished tasks pending throughout an active turn.
    if (live && !current && completed < list.childElementCount) {
      const progress = document.createElement('span');
      progress.className = 'checklist-progress';
      const label = document.createElement('span');
      label.className = 'sr-only';
      label.textContent = 'Checklist in progress';
      progress.append(label, checklistDots());
      group.append(progress);
    }
    group.append(list);
    return group;
  },
};
