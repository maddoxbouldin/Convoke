'use strict';

const { subscriptionModels, findSelectedModel } = require('../providers/capabilities');

function claudeModelName(value) {
  const match = typeof value === 'string' && /^(?:claude[\s-]+)?(fable|opus|sonnet|haiku)[\s-]+(\d+(?:[.\s-]\d+)?)(?:\s*(\[1m\]))?$/i.exec(value.trim());
  return match ? [match[1], match[2].replace(/[.\s]/, '-')].join('-').toLowerCase() + (match[3] ? '[1m]' : '') : '';
}

function singleClaudeMatch(matches) {
  const named = matches.filter(model => model.id !== 'default');
  const candidates = named.length ? named : matches;
  return candidates.length === 1 ? candidates[0] : undefined;
}

function plannedClaudeModel(models, requested) {
  if (typeof requested !== 'string') return undefined;
  const key = requested.trim().toLowerCase();
  if (!key) return undefined;
  const exact = models.filter(model => typeof model.resolvedModel === 'string' && model.resolvedModel.toLowerCase() === key);
  if (exact.length) return singleClaudeMatch(exact);
  const name = claudeModelName(requested);
  if (!name) return undefined;
  const matches = models.filter(model =>
    (claudeModelName(model.resolvedModel) || claudeModelName(model.id) || claudeModelName(model.label)) === name);
  return singleClaudeMatch(matches);
}

function validateModel(catalog, selection, allowClaudeNames = false) {
  const provider = catalog.find(item => item.id === selection?.provider);
  if (!provider) throw new Error(`Unknown provider '${selection?.provider ?? ''}'.`);
  if (provider.installed === false) throw new Error(`Provider '${provider.id}' is not installed.`);
  if (provider.authenticated === false) throw new Error(`Sign in to provider '${provider.id}'.`);
  const models = subscriptionModels(provider.models ?? []);
  const model = findSelectedModel(models, provider.id, selection.model) ??
    (allowClaudeNames && provider.id === 'claude' ? plannedClaudeModel(models, selection.model) : undefined);
  if (!model) {
    throw new Error(`Model '${selection.model ?? ''}' is unavailable for provider '${provider.id}'.`);
  }
  if (selection.serviceTier && !model.serviceTiers?.some(tier => tier.id === selection.serviceTier)) {
    throw new Error('The selected speed is unavailable for ' + model.id + '.');
  }
  if (selection.reasoningMode && !model.reasoningModes?.some(mode => mode.id === selection.reasoningMode)) {
    throw new Error('The selected reasoning mode is unavailable for ' + model.id + '.');
  }
  return model;
}

function workerModels(catalog, { includeLabels = false } = {}) {
  return catalog.filter(provider => provider.installed !== false && provider.authenticated !== false && !provider.duplicateOf && provider.models?.length)
    .map(provider => ({
      provider: provider.id,
      ...((provider.label || provider.kind) && { providerLabel: provider.label || provider.kind }),
      models: subscriptionModels(provider.models).filter(model => model.installed !== false).map(model => ({
        id: model.id,
        reasoningModes: (model.reasoningModes ?? []).map(mode => mode.id),
        ...((includeLabels || provider.id === 'claude') && model.label && model.label !== model.id && { label: model.label }),
        ...(provider.id === 'claude' && { resolvedModel: model.resolvedModel }),
      })),
    })).filter(provider => provider.models.length);
}

module.exports = { validateModel, workerModels };
