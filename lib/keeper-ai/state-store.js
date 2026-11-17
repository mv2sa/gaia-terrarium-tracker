'use strict';

const nodeFs = require('fs');
const nodePath = require('path');
const nodeCrypto = require('crypto');
const { LIMITS, STATE_FILE_NAME, VALIDATION_CONTRACT_VERSION } = require('./constants');
const { CARE_CONTRACT_VERSION, CARE_LIMITS } = require('./care/contract');
const { createStateFile } = require('./state-file');
const { createKeeperStateLock } = require('./state-lock');

const MAX_STATE_BYTES = 512 * 1024;
const MAX_CATALOG_MODELS = 500;
const VALIDATION_CONTRACT = VALIDATION_CONTRACT_VERSION;
// A cleared validation receipt remembers only why it was cleared. Closed and minimal:
// these reasons tell the Owner what to retest without persisting keys, history, or payloads.
const VALIDATION_BLOCK_REASONS = new Set(['key_changed', 'model_changed']);
const safeInteger = value => Number.isSafeInteger(value) && value >= 0;
const nullableString = value => value === null || typeof value === 'string';
const error = code => Object.assign(new Error(code), { code, status: code === 'DAILY_LIMIT_EXCEEDED' ? 429 : 503 });
function defaultResolveDay(date = new Date()) { return new Date(date).toISOString().slice(0, 10); }

function createStateStore({ notesDir, fs = nodeFs, path = nodePath, crypto = nodeCrypto, clock = () => new Date(), resolveDay = defaultResolveDay, legacyOnly = false }) {
  const file = createStateFile({ fs, path, crypto, notesDir, filename: STATE_FILE_NAME, limit: MAX_STATE_BYTES });
  const locks = createKeeperStateLock({ notesDir, fs, path, crypto });
  const day = () => resolveDay(clock());
  function migratedStore() {
    if (legacyOnly) return null;
    let marker = false, prepared = false;
    try { marker = fs.lstatSync(path.join(notesDir, 'auth', STATE_FILE_NAME)).isSymbolicLink(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { prepared = Boolean(fs.lstatSync(path.join(notesDir, 'auth', 'keeper-ai-state-v2.json'))); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!marker && !prepared) return null;
    const { createProviderState } = require('./provider-state');
    return createProviderState({ notesDir, fs, path, crypto, clock, resolveDay }).view('google');
  }
  function emptyUsage(today) { return { day: today, calls: 0, prompt_tokens: 0, tool_input_tokens: 0, output_tokens: 0, thinking_tokens: 0, unknown_usage_calls: 0 }; }
  function defaults() {
    return { key: null, key_revision: null, model: null, model_name: null, enabled: false,
      validated_key_revision: null, validated_model: null, validated_model_version: null, validated_contract: null,
      validation_block_reason: null, care_validation: null,
      config_epoch: 1, daily_limit: LIMITS.DEFAULT_DAILY_LIMIT, catalog_models: [], catalog_key_revision: null, usage: emptyUsage(day()) };
  }
  // Legacy state files predate the closed block reason; absent means null, never a new state.
  function normalize(state) {
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw error('STATE_CORRUPT');
    if (state.validation_block_reason === undefined) state.validation_block_reason = null;
    if (state.care_validation === undefined) state.care_validation = null;
    if (state.usage && typeof state.usage === 'object' && !Array.isArray(state.usage)) {
      if (state.usage.tool_input_tokens === undefined) state.usage.tool_input_tokens = 0;
    }
    return state;
  }
  function validate(state) {
    for (const name of ['key', 'key_revision', 'model', 'model_name', 'validated_key_revision', 'validated_model', 'validated_model_version', 'validated_contract', 'catalog_key_revision']) {
      if (!Object.hasOwn(state, name) || !nullableString(state[name])) throw error('STATE_CORRUPT');
    }
    if (state.validation_block_reason !== undefined && state.validation_block_reason !== null &&
        !VALIDATION_BLOCK_REASONS.has(state.validation_block_reason)) throw error('STATE_CORRUPT');
    if (state.care_validation !== undefined && state.care_validation !== null) {
      if (typeof state.care_validation !== 'object' || Array.isArray(state.care_validation)) throw error('STATE_CORRUPT');
      for (const field of ['key_revision', 'model', 'contract_version', 'thinking_level']) {
        if (typeof state.care_validation[field] !== 'string' || !state.care_validation[field]) throw error('STATE_CORRUPT');
      }
    }
    if (typeof state.enabled !== 'boolean' || !safeInteger(state.config_epoch) || state.config_epoch < 1 ||
        !safeInteger(state.daily_limit) || state.daily_limit < 1 || !Array.isArray(state.catalog_models) || state.catalog_models.length > MAX_CATALOG_MODELS) throw error('STATE_CORRUPT');
    for (const model of state.catalog_models) {
      if (!model || typeof model.id !== 'string' || !/^gemini-[a-z0-9._-]+$/.test(model.id) || model.id.length > 128 ||
          typeof model.name !== 'string' || model.name.length > 256 || !safeInteger(model.input_token_limit) ||
          !safeInteger(model.output_token_limit)) throw error('STATE_CORRUPT');
    }
    if (!state.usage || typeof state.usage.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(state.usage.day)) throw error('STATE_CORRUPT');
    for (const name of ['calls', 'prompt_tokens', 'tool_input_tokens', 'output_tokens', 'thinking_tokens', 'unknown_usage_calls']) {
      if (!safeInteger(state.usage[name])) throw error('STATE_CORRUPT');
    }
    return state;
  }
  function roll(state) {
    const today = day();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw error('STATE_CLOCK_INVALID');
    if (state.usage.day < today) state.usage = emptyUsage(today);
    // A backward clock must not reopen an already consumed allowance.
    return state;
  }
  function readState() {
    const migrated = migratedStore();
    if (migrated) return migrated.readState();
    const text = file.read();
    if (text === null) return defaults();
    let state;
    try { state = JSON.parse(text); } catch { throw error('STATE_CORRUPT'); }
    return roll(validate(normalize(state)));
  }
  function parseStateBytes(text) {
    let state;
    try { state = normalize(JSON.parse(text)); } catch (_) { throw error('STATE_CORRUPT'); }
    return roll(validate(state));
  }
  function writeLegacy(state) {
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw error('STATE_CORRUPT');
    const copy = normalize(JSON.parse(JSON.stringify(state)));
    roll(validate(copy));
    file.write(JSON.stringify(copy));
    return copy;
  }
  function legacyTransaction(work) {
    return locks.withOnlineTransaction(() => {
      // Selection may have changed after the caller's first storage check.
      // Refuse instead of nesting a second canonical transaction or overwriting v2.
      if (migratedStore()) throw error('STATE_MUTATION_CONFLICT');
      return work();
    });
  }
  function writeState(state) {
    const migrated = migratedStore();
    if (migrated) return migrated.writeState(state);
    return legacyTransaction(() => writeLegacy(state));
  }
  function mutateState(mutator, { expectedConfigEpoch, expectedKeyRevision, configuration = false } = {}) {
    const migrated = migratedStore();
    if (migrated) return migrated.mutateState(mutator, { expectedConfigEpoch, expectedKeyRevision, configuration });
    return legacyTransaction(() => {
      const fresh = readState();
      if ((expectedConfigEpoch !== undefined && expectedConfigEpoch !== fresh.config_epoch) ||
          (expectedKeyRevision !== undefined && expectedKeyRevision !== fresh.key_revision)) throw error('STATE_MUTATION_CONFLICT');
      const next = mutator(fresh) || fresh;
      if (configuration) next.config_epoch++;
      return writeLegacy(next);
    });
  }
  function incrementUsageBeforeRequest() {
    const migrated = migratedStore();
    if (migrated) return migrated.incrementUsageBeforeRequest();
    return mutateState(state => {
      if (state.usage.day > day()) throw error('STATE_CLOCK_INVALID');
      if (state.usage.calls >= state.daily_limit) throw error('DAILY_LIMIT_EXCEEDED');
      state.usage.calls++;
    });
  }
  function recordUsageTokens({ prompt_tokens = 0, tool_input_tokens = 0, output_tokens = 0, thinking_tokens = 0, unknown = false, request_day } = {}) {
    const migrated = migratedStore();
    if (migrated) return migrated.recordUsageTokens({ prompt_tokens, tool_input_tokens, output_tokens, thinking_tokens, unknown, request_day });
    return mutateState(state => {
      if (request_day && request_day !== state.usage.day) return state;
      for (const [key, value] of Object.entries({ prompt_tokens, tool_input_tokens, output_tokens, thinking_tokens })) {
        if (!safeInteger(value) || !safeInteger(state.usage[key] + value)) throw error('STATE_CORRUPT');
        state.usage[key] += value;
      }
      if (unknown) state.usage.unknown_usage_calls++;
    });
  }
  function computeValidationState(state) {
    if (!state || typeof state !== 'object') return 'not_tested';
    if (isEffectivelyValidated(state)) return 'validated';
    if (!state.key || !state.key_revision) return 'not_tested';
    if (state.validation_block_reason === 'key_changed' || state.validation_block_reason === 'model_changed') {
      return state.validation_block_reason;
    }
    if (!state.validated_contract && !state.validated_key_revision && !state.validated_model) return 'not_tested';
    if (state.validated_key_revision && state.validated_key_revision !== state.key_revision) return 'key_changed';
    if (state.validated_model && state.validated_model !== state.model) return 'model_changed';
    return state.validated_contract && state.validated_contract !== VALIDATION_CONTRACT ? 'contract_changed' : 'not_tested';
  }
  function computeCareCapability(state, { demo = false } = {}) {
    if (demo) {
      return {
        ready: false,
        validation_state: 'not_tested',
        thinking_level: 'HIGH',
        contract_version: CARE_CONTRACT_VERSION
      };
    }
    if (!state || typeof state !== 'object' || !state.model || typeof state.model !== 'string') {
      return {
        ready: false,
        validation_state: 'unsupported',
        thinking_level: 'HIGH',
        contract_version: CARE_CONTRACT_VERSION
      };
    }
    const clean = state.model.replace(/^models\//, '');
    const openai = state.provider === 'openai';
    let native = null;
    if (openai) {
      try { native = require('./openai-client').getModelCapabilities(clean); } catch (_) {}
    }
    const match = clean.match(/^gemini-([1-9][0-9]*)(?:\.([0-9]+))?(?:-|$)/i);
    if (openai ? !native : !match) {
      return {
        ready: false,
        validation_state: 'unsupported',
        thinking_level: 'HIGH',
        contract_version: CARE_CONTRACT_VERSION
      };
    }
    const major = match ? parseInt(match[1], 10) : 0;
    if (!openai && (major < 3 || major > 4)) {
      return {
        ready: false,
        validation_state: 'unsupported',
        thinking_level: 'HIGH',
        contract_version: CARE_CONTRACT_VERSION
      };
    }
    const catModel = selectedModel(state);
    if (!catModel || !Number.isSafeInteger(catModel.input_token_limit) || catModel.input_token_limit <= 0) {
      return {
        ready: false,
        validation_state: 'unsupported',
        thinking_level: 'HIGH',
        contract_version: CARE_CONTRACT_VERSION
      };
    }
    if (major === 3 && (!Number.isSafeInteger(catModel.output_token_limit) || catModel.output_token_limit <= 0)) {
      return {
        ready: false,
        validation_state: 'unsupported',
        thinking_level: 'HIGH',
        contract_version: CARE_CONTRACT_VERSION
      };
    }
    let validationState = 'not_tested';
    if (state.care_validation && typeof state.care_validation === 'object') {
      const receipt = state.care_validation;
      const expectedOutputCap = major === 4
        ? (Number.isSafeInteger(catModel.output_token_limit) && catModel.output_token_limit > 0
          ? Math.min(catModel.output_token_limit, CARE_LIMITS.MODEL_4_NATIVE_OUTPUT_CAP)
          : CARE_LIMITS.MODEL_4_NATIVE_OUTPUT_CAP)
        : catModel.output_token_limit;
      const expectedInputCap = openai ? Math.min(catModel.input_token_limit, 128000) : catModel.input_token_limit;

      if (receipt.contract_version !== CARE_CONTRACT_VERSION) {
        validationState = 'contract_changed';
      } else if (
        receipt.key_revision !== state.key_revision ||
        receipt.model !== state.model ||
        receipt.source_policy !== (openai ? 'openai_web_search' : 'google_search_grounding') ||
        receipt.thinking_level !== 'HIGH' ||
        receipt.native_output_cap !== expectedOutputCap ||
        receipt.native_input_cap !== expectedInputCap
      ) {
        validationState = 'not_tested';
      } else {
        validationState = 'validated';
      }
    }
    const ready = Boolean(state.enabled && isEffectivelyValidated(state) && validationState === 'validated');
    return {
      ready,
      validation_state: validationState,
      thinking_level: 'HIGH',
      contract_version: CARE_CONTRACT_VERSION
    };
  }
  // The effective input ceiling is the selected model's advertised capability from the cached
  // catalog bound to the current key revision. Missing, stale or invalid data returns null so
  // callers fail closed instead of inventing an unbounded or unknown-model limit.
  function selectedModel(state) {
    if (!state || typeof state !== 'object') return null;
    if (!state.key || !state.key_revision || state.catalog_key_revision !== state.key_revision) return null;
    if (!Array.isArray(state.catalog_models) || typeof state.model !== 'string' || !state.model) return null;
    return state.catalog_models.find(model => model && model.id === state.model) || null;
  }
  function selectedInputTokenLimit(state) {
    const model = selectedModel(state);
    if (!model || !Number.isSafeInteger(model.input_token_limit) || model.input_token_limit <= 0) return null;
    return model.input_token_limit;
  }
  function isEffectivelyValidated(state) {
    return Boolean(state.key && state.key_revision && state.model && state.validated_key_revision === state.key_revision &&
      state.validated_model === state.model && state.validated_contract === VALIDATION_CONTRACT);
  }
  function toSanitizedDTO(state, { demo = false, cooldown_remaining_seconds = 0 } = {}) {
    const current = demo ? defaults() : roll(state);
    const validated = !demo && isEffectivelyValidated(current);
    const effectiveValidationState = demo ? 'not_tested' : computeValidationState(current);
    const safeCooldown = Number.isSafeInteger(cooldown_remaining_seconds) && cooldown_remaining_seconds >= 0
      ? cooldown_remaining_seconds
      : 0;
    return { configured: Boolean(current.key), enabled: current.enabled && validated, model: current.model,
      model_name: current.model_name, validated, validation_state: effectiveValidationState,
      cooldown_remaining_seconds: safeCooldown, daily_limit: current.daily_limit, usage: { ...current.usage },
      capabilities: {
        care: computeCareCapability(current, { demo })
      },
      limits: { input_tokens: selectedInputTokenLimit(current), output_tokens: LIMITS.OUTPUT_TOKENS, followups: null,
        idle_minutes: LIMITS.IDLE_MINUTES, lifetime_minutes: LIMITS.LIFETIME_MINUTES }, ...(demo ? { demo: true, synthetic: true } : {}) };
  }
  return { readState, parseStateBytes, writeState, mutateState, incrementUsageBeforeRequest, recordUsageTokens, isEffectivelyValidated,
    computeValidationState, computeCareCapability, selectedModel, selectedInputTokenLimit, toSanitizedDTO, stateFilePath: path.join(notesDir, 'auth', STATE_FILE_NAME), authDir: path.join(notesDir, 'auth'), getUtcDay: day, validationContract: VALIDATION_CONTRACT };
}

module.exports = { createStateStore, defaultResolveDay, getUtcDay: defaultResolveDay, MAX_STATE_BYTES };
