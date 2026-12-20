import { requirePorts } from '../../core/ports.js';
import { experimentalFeatureEnabled } from '../../core/experimental-access.js';
import { showConfirmDialog as defaultConfirmDialog } from '../../../components.js';
import { clientContractError, sanitizeServerRejection } from './api.js';
import { evidenceHtml } from './evidence.js';
import { keeperError, savedAnalysisHtml, validateSavedAnalysis } from './presentation.js';
import { hostedProvider, knownProvider, providerDisplayName, providerIdOf } from './providers.js';

const WEEKLY_RETENTION_COPY = 'Submitted content may be retained under the applicable service terms and account settings. Zero retention is not assured. Charges may apply.';

const WEEKLY_BADGE_LABELS = Object.freeze({
  needs_review: 'Keeper AI weekly needs review.',
  waiting_allowance: 'Keeper AI weekly waiting for allowance.',
  paused: 'Keeper AI weekly paused.'
});

const BADGE_TONES = Object.freeze({
  needs_review: 'warning',
  waiting_allowance: 'info',
  paused: 'muted'
});

const node = (ctx, id) => ctx.deps.document.getElementById(id);

function validAzureConnection(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && typeof value.resource === 'string' && value.resource.trim().length > 0
    && typeof value.deployment === 'string' && value.deployment.trim().length > 0
    ? Object.freeze({ resource: value.resource.trim(), deployment: value.deployment.trim() })
    : null;
}

function recipientLabel(providerId, connection = null) {
  if (!providerId || !knownProvider(providerId)) return 'the active AI provider';
  if (providerId === 'azure_foundry' && connection) {
    return `your Azure AI Foundry deployment "${connection.deployment}" on resource "${connection.resource}" (Microsoft Azure)`;
  }
  return hostedProvider(providerId)?.recipient ?? providerDisplayName(providerId);
}

function normalizeWeeklyScope(raw, scopeId, previous) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const policy = data.policy && typeof data.policy === 'object' ? data.policy : data;
  if ((data.scope && data.scope.id !== scopeId) || policy.state === 'unavailable' ||
      (previous?.scopeBound && (!data.scope || previous.scopeKind !== data.scope.kind)) ||
      (data.scope && (!['enclosure', 'reference'].includes(data.scope.kind) ||
        !Number.isSafeInteger(policy.consent_revision) || policy.consent_revision < 0)) ||
      typeof policy.enabled !== 'boolean' || typeof policy.include_notes !== 'boolean') {
    throw clientContractError('Weekly consent unavailable');
  }
  const job = data.job && typeof data.job === 'object' ? data.job : data;
  const enabled = policy.enabled === true;
  const bindingChanged = policy.binding_valid === false || policy.scope_kind_matches === false;
  const notesNeedsReconfirm = policy.notes_needs_reconfirm === true;
  const includeNotes = policy.include_notes === true && !notesNeedsReconfirm && !bindingChanged && policy.effective_include_notes !== false;
  const providerSource = Object.hasOwn(data, 'active_provider') ? { provider: data.active_provider } : data;
  const rawProvider = providerSource.provider === null ? null : providerIdOf(providerSource);
  const activeProvider = rawProvider && knownProvider(rawProvider) ? rawProvider : null;
  const activeConnection = activeProvider === 'azure_foundry'
    ? validAzureConnection(data.active_connection ?? data.connection)
    : null;
  const rawConfirmed = policy.consented_provider ?? policy.confirmed_provider ?? data.confirmed_provider;
  const confirmedProvider = typeof rawConfirmed === 'string' && knownProvider(rawConfirmed) ? rawConfirmed : null;
  const consentRevision = Number.isSafeInteger(policy.consent_revision) && policy.consent_revision >= 0
    ? policy.consent_revision
    : (Number.isSafeInteger(data.consent_revision) && data.consent_revision >= 0 ? data.consent_revision : 0);
  const providerConfigEpoch = Number.isSafeInteger(data.provider_config_epoch) && data.provider_config_epoch >= 0
    ? data.provider_config_epoch : 0;
  const scopeKind = ['enclosure', 'reference'].includes(data.scope?.kind) ? data.scope.kind : 'enclosure';
  const providerReady = data.provider_ready !== false;
  const status = typeof job.status === 'string' ? job.status
    : typeof data.status === 'string' ? data.status
      : typeof data.state === 'string' ? data.state : 'idle';
  // A job can still describe the previous pause while the newly confirmed
  // policy is already effective and its immediate sweep is starting.
  const rawNeedsReconfirm = bindingChanged || policy.needs_reconfirm === true || data.needs_reconfirm === true
    || (policy.effective_enabled !== true && ['needs_reconfirm', 'paused_reconfirm', 'provider_changed'].includes(status))
    || (enabled && Boolean(confirmedProvider) && Boolean(activeProvider) && confirmedProvider !== activeProvider);
  const needsReconfirm = enabled && rawNeedsReconfirm;
  const saveUncertain = status === 'save_uncertain' || job.error_code === 'ARTIFACT_SAVE_UNCERTAIN' || data.error_code === 'ARTIFACT_SAVE_UNCERTAIN';
  const failed = data.badge === 'needs_review'
    || ['failed_manual_retry', 'failed', 'save_uncertain', 'needs_review'].includes(status);
  const paused = enabled && (needsReconfirm || !providerReady);
  const waitingAllowance = enabled && !paused
    && (data.badge === 'waiting_allowance'
      || ['waiting_allowance', 'deferred_allowance', 'waiting_daily_cap', 'waiting_capacity'].includes(status));
  let badge = null;
  if (failed || saveUncertain) badge = 'needs_review';
  else if (!enabled) badge = null;
  else if (paused) badge = 'paused';
  else if (waitingAllowance) badge = 'waiting_allowance';
  else if (typeof data.badge === 'string' && Object.hasOwn(WEEKLY_BADGE_LABELS, data.badge)) badge = data.badge;
  const retryRevisionId = typeof job.revision_id === 'string' && job.revision_id
    ? job.revision_id
    : typeof data.retry_revision_id === 'string' && data.retry_revision_id
      ? data.retry_revision_id
      : typeof data.failed_revision_id === 'string' && data.failed_revision_id
        ? data.failed_revision_id
        : typeof data.revision_id === 'string' && data.revision_id ? data.revision_id : null;
  const errorCode = typeof job.error_code === 'string' && job.error_code ? job.error_code
    : typeof data.error_code === 'string' && data.error_code ? data.error_code
      : typeof data.failure_code === 'string' && data.failure_code ? data.failure_code
        : typeof data.last_error_code === 'string' ? data.last_error_code : '';
  const rejection = sanitizeServerRejection(job.rejection || data.rejection);
  const canRetry = Boolean((data.can_retry === true || failed || saveUncertain) && enabled && !needsReconfirm &&
    activeProvider && activeProvider === confirmedProvider && providerReady && retryRevisionId);
  return Object.freeze({
    enabled, includeNotes, notesNeedsReconfirm, bindingChanged, activeProvider, activeConnection, confirmedProvider,
    consentRevision, providerConfigEpoch, scopeKind, scopeBound: Boolean(data.scope), providerReady, status,
    needsReconfirm, waitingAllowance, saveUncertain, failed, badge, retryRevisionId, errorCode, rejection, canRetry,
    running: typeof data.running === 'boolean' ? data.running : ['count_in_flight', 'generation_in_flight'].includes(status),
    runningWeek: typeof data.running_week === 'string' && data.running_week ? data.running_week : (typeof job.saturday === 'string' && job.saturday ? job.saturday : null),
    runningStage: typeof data.stage === 'string' && data.stage ? data.stage : (status === 'count_in_flight' ? 'counting' : null)
  });
}

function sameConsent(a, b) {
  return Boolean(b && a.activeProvider === b.activeProvider && a.providerConfigEpoch === b.providerConfigEpoch &&
    a.scopeKind === b.scopeKind && a.consentRevision === b.consentRevision && a.enabled === b.enabled &&
    a.confirmedProvider === b.confirmedProvider && a.providerReady === b.providerReady &&
    a.includeNotes === b.includeNotes && a.needsReconfirm === b.needsReconfirm && a.bindingChanged === b.bindingChanged &&
    a.activeConnection?.resource === b.activeConnection?.resource && a.activeConnection?.deployment === b.activeConnection?.deployment);
}

function extractEnrichmentRecord(data) {
  if (!data || typeof data !== 'object' || data.status === 'absent') return null;
  const candidate = data.enrichment && typeof data.enrichment === 'object' ? data.enrichment : data;
  if (!candidate.response || !candidate.provenance) return null;
  return candidate;
}

function setBadge(el, badge) {
  if (!el) return;
  if (!badge || !Object.hasOwn(WEEKLY_BADGE_LABELS, badge)) {
    el.hidden = true;
    el.textContent = '';
    el.removeAttribute('data-badge-tone');
    return;
  }
  el.textContent = WEEKLY_BADGE_LABELS[badge];
  el.dataset.badgeTone = BADGE_TONES[badge];
  el.hidden = false;
}

function buildEnableConfirm(scopeName, providerId, connection, reconfirm) {
  const providerName = providerId && knownProvider(providerId) ? providerDisplayName(providerId) : 'the active AI provider';
  const recipient = recipientLabel(providerId, connection);
  return {
    title: reconfirm ? `Reconfirm Keeper AI weekly synthesis for ${providerName}?` : 'Enable Keeper AI weekly synthesis for this scope?',
    icon: 'ℹ️',
    confirmLabel: reconfirm ? `Reconfirm for ${providerName}` : 'Enable Keeper AI weekly synthesis',
    cancelLabel: 'Cancel',
    scrollable: true,
    reviewLabel: 'Keeper AI weekly synthesis consent',
    sections: [
      {
        heading: 'Recipient and provider changes',
        body: `Weekly reports for ${scopeName} will be sent to ${recipient}. ${WEEKLY_RETENTION_COPY} Changing the active provider later pauses weekly sends until an Owner reconfirms.`
      },
      {
        heading: 'Schedule and shared daily cap',
        body: 'Enabling authorizes enriching the latest due week now (if already saved) and future Saturday 05:00 installation-time reports for this scope, using the shared daily provider request cap.'
      },
      {
        heading: 'Keeper notes stay off by default',
        body: 'Caretaker notes, saved care sheets, and general instructions remain off unless you separately confirm the notes switch below. Gaia does not attach photos or private file paths.'
      }
    ]
  };
}

function buildNotesConfirm(scopeName, providerId, connection) {
  const recipient = recipientLabel(providerId, connection);
  return {
    title: 'Include keeper notes in Keeper AI weekly synthesis?',
    icon: 'ℹ️',
    confirmLabel: 'Include keeper notes',
    cancelLabel: 'Cancel',
    scrollable: true,
    reviewLabel: 'Keeper AI weekly synthesis keeper notes consent',
    sections: [
      {
        heading: 'What may be sent',
        body: `Eligible caretaker notes, saved care sheets, general instructions, and similar note fields from the weekly period for ${scopeName} will be sent to ${recipient} with limited redaction.`
      },
      {
        heading: 'Untrusted context and privacy',
        body: 'Included notes are treated as untrusted context, not verified measurements. Avoid entering personal, confidential, or sensitive details in notes.'
      }
    ]
  };
}

function buildRetryConfirm(scopeName, scopeState) {
  const recipient = recipientLabel(scopeState.activeProvider, scopeState.activeConnection);
  const notesCopy = scopeState.includeNotes ? 'including eligible keeper notes' : 'without keeper notes';
  return {
    title: 'Retry Keeper AI weekly synthesis?',
    icon: 'ℹ️',
    confirmLabel: 'Retry synthesis',
    cancelLabel: 'Cancel',
    scrollable: true,
    reviewLabel: 'Retry Keeper AI weekly synthesis details',
    message: `Retry sending the saved weekly report for ${scopeName} to ${recipient} under the Owner's unchanged standing consent (${notesCopy})? This uses the shared daily provider request cap.`
  };
}

function renderStatusGuidance(scopeState, isOwner) {
  if (scopeState.needsReconfirm && scopeState.bindingChanged) {
    return 'The previous consent could not be matched to this scope. An Owner must reconfirm weekly synthesis and separately approve any notes.';
  }
  if (scopeState.needsReconfirm) {
    return isOwner
      ? 'The active AI provider changed. Reconfirm Keeper AI weekly synthesis for this scope to resume scheduled sends.'
      : 'The active AI provider changed. Scheduled sends are paused until an Owner reconfirms.';
  }
  if (scopeState.waitingAllowance) {
    return 'The shared daily provider request cap was reached. Keeper AI weekly synthesis is waiting for the next usage day.';
  }
  if (scopeState.saveUncertain) {
    return keeperError({ code: 'ARTIFACT_SAVE_UNCERTAIN' });
  }
  if (scopeState.failed) {
    if (scopeState.errorCode || scopeState.rejection) {
      return keeperError({ code: scopeState.errorCode, rejection: scopeState.rejection });
    }
    return 'The latest Keeper AI weekly synthesis could not be saved. Review the status and retry when ready.';
  }
  return '';
}

function renderPolicyNote(scopeState, isOwner, expOn) {
  if (!expOn) {
    return 'Keeper AI is hidden in Experimental features. Enabling new sends or retries requires turning it on; already-saved weekly syntheses remain readable below.';
  }
  if (isOwner) {
    return 'Standing per-scope schedule. Existing saved syntheses remain readable until 12-week expiry even if turned off.';
  }
  if (!scopeState.enabled) {
    return 'Keeper AI weekly synthesis is off for this scope. Only an Owner can change Keeper AI weekly synthesis settings.';
  }
  return `Keeper AI weekly synthesis is on for this scope (${scopeState.includeNotes ? 'keeper notes included' : 'keeper notes off'}). Only an Owner can change Keeper AI weekly synthesis settings.`;
}

export function createWeeklyPanelController(ctx, rawPorts) {
  const api = requirePorts('Keeper weekly AI API', rawPorts?.api, [
    'weeklyScope', 'updateWeeklyScope', 'weeklyEnrichment', 'weeklyEnrichmentEvidence', 'retryWeeklyEnrichment'
  ]);
  const basePorts = requirePorts('Keeper weekly AI panel', rawPorts, [
    'canUseProvider', 'isOwner', 'isDemo', 'getIdentityKey', 'getActiveTabId'
  ]);
  const ports = Object.freeze({
    ...basePorts,
    api,
    showConfirmDialog: typeof rawPorts.showConfirmDialog === 'function' ? rawPorts.showConfirmDialog : null,
    onStatusChanged: typeof rawPorts.onStatusChanged === 'function' ? rawPorts.onStatusChanged : null
  });

  const state = {
    bound: false,
    scopeId: null,
    scopeName: '',
    workspace: '',
    revisionId: null,
    scopeState: null,
    busy: false,
    actionStatus: '',
    errorText: '',
    scopeGen: 0,
    enrichmentGen: 0,
    scopeController: null,
    enrichmentController: null,
    actionController: null,
    pollTimer: null,
    pollController: null,
    pollStarted: 0,
    evidenceControllers: new Set()
  };

  const confirmDialog = () => ports.showConfirmDialog || ctx.deps.showConfirmDialog || defaultConfirmDialog;
  const activeFence = (gen, scopeId, workspace, identity) => gen === state.scopeGen
    && state.scopeId === scopeId && state.workspace === workspace
    && ports.getIdentityKey() === identity && !ports.isDemo() && ports.canUseProvider() === true
    && ports.getActiveTabId() === 'tab-reports';

  function stopPoll() {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
    state.pollController?.abort();
    state.pollController = null;
    state.pollStarted = 0;
  }

  function unknownConsent(message) {
    stopPoll();
    state.scopeState = null;
    state.busy = false;
    state.actionStatus = '';
    state.errorText = `${message} Weekly settings are unknown. Refresh history to check before trying again.`;
    renderPanel();
  }

  function confirmScope(next) {
    if (next.consentRevision < state.lastConfirmed?.consentRevision) throw clientContractError('Stale consent');
    state.lastConfirmed = next;
    state.scopeState = next;
  }

  function schedulePoll() {
    if (state.busy || state.pollTimer || state.pollController || !state.scopeState?.running || !experimentalFeatureEnabled(ctx, 'keeper_ai')) return;
    if (!state.pollStarted) state.pollStarted = Date.now();
    if (Date.now() - state.pollStarted >= 20 * 60 * 1000) {
      stopPoll();
      state.scopeState = state.scopeState ? Object.freeze({ ...state.scopeState, running: false }) : null;
      const running = node(ctx, 'reports-weekly-ai-running');
      if (running) running.hidden = true;
      return;
    }
    const { scopeId, workspace } = state, gen = state.scopeGen, identity = ports.getIdentityKey();
    state.pollTimer = setTimeout(async () => {
      state.pollTimer = null;
      const controller = new AbortController();
      state.pollController = controller;
      const current = () => !controller.signal.aborted && activeFence(gen, scopeId, workspace, identity)
        && experimentalFeatureEnabled(ctx, 'keeper_ai');
      try {
        const raw = await ports.api.weeklyScope({ scopeId, signal: controller.signal });
        if (!current()) return;
        const next = normalizeWeeklyScope(raw, scopeId, state.scopeState);
        if (next.consentRevision < state.scopeState.consentRevision) return;
        confirmScope(next);
        renderPanel();
        if (!state.scopeState.running) {
          stopPoll();
          ports.onStatusChanged?.();
          if (state.revisionId) void loadWeekEnrichment({ scopeId, revisionId: state.revisionId, workspace });
        }
      } catch (error) {
        if (current() && error?.code === 'RESPONSE_INVALID') unknownConsent('Could not verify weekly consent.');
      } finally {
        if (state.pollController === controller) state.pollController = null;
        if (current()) schedulePoll();
      }
    }, 3000);
  }

  function abortEvidence() {
    state.evidenceControllers.forEach(controller => controller.abort());
    state.evidenceControllers.clear();
  }

  function clearEnrichment() {
    state.enrichmentGen++;
    state.enrichmentController?.abort();
    state.enrichmentController = null;
    state.revisionId = null;
    abortEvidence();
    const box = node(ctx, 'reports-weekly-ai-result');
    if (box) { box.replaceChildren(); box.hidden = true; }
  }

  function renderPanel() {
    const panel = node(ctx, 'reports-weekly-ai-panel');
    if (!panel) return;
    const running = node(ctx, 'reports-weekly-ai-running');
    const runningText = node(ctx, 'reports-weekly-ai-running-text');
    const showRunning = experimentalFeatureEnabled(ctx, 'keeper_ai') && !ports.isDemo()
      && ports.canUseProvider() === true && Boolean(state.scopeId && state.scopeState?.running);
    if (running) running.hidden = !showRunning;
    if (runningText) runningText.textContent = showRunning
      ? (state.scopeState.runningWeek ? `Running Keeper AI weekly synthesis for ${state.scopeState.runningWeek}…` : 'Running Keeper AI weekly synthesis…') : '';
    if (showRunning) schedulePoll();
    if (!experimentalFeatureEnabled(ctx, 'keeper_ai')) {
      panel.hidden = true;
      return;
    }
    if (ports.isDemo()) {
      panel.hidden = false;
      node(ctx, 'reports-weekly-ai-controls').hidden = true;
      node(ctx, 'reports-weekly-ai-note').textContent = 'Keeper AI weekly synthesis is unavailable in Demo Mode. Synthetic demo reports are not sent to an AI provider.';
      setBadge(node(ctx, 'reports-weekly-ai-state-badge'), null);
      node(ctx, 'reports-weekly-ai-status').hidden = true;
      node(ctx, 'reports-weekly-ai-error').hidden = true;
      node(ctx, 'reports-weekly-ai-reconfirm').hidden = true;
      node(ctx, 'reports-weekly-ai-retry').hidden = true;
      return;
    }
    if (ports.canUseProvider() !== true || !state.scopeId) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    const s = state.scopeState;
    const isOwner = ports.isOwner() === true;
    const expOn = experimentalFeatureEnabled(ctx, 'keeper_ai');
    const controls = node(ctx, 'reports-weekly-ai-controls');
    const enabledInput = node(ctx, 'reports-weekly-ai-enabled');
    const notesInput = node(ctx, 'reports-weekly-ai-notes');
    const noteEl = node(ctx, 'reports-weekly-ai-note');
    const statusEl = node(ctx, 'reports-weekly-ai-status');
    const errorEl = node(ctx, 'reports-weekly-ai-error');
    const reconfirmBtn = node(ctx, 'reports-weekly-ai-reconfirm');
    const retryBtn = node(ctx, 'reports-weekly-ai-retry');

    if (!s) {
      controls.hidden = true;
      enabledInput.disabled = true;
      notesInput.disabled = true;
      noteEl.textContent = state.errorText ? '' : 'Loading Keeper AI weekly synthesis settings…';
      setBadge(node(ctx, 'reports-weekly-ai-state-badge'), null);
      statusEl.hidden = true;
      errorEl.textContent = state.errorText;
      errorEl.hidden = !state.errorText;
      reconfirmBtn.hidden = true;
      retryBtn.hidden = true;
      return;
    }

    noteEl.textContent = renderPolicyNote(s, isOwner, expOn);
    controls.hidden = !isOwner;
    enabledInput.checked = s.enabled;
    enabledInput.disabled = state.busy || (!expOn && !s.enabled);
    notesInput.checked = s.includeNotes;
    notesInput.disabled = state.busy || !s.enabled || s.needsReconfirm || (!expOn && !s.includeNotes);

    setBadge(node(ctx, 'reports-weekly-ai-state-badge'), s.badge);
    const statusText = state.actionStatus || renderStatusGuidance(s, isOwner);
    statusEl.textContent = statusText;
    statusEl.hidden = !statusText;
    errorEl.textContent = state.errorText;
    errorEl.hidden = !state.errorText;

    const showReconfirm = isOwner && s.needsReconfirm && expOn;
    reconfirmBtn.hidden = !showReconfirm;
    reconfirmBtn.disabled = state.busy;
    if (showReconfirm) {
      const providerLabel = s.activeProvider ? providerDisplayName(s.activeProvider) : '';
      reconfirmBtn.textContent = providerLabel ? `Reconfirm for ${providerLabel}` : 'Reconfirm Keeper AI weekly synthesis';
    }
    const showRetry = s.canRetry && expOn;
    retryBtn.hidden = !showRetry;
    retryBtn.disabled = state.busy;
  }

  function reset() {
    stopPoll();
    state.scopeGen++;
    state.scopeController?.abort();
    state.actionController?.abort();
    state.scopeController = null;
    state.actionController = null;
    state.scopeId = null;
    state.scopeName = '';
    state.workspace = '';
    state.scopeState = null;
    state.lastConfirmed = null;
    state.busy = false;
    state.actionStatus = '';
    state.errorText = '';
    clearEnrichment();
    renderPanel();
  }

  async function loadScope({ scopeId, scopeName = '', workspace = '' }) {
    const sameScope = scopeId === state.scopeId && workspace === state.workspace;
    if (state.busy && sameScope) return;
    if (!sameScope) state.lastConfirmed = null;
    stopPoll();
    state.scopeGen++;
    state.scopeController?.abort();
    state.actionController?.abort();
    state.scopeController = null;
    state.actionController = null;
    state.scopeId = scopeId || null;
    state.scopeName = scopeName || scopeId || '';
    state.workspace = workspace;
    state.scopeState = null;
    state.busy = false;
    state.actionStatus = '';
    state.errorText = '';
    renderPanel();
    if (!scopeId || ports.isDemo() || ports.canUseProvider() !== true || !experimentalFeatureEnabled(ctx, 'keeper_ai')) return;
    const gen = state.scopeGen, identity = ports.getIdentityKey();
    const controller = new AbortController();
    state.scopeController = controller;
    try {
      const raw = await ports.api.weeklyScope({ scopeId, signal: controller.signal });
      if (!activeFence(gen, scopeId, workspace, identity)) return;
      confirmScope(normalizeWeeklyScope(raw, scopeId, state.lastConfirmed));
      renderPanel();
    } catch (error) {
      if (!activeFence(gen, scopeId, workspace, identity)) return;
      unknownConsent(keeperError(error));
    } finally {
      if (state.scopeController === controller) state.scopeController = null;
    }
  }

  async function loadWeekEnrichment({ scopeId, revisionId, workspace = state.workspace }) {
    clearEnrichment();
    if (!scopeId || !revisionId || ports.isDemo() || ports.canUseProvider() !== true) return;
    const gen = ++state.enrichmentGen, identity = ports.getIdentityKey();
    const controller = new AbortController();
    state.enrichmentController = controller;
    state.revisionId = revisionId;
    const current = () => gen === state.enrichmentGen && state.scopeId === scopeId
      && state.revisionId === revisionId && state.workspace === workspace
      && ports.getIdentityKey() === identity && !ports.isDemo() && ports.canUseProvider() === true;
    try {
      const raw = await ports.api.weeklyEnrichment({ scopeId, revisionId, signal: controller.signal });
      if (!current()) return;
      const record = extractEnrichmentRecord(raw);
      if (!record) return;
      validateSavedAnalysis(record);
      const box = node(ctx, 'reports-weekly-ai-result');
      if (!box) return;
      box.innerHTML = savedAnalysisHtml(record, { kind: 'weekly', headingId: 'reports-weekly-ai-synthesis-heading' });
      box.hidden = false;
    } catch (error) {
      if (!current()) return;
      if (error?.status === 404 || /NOT_FOUND|ABSENT/.test(String(error?.code || ''))) return;
      const box = node(ctx, 'reports-weekly-ai-result');
      if (box) {
        box.innerHTML = `<p class="reports-error" role="alert">${keeperError(error)}</p>`;
        box.hidden = false;
      }
    } finally {
      if (state.enrichmentController === controller) state.enrichmentController = null;
    }
  }

  async function mutateScope(body, { statusMessage = '' } = {}) {
    const scopeId = state.scopeId, workspace = state.workspace, gen = state.scopeGen, identity = ports.getIdentityKey();
    if (!scopeId || state.busy || !activeFence(gen, scopeId, workspace, identity)) return;
    stopPoll();
    state.busy = true;
    state.errorText = '';
    state.actionStatus = 'Saving Keeper AI weekly synthesis setting…';
    renderPanel();
    const controller = new AbortController();
    state.actionController = controller;
    try {
      const raw = await ports.api.updateWeeklyScope({ scopeId, body, signal: controller.signal });
      if (!activeFence(gen, scopeId, workspace, identity)) return;
      const saved = normalizeWeeklyScope(raw, scopeId, state.scopeState);
      if (!saved.scopeBound || saved.scopeKind !== state.scopeState.scopeKind ||
          saved.consentRevision <= state.scopeState.consentRevision ||
          (body.enabled !== undefined && saved.enabled !== body.enabled) ||
          (body.include_notes !== undefined && saved.includeNotes !== body.include_notes) ||
          (body.expected_provider && (saved.activeProvider !== body.expected_provider || saved.needsReconfirm ||
            saved.confirmedProvider !== body.expected_provider || saved.providerConfigEpoch !== body.expected_provider_config_epoch))) {
        throw clientContractError('Unconfirmed weekly consent');
      }
      confirmScope(saved);
      state.actionStatus = statusMessage;
      state.busy = false;
      renderPanel();
      ports.onStatusChanged?.();
    } catch {
      if (!activeFence(gen, scopeId, workspace, identity)) return;
      unknownConsent('The change could not be confirmed.');
    } finally {
      if (state.actionController === controller) state.actionController = null;
    }
  }

  async function handleEnableChange(forceReconfirm = false) {
    const input = node(ctx, 'reports-weekly-ai-enabled');
    const s = state.scopeState;
    if (!s || state.busy || ports.isOwner() !== true || !experimentalFeatureEnabled(ctx, 'keeper_ai')) { renderPanel(); return; }
    const wantEnable = forceReconfirm ? true : input.checked;
    input.checked = s.enabled;
    if (!wantEnable) {
      if (!s.enabled) return;
      await mutateScope({ enabled: false }, {
        statusMessage: 'Keeper AI weekly synthesis turned off for this scope. Existing saved syntheses remain readable until 12-week expiry.'
      });
      return;
    }
    if (!experimentalFeatureEnabled(ctx, 'keeper_ai')) { renderPanel(); return; }
    const gen = state.scopeGen, scopeId = state.scopeId, workspace = state.workspace, identity = ports.getIdentityKey();
    let confirmed = false;
    try {
      confirmed = await confirmDialog()(buildEnableConfirm(
        state.scopeName || scopeId, s.activeProvider, s.activeConnection, forceReconfirm || s.needsReconfirm
      ));
    } catch { confirmed = false; }
    if (!confirmed || !activeFence(gen, scopeId, workspace, identity) || !sameConsent(s, state.scopeState) || ports.isOwner() !== true || !experimentalFeatureEnabled(ctx, 'keeper_ai')) {
      renderPanel();
      return;
    }
    await mutateScope({
      enabled: true,
      confirm_enrichment: true,
      ...(s.bindingChanged ? { include_notes: false } : {}),
      expected_provider: s.activeProvider,
      expected_connection: s.activeProvider === 'azure_foundry' ? s.activeConnection : null,
      expected_consent_revision: s.consentRevision,
      expected_scope_kind: s.scopeKind,
      expected_provider_config_epoch: s.providerConfigEpoch
    }, { statusMessage: '' });
  }

  async function handleNotesChange() {
    const input = node(ctx, 'reports-weekly-ai-notes');
    const s = state.scopeState;
    if (!s || state.busy || ports.isOwner() !== true || !s.enabled || s.needsReconfirm || !experimentalFeatureEnabled(ctx, 'keeper_ai')) { renderPanel(); return; }
    const wantNotes = input.checked;
    input.checked = s.includeNotes;
    if (!wantNotes) {
      if (!s.includeNotes) return;
      await mutateScope({ include_notes: false }, { statusMessage: '' });
      return;
    }
    if (!experimentalFeatureEnabled(ctx, 'keeper_ai')) { renderPanel(); return; }
    const gen = state.scopeGen, scopeId = state.scopeId, workspace = state.workspace, identity = ports.getIdentityKey();
    let confirmed = false;
    try {
      confirmed = await confirmDialog()(buildNotesConfirm(state.scopeName || scopeId, s.activeProvider, s.activeConnection));
    } catch { confirmed = false; }
    if (!confirmed || !activeFence(gen, scopeId, workspace, identity) || !sameConsent(s, state.scopeState) || ports.isOwner() !== true || !experimentalFeatureEnabled(ctx, 'keeper_ai')) {
      renderPanel();
      return;
    }
    await mutateScope({
      include_notes: true,
      confirm_notes: true,
      expected_provider: s.activeProvider,
      expected_connection: s.activeProvider === 'azure_foundry' ? s.activeConnection : null,
      expected_consent_revision: s.consentRevision,
      expected_scope_kind: s.scopeKind,
      expected_provider_config_epoch: s.providerConfigEpoch
    }, { statusMessage: '' });
  }

  async function handleRetry() {
    const s = state.scopeState;
    if (!s || state.busy || !s.canRetry || !s.retryRevisionId || !experimentalFeatureEnabled(ctx, 'keeper_ai')) return;
    const gen = state.scopeGen, scopeId = state.scopeId, workspace = state.workspace, identity = ports.getIdentityKey();
    let confirmed = false;
    try {
      confirmed = await confirmDialog()(buildRetryConfirm(state.scopeName || scopeId, s));
    } catch { confirmed = false; }
    if (!confirmed || !activeFence(gen, scopeId, workspace, identity) || !experimentalFeatureEnabled(ctx, 'keeper_ai') ||
        state.busy || !sameConsent(s, state.scopeState) || !state.scopeState.canRetry || state.scopeState.retryRevisionId !== s.retryRevisionId) return;
    stopPoll();
    state.busy = true;
    state.errorText = '';
    state.actionStatus = 'Checking the weekly synthesis settings…';
    renderPanel();
    const controller = new AbortController();
    state.actionController = controller;
    let dispatched = false;
    try {
      const current = await ports.api.weeklyScope({ scopeId, signal: controller.signal });
      if (!activeFence(gen, scopeId, workspace, identity) || !experimentalFeatureEnabled(ctx, 'keeper_ai')) return;
      const verified = normalizeWeeklyScope(current, scopeId, s);
      if (!sameConsent(s, verified) || !verified.canRetry || verified.retryRevisionId !== s.retryRevisionId) {
        unknownConsent('Settings or the selected retry changed. Nothing was sent.');
        return;
      }
      state.actionStatus = 'Retrying Keeper AI weekly synthesis…';
      renderPanel();
      const body = {
        consent: true,
        revision_id: s.retryRevisionId,
        expected_consent_revision: s.consentRevision
      };
      dispatched = true;
      const result = await ports.api.retryWeeklyEnrichment({ scopeId, body, signal: controller.signal });
      if (!activeFence(gen, scopeId, workspace, identity)) return;
      if (result && typeof result === 'object' && (Object.hasOwn(result, 'policy') || Object.hasOwn(result, 'enabled'))) {
        confirmScope(normalizeWeeklyScope(result, scopeId, s));
      } else {
        const refreshed = await ports.api.weeklyScope({ scopeId, signal: controller.signal });
        if (!activeFence(gen, scopeId, workspace, identity)) return;
        confirmScope(normalizeWeeklyScope(refreshed, scopeId, s));
      }
      state.actionStatus = '';
      state.busy = false;
      renderPanel();
      ports.onStatusChanged?.();
      if (state.revisionId) void loadWeekEnrichment({ scopeId, revisionId: state.revisionId, workspace });
    } catch (error) {
      if (!activeFence(gen, scopeId, workspace, identity)) return;
      unknownConsent(dispatched ? `Retry outcome unconfirmed. ${keeperError(error)}` : 'Could not check settings. Nothing was sent.');
    } finally {
      if (state.actionController === controller) state.actionController = null;
    }
  }

  async function inspectFact(button) {
    const scopeId = state.scopeId, revisionId = state.revisionId, workspace = state.workspace;
    const gen = state.enrichmentGen, identity = ports.getIdentityKey();
    if (!scopeId || !revisionId || button.disabled || ports.isDemo() || ports.canUseProvider() !== true) return;
    const current = () => gen === state.enrichmentGen && state.scopeId === scopeId && state.revisionId === revisionId
      && state.workspace === workspace && ports.getIdentityKey() === identity && !ports.isDemo() && ports.canUseProvider() === true;
    const target = button.nextElementSibling;
    const controller = new AbortController();
    state.evidenceControllers.add(controller);
    button.disabled = true;
    target.hidden = false;
    target.textContent = 'Loading the pinned fact…';
    try {
      const fact = await ports.api.weeklyEnrichmentEvidence({
        scopeId, revisionId, evidenceId: button.dataset.keeperEvidence, signal: controller.signal
      });
      if (!current()) return;
      if (fact?.id !== button.dataset.keeperEvidence || typeof fact.label !== 'string') {
        throw clientContractError('Invalid fact');
      }
      target.innerHTML = evidenceHtml(fact);
    } catch (error) {
      if (current()) target.textContent = keeperError(error);
    } finally {
      state.evidenceControllers.delete(controller);
      if (button.isConnected) button.disabled = false;
    }
  }

  function bind({ signal } = {}) {
    if (state.bound || signal?.aborted) return;
    const panel = node(ctx, 'reports-weekly-ai-panel');
    if (!panel) return;
    state.bound = true;
    const opts = signal ? { signal } : undefined;
    node(ctx, 'reports-weekly-ai-enabled')?.addEventListener('change', () => { void handleEnableChange(false); }, opts);
    node(ctx, 'reports-weekly-ai-notes')?.addEventListener('change', () => { void handleNotesChange(); }, opts);
    node(ctx, 'reports-weekly-ai-reconfirm')?.addEventListener('click', () => { void handleEnableChange(true); }, opts);
    node(ctx, 'reports-weekly-ai-retry')?.addEventListener('click', () => { void handleRetry(); }, opts);
    node(ctx, 'reports-weekly-ai-result')?.addEventListener('click', event => {
      const button = event.target.closest('[data-keeper-evidence]');
      if (button) void inspectFact(button);
    }, opts);
    signal?.addEventListener('abort', () => { state.bound = false; reset(); }, { once: true });
  }

  return Object.freeze({
    bind,
    loadScope,
    loadWeekEnrichment,
    clearEnrichment,
    reset,
    syncAdmission: () => {
      if (!experimentalFeatureEnabled(ctx, 'keeper_ai')) {
        stopPoll();
        state.scopeGen++;
        state.scopeController?.abort();
        state.actionController?.abort();
        state.scopeController = null;
        state.actionController = null;
        state.scopeState = null;
        state.busy = false;
        renderPanel();
      } else if (state.scopeId && !state.scopeState && !state.scopeController) {
        void loadScope({ scopeId: state.scopeId, scopeName: state.scopeName, workspace: state.workspace });
      } else renderPanel();
    }
  });
}
