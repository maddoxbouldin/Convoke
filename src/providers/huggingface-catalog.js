'use strict';

const { remoteTag } = require('./local-catalog');
const hub = 'https://huggingface.co';
const quantization = 'Q4_K_M';
const repositoryId = /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9._-]*$/i;
// Featured sizes come from the model layers in the Hub's Ollama manifests.
const featured = [
  model('Qwen/Qwen2.5-1.5B-Instruct-GGUF', 1117320736, { total: 1777088000, architecture: 'qwen2', context_length: 8192 }),
  model('bartowski/Llama-3.2-1B-Instruct-GGUF', 807694464, { total: 1235814432, architecture: 'llama', context_length: 131072 })
];

function model(repo, bytes, gguf) {
  return { id: 'hf.co/' + repo + ':' + quantization, repo, family: repo.split('/')[1], quantization, bytes,
    arch: gguf.architecture, parameters: gguf.total > 0 ? (gguf.total / 1e9).toFixed(2) + 'B' : '',
    context: gguf.context_length, input: 'Text',
    description: 'GGUF from ' + repo.split('/')[0] + '. Ollama downloads the weights and runs the model locally.' };
}

function createHubCatalog(fetchPage) {
  const known = new Map(featured.map(m => [m.id, m]));
  async function json(url, allowMissing = false) {
    const response = await fetchPage(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (allowMissing && [400, 403, 404, 422].includes(response.status)) return null;
    if (!response.ok) throw new Error('Hugging Face returned HTTP ' + response.status + '.');
    return response.json();
  }
  async function browse(query) {
    const q = String(query || '').trim().slice(0, 100);
    if (!q) return { models: featured, source: 'Featured GGUFs from Hugging Face' };
    const fallback = [...known.values()].filter(m => m.id.toLowerCase().includes(q.toLowerCase()));
    const url = new URL('/api/models', hub);
    url.search = new URLSearchParams({ filter: 'gguf', pipeline_tag: 'text-generation', search: q, sort: 'downloads', limit: '12' });
    for (const field of ['gguf', 'gated', 'private']) url.searchParams.append('expand[]', field);
    try {
      const rows = await json(url.href);
      const candidates = rows.filter(r => repositoryId.test(r.id) && !remoteTag.test(r.id) && !/embed|rerank/i.test(r.id)
        && r.private === false && r.gated === false && r.gguf?.chat_template);
      const checked = await Promise.allSettled(candidates.map(async r => {
        const manifest = await json(hub + '/v2/' + r.id + '/manifests/' + quantization, true);
        const layer = manifest?.layers?.find(l => l.mediaType === 'application/vnd.ollama.image.model');
        if (Number.isSafeInteger(layer?.size) && layer.size > 0) return model(r.id, layer.size, r.gguf);
      }));
      if (checked.length && checked.every(item => item.status === 'rejected')) throw new Error('Registry unavailable.');
      const models = checked.flatMap(item => item.status === 'fulfilled' && item.value ? [item.value] : []);
      for (const m of models) known.set(m.id, m);
      return { models, source: 'Hugging Face · Ollama-compatible ' + quantization + ' tags' };
    } catch {
      return { models: fallback, source: 'Offline · saved Hugging Face results' };
    }
  }
  return { browse, has: id => known.has(id), detail: id => known.get(id) };
}

module.exports = { createHubCatalog };
