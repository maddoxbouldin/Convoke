'use strict';

const workerLaunchToolName = 'launch_convoke_worker';
// Claude Code and Codex run an MCP tool's calls one at a time unless it is marked
// read-only. A launch waits for its report, so sub-agents would queue behind each other.
const launchAnnotations = { readOnlyHint: true };
const maxParallelLaunches = 32;
const modelList = 'list_convoke_models';
const workerList = 'list_reusable_workers';
const directoryTools = [
  [modelList, 'Search the connected Convoke model catalog, including OpenCode and FreeAI. Returns exact provider and model IDs. It needs no web search or API key, so use it instead of searching online or running shell commands to find available models.'],
  [workerList, 'Find idle Convoke workers eligible for reuse in this chat. Match provider, model and reasoning mode before supplying an id.'],
].map(([name, description]) => ({
  type: 'function', name, description: description + ' Pass nextOffset as offset with the same query for more results.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    query: { type: 'string', maxLength: 300, description: 'Optional search words, for example FreeAI Auto or Opus 5.6.' },
    offset: { type: 'integer', minimum: 0 },
  } },
}));
const isWorkerDirectoryTool = name => name === modelList || name === workerList;

function directoryPage(directory, name, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['query', 'offset'].includes(key))) throw new Error('Use query and offset only.');
  const { query = '', offset = 0 } = input;
  if (typeof query !== 'string' || query.length > 300 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('Provide search text and a nonnegative integer offset.');
  }
  const words = query.toLowerCase().trim().replace(/\bfreeai\.com\b/g, 'freeai').split(/\s+/);
  const rows = name === workerList ? directory.workers() :
    directory.models().flatMap(({ provider, providerLabel, models }) => models.map(({ id, ...info }) =>
      ({ provider, providerLabel, model: id, ...info })));
  const matches = rows.filter(row => {
    const text = [row.id, row.provider, row.providerLabel, row.model, row.resolvedModel, row.label].join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  });
  // Keep tool results small enough for clients that truncate long output.
  const page = [];
  let bytes = 0;
  for (const row of matches.slice(offset, offset + 20)) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (page.length && bytes > 8000) break;
    page.push(row);
  }
  const next = offset + page.length;
  const missingFreeAI = name === modelList && words.includes('freeai') && !matches.length &&
    !rows.some(row => row.model.startsWith('freeai/'));
  return JSON.stringify({ [name === modelList ? 'models' : 'workers']: page,
    ...(missingFreeAI && { message: 'No FreeAI models are available in Convoke. Check the FreeAI connection under OpenCode in Providers and refresh the catalog.' }),
    total: matches.length, ...(next < matches.length && { nextOffset: next }) });
}
const tool = {
  type: 'function', name: workerLaunchToolName,
  description: 'Launch a sub-agent tracked in Convoke using a provider and model from the available catalog. Reuse an available worker by id. Omit id for automatic reuse or creation when allowed by the current access mode and delegation instructions. Wait for the tool result before reporting the worker’s outcome. To run independent assignments in parallel, make all of their calls in the same response.',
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

function withWorkerLaunchTool(mcp, launchWorker, signal, directory) {
  const launch = typeof launchWorker === 'function';
  if (!launch && !directory) return mcp;
  const listing = directory ? directoryTools.filter(item => item.name === modelList || launch && directory.workers) : [];
  return {
    ...mcp,
    tools: [...(launch ? [tool] : []), ...listing, ...(mcp?.tools ?? [])],
    async execute(name, input, callSignal) {
      if (listing.some(item => item.name === name)) {
        signal?.throwIfAborted();
        callSignal?.throwIfAborted();
        return directoryPage(directory, name, input);
      }
      if (!launch || name !== workerLaunchToolName) {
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

module.exports = { workerLaunchToolName, launchAnnotations, maxParallelLaunches, withWorkerLaunchTool, isWorkerDirectoryTool };
