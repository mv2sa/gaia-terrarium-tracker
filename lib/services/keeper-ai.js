'use strict';

const nodeFs = require('fs');
const nodePath = require('path');
const nodeCrypto = require('crypto');
const { LIMITS, PROMPT_VERSION, SCHEMA_VERSION, ERROR_CODES } = require('../keeper-ai/constants');
const { buildResponseJsonSchema } = require('../keeper-ai/response-schema');
const { createStateStore } = require('../keeper-ai/state-store');
const { createGoogleClient } = require('../keeper-ai/google-client');
const { createAuthScopeRuntime } = require('../keeper-ai/state-auth-runtime');
const { createReviewContextStore } = require('../keeper-ai/review-context-store');
const { createProviderOperations } = require('../keeper-ai/provider-operation');
const { buildReportProjection } = require('../keeper-ai/report-projection');
const { validateModelResponse } = require('../keeper-ai/safety-validator');
const { redactText } = require('../keeper-ai/redaction');
const { isClinicalQuestion, medicalResponse, noEvidenceResponse } = require('../keeper-ai/care-policy');
const { createCareRuntime } = require('../keeper-ai/care/runtime');
const { createProviderService } = require('../keeper-ai/provider-service');
const { HOSTED_REQUEST_BYTES, isHostedProvider, isHostedModelId, isAzureResource, isAzureDeployment } = require('../keeper-ai/hosted-provider-policy');
const { SYSTEM_INSTRUCTION, executeEvidenceTurn } = require('../keeper-ai/evidence-turn');
const { createFleetBriefingRuntime } = require('../keeper-ai/fleet-briefing');
const { createTroubleshooterRuntime } = require('../keeper-ai/troubleshooter-runtime');

const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });
const modelSyntax = id => typeof id === 'string' && /^(?:gemini|gpt)-[a-z0-9._-]+$/.test(id);

// A configured deployment can resemble a phone number. Do not use a shared
// redaction placeholder as an identity, or expose the deployment in evidence.
function reviewModelId(provider, state) {
  if (!state.model || redactText(state.model) === state.model) return state.model;
  const identity = JSON.stringify([provider, state.connection?.resource, state.model]);
  const digest = nodeCrypto.createHash('sha256').update(identity).digest('hex');
  return `review:${digest.match(/.{8}/g).join('_')}`;
}

function createSingleProviderService({ notesDir, diagnosticService, reportRestoreFence = { epoch: () => 0, isBlocked: () => false },
  localAuthEnabled = () => true, getLocalAuthService = () => null, resolveCurrentIdentity = null, resolveCurrentScope = null,
  resolveDay, isActiveDemoSession = () => false, googleClient = null, reviewContextStore = null, careContextReader = async () => null, fetch = globalThis.fetch, fs = nodeFs, path = nodePath, crypto = nodeCrypto, clock = Date.now,
  provider = 'google', providerStore = null, providerClient = null, admission, savedReviewsStore = null,
  readFleetBriefingInputs = null, readTroubleshooterInputs = null, troubleshooterSnapshotCache = null,
  timezone = 'Etc/UTC', isExperimentalEnabled = () => false } = {}) {
  if (!notesDir || typeof notesDir !== 'string' || !notesDir.trim()) {
    throw new Error('Valid notesDir string is required for keeper-ai service');
  }
  const store = providerStore || createStateStore({ notesDir, fs, path, crypto, clock: () => new Date(clock()), ...(resolveDay ? { resolveDay } : {}) });
  const auth = createAuthScopeRuntime({ notesDir, localAuthEnabled, getLocalAuthService, resolveCurrentIdentity, resolveCurrentScope, reportRestoreFence, clock, isActiveDemoSession });
  const contexts = reviewContextStore || createReviewContextStore({ clock, crypto });
  const client = providerClient || googleClient || createGoogleClient({ fetch });
  const operations = createProviderOperations({ store, auth, contexts, fence: reportRestoreFence, clock, admission });
  const careRuntime = createCareRuntime({ store, auth, operations, client, provider, clock: () => clock(), crypto, careContextReader });
  const fleetBriefing = createFleetBriefingRuntime({ provider, store, auth, operations, client, readFleetBriefingInputs,
    isExperimentalEnabled, selectedInputLimit, thinking, notesDir, path, clock, crypto });
  const troubleshooter = createTroubleshooterRuntime({ provider, store, auth, operations, client, readTroubleshooterInputs,
    isExperimentalEnabled, localAuthEnabled, selectedInputLimit, thinking, notesDir, timezone, path, clock, crypto,
    snapshotCache: troubleshooterSnapshotCache || new Map() });
  function request(params) { if (!params?.req) throw fail('AUTH_REQUIRED', 401); return params.req; }
  function body(params, allowed) {
    const data = params?.body ?? params?.req?.body ?? {};
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !allowed.includes(key))) throw fail('INVALID_BODY');
    return data;
  }
  function candidate(state) {
    if (!state.key || state.catalog_key_revision !== state.key_revision) throw fail('MODEL_CATALOG_REQUIRED');
    const found = state.catalog_models.find(item => item.id === state.model);
    if (!found) throw fail('INVALID_SETTINGS');
    return found;
  }
  function clearValidation(state) {
    state.enabled = false;
    state.validated_key_revision = null;
    state.validated_model = null;
    state.validated_model_version = null;
    state.validated_contract = null;
    state.validation_block_reason = null;
  }
  function hasValidationReceipt(state) {
    return Boolean(state.validated_contract || state.validated_key_revision || state.validated_model ||
      state.validation_block_reason);
  }
  function snapshot(state, model = state.model) {
    return { key: state.key, key_revision: state.key_revision, model, config_epoch: state.config_epoch, restore_epoch: operations.epoch() };
  }
  function getStatus(params = {}) {
    if (params.demo === true || params.req?.tPaths?.demo === true) return store.toSanitizedDTO({}, { demo: true, cooldown_remaining_seconds: 0 });
    const authority = auth.assertKeeperAuthority(request(params));
    const cooldown_remaining_seconds = operations.getCooldownRemainingSeconds(authority.userId);
    const state = store.readState();
    const dto = store.toSanitizedDTO(state, { cooldown_remaining_seconds });
    const id = reviewModelId(provider, state);
    return id && id !== state.model ? { ...dto, review_model_id: id } : dto;
  }
  function getSettings(params) {
    const authority = auth.assertOwnerAuthority(request(params));
    const cooldown_remaining_seconds = operations.getCooldownRemainingSeconds(authority.userId);
    return store.toSanitizedDTO(store.readState(), { cooldown_remaining_seconds });
  }
  function setKey(params) {
    const authority = auth.assertOwnerAuthority(request(params));
    const data = body(params, provider === 'azure_foundry' ? ['key', 'consent', 'resource', 'deployment'] : ['key', 'consent']);
    if (data.consent !== true) throw fail('CONSENT_REQUIRED');
    if (typeof data.key !== 'string' || data.key.length < 8 || data.key.length > 512 || /[\s\x00-\x1f\x7f]/.test(data.key)) throw fail('KEY_REQUIRED');
    if (provider === 'azure_foundry' && (!isAzureResource(data.resource) || !isAzureDeployment(data.deployment))) throw fail('INVALID_SETTINGS');
    // Re-saving the identical authorised key is a read-only no-op: no key revision, config epoch,
    // catalog, receipt or context change and no provider dispatch. Real replacement still rotates.
    const current = store.readState();
    // A no-op is only safe when the stored key already has a usable revision. Accepted legacy
    // states may carry key_revision null/'' and still need a real rotation/invalidation pass.
    const existingRevision = typeof current.key_revision === 'string' ? current.key_revision.trim() : '';
    if (current.key === data.key && existingRevision && (provider !== 'azure_foundry' ||
        (current.connection?.resource === data.resource && current.connection?.deployment === data.deployment))) {
      const cooldown_remaining_seconds = operations.getCooldownRemainingSeconds(authority.userId);
      return store.toSanitizedDTO(current, { cooldown_remaining_seconds });
    }
    const saved = store.mutateState(state => {
      const prior = hasValidationReceipt(state);
      state.key = data.key;
      if (provider === 'azure_foundry') state.connection = { resource: data.resource, deployment: data.deployment };
      state.key_revision = crypto.randomUUID();
      clearValidation(state);
      state.validation_block_reason = prior ? 'key_changed' : null;
      state.care_validation = null;
      state.catalog_models = [];
      state.catalog_key_revision = null;
    }, { configuration: true });
    contexts.revokeAll();
    fleetBriefing.revokeAll();
    troubleshooter.revokeAll();
    const cooldown_remaining_seconds = operations.getCooldownRemainingSeconds(authority.userId);
    return store.toSanitizedDTO(saved, { cooldown_remaining_seconds });
  }
  function deleteKey(params) {
    const authority = auth.assertOwnerAuthority(request(params));
    let saved;
    try {
      saved = store.mutateState(state => {
        state.key = null; state.key_revision = null; clearValidation(state);
        if (provider === 'azure_foundry') state.connection = null;
        state.care_validation = null;
        state.catalog_models = []; state.catalog_key_revision = null;
      }, { configuration: true });
    } catch (err) {
      if (err?.code === 'STATE_CORRUPT') {
        const clean = {
          key: null, key_revision: null, model: null, model_name: null, enabled: false,
          validated_key_revision: null, validated_model: null, validated_model_version: null, validated_contract: null,
          care_validation: null,
          config_epoch: 1, daily_limit: LIMITS.DEFAULT_DAILY_LIMIT, catalog_models: [], catalog_key_revision: null,
          usage: { day: store.getUtcDay(), calls: LIMITS.DEFAULT_DAILY_LIMIT, prompt_tokens: 0, tool_input_tokens: 0, output_tokens: 0, thinking_tokens: 0, unknown_usage_calls: 0 }
        };
        saved = store.writeState(clean);
      } else {
        throw err;
      }
    }
    contexts.revokeAll();
    fleetBriefing.revokeAll();
    troubleshooter.revokeAll();
    const cooldown_remaining_seconds = operations.getCooldownRemainingSeconds(authority.userId);
    return store.toSanitizedDTO(saved, { cooldown_remaining_seconds });
  }
  function updateSettings(params) {
    const authority = auth.assertOwnerAuthority(request(params));
    const data = body(params, ['model', 'daily_limit', 'enabled']);
    if (data.enabled !== undefined && typeof data.enabled !== 'boolean') throw fail('INVALID_SETTINGS');
    if (data.daily_limit !== undefined && (!Number.isSafeInteger(data.daily_limit) || data.daily_limit < 1)) throw fail('INVALID_SETTINGS');
    const state = store.readState();
    if (data.model !== undefined && (!(isHostedProvider(provider) ? isHostedModelId(provider, data.model) : modelSyntax(data.model)) || state.catalog_key_revision !== state.key_revision ||
        !state.catalog_models.some(item => item.id === data.model))) throw fail('INVALID_SETTINGS');
    const configuration = (data.model !== undefined && data.model !== state.model) || data.enabled !== undefined;
    const saved = store.mutateState(fresh => {
      if (data.model !== undefined && data.model !== fresh.model) {
        fresh.model = data.model; fresh.model_name = fresh.catalog_models.find(item => item.id === data.model).name;
        clearValidation(fresh);
        fresh.validation_block_reason = 'model_changed';
        fresh.care_validation = null;
      }
      if (data.daily_limit !== undefined) fresh.daily_limit = data.daily_limit;
      if (data.enabled === true && !store.isEffectivelyValidated(fresh)) throw fail('MODEL_NOT_VALIDATED');
      if (data.enabled !== undefined) fresh.enabled = data.enabled;
    }, { configuration });
    if (configuration) { contexts.revokeAll(); fleetBriefing.revokeAll(); troubleshooter.revokeAll(); }
    const cooldown_remaining_seconds = operations.getCooldownRemainingSeconds(authority.userId);
    return store.toSanitizedDTO(saved, { cooldown_remaining_seconds });
  }
  function getCachedModels(params) {
    const req = request(params);
    auth.assertOwnerAuthority(req);
    const state = store.readState();
    if (!state.key || !state.key_revision || state.catalog_key_revision !== state.key_revision) {
      return { models: [], cached: true };
    }
    return {
      models: state.catalog_models.map(({ id, name, input_token_limit, output_token_limit }) => ({
        id,
        name: redactText(name),
        input_token_limit,
        output_token_limit
      })),
      cached: true
    };
  }
  async function listModels(params) {
    const req = request(params), initial = auth.assertOwnerAuthority(req), state = store.readState();
    if (!state.key) throw fail('KEEPER_AI_UNCONFIGURED');
    return operations.run(req, { owner: true, initial, snapshot: snapshot(state), signal: params.signal }, async op => {
      const result = await client.listModels(state.key, { connection: state.connection, beforeRequest: op.beforeRequest, signal: params.signal });
      op.live();
      const models = result.models.map(item => {
        if (isHostedProvider(provider) && !isHostedModelId(provider, item.id)) throw fail('INVALID_RESPONSE', 502);
        return { ...item, name: redactText(item.name) };
      });
      store.mutateState(fresh => { fresh.catalog_models = models; fresh.catalog_key_revision = state.key_revision; });
      return { models: models.map(({ id, name, input_token_limit, output_token_limit }) => ({ id, name, input_token_limit, output_token_limit })) };
    });
  }
  function thinking(state) {
    const model = candidate(state);
    return model.thinking === true && /^gemini-[34][.-]/.test(model.id) || model.id === 'gemini-4-argon' ? { thinkingLevel: 'LOW' } : undefined;
  }
  // Effective ceiling for the selected model, pinned from the cached catalog for this key
  // revision. Nothing here trusts a request body or falls back to an unknown/global cap.
  function selectedInputLimit(state) {
    const model = candidate(state);
    const limit = store.selectedInputTokenLimit(state);
    if (!limit || model.id !== state.model) throw fail('INVALID_SETTINGS');
    return limit;
  }
  async function generate(op, state, contents, params, schema) {
    const inputLimit = selectedInputLimit(state);
    const options = { key: state.key, model: state.model, contents, systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
      schema, connection: state.connection, thinkingConfig: thinking(state), beforeRequest: op.beforeRequest, signal: params.signal };
    if (isHostedProvider(provider)) options.inputTokenLimit = inputLimit;
    if (!isHostedProvider(provider)) {
      const count = await client.countTokens(options);
      op.live();
      if (!Number.isSafeInteger(count.totalTokens) || count.totalTokens <= 0 || count.totalTokens > inputLimit) throw fail('INPUT_TOKEN_LIMIT_EXCEEDED');
    }
    op.live();
    op.phase = 'generation';
    let result;
    try {
      result = await client.generateContent(options);
    } catch (error) {
      if (isHostedProvider(provider) && error?.code === 'INPUT_TOKEN_LIMIT_EXCEEDED' && !error.status) error.status = 400;
      throw error;
    }
    op.record(result.usageMetadata);
    op.live();
    if (!result.usageMetadata) throw fail('INVALID_RESPONSE', 502);
    if (result.usageMetadata.promptTokenCount > inputLimit) throw fail('INPUT_TOKEN_LIMIT_EXCEEDED');
    return result;
  }
  // A synthetic attempt invalidates the receipt when either
  //  - the Google provider itself returned a closed credential/model rejection (401/403/404) for
  //    its countToken or generation request, discovered in either phase, or
  //  - generation produced output the validators reject (schema/citation/quantity/policy/truncated).
  // Count parsing, network, timeout, abort, quota, provider 400/429/5xx and generic app/auth/scope
  // failures keep the matching receipt. Only the closed provider code counts as credential/model
  // rejection; AUTH_REQUIRED/FORBIDDEN/CONTEXT_INVALIDATED from app or scope never do.
  function isReceiptInvalidatingRejection(error, op) {
    if (['GOOGLE_API_ERROR', 'OPENAI_API_ERROR', 'HOSTED_PROVIDER_API_ERROR'].includes(error?.code) && Number.isInteger(error.status) && [401, 403, 404].includes(error.status)) return true;
    if (op.phase !== 'generation' || !op.generationSent) return false;
    return error?.code === ERROR_CODES.INVALID_RESPONSE ||
      error?.code === ERROR_CODES.INVALID_EVIDENCE_CITATION ||
      error?.code === ERROR_CODES.SAFETY_POLICY_VIOLATION;
  }
  async function runTest(params) {
    const req = request(params), initial = auth.assertOwnerAuthority(req), current = store.readState();
    candidate(current);
    selectedInputLimit(current);
    // Exhausted quota is rejected before admission so it cannot disable AI or touch the receipt.
    if (current.usage.calls >= current.daily_limit) throw fail('DAILY_LIMIT_EXCEEDED', 429);
    return operations.run(req, { owner: true, initial, snapshot: snapshot(current), signal: params.signal }, async op => {
      // Admitted attempt: AI off and review contexts revoked, but the previous matching receipt is
      // retained so a transient count/infrastructure failure never forces a redundant retest.
      const state = store.mutateState(fresh => { fresh.enabled = false; },
        { expectedKeyRevision: current.key_revision, expectedConfigEpoch: current.config_epoch });
      contexts.revokeAll();
      fleetBriefing.revokeAll();
      troubleshooter.revokeAll();
      const report = { scope: { id: 'synthetic-test', name: 'Synthetic test' }, period: { startDate: '2026-01-01', endDate: '2026-01-01', timezone: 'UTC' },
        temperature_unit: 'c', sections: [{ key: 'targets', label: 'Configured targets', state: 'included', records: [{ temperature_day: { min_c: 24, max_c: 28 }, source: 'manual' }] }] };
      const projection = buildReportProjection({ report, savedAt: '2026-01-01T12:00:00Z', model: { id: state.model, name: state.model_name } });
      const question = 'Explain the recorded configured target, with its evidence ID and limitations.';
      const testSchema = buildResponseJsonSchema([...projection.evidenceMap.keys()]);
      try {
        const result = await generate(op, state, [{ role: 'user', parts: [{ text: `${projection.projectionText}\nQuestion: ${question}` }] }], params, testSchema);
        validateModelResponse(result.parsedJson, new Set(projection.evidenceMap.keys()), { question, evidenceMap: projection.evidenceMap });
        op.live();
        store.mutateState(fresh => {
          fresh.validated_key_revision = state.key_revision; fresh.validated_model = state.model;
          fresh.validated_model_version = result.modelVersion; fresh.validated_contract = store.validationContract;
          fresh.validation_block_reason = null;
        }, { expectedKeyRevision: state.key_revision, expectedConfigEpoch: state.config_epoch });
        return { success: true, model: state.model, model_version: result.modelVersion };
      } catch (error) {
        if (isReceiptInvalidatingRejection(error, op)) {
          // Only clear a matching receipt, against the still-current admitted state; a concurrent
          // replacement, disable, restore or auth change wins and nothing is restored or clobbered.
          op.live();
          if (store.isEffectivelyValidated(state)) {
            store.mutateState(fresh => { clearValidation(fresh); },
              { expectedKeyRevision: state.key_revision, expectedConfigEpoch: state.config_epoch });
          }
        }
        throw error;
      }
    });
  }
  async function prepareReview(params) {
    const { attachPreparation } = require('../keeper-ai/preparation-failure');
    const req = request(params), initial = auth.assertKeeperAuthority(req), scope = auth.assertScopeMatch(req);
    const data = body(params, ['saved_at', 'question', 'include_notes']);
    if (typeof data.saved_at !== 'string' || !Number.isFinite(Date.parse(data.saved_at))) throw fail('INVALID_BODY');
    if (typeof data.question !== 'string' || !data.question.trim()) throw fail('QUESTION_REQUIRED');
    if (data.question.length > LIMITS.MAX_QUESTION_CHARS) throw fail('QUESTION_TOO_LONG');
    if (data.include_notes !== undefined && typeof data.include_notes !== 'boolean') throw fail('INVALID_BODY');
    const state = store.readState();
    if (!state.key || !state.enabled || !store.isEffectivelyValidated(state)) throw fail('KEEPER_AI_DISABLED');
    const startEpoch = operations.epoch();
    const model = { id: reviewModelId(provider, state), name: state.model_name };
    let saved;
    try {
      if (typeof diagnosticService.getLatestReportProjection === 'function') {
        saved = await diagnosticService.getLatestReportProjection(scope.tPaths || req.tPaths, scope.canonicalTerrariumId, {
          includeNotes: data.include_notes === true,
          model,
          signal: params.signal
        });
      } else {
        // Compatibility seam for isolated injected test services. Production diagnostics always
        // provides getLatestReportProjection and performs the saved-artifact work in its child.
        saved = await diagnosticService.getLatestReport(scope.tPaths || req.tPaths, scope.canonicalTerrariumId);
        if (saved?.status === 'saved' && saved.report) {
          saved.projection = buildReportProjection({ report: saved.report, savedAt: saved.saved_at,
            includeNotes: data.include_notes === true, model });
        }
      }
      operations.assertActor(req, initial, false);
      const afterScope = auth.assertScopeMatch(req, scope.canonicalTerrariumId), fresh = store.readState();
      if (startEpoch !== operations.epoch()) throw attachPreparation(fail('SNAPSHOT_MISMATCH', 409), 'restore_changed');
      if (afterScope.workspaceKey !== scope.workspaceKey) throw attachPreparation(fail('SNAPSHOT_MISMATCH', 409), 'workspace_changed');
      if (fresh.config_epoch !== state.config_epoch || !fresh.enabled || !store.isEffectivelyValidated(fresh)) {
        throw attachPreparation(fail('SNAPSHOT_MISMATCH', 409), 'settings_changed');
      }
      // A catalog refresh can change the selected model's advertised capability without a config
      // epoch change; the returned/reported ceiling must match what generation will enforce.
      const freshInputLimit = selectedInputLimit(fresh);
      if (!saved || saved.status === 'absent' || saved.status === 'missing') {
        throw attachPreparation(fail('SNAPSHOT_MISMATCH', 409), 'saved_report_missing');
      }
      if (saved.status === 'unavailable' || saved.status !== 'saved') {
        throw attachPreparation(fail('SNAPSHOT_MISMATCH', 409), 'saved_report_unavailable');
      }
      const savedScope = saved.scope || saved.report?.scope;
      const savedScopeId = savedScope?.id;
      if (saved.saved_at !== data.saved_at || savedScopeId !== scope.canonicalTerrariumId ||
          (saved.report && saved.report.scope?.id !== scope.canonicalTerrariumId)) {
        throw attachPreparation(fail('SNAPSHOT_MISMATCH', 409), 'saved_report_changed');
      }
      const projection = saved.projection;
      if (!projection || !(projection.evidenceMap instanceof Map) ||
          projection.manifest?.snapshot_id !== projection.snapshotId ||
          projection.manifest?.model?.id !== model.id || projection.manifest?.model?.name !== (model.name == null ? null : redactText(model.name))) {
        throw attachPreparation(fail('SNAPSHOT_MISMATCH', 409), 'saved_report_unavailable');
      }
      if (params.signal?.aborted) throw fail('REQUEST_ABORTED', 409);
      const manifest = Object.freeze({ ...projection.manifest, provider });
      const created = contexts.createContext({ terrariumId: scope.canonicalTerrariumId, workspaceKey: scope.workspaceKey,
        accountId: initial.userId, savedAt: saved.saved_at, snapshotId: projection.snapshotId, restoreEpoch: startEpoch,
        keyRevision: state.key_revision, model: state.model, preparedQuestion: redactText(data.question.trim()),
        manifest, evidenceMap: projection.evidenceMap, projectionText: projection.projectionText });
      created.context.config_epoch = state.config_epoch;
      created.context.account_role = initial.role;
      return { review_id: created.reviewId, manifest, expires_at: created.expiresAt,
        limits: { input_tokens: freshInputLimit, output_tokens: LIMITS.OUTPUT_TOKENS, followups: null,
          ...(isHostedProvider(provider) ? { request_bytes: HOSTED_REQUEST_BYTES } : {}),
          idle_minutes: LIMITS.IDLE_MINUTES, lifetime_minutes: LIMITS.LIFETIME_MINUTES } };
    } finally {
      const wireHandle = saved?.wireHandle;
      try {
        if (typeof wireHandle?.close === 'function') await wireHandle.close();
        else if (typeof saved?.releaseLease === 'function') await saved.releaseLease();
      } catch (_) {}
    }
  }
  function contextFor(params) {
    const req = request(params), initial = auth.assertKeeperAuthority(req), context = contexts.getContext(params.reviewId, { refresh: false });
    if (!context) throw fail('CONTEXT_NOT_FOUND', 404);
    if (context.account_id !== initial.userId || context.account_role !== initial.role) throw fail('FORBIDDEN', 403);
    const scope = auth.assertScopeMatch(req, context.terrarium_id);
    if (scope.workspaceKey !== context.workspace_key) throw fail('FORBIDDEN', 403);
    operations.contextLive(req, context, initial);
    return { req, initial, context };
  }
  async function turnReview(params) {
    const { req, initial, context } = contextFor(params), data = body(params, ['question', 'consent']);
    if (data.consent !== true) throw fail('CONSENT_REQUIRED');
    if (typeof data.question !== 'string' || !data.question.trim()) throw fail('QUESTION_REQUIRED');
    if (data.question.length > LIMITS.MAX_QUESTION_CHARS) throw fail('QUESTION_TOO_LONG');
    const question = redactText(data.question.trim()), first = context.initial_turn_completed !== true;
    if (first && question !== context.prepared_question) throw fail('QUESTION_MISMATCH');
    // No independent question cap: questions continue until the daily request quota, the
    // selected model's input ceiling, the context byte/TTL bounds, or auth/config fencing stops them.
    if (context.in_flight) throw fail('CONCURRENT_TURN', 409);
    context.in_flight = true;
    try {
      let response, usage = { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0, totalTokenCount: 0 }, modelVersion = null;
      let citedEvidence = [];
      const local = isClinicalQuestion(question) || !context.evidence_map.size;
      if (isClinicalQuestion(question)) response = medicalResponse();
      else if (!context.evidence_map.size) response = noEvidenceResponse();
      else {
        const state = store.readState();
        // Pinned projection + prepared question once, then every committed exchange in order,
        // then the current follow-up question once. Committed history is untrusted conversation:
        // it never becomes measurements or citation authority.
        const contents = [{ role: 'user', parts: [{ text: `${context.projection_text}\nQuestion: ${context.prepared_question}` }] },
          ...context.history.map(item => ({ role: item.role, parts: [{ text: item.text }] })),
          ...(!first ? [{ role: 'user', parts: [{ text: question }] }] : [])];
        const turnSchema = buildResponseJsonSchema([...context.evidence_map.keys()]);
        const result = await operations.run(req, { initial, context, snapshot: snapshot(state), signal: params.signal },
          op => executeEvidenceTurn({
            provider, state, client, inputLimit: selectedInputLimit(state), thinkingConfig: thinking(state),
            contents, schema: turnSchema, question, evidenceMap: context.evidence_map, op, signal: params.signal, crypto
          }));
        response = result.response;
        usage = result.usageMetadata; modelVersion = result.modelVersion;
        citedEvidence = result.citedEvidence;
      }
      operations.contextLive(req, context, initial);
      const turns = [...(!first ? [{ role: 'user', text: question }] : []), { role: 'model', text: JSON.stringify(response) }];
      const generatedAt = new Date(clock()).toISOString();
      const provenance = {
        provider: ({ google: 'Google', openai: 'OpenAI', azure_foundry: 'Azure AI Foundry', opencode_zen: 'OpenCode Zen', openrouter: 'OpenRouter' })[provider],
        model: context.manifest?.model?.id ?? context.model, model_version: modelVersion, execution: local ? 'local_boundary' : 'provider',
        generated_at: generatedAt, prompt_version: PROMPT_VERSION, schema_version: SCHEMA_VERSION, snapshot_id: context.snapshot_id
      };
      const normalizedUsage = {
        prompt_tokens: usage.promptTokenCount, output_tokens: usage.candidatesTokenCount,
        thinking_tokens: usage.thoughtsTokenCount, total_tokens: usage.totalTokenCount
      };
      const turnIndex = (context.completed_turns || []).length;
      const completedTurn = {
        turn_index: turnIndex, question, response, provenance, usage: normalizedUsage,
        generated_at: generatedAt, cited_evidence_ids: citedEvidence.map(item => item.id)
      };
      const receiptBytes = JSON.stringify(completedTurn).length * 2;
      contexts.assertCanAppendHistory(context, turns, receiptBytes);
      context.history.push(...turns);
      context.completed_turns ||= [];
      context.completed_turns.push(completedTurn);
      context.initial_turn_completed = true;
      if (!first) context.followups_used++;
      contexts.updateContextBytes(context);
      contexts.getContext(context.review_id, { callerId: initial.userId });
      return { review_id: context.review_id, snapshot_id: context.snapshot_id, turn_index: turnIndex, response,
        provenance, usage: normalizedUsage, remaining_followups: null };
    } finally { context.in_flight = false; }
  }
  function saveReviewTurn(params) {
    if (!savedReviewsStore) throw fail('ARTIFACT_SAVE_FAILED', 503);
    const { req, context } = contextFor(params);
    const data = body(params, ['turn_index']);
    if (!Number.isSafeInteger(data.turn_index) || data.turn_index < 0) throw fail('INVALID_BODY');
    const completed = (context.completed_turns || []).find(item => item.turn_index === data.turn_index);
    if (!completed) throw fail('TURN_NOT_FOUND', 404);
    const citedEvidence = (completed.cited_evidence_ids || []).map(id => {
      const fact = context.evidence_map.get(id);
      if (!fact) throw fail('INVALID_EVIDENCE_CITATION', 502);
      return JSON.parse(JSON.stringify({ id, label: fact.label, value: fact.value, section: fact.section }));
    });
    const matched = auth.assertScopeMatch(req, context.terrarium_id);
    const scopeKind = matched.kind || (matched.tPaths?.terrarium?.role === 'reference' ? 'reference' : 'enclosure');
    const scopeName = context.manifest?.scope_name || matched.name || context.terrarium_id;
    return savedReviewsStore.saveReview({
      scope: { id: context.terrarium_id, kind: scopeKind, name: scopeName },
      record: {
        question: completed.question,
        generated_at: completed.generated_at,
        notes_included: context.manifest?.notes_included === true,
        source: {
          kind: 'latest',
          saved_at: context.saved_at,
          snapshot_id: context.snapshot_id,
          review_id: context.review_id,
          turn_index: completed.turn_index
        },
        manifest: context.manifest,
        provenance: completed.provenance,
        usage: completed.usage,
        response: completed.response,
        cited_evidence: citedEvidence
      }
    });
  }
  function executeScheduledTurn({ verifyAuthority, snapshot: snap, contents, schema, question, evidenceMap,
    countCheckpoint, onCountCheckpoint, beforeGeneration, onBeforeDispatch, signal }) {
    return operations.runScheduled({ verifyAuthority, snapshot: snap, signal, onBeforeDispatch }, op => {
      const fresh = store.readState();
      return executeEvidenceTurn({
        provider, state: fresh, client, inputLimit: selectedInputLimit(fresh), thinkingConfig: thinking(fresh),
        contents, schema, question, evidenceMap, op, countCheckpoint, onCountCheckpoint, beforeGeneration, signal, crypto
      });
    });
  }
  function getEvidence(params) {
    const { context } = contextFor(params), item = context.evidence_map.get(params.evidenceId);
    if (!item) throw fail('EVIDENCE_NOT_FOUND', 404);
    return { id: item.id, label: item.label, value: item.value, section: item.section };
  }
  function deleteReview(params) {
    const req = request(params), initial = auth.assertKeeperAuthority(req), scope = auth.assertScopeMatch(req);
    const context = contexts.getContext(params.reviewId, { refresh: false });
    if (context && (context.account_id !== initial.userId || context.terrarium_id !== scope.canonicalTerrariumId || context.workspace_key !== scope.workspaceKey)) throw fail('FORBIDDEN', 403);
    contexts.deleteContext(params.reviewId);
    return { success: true };
  }
  return { getStatus, getSettings, setKey, deleteKey, updateSettings, getCachedModels, listModels, runTest, prepareReview, turnReview, saveReviewTurn, getEvidence,
    deleteReview, revokeAllReviews: () => { contexts.revokeAll(); fleetBriefing.revokeAll(); troubleshooter.revokeAll(); },
    prepareFleetBriefing: fleetBriefing.prepareFleetBriefing, generateFleetBriefing: fleetBriefing.generateFleetBriefing,
    getFleetBriefingEvidence: fleetBriefing.getFleetBriefingEvidence, closeFleetBriefing: fleetBriefing.closeFleetBriefing,
    inspectTroubleshooter: troubleshooter.inspectTroubleshooter,
    prepareTroubleshooter: troubleshooter.prepareTroubleshooter,
    explainTroubleshooter: troubleshooter.explainTroubleshooter,
    getTroubleshooterEvidence: troubleshooter.getTroubleshooterEvidence,
    closeTroubleshooter: troubleshooter.closeTroubleshooter,
    executeScheduledTurn,
    testCare: params => careRuntime.testCare(params),
    draftCare: params => careRuntime.draftCare(params),
    compareCare: params => careRuntime.compareCare(params),
    SYSTEM_INSTRUCTION };
}

function createKeeperAiService(options = {}) {
  return createProviderService(options, createSingleProviderService);
}

module.exports = { createKeeperAiService };
