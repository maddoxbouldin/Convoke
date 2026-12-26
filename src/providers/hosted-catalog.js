'use strict';

const { reasoningModes, imageInputCapability } = require('./capabilities');

const kinds = {
  openai: { label: 'OpenAI API', defaultUrl: 'https://api.openai.com/v1', protocol: 'responses' },
  anthropic: { label: 'Anthropic API', defaultUrl: 'https://api.anthropic.com/v1', protocol: 'anthropic' },
  gemini: { label: 'Google Gemini API', defaultUrl: 'https://generativelanguage.googleapis.com/v1beta', protocol: 'gemini' },
  compatible: { label: 'OpenAI-compatible API', needsUrl: true, optionalKey: true, includeUsage: true, description: 'Enter the complete API base URL, including /v1 when required. The key is optional for a server you run.' },
  mistral: { label: 'Mistral AI', defaultUrl: 'https://api.mistral.ai/v1' },
  deepseek: { label: 'DeepSeek', defaultUrl: 'https://api.deepseek.com', includeUsage: true },
  moonshot: { label: 'Moonshot AI · Kimi', defaultUrl: 'https://api.moonshot.ai/v1', includeUsage: true },
  qwen: { label: 'Alibaba Cloud · Qwen', defaultUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', needsUrl: true, hosts: /(?:^|\.)maas\.aliyuncs\.com$|^dashscope(?:-intl|-us)?\.aliyuncs\.com$|^cn-hongkong\.dashscope\.aliyuncs\.com$/, includeUsage: true, description: 'Use the Model Studio compatible-mode endpoint for the region that issued your key.' },
  zhipu: { label: 'Zhipu AI · Z.AI', defaultUrl: 'https://api.z.ai/api/paas/v4' },
  cohere: { label: 'Cohere', defaultUrl: 'https://api.cohere.com', protocol: 'cohere' },
  xai: { label: 'xAI', defaultUrl: 'https://api.x.ai/v1', includeUsage: true },
  openrouter: { label: 'OpenRouter', defaultUrl: 'https://openrouter.ai/api/v1', includeUsage: true },
  kilo: { label: 'Kilo Code', defaultUrl: 'https://ai-gateway.kilo.ai/api/v1', optionalKey: true, includeUsage: true,
    description: 'Use Kilo Gateway free models without a key, or enter a Kilo personal access token for the full catalog.' },
  bedrock: { label: 'Amazon Bedrock', defaultUrl: 'https://bedrock-mantle.us-east-1.api.aws/v1', needsUrl: true, group: 'Cloud',
    hosts: /^bedrock-mantle\.[a-z0-9-]+\.api\.aws$/, description: 'Use the regional Bedrock Mantle endpoint and a Bedrock API key with model listing and inference access.' },
  azure: { label: 'Microsoft Foundry · Azure OpenAI', group: 'Cloud', needsUrl: true, needsModel: true,
    hosts: /^[a-z0-9-]+\.(?:openai\.azure\.com|services\.ai\.azure\.com)$/, includeUsage: true,
    description: 'Enter your resource endpoint ending in /openai/v1, its API key, and the name of your chat deployment.' },
  vertex: { label: 'Google Vertex AI · Express', defaultUrl: 'https://aiplatform.googleapis.com/v1/publishers/google', protocol: 'gemini',
    group: 'Cloud', needsModel: true, description: 'Use a Vertex AI express-mode API key and a Gemini model ID. Setup checks access with countTokens.' },
};

function apiCatalog() {
  return Object.entries(kinds).map(([kind, spec]) => ({
    kind, label: spec.label, group: spec.group || 'API', description: spec.description || 'Connect using a provider-issued API key.',
    needsKey: !spec.optionalKey, optionalKey: !!spec.optionalKey, needsUrl: !!spec.needsUrl,
    needsModel: !!spec.needsModel, defaultUrl: spec.defaultUrl || '',
  }));
}

function endpoint(kind, input) {
  const spec = kinds[kind];
  if (!spec.needsUrl && input && input !== spec.defaultUrl) throw new Error('This provider has a fixed API endpoint.');
  let url;
  try { url = new URL(input || spec.defaultUrl); } catch { throw new Error('Enter a valid API base URL.'); }
  const loopback = /^(localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback && kind === 'compatible')) {
    throw new Error('Use HTTPS or an HTTP loopback address for a local server.');
  }
  if (url.username || url.password || url.search || url.hash) throw new Error('Enter an endpoint without credentials, query parameters or a fragment.');
  if (spec.hosts && (!spec.hosts.test(url.hostname) || url.port)) throw new Error('Use a service endpoint issued by this cloud provider.');
  return url.href.replace(/\/+$/, '');
}

function validId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 300 && !/[\x00-\x1f\x7f]/.test(id);
}

// Only expose settings documented for this exact model or its dated snapshot.
// These two catalogs do not return the supported levels in their model lists.
function documentedLevels(kind, model) {
  const standard = ['low', 'medium', 'high'];
  if (kind === 'openai') {
    const id = model.replace(/-\d{4}-\d{2}-\d{2}$/, '');
    if (['gpt-6.3-astra','gpt-6.2-astra','gpt-6.2-sol','gpt-6.1-sol','gpt-6-astra'].includes(id)) {
      return [...standard, 'xhigh', 'max'];
    }
    if (['gpt-6.1-terra','gpt-6-luna','gpt-6-sol'].includes(id)) return ['none', ...standard, 'xhigh', 'max'];
    if (['gpt-5.2','gpt-5.4','gpt-5.4-mini','gpt-5.4-nano','gpt-5.5'].includes(id)) return ['none', ...standard, 'xhigh'];
    if (id === 'gpt-5.1') return ['none', ...standard];
    if (id === 'gpt-5') return ['minimal', ...standard];
  }
  if (kind === 'gemini') {
    if (['gemini-3.1-pro-preview','gemini-3.8-flash','gemini-4-carbon','gemini-4-argon'].includes(model)) return standard;
    if (['gemini-3-flash-preview','gemini-3.1-flash-lite','gemini-3.5-flash-lite','gemini-3.6-flash'].includes(model)) return ['minimal', ...standard];
    if (['gemini-4-neon','gemini-4-hydrogen'].includes(model)) return [...standard, 'xhigh'];
    if (model === 'gemini-3-pro-preview') return ['low', 'high'];
  }
  return [];
}

function modelRow(kind, m) {
  let id = m?.id;
  if (kind === 'cohere') id = m?.name;
  if (kind === 'gemini') id = m?.name?.replace(/^models\//, '');
  if (!validId(id) || m?.is_deprecated || m?.lifecycle === 'retired' || m?.capabilities?.completion_chat === false) return;
  if (kind === 'openai' && (!/^(?:gpt-|chatgpt-|o[1-9](?:-|$)|ft:(?:gpt-|o[1-9]))/i.test(id) ||
      /(?:realtime|audio|tts|transcrib|image|search-preview|deep-research)/i.test(id))) return;
  if (kind === 'gemini' && (!m.supportedGenerationMethods?.includes('generateContent') ||
      /(?:image|embedding|tts|robotics|computer-use|native-audio)/i.test(id))) return;
  const outputs = m.architecture?.output_modalities || m.output_modalities;
  if (Array.isArray(outputs) && !outputs.includes('text')) return;
  if (kind === 'qwen' && /(?:embed|rerank|image|tts|asr|omni|wanx|^wan\d|vl-ocr)/i.test(id)) return;
  const effort = m.capabilities?.effort;
  let levels = documentedLevels(kind, id);
  if (kind === 'openai' && Array.isArray(m.supported_reasoning_efforts)) {
    levels = m.supported_reasoning_efforts.filter(level => ['none','minimal','low','medium','high','xhigh','max'].includes(level));
  }
  if (kind === 'deepseek' && Array.isArray(m.effort?.supported_levels)) levels = m.effort.supported_levels;
  if (kind === 'anthropic' && effort?.supported) {
    levels = ['low','medium','high','xhigh','max'].filter(k => effort[k]?.supported === true);
  }
  let label = [m.display_name,m.displayName,m.name].find(v => typeof v === 'string' && v.length && !v.startsWith('models/')) || id;
  const isFree = kind === 'kilo' && (m.isFree === true || (m.isFree == null && id.endsWith(':free')));
  if (isFree && !/\bfree\b/i.test(label)) label += ' (free)';
  const contextWindow = m.inputTokenLimit || m.context_length || m.max_input_tokens || m.context_window;
  return { id, ...(kind === 'kilo' && { isFree }), supportsImageInput: imageInputCapability(m), ...(Number.isSafeInteger(contextWindow) && contextWindow > 0 && { contextWindow }), label: label.slice(0,300), source: 'Provider model catalog', reasoningModes: reasoningModes(levels),
    defaultReasoningMode: '', isDefault: false };
}

module.exports = { kinds, apiCatalog, endpoint, validId, modelRow };
