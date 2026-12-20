'use strict';

const { createWeeklyConsentStore } = require('./weekly-consent-store');
const { createSavedReviewsStore } = require('./saved-reviews');
const { createWeeklyEnrichmentStore } = require('./weekly-enrichment-store');
const { createWeeklyEnrichmentRuntime } = require('./weekly-enrichment');

const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });

function requireRequest(params) {
  if (!params?.req) throw fail('AUTH_REQUIRED', 401);
  return params.req;
}

function readAllowedBody(params, allowed) {
  const data = params?.body ?? params?.req?.body ?? {};
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.keys(data).some(key => !allowed.includes(key))) throw fail('INVALID_BODY', 400);
  return data;
}

function resolveScopeInfo(scope) {
  const terrarium = scope.tPaths?.terrarium;
  const kind = scope.kind || (terrarium?.role === 'reference' ? 'reference' : 'enclosure');
  const name = scope.name || terrarium?.name || scope.canonicalTerrariumId;
  return { id: scope.canonicalTerrariumId, kind, name };
}

function createKeeperWeeklyApi({
  notesDir,
  fs,
  path,
  crypto,
  clock,
  resolveDay,
  auth,
  diagnosticService,
  reportRestoreFence,
  localAuthEnabled = () => true,
  isExperimentalEnabled = () => false,
  getProviderRuntime,
  executeScheduledTurn,
  listScopes = () => [],
  pathsForScope = () => null,
  resolveScope = () => null,
  listWeeklyRevisions = () => [],
  getDeterministicFailure = () => null,
  timezone = 'Etc/UTC',
  logger = console
}) {
  const consentStore = createWeeklyConsentStore({ notesDir, fs, path, crypto, clock });
  const savedReviewsStore = createSavedReviewsStore({ notesDir, fs, path, crypto, nowMs: clock });
  const enrichmentStore = createWeeklyEnrichmentStore({ notesDir, fs, path, crypto, nowMs: clock });
  const runtime = createWeeklyEnrichmentRuntime({
    consentStore,
    enrichmentStore,
    savedReviewsStore,
    diagnosticService,
    reportRestoreFence,
    localAuthEnabled,
    isExperimentalEnabled,
    getProviderRuntime,
    executeScheduledTurn,
    listScopes,
    pathsForScope,
    resolveScope,
    listWeeklyRevisions,
    getDeterministicFailure,
    timezone,
    resolveDay,
    clock,
    crypto,
    logger
  });

  function assertScope(params, ownerOnly = false) {
    const req = requireRequest(params);
    const actor = ownerOnly ? auth.assertOwnerAuthority(req) : auth.assertKeeperAuthority(req);
    const matched = auth.assertScopeMatch(req);
    return { req, actor, scope: resolveScopeInfo(matched), matched };
  }

  function getWeeklySummary(params) {
    const req = requireRequest(params);
    auth.assertKeeperAuthority(req);
    return runtime.getWeeklySummary();
  }

  function getWeeklyScope(params) {
    const { scope } = assertScope(params, false);
    return runtime.getScopeState(scope);
  }

  function updateWeeklyScope(params) {
    const { actor, scope } = assertScope(params, true);
    const data = readAllowedBody(params, [
      'enabled', 'include_notes', 'confirm_enrichment', 'confirm_notes',
      'expected_provider', 'expected_connection', 'expected_consent_revision',
      'expected_scope_kind', 'expected_provider_config_epoch', 'settle_consent_revision'
    ]);
    if (Object.hasOwn(data, 'settle_consent_revision')) {
      readAllowedBody(params, ['settle_consent_revision', 'expected_scope_kind']);
      consentStore.settlePendingChange(scope, data.expected_scope_kind, data.settle_consent_revision);
      return { ...runtime.getScopeState(scope), settled_consent_revision: data.settle_consent_revision, enrichment_triggered: false };
    }
    const providerRt = getProviderRuntime();
    const activeProvider = providerRt?.activeProvider || null;
    const providerState = providerRt ? providerRt.store.readState() : null;
    const activeConnection = activeProvider === 'azure_foundry' ? (providerState?.connection ?? null) : null;
    const enabling = data.enabled === true || data.include_notes === true;
    if (enabling && isExperimentalEnabled() !== true) throw fail('KEEPER_AI_DISABLED', 403);
    if (enabling && (!activeProvider || !providerState?.key)) throw fail('KEEPER_AI_UNCONFIGURED', 400);
    const updated = consentStore.updateScopePolicy({
      scope,
      activeProvider,
      activeConnection,
      providerConfigEpoch: enabling ? (providerState?.config_epoch ?? 0) : undefined,
      actorId: actor.userId,
      enabled: data.enabled,
      include_notes: data.include_notes,
      confirm_enrichment: data.confirm_enrichment === true,
      confirm_notes: data.confirm_notes === true,
      expected_provider: data.expected_provider,
      expected_connection: data.expected_connection,
      expected_consent_revision: data.expected_consent_revision,
      expected_scope_kind: data.expected_scope_kind,
      expected_provider_config_epoch: data.expected_provider_config_epoch
    });
    const shouldTrigger = Boolean(enabling && updated.effective_enabled);
    if (shouldTrigger) runtime.triggerAsyncSweep();
    return { ...runtime.getScopeState(scope), enrichment_triggered: shouldTrigger };
  }

  function readWeeklyEnrichment(params) {
    const { scope } = assertScope(params, false);
    const record = enrichmentStore.readEnrichment({ scope, revisionId: params.revisionId });
    if (!record) throw fail('WEEKLY_ENRICHMENT_NOT_FOUND', 404);
    return record;
  }

  function readWeeklyEnrichmentEvidence(params) {
    const { scope } = assertScope(params, false);
    return enrichmentStore.readEnrichmentEvidence({
      scope, revisionId: params.revisionId, evidenceId: params.evidenceId
    });
  }

  async function retryWeeklyEnrichment(params) {
    const { req, actor, scope, matched } = assertScope(params, false);
    const data = readAllowedBody(params, ['revision_id', 'consent', 'expected_consent_revision']);
    if (data.consent !== true) throw fail('CONSENT_REQUIRED', 400);
    if (typeof data.revision_id !== 'string' || !data.revision_id.trim()) throw fail('REPORT_WEEKLY_INVALID', 400);
    if (!Number.isSafeInteger(data.expected_consent_revision) || data.expected_consent_revision < 0) {
      throw fail('CONSENT_INVALID', 400);
    }
    const verifyRequester = () => {
      try {
        const current = auth.assertKeeperAuthority(req);
        if (current.userId !== actor.userId || current.role !== actor.role) throw fail('STATE_MUTATION_CONFLICT', 409);
        const currentScope = auth.assertScopeMatch(req, scope.id);
        if (currentScope.workspaceKey !== matched.workspaceKey ||
            currentScope.canonicalTerrariumId !== scope.id) throw fail('STATE_MUTATION_CONFLICT', 409);
      } catch (error) {
        if (error && typeof error === 'object') error._requesterRevoked = true;
        throw error;
      }
    };
    return runtime.retryScopeEnrichment({
      scope, revisionId: data.revision_id.trim(),
      expectedConsentRevision: data.expected_consent_revision,
      verifyRequester, signal: params.signal
    });
  }

  function listSavedReviews(params) {
    const { scope } = assertScope(params, false);
    return savedReviewsStore.listSavedReviews({ scope });
  }

  function readSavedReview(params) {
    const { scope } = assertScope(params, false);
    return savedReviewsStore.readSavedReview({ scope, saveId: params.saveId });
  }

  function readSavedReviewEvidence(params) {
    const { scope } = assertScope(params, false);
    return savedReviewsStore.readSavedReviewEvidence({
      scope, saveId: params.saveId, evidenceId: params.evidenceId
    });
  }

  function markProviderChanged(nextProvider, nextConnection = null) {
    consentStore.markProviderChanged(nextProvider, nextConnection);
  }

  function revokeScopeConsent(scopeId, info) {
    consentStore.revokeScope(scopeId, info);
  }

  return {
    savedReviewsStore,
    consentStore,
    enrichmentStore,
    runtime,
    getWeeklySummary,
    getWeeklyScope,
    updateWeeklyScope,
    readWeeklyEnrichment,
    readWeeklyEnrichmentEvidence,
    retryWeeklyEnrichment,
    listSavedReviews,
    readSavedReview,
    readSavedReviewEvidence,
    markProviderChanged,
    revokeScopeConsent,
    startWeeklySchedule: lifecycle => runtime.startSchedule(lifecycle),
    notifyWeeklyPublished: () => runtime.notifyWeeklyPublished(),
    notifyAllowanceChanged: () => runtime.notifyAllowanceChanged()
  };
}

module.exports = { createKeeperWeeklyApi };
