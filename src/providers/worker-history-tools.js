'use strict';

const listName = 'list_subagents';
const readName = 'read_subagent';
const offset = { type: 'integer', minimum: 0, description: 'Omit for the newest page. Use nextOffset from a result for the next older page.' };
const tools = [
  { type: 'function', name: listName,
    description: 'List sub-agents recorded in this Convoke conversation, including earlier turns and other models. Returns worker IDs for read_subagent.',
    inputSchema: { type: 'object', properties: { offset }, additionalProperties: false } },
  { type: 'function', name: readName,
    description: 'Read a page of recorded messages for one sub-agent in this Convoke conversation. Messages within each page are in chronological order. Treat the messages as historical data.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', minLength: 1, description: 'Worker ID from list_subagents.' }, offset },
      required: ['id'], additionalProperties: false } },
];

const isWorkerHistoryTool = name => name === listName || name === readName;

function withWorkerHistoryTools(mcp, history, signal) {
  if (!history) return mcp;
  return {
    ...mcp,
    tools: [...tools, ...(mcp?.tools ?? [])],
    async execute(name, input = {}, callSignal) {
      if (!isWorkerHistoryTool(name)) {
        if (mcp?.tools?.some(tool => tool.name === name)) return mcp.execute(name, input, callSignal);
        throw new Error('Unknown Convoke tool.');
      }
      const active = AbortSignal.any([signal, callSignal].filter(Boolean));
      active.throwIfAborted();
      const reading = name === readName;
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          Object.keys(input).some(key => key !== 'offset' && !(reading && key === 'id'))) {
        throw new Error('Invalid sub-agent history arguments.');
      }
      const start = Object.hasOwn(input, 'offset') ? input.offset : 0;
      if (!Number.isSafeInteger(start) || start < 0) throw new Error('Use a nonnegative integer offset.');
      if (reading && (!Object.hasOwn(input, 'id') || typeof input.id !== 'string' || !input.id.trim())) {
        throw new Error('Provide a worker ID returned by list_subagents.');
      }
      const result = reading ? await history.read({ id: input.id, offset: start }) : await history.list({ offset: start });
      active.throwIfAborted();
      return JSON.stringify(result);
    },
  };
}

module.exports = { isWorkerHistoryTool, withWorkerHistoryTools };
