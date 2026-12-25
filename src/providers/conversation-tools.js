'use strict';

const findName = 'find_convoke_chats';
const sendName = 'send_convoke_chat_message';
const readName = 'read_convoke_chat_reply';
const id = { type: 'string', minLength: 1, maxLength: 160 };

function tool(name, description, properties, required) {
  return { type: 'function', name, description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

const tools = [
  tool(findName, 'Find other private Convoke chats with an active turn. Search by title or project. Returns chat metadata only.',
    { query: { type: 'string', maxLength: 160 } }, []),
  tool(sendName, 'Message an active Convoke chat. Omit agentId for its lead. When answering a coordination request, copy conversationId, agentId and replyToMessageId from the request so the sender can read your answer. Cannot start a new turn.',
    { conversationId: id, agentId: id, replyToMessageId: id, message: { type: 'string', minLength: 1, maxLength: 2000 } }, ['conversationId', 'message']),
  tool(readName, 'Check the message using both IDs from the send tool. Steered means the input was accepted only. Replied includes the latest explicit answer. Stop checking on ended_without_reply. Only rely on a handoff when the answer confirms it.',
    { conversationId: id, messageId: id }, ['conversationId', 'messageId']),
];

const isConversationTool = name => tools.some(tool => tool.name === name);

function withConversationTools(mcp, messaging, signal) {
  if (!messaging) return mcp;
  return {
    ...mcp,
    chatReminder(name) {
      if (!signal?.aborted && !isConversationTool(name)) return messaging.reminder?.();
    },
    tools: [...tools, ...(mcp?.tools ?? [])],
    async execute(name, input = {}, callSignal) {
      const definition = tools.find(tool => tool.name === name);
      if (!definition) {
        if (mcp?.tools?.some(tool => tool.name === name)) return mcp.execute(name, input, callSignal);
        throw new Error('Unknown Convoke tool.');
      }
      const active = AbortSignal.any([signal, callSignal].filter(Boolean));
      active.throwIfAborted();
      const { required, properties } = definition.inputSchema;
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          required.some(key => !Object.hasOwn(input, key)) || Object.keys(input).some(key => !Object.hasOwn(properties, key))) {
        throw new Error('Invalid chat messaging arguments.');
      }
      const args = {};
      for (const [key, value] of Object.entries(input)) {
        const controls = key === 'message' ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
        if (typeof value !== 'string' || value.trim().length < (properties[key].minLength || 0) ||
            value.length > properties[key].maxLength || controls.test(value)) {
          throw new Error('Invalid chat messaging field: ' + key + '.');
        }
        args[key] = value.trim();
      }
      let result;
      if (name === sendName) result = await messaging.send(args, active);
      else if (name === findName) result = await messaging.list(args);
      else result = await messaging.read(args);
      active.throwIfAborted();
      return JSON.stringify(result);
    },
  };
}

module.exports = { isConversationTool, withConversationTools };
