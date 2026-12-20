'use strict';

const { LIMITS } = require('./constants');
const { createReviewContextStore } = require('./review-context-store');
const { normalizeTroubleshooterRequest, buildDiagnosticSnapshot } = require('./troubleshooter-facts');
const { buildDemoDiagnosticSnapshot } = require('./troubleshooter-demo');
const { buildTroubleshooterProjection } = require('./troubleshooter-projection');
const {
  TROUBLESHOOTER_SCHEMA_VERSION,
  TROUBLESHOOTER_PROMPT_VERSION,
  buildTroubleshooterJsonSchema,
  validateTroubleshooterResponse
} = require('./troubleshooter-schema');
const { HOSTED_REQUEST_BYTES, isHostedProvider } = require('./hosted-provider-policy');

const SNAPSHOT_TTL_MS = 10 * 60 * 1000;
const MAX_CACHED_SNAPSHOTS = 16;

const TROUBLESHOOTER_SYSTEM_INSTRUCTION = `Provide strictly grounded diagnostic explanation and step prioritization for the immutable troubleshooter-projection-v1 snapshot.
Consume ONLY the normalized D-* facts, closed SYM_* symptom codes, and matched RB-*/STEP-* runbook metadata provided.
Order vetted STEP-* IDs from highest diagnostic leverage to lowest for the caller_role, covering every matched runbook_id at least once with no duplicate step_id.
Identify genuine cross-subsystem cascades or shared upstream conditions when multiple symptoms interact.
Use exact {{q:D-XX:N}} tokens from @N scalar annotations for every number, duration, and count. Never emit raw digits, Unicode numerals, or spelled-out quantities.
Strictly prohibited: inventing diagnostic causes or definitive hardware-failure claims, emitting shell commands or backticks, suggesting arbitrary config/file/database/JSONL edits, emitting URLs/domains/paths/IPs/hostnames, veterinary/welfare claims, or equipment/target adjustments.
Every ordered step and cross-subsystem note must cite valid D-* evidence IDs. approved_source_views contains valid D-* IDs only.
Always include honest uncertainty_and_limits stating what the normalized facts cannot prove.
Return only the five-key troubleshooter-response-v1 JSON schema.`;

const fail = (code, status) => Object.assign(new Error(code), { code, status });
const canonicalProviderName = provider => ({
  google: 'Google', openai: 'OpenAI', azure_foundry: 'Azure AI Foundry',
  opencode_zen: 'OpenCode Zen', openrouter: 'OpenRouter'
})[provider];

function getRequest(params) {
  if (!params?.req) throw fail('AUTH_REQUIRED', 401);
  return params.req;
}

function strictBody(params, allowed) {
  const data = params.body ?? params.req.body;
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !allowed.includes(key))) {
    throw fail('INVALID_BODY', 400);
  }
  return data;
}

function validId(value) {
  return typeof value === 'string' && Boolean(value.trim()) && value.length <= 128;
}

function createTroubleshooterRuntime({
  provider,
  store,
  auth,
  operations,
  client,
  readTroubleshooterInputs,
  isExperimentalEnabled,
  localAuthEnabled,
  selectedInputLimit,
  thinking,
  notesDir,
  timezone,
  path,
  clock,
  crypto,
  snapshotCache
}) {
  const contexts = createReviewContextStore({ clock, crypto });
  const snapshotsByHash = snapshotCache;

  function assertExperimental() {
    if (isExperimentalEnabled() !== true) throw fail('KEEPER_AI_DISABLED', 403);
  }

  function isLocalAuthOn() {
    return localAuthEnabled() !== false;
  }

  function storeSnapshot(hash, entry) {
    if (snapshotsByHash.has(hash)) snapshotsByHash.delete(hash);
    while (snapshotsByHash.size >= MAX_CACHED_SNAPSHOTS) {
      const oldest = snapshotsByHash.keys().next().value;
      snapshotsByHash.delete(oldest);
    }
    snapshotsByHash.set(hash, entry);
  }

  function resolveCachedSnapshot(hash, actor, currentRegistryVersion) {
    const entry = snapshotsByHash.get(hash);
    if (!entry) return null;
    const nowMs = clock();
    if (nowMs < entry.at || nowMs - entry.at >= SNAPSHOT_TTL_MS ||
        entry.userId !== actor.userId || entry.role !== actor.role ||
        entry.workspaceKey !== path.resolve(notesDir) ||
        entry.restoreEpoch !== operations.epoch() ||
        (currentRegistryVersion !== null && entry.registryVersion !== currentRegistryVersion)) {
      snapshotsByHash.delete(hash);
      return null;
    }
    return structuredClone(entry.snapshot);
  }

  function contextFor(req, sessionId, { refresh = true } = {}) {
    const initial = auth.assertKeeperAuthority(req);
    const context = contexts.getContext(sessionId, { refresh: false });
    if (!context) throw fail('CONTEXT_NOT_FOUND', 404);
    if (context.account_id !== initial.userId || context.account_role !== initial.role ||
        context.workspace_key !== path.resolve(notesDir)) throw fail('FORBIDDEN', 403);
    const fresh = store.readState();
    if (context.revoked || context.invalidated || context.restore_epoch !== operations.epoch() ||
        context.key_revision !== fresh.key_revision || context.model !== fresh.model ||
        context.config_epoch !== fresh.config_epoch || !fresh.enabled || !store.isEffectivelyValidated(fresh)) {
      throw fail('CONTEXT_INVALIDATED', 409);
    }
    if (refresh) contexts.getContext(sessionId, { refresh: true, callerId: initial.userId });
    return { initial, context, state: fresh };
  }

  async function inspectTroubleshooter(params) {
    const req = getRequest(params);
    const requested = normalizeTroubleshooterRequest(params.body ?? req.body);
    const authority = auth.getAuthority(req);
    const isDemo = params.demo === true || req.tPaths?.demo === true || authority.isDemo === true;
    if (isDemo) {
      return buildDemoDiagnosticSnapshot({
        subsystem: requested.subsystem,
        terrariumId: requested.terrarium_id,
        triggerCode: requested.trigger_code,
        now: clock,
        timezone,
        crypto
      });
    }

    let actor = null;
    let role = 'owner';
    if (isLocalAuthOn()) {
      if (!authority.authenticated) throw fail('AUTH_REQUIRED', 401);
      if (!authority.isKeeper) throw fail('FORBIDDEN', 403);
      actor = authority;
      role = authority.isOwner ? 'owner' : 'keeper';
    }

    if (requested.subsystem === 'backup_diagnostics' && role !== 'owner') {
      throw fail('FORBIDDEN', 403);
    }
    if (typeof readTroubleshooterInputs !== 'function') {
      throw fail('TROUBLESHOOTER_UNAVAILABLE', 503);
    }

    const startEpoch = operations.epoch();
    const collected = await readTroubleshooterInputs({
      requested,
      role,
      signal: params.signal
    });
    if (params.signal?.aborted) throw fail('REQUEST_ABORTED', 409);

    const snapshot = buildDiagnosticSnapshot({
      rawSubsystems: collected?.rawSubsystems || {},
      navigationIds: collected?.navigationIds,
      role,
      requested,
      restoredMode: Boolean(collected?.restoredMode),
      timezone: collected?.timezone || timezone,
      nowMs: clock(),
      scope: 'real',
      crypto
    });

    if (actor && startEpoch === operations.epoch() && !collected?.restoreBlocked) {
      storeSnapshot(snapshot.diagnostic_snapshot_hash, {
        at: clock(),
        userId: actor.userId,
        role: actor.role,
        workspaceKey: path.resolve(notesDir),
        restoreEpoch: startEpoch,
        registryVersion: typeof collected?.registryVersion === 'string' ? collected.registryVersion : null,
        snapshot: structuredClone(snapshot)
      });
    }

    return snapshot;
  }

  async function prepareTroubleshooter(params) {
    const req = getRequest(params);
    const initial = auth.assertKeeperAuthority(req);
    assertExperimental();
    const data = strictBody(params, ['diagnostic_snapshot_hash']);
    if (typeof data.diagnostic_snapshot_hash !== 'string' || !/^[a-f0-9]{64}$/.test(data.diagnostic_snapshot_hash)) {
      throw fail('INVALID_BODY', 400);
    }
    const state = store.readState();
    if (!state.key || !state.enabled || !store.isEffectivelyValidated(state)) throw fail('KEEPER_AI_DISABLED', 400);
    const inputLimit = selectedInputLimit(state);
    thinking(state);

    let currentRegistryVersion = null;
    if (typeof readTroubleshooterInputs?.getRegistryVersion === 'function') {
      currentRegistryVersion = readTroubleshooterInputs.getRegistryVersion();
    }
    const snapshot = resolveCachedSnapshot(data.diagnostic_snapshot_hash, initial, currentRegistryVersion);
    if (!snapshot) throw fail('SNAPSHOT_MISMATCH', 409);
    if (!snapshot.ai_eligible || snapshot.unmatched_count > 0 || !snapshot.matched_runbooks.length) {
      throw fail('NO_MATCHING_RUNBOOK', 409);
    }

    const projection = buildTroubleshooterProjection({
      snapshot,
      model: { id: state.model, name: state.model_name },
      provider,
      crypto
    });
    if (params.signal?.aborted) throw fail('REQUEST_ABORTED', 409);

    const created = contexts.createContext({
      workspaceKey: path.resolve(notesDir),
      accountId: initial.userId,
      snapshotId: projection.diagnosticSnapshotHash,
      restoreEpoch: operations.epoch(),
      keyRevision: state.key_revision,
      model: state.model,
      manifest: projection.manifest,
      evidenceMap: projection.evidenceMap,
      projectionText: projection.projectionText
    });

    const extraBytes = [...projection.evidenceMap.values()].reduce((sum, item) => sum +
      JSON.stringify({ inventory: item.inventory, identities: [...item.identities], source_view: item.source_view }).length * 2, 0);
    contexts.assertCanAppendHistory(created.context, [], extraBytes);

    for (const [id, item] of projection.evidenceMap) {
      Object.assign(created.context.evidence_map.get(id), structuredClone({
        inventory: item.inventory,
        identities: item.identities,
        source_view: item.source_view,
        scope_id: item.scope_id,
        subsystem: item.subsystem
      }));
    }
    Object.assign(created.context, {
      config_epoch: state.config_epoch,
      account_role: initial.role,
      diagnostic_snapshot_hash: projection.diagnosticSnapshotHash,
      prepared_projection_hash: projection.preparedProjectionHash,
      runbook_catalog_version: snapshot.runbook_catalog_version,
      allowed_runbook_ids: new Set(projection.allowedRunbookIds),
      allowed_step_ids: new Set(projection.allowedStepIds),
      allowed_symptom_codes: new Set(projection.allowedSymptomCodes),
      known_display_names: new Set(projection.knownDisplayNames),
      generated: false
    });
    created.context.bytes += extraBytes;

    return {
      session_id: created.reviewId,
      diagnostic_snapshot_hash: projection.diagnosticSnapshotHash,
      prepared_projection_hash: projection.preparedProjectionHash,
      idle_expires_at: new Date(clock() + LIMITS.IDLE_MINUTES * 60 * 1000).toISOString(),
      expires_at: created.expiresAt,
      manifest: projection.manifest,
      limits: {
        input_tokens: inputLimit,
        output_tokens: LIMITS.OUTPUT_TOKENS,
        ...(isHostedProvider(provider) ? { request_bytes: HOSTED_REQUEST_BYTES } : {}),
        idle_minutes: LIMITS.IDLE_MINUTES,
        lifetime_minutes: LIMITS.LIFETIME_MINUTES
      }
    };
  }

  async function executeExplain({ req, params, data, initial, context, state }) {
    const schema = buildTroubleshooterJsonSchema({
      evidenceIds: [...context.evidence_map.keys()],
      stepIds: [...context.allowed_step_ids],
      runbookIds: [...context.allowed_runbook_ids],
      symptomCodes: [...context.allowed_symptom_codes]
    });
    const contents = [{ role: 'user', parts: [{ text: context.projection_text }] }];
    const live = () => { contextFor(req, data.session_id, { refresh: false }); assertExperimental(); };
    return operations.run(req, {
      owner: false,
      initial,
      snapshot: {
        key: state.key, key_revision: state.key_revision, model: state.model,
        config_epoch: state.config_epoch, restore_epoch: context.restore_epoch
      },
      signal: params.signal
    }, async op => {
      live();
      const options = {
        key: state.key, model: state.model, contents,
        systemInstruction: { parts: [{ text: TROUBLESHOOTER_SYSTEM_INSTRUCTION }] },
        schema, connection: state.connection, thinkingConfig: thinking(state),
        beforeRequest: () => { live(); op.beforeRequest(); }, signal: params.signal
      };
      const inputLimit = selectedInputLimit(state);
      if (isHostedProvider(provider)) options.inputTokenLimit = inputLimit;
      else {
        const count = await client.countTokens(options);
        op.live();
        if (!Number.isSafeInteger(count.totalTokens) || count.totalTokens <= 0 || count.totalTokens > inputLimit) {
          throw fail('INPUT_TOKEN_LIMIT_EXCEEDED', 400);
        }
      }
      live(); op.live(); op.phase = 'generation';
      let result;
      try { result = await client.generateContent(options); }
      catch (error) {
        if (isHostedProvider(provider) && error?.code === 'INPUT_TOKEN_LIMIT_EXCEEDED') error.status = 400;
        throw error;
      }
      op.record(result.usageMetadata); op.live(); contextFor(req, data.session_id, { refresh: false });
      if (!result.usageMetadata) throw fail('INVALID_RESPONSE', 502);
      if (result.usageMetadata.promptTokenCount > inputLimit) throw fail('INPUT_TOKEN_LIMIT_EXCEEDED', 400);
      const response = validateTroubleshooterResponse(result.parsedJson, {
        validEvidenceIds: new Set(context.evidence_map.keys()),
        allowedStepIds: context.allowed_step_ids,
        allowedRunbookIds: context.allowed_runbook_ids,
        allowedSymptomCodes: context.allowed_symptom_codes,
        evidenceMap: context.evidence_map,
        knownDisplayNames: context.known_display_names
      });
      return { response, usageMetadata: result.usageMetadata, modelVersion: result.modelVersion };
    });
  }

  async function explainTroubleshooter(params) {
    const req = getRequest(params);
    assertExperimental();
    const data = strictBody(params, ['session_id', 'consent']);
    if (!validId(data.session_id)) throw fail('INVALID_BODY', 400);
    if (data.consent !== true) throw fail('CONSENT_REQUIRED', 400);
    const { initial, context, state } = contextFor(req, data.session_id, { refresh: false });
    if (context.in_flight) throw fail('CONCURRENT_TURN', 409);
    if (context.generated === true) throw fail('CONTEXT_INVALIDATED', 409);
    context.in_flight = true;
    try {
      const result = await executeExplain({ req, params, data, initial, context, state });
      contextFor(req, data.session_id, { refresh: true });
      const citedIds = new Set([
        ...result.response.approved_source_views,
        ...result.response.ordered_steps.flatMap(step => step.evidence_ids),
        ...result.response.cross_subsystem_notes.flatMap(note => note.evidence_ids)
      ]);
      const source_views = Object.fromEntries([...citedIds].map(id => [id, structuredClone(context.evidence_map.get(id).source_view)]));
      context.generated = true;
      return {
        session_id: context.review_id,
        diagnostic_snapshot_hash: context.diagnostic_snapshot_hash,
        prepared_projection_hash: context.prepared_projection_hash,
        idle_expires_at: new Date(clock() + LIMITS.IDLE_MINUTES * 60 * 1000).toISOString(),
        response: result.response,
        source_views,
        provenance: {
          provider: canonicalProviderName(provider),
          model: context.model,
          model_version: result.modelVersion || null,
          execution: 'provider',
          generated_at: new Date(clock()).toISOString(),
          prompt_version: TROUBLESHOOTER_PROMPT_VERSION,
          schema_version: TROUBLESHOOTER_SCHEMA_VERSION,
          runbook_catalog_version: context.runbook_catalog_version,
          diagnostic_snapshot_hash: context.diagnostic_snapshot_hash,
          prepared_projection_hash: context.prepared_projection_hash
        },
        usage: {
          prompt_tokens: result.usageMetadata.promptTokenCount,
          output_tokens: result.usageMetadata.candidatesTokenCount,
          thinking_tokens: result.usageMetadata.thoughtsTokenCount ?? 0,
          total_tokens: result.usageMetadata.totalTokenCount
        }
      };
    } finally { context.in_flight = false; }
  }

  function getTroubleshooterEvidence(params) {
    const req = getRequest(params);
    assertExperimental();
    const data = strictBody(params, ['session_id', 'fact_id']);
    if (!validId(data.session_id) || !validId(data.fact_id)) throw fail('INVALID_BODY', 400);
    const { context } = contextFor(req, data.session_id);
    const item = context.evidence_map.get(data.fact_id);
    if (!item) throw fail('EVIDENCE_NOT_FOUND', 404);
    return {
      id: item.id,
      label: item.label,
      section: item.section,
      subsystem: item.subsystem,
      value: structuredClone(item.value),
      source_view: structuredClone(item.source_view),
      session_id: context.review_id,
      diagnostic_snapshot_hash: context.diagnostic_snapshot_hash,
      prepared_projection_hash: context.prepared_projection_hash,
      idle_expires_at: new Date(clock() + LIMITS.IDLE_MINUTES * 60 * 1000).toISOString()
    };
  }

  function closeTroubleshooter(params) {
    const req = getRequest(params);
    const initial = auth.assertKeeperAuthority(req);
    const data = strictBody(params, ['session_id']);
    if (!validId(data.session_id)) throw fail('INVALID_BODY', 400);
    const existing = contexts.getContext(data.session_id, { refresh: false });
    if (existing && (existing.account_id !== initial.userId || existing.account_role !== initial.role ||
        existing.workspace_key !== path.resolve(notesDir))) throw fail('FORBIDDEN', 403);
    contexts.deleteContext(data.session_id);
    return { success: true };
  }

  return {
    inspectTroubleshooter,
    prepareTroubleshooter,
    explainTroubleshooter,
    getTroubleshooterEvidence,
    closeTroubleshooter,
    revokeAll: () => { contexts.revokeAll(); snapshotsByHash.clear(); }
  };
}

module.exports = { createTroubleshooterRuntime, TROUBLESHOOTER_SYSTEM_INSTRUCTION };
