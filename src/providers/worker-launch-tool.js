'use strict';

const workerLaunchToolName = 'launch_convoke_worker';
const tool = {
  type: 'function', name: workerLaunchToolName,
  description: 'Launch a sub-agent tracked in Convoke using a provider and model from the available catalog. Reuse an available worker by id. Omit id for automatic reuse or creation when allowed by the current access mode and delegation instructions. Wait for the tool result before reporting the worker’s outcome.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Existing Convoke worker ID to reuse.' },
      label: { type: 'string', minLength: 1 },
      provider: { type: 'string', minLength: 1 },
      model: { type: 'string', minLength: 1 },
      instructions: { type: 'string', minLength: 1 },
      reasoningMode: { type: 'string', minLength: 1 },
    },
    required: ['label', 'provider', 'model', 'instructions'],
    additionalProperties: false,
  },
};

function workerRequest(input) {
  const { required, properties } = tool.inputSchema;
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      required.some(key => !Object.hasOwn(input, key)) || Object.keys(input).some(key => !Object.hasOwn(properties, key))) {
    throw new Error('Include a label, provider, model, and assignment for the sub-agent.');
  }
  const request = {};
  for (const [key, value] of Object.entries(input)) {
    const controls = key === 'instructions' ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
    if (typeof value !== 'string' || !value.trim() || controls.test(value)) {
      throw new Error('Invalid sub-agent ' + key + '.');
    }
    request[key] = value.trim();
  }
  return request;
}

function withWorkerLaunchTool(mcp, launchWorker, signal) {
  if (typeof launchWorker !== 'function') return mcp;
  return {
    ...mcp,
    tools: [tool, ...(mcp?.tools ?? [])],
    async execute(name, input, callSignal) {
      if (name !== workerLaunchToolName) {
        if (mcp?.tools?.some(other => other.name === name)) return mcp.execute(name, input, callSignal);
        throw new Error('Unknown Convoke tool.');
      }
      const active = AbortSignal.any([signal, callSignal].filter(Boolean));
      active.throwIfAborted();
      const result = await launchWorker(workerRequest(input), active);
      active.throwIfAborted();
      return JSON.stringify(result);
    },
  };
}

module.exports = { workerLaunchToolName, withWorkerLaunchTool };
