'use strict';

const { provenanceFields } = require('./llm/provenance');

const SCORE_VERSION = 1;
const SCORE_FIELDS = Object.freeze(['animal_visibility', 'slot_fit', 'recognition_helpfulness']);

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function clampScore(value) {
  const number = finiteNumber(value);
  if (number === null) return 0;
  return Math.min(100, Math.max(0, Math.round(number)));
}

function statusForScore(score) {
  const value = clampScore(score);
  if (value >= 75) return 'green';
  if (value >= 50) return 'yellow';
  return 'red';
}

function cleanText(value, maxLength = 240) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function cleanSuggestions(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const text = cleanText(item, 120);
    if (text) out.push(text);
    if (out.length >= 4) break;
  }
  return out;
}

function normalizeResidentReferenceScore(raw, opts = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const sourceScore = raw.reference_photo_score && typeof raw.reference_photo_score === 'object'
    ? raw.reference_photo_score
    : raw;
  const dimensions = {};
  for (const field of SCORE_FIELDS) {
    dimensions[field] = clampScore(sourceScore[field]);
  }
  const suppliedOverall = finiteNumber(sourceScore.overall ?? sourceScore.score ?? sourceScore.total);
  const overall = suppliedOverall === null
    ? Math.round(SCORE_FIELDS.reduce((sum, field) => sum + dimensions[field], 0) / SCORE_FIELDS.length)
    : clampScore(suppliedOverall);
  const result = {
    version: SCORE_VERSION,
    scored_at: typeof sourceScore.scored_at === 'string' && sourceScore.scored_at
      ? sourceScore.scored_at
      : (opts.scoredAt || new Date().toISOString()),
    source: cleanText(sourceScore.source || opts.source || 'llm', 40) || 'llm',
    overall,
    status: ['red', 'yellow', 'green'].includes(sourceScore.status)
      ? sourceScore.status
      : statusForScore(overall),
    animal_visibility: dimensions.animal_visibility,
    slot_fit: dimensions.slot_fit,
    recognition_helpfulness: dimensions.recognition_helpfulness,
    notes: cleanText(sourceScore.notes || sourceScore.rationale || ''),
    suggestions: cleanSuggestions(sourceScore.suggestions)
  };
  const namespace = sourceScore.recognition_namespace || opts.recognitionNamespace;
  if (typeof namespace === 'string' && namespace.trim()) result.recognition_namespace = namespace.trim();

  const provenance = provenanceFields(sourceScore);
  if (provenance && Object.keys(provenance).length > 0) {
    Object.assign(result, provenance);
  }
  return result;
}

function normalizeResidentReferenceScores(raw = {}, photos = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const availablePhotos = photos && typeof photos === 'object' ? photos : {};
  const out = {};
  for (const [slot, score] of Object.entries(source)) {
    if (!availablePhotos[slot]) continue;
    const normalized = normalizeResidentReferenceScore(score);
    if (normalized) out[slot] = normalized;
  }
  return out;
}

module.exports = {
  normalizeResidentReferenceScore,
  normalizeResidentReferenceScores,
  statusForScore
};
