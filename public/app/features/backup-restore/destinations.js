import { requirePorts } from '../../core/ports.js';
import { createBackupOwnerAccess } from './owner-access.js';
import {
  attemptIsUnresolved,
  destinationReconciliationBlockedCopy,
  destinationAttemptMatchesBinding,
  destinationAttemptRequestBinding,
  destinationSourceKey,
  isDestinationConfigurationRefusal,
  sourceReleaseFailureCopy,
  validateDestinationAttempt,
  validateDestinationCatalog,
  validateDestinationSource
} from './destinations-view.js';
import {
  handleDestinationPendingAction,
  renderDestinationPanel
} from './destinations-render.js';
import {
  destinationAttemptCancellationAllowed,
  mergeDestinationCatalogAttempts,
  rememberDestinationAttempt,
  trustedDestinationAttemptBinding,
  updateDestinationAttempt
} from './destinations-bindings.js';
import {
  destinationResponseFailure,
  isDestinationAbortError,
  newDestinationRequestId,
  pauseForDestinationPoll,
  readDestinationResponse
} from './destinations-transport.js';

const bindings = new WeakMap();

function publicSource(source) {
  return Object.freeze({
    job_id: source.job_id,
    sha256: source.sha256,
    bytes: source.bytes,
    encryption: source.encryption
  });
}

export function createBackupDestinationsController(ctx, capabilities) {
  const ports = Object.freeze({
    ...requirePorts('backup-destinations', capabilities, ['fetch', 'currentRole', 'isExperimentalEnabled']),
    document: capabilities.document,
    window: capabilities.window,
    onStateChange: capabilities.onStateChange,
    isExperimentalEnabled: capabilities.isExperimentalEnabled,
    pollIntervalMs: Number.isSafeInteger(capabilities.pollIntervalMs) && capabilities.pollIntervalMs >= 0
      ? capabilities.pollIntervalMs : 750
  });
  const d = ports.document;
  const el = Object.fromEntries(Object.entries({
    root: 'backup-destinations', status: 'backup-destination-status', sourceStatus: 'backup-destination-source-status',
    sourceDetails: 'backup-destination-source-details', sourceJob: 'backup-destination-source-job',
    sourceHash: 'backup-destination-source-hash', sourceBytes: 'backup-destination-source-bytes',
    sourceEncryption: 'backup-destination-source-encryption', destinations: 'backup-destination-select',
    risk: 'backup-destination-risk', riskAck: 'backup-destination-risk-ack',
    copy: 'backup-destination-copy', refresh: 'backup-destinations-refresh',
    attempt: 'backup-destination-attempt', attemptStatus: 'backup-destination-attempt-status',
    attemptInspection: 'backup-destination-attempt-inspection',
    attemptPhase: 'backup-destination-attempt-phase', attemptCopied: 'backup-destination-attempt-copied',
    attemptTarget: 'backup-destination-attempt-target', attemptSource: 'backup-destination-attempt-source',
    attemptReceipt: 'backup-destination-attempt-receipt', attemptRefresh: 'backup-destination-attempt-refresh',
    cancel: 'backup-destination-cancel', progress: 'backup-destination-progress',
    progressBar: 'backup-destination-progress-bar', progressText: 'backup-destination-progress-text',
    pending: 'backup-destination-pending-attempts'
  }).map(([key, id]) => [key, d.getElementById(id)]));
  if (!el.root) return null;
  el.pollNote = el.root.querySelector('.backup-destination-poll-note');

  const model = {
    generation: 0,
    catalog: null,
    catalogFreshness: 'idle',
    catalogSourceKey: '',
    source: null,
    sourceState: 'empty',
    sourcePreparationGeneration: null,
    selectedId: '',
    acknowledgedRisk: false,
    currentAttempt: null,
    requestBinding: null,
    remoteAttempts: [],
    knownAttempts: new Map(),
    busy: false,
    reconciliationKind: '',
    submissionUncertain: false,
    cancelBusy: false,
    notice: '',
    catalogController: null,
    attemptController: null,
    writeController: null,
    cancelController: null,
    pollController: null,
    disposed: false,
    surfaceActive: false,
    lastAllowed: null
  };
  let scopeIdentity = '';
  const access = createBackupOwnerAccess(ctx, ports, el.root);

  const allowed = () => !model.disposed && access.allowed()
    && (ports.isExperimentalEnabled() || model.sourceState === 'preparing' || model.busy || model.cancelBusy || hasUnresolvedAttempt());
  const current = generation => !model.disposed && generation === model.generation
    && allowed() && scopeIdentity === access.identity() && model.surfaceActive;

  function abortRequests() {
    for (const controller of [model.catalogController, model.attemptController, model.writeController,
      model.cancelController, model.pollController]) controller?.abort();
    model.catalogController = null;
    model.attemptController = null;
    model.writeController = null;
    model.cancelController = null;
    model.pollController = null;
  }

  function hasUnresolvedAttempt() {
    return Boolean(model.requestBinding && model.submissionUncertain)
      || attemptIsUnresolved(model.currentAttempt)
      || model.remoteAttempts.some(attempt => attemptIsUnresolved(attempt));
  }

  function destinationForSelection() {
    return model.catalog?.destinations.find(item => item.id === model.selectedId) || null;
  }

  function currentRisk() {
    if (!model.source || !model.catalog || model.catalogFreshness !== 'fresh'
        || model.catalogSourceKey !== destinationSourceKey(model.source)) return null;
    const selected = destinationForSelection();
    return selected?.state === 'available' ? selected.risk_condition : null;
  }

  function canCopy() {
    if (ctx.state.retentionWriteBusy) return false;
    const selected = destinationForSelection();
    return ports.isExperimentalEnabled() && allowed() && model.surfaceActive && model.sourceState === 'ready' && model.source
      && model.catalogFreshness === 'fresh' && model.catalogSourceKey === destinationSourceKey(model.source)
      && model.catalog?.state === 'available' && model.catalog.enabled === true
      && typeof model.catalog.config_revision === 'string' && selected?.state === 'available'
      && selected.risk_condition !== null && selected.independence === 'unverified'
      && model.acknowledgedRisk && !model.busy && !model.cancelBusy && !hasUnresolvedAttempt()
      && !model.requestBinding;
  }

  function currentReconciliationBinding() {
    if (model.requestBinding) return model.requestBinding;
    if (!model.currentAttempt || !attemptIsUnresolved(model.currentAttempt)) return null;
    try { return destinationAttemptRequestBinding(model.currentAttempt); }
    catch (_) { return null; }
  }

  function canReconcile() {
    if (ctx.state.retentionWriteBusy) return false;
    const binding = currentReconciliationBinding();
    if (model.currentAttempt && model.requestBinding
        && !destinationAttemptMatchesBinding(model.currentAttempt, model.requestBinding)) return false;
    return ports.isExperimentalEnabled() && allowed() && model.surfaceActive && Boolean(binding)
      && !model.busy && !model.cancelBusy
      && !destinationReconciliationBlockedCopy(binding, model.catalog, model.catalogFreshness)
      && (model.submissionUncertain || attemptIsUnresolved(model.currentAttempt));
  }

  function canReconcileStoredAttempt(attempt) {
    if (ctx.state.retentionWriteBusy) return false;
    if (!ports.isExperimentalEnabled() || !attemptIsUnresolved(attempt) || !model.remoteAttempts.some(item => item.attempt_id === attempt.attempt_id)
        || !allowed() || !model.surfaceActive || model.busy || model.cancelBusy) return false;
    if (model.currentAttempt && model.currentAttempt.attempt_id !== attempt.attempt_id
        && attemptIsUnresolved(model.currentAttempt)) return false;
    if (model.requestBinding && !destinationAttemptMatchesBinding(attempt, model.requestBinding)) return false;
    try { return !destinationReconciliationBlockedCopy(destinationAttemptRequestBinding(attempt), model.catalog, model.catalogFreshness); }
    catch (_) { return false; }
  }

  function reconcileStoredAttempt(attemptId) {
    const attempt = model.remoteAttempts.find(item => item.attempt_id === attemptId);
    if (!attempt || !canReconcileStoredAttempt(attempt)) return null;
    const binding = destinationAttemptRequestBinding(attempt);
    if (model.requestBinding && !destinationAttemptMatchesBinding(attempt, model.requestBinding)) return null;
    model.currentAttempt = attempt;
    model.requestBinding = binding;
    model.submissionUncertain = false;
    model.notice = '';
    model.remoteAttempts = model.remoteAttempts.filter(item => item.attempt_id !== attemptId);
    render();
    return sendBoundRequest({ reconciliationKind: attempt.source_release_reconciliation_required ? 'source-release' : 'same-attempt' });
  }

  function sourcePreparationBlocked() {
    return ctx.state.retentionWriteBusy || (!ports.isExperimentalEnabled() && model.sourceState !== 'preparing')
      || !allowed() || !model.surfaceActive || model.busy || model.cancelBusy
      || model.requestBinding !== null || hasUnresolvedAttempt();
  }

  function render() {
    renderDestinationPanel(d, el, model, {
      allowed,
      currentReconciliationBinding,
      currentRisk,
      hasUnresolvedAttempt,
      canCopy,
      canReconcile,
      canCancel: attempt => destinationAttemptCancellationAllowed({ attempt,
        knownAttempts: model.knownAttempts, currentAttempt: model.currentAttempt,
        remoteAttempts: model.remoteAttempts, requestBinding: model.requestBinding,
        allowed: allowed() && model.surfaceActive && !ctx.state.retentionWriteBusy, busy: model.busy, cancelBusy: model.cancelBusy }),
      canReconcileStoredAttempt,
      onStateChange: ports.onStateChange
    });
  }

  function invalidateRequests({ keepBinding = false } = {}) {
    model.generation++;
    abortRequests();
    model.busy = false;
    model.reconciliationKind = '';
    model.cancelBusy = false;
    if (!keepBinding) {
      model.requestBinding = null;
      model.submissionUncertain = false;
    }
  }

  function reset() {
    invalidateRequests();
    model.catalog = null;
    model.catalogFreshness = 'idle';
    model.catalogSourceKey = '';
    model.source = null;
    model.sourceState = 'empty';
    model.sourcePreparationGeneration = null;
    model.selectedId = '';
    model.acknowledgedRisk = false;
    model.currentAttempt = null;
    model.remoteAttempts = [];
    model.knownAttempts.clear();
    model.notice = '';
    scopeIdentity = access.identity();
    render();
  }

  function pauseForViewChange() {
    if (!model.surfaceActive) return;
    const hasPending = hasUnresolvedAttempt() || model.requestBinding !== null;
    const requestMayBeUnobserved = model.busy && model.requestBinding !== null && !model.currentAttempt;
    const sourcePreparationLost = model.sourceState === 'preparing';
    invalidateRequests({ keepBinding: true });
    if (requestMayBeUnobserved) model.submissionUncertain = true;
    model.catalogFreshness = 'idle';
    model.catalogSourceKey = '';
    if (sourcePreparationLost) {
      model.sourceState = 'unavailable';
      model.sourcePreparationGeneration = null;
      model.notice = 'This source preparation no longer belongs to the active Settings view. Its result was not attached to a destination.';
    } else {
      const sourceReleaseAttempt = model.currentAttempt?.source_release_reconciliation_required
        ? model.currentAttempt : model.remoteAttempts.find(attempt => attempt.source_release_reconciliation_required);
      model.notice = sourceReleaseAttempt
        ? sourceReleaseAttempt.status === 'verified'
          ? 'The destination copy and receipt remain verified. Closing this view did not reconcile local source cleanup.'
          : 'Local source cleanup remains unresolved. Closing this view did not change the recorded destination outcome.'
        : hasPending
          ? 'Status checks stopped when this view closed. The server may continue copying; leaving the page did not cancel it.'
          : '';
    }
    render();
  }

  function sync() {
    if (model.disposed) return;
    const identity = access.identity();
    const identityChanged = Boolean(scopeIdentity && identity !== scopeIdentity);
    const previouslyAllowed = model.lastAllowed;
    if (identityChanged) reset();
    scopeIdentity = identity;
    const permitted = allowed();
    const wasActive = model.surfaceActive;
    const active = permitted && access.active();
    if (model.surfaceActive && !active) pauseForViewChange();
    model.surfaceActive = active;
    if (identityChanged || previouslyAllowed !== permitted || wasActive !== active) render();
    if (!active) return;
    if (model.catalogFreshness === 'idle') void loadCatalog();
    if (model.currentAttempt && attemptIsUnresolved(model.currentAttempt)
        && !model.busy && !model.attemptController && !model.pollController) startPolling(model.currentAttempt.attempt_id, model.generation);
  }

  function catalogPath() {
    if (!model.source) return '/api/backup/destinations';
    const query = new URLSearchParams({
      source_job_id: model.source.job_id,
      sha256: model.source.sha256,
      bytes: String(model.source.bytes)
    });
    return `/api/backup/destinations?${query.toString()}`;
  }

  async function loadCatalog() {
    if (!ports.isExperimentalEnabled() || !allowed() || !model.surfaceActive || model.catalogFreshness === 'loading') return null;
    model.catalogController?.abort();
    const controller = new AbortController();
    model.catalogController = controller;
    const generation = model.generation;
    const requestedSourceKey = destinationSourceKey(model.source);
    model.catalogFreshness = 'loading';
    model.notice = '';
    render();
    try {
      const response = await ports.fetch(catalogPath(), { cache: 'no-store', signal: controller.signal });
      const data = await readDestinationResponse(response);
      if (!current(generation)) return null;
      if (!response.ok) throw destinationResponseFailure(response, data);
      const catalog = validateDestinationCatalog(data);
      if (!current(generation) || requestedSourceKey !== destinationSourceKey(model.source)) return null;
      const attempts = mergeDestinationCatalogAttempts({ incoming: catalog.attempts,
        knownAttempts: model.knownAttempts, currentAttempt: model.currentAttempt,
        remoteAttempts: model.remoteAttempts, requestBinding: model.requestBinding });
      if (model.catalog?.config_revision && catalog.config_revision !== model.catalog.config_revision) {
        model.selectedId = '';
        model.acknowledgedRisk = false;
      }
      model.catalog = catalog;
      model.catalogFreshness = 'fresh';
      model.catalogSourceKey = requestedSourceKey;
      model.currentAttempt = attempts.currentAttempt;
      model.remoteAttempts = attempts.remoteAttempts;
      model.knownAttempts = attempts.knownAttempts;
      if (model.currentAttempt && model.requestBinding
          && destinationAttemptMatchesBinding(model.currentAttempt, model.requestBinding)) {
        model.submissionUncertain = false;
        if (!attemptIsUnresolved(model.currentAttempt)) model.requestBinding = null;
      }
      if (model.selectedId && !catalog.destinations.some(item => item.id === model.selectedId && item.state === 'available')) {
        model.selectedId = '';
        model.acknowledgedRisk = false;
      }
      render();
      return catalog;
    } catch (error) {
      if (isDestinationAbortError(error) || !current(generation)) return null;
      model.catalogFreshness = 'unavailable';
      model.catalogSourceKey = '';
      model.notice = error?.message && !String(error.message).includes('/')
        ? error.message : 'Registered destinations could not be checked. Refresh status before continuing.';
      render();
      return null;
    } finally {
      if (model.catalogController === controller) model.catalogController = null;
    }
  }

  function beginSourcePreparation() {
    if (sourcePreparationBlocked()) {
      model.notice = 'An earlier delivery attempt is still unresolved. Refresh or reconcile that same attempt before preparing another source.';
      render();
      return false;
    }
    invalidateRequests();
    model.source = null;
    model.sourceState = 'preparing';
    model.sourcePreparationGeneration = model.generation;
    model.selectedId = '';
    model.acknowledgedRisk = false;
    model.currentAttempt = null;
    model.catalogSourceKey = '';
    model.catalogFreshness = 'idle';
    model.notice = '';
    render();
    return true;
  }

  function setSource(sourceValue) {
    if (hasUnresolvedAttempt()) throw new Error('An earlier destination attempt is unresolved. Keep its exact source and reconcile it before preparing another archive.');
    if (!access.allowed() || !model.surfaceActive || model.sourceState !== 'preparing'
        || model.sourcePreparationGeneration !== model.generation) {
      throw new Error('The active Owner Data & Support view changed during source preparation. No stale source was attached.');
    }
    const source = validateDestinationSource(sourceValue);
    invalidateRequests();
    model.source = publicSource(source);
    model.sourceState = 'ready';
    model.sourcePreparationGeneration = null;
    model.selectedId = '';
    model.acknowledgedRisk = false;
    model.currentAttempt = null;
    model.catalogSourceKey = '';
    model.catalogFreshness = 'idle';
    model.notice = '';
    render();
    if (model.surfaceActive && ports.isExperimentalEnabled()) void loadCatalog();
    return model.source;
  }

  function failSourcePreparation() {
    if (model.disposed) return;
    invalidateRequests();
    model.source = null;
    model.sourceState = 'unavailable';
    model.sourcePreparationGeneration = null;
    model.selectedId = '';
    model.acknowledgedRisk = false;
    model.catalogSourceKey = '';
    model.catalogFreshness = model.catalog ? 'fresh' : 'idle';
    model.notice = '';
    render();
  }

  function selectDestination() {
    model.selectedId = el.destinations.value;
    model.acknowledgedRisk = false;
    model.notice = '';
    render();
  }

  function createRequestBinding() {
    if (!canCopy()) return null;
    const destination = destinationForSelection();
    const condition = currentRisk();
    const idempotencyKey = newDestinationRequestId(ports.window);
    return Object.freeze({
      destination_id: destination.id,
      config_revision: model.catalog.config_revision,
      source_job_id: model.source.job_id,
      sha256: model.source.sha256,
      bytes: model.source.bytes,
      idempotency_key: idempotencyKey,
      risk_acknowledgement: Object.freeze({ accepted: true, condition })
    });
  }

  function recordAttempt(attempt, binding = model.requestBinding) {
    if (binding && !destinationAttemptMatchesBinding(attempt, binding)) {
      throw new Error('The server returned a delivery for different source or destination bindings. Keep the current attempt for reconciliation.');
    }
    const source = model.source;
    const selected = model.catalog?.destinations.find(item => item.id === attempt.destination.id);
    if ((source && attempt.source.job_id === source.job_id && attempt.source.sha256 === source.sha256
        && attempt.source.bytes === source.bytes && attempt.source.encryption !== source.encryption)
        || (selected && (attempt.destination.label !== selected.label || attempt.destination.kind !== selected.kind))) {
      throw new Error('The server returned a delivery that does not match the prepared source or registered destination. Keep this attempt for reconciliation.');
    }
    const remoteAttempts = model.remoteAttempts.filter(item => item.attempt_id !== attempt.attempt_id);
    const knownAttempts = rememberDestinationAttempt(model.knownAttempts, attempt, binding,
      [attempt.attempt_id, ...remoteAttempts.map(item => item.attempt_id)]);
    model.currentAttempt = attempt;
    model.submissionUncertain = false;
    model.notice = '';
    model.remoteAttempts = remoteAttempts;
    model.knownAttempts = knownAttempts;
    if (!attemptIsUnresolved(attempt) && model.requestBinding) model.requestBinding = null;
    render();
  }

  async function sendBoundRequest({ reconciliationKind = '' } = {}) {
    if (ctx.state.retentionWriteBusy) return null;
    if (!model.requestBinding || !allowed() || !model.surfaceActive || model.busy || model.cancelBusy) return null;
    const binding = model.requestBinding;
    model.writeController?.abort();
    const controller = new AbortController();
    model.writeController = controller;
    const generation = model.generation;
    model.busy = true;
    model.reconciliationKind = reconciliationKind;
    model.submissionUncertain = false;
    model.notice = '';
    render();
    try {
      const response = await ports.fetch('/api/backup/deliveries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(binding),
        signal: controller.signal
      });
      const data = await readDestinationResponse(response);
      if (!current(generation)) return null;
      if (!response.ok) throw destinationResponseFailure(response, data);
      const attempt = validateDestinationAttempt(data);
      if (!destinationAttemptMatchesBinding(attempt, binding)) {
        model.submissionUncertain = true;
        throw new Error('The server response did not match this request. Reconcile the same attempt; no new copy will be started.');
      }
      recordAttempt(attempt, binding);
      if (reconciliationKind === 'source-release' && attempt.source_release_reconciliation_required
          && isDestinationConfigurationRefusal(attempt.error?.code)) {
        model.catalogFreshness = 'idle';
        model.catalogSourceKey = '';
        model.notice = 'The original destination configuration or availability changed. Refresh status; no alternate target will be used.';
        render();
      }
      if (reconciliationKind === 'source-release' && !attempt.source_release_reconciliation_required
          && !attempt.reconciliation_required) {
        model.source = null;
        model.sourceState = 'empty';
        model.sourcePreparationGeneration = null;
        model.selectedId = '';
        model.acknowledgedRisk = false;
        model.catalogSourceKey = '';
        model.catalogFreshness = 'idle';
        render();
        void loadCatalog();
      }
      if (attemptIsUnresolved(attempt)) startPolling(attempt.attempt_id, generation);
      return attempt;
    } catch (error) {
      if (!current(generation)) return null;
      model.submissionUncertain = true;
      if (isDestinationConfigurationRefusal(error?.code)) {
        model.catalogFreshness = 'idle';
        model.catalogSourceKey = '';
      }
      model.notice = reconciliationKind === 'source-release'
        ? sourceReleaseFailureCopy(error, model.currentAttempt)
        : isDestinationAbortError(error)
          ? 'The browser stopped waiting for the response. The server may continue copying; reconcile this same request. This is not a cancellation.'
          : error?.message && !String(error.message).includes('/')
            ? error.message
            : 'The response was not confirmed. The server may still be copying; reconcile this same request.';
      render();
      return null;
    } finally {
      if (model.writeController === controller) model.writeController = null;
      if (current(generation)) {
        model.busy = false;
        model.reconciliationKind = '';
        render();
      }
    }
  }

  function reconcileCurrentAttempt() {
    if (!canReconcile()) return null;
    const binding = currentReconciliationBinding();
    if (!binding) return null;
    model.requestBinding = binding;
    const reconciliationKind = model.currentAttempt?.source_release_reconciliation_required
      ? 'source-release' : 'same-attempt';
    return sendBoundRequest({ reconciliationKind });
  }

  async function copy() {
    if (canReconcile()) return reconcileCurrentAttempt();
    if (!canCopy()) return null;
    try { model.requestBinding = createRequestBinding(); }
    catch (error) {
      model.notice = error.message;
      render();
      return null;
    }
    if (!model.requestBinding) return null;
    return sendBoundRequest();
  }

  async function reconcile() {
    return reconcileCurrentAttempt();
  }

  function updateAttempt(attempt, attemptId, binding, { promoteToCurrent = false } = {}) {
    const updated = updateDestinationAttempt({ attempt, attemptId, binding, promoteToCurrent,
      currentAttempt: model.currentAttempt, remoteAttempts: model.remoteAttempts,
      knownAttempts: model.knownAttempts, requestBinding: model.requestBinding });
    if (updated.promote) {
      recordAttempt(attempt, updated.binding);
    } else {
      model.remoteAttempts = updated.remoteAttempts;
      model.knownAttempts = updated.knownAttempts;
      render();
    }
    return attempt;
  }

  async function refreshAttempt(attemptId = model.currentAttempt?.attempt_id, { generation = model.generation, binding: suppliedBinding } = {}) {
    if (!attemptId || !allowed() || !model.surfaceActive) return null;
    const known = model.knownAttempts.get(attemptId);
    const currentAttempt = model.currentAttempt?.attempt_id === attemptId ? model.currentAttempt : null;
    const previous = known?.attempt || currentAttempt || model.remoteAttempts.find(item => item.attempt_id === attemptId);
    if (!previous) {
      model.notice = 'This attempt has no previously validated binding. Refresh the Owner destination catalog before continuing.';
      render();
      return null;
    }
    const expectedBinding = known?.binding || destinationAttemptRequestBinding(previous);
    const localBindingApplies = model.requestBinding
      && model.requestBinding.idempotency_key === expectedBinding.idempotency_key;
    if ((suppliedBinding && !destinationAttemptMatchesBinding(previous, suppliedBinding))
        || (localBindingApplies && !destinationAttemptMatchesBinding(previous, model.requestBinding))
        || (currentAttempt && model.requestBinding
          && !destinationAttemptMatchesBinding(previous, model.requestBinding))) {
      model.notice = 'The current request did not match this attempt’s original binding. Keep the last trusted details; no new copy was started.';
      render();
      return null;
    }
    const promoteToCurrent = Boolean(currentAttempt
      || (model.requestBinding && destinationAttemptMatchesBinding(previous, model.requestBinding)));
    model.attemptController?.abort();
    const controller = new AbortController();
    model.attemptController = controller;
    try {
      const response = await ports.fetch(`/api/backup/deliveries/${encodeURIComponent(attemptId)}`, {
        cache: 'no-store', signal: controller.signal
      });
      const data = await readDestinationResponse(response);
      if (!current(generation)) return null;
      if (!response.ok) throw destinationResponseFailure(response, data);
      const attempt = validateDestinationAttempt(data);
      const updated = updateAttempt(attempt, attemptId, expectedBinding, { promoteToCurrent });
      if (!attemptIsUnresolved(updated) && model.requestBinding && destinationAttemptMatchesBinding(updated, model.requestBinding)) {
        model.requestBinding = null;
      }
      if (updated.source_release_reconciliation_required && isDestinationConfigurationRefusal(updated.error?.code)) {
        model.catalogFreshness = 'idle';
        model.catalogSourceKey = '';
        model.notice = 'The original destination configuration or availability changed. Refresh status; no alternate target will be used.';
      } else if (updated.source_release_reconciliation_required) {
        model.notice = updated.status === 'verified'
          ? 'Destination readback and receipt remain valid. Reconcile local source cleanup only.'
          : 'Local source cleanup remains unresolved; the recorded destination outcome is unchanged.';
      } else if (updated.status === 'completion-uncertain' || updated.status === 'reconciliation-required'
          || updated.reconciliation_required) {
        model.notice = 'This same attempt needs reconciliation. Its source, destination, and request key remain unchanged.';
      }
      render();
      return updated;
    } catch (error) {
      if (isDestinationAbortError(error) || !current(generation)) return null;
      if (expectedBinding && model.currentAttempt?.attempt_id === attemptId) model.submissionUncertain = true;
      const currentAttempt = model.currentAttempt?.attempt_id === attemptId ? model.currentAttempt
        : model.remoteAttempts.find(item => item.attempt_id === attemptId);
      model.notice = currentAttempt?.source_release_reconciliation_required
        ? sourceReleaseFailureCopy(error, currentAttempt)
        : error?.message && !String(error.message).includes('/')
          ? error.message : 'Attempt status is unavailable. The server may continue; refreshing the browser did not cancel the copy.';
      render();
      return null;
    } finally {
      if (model.attemptController === controller) model.attemptController = null;
    }
  }

  function startPolling(attemptId, generation = model.generation) {
    model.pollController?.abort();
    const controller = new AbortController();
    model.pollController = controller;
    void (async () => {
      while (current(generation) && !controller.signal.aborted) {
        const attempt = model.currentAttempt?.attempt_id === attemptId ? model.currentAttempt : null;
        if (!attemptIsUnresolved(attempt)) return;
        try {
          await pauseForDestinationPoll(ports.pollIntervalMs, controller.signal);
          if (!current(generation) || controller.signal.aborted) return;
          const updated = await refreshAttempt(attemptId, { generation,
            binding: model.currentAttempt?.attempt_id === attemptId ? model.requestBinding : null });
          if (!updated) return;
        } catch (error) {
          if (!isDestinationAbortError(error) && current(generation)) {
            const attempt = model.currentAttempt?.attempt_id === attemptId ? model.currentAttempt : null;
            model.notice = attempt?.source_release_reconciliation_required
              ? sourceReleaseFailureCopy(error, attempt)
              : 'Live status could not be refreshed. The server may continue copying; refresh or reconcile the same attempt.';
            render();
          }
          return;
        }
      }
    })().finally(() => {
      if (model.pollController === controller) model.pollController = null;
    });
  }

  async function cancelAttempt(attempt = model.currentAttempt) {
    if (ctx.state.retentionWriteBusy) return null;
    if (!attempt || !allowed() || !model.surfaceActive) return null;
    const trusted = trustedDestinationAttemptBinding({ attemptId: attempt.attempt_id, candidate: attempt,
      knownAttempts: model.knownAttempts, currentAttempt: model.currentAttempt, remoteAttempts: model.remoteAttempts });
    if (!trusted) {
      model.notice = 'This cancellation did not match the original validated attempt. Refresh status; no cancellation was sent.';
      render();
      return null;
    }
    if (!destinationAttemptCancellationAllowed({ attempt, knownAttempts: model.knownAttempts,
      currentAttempt: model.currentAttempt, remoteAttempts: model.remoteAttempts,
      requestBinding: model.requestBinding, allowed: true, busy: model.busy, cancelBusy: model.cancelBusy })) return null;
    const originalAttempt = trusted.attempt;
    const originalBinding = trusted.binding;
    model.pollController?.abort();
    model.attemptController?.abort();
    model.cancelController?.abort();
    const controller = new AbortController();
    model.cancelController = controller;
    const generation = model.generation;
    model.cancelBusy = true;
    model.notice = `Cancellation requested for ${originalAttempt.destination.label}. The server must confirm closure; this does not remove a published archive.`;
    render();
    try {
      const response = await ports.fetch(`/api/backup/deliveries/${encodeURIComponent(originalAttempt.attempt_id)}/cancel`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: controller.signal
      });
      const data = await readDestinationResponse(response);
      if (!current(generation)) return null;
      if (!response.ok) throw destinationResponseFailure(response, data);
      const updated = validateDestinationAttempt(data);
      updateAttempt(updated, originalAttempt.attempt_id, originalBinding, { promoteToCurrent: true });
      if (attemptIsUnresolved(updated)) startPolling(updated.attempt_id, generation);
      return updated;
    } catch (error) {
      if (!current(generation)) return null;
      if (model.requestBinding) model.submissionUncertain = true;
      model.notice = isDestinationAbortError(error)
        ? 'The browser stopped waiting for the cancellation response. The server may still be copying; refresh status. This is not confirmation of cancellation.'
        : error?.message && !String(error.message).includes('/')
          ? error.message
          : 'Cancellation was not confirmed. The server may still be copying; refresh the same attempt.';
      render();
      return null;
    } finally {
      if (model.cancelController === controller) model.cancelController = null;
      if (current(generation)) {
        model.cancelBusy = false;
        render();
      }
    }
  }

  function bind({ signal } = {}) {
    if (signal?.aborted) return () => {};
    bindings.get(el.root)?.();
    const local = new AbortController();
    const options = { signal: local.signal };
    el.refresh.addEventListener('click', () => void loadCatalog(), options);
    el.destinations.addEventListener('change', selectDestination, options);
    el.riskAck.addEventListener('change', () => {
      model.acknowledgedRisk = el.riskAck.checked;
      model.notice = '';
      render();
    }, options);
    el.copy.addEventListener('click', () => void copy(), options);
    el.attemptRefresh.addEventListener('click', () => void refreshAttempt(), options);
    el.cancel.addEventListener('click', () => void cancelAttempt(), options);
    el.pending.addEventListener('click', event => handleDestinationPendingAction(event, el.pending, {
      onCancel: attemptId => {
        const attempt = model.remoteAttempts.find(item => item.attempt_id === attemptId);
        if (attempt) void cancelAttempt(attempt);
      },
      onRefresh: attemptId => void refreshAttempt(attemptId, { binding: null }),
      onReconcile: attemptId => void reconcileStoredAttempt(attemptId)
    }), options);
    const observer = new ports.window.MutationObserver(sync);
    observer.observe(d.getElementById('tab-settings') || el.root.parentElement,
      { attributes: true, attributeFilter: ['hidden', 'class'], subtree: true });
    access.bind(sync, reset, options);
    const dispose = () => {
      if (model.disposed) return;
      model.disposed = true;
      invalidateRequests();
      local.abort();
      observer.disconnect();
      model.catalog = null;
      model.source = null;
      model.currentAttempt = null;
      model.remoteAttempts = [];
      model.knownAttempts.clear();
      render();
      bindings.delete(el.root);
    };
    bindings.set(el.root, dispose);
    signal?.addEventListener('abort', dispose, { once: true });
    if (signal?.aborted) dispose(); else sync();
    return dispose;
  }

  return Object.freeze({
    bind,
    copy,
    loadCatalog,
    refreshAttempt,
    reconcile,
    cancelAttempt,
    beginSourcePreparation,
    setSource,
    failSourcePreparation,
    isSourcePreparationBlocked: sourcePreparationBlocked,
    hasUnresolvedAttempt,
    reset,
    sync,
    model
  });
}
