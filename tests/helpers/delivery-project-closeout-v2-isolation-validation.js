'use strict';

const STAGE_CLASSIFICATIONS = Object.freeze({
  settlement: Object.freeze(['settlement']),
  'json-decode': Object.freeze(['oversize', 'invalid-utf8', 'invalid-json', 'trailing-data']),
  'summary-validation': Object.freeze(['malformed-summary', 'file-identity', 'raw-fields', 'exact-case']),
  'child-witness': Object.freeze(['child-witness']),
  'source-identity': Object.freeze(['source-identity']),
  'source-config': Object.freeze(['source-config']),
  'eligible-manifest': Object.freeze(['eligible-manifest']),
  'loaded-manifest': Object.freeze(['loaded-manifest']),
  'map-read': Object.freeze(['map-read']),
  'merge-map-compatibility': Object.freeze(['map-compatibility']),
  'final-source-config': Object.freeze(['source-config']),
  'result-boundary': Object.freeze(['evidence-write']),
  'final-envelope': Object.freeze(['final-envelope'])
});
const VALIDATION_CLASSIFICATIONS = Object.freeze([...new Set(Object.values(STAGE_CLASSIFICATIONS).flat())]);
const JSON_WHITESPACE = new Set([' ', '\t', '\n', '\r']);
const NUMBER_CONTINUATION = /[0-9.eE+-]/u;

function classifiedError(classification, message) {
  if (!VALIDATION_CLASSIFICATIONS.includes(classification)) throw new Error('Owned validation classification is invalid.');
  const error = new Error(message);
  Object.defineProperty(error, 'validationClassification', { value: classification });
  return error;
}

function safeFailureEvidence(state) {
  const failure = state.validationFailure;
  if (!failure || !STAGE_CLASSIFICATIONS[failure.stage]?.includes(failure.classification)) return {};
  return { validationFailure: { stage: failure.stage, classification: failure.classification } };
}

function runStage(state, stage, fallbackClassification, operation) {
  const allowed = STAGE_CLASSIFICATIONS[stage];
  if (!allowed || !allowed.includes(fallbackClassification) || typeof operation !== 'function') {
    throw new Error('Owned validation stage is invalid.');
  }
  try { return operation(); }
  catch (error) {
    let classification = fallbackClassification;
    try {
      if (allowed.includes(error?.validationClassification)) classification = error.validationClassification;
    } catch (_) { /* Ignore untrusted error metadata and preserve the original failure. */ }
    const failure = Object.freeze({ stage, classification });
    state.validationFailure = failure;
    try { state.witness?.append({ kind: 'validation-failure', ...failure, monotonicNs: process.hrtime.bigint().toString() }); }
    catch (_) { /* Preserve the original validation failure if evidence cannot be appended. */ }
    throw error;
  }
}

function compoundValueEnd(text, start) {
  let depth = 0, inString = false, escaped = false;
  for (let index = start; index < text.length; index++) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') { inString = true; continue; }
    if (character === '{' || character === '[') { depth++; continue; }
    if (character === '}' || character === ']') {
      if (--depth === 0) return index + 1;
      if (depth < 0) return null;
    }
  }
  return null;
}

function stringValueEnd(text, start) {
  let escaped = false;
  for (let index = start + 1; index < text.length; index++) {
    const character = text[index];
    if (escaped) escaped = false;
    else if (character === '\\') escaped = true;
    else if (character === '"') return index + 1;
  }
  return null;
}

function primitiveValueEnd(text, start) {
  const literal = ['true', 'false', 'null'].find(value => text.startsWith(value, start));
  if (literal) return start + literal.length;
  const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(text.slice(start));
  if (!number) return null;
  const end = start + number[0].length;
  return NUMBER_CONTINUATION.test(text[end] || '') ? null : end;
}

function jsonValueEnd(text) {
  let start = 0;
  while (JSON_WHITESPACE.has(text[start])) start++;
  if (start === text.length) return null;
  if (text[start] === '{' || text[start] === '[') return compoundValueEnd(text, start);
  if (text[start] === '"') return stringValueEnd(text, start);
  return primitiveValueEnd(text, start);
}

function hasTrailingJsonData(text) {
  const end = jsonValueEnd(text);
  if (end === null) return false;
  try { JSON.parse(text.slice(0, end)); }
  catch (_) { return false; }
  for (let index = end; index < text.length; index++) {
    if (!JSON_WHITESPACE.has(text[index])) return true;
  }
  return false;
}

function decodeJestOutput(output, maxBytes) {
  const bytes = Buffer.isBuffer(output) ? output : Buffer.from(String(output));
  if (bytes.length > maxBytes) throw classifiedError('oversize', 'Owned child Jest output exceeded its bound.');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch (_) { throw classifiedError('invalid-utf8', 'Owned child Jest output is not valid UTF-8.'); }
  try { return JSON.parse(text); }
  catch (_) {
    const classification = hasTrailingJsonData(text) ? 'trailing-data' : 'invalid-json';
    throw classifiedError(classification, 'Owned child Jest result frame is invalid.');
  }
}

module.exports = { classifiedError, safeFailureEvidence, runStage, decodeJestOutput };
