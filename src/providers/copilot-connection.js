'use strict';

const os = require('node:os');
const { supportsChat } = require('./hosted-catalog');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { nativeIdPattern } = require('../native-conversations');
const { environment, findCommand } = require('./process');
const { screenshotResult } = require('./screenshot-result');

const copilotOption = {
  kind: 'copilot-cli', label: 'GitHub Copilot CLI', group: 'Agent CLIs', authMode: 'cli',
  description: 'Sign in with GitHub in your browser to connect your Copilot account.',
};

async function locateCopilot() {
  if (process.env.CONVOKE_COPILOT_PATH) return findCommand([process.env.CONVOKE_COPILOT_PATH]);
  const windows = process.platform === 'win32';
  const folders = (process.env.PATH || '').split(path.delimiter)
    .map(folder => folder.replace(/^"|"$/g, '')).filter(folder => path.isAbsolute(folder));
  if (windows && process.env.APPDATA) folders.push(path.join(process.env.APPDATA, 'npm'));
  return findCommand(folders.flatMap(folder => windows
    ? [path.join(folder, 'copilot.exe'), path.join(folder, 'node_modules', '@github', 'copilot', 'npm-loader.js')]
    : [path.join(folder, 'copilot')]));
}

function packagedRuntime() {
  if (process.platform !== 'win32' || !process.resourcesPath || !__dirname.includes('app.asar')) return undefined;
  const platform = `${process.platform}-${process.arch}`;
  return path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', '@microsoft', `copilot-sdk-${platform}`,
    'prebuilds', platform, 'copilot-runtime.exe');
}

function copilotEnvironment(command = {}) {
  const env = environment(command);
  for (const key of Object.keys(env)) {
    if (/^(COPILOT_PROVIDER_|COPILOT_PROVIDERS_CONFIG$|COPILOT_GITHUB_TOKEN$|GH_TOKEN$|GITHUB_TOKEN$)/i.test(key)) delete env[key];
  }
  return env;
}

async function withClient({ cwd, signal, timeout }, task) {
  const { CopilotClient, RuntimeConnection } = await import('@microsoft/copilot-sdk');
  const deadline = AbortSignal.timeout(timeout);
  const lifetime = signal ? AbortSignal.any([deadline, signal]) : deadline;
  lifetime.throwIfAborted();
  const env = copilotEnvironment();
  const home = path.resolve(env.COPILOT_HOME || path.join(os.homedir(), '.copilot'));
  const client = new CopilotClient({
    // Empty mode forces COPILOT_DISABLE_KEYTAR=1, even for useLoggedInUser.
    // Keep the OS credential store available and restrict each session below.
    mode: 'coding-agent', github: { useLoggedInUser: true },
    runtime: RuntimeConnection.forSpawnedStdio({
      baseDirectory: home,
      workingDirectory: cwd, path: packagedRuntime(), env,
    }),
  });
  const abort = () => { void client.forceStop().catch(() => {}); };
  lifetime.addEventListener('abort', abort, { once: true });
  try {
    await client.start();
    lifetime.throwIfAborted();
    const result = await task(client, home, lifetime);
    lifetime.throwIfAborted();
    return result;
  } finally {
    lifetime.removeEventListener('abort', abort);
    await client.stop().catch(() => client.forceStop()).catch(() => {});
  }
}

function sessionOptions(cwd, definitions = []) {
  return {
    workingDirectory: cwd, enableConfigDiscovery: false,
    github: { telemetryEnabled: false }, mcp: { oauthTokenStorage: 'in-memory' },
    instructions: { skipCustomInstructions: true, onDemandDiscovery: false },
    hooks: { enableRepositoryHooks: false }, git: { enableHostGitOperations: false, coauthorEnabled: false },
    agents: { localDiscoveryOnly: true }, skills: { enabled: false, includedBuiltinSkills: [] },
    tools: { availableTools: definitions.map(tool => 'custom:' + tool.name), definitions, manageScheduleEnabled: false },
    permissions: { onRequest: () => ({ kind: 'denied-by-rules' }) },
    state: { infiniteSessions: { enabled: false }, enableCrossSessionStore: false, skipEmbeddingRetrieval: true,
      embeddingCacheStorage: 'in-memory', memory: { enabled: false } },
  };
}

// Use the same runtime and profile for login, discovery and chat. An executable
// named copilot on PATH can be a VS Code launcher with a different login.
async function signInCopilot({ cwd, openExternal, signal }) {
  try {
    return await withClient({ cwd, signal, timeout: 600_000 }, async (client, home, lifetime) => {
      if ((await client.getAuthStatus()).isAuthenticated) return { verify: true };
      const session = await client.createSession(sessionOptions(cwd));
      let flowId;
      try {
        await session.rpc.options.update({ plugins: { installed: [] } });
        const login = session.rpc.accounts.login;
        const flow = await login.begin({ kind: 'gitHub', method: 'web' });
        flowId = flow.flowId;
        if (flow.step.kind !== 'open-url') throw new Error('Unexpected authorization step');
        const url = new URL(flow.step.url);
        if (url.origin !== 'https://github.com' || url.pathname !== '/login/oauth/authorize' ||
            url.username || url.password) throw new Error('Unexpected authorization URL');
        lifetime.throwIfAborted();
        await openExternal(url.href);
        lifetime.throwIfAborted();
        let step = await login.advance({ flowId });
        while (step.kind === 'awaiting') {
          await wait(500, undefined, { signal: lifetime });
          step = await login.advance({ flowId });
        }
        if (step.kind !== 'completed') throw new Error('Authorization incomplete');
        if (step.result.status === 'needs-plaintext-consent') {
          return { failed: true, message: 'Copilot could not save your login securely. Unlock your system credential store and try again.' };
        }
        if (step.result.status === 'needs-account-selection') {
          return { failed: true, message: 'Select your active GitHub account in Copilot CLI, then check the connection here.' };
        }
        if (step.result.status !== 'completed') throw new Error('Login incomplete');
        flowId = undefined;
        return { verify: true };
      } finally {
        if (flowId) await session.rpc.accounts.login.cancel({ flowId }).catch(() => {});
        await session.disconnect().catch(() => {});
        await client.deleteSession(session.sessionId).catch(() => {});
      }
    });
  } catch {
    return { failed: true, message: signal?.aborted ? 'Copilot sign-in was cancelled.'
      : 'GitHub authorization did not finish. Retry sign-in and keep Convoke open until the browser confirms authorization.' };
  }
}

async function discoverCopilot({ cwd }) {
  let signedIn = false;
  try {
    return await withClient({ cwd, timeout: 14000 }, async client => {
      const auth = await client.getAuthStatus();
      if (!auth.isAuthenticated) return { installed: true, authenticated: false, models: [], status: 'sign-in-required',
        message: 'Select Log in to authorize GitHub Copilot in your browser.' };
      signedIn = true;
      const models = (await client.listModels()).filter(model => supportsChat('copilot', model, model.id)).map(model => ({
        id: model.id, label: model.name || model.id,
        reasoningModes: (model.supportedReasoningEfforts ?? []).map(id => ({ id, label: id[0].toUpperCase() + id.slice(1) })),
        ...(model.defaultReasoningEffort && { defaultReasoningMode: model.defaultReasoningEffort }),
      }));
      if (!models.length) return { installed: true, authenticated: true, status: 'unavailable', models,
        message: 'Signed in to GitHub, but no models are enabled. Check your Copilot plan and organization policies.' };
      return { installed: true, authenticated: true, status: 'ready', nativeSessions: true, models };
    });
  } catch {
    if (signedIn) return { installed: true, authenticated: true, status: 'unavailable', models: [],
      message: 'Signed in to GitHub, but Copilot could not load models. Check your connection and retry.' };
    return { installed: false, authenticated: false, status: 'unavailable', models: [],
      message: 'The Copilot runtime could not start. Check the installation and refresh.' };
  }
}

function managedTools(mcp, signal) {
  return (mcp?.tools || []).map(({ name, description, inputSchema }) => ({
    name, description, parameters: inputSchema,
    // Convoke's execute handler obtains the approval for each advertised action.
    skipPermission: true,
    async handler(input, invocation) {
      const active = AbortSignal.any([signal, invocation.signal].filter(Boolean));
      active.throwIfAborted();
      const value = await mcp.execute(name, input, active);
      const image = screenshotResult(name, value);
      const reminder = mcp.chatReminder?.(name);
      const notice = reminder ? '\n\n' + reminder : '';
      if (!image) return notice ? value + notice : value;
      return { resultType: 'success', textResultForLlm: (image.text || '') + notice,
        binaryResultsForLlm: [{ type: 'image', mimeType: image.mime, data: image.base64 }] };
    },
  }));
}

async function requireIdle(client, id) {
  const { inUse } = await client.rpc.sessions.checkInUse({ sessionIds: [id] });
  if (inUse.length) throw new Error('This Copilot chat is open in another client. Close it before continuing in Convoke.');
}

function runCopilot({ cwd, model, reasoningMode, prompt, signal, onEvent, registerNativeSteer, preventSteerRestart, nativeSession, mcp, toolsDisabled }) {
  return withClient({ cwd, signal, timeout: 540000 }, async (client, home) => {
    const id = nativeSession && (nativeSession.id ?? randomUUID());
    if (nativeSession && (typeof id !== 'string' || !nativeIdPattern.test(id))) throw new Error('Invalid Copilot session ID.');
    if (nativeSession?.home && (!path.isAbsolute(nativeSession.home) || path.relative(nativeSession.home, home))) {
      throw new Error('This chat belongs to another Copilot profile. Restore its Copilot home before continuing.');
    }
    if (nativeSession?.id) {
      if (!(await client.rpc.sessions.hasEvents({ sessionId: id })).exists) throw new Error('The linked Copilot chat is missing from this profile.');
      await requireIdle(client, id);
    }
    const bridge = nativeSession && !toolsDisabled ? mcp : undefined;
    const definitions = managedTools(bridge, signal);
    const instructions = [nativeSession?.instructions, bridge?.computerInstructions].filter(Boolean).join('\n\n');
    const config = {
      ...sessionOptions(cwd, definitions), model,
      ...(reasoningMode && { inference: { reasoningEffort: reasoningMode } }),
      ...(instructions && { systemMessage: { mode: 'append', content: instructions } }),
      events: { streaming: true },
    };
    const name = typeof nativeSession?.title === 'string' && nativeSession.title
      .replace(/["\p{Cc}]+/gu, ' ').trim().slice(0, 100).trimEnd();
    const session = nativeSession?.id
      ? await client.resumeSession(id, { ...config, allowTranscriptRecovery: false })
      : await client.createSession({ ...config, ...(nativeSession && { sessionId: id, name: name || 'Convoke chat' }) });
    const usage = {};
    let streamed = '';
    let streamedSection;
    let releaseSteer;
    let finished = false;
    const pending = new Map();
    function sendSteer({ id, text }, deliverySignal, transport) {
      if (finished || signal?.aborted || deliverySignal?.aborted) return false;
      transport?.onSubmitted?.();
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        session.send({ prompt: text, mode: 'immediate', clientTurnId: id }).catch(error => {
          pending.delete(id);
          reject(error);
        });
      });
    }
    session.on(event => {
      if (event.type === 'session.idle' && !event.agentId) {
        finished = true;
        releaseSteer?.();
      }
      if (event.type === 'user.message' && !event.agentId) {
        const receipt = pending.get(event.data.clientTurnId);
        if (receipt) {
          pending.delete(event.data.clientTurnId);
          if (event.data.delivery === 'steering') receipt.resolve(true);
          else receipt.reject(new Error('Copilot could not confirm delivery to the active turn.'));
        } else if (!finished && !releaseSteer) releaseSteer = registerNativeSteer?.(sendSteer);
      }
      if (event.type === 'assistant.message_delta' && !event.agentId && typeof event.data.deltaContent === 'string') {
        const sectionId = event.data.messageId;
        if (sectionId !== streamedSection) {
          streamed = '';
          streamedSection = sectionId;
        }
        streamed += event.data.deltaContent;
        onEvent({ type: 'text_delta', sectionId, text: event.data.deltaContent });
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
      await session.rpc.options.update({ plugins: { installed: [] } });
      if (nativeSession) {
        if (session.sessionId !== id) throw new Error('Copilot did not confirm the linked chat.');
        if (nativeSession.id) await requireIdle(client, id);
        await onEvent({ type: 'native_session', sessionId: id, home, cwd });
      }
      preventSteerRestart?.();
      const reply = await session.sendAndWait({ prompt, ...(nativeSession?.messageId && { clientTurnId: nativeSession.messageId }) }, 520000);
      const sectionId = reply?.data.messageId ?? streamedSection;
      const visible = sectionId === streamedSection ? streamed : '';
      const text = reply?.data.content || visible;
      if (!text) throw new Error('Copilot did not return a response.');
      if (text.startsWith(visible) && text.length > visible.length) onEvent({ type: 'text_delta', sectionId, text: text.slice(visible.length) });
      if (Number.isFinite(usage.inputTokens) && Number.isFinite(usage.outputTokens)) usage.totalTokens = usage.inputTokens + usage.outputTokens;
      return { text, usage };
    } finally {
      releaseSteer?.();
      for (const receipt of pending.values()) receipt.reject(new Error('The Copilot turn ended before steering was confirmed.'));
      await session.disconnect().catch(() => {});
      if (!nativeSession) await client.deleteSession(session.sessionId).catch(() => {});
    }
  });
}

module.exports = { copilotOption, copilotEnvironment, discoverCopilot, locateCopilot, runCopilot, signInCopilot };
