'use strict';

function reasoningModes(ids) {
  const labels = { xhigh: 'Extra high', off: 'Thinking off' };
  return [...new Set(ids)].filter(id => typeof id === 'string' && /^[a-z][a-z0-9_-]*$/.test(id))
    .map(id => ({ id, label: labels[id] || id.charAt(0).toUpperCase() + id.slice(1) }));
}

function imageInputCapability(model) {
  const inputs = model.architecture?.input_modalities ?? model.input_modalities ?? model.inputModalities;
  if (Array.isArray(inputs)) return inputs.some(value => String(value).toLowerCase() === 'image');
  const vision = model.supportsImageInput ?? model.capabilities?.vision ?? model.capabilities?.image_input?.supported;
  if (typeof vision === 'boolean') return vision;
  if (Array.isArray(model.capabilities)) return model.capabilities.includes('vision');
}

// Some first-party catalogs list model IDs without modality metadata. Limit
// these fallbacks to recognized image-capable IDs on the issuing service.
function knownImageModel(kind, id) {
  if (kind === 'anthropic' || kind === 'claude') return /^claude-(?:(?:opus|sonnet|haiku)-[45]|3-)/i.test(id);
  if (kind === 'gemini' || kind === 'vertex') return /^gemini-\d+(?:\.\d+)?-(?:pro|flash(?:-lite)?|carbon|argon|neon|hydrogen)(?:-preview(?:-\d{2}-\d{2})?|-\d{3})?$/i.test(id);
  if (kind !== 'codex' && kind !== 'openai') return false;
  const model = id.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  return /^(?:gpt-4o(?:-mini)?|gpt-4\.1(?:-nano|-mini)?|gpt-5(?:-mini|-nano)?|gpt-5\.[1245](?:-pro|-mini|-nano)?|gpt-(?:5\.6|6(?:\.[12])?)-(?:sol|terra|astra|luna)|o3(?:-pro)?|o4-mini)$/.test(model);
}

function usageWindow(label, windowMinutes, usedPercent, reset) {
  if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return null;
  const window = { label, remainingPercent: +(100 - usedPercent).toFixed(4) };
  if (Number.isFinite(windowMinutes)) window.windowMinutes = windowMinutes;
  const time = typeof reset === 'string' ? Date.parse(reset) : NaN;
  if (Number.isFinite(time)) window.resetAt = new Date(time).toISOString();
  return window;
}

function usageSummary(rows) {
  const windows = rows.filter(Boolean);
  return windows.length ? { windows, status: 'ready' }
    : { windows: [], status: 'unavailable', message: 'The signed-in CLI did not report subscription usage windows.' };
}

module.exports = { reasoningModes, usageWindow, usageSummary, imageInputCapability, knownImageModel };
