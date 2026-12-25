'use strict';

const taskTools = ['TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'TodoWrite'];
const statuses = new Set(['pending', 'in_progress', 'completed']);

function label(value) {
  return typeof value === 'string' ? value.trim().slice(0, 1000) : '';
}

function createChecklistFeed(onEvent) {
  const requests = new Map();
  const tasks = new Map();
  let currentId;

  // A new focus is not proof the previous task finished. Keep it open
  // until Claude explicitly reports completion, without changing old events.
  function focus(id) {
    const previous = tasks.get(currentId);
    if (previous && currentId !== id && previous.status === 'in_progress') {
      tasks.set(currentId, { ...previous, status: 'pending' });
    }
    currentId = id;
  }

  function apply({ name, input }, output) {
    if (name === 'TaskCreate') {
      const id = String(output?.task?.id ?? '').trim();
      const text = label(output?.task?.subject) || label(input.subject);
      if (!id || !text) return false;
      tasks.set(id, { id, text, status: 'pending' });
      return true;
    }
    if (name === 'TaskUpdate') {
      if (output?.success === false) return false;
      const id = String(input.taskId ?? input.id ?? input.task_id ?? '').trim();
      const prev = tasks.get(id);
      if (!prev) return false;
      if (input.status === 'deleted') return tasks.delete(id);
      const text = label(input.subject) || prev.text;
      const status = statuses.has(input.status) ? input.status : prev.status;
      if (text === prev.text && status === prev.status) return false;
      if (status === 'in_progress') focus(id);
      tasks.set(id, { id, text, status });
      return true;
    }
    // Older Claude Code configurations replace the whole list in one call.
    const todos = output?.newTodos ?? input.todos;
    if (!Array.isArray(todos) || !todos.every(todo => label(todo?.content) && statuses.has(todo.status))) return false;
    tasks.clear();
    currentId = undefined;
    todos.forEach((todo, index) => {
      const id = String(index + 1);
      if (todo.status === 'in_progress') focus(id);
      tasks.set(id, { id, text: label(todo.content), status: todo.status });
    });
    return true;
  }

  return function observe(message) {
    if (message.parent_tool_use_id || !Array.isArray(message.message?.content)) return;
    let changed = false;
    for (const block of message.message.content) {
      if (message.type === 'assistant' && block.type === 'tool_use' && block.id && block.input &&
          ['TaskCreate', 'TaskUpdate', 'TodoWrite'].includes(block.name)) {
        requests.set(block.id, { name: block.name, input: block.input });
      }
      if (message.type !== 'user' || block.type !== 'tool_result') continue;
      const request = requests.get(block.tool_use_id);
      if (!request) continue;
      requests.delete(block.tool_use_id);
      if (!block.is_error && apply(request, message.tool_use_result)) changed = true;
    }
    if (changed) onEvent({ type: 'checklist', items: [...tasks.values()] });
  };
}

module.exports = { createChecklistFeed, taskTools };
