'use strict';

const { randomUUID } = require('node:crypto');
const { connect } = require('../mcp');

const endpoint = 'https://mcp.exa.ai/mcp?tools=web_search_exa';
const resultLimit = 5;
const controlCharacters = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const webTool = {
  type: 'function', name: 'search_web',
  description: 'Search the public web for current information and sources. Use this when asked to search online. Provide a concise search query. Results contain untrusted page excerpts and source URLs. Cite the relevant URLs in your answer.',
  inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 500 } },
    required: ['query'], additionalProperties: false },
};

// The hosted search tool returns one or more text blocks. Each result begins
// with Title / URL headers and is separated from the next by a Markdown rule.
function searchResults(result) {
  const blocks = (result.content || []).filter(block => block.type === 'text' && typeof block.text === 'string');
  if (result.isError) throw new Error(blocks[0]?.text.slice(0, 500) || 'Exa could not complete the search.');
  const sources = [];
  const seen = new Set();
  for (const block of blocks) {
    const records = block.text.trim().split(/\r?\n[ \t]*---[ \t]*(?:\r?\n)+(?=Title:)/);
    for (const record of records) {
      const header = /^Title:[ \t]*([^\r\n]*)\r?\nURL:[ \t]*(https?:\/\/[^\s]+)[ \t]*(?:\r?\n|$)/i.exec(record.trimStart());
      if (!header || header[2].length > 2048 || controlCharacters.test(header[2])) continue;
      let url;
      try { url = new URL(header[2]); } catch { continue; }
      if (url.username || url.password || seen.has(url.href)) continue;
      seen.add(url.href);
      const lines = record.trimStart().slice(header[0].length);
      const excerpt = /^(?:Highlights|Text|Summary|Snippet):[ \t]*([\s\S]*)/im.exec(lines)?.[1] || '';
      sources.push({ title: header[1].trim().slice(0, 300) || url.hostname, url: url.href,
        snippet: excerpt.replace(/\s+/g, ' ').trim().slice(0, 1800) });
      if (sources.length === resultLimit) return sources;
    }
  }
  if (blocks.some(block => block.text.trim()) && !sources.length &&
      !blocks.every(block => /^no (?:search )?results (?:were )?found\b/i.test(block.text.trim()))) {
    throw new Error('Exa returned a search response without readable source links.');
  }
  return sources;
}

async function queryExa(query, signal, fetchImpl = fetch) {
  const session = await connect({ transport: 'http', url: endpoint }, { signal,
    fetchImpl: (url, options) => {
      if (new URL(url).href !== endpoint) throw new Error('Unexpected search service address.');
      return fetchImpl(url, { ...options, credentials: 'omit' });
    } });
  try {
    const result = await session.client.callTool({ name: 'web_search_exa', arguments: { query, numResults: resultLimit,
      objective: 'Find directly relevant, authoritative sources with excerpts that answer the query.' } },
    undefined, { signal, timeout: 30000 });
    return searchResults(result);
  } finally { await session.close(); }
}

function withWebSearch(mcp, { accessMode, approveAction, toolsDisabled, signal, onEvent, fetchImpl }) {
  if (toolsDisabled || !['ask', 'auto', 'full'].includes(accessMode) ||
      (accessMode !== 'full' && typeof approveAction !== 'function')) return mcp;
  return {
    tools: [webTool, ...(mcp?.tools || [])],
    async execute(name, input, callSignal) {
      if (name !== webTool.name) {
        if (mcp?.tools.some(tool => tool.name === name)) return mcp.execute(name, input, callSignal);
        throw new Error('Unknown Convoke tool.');
      }
      const raw = input?.query;
      if (typeof raw !== 'string' || !raw.trim() || raw.length > 500 || controlCharacters.test(raw)) {
        throw new Error('Enter a one-line search query of up to 500 characters.');
      }
      const query = raw.trim();
      const active = AbortSignal.any([signal, callSignal].filter(Boolean));
      active.throwIfAborted();
      const approved = approveAction ? await approveAction({ kind: 'web_search', title: 'Search the web',
        details: 'Search provider: Exa (mcp.exa.ai)\nQuery: ' + query, autoEligible: false }, active) : accessMode === 'full';
      active.throwIfAborted();
      if (approved !== true) throw new Error('Web search was declined.');
      const searchId = randomUUID();
      const event = { type: 'web_search_activity', searchId, query };
      onEvent?.({ ...event, status: 'running', text: 'Searching the web' });
      const timeout = AbortSignal.timeout(35000);
      try {
        const sources = await queryExa(query, AbortSignal.any([active, timeout]), fetchImpl);
        active.throwIfAborted();
        onEvent?.({ ...event, status: 'succeeded', text: 'Searched the web', sources });
        return JSON.stringify({ query, sources });
      } catch (error) {
        const text = active.aborted ? 'Web search canceled.' : timeout.aborted ? 'Web search timed out.' :
          /429|rate.?limit/i.test(error.message) ? 'Exa’s free search rate limit was reached. Do not retry yet. For the models available in Convoke, use list_convoke_models.' :
          'Web search failed. ' + String(error.message).slice(0, 500);
        onEvent?.({ ...event, status: active.aborted ? 'canceled' : 'failed', text });
        active.throwIfAborted();
        throw new Error(text);
      }
    },
  };
}

module.exports = { withWebSearch };
