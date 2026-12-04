'use strict';

const { remoteTag } = require('./local-catalog');
const hub = 'https://huggingface.co';
const preferredTag = 'Q4_K_M';
const repositoryId = /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9._-]*$/i;
const modelTag = /^[a-z0-9][a-z0-9._-]*$/i;
const modelLayer = 'application/vnd.ollama.image.model';
const projectorLayer = 'application/vnd.ollama.image.projector';

// Featured sizes come from the model layers in the Hub's Ollama manifests.
const featured = [
  model('Qwen/Qwen2.5-1.5B-Instruct-GGUF', preferredTag, 1117320736, { total: 1777088000, architecture: 'qwen2', context_length: 8192 }),
  model('bartowski/Llama-3.2-1B-Instruct-GGUF', preferredTag, 807694464, { total: 1235814432, architecture: 'llama', context_length: 131072 })
];

function model(repo, tag, bytes, gguf, images = false) {
  const [owner, family] = repo.split('/');
  return { id: 'hf.co/' + repo + ':' + tag, repo, family, quantization: tag === 'latest' ? 'Hub default' : tag, bytes,
    arch: gguf.architecture, parameters: gguf.total > 0 ? (gguf.total / 1e9).toFixed(2) + 'B' : '',
    context: gguf.context_length, input: images ? 'Text, Image' : 'Text',
    description: 'GGUF from ' + owner + '. Ollama downloads the weights and runs the model locally.' };
}

function repositoryQuery(query) {
  let name = query.replace(/\/$/, '');
  if (/^(?:https?:\/\/)?(?:huggingface\.co|hf\.co)\//i.test(name)) {
    const url = new URL(/^https?:/i.test(name) ? name : 'https://' + name);
    name = url.pathname.slice(1).replace(/\/$/, '');
  }
  const [repo, requested, ...extra] = name.split(':');
  if (extra.length || !repositoryId.test(repo) || (requested !== undefined && !modelTag.test(requested))) return null;
  // Ollama's quantization tags are case-insensitive. Leave full GGUF filenames as written.
  const tag = !requested ? undefined : /\.gguf$/i.test(requested) ? requested
    : requested.toLowerCase() === 'latest' ? 'latest' : requested.toUpperCase();
  return { repo, tag };
}

function publicChat(row) {
  return typeof row?.id === 'string' && row.id.trim() === row.id && repositoryId.test(row.id)
    && !remoteTag.test(row.id) && !/embed|rerank/i.test(row.id) && row.private === false && row.gated === false
    && (!row.pipeline_tag || ['text-generation', 'image-text-to-text'].includes(row.pipeline_tag))
    && typeof row.gguf?.chat_template === 'string' && row.gguf.chat_template.length > 0;
}

function createHubCatalog(fetchPage) {
  const known = new Map(featured.map(m => [m.id, m]));
  async function json(url, allowMissing = false) {
    const response = await fetchPage(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (allowMissing && [400, 401, 403, 404, 422].includes(response.status)) return null;
    if (!response.ok) throw new Error('Hugging Face returned HTTP ' + response.status + '.');
    return response.json();
  }

  async function resolve(row, explicitTag) {
    const tags = explicitTag ? [explicitTag] : [preferredTag, 'latest'];
    for (const tag of tags) {
      if (remoteTag.test(tag)) continue;
      const manifest = await json(hub + '/v2/' + row.id + '/manifests/' + tag, true);
      if (!Array.isArray(manifest?.layers)) continue;
      const weights = manifest.layers.filter(layer => layer?.mediaType === modelLayer);
      if (weights.length !== 1) continue;
      const projectors = manifest.layers.filter(layer => layer?.mediaType === projectorLayer);
      const files = [...weights, ...projectors];
      if (files.some(layer => !Number.isSafeInteger(layer.size) || layer.size <= 0)) continue;
      const bytes = files.reduce((total, layer) => total + layer.size, 0);
      if (Number.isSafeInteger(bytes)) return model(row.id, tag, bytes, row.gguf, projectors.length > 0);
    }
  }

  async function browse(query) {
    const q = String(query || '').trim().slice(0, 256);
    if (!q) return { models: featured, source: 'Featured GGUFs from Hugging Face' };
    const target = repositoryQuery(q);
    const fallback = [...known.values()].filter(m => target
      ? m.repo.toLowerCase() === target.repo.toLowerCase() && (!target.tag || m.id.endsWith(':' + target.tag))
      : m.id.toLowerCase().includes(q.toLowerCase()));
    const url = new URL('/api/models' + (target ? '/' + target.repo : ''), hub);
    if (!target) url.search = new URLSearchParams({ filter: 'gguf', search: q, sort: 'downloads', limit: '12' });
    for (const field of ['gguf', 'gated', 'private', 'pipeline_tag']) url.searchParams.append('expand[]', field);
    try {
      const data = await json(url.href, Boolean(target));
      const rows = target ? [data] : data;
      const candidates = rows.filter(publicChat).filter(row => !target || row.id.toLowerCase() === target.repo.toLowerCase());
      const checked = await Promise.allSettled(candidates.map(row => resolve(row, target?.tag)));
      if (checked.length && checked.every(item => item.status === 'rejected')) throw new Error('Registry unavailable.');
      const models = checked.flatMap(item => item.status === 'fulfilled' && item.value ? [item.value] : []);
      for (const m of models) known.set(m.id, m);
      return { models, source: 'Hugging Face · Ollama-compatible GGUF' };
    } catch {
      return { models: fallback, source: 'Offline · saved Hugging Face results' };
    }
  }
  return { browse, has: id => known.has(id), detail: id => known.get(id) };
}

module.exports = { createHubCatalog };
