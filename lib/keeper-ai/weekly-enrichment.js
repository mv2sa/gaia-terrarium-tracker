'use strict';

const nodeCrypto = require('crypto');
const { LIMITS, PROMPT_VERSION, SCHEMA_VERSION } = require('./constants');
const { RETENTION_MS } = require('./artifact-io');
const { SAFE_JOB_ERROR_CODES, validateClosedManifest } = require('./artifact-schema');
const { isHostedProvider } = require('./hosted-provider-policy');
const { buildResponseJsonSchema } = require('./response-schema');
const { serializeRejection } = require('./rejection');
const { WEEKLY_SYNTHESIS_QUESTION, classifyProviderError } = require('./evidence-turn');
const { latestDueSaturday, weeklyRevision } = require('../weekly-report-periods');

const PROVIDER_NAMES = Object.freeze({
  google: 'Google',
  openai: 'OpenAI',
  azure_foundry: 'Azure AI Foundry',
  opencode_zen: 'OpenCode Zen',
  openrouter: 'OpenRouter'
});

function publicJobDto(job, badge) {
  if (!job) return null;
  return {
    status: job.status,
    badge,
    revision_id: job.revision_id,
    saturday: job.saturday,
    notes_included: job.notes_included,
    provider: job.provider,
    model: job.model,
    error_code: job.error_code,
    rejection: job.rejection,
    updated_at: job.updated_at
  };
}

function combineSignals(primary, secondary) {
  if (primary && secondary) return AbortSignal.any([primary, secondary]);
  return primary || secondary || undefined;
}

const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });
const safeJobCode = error => (typeof error?.code === 'string' && SAFE_JOB_ERROR_CODES.has(error.code)
  ? error.code : 'WEEKLY_ENRICHMENT_FAILED');

function nextDayRolloverDelayMs(nowMs, resolveDay) {
  const startDay = resolveDay(new Date(nowMs));
  const hourMs = 3600000;
  let low = nowMs;
  let high = nowMs;
  for (let i = 1; i <= 36; i++) {
    const candidate = nowMs + i * hourMs;
    if (resolveDay(new Date(candidate)) > startDay) {
      high = candidate;
      low = candidate - hourMs;
      break;
    }
  }
  if (high === nowMs) return 24 * hourMs + 2000;
  while (high - low > 1000) {
    const mid = Math.floor((low + high) / 2);
    if (resolveDay(new Date(mid)) > startDay) high = mid;
    else low = mid;
  }
  return Math.max(2000, high - nowMs + 2000);
}

const retryableJob = job => ['failed_manual_retry', 'save_uncertain'].includes(job?.status);

function badgeForState({ job, policy, experimentalEnabled, providerReady, deterministicFailedWeek }) {
  if (retryableJob(job)) return 'needs_review';
  if (deterministicFailedWeek) return 'needs_review';
  if (!policy?.enabled) return null;
  if (policy.needs_reconfirm || !experimentalEnabled || !providerReady) return 'paused';
  if (job && (job.status === 'waiting_daily_cap' || job.status === 'waiting_capacity')) return 'waiting_allowance';
  if (job && job.status === 'paused_reconfirm') return 'paused';
  return null;
}

function checkpointMatchesState(checkpoint, { provider, state, inputLimit }) {
  return Boolean(checkpoint && checkpoint.provider === provider && checkpoint.model === state.model &&
    checkpoint.key_revision === state.key_revision && checkpoint.config_epoch === state.config_epoch &&
    checkpoint.prompt_version === PROMPT_VERSION && checkpoint.schema_version === SCHEMA_VERSION &&
    Number.isSafeInteger(checkpoint.total_tokens) && checkpoint.total_tokens > 0 &&
    Number.isSafeInteger(inputLimit) && checkpoint.total_tokens <= inputLimit);
}

function createWeeklyEnrichmentRuntime({
  consentStore,
  enrichmentStore,
  savedReviewsStore,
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
  resolveDay = date => new Date(date).toISOString().slice(0, 10),
  clock = () => Date.now(),
  crypto = nodeCrypto,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  logger = console
}) {
  const inFlightScopes = new Set();
  const inFlightMeta = new Map();
  let activeSweep = null;
  let rerunRequested = false;
  let wakeupTimer = null;
  let wakeupTargetMs = null;
  let lifecycleRef = null;
  let stopped = false;
  let shutdownController = null;

  const isStopped = () => stopped || (lifecycleRef !== null && !lifecycleRef.isAccepting());

  function clearWakeup() {
    if (wakeupTimer) { clearTimeoutFn(wakeupTimer); wakeupTimer = null; wakeupTargetMs = null; }
  }

  function stop() {
    stopped = true;
    clearWakeup();
    shutdownController?.abort();
    shutdownController = null;
    lifecycleRef = null;
  }

  function scheduleWakeup(delayMs) {
    if (isStopped() || !lifecycleRef) return;
    const bounded = Math.max(1000, Math.min(delayMs, 36 * 3600000));
    const target = clock() + bounded;
    if (wakeupTimer && wakeupTargetMs !== null && wakeupTargetMs <= target) return;
    clearWakeup();
    wakeupTargetMs = target;
    wakeupTimer = setTimeoutFn(() => {
      wakeupTimer = null; wakeupTargetMs = null;
      if (!isStopped() && lifecycleRef?.isAccepting()) void lifecycleRef.run('weekly-ai-enrichment', () => sweep());
    }, bounded);
    wakeupTimer.unref?.();
  }

  function providerSnapshot() {
    const rt = getProviderRuntime();
    if (!rt) return { activeProvider: null, activeConnection: null, state: null, ready: false, inputLimit: null, store: null };
    const state = rt.store.readState();
    const inputLimit = rt.store.selectedInputTokenLimit(state);
    const ready = Boolean(rt.activeProvider && state.key && state.enabled &&
      rt.store.isEffectivelyValidated(state) && Number.isSafeInteger(inputLimit) && inputLimit > 0);
    return {
      activeProvider: rt.activeProvider,
      activeConnection: rt.activeProvider === 'azure_foundry' ? state.connection : null,
      state, ready, inputLimit, store: rt.store
    };
  }

  function buildJob(scope, revision, fields) {
    return {
      version: 1,
      contract_version: 'keeper-weekly-job-v1',
      scope: { id: scope.id, kind: scope.kind },
      revision_id: revision.id,
      saturday: revision.saturday,
      status: fields.status,
      notes_included: Boolean(fields.notes_included),
      provider: fields.provider ?? null,
      model: fields.model ?? null,
      count_checkpoint: fields.count_checkpoint ?? null,
      error_code: fields.error_code ?? null,
      rejection: fields.rejection ?? null,
      updated_at: new Date(clock()).toISOString(),
      restore_epoch: reportRestoreFence?.epoch?.() ?? 0,
      consent_revision: fields.consent_revision ?? 0,
      provider_config_epoch: fields.provider_config_epoch ?? 0
    };
  }

  function verifyStandingAuthority({ scope, expectedConsentRevision, expectedIncludeNotes, expectedProvider, startEpoch,
    manual = false, verifyRequester = null }) {
    if (!manual && isStopped()) throw fail('REQUEST_ABORTED', 499);
    if (typeof verifyRequester === 'function') verifyRequester();
    if (localAuthEnabled() !== true) throw fail('AUTH_REQUIRED', 401);
    if (reportRestoreFence?.isBlocked?.() || (reportRestoreFence?.epoch?.() ?? 0) !== startEpoch) {
      throw fail('REPORT_RESTORE_BLOCKED', 503);
    }
    if (isExperimentalEnabled() !== true) throw fail('KEEPER_AI_DISABLED', 403);
    const paths = pathsForScope(scope.id);
    if (!paths || paths.demo === true) throw fail('REPORT_SCOPE_UNAVAILABLE', 404);
    const currentScope = resolveScope(paths, scope.id);
    if (!currentScope || currentScope.id !== scope.id || currentScope.kind !== scope.kind) {
      throw fail('REPORT_SCOPE_UNAVAILABLE', 404);
    }
    const snap = providerSnapshot();
    if (!snap.ready || snap.activeProvider !== expectedProvider) throw fail('KEEPER_AI_DISABLED', 409);
    const policy = consentStore.evaluateScope({
      scope: currentScope, activeProvider: snap.activeProvider, activeConnection: snap.activeConnection
    });
    if (!policy.effective_enabled || policy.consent_revision !== expectedConsentRevision ||
        policy.effective_include_notes !== expectedIncludeNotes) {
      throw fail('CONSENT_REQUIRED', 409);
    }
    return { snap, policy, paths, currentScope };
  }

  function reconcileExistingSidecar(scope, revision, existingJob) {
    const sidecar = enrichmentStore.readEnrichment({ scope, revisionId: revision.id });
    if (!sidecar) return null;
    if (existingJob && existingJob.revision_id === revision.id && existingJob.status !== 'completed') {
      enrichmentStore.writeJob({ scope, job: buildJob(scope, revision, {
        status: 'completed', notes_included: sidecar.notes_included, provider: existingJob.provider,
        model: sidecar.provenance.model, consent_revision: existingJob.consent_revision,
        provider_config_epoch: existingJob.provider_config_epoch
      }) });
    }
    return sidecar;
  }

  function recordInterruptedJob(scope, revision, job) {
    return enrichmentStore.writeJob({ scope, job: buildJob(scope, revision, {
      status: 'failed_manual_retry', notes_included: job.notes_included, provider: job.provider,
      model: job.model, error_code: 'INTERRUPTED_IN_FLIGHT', rejection: null,
      consent_revision: job.consent_revision, provider_config_epoch: job.provider_config_epoch
    }) });
  }

  function buildSidecarRecord({ scope, revision, projection, includeNotes, turnResult, provider, model }) {
    const generatedAt = new Date(clock()).toISOString();
    const expiresAt = new Date(Date.parse(revision.saved_at) + RETENTION_MS).toISOString();
    const usage = turnResult.usageMetadata || {};
    return {
      contract_version: 'keeper-weekly-enrichment-v1',
      scope: { id: scope.id, kind: scope.kind, name: scope.name || projection.manifest.scope_name || scope.id },
      revision_id: revision.id,
      saturday: revision.saturday,
      report_saved_at: revision.saved_at,
      generated_at: generatedAt,
      expires_at: expiresAt,
      snapshot_id: projection.snapshotId,
      question: WEEKLY_SYNTHESIS_QUESTION,
      notes_included: includeNotes,
      manifest: { ...projection.manifest, provider },
      response: turnResult.response,
      provenance: {
        provider: PROVIDER_NAMES[provider] || provider,
        model,
        model_version: turnResult.modelVersion ?? null,
        execution: 'provider',
        generated_at: generatedAt,
        prompt_version: PROMPT_VERSION,
        schema_version: SCHEMA_VERSION,
        snapshot_id: projection.snapshotId
      },
      usage: {
        prompt_tokens: usage.promptTokenCount ?? 0,
        output_tokens: usage.candidatesTokenCount ?? 0,
        thinking_tokens: usage.thoughtsTokenCount ?? 0,
        total_tokens: usage.totalTokenCount ?? 0
      },
      cited_evidence: turnResult.citedEvidence
    };
  }

  function persistOutcomeAfterError({ scope, revision, policy, snap, existingCheckpoint, error }) {
    const kind = classifyProviderError(error);
    if (kind === 'waiting_daily_cap') {
      const saved = enrichmentStore.writeJob({ scope, job: buildJob(scope, revision, {
        status: 'waiting_daily_cap', notes_included: policy.effective_include_notes,
        provider: snap.activeProvider, model: snap.state?.model ?? null,
        count_checkpoint: existingCheckpoint, consent_revision: policy.consent_revision,
        provider_config_epoch: snap.state?.config_epoch ?? 0
      }) });
      scheduleWakeup(nextDayRolloverDelayMs(clock(), resolveDay));
      return { status: 'waiting_daily_cap', job: saved };
    }
    if (kind === 'waiting_capacity') {
      const saved = enrichmentStore.writeJob({ scope, job: buildJob(scope, revision, {
        status: 'waiting_capacity', notes_included: policy.effective_include_notes,
        provider: snap.activeProvider, model: snap.state?.model ?? null,
        count_checkpoint: existingCheckpoint, consent_revision: policy.consent_revision,
        provider_config_epoch: snap.state?.config_epoch ?? 0
      }) });
      const delayMs = Number.isFinite(error?.retryAfter) && error.retryAfter > 0
        ? error.retryAfter * 1000 + 1000 : LIMITS.COOLDOWN_MS + 1000;
      scheduleWakeup(delayMs);
      return { status: 'waiting_capacity', job: saved };
    }
    const saved = enrichmentStore.writeJob({ scope, job: buildJob(scope, revision, {
      status: 'failed_manual_retry', notes_included: policy.effective_include_notes,
      provider: snap.activeProvider, model: snap.state?.model ?? null,
      count_checkpoint: null, error_code: safeJobCode(error), rejection: serializeRejection(error),
      consent_revision: policy.consent_revision, provider_config_epoch: snap.state?.config_epoch ?? 0
    }) });
    return { status: 'failed_manual_retry', job: saved };
  }

  function publishEnrichmentOutcome({ scope, revision, projection, includeNotes, turnResult, policy, snap, manual }) {
    const sidecar = buildSidecarRecord({
      scope, revision, projection, includeNotes, turnResult, provider: snap.activeProvider, model: snap.state.model
    });
    let published;
    try {
      published = enrichmentStore.publishEnrichment({ scope, revisionId: revision.id, record: sidecar });
    } catch (pubError) {
      if (pubError.code === 'ARTIFACT_EXISTS') {
        published = enrichmentStore.readEnrichment({ scope, revisionId: revision.id });
      } else {
        const uncertain = pubError.code === 'ARTIFACT_SAVE_UNCERTAIN';
        const job = enrichmentStore.writeJob({ scope, job: buildJob(scope, revision, {
          status: uncertain ? 'save_uncertain' : 'failed_manual_retry',
          notes_included: includeNotes, provider: snap.activeProvider, model: snap.state.model,
          error_code: uncertain ? 'ARTIFACT_SAVE_UNCERTAIN' : safeJobCode(pubError),
          consent_revision: policy.consent_revision, provider_config_epoch: snap.state.config_epoch
        }) });
        if (manual) { pubError._jobPersisted = true; throw pubError; }
        return { status: job.status, job };
      }
    }
    const completedJob = enrichmentStore.writeJob({ scope, job: buildJob(scope, revision, {
      status: 'completed', notes_included: includeNotes, provider: snap.activeProvider,
      model: snap.state.model, consent_revision: policy.consent_revision,
      provider_config_epoch: snap.state.config_epoch
    }) });
    return { status: 'completed', enrichment: published, job: completedJob };
  }

  function settleEnrichmentError({ scope, revision, policy, snap, existingJob, includeNotes,
    prevCheckpoint, currentCheckpoint, inFlightPhase, manual, error }) {
    if (error?._jobPersisted) throw error;
    if (inFlightPhase !== null) {
      const authorityChanged = ['KEEPER_AI_DISABLED', 'CONSENT_REQUIRED', 'AUTH_REQUIRED'].includes(error?.code) || error?._requesterRevoked;
      const errorCode = authorityChanged ? 'WEEKLY_AUTHORITY_CHANGED_IN_FLIGHT'
        : error?.code === 'REQUEST_ABORTED' ? 'INTERRUPTED_IN_FLIGHT' : safeJobCode(error);
      const failedJob = enrichmentStore.writeJob({ scope, job: buildJob(scope, revision, {
        status: 'failed_manual_retry', notes_included: includeNotes, provider: snap.activeProvider,
        model: snap.state?.model ?? null, count_checkpoint: null,
        error_code: errorCode, rejection: serializeRejection(error),
        consent_revision: policy.consent_revision, provider_config_epoch: snap.state?.config_epoch ?? 0
      }) });
      if (manual) throw error;
      return { status: 'failed_manual_retry', job: failedJob };
    }
    if (manual && error?._requesterRevoked) throw error;
    if (manual && ['waiting_daily_cap', 'waiting_capacity'].includes(classifyProviderError(error))) {
      if (currentCheckpoint && currentCheckpoint !== prevCheckpoint) {
        enrichmentStore.writeJob({ scope, job: buildJob(scope, revision, {
          status: existingJob?.status || 'failed_manual_retry', notes_included: includeNotes,
          provider: snap.activeProvider, model: snap.state?.model ?? null, count_checkpoint: currentCheckpoint,
          error_code: existingJob?.error_code ?? 'WEEKLY_ENRICHMENT_FAILED',
          consent_revision: policy.consent_revision, provider_config_epoch: snap.state?.config_epoch ?? 0
        }) });
      }
      throw error;
    }
    if (!manual && error?.code === 'REQUEST_ABORTED' && isStopped()) return null;
    if (['KEEPER_AI_DISABLED', 'CONSENT_REQUIRED', 'AUTH_REQUIRED'].includes(error?.code)) {
      if (manual) throw error;
      const pausedJob = enrichmentStore.writeJob({ scope, job: buildJob(scope, revision, {
        status: 'paused_reconfirm', notes_included: includeNotes, provider: snap.activeProvider,
        model: snap.state?.model ?? null, count_checkpoint: currentCheckpoint,
        consent_revision: policy.consent_revision, provider_config_epoch: snap.state?.config_epoch ?? 0
      }) });
      return { status: 'paused_reconfirm', job: pausedJob };
    }
    const outcome = persistOutcomeAfterError({
      scope, revision, policy, snap, existingCheckpoint: currentCheckpoint, error
    });
    if (manual && outcome.status === 'failed_manual_retry') throw error;
    return outcome;
  }

  async function executeEnrichment({ scope, paths, revision, policy, snap, existingJob, manual = false,
    verifyRequester = null, signal }) {
    const startEpoch = reportRestoreFence?.epoch?.() ?? 0;
    const includeNotes = policy.effective_include_notes;
    const effectiveSignal = combineSignals(signal, manual ? null : shutdownController?.signal);
    const prevCheckpoint = existingJob?.revision_id === revision.id &&
      checkpointMatchesState(existingJob.count_checkpoint, { provider: snap.activeProvider, state: snap.state, inputLimit: snap.inputLimit })
      ? existingJob.count_checkpoint : null;
    const remaining = Math.max(0, snap.state.daily_limit - snap.state.usage.calls);
    const callsNeeded = prevCheckpoint ? 1 : (!isHostedProvider(snap.activeProvider) && snap.state.daily_limit >= 2 ? 2 : 1);
    if (remaining < callsNeeded) {
      const capError = fail('DAILY_LIMIT_EXCEEDED', 429);
      if (manual) throw capError;
      return persistOutcomeAfterError({ scope, revision, policy, snap, existingCheckpoint: prevCheckpoint, error: capError });
    }
    let currentCheckpoint = prevCheckpoint, inFlightPhase = null, savedProjection;
    try {
      if (typeof verifyRequester === 'function') verifyRequester();
      savedProjection = await diagnosticService.getWeeklyReportProjection(paths, scope.id, revision.id, {
        includeNotes, model: { id: snap.state.model, name: snap.state.model_name }, signal: effectiveSignal
      });
      if (!savedProjection || savedProjection.status !== 'saved' || !savedProjection.projection) {
        throw fail('REPORT_LATEST_UNAVAILABLE', 503);
      }
      const projection = savedProjection.projection;
      validateClosedManifest({ ...projection.manifest, provider: snap.activeProvider }, projection.snapshotId, 'WEEKLY_ENRICHMENT_CORRUPT');
      const authParams = {
        scope, expectedConsentRevision: policy.consent_revision, expectedIncludeNotes: includeNotes,
        expectedProvider: snap.activeProvider, startEpoch, manual, verifyRequester
      };
      verifyStandingAuthority(authParams);
      const contents = [{ role: 'user', parts: [{ text: `${projection.projectionText}\nQuestion: ${WEEKLY_SYNTHESIS_QUESTION}` }] }];
      const schema = buildResponseJsonSchema([...projection.evidenceMap.keys()]);
      const turnResult = await executeScheduledTurn({
        provider: snap.activeProvider,
        verifyAuthority: () => verifyStandingAuthority(authParams),
        snapshot: { key: snap.state.key, key_revision: snap.state.key_revision, model: snap.state.model,
          config_epoch: snap.state.config_epoch, restore_epoch: startEpoch },
        contents, schema, question: WEEKLY_SYNTHESIS_QUESTION, evidenceMap: projection.evidenceMap,
        countCheckpoint: currentCheckpoint, signal: effectiveSignal,
        onBeforeDispatch: ({ phase, reverted, dispatched }) => {
          inFlightMeta.set(scope.id, { saturday: revision.saturday, stage: phase === 'generation' ? 'generating' : 'counting' });
          if (dispatched) { inFlightPhase = phase; return; }
          if (reverted) inFlightPhase = null;
          const revertedStatus = manual ? (existingJob?.status || 'failed_manual_retry') : 'waiting_daily_cap';
          enrichmentStore.writeJob({ scope, job: buildJob(scope, revision, {
            status: reverted ? revertedStatus : (phase === 'generation' ? 'generation_in_flight' : 'count_in_flight'),
            notes_included: includeNotes, provider: snap.activeProvider, model: snap.state.model,
            count_checkpoint: currentCheckpoint,
            error_code: reverted && manual ? (existingJob?.error_code ?? 'DAILY_LIMIT_EXCEEDED') : null,
            consent_revision: policy.consent_revision, provider_config_epoch: snap.state.config_epoch
          }) });
        },
        onCountCheckpoint: checkpoint => {
          inFlightPhase = null;
          currentCheckpoint = {
            ...checkpoint, provider: snap.activeProvider, model: snap.state.model,
            key_revision: snap.state.key_revision, config_epoch: snap.state.config_epoch,
            prompt_version: PROMPT_VERSION, schema_version: SCHEMA_VERSION,
            snapshot_id: projection.snapshotId, counted_at: new Date(clock()).toISOString()
          };
          // Manual retry keeps its terminal status on disk so a crash between count and generation
          // never turns the manual retry into an automatic background sweep on restart.
          enrichmentStore.writeJob({ scope, job: buildJob(scope, revision, {
            status: manual ? (existingJob?.status || 'failed_manual_retry') : 'counted',
            notes_included: includeNotes, provider: snap.activeProvider, model: snap.state.model,
            count_checkpoint: currentCheckpoint,
            error_code: manual ? (existingJob?.error_code ?? 'WEEKLY_ENRICHMENT_FAILED') : null,
            consent_revision: policy.consent_revision, provider_config_epoch: snap.state.config_epoch
          }) });
        },
        beforeGeneration: () => {
          const fresh = snap.store.readState();
          if (fresh.usage.calls >= fresh.daily_limit) throw fail('DAILY_LIMIT_EXCEEDED', 429);
        }
      });
      if (typeof verifyRequester === 'function') verifyRequester();
      const outcome = publishEnrichmentOutcome({ scope, revision, projection, includeNotes, turnResult, policy, snap, manual });
      inFlightPhase = null;
      return outcome;
    } catch (error) {
      return settleEnrichmentError({
        scope, revision, policy, snap, existingJob, includeNotes,
        prevCheckpoint, currentCheckpoint, inFlightPhase, manual, error
      });
    } finally {
      try {
        if (typeof savedProjection?.wireHandle?.close === 'function') await savedProjection.wireHandle.close();
        else if (typeof savedProjection?.releaseLease === 'function') await savedProjection.releaseLease();
      } catch (_) {}
    }
  }

  async function processScope(scopeId, { targetRevisionId = null, manual = false, expectedConsentRevision,
    verifyRequester = null, signal } = {}) {
    if (!manual && isStopped()) return null;
    if (inFlightScopes.has(scopeId)) {
      if (manual) throw fail('CONCURRENT_TURN', 409);
      return null;
    }
    inFlightScopes.add(scopeId);
    inFlightMeta.set(scopeId, { saturday: null, stage: 'generating' });
    try {
      if (typeof verifyRequester === 'function') verifyRequester();
      const paths = pathsForScope(scopeId);
      if (!paths || paths.demo === true) return null;
      const scope = resolveScope(paths, scopeId);
      if (!scope) return null;
      enrichmentStore.pruneExpired({ scope });
      savedReviewsStore?.pruneExpired?.({ scope });
      const snap = providerSnapshot();
      const policy = consentStore.evaluateScope({
        scope, activeProvider: snap.activeProvider, activeConnection: snap.activeConnection
      });
      const revisions = listWeeklyRevisions(scope);
      const dueSaturday = latestDueSaturday(clock(), timezone);
      const revision = targetRevisionId
        ? revisions.find(item => item.id === targetRevisionId)
        : revisions.find(item => item.saturday === dueSaturday);
      if (!revision) {
        if (manual) throw fail('REPORT_WEEKLY_ABSENT', 404);
        return null;
      }
      inFlightMeta.set(scopeId, { saturday: revision.saturday, stage: 'generating' });
      const existingJob = enrichmentStore.readJob({ scope });
      if (localAuthEnabled() !== true) {
        if (manual) throw fail('AUTH_REQUIRED', 401);
        return null;
      }
      if (reportRestoreFence?.isBlocked?.()) {
        if (manual) throw fail('RESTORE_BLOCKED', 503);
        return null;
      }
      if (manual) {
        if (!policy.enabled) throw fail('WEEKLY_AI_OPT_IN_REQUIRED', 409);
        if (expectedConsentRevision !== undefined && policy.consent_revision !== expectedConsentRevision) {
          throw fail('CONSENT_STALE', 409);
        }
        if (!retryableJob(existingJob) || existingJob.revision_id !== revision.id) {
          throw fail('RETRY_NOT_ALLOWED', 409);
        }
      }
      const existingSidecar = reconcileExistingSidecar(scope, revision, existingJob);
      if (existingSidecar) return { status: 'completed', enrichment: existingSidecar, job: enrichmentStore.readJob({ scope }) };
      if (!manual && existingJob && existingJob.revision_id === revision.id) {
        if (['count_in_flight', 'generation_in_flight'].includes(existingJob.status)) {
          recordInterruptedJob(scope, revision, existingJob);
          return null;
        }
        if (retryableJob(existingJob)) return null;
      }
      if (!policy.enabled) return null;
      if (!isExperimentalEnabled() || !snap.ready || !policy.effective_enabled) {
        if (manual) throw fail(policy.needs_reconfirm ? 'CONSENT_REQUIRED' : 'KEEPER_AI_DISABLED', 409);
        enrichmentStore.writeJob({ scope, job: buildJob(scope, revision, {
          status: 'paused_reconfirm', notes_included: policy.effective_include_notes,
          provider: snap.activeProvider, model: snap.state?.model ?? null,
          consent_revision: policy.consent_revision, provider_config_epoch: snap.state?.config_epoch ?? 0
        }) });
        return null;
      }
      return await executeEnrichment({ scope, paths, revision, policy, snap, existingJob, manual, verifyRequester, signal });
    } finally {
      inFlightScopes.delete(scopeId);
      inFlightMeta.delete(scopeId);
    }
  }

  async function runSweepLoop() {
    do {
      rerunRequested = false;
      if (isStopped()) return;
      let registered;
      try { registered = listScopes(); } catch (_) { logger.error('Weekly AI enrichment sweep unavailable.'); return; }
      for (const item of registered) {
        if (isStopped() || reportRestoreFence?.isBlocked?.()) return;
        try { await processScope(item.id); }
        catch (_) { logger.error('Weekly AI enrichment could not complete for scope', item.id); }
      }
    } while (rerunRequested && !isStopped());
  }

  function sweep() {
    if (isStopped()) return Promise.resolve();
    if (activeSweep) {
      rerunRequested = true;
      return activeSweep;
    }
    activeSweep = runSweepLoop().finally(() => { activeSweep = null; });
    return activeSweep;
  }

  function triggerAsyncSweep() {
    if (isStopped()) return;
    const run = () => sweep().catch(() => logger.error('Weekly AI enrichment sweep unavailable.'));
    if (lifecycleRef) void lifecycleRef.run('weekly-ai-enrichment', run);
    else void run();
  }

  function startSchedule(lifecycle) {
    if (!lifecycle || !lifecycle.isAccepting()) return;
    stopped = false;
    shutdownController = new AbortController();
    lifecycleRef = lifecycle;
    lifecycle.registerProducer('weekly-ai-enrichment', stop);
    triggerAsyncSweep();
  }

  function getScopeState(scope) {
    const snap = providerSnapshot();
    const experimentalEnabled = isExperimentalEnabled() === true;
    let policy = null;
    let policyState = 'ok';
    try {
      policy = consentStore.evaluateScope({
        scope, activeProvider: snap.activeProvider, activeConnection: snap.activeConnection
      });
    } catch (_) {
      policyState = 'unavailable';
    }
    let job = null;
    let jobCorrupt = false;
    try { job = enrichmentStore.readJob({ scope }); } catch (_) { jobCorrupt = true; }
    const isRunning = experimentalEnabled && inFlightScopes.has(scope.id);
    const meta = isRunning ? inFlightMeta.get(scope.id) : null;
    const runningStage = isRunning ? (job?.status === 'count_in_flight' ? 'counting' : (meta?.stage || 'generating')) : null;
    let enrichments = [];
    try { enrichments = enrichmentStore.listEnrichments({ scope, prune: false }); } catch (_) {}
    const deterministicFailedWeek = getDeterministicFailure(scope.id) || null;
    const badge = jobCorrupt || policyState === 'unavailable'
      ? 'needs_review'
      : badgeForState({ job, policy, experimentalEnabled, providerReady: snap.ready, deterministicFailedWeek });
    // Job metadata can outlive the report. Use the same retention-filtered
    // inventory as manual admission, without pruning or starting a sweep.
    let canRetry = false;
    if (retryableJob(job) && policy?.effective_enabled && experimentalEnabled && snap.ready && !isRunning) {
      try {
        canRetry = localAuthEnabled() === true && !reportRestoreFence?.isBlocked?.() &&
          listWeeklyRevisions(scope).some(revision => revision.id === job.revision_id);
      } catch { /* An unreadable archive cannot establish eligibility. */ }
    }
    return {
      scope: { id: scope.id, kind: scope.kind, name: scope.name || scope.id },
      experimental_enabled: experimentalEnabled,
      active_provider: snap.activeProvider,
      active_provider_name: snap.activeProvider ? (PROVIDER_NAMES[snap.activeProvider] || snap.activeProvider) : null,
      active_connection: snap.activeConnection ? { resource: snap.activeConnection.resource, deployment: snap.activeConnection.deployment } : null,
      provider_config_epoch: snap.state?.config_epoch ?? 0,
      provider_ready: snap.ready,
      policy: policy ? {
        ...policy,
        consented_provider_name: policy.consented_provider ? (PROVIDER_NAMES[policy.consented_provider] || policy.consented_provider) : null,
        state: policyState
      } : { enabled: false, effective_enabled: false, needs_reconfirm: false, include_notes: false,
        effective_include_notes: false, notes_needs_reconfirm: false, consented_provider: null,
        consented_provider_name: null, consent_revision: 0, granted_at: null, notes_consented_at: null,
        updated_at: null, state: 'unavailable' },
      job: publicJobDto(job, badge),
      can_retry: canRetry,
      badge,
      running: isRunning,
      running_week: isRunning ? (meta?.saturday || job?.saturday || null) : null,
      stage: runningStage,
      deterministic_failed_week: deterministicFailedWeek,
      enrichments
    };
  }

  function getWeeklySummary() {
    const scopesOut = {};
    const snap = providerSnapshot();
    const experimentalEnabled = isExperimentalEnabled() === true;
    let consentState = null;
    let consentUnreadable = false;
    try { consentState = consentStore.readState(); } catch (_) { consentUnreadable = true; }
    for (const item of listScopes()) {
      const paths = pathsForScope(item.id);
      if (!paths || paths.demo === true) continue;
      const scope = resolveScope(paths, item.id);
      if (!scope) continue;
      const deterministicFailedWeek = getDeterministicFailure(scope.id) || null;
      let policy = null;
      let stateError = consentUnreadable ? 'STATE_CORRUPT' : null;
      if (!consentUnreadable) {
        try {
          policy = consentStore.evaluateScope({
            scope, activeProvider: snap.activeProvider, activeConnection: snap.activeConnection, state: consentState
          });
        } catch (err) { stateError = err?.code || 'STATE_CORRUPT'; }
      }
      let job = null;
      try { job = enrichmentStore.readJob({ scope }); }
      catch (err) { stateError = err?.code || 'WEEKLY_JOB_CORRUPT'; }
      const badge = stateError
        ? 'needs_review'
        : badgeForState({ job, policy, experimentalEnabled, providerReady: snap.ready, deterministicFailedWeek });
      const isRunning = experimentalEnabled && inFlightScopes.has(scope.id);
      if (!badge && !isRunning) continue;
      scopesOut[scope.id] = {
        scope_kind: scope.kind,
        scope_name: scope.name || scope.id,
        badge,
        running: isRunning,
        running_week: isRunning ? (inFlightMeta.get(scope.id)?.saturday || job?.saturday || null) : null,
        stage: isRunning ? (job?.status === 'count_in_flight' ? 'counting' : (inFlightMeta.get(scope.id)?.stage || 'generating')) : null,
        status: stateError ? 'failed_manual_retry' : (job?.status || (badge === 'paused' ? 'paused_reconfirm' : null)),
        saturday: job?.saturday || deterministicFailedWeek || null,
        revision_id: job?.revision_id || null,
        code: stateError || job?.error_code || null,
        rejection: job?.rejection || null,
        deterministic_failed_week: deterministicFailedWeek
      };
    }
    return { scopes: scopesOut };
  }

  async function retryScopeEnrichment({ scope, revisionId, expectedConsentRevision, verifyRequester = null, signal }) {
    const rev = weeklyRevision(revisionId);
    if (rev.kind !== scope.kind) throw fail('REPORT_WEEKLY_INVALID', 400);
    const result = await processScope(scope.id, {
      targetRevisionId: rev.id, manual: true, expectedConsentRevision, verifyRequester, signal
    });
    const badge = result?.job
      ? badgeForState({ job: result.job, policy: null, experimentalEnabled: true, providerReady: true, deterministicFailedWeek: null })
      : null;
    return {
      status: result.status,
      badge,
      job: publicJobDto(result.job, badge),
      ...(result.enrichment ? { enrichment: result.enrichment } : {})
    };
  }

  return {
    sweep,
    stop,
    triggerAsyncSweep,
    startSchedule,
    getScopeState,
    getWeeklySummary,
    retryScopeEnrichment,
    notifyAllowanceChanged: triggerAsyncSweep,
    notifyWeeklyPublished: triggerAsyncSweep
  };
}

module.exports = { createWeeklyEnrichmentRuntime, nextDayRolloverDelayMs, badgeForState };
