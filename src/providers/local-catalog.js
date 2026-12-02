'use strict';

const snapshot = require('./local-catalog.json');
const library = 'https://ollama.com/library/';
const tagPattern = /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/i;
const remoteTag = /(?:^|[-:/])cloud(?:[-:/]|$)/i;

function plain(value) {
  const entities = { amp: '&', quot: '"', apos: "'", '#39': "'", '#34': '"', lt: '<', gt: '>', nbsp: ' ' };
  return (value || '').replace(/<[^>]*>/g, ' ').replace(/&(amp|quot|apos|#39|#34|lt|gt|nbsp);/g, (_, key) => entities[key])
    .replace(/\s+/g, ' ').trim();
}

function parseFamily(family, html) {
  const description = plain(html.match(/<meta\s+name="description"\s+content="([^"]*)"/i)?.[1]);
  const models = [];
  for (const match of html.matchAll(/<a\s+href="\/library\/([a-z0-9._:-]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const id = match[1];
    if (!tagPattern.test(id) || !id.startsWith(family + ':') || remoteTag.test(id) || /[-:]mlx\b/i.test(id)) continue;
    const spec = plain(match[2]).match(/([\d.,]+)\s*(MB|GB|TB)\s*·\s*([\d.,]+\s*[KM]?)\s+context window\s*·\s*([^·]+)/i);
    if (!spec || !/\btext\b/i.test(spec[4]) || /embedding/i.test(family)) continue;
    const bytes = Number(spec[1].replace(/,/g, '')) * ({ MB: 1e6, GB: 1e9, TB: 1e12 }[spec[2].toUpperCase()]);
    models.push({ id, family, bytes, context: spec[3], input: spec[4].trim(), description });
  }
  return models.filter((m, i) => models.findIndex(other => other.id === m.id) === i)
    .filter(m => !m.id.endsWith(':latest') || !models.some(v => v.id !== m.id && v.bytes === m.bytes && v.context === m.context));
}

function parseDetails(html) {
  const result = {};
  for (const match of html.matchAll(/>(arch|parameters|quantization)<\/span>\s*<span[^>]*>([^<]+)<\/span>/gi)) {
    if (!result[match[1]]) result[match[1]] = plain(match[2]);
  }
  return result;
}

function createCatalog(fetchPage) {
  const known = new Map(snapshot.map(model => [model.id, model]));
  const cache = new Map();
  async function page(url) {
    const response = await fetchPage(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('Ollama library unavailable.');
    return response.text();
  }
  async function cached(key, get) {
    const entry = cache.get(key);
    if (entry && Date.now() - entry.time < 15 * 60000) return entry.promise;
    const promise = get().catch(error => { cache.delete(key); throw error; });
    if (cache.size >= 120) cache.delete(cache.keys().next().value);
    cache.set(key, { time: Date.now(), promise });
    return promise;
  }
  async function browse(query) {
    const q = String(query || '').trim().toLowerCase().slice(0, 100);
    const tokens = q.split(/\s+/).filter(Boolean);
    const baseline = snapshot.filter(m => tokens.every(word => [m.id, m.input, m.arch, m.quantization, m.description].join(' ').toLowerCase().includes(word)));
    if (!q) return { models: baseline, source: 'Featured from Ollama' };
    try {
      const live = await cached('search:' + q, async () => {
        const results = await page('https://ollama.com/search?q=' + encodeURIComponent(q.split(':')[0]));
        const families = [...new Set(Array.from(results.matchAll(/<a\s+href="\/library\/([a-z0-9._-]+)"[^>]*>\s*<div[^>]*>\s*<h2\b/gi), m => m[1]))];
        const pages = await Promise.allSettled(families.filter(f => !/embedding|rerank/.test(f)).slice(0, 12).map(f =>
          cached('family:' + f, async () => parseFamily(f, await page(library + f)))));
        if (pages.length && pages.every(p => p.status === 'rejected')) throw new Error('Catalog offline.');
        return pages.flatMap(p => p.status === 'fulfilled' ? p.value : []);
      });
      for (const m of live) known.set(m.id, { ...known.get(m.id), ...m });
      const variants = q.includes(':') ? live.filter(m => m.id.includes(q)) : live;
      const ids = new Set([...baseline, ...variants].map(m => m.id));
      return { models: [...ids].map(id => known.get(id)), source: 'Ollama library' };
    } catch {
      return { models: baseline, source: 'Offline · bundled Ollama catalog' };
    }
  }
  async function detail(id) {
    const model = known.get(id);
    if (!model) throw new Error('Choose a model from the library.');
    if (model.quantization && model.parameters && model.arch) return model;
    try {
      const fields = await cached('detail:' + id, async () => parseDetails(await page(library + id)));
      known.set(id, { ...model, ...fields });
    } catch { /* The family page and bundled catalog remain usable offline. */ }
    return known.get(id);
  }
  return { browse, detail, has: id => known.has(id) };
}

module.exports = { createCatalog, parseFamily, parseDetails, remoteTag };
