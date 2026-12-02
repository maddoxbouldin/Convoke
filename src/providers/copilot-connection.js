'use strict';

const os = require('node:os');
const path = require('node:path');
const { environment } = require('./process');

const copilotOption = {
  kind: 'copilot-cli', label: 'GitHub Copilot CLI', group: 'Agent CLIs', authMode: 'cli',
  description: 'Connect your GitHub Copilot login. Sign in with copilot login, then check the connection.',
};

function packagedRuntime() {
  if (process.platform !== 'win32' || !process.resourcesPath || !__dirname.includes('app.asar')) return undefined;
  const platform = `${process.platform}-${process.arch}`;
  return path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', '@microsoft', `copilot-sdk-${platform}`,
    'prebuilds', platform, 'copilot-runtime.exe');
}

async function withClient({ cwd, signal, timeout }, task) {
  const { CopilotClient, RuntimeConnection } = await import('@microsoft/copilot-sdk');
  const deadline = AbortSignal.timeout(timeout);
  const lifetime = signal ? AbortSignal.any([deadline, signal]) : deadline;
  lifetime.throwIfAborted();
  const env = environment({});
  for (const key of Object.keys(env)) {
    if (/^(COPILOT_PROVIDER_|COPILOT_PROVIDERS_CONFIG$|COPILOT_GITHUB_TOKEN$|GH_TOKEN$|GITHUB_TOKEN$)/i.test(key)) delete env[key];
  }
  const client = new CopilotClient({
    mode: 'empty', github: { useLoggedInUser: true },
    runtime: RuntimeConnection.forSpawnedStdio({
      baseDirectory: path.resolve(env.COPILOT_HOME || path.join(os.homedir(), '.copilot')),
      workingDirectory: cwd, path: packagedRuntime(), env,
    }),
  });
  const abort = () => { void client.forceStop().catch(() => {}); };
  lifetime.addEventListener('abort', abort, { once: true });
  try {
    await client.start();
    lifetime.throwIfAborted();
    const result = await task(client);
    lifetime.throwIfAborted();
    return result;
  } finally {
    lifetime.removeEventListener('abort', abort);
    await client.stop().catch(() => client.forceStop()).catch(() => {});
  }
}

async function discoverCopilot({ cwd }) {
  try {
    return await withClient({ cwd, timeout: 14000 }, async client => {
      const auth = await client.getAuthStatus();
      if (!auth.isAuthenticated) return { installed: true, authenticated: false, models: [], status: 'sign-in-required',
        message: 'Sign in with copilot login, then check this connection again.' };
      const models = (await client.listModels()).filter(model => model.policy?.state !== 'disabled').map(model => ({
        id: model.id, label: model.name || model.id,
        reasoningModes: (model.supportedReasoningEfforts ?? []).map(id => ({ id, label: id[0].toUpperCase() + id.slice(1) })),
        ...(model.defaultReasoningEffort && { defaultReasoningMode: model.defaultReasoningEffort }),
      }));
      return { installed: true, authenticated: true, status: 'ready', models };
    });
  } catch {
    return { installed: false, authenticated: false, status: 'unavailable', models: [],
      message: 'The Copilot runtime could not start. Check the installation and refresh.' };
  }
}

function runCopilot({ cwd, model, reasoningMode, prompt, signal, onEvent }) {
  return withClient({ cwd, signal, timeout: 540000 }, async client => {
    const session = await client.createSession({
      model, workingDirectory: cwd, enableConfigDiscovery: false,
      ...(reasoningMode && { inference: { reasoningEffort: reasoningMode } }),
      tools: { availableTools: [] }, permissions: { onRequest: () => ({ kind: 'denied-by-rules' }) },
      events: { streaming: true },
      state: { infiniteSessions: { enabled: false }, enableCrossSessionStore: false, skipEmbeddingRetrieval: true,
        embeddingCacheStorage: 'in-memory' },
    });
    const usage = {};
    let streamed = '';
    session.on(event => {
      if (event.type === 'assistant.message_delta' && typeof event.data.deltaContent === 'string') {
        streamed += event.data.deltaContent;
        onEvent({ type: 'text_delta', text: event.data.deltaContent });
      }
      if (event.type === 'assistant.usage') {
        for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens']) {
          if (!Number.isFinite(event.data[key])) continue;
          const target = key === 'cacheReadTokens' ? 'cachedInputTokens' : key;
          usage[target] = (usage[target] ?? 0) + event.data[key];
        }
      }
    });
    try {
      const reply = await session.sendAndWait({ prompt }, 520000);
      const text = reply?.data.content || streamed;
      if (!text) throw new Error('Copilot did not return a response.');
      if (text.startsWith(streamed) && text.length > streamed.length) onEvent({ type: 'text_delta', text: text.slice(streamed.length) });
      if (Number.isFinite(usage.inputTokens) && Number.isFinite(usage.outputTokens)) usage.totalTokens = usage.inputTokens + usage.outputTokens;
      return { text, usage };
    } finally {
      await session.disconnect().catch(() => {});
      await client.deleteSession(session.sessionId).catch(() => {});
    }
  });
}

module.exports = { copilotOption, discoverCopilot, runCopilot };
