'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const listName = 'list_mcp_tools';
const callName = 'call_mcp_tool';
const addTool = {
  type: 'function', name: 'add_mcp_server',
  description: 'Save and enable an MCP server in Convoke Settings using the chat’s approval mode. Use the returned server ID with list_mcp_tools. Provide environment variable names for credentials. Never include secrets in arguments or URLs.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['name', 'transport'],
    properties: {
      name: { type: 'string', description: 'A distinct display name.' },
      transport: { type: 'string', enum: ['stdio', 'http'] },
      command: { type: 'string', description: 'For stdio, the executable. Use a native executable on Windows.' },
      args: { type: 'array', items: { type: 'string' }, description: 'For stdio, individual literal arguments.' },
      envVars: { type: 'array', items: { type: 'string' }, description: 'For stdio, names of environment variables to forward.' },
      url: { type: 'string', description: 'For Streamable HTTP, the endpoint URL.' },
      bearerTokenEnv: { type: 'string', description: 'For HTTP, the optional environment variable name holding the bearer token.' },
    },
  },
};
const installPluginTool = {
  type: 'function', name: 'install_plugin',
  description: 'Install an existing local plugin folder in Convoke Settings using the chat’s approval mode. Bundled MCP servers start disabled.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['path'],
    properties: { path: { type: 'string', description: 'Absolute path to the plugin folder.' } },
  },
};
const listExtensionsTool = {
  type: 'function', name: 'list_convoke_extensions',
  description: 'List enabled Convoke skills and plugins. Results contain metadata and may include nextOffset for the next page.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: { offset: { type: 'integer', minimum: 0, description: 'An optional nextOffset from a preceding page.' } },
  },
};
const readSkillTool = {
  type: 'function', name: 'read_convoke_skill',
  description: 'Load the full instructions of one enabled Convoke skill using its exact catalog ID.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['id'],
    properties: { id: { type: 'string', minLength: 1, maxLength: 64, description: 'The skill ID from the enabled Convoke catalog.' } },
  },
};
const maxOutput = 60000;
const invalidLabel = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

function normalizeMcpServers(servers) {
  if (!Array.isArray(servers) || servers.length > 64) throw new Error('Configure up to 64 MCP servers.');
  const ids = new Set();
  return servers.map(raw => {
    const id = raw?.id;
    const name = typeof raw?.name === 'string' && raw.name.trim();
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id) || ids.has(id)) throw new Error('Each MCP server needs a distinct ID.');
    if (!name || name.length > 100 || invalidLabel.test(name)) throw new Error('Enter a server name of up to 100 characters.');
    ids.add(id);
    const common = { id, name, enabled: raw.enabled === true, transport: raw.transport };
    if (raw.transport === 'stdio') {
      const command = typeof raw.command === 'string' && raw.command.trim();
      const args = raw.args ?? [];
      if (!command || command.length > 4096 || invalidLabel.test(command)) throw new Error('Enter a valid MCP server executable.');
      if (!Array.isArray(args) || args.length > 128 || args.some(arg => typeof arg !== 'string' || arg.length > 16000 || arg.includes('\0'))) {
        throw new Error('Enter the command arguments as individual strings.');
      }
      const envVars = raw.envVars ?? [];
      if (!Array.isArray(envVars) || envVars.length > 64 || envVars.some(key => typeof key !== 'string' || !/^[a-z_][a-z0-9_]{0,127}$/i.test(key))) {
        throw new Error('Enter environment variable names without their values.');
      }
      return { ...common, command, args: [...args], envVars: [...new Set(envVars)] };
    }
    if (raw.transport !== 'http') throw new Error('Choose stdio or Streamable HTTP for the server transport.');
    let url;
    try { url = new URL(raw.url); } catch { throw new Error('Enter a valid MCP endpoint URL.'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || url.search || url.href.length > 4096) {
      throw new Error('Use an HTTP or HTTPS endpoint without embedded credentials, query parameters, or fragments.');
    }
    const bearerTokenEnv = raw.bearerTokenEnv?.trim() || '';
    if (bearerTokenEnv && !/^[a-z_][a-z0-9_]{0,127}$/i.test(bearerTokenEnv)) throw new Error('Enter the name of the environment variable holding the bearer token.');
    if (bearerTokenEnv && url.protocol === 'http:' && !['localhost', '[::1]', '127.0.0.1'].includes(url.hostname)) {
      throw new Error('Use HTTPS for a remote MCP endpoint with a bearer token.');
    }
    return { ...common, url: url.href, bearerTokenEnv };
  });
}

function appendMcpServer(existing, server) {
  const servers = normalizeMcpServers([...existing, server]);
  const next = servers.at(-1);
  const commandKey = command => process.platform === 'win32' ? command.toLowerCase() : command;
  for (const saved of servers.slice(0, -1)) {
    if (saved.name.toLowerCase() === next.name.toLowerCase()) throw new Error('An MCP server with this name already exists in Settings.');
    if (saved.transport !== next.transport) continue;
    const sameTarget = next.transport === 'http' ? saved.url === next.url
      : commandKey(saved.command) === commandKey(next.command) && JSON.stringify(saved.args) === JSON.stringify(next.args);
    if (sameTarget) throw new Error('This MCP server is already configured in Settings.');
  }
  return servers;
}

function proposedServer(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Provide an MCP server configuration.');
  if (!['stdio', 'http'].includes(input.transport)) throw new Error('Choose stdio or Streamable HTTP for the server transport.');
  const fields = input.transport === 'stdio' ? ['command', 'args', 'envVars'] : ['url', 'bearerTokenEnv'];
  if (Object.keys(input).some(key => !['name', 'transport', ...fields].includes(key))) {
    throw new Error('Use only the fields for the selected transport. Reference credentials by environment variable name.');
  }
  if (input.transport === 'http' && (typeof input.url !== 'string' ||
      (input.bearerTokenEnv !== undefined && typeof input.bearerTokenEnv !== 'string'))) {
    throw new Error('Provide the HTTP endpoint URL and optional bearer token environment variable name as strings.');
  }
  const [server] = normalizeMcpServers([{ ...input, id: randomUUID(), enabled: true }]);
  if (server.args?.some(arg => invalidLabel.test(arg))) {
    throw new Error('Use MCP arguments without control or text direction characters.');
  }
  return server;
}

// Resolve only native executables on Windows. This prevents automatic cmd.exe
// wrapping by cross-spawn and keeps each argument literal, including spaces.
async function executable(command) {
  if (process.platform !== 'win32') return command;
  if (path.extname(command) && !/\.exe$/i.test(command)) throw new Error('Use a Windows executable such as node.exe or python.exe and put the script path in Arguments.');
  const name = /\.exe$/i.test(command) ? command : command + '.exe';
  const paths = path.isAbsolute(name) ? [name] : (process.env.PATH || '').split(path.delimiter)
    .map(p => p.replace(/^"|"$/g, '')).filter(p => path.isAbsolute(p) && path.basename(name) === name).map(p => path.join(p, name));
  for (const file of paths) {
    try { if ((await fs.stat(file)).isFile()) return file; } catch { /* Check the next PATH entry. */ }
  }
  throw new Error('The MCP executable could not be found. Enter its full path or a program on PATH.');
}

async function connect(server, { signal, cwd, fetchImpl = fetch } = {}) {
  signal?.throwIfAborted();
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  let transport;
  if (server.transport === 'stdio') {
    const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
    const env = {};
    for (const name of server.envVars) {
      if (process.env[name] === undefined) throw new Error('The MCP environment variable ' + name + ' is unavailable.');
      Object.defineProperty(env, name, { value: process.env[name], enumerable: true });
    }
    transport = new StdioClientTransport({ command: await executable(server.command), args: server.args, cwd, env,
      stderr: 'ignore', maxBufferSize: 4 * 1024 * 1024 });
  } else {
    const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const token = server.bearerTokenEnv && process.env[server.bearerTokenEnv];
    if (server.bearerTokenEnv && !token) throw new Error('The configured bearer token environment variable is empty or unavailable.');
    transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { redirect: 'error', headers: token ? { Authorization: 'Bearer ' + token } : {} },
      fetch: async (url, init = {}) => {
        const life = [signal, init.signal, AbortSignal.timeout(630000)].filter(Boolean);
        const response = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.any(life) });
        if (!response.body) return response;
        let received = 0;
        const limited = response.body.pipeThrough(new TransformStream({ transform(chunk, controller) {
          received += chunk.length;
          if (received > 4 * 1024 * 1024) throw new Error('The MCP server response exceeds 4 MiB.');
          controller.enqueue(chunk);
        } }));
        return new Response(limited, { status: response.status, statusText: response.statusText, headers: response.headers });
      },
    });
  }
  const client = new Client({ name: 'Convoke', version: '1.0.0' }, { capabilities: {} });
  async function close() {
    if (transport.sessionId && !signal?.aborted) {
      // DELETE is optional. Bound session cleanup independently of the run.
      const timeout = setTimeout(() => { void client.close().catch(() => {}); }, 1000);
      try { await transport.terminateSession(); } catch { /* The server may already have closed. */ }
      finally { clearTimeout(timeout); }
    }
    await client.close();
  }
  try {
    await client.connect(transport, { signal, timeout: 12000 });
    return { client, close };
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}

async function listTools(client, signal) {
  if (!client.getServerCapabilities()?.tools) return [];
  let cursor;
  const cursors = new Set();
  const tools = [];
  do {
    const page = await client.listTools(cursor ? { cursor } : {}, { signal, timeout: 12000 });
    for (const { name, description, inputSchema } of page.tools) tools.push({ name, description, inputSchema });
    cursor = page.nextCursor;
    if (tools.length > 2048 || cursors.size > 128 || (cursor && cursors.has(cursor))) throw new Error('The MCP server returned an oversized or repeating tool catalog.');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return tools;
}

async function testMcpServer(input, options = {}) {
  const [server] = normalizeMcpServers([input]);
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(18000)].filter(Boolean));
  if (options.cwd) await fs.mkdir(options.cwd, { recursive: true });
  const session = await connect(server, { ...options, signal });
  try {
    const tools = await listTools(session.client, signal);
    return { name: server.name, toolCount: tools.length, tools: tools.map(tool => tool.name) };
  } finally { await session.close(); }
}

function textResult(result) {
  const content = (result.content || []).map(block => {
    if (block.type === 'text' || block.type === 'resource_link') return block;
    if (block.type === 'resource' && typeof block.resource?.text === 'string') return block;
    return { type: block.type, text: 'Non-text content omitted.', mimeType: block.mimeType || block.resource?.mimeType };
  });
  const raw = JSON.stringify({ content, structuredContent: result.structuredContent });
  const text = raw.length > maxOutput ? raw.slice(0, maxOutput) + '\n[Tool output truncated]' : raw;
  if (result.isError) throw new Error(text);
  return text;
}

function createMcpService({ getServers, addServer, importPlugin, listConvokeExtensions, readConvokeSkill }) {
  async function forTurn({ approveAction, toolsDisabled, signal, cwd, onEvent }) {
    if (toolsDisabled || typeof approveAction !== 'function') return null;
    const configs = normalizeMcpServers(await getServers()).filter(server => server.enabled);
    if (!configs.length && !addServer && !importPlugin && !listConvokeExtensions && !readConvokeSkill) return null;
    const sessions = new Map();
    const servers = configs.map(({ id, name }) => ({ id, name }));
    const serverProperty = addServer ? { type: 'string', description: 'An enabled server ID from the list or add_mcp_server.' }
      : { type: 'string', enum: servers.map(s => s.id) };
    const tools = [
      ...(addServer ? [addTool] : []),
      ...(importPlugin ? [installPluginTool] : []),
      ...(listConvokeExtensions ? [listExtensionsTool] : []),
      ...(readConvokeSkill ? [readSkillTool] : []),
    ];
    if (configs.length || addServer) tools.push(
      { type: 'function', name: listName, description: 'List tool names, descriptions and input schemas on a configured MCP server. ' + JSON.stringify(servers),
        inputSchema: { type: 'object', properties: { server: serverProperty, tool: { type: 'string', description: 'Optional exact name to inspect a single tool.' } }, required: ['server'], additionalProperties: false } },
      { type: 'function', name: callName, description: 'Call a tool on a configured MCP server using its exact name and JSON arguments from list_mcp_tools.',
        inputSchema: { type: 'object', properties: { server: serverProperty, tool: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } },
          required: ['server', 'tool', 'arguments'], additionalProperties: false } },
    );
    async function execute(method, input, callSignal) {
      const active = AbortSignal.any([signal, callSignal].filter(Boolean));
      active.throwIfAborted();
      if (method === listExtensionsTool.name && listConvokeExtensions) {
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'offset') ||
            (Object.hasOwn(input, 'offset') && (!Number.isSafeInteger(input.offset) || input.offset < 0))) {
          throw new Error('Provide an empty object or a nextOffset from the Convoke catalog.');
        }
        return JSON.stringify(listConvokeExtensions(input.offset));
      }
      if (method === readSkillTool.name && readConvokeSkill) {
        if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(input, 'id') || Object.keys(input).length !== 1) {
          throw new Error('Provide only the exact ID of an enabled Convoke skill.');
        }
        return readConvokeSkill(input.id);
      }
      if (method === addTool.name && addServer) {
        const server = proposedServer(input);
        const details = 'Save and enable this server for all Convoke chats.\n' + JSON.stringify(server, null, 2);
        if (details.length > 32000) throw new Error('The MCP server configuration exceeds 32,000 characters.');
        appendMcpServer(await getServers(), server);
        active.throwIfAborted();
        const approved = await approveAction({ kind: 'mcp_registration', title: 'Add MCP server · ' + server.name,
          details, requireUser: true, autoEligible: false }, active);
        active.throwIfAborted();
        if (approved !== true) throw new Error('The MCP server registration was declined.');
        // The settings owner checks for conflicts again when committing the approved configuration.
        await addServer(server);
        configs.push(server);
        return JSON.stringify({ server: server.id, name: server.name, message: 'Saved in Settings. Use this ID with list_mcp_tools.' });
      }
      if (method === installPluginTool.name && importPlugin) {
        const source = input?.path;
        if (typeof source !== 'string' || !path.isAbsolute(source) || source.length > 4096 || invalidLabel.test(source) ||
            Object.keys(input).some(key => key !== 'path')) throw new Error('Provide only an absolute path to a local plugin folder.');
        const approved = await approveAction({ kind: 'plugin_installation', title: 'Install plugin',
          details: 'Import this folder into Convoke Settings. Bundled MCP servers start disabled.\n' + source,
          requireUser: true, autoEligible: false }, active);
        active.throwIfAborted();
        if (approved !== true) throw new Error('The plugin installation was declined.');
        const { id, name, skills, mcpServers } = await importPlugin(source);
        return JSON.stringify({ plugin: id, name, skills, mcpServers });
      }
      const server = configs.find(item => item.id === input?.server);
      if (!server || ![listName, callName].includes(method)) throw new Error('Choose an enabled MCP server and a listed tool.');
      const listing = method === listName;
      if ((!listing || input.tool !== undefined) && (typeof input.tool !== 'string' || !input.tool || input.tool.length > 256 || invalidLabel.test(input.tool))) throw new Error('Enter a valid MCP tool name.');
      if (!listing && (!input.arguments || typeof input.arguments !== 'object' || Array.isArray(input.arguments))) throw new Error('MCP tool arguments must be a JSON object.');
      const argumentsText = listing ? '' : JSON.stringify(input.arguments, null, 2);
      if (argumentsText.length > 32000) throw new Error('MCP tool arguments exceed 32,000 characters.');
      const title = listing ? 'List tools on ' + server.name : server.name + ' · ' + input.tool;
      const target = server.transport === 'stdio' ? JSON.stringify([server.command, ...server.args]) : server.url;
      const details = [server.name + ' (' + server.id + ')', target, listing ? 'List available tools' : input.tool, argumentsText].filter(Boolean).join('\n');
      const approved = await approveAction({ kind: 'mcp', title, details, autoEligible: false }, active);
      active.throwIfAborted();
      if (approved !== true) throw new Error('The MCP request was declined.');
      const current = normalizeMcpServers(await getServers()).find(item => item.id === server.id);
      if (JSON.stringify(current) !== JSON.stringify(server)) throw new Error('This MCP server configuration changed. Start a new turn.');
      onEvent?.({ type: 'status', text: title });
      const activity = { type: 'mcp_tool_activity', activityId: randomUUID(), server: server.name, tool: input.tool, listing };
      onEvent?.({ ...activity, status: 'running' });
      async function perform() {
        if (!sessions.has(server.id)) {
          const opening = connect(server, { cwd, signal }).catch(error => { sessions.delete(server.id); throw error; });
          sessions.set(server.id, opening);
        }
        const { client } = await sessions.get(server.id);
        active.throwIfAborted();
        if (!listing) {
          const result = await client.callTool({ name: input.tool, arguments: JSON.parse(argumentsText) }, undefined, { signal: active, timeout: 600000 });
          return textResult(result);
        }
        const all = await listTools(client, active);
        const found = input.tool ? all.filter(t => t.name === input.tool) : all;
        const catalog = JSON.stringify(found);
        if (catalog.length <= maxOutput) return catalog;
        if (input.tool) throw new Error('The schema for this tool exceeds the display limit.');
        const names = found.map(t => t.name);
        let count = names.length;
        while (JSON.stringify(names.slice(0, count)).length > maxOutput - 300) count = Math.floor(count / 2);
        return JSON.stringify({ tools: names.slice(0, count), total: names.length,
          message: 'Request one exact tool name with list_mcp_tools to inspect its schema.' });
      }
      try {
        const result = await perform();
        onEvent?.({ ...activity, status: 'succeeded' });
        return result;
      } catch (error) {
        onEvent?.({ ...activity, status: active.aborted || error.name === 'AbortError' ? 'canceled' : 'failed',
          error: String(error.message || error).split(/\r?\n/, 1)[0].slice(0, 400) });
        throw error;
      }
    }
    async function close() {
      await Promise.allSettled([...sessions.values()].map(async opening => (await opening).close()));
    }
    return { tools, execute, close };
  }
  return { forTurn };
}

module.exports = { normalizeMcpServers, appendMcpServer, testMcpServer, createMcpService, connect };
