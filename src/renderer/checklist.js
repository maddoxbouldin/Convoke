'use strict';

window.ConvokeChecklist = {
  render(items) {
    if (!Array.isArray(items) || !items.length) return null;
    const group = document.createElement('section');
    group.className = 'response-checklist';
    group.setAttribute('aria-label', 'Task checklist');
    const states = { pending: 'Pending', in_progress: 'In progress', completed: 'Completed' };
    const list = document.createElement('ul');
    let completed = 0;
    for (const item of items) {
      if (!item || !Object.hasOwn(states, item.status) || typeof item.text !== 'string' || !item.text.trim()) continue;
      const row = document.createElement('li');
      row.dataset.status = item.status;
      const icon = document.createElement('span');
      icon.className = 'checklist-state';
      icon.setAttribute('aria-hidden', 'true');
      const state = document.createElement('span');
      state.className = 'sr-only';
      state.textContent = states[item.status] + '. ';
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
    group.append(heading, count, list);
    return group;
  },
};
