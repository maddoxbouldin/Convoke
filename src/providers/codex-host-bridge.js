'use strict';

const { createHash, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { WebStandardStreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { AjvJsonSchemaValidator } = require('@modelcontextprotocol/sdk/validation/ajv');
const { screenshotResult } = require('./screenshot-result');
const { workerLaunchToolName, launchAnnotations, maxParallelLaunches } = require('./worker-launch-tool');

const loopback = '127.0.0.1';
const endpoint = '/mcp';
const maxTextLength = 60000;
const maxImageLength = 4 * 1024 * 1024;
// Longer than the longest command, so the command's own limit applies first.
const maxCallSeconds = 3900;
const hash = value => createHash('sha256').update(value).digest();

function textResult(text, isError = false) {
  const limited = text.length > maxTextLength ? text.slice(0, maxTextLength) + '\n[Tool output truncated.]' : text;
  return { content: [{ type: 'text', text: limited }], ...(isError && { isError }) };
}

async function openCodexHostBridge({ tools, execute, signal, chatReminder }) {
  signal?.throwIfAborted();
  const nonce = randomBytes(8).toString('hex');
  const name = 'convoke_workspace_' + nonce;
  const envKey = 'CONVOKE_MCP_TOKEN_' + nonce.toUpperCase();
  const token = randomBytes(32).toString('base64url');
  const authorizationDigest = hash('Bearer ' + token);
  const catalog = tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema,
    ...(name === workerLaunchToolName && { annotations: launchAnnotations }) }));
  const validator = new AjvJsonSchemaValidator();
  const allowlist = new Map(catalog.map(tool => [tool.name, validator.getValidator(tool.inputSchema)]));
  const lifetime = new AbortController();
  const sessions = new Map();
  const transports = new Set();
  let activeCalls = 0;
  async function executeTool(params, extra) {
    const validate = allowlist.get(params.name);
    if (!validate) return textResult('This Convoke tool is unavailable for this turn.', true);
    const input = params.arguments ?? {};
    if (!validate(input).valid) return textResult('The arguments do not match the Convoke tool schema.', true);
    // A lead waits on every sub-agent it launched together, on top of its other calls.
    if (activeCalls >= maxParallelLaunches + 8) return textResult('Too many Convoke tool calls are pending.', true);
    const active = AbortSignal.any([lifetime.signal, extra.signal, extra.authInfo.extra.signal,
      AbortSignal.timeout(maxCallSeconds * 1000)]);
    activeCalls++;
    try {
      active.throwIfAborted();
      const value = await execute(params.name, input, active);
      active.throwIfAborted();
      const image = screenshotResult(params.name, value);
      const reminder = chatReminder?.(params.name);
      const notice = reminder ? [{ type: 'text', text: reminder }] : [];
      if (image && image.base64.length <= maxImageLength) {
        return { content: [...(image.text ? [{ type: 'text', text: image.text }] : []),
          { type: 'image', data: image.base64, mimeType: image.mime }, ...notice] };
      }
      if (typeof value === 'string') return { content: [...textResult(value).content, ...notice] };
      return textResult(image ? 'The screenshot exceeds the MCP response limit.' : 'The tool returned unsupported content.', true);
    } catch (error) {
      const detail = typeof error?.message === 'string' && error.message;
      return textResult(active.aborted ? 'The Convoke tool request was canceled.' : detail || 'The Convoke tool failed.', true);
    } finally {
      activeCalls--;
    }
  }

  async function openSession() {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      // Room for the longest command, even when JSON escapes every character.
      maxRequestBodySize: 1024 * 1024,
      onsessioninitialized: id => { sessions.set(id, transport); },
      onsessionclosed: id => { sessions.delete(id); transports.delete(transport); },
    });
    transports.add(transport);
    const mcp = new Server({ name: 'convoke_workspace', version: '1.0.0' }, { capabilities: { tools: {} } });
    let initialized = false;
    mcp.oninitialized = () => { initialized = true; };
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: initialized ? catalog : [] }));
    mcp.setRequestHandler(CallToolRequestSchema, ({ params }, extra) => initialized ? executeTool(params, extra)
      : textResult('The Convoke MCP client must initialize before calling tools.', true));
    try {
      await mcp.connect(transport);
      return transport;
    } catch (error) {
      transports.delete(transport);
      await transport.close();
      throw error;
    }
  }

  let authority;
  const http = createServer({ maxHeaderSize: 8192, headersTimeout: 10000, requestTimeout: 15000, keepAliveTimeout: 1000 },
    async (req, res) => {
      const headers = req.headersDistinct;
      if (req.socket.remoteAddress !== loopback || headers.host?.length !== 1 || headers.host[0] !== authority || headers.origin) {
        res.writeHead(403).end();
        return;
      }
      if (req.url !== endpoint) { res.writeHead(404).end(); return; }
      if (!timingSafeEqual(authorizationDigest, hash(headers.authorization?.[0] ?? '')) || headers.authorization?.length !== 1) {
        res.writeHead(401).end();
        return;
      }
      // The client can get results from the POST stream. This bridge sends no unsolicited messages.
      if (req.method !== 'POST' && req.method !== 'DELETE') {
        res.writeHead(405, { Allow: 'POST, DELETE' }).end();
        return;
      }
      const sessionIds = headers['mcp-session-id'];
      if (sessionIds?.length > 1 || (!sessionIds && req.method === 'DELETE')) { res.writeHead(400).end(); return; }
      let transport = sessions.get(sessionIds?.[0]);
      if (sessionIds && !transport) { res.writeHead(404).end(); return; }
      if (lifetime.signal.aborted || (!transport && transports.size >= 8)) { res.writeHead(503).end(); return; }
      const disconnected = new AbortController();
      res.once('close', () => disconnected.abort());
      try {
        transport ??= await openSession();
        const request = new Request(`http://${authority}${endpoint}`, { method: req.method, headers: req.headers,
          ...(req.method === 'POST' && { body: Readable.toWeb(req, { strategy: { highWaterMark: 0 } }), duplex: 'half' }),
          signal: disconnected.signal });
        const response = await transport.handleRequest(request, { authInfo: { extra: { signal: disconnected.signal } } });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        if (response.body) {
          res.flushHeaders();
          await pipeline(Readable.fromWeb(response.body), res);
        } else res.end();
      } catch {
        if (res.headersSent) res.destroy();
        else res.writeHead(500).end();
      } finally {
        if (transport && !transport.sessionId) {
          transports.delete(transport);
          await transport.close();
        }
      }
    });
  http.maxConnections = 64;
  let closing;
  function close() {
    if (closing) return closing;
    signal?.removeEventListener('abort', close);
    const stopped = new Promise(resolve => http.close(resolve));
    closing = Promise.allSettled([stopped, ...Array.from(transports, transport => transport.close())]);
    lifetime.abort();
    sessions.clear();
    transports.clear();
    http.closeAllConnections();
    return closing;
  }
  try {
    http.listen({ port: 0, host: loopback });
    await once(http, 'listening');
    authority = `${loopback}:${http.address().port}`;
    signal?.addEventListener('abort', close, { once: true });
    signal?.throwIfAborted();
    // This private server dispatches through Convoke's existing action approval handlers.
    return { name, config: { url: `http://${authority}${endpoint}`, enabled: true, required: true,
      default_tools_approval_mode: 'approve', bearer_token_env_var: envKey, tool_timeout_sec: maxCallSeconds },
    envOverrides: { [envKey]: token }, close };
  } catch (error) {
    await close();
    throw error;
  }
}

module.exports = { openCodexHostBridge };
