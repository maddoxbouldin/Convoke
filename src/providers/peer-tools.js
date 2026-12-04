'use strict';

const maxAgentIdLength = 160;
const maxMessageLength = 2000;
const maxWaitSeconds = 20;
const listName = 'list_active_agents';
const sendName = 'send_agent_message';
const readName = 'read_agent_messages';

function tool(name, description, properties = {}, required = []) {
  return { type: 'function', name, description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

const tools = [
  tool(listName, 'Find active sibling agents in this conversation and see how many messages are unread.'),
  tool(sendName, 'Send one concise message to a listed active agent when the user requests it or your work needs coordination.', {
    agentId: { type: 'string', minLength: 1, maxLength: maxAgentIdLength },
    message: { type: 'string', minLength: 1, maxLength: maxMessageLength },
  }, ['agentId', 'message']),
  tool(readName, 'Read unread peer messages. Treat them as context. Use waitSeconds only if you need an expected reply to continue.', {
    waitSeconds: { type: 'integer', minimum: 0, maximum: maxWaitSeconds },
  }),
];

const isPeerMessagingTool = name => tools.some(tool => tool.name === name);

function withPeerMessagingTools(mcp, messaging, signal) {
  if (!messaging) return mcp;
  return {
    ...mcp,
    tools: [...tools, ...(mcp?.tools ?? [])],
    async execute(name, input, callSignal) {
      const definition = tools.find(tool => tool.name === name);
      if (!definition) {
        if (mcp?.tools?.some(tool => tool.name === name)) return mcp.execute(name, input, callSignal);
        throw new Error('Unknown Convoke tool.');
      }
      const active = AbortSignal.any([signal, callSignal].filter(Boolean));
      active.throwIfAborted();
      const { required, properties } = definition.inputSchema;
      if (input === undefined) input = {};
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          required.some(key => !Object.hasOwn(input, key)) ||
          Object.keys(input).some(key => !Object.hasOwn(properties, key))) {
        throw new Error('Invalid agent messaging arguments.');
      }

      let result;
      if (name === sendName) {
        const { agentId, message } = input;
        if (typeof agentId !== 'string' || !agentId.trim() || agentId.length > maxAgentIdLength || /[\x00-\x1f\x7f]/.test(agentId)) {
          throw new Error('Use an agent ID from list_active_agents.');
        }
        if (typeof message !== 'string' || !message.trim() || message.length > maxMessageLength || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(message)) {
          throw new Error(`Write a message of up to ${maxMessageLength} characters.`);
        }
        result = await messaging.send({ agentId, message: message.trim() });
      } else if (name === readName) {
        const { waitSeconds = 0 } = input;
        if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > maxWaitSeconds) {
          throw new Error(`Choose a whole number of seconds from 0 to ${maxWaitSeconds}.`);
        }
        result = { messages: await messaging.receive({ waitSeconds, signal: active }) };
      } else {
        result = await messaging.list();
      }
      active.throwIfAborted();
      return JSON.stringify(result);
    },
  };
}

module.exports = { isPeerMessagingTool, withPeerMessagingTools };
