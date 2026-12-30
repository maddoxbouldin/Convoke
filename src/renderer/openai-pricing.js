'use strict';

(() => {
  // Standard text USD per million tokens (input, cache read, output).
  // https://developers.openai.com/api/docs/pricing/
  // https://developers.openai.com/api/docs/guides/prompt-caching/
  const astra = [8, 0.40, 40];
  const rates = new Map([
    ['gpt-6.3-astra', astra], ['gpt-6.2-astra', astra],
    ['gpt-6.3-astra-healthcare', astra], ['gpt-6.2-astra-healthcare', astra],
    ['gpt-6.3-astra-law', astra],
    ['gpt-6-astra', [10, 1, 50]],
    ['gpt-6.2-sol', [2, 0.10, 10]],
    ['gpt-6.1-sol', [2, 0.10, 10]],
    ['gpt-5.6-sol', [5, 0.50, 30]],
    ['gpt-5.5', [5, 0.50, 30]],
    ['gpt-6.1-terra', [1, 0.05, 5]],
    ['gpt-6-luna', [0.10, 0.01, 0.50]],
  ]);

  function estimate(model, usage, { tier, request = false, writes12h = 0, at } = {}) {
    if (!usage || typeof model !== 'string') return null;
    const id = model.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/-\d{4}-\d{2}-\d{2}$/, '');
    const price = rates.get(id);
    if (!price) return null;
    const { inputTokens: input, outputTokens: output, cachedInputTokens: read = 0, cacheCreationInputTokens: write = 0 } = usage;
    if (![input, output, read, write, writes12h].every(n => Number.isSafeInteger(n) && n >= 0) ||
        read + write > input || writes12h > write) return null;
    let multiplier = 1;
    if (tier === 'fast' || tier === 'priority') multiplier = 2;
    else if (tier === 'flex' || tier === 'batch') multiplier = 0.5;
    else if (tier === 'ultrafast' && (id === 'gpt-6.2-astra' || id === 'gpt-6.2-sol')) {
      multiplier = new Date(at ?? Date.now()).getTime() >= Date.UTC(2027, 2, 1, 8) ? 6 : 3;
    } else if (tier && !['auto', 'standard', 'default'].includes(tier)) return null;
    // A turn may contain hundreds of short requests. Never infer context
    // length from the sum of their token counts in older usage archives.
    const long = request && input > 272000;
    const [prompt, cached, completion] = price;
    const inputCost = (input - read - write + (write - writes12h) * 1.25 + writes12h * 2.5) * prompt + read * cached;
    return multiplier * (inputCost * (long ? 2 : 1) + output * completion * (long ? 1.5 : 1)) / 1e6;
  }

  if (typeof module === 'object') module.exports = { estimate };
  else window.convokeOpenAIPricing = { estimate };
})();
