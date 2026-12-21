'use strict';

const { createProviders } = require('./providers');
const { createLocalModels } = require('./providers/local-models');
const { endpoint, kinds } = require('./providers/hosted-catalog');
const hosted = require('./providers/hosted-http');

const apiKeys = {
  openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY',
  kilo: 'KILO_API_KEY', openrouter: 'OPENROUTER_API_KEY', compatible: 'CONVOKE_API_KEY',
};
const local = ['ollama', 'lmstudio', 'llamacpp', 'vllm'];

function createHeadlessProviders({ dataDir, providerIds, env, signal }) {
  const connections = new Map();
  for (const kind of providerIds) {
    if (kind === 'codex' || kind === 'claude' || local.includes(kind)) continue;
    if (!Object.hasOwn(apiKeys, kind)) throw new Error(`Unsupported headless provider '${kind}'.`);
    const keyName = apiKeys[kind];
    const apiKey = env[keyName]?.trim() || (kind === 'gemini' ? env.GOOGLE_API_KEY?.trim() : '') || '';
    if (!apiKey && !kinds[kind].optionalKey) throw new Error(`Set ${keyName} to connect ${kinds[kind].label}.`);
    if (/[^\x21-\x7e]/.test(apiKey) || apiKey.length > 16384) throw new Error(`Check the value of ${keyName}.`);
    const baseUrl = endpoint(kind, kind === 'compatible' ? env.CONVOKE_API_BASE_URL : undefined);
    connections.set(kind, { kind, apiKey, baseUrl });
  }
  const catalogs = new Map();
  const adapter = {
    async get(id) {
      const connection = connections.get(id);
      if (!connection) return;
      if (!catalogs.has(id)) {
        const catalog = hosted.discover(connection, signal).then(models => ({
          id, kind: id, label: kinds[id].label, installed: true, authenticated: true, models,
        }));
        catalogs.set(id, catalog);
      }
      return catalogs.get(id);
    },
    run(options) { return hosted.streamTurn(connections.get(options.provider), options); },
  };
  const providers = createProviders({ dataDir, connections: adapter, localModels: createLocalModels() });
  return {
    run: providers.run,
    describe: id => connections.has(id) ? adapter.get(id) : providers.describe(id, { signal }),
  };
}

module.exports = { createHeadlessProviders };
