'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { findCommand, communicate } = require('./process');
const { validId } = require('./hosted-catalog');

const antigravityOption = {
  kind: 'antigravity-cli', label: 'Google Antigravity CLI', group: 'Agent CLIs', authMode: 'cli',
  description: 'Install Antigravity CLI and sign in with Google. Convoke keeps this connection in its own chat workspace.',
};
const loginMessage = 'Sign in with Google using Log in, then check the Antigravity CLI connection.';
const agent = 'convoke-chat';

async function locateAntigravity() {
  const executable = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const folders = (process.env.PATH || '').split(path.delimiter).map(folder => folder.replace(/^"|"$/g, ''));
  const local = process.env.LOCALAPPDATA;
  const override = process.env.CONVOKE_ANTIGRAVITY_PATH;
  return findCommand(override ? [override] : [
    ...(process.platform === 'win32' && local ? [path.join(local, 'agy', 'bin', executable)] : []),
    path.join(os.homedir(), '.local', 'bin', executable),
    ...folders.filter(folder => path.isAbsolute(folder)).map(folder => path.join(folder, executable)),
  ]);
}

async function antigravityEnvironment(cwd) {
  const home = path.join(cwd, 'antigravity-profile');
  const settingsDir = path.join(home, '.gemini', 'antigravity-cli');
  await fs.mkdir(settingsDir, { recursive: true, mode: 0o700 });
  // A private home keeps the CLI's normal sign-in flow while isolating global
  // hooks, plugins, MCP servers and rules from ordinary Antigravity projects.
  const rules = ['read_file', 'write_file', 'read_url', 'execute_url', 'command', 'mcp'].map(action => action + '(*)');
  await fs.writeFile(path.join(settingsDir, 'settings.json'), JSON.stringify({
    toolPermission: 'strict', allowNonWorkspaceAccess: false, permissions: { deny: rules },
  }), { flag: 'wx', mode: 0o600 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  // Untrusted temporary workspaces do not load project agents. Register the
  // restricted agent in the isolated profile's global customization directory.
  const agentsDir = path.join(home, '.gemini', 'config', 'agents');
  await fs.mkdir(agentsDir, { recursive: true, mode: 0o700 });
  const draft = path.join(agentsDir, randomUUID() + '.tmp');
  try {
    await fs.writeFile(draft, [
      '---', 'name: ' + agent, 'description: Convoke chat agent', 'mainAgent: true', 'subagent: false',
      'inheritMcp: false', 'inheritCustomizations: false', 'excludeDefaultComponents: true',
      'commandExecutionPolicy: "off"', 'tools: [send_message]', '---', 'Reply to the user in Convoke chat.',
    ].join('\n'), { flag: 'wx', mode: 0o600 });
    await fs.rename(draft, path.join(agentsDir, agent + '.md'));
  } finally {
    await fs.rm(draft, { force: true });
  }
  return {
    HOME: home, USERPROFILE: home, GEMINI_API_KEY: null, GOOGLE_API_KEY: null,
    GOOGLE_APPLICATION_CREDENTIALS: null, GOOGLE_CLOUD_PROJECT: null, GOOGLE_CLOUD_LOCATION: null,
    GOOGLE_GEMINI_BASE_URL: null, GOOGLE_VERTEX_BASE_URL: null, GOOGLE_GENAI_USE_VERTEXAI: null,
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  };
}

async function session({ cwd, signal, model, prompt, onEvent = () => {} }) {
  signal?.throwIfAborted();
  const command = await locateAntigravity();
  if (!command) throw new Error('Install Google Antigravity CLI (agy), then check the connection.');
  const envOverrides = await antigravityEnvironment(cwd);
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'convoke-antigravity-'));
  const lifetime = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(prompt ? 600_000 : 30_000)]);
  let sessionId;
  let text = '';
  try {
    return await communicate(command, ['acp', '--agent', agent, '--include-default-customizations=false'], {
      cwd: workspace, signal: lifetime, envOverrides,
      onMessage(message, send) {
        if (message.id != null && message.method) {
          const response = { jsonrpc: '2.0', id: message.id };
          if (message.method === 'session/request_permission') {
            send({ ...response, result: { outcome: { outcome: 'cancelled' } } });
          } else {
            send({ ...response, error: { code: -32601, message: 'This client capability is unavailable.' } });
          }
          return;
        }
        if (!sessionId || message.method !== 'session/update' || message.params?.sessionId !== sessionId) return;
        const update = message.params.update;
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
          text += update.content.text;
          onEvent({ type: 'text_delta', text: update.content.text });
        }
      },
    }, async ({ ask }) => {
      let id = 0;
      const rpc = (method, params, timeout) => ask(++id, { jsonrpc: '2.0', id, method, params }, timeout);
      const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'convoke', version: '1.0.0' } });
      if (init?.protocolVersion !== 1) throw new Error('unsupported-protocol');
      const active = await rpc('session/new', { cwd: workspace, mcpServers: [], _meta: { agy: { enabledTools: ['send_message'] } } });
      if (typeof active?.sessionId !== 'string' || !active.sessionId) throw new Error('invalid-session');
      sessionId = active.sessionId;
      const config = active.configOptions?.find(option => option.type === 'select' && (option.category === 'model' || option.id === 'model'));
      const currentModel = config?.currentValue ?? active.models?.currentModelId;
      const choices = config
        ? (config.options || []).flatMap(option => option.options ?? [option]).map(option => ({ id: option.value, name: option.name }))
        : (active.models?.availableModels || []).map(option => ({ id: option.modelId, name: option.name }));
      const models = choices.filter(option => validId(option.id)).map(({ id, name }) => ({
        id, label: name || id, isDefault: id === currentModel, reasoningModes: [],
        defaultReasoningMode: '', supportsImageInput: false, source: 'Antigravity CLI session',
      }));
      if (!models.length) throw new Error('no-models');
      if (!prompt) return { installed: true, authenticated: true, status: 'ready', models };
      if (!models.some(option => option.id === model)) throw new Error('model-unavailable');
      if (currentModel !== model) {
        if (config) await rpc('session/set_config_option', { sessionId, configId: config.id, value: model });
        else await rpc('session/set_model', { sessionId, modelId: model });
      }
      const input = /^\s*\//.test(prompt) ? 'Convoke chat message\n\n' + prompt : prompt;
      const result = await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: input }] }, 590_000);
      if (result?.stopReason !== 'end_turn' || !text.trim()) throw new Error('incomplete');
      return { text, usage: {} };
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (/authenticat(?:ion|e)|sign.in|log.in/i.test(error.message)) throw new Error(loginMessage);
    const messages = {
      'unsupported-protocol': 'Update Antigravity CLI to a version that supports ACP.',
      'no-models': 'Antigravity CLI did not list any models for this account.',
      'model-unavailable': 'The selected Antigravity model is unavailable. Refresh the connection.',
      incomplete: 'Antigravity CLI ended the turn without a complete reply.',
    };
    throw new Error(messages[error.message] || 'Antigravity CLI could not complete the session. Check your sign-in, CLI version and connection.');
  } finally {
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function discoverAntigravity(options) {
  try { return await session(options); }
  catch (error) {
    return { installed: !error.message.startsWith('Install'), authenticated: false, status: 'unavailable', models: [], message: error.message };
  }
}

module.exports = { antigravityOption, locateAntigravity, antigravityEnvironment, discoverAntigravity, runAntigravity: session };
