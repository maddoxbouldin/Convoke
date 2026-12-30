'use strict';

const { kinds, modelRow } = require('./hosted-catalog');
const { isContextOverflow } = require('./context-overflow');
const { normalizedUsage } = require('./claude');
const { anthropicContent, chatImageContent, imageUrl } = require('../attachments');
const { runOpenAITools } = require('./openai-tools');
const { estimate } = require('../renderer/openai-pricing');

function headers(kind, apiKey) {
  if (!apiKey) return {};
  if (kind === 'anthropic') return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
  if (kinds[kind].protocol === 'gemini') return { 'x-goog-api-key': apiKey };
  if (kind === 'azure') return { 'api-key': apiKey };
  return { Authorization: 'Bearer ' + apiKey };
}

// A stream may run for hours. It is given up only after this long without any data.
const streamIdleMs = 15 * 60_000;

async function request(conn, path, { body, signal, stream, idle } = {}) {
  const { kind, apiKey, baseUrl } = conn;
  const timeout = stream ? idle : AbortSignal.timeout(18000);
  const lifetime = signal && timeout ? AbortSignal.any([signal, timeout]) : signal ?? timeout;
  let response;
  try {
    response = await fetch(baseUrl + '/' + path, {
      method: body ? 'POST' : 'GET', redirect: 'manual', cache: 'no-store',
      headers: { ...headers(kind, apiKey), Accept: stream ? 'text/event-stream' : 'application/json',
        ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body), signal: lifetime,
    });
  } catch (err) {
    if (signal?.aborted) throw signal.reason;
    throw new Error(timeout?.aborted ? 'The provider connection timed out.' : 'Could not reach the provider endpoint.');
  }
  if (!response.ok) {
    const code = response.status;
    if (stream && response.body && [400, 413, 422].includes(code)) {
      const chunks = [];
      let length = 0;
      for await (const chunk of response.body) {
        length += chunk.length;
        if (length > 16_384) break;
        chunks.push(chunk);
      }
      const detail = Buffer.concat(chunks).toString('utf8');
      if (isContextOverflow({ message: detail })) throw new Error('Model context length exceeded.');
    } else await response.body?.cancel();
    const hint = code === 401 || code === 403 ? 'Check credentials, region, and access permissions.'
      : code === 429 ? 'Check rate limits or account credit.'
      : code >= 300 && code < 400 ? 'Redirects are disabled. Use the final API endpoint.'
      : code === 404 ? 'Check the API base URL and model or deployment name.' : 'Check the endpoint and model compatibility.';
    throw new Error('Provider returned HTTP ' + code + '. ' + hint);
  }
  if (stream) return response;
  const decoder = new TextDecoder();
  let json = '';
  let length = 0;
  for await (const bytes of response.body) {
    length += bytes.length;
    if (length > 16 * 1024 * 1024) throw new Error('Provider catalog exceeds the size limit.');
    json += decoder.decode(bytes, { stream: true });
  }
  try { return JSON.parse(json + decoder.decode()); } catch { throw new Error('Provider returned invalid JSON. Check the API base URL.'); }
}

async function discover(conn, signal) {
  const {kind, model} = conn;
  if (kind === 'vertex') {
    const row = modelRow(kind, { id: model });
    if (!row) throw new Error('Choose a Vertex model that supports streaming text chat.');
    const result = await request(conn, 'models/' + encodeURIComponent(model) + ':countTokens', {signal,
      body: { contents: [{ role: 'user', parts: [{text:'Hello'}] }] } });
    if (!Number.isFinite(result.totalTokens)) throw new Error('Vertex could not verify this model.');
    return [{ ...row, isDefault: true, source: 'Verified with Vertex countTokens' }];
  }
  // The OpenRouter catalog is public. Verify the supplied key independently.
  if (kind === 'openrouter') {
    const auth = await request(conn, 'key', {signal});
    if (!auth.data || typeof auth.data !== 'object') throw new Error('OpenRouter could not verify the key.');
  }
  if (kind === 'kilo' && conn.apiKey) {
    const profile = await request(conn, 'profile', {signal});
    if (!profile.account?.id) throw new Error('Kilo Gateway could not verify the personal access token.');
  }
  let listPath = 'models';
  if (kind === 'anthropic') listPath = 'models?limit=1000';
  if (kind === 'gemini') listPath = 'models?pageSize=1000';
  if (kind === 'cohere') listPath = 'v1/models?endpoint=chat&page_size=1000';
  if (kind === 'xai') listPath = 'language-models';
  const seen = new Set();
  const models = new Map();
  let next = listPath;
  while (next) {
    if (seen.has(next) || seen.size >= 50) throw new Error('Provider returned an invalid catalog pagination sequence.');
    seen.add(next);
    const page = await request(conn, next, {signal});
    const rows = page.models || page.data;
    if (!Array.isArray(rows)) throw new Error('The endpoint did not return a provider model catalog.');
    if (kind === 'azure') {
      // Deployment names are user-assigned and may differ from model catalog IDs.
      return [{ ...modelRow('azure', { id: model }), isDefault: true, source: 'Configured deployment · resource credentials verified' }];
    }
    for (const entry of rows) {
      if (!entry || typeof entry !== 'object') continue;
      const row = modelRow(kind, entry);
      if (kind === 'kilo' && !conn.apiKey && !row?.isFree) continue;
      if (row) models.set(row.id, row);
    }
    let token, param;
    if (kind === 'anthropic' && page.has_more) { token = page.last_id; param = 'after_id'; }
    if (kind === 'gemini') { token = page.nextPageToken; param = 'pageToken'; }
    if (kind === 'cohere') { token = page.next_page_token; param = 'page_token'; }
    next = token ? listPath + '&' + param + '=' + encodeURIComponent(token) : '';
  }
  if (!models.size) throw new Error('This endpoint returned no eligible chat models.');
  const result = Array.from(models.values());
  result[0].isDefault = true;
  return result;
}

// Decode SSE records across arbitrary chunk boundaries (including CRLF and UTF-8).
async function* events(body, heard) {
  const decoder = new TextDecoder();
  let pending = '';
  let data = [];
  let recordLength = 0;
  function parseLine(line) {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.startsWith('data:')) {
      const part = line.slice(5).replace(/^ /, '');
      data.push(part);
      recordLength += part.length;
      if (recordLength > 4 * 1024 * 1024) throw new Error('Provider stream record exceeds the size limit.');
    }
    if (!line && data.length) {
      const raw = data.join('\n');
      data = [];
      recordLength = 0;
      return raw;
    }
  }
  for await (const bytes of body) {
    heard?.();
    pending += decoder.decode(bytes, { stream: true });
    let start = 0;
    let end;
    while ((end = pending.indexOf('\n', start)) >= 0) {
      const value = parseLine(pending.slice(start, end));
      start = end + 1;
      if (value) yield value;
    }
    pending = pending.slice(start);
    if (pending.length > 4 * 1024 * 1024) throw new Error('Provider stream line exceeds the size limit.');
  }
  parseLine(pending + decoder.decode());
  const value = parseLine('');
  if (value) yield value;
}

function turnRequest(conn, model, prompt, effort, media = []) {
  const messages = [{ role: 'user', content: prompt }];
  switch (kinds[conn.kind].protocol) {
    case 'responses':
      return ['responses', { model, input: media.length ? [{ role: 'user', content: [
        { type: 'input_text', text: prompt }, ...media.map(item => item.mime === 'application/pdf'
          ? { type: 'input_file', filename: item.name, file_data: imageUrl(item) }
          : { type: 'input_image', image_url: imageUrl(item), detail: 'auto' }),
      ] }] : prompt, stream: true, store: false, ...(effort && { reasoning: { effort } }) }];
    case 'anthropic':
      return ['messages', { model, messages: [{ role: 'user', content: anthropicContent(prompt, media) }], max_tokens: 4096, stream: true,
        ...(effort && { output_config: { effort } }) }];
    case 'gemini':
      return ['models/' + encodeURIComponent(model) + ':streamGenerateContent?alt=sse', {
        contents: [{ role: 'user', parts: [{ text: prompt }, ...media.map(item => ({ inlineData: { mimeType: item.mime, data: item.base64 } }))] }],
        ...(effort && { generationConfig: { thinkingConfig: { thinkingLevel: effort.toUpperCase() } } }),
      }];
    case 'cohere':
      return ['v2/chat', { model, messages, stream: true }];
    default:
      return ['chat/completions', { model, messages: [{ role: 'user', content: chatImageContent(prompt, media) }], stream: true,
        ...(effort && (conn.kind === 'openrouter' ? { reasoning: { effort } } : { reasoning_effort: effort })),
        ...(kinds[conn.kind].includeUsage && { stream_options: { include_usage: true } }) }];
  }
}

function finite(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, n]) => Number.isFinite(n) && n >= 0));
}

function usageFields(kind, raw) {
  if (!raw) return {};
  if (kind === 'anthropic') return normalizedUsage(raw);
  if (kinds[kind].protocol === 'gemini') {
    const candidates = raw.candidatesTokenCount;
    const reasoning = raw.thoughtsTokenCount;
    return finite({ inputTokens: raw.promptTokenCount, outputTokens: Number.isFinite(candidates) ? candidates + (reasoning || 0) : undefined,
      reasoningTokens: reasoning, cachedInputTokens: raw.cachedContentTokenCount, totalTokens: raw.totalTokenCount });
  }
  if (kind === 'cohere') {
    const tokens = raw.tokens || {};
    return finite({ inputTokens: tokens.input_tokens, outputTokens: tokens.output_tokens, totalTokens: tokens.input_tokens + tokens.output_tokens });
  }
  return finite({
    inputTokens: raw.prompt_tokens ?? raw.input_tokens, outputTokens: raw.completion_tokens ?? raw.output_tokens, totalTokens: raw.total_tokens,
    cachedInputTokens: raw.prompt_tokens_details?.cached_tokens ?? raw.input_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens,
    cacheCreationInputTokens: kind === 'openai' ? raw.input_tokens_details?.cache_write_tokens : undefined,
    reasoningTokens: raw.completion_tokens_details?.reasoning_tokens ?? raw.output_tokens_details?.reasoning_tokens,
    reportedCostUsd: kind === 'openrouter' ? raw.cost : undefined,
  });
}

async function streamTurn(conn, options) {
  const { model, reasoningMode, prompt, media, signal, onEvent = () => {} } = options;
  const [route, body] = turnRequest(conn, model, prompt, reasoningMode, media);
  if (conn.kind === 'openai' && !options.toolsDisabled && options.mcp?.tools?.length) {
    return runOpenAITools(body, options, receive => streamRequest(conn, route, body, signal, receive));
  }
  return streamRequest(conn, route, body, signal, onEvent);
}

async function streamRequest(conn, route, body, signal, onEvent, idleMs = streamIdleMs) {
  const idle = new AbortController();
  let idleTimer;
  const heard = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => idle.abort(new Error('The provider stopped sending data.')), idleMs);
  };
  heard();
  let response;
  try {
    response = await request(conn, route, { body, signal, stream: true, idle: idle.signal });
  } catch (error) {
    clearTimeout(idleTimer);
    throw error;
  }
  const protocol = kinds[conn.kind].protocol || 'chat';
  let text = '', rawUsage = {}, finished = false, failure = '';
  let output;
  let responseModel, responseTier;
  function readUsage() {
    const usage = usageFields(conn.kind, rawUsage);
    if (conn.kind === 'openai') {
      const usd = estimate(responseModel || body.model, usage, { request: true, tier: responseTier,
        writes12h: rawUsage.input_tokens_details?.cache_write_tokens_details?.ttl_12h_tokens });
      if (usd != null) usage.estimatedCostUsd = usd;
    }
    return usage;
  }
  function append(chunk) {
    if (typeof chunk !== 'string' || !chunk) return;
    text += chunk;
    if (text.length > 8 * 1024 * 1024) throw new Error('Provider answer exceeds the size limit.');
    onEvent({ type: 'text_delta', text: chunk });
  }
  try {
    for await (const raw of events(response.body, heard)) {
      if (raw === '[DONE]') { if (protocol === 'chat') finished = true; break; }
      let e;
      try { e = JSON.parse(raw); } catch { throw new Error('Provider returned an invalid stream event.'); }
      if (e.error || e.type === 'error' || e.type === 'response.failed') {
        if (isContextOverflow(e.error || e.response?.error || e)) throw new Error('Model context length exceeded.');
        throw new Error('The provider reported an error during generation.');
      }
      if (protocol === 'responses') {
        if (['response.output_text.delta','response.refusal.delta'].includes(e.type)) append(e.delta);
        if (e.type === 'response.completed' || e.type === 'response.incomplete') {
          finished = true;
          Object.assign(rawUsage, e.response?.usage);
          responseModel = e.response?.model;
          responseTier = e.response?.service_tier;
          if (body.tools && Array.isArray(e.response?.output)) output = e.response.output;
          if (e.type === 'response.incomplete') failure = 'The provider marked its answer incomplete.';
          break;
        }
      } else if (protocol === 'anthropic') {
        Object.assign(rawUsage, e.message?.usage, e.usage);
        if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') append(e.delta.text);
        if (e.type === 'message_stop') finished = true;
        if (e.delta?.stop_reason === 'max_tokens') failure = 'Anthropic reached the output token limit.';
      } else if (protocol === 'gemini') {
        Object.assign(rawUsage, e.usageMetadata);
        const candidate = e.candidates?.[0];
        for (const part of candidate?.content?.parts || []) if (!part.thought) append(part.text);
        if (candidate?.finishReason) {
          finished = true;
          if (candidate.finishReason !== 'STOP') failure = 'Gemini ended generation before completing the answer.';
        }
        if (e.promptFeedback?.blockReason) throw new Error('Gemini blocked this prompt.');
      } else if (protocol === 'cohere') {
        if (e.type === 'content-delta') append(e.delta?.message?.content?.text);
        if (e.type === 'message-end') {
          finished = true;
          Object.assign(rawUsage, e.delta?.usage);
          if (e.delta?.finish_reason && e.delta.finish_reason !== 'COMPLETE') failure = 'Cohere ended generation before completing the answer.';
        }
      } else {
        const choice = e.choices?.[0];
        append(choice?.delta?.content || choice?.delta?.refusal);
        if (choice?.finish_reason) {
          finished = true;
          if (!['stop','eos'].includes(choice.finish_reason)) failure = 'The provider ended generation before completing the answer.';
        }
        Object.assign(rawUsage, e.usage);
      }
    }
    if (failure) throw new Error(failure);
    if (!finished) throw new Error('Provider stream ended before a completion event.');
    if (!text.trim() && !output?.some(item => item.type === 'function_call')) throw new Error('The provider finished without a text answer.');
    const usage = readUsage();
    onEvent({ type: 'usage', usage });
    return { text, usage, ...(output && { output }) };
  } catch (error) {
    const err = idle.signal.aborted && !signal?.aborted ? idle.signal.reason : error;
    err.usage = readUsage();
    throw err;
  } finally { clearTimeout(idleTimer); }
}

function money(value) {
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return Number.isFinite(value) ? value : undefined;
}

async function accountUsage(conn) {
  const result = { id: conn.id, windows: [], status: 'unavailable', message: 'Account balance is unavailable with this connection.' };
  let values = [];
  if (conn.kind === 'deepseek') {
    const data = await request(conn, 'user/balance');
    values = (data.balance_infos || []).map(n => ({currency:n.currency, remaining:money(n.total_balance)}));
  } else if (conn.kind === 'moonshot') {
    const data = await request(conn, 'users/me/balance');
    values = [{currency:data.data?.currency ?? 'USD', remaining:money(data.data?.available_balance)}];
  } else if (conn.kind === 'kilo' && conn.apiKey) {
    const profile = await request(conn, 'profile');
    values = [{ currency:'USD', remaining:money(profile.balance?.credits), kind:'account', label:'Kilo credits' }];
  } else if (conn.kind === 'openrouter') {
    // Account credits and a key's assigned spend allowance are distinct.
    const [account, key] = await Promise.allSettled([request(conn, 'credits'), request(conn, 'key')]);
    if (account.status === 'rejected' && key.status === 'rejected') throw key.reason;
    const credits = account.value?.data;
    const total = money(credits?.total_credits), used = money(credits?.total_usage);
    if (total !== undefined && used !== undefined) {
      values.push({ currency:'USD', remaining:total - used, kind:'account', label:'Account credits' });
    }
    const allowance = money(key.value?.data?.limit_remaining);
    if (allowance !== undefined) values.push({ currency:'USD', remaining:allowance, kind:'key-limit', label:'API key spend allowance' });
  }
  const balances = values.filter(b => Number.isFinite(b.remaining) && /^[A-Z]{3}$/.test(b.currency));
  if (!balances.length) return result;
  return { ...result, status:'ready', balance:balances[0], balances,
    message: balances.map(b => (b.label || 'Account balance') + ' · ' + b.remaining + ' ' + b.currency + ' remaining').join(' · ') };
}

module.exports = { request, discover, streamTurn, accountUsage };
