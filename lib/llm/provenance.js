'use strict';

const { providerInfo, modeInfo } = require('./model-registry');

const SOURCES = new Set(['llm', 'cv_only_deterministic', 'demo_simulator']);
const SAFETY_OUTCOMES = new Set([
  'partial_safety_fallback',
  'response_rejected_safety_guidelines'
]);

function safeText(value, max) {
  return typeof value === 'string' && value.trim()
    ? value.replace(/[\x00-\x1f\u202a-\u202e]/g, '').trim().slice(0, max)
    : null;
}

function normalizeGenerationProvenance(value = {}, { now = () => new Date().toISOString() } = {}) {
  const source = SOURCES.has(value.generation_source || value.source)
    ? (value.generation_source || value.source)
    : null;
  if (!source) return null;
  const safetyOutcome = SAFETY_OUTCOMES.has(value.safety_outcome || value.safetyOutcome)
    ? (value.safety_outcome || value.safetyOutcome)
    : null;
  if (source === 'cv_only_deterministic') {
    return {
      generation_source: source,
      ...(safetyOutcome ? { safety_outcome: safetyOutcome } : {})
    };
  }
  if (source === 'demo_simulator') {
    return {
      generation_source: source,
      demo: true,
      ...(safetyOutcome ? { safety_outcome: safetyOutcome } : {})
    };
  }
  const mode = modeInfo(value.modeId || value.mode_id);
  const providerId = safeText(value.provider || value.provider_id, 80);
  const provider = providerInfo(providerId) || providerInfo(mode?.provider);
  const model = safeText(value.model || mode?.model, 180);
  const task = safeText(value.task, 80);
  if (!provider || !model || !task) return null;
  const generatedAt = safeText(value.generated_at || value.generatedAt, 80) || now();
  const modeId = safeText(value.modeId || value.mode_id || mode?.id, 180);
  return {
    generation_source: source,
    oracle_provider: {
      id: provider.id,
      label: provider.label,
      model,
      ...(modeId ? { modeId } : {}),
      task,
      generated_at: generatedAt
    },
    ...(safetyOutcome ? { safety_outcome: safetyOutcome } : {})
  };
}

function provenanceForResult(result = {}, options = {}) {
  return normalizeGenerationProvenance({
    generation_source: 'llm',
    provider: result.provider || result.mode?.provider,
    model: result.model || result.mode?.model,
    modeId: result.modeId,
    task: result.task || options.task,
    generated_at: result.generated_at || result.generatedAt,
    safety_outcome: result.safety_outcome
  }, options);
}

function provenanceFields(result = {}, options = {}) {
  const stored = result.oracle_provider;
  if (result.generation_source === 'cv_only_deterministic' || result.generation_source === 'demo_simulator') {
    return normalizeGenerationProvenance(result, options);
  }
  if (stored && typeof stored === 'object') {
    return normalizeGenerationProvenance({
      generation_source: result.generation_source || 'llm',
      provider: stored.id,
      model: stored.model,
      modeId: stored.modeId,
      task: stored.task,
      generated_at: stored.generated_at,
      safety_outcome: result.safety_outcome
    }, options) || {};
  }
  return provenanceForResult(result, options) || {};
}

module.exports = {
  normalizeGenerationProvenance,
  provenanceForResult,
  provenanceFields
};
