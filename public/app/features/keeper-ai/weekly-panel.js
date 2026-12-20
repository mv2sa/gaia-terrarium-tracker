import { requirePorts } from '../../core/ports.js';
import { experimentalFeatureEnabled } from '../../core/experimental-access.js';
import { showConfirmDialog as defaultConfirmDialog } from '../../../components.js';
import { clientContractError, sanitizeServerRejection } from './api.js';
import { evidenceHtml } from './evidence.js';
import { keeperError, savedAnalysisHtml, validateSavedAnalysis } from './presentation.js';
import { hostedProvider, knownProvider, providerDisplayName } from './providers.js';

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
    && typeof value.resource === 'string' && /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/.test(value.resource)
    && typeof value.deployment === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value.deployment)
    ? Object.freeze({ resource: value.resource, deployment: value.deployment })
    : null;
}

function recipientLabel(providerId, connection = null) {
  if (!providerId || !knownProvider(providerId)) return 'the active AI provider';
  if (providerId === 'azure_foundry' && connection) {
    return `your Azure AI Foundry deployment "${connection.deployment}" on resource "${connection.resource}" (Microsoft Azure)`;
  }
  return hostedProvider(providerId)?.recipient ?? providerDisplayName(providerId);
}

function sameConnection(a, b) {
  return a == null ? b == null : a.resource === b?.resource && a.deployment === b?.deployment;
}

function recipientMatches(next, expected) {
  return next.scopeKind === expected.expected_scope_kind && (!expected.expected_provider || (
    next.activeProvider === expected.expected_provider && next.providerConfigEpoch === expected.expected_provider_config_epoch &&
    sameConnection(next.activeConnection, expected.expected_connection)));
}

function normalizeWeeklyScope(raw, scopeId, registry) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const policy = data.policy;
  const selected = registry?.filter(item => item.id === scopeId) || [];
  const scopeKind = selected[0]?.role === 'reference' ? 'reference' : 'enclosure';
  if (selected.length !== 1 || data.scope?.id !== scopeId || data.scope.kind !== scopeKind ||
      !policy || policy.state === 'unavailable' || !Number.isSafeInteger(policy.consent_revision) || policy.consent_revision < 0 ||
      !Number.isSafeInteger(data.provider_config_epoch) || data.provider_config_epoch < 0 ||
      typeof policy.enabled !== 'boolean' || typeof policy.include_notes !== 'boolean') {
    throw clientContractError('Weekly consent unavailable');
  }
  const job = data.job || {};
  const enabled = policy.enabled === true;
  const bindingChanged = policy.binding_valid === false || policy.scope_kind_matches === false;
  const notesNeedsReconfirm = policy.notes_needs_reconfirm === true;
  const activeProvider = data.active_provider;
  const activeConnection = activeProvider === 'azure_foundry'
    ? validAzureConnection(data.active_connection)
    : null;
  const confirmedProvider = policy.consented_provider;
  const recipientAvailable = knownProvider(activeProvider) && (activeProvider !== 'azure_foundry' || Boolean(activeConnection));
  if ((activeProvider !== null && !knownProvider(activeProvider)) ||
      (activeProvider === 'azure_foundry' ? !activeConnection && (data.provider_ready || data.active_connection != null) : data.active_connection != null) ||
      (enabled && !policy.needs_reconfirm && !bindingChanged && (!knownProvider(confirmedProvider) ||
        (activeProvider === confirmedProvider && !sameConnection(activeConnection, policy.consented_connection))))) {
    throw clientContractError('Weekly recipient unavailable');
  }
  const consentRevision = policy.consent_revision, providerConfigEpoch = data.provider_config_epoch;
  const providerReady = recipientAvailable && data.provider_ready === true;
  const status = typeof job.status === 'string' ? job.status : 'idle';
  // A job can still describe the previous pause while the newly confirmed
  // policy is already effective and its immediate sweep is starting.
  const rawNeedsReconfirm = bindingChanged || policy.needs_reconfirm === true || data.needs_reconfirm === true
    || (policy.effective_enabled !== true && ['needs_reconfirm', 'paused_reconfirm', 'provider_changed'].includes(status))
    || (enabled && Boolean(confirmedProvider) && Boolean(activeProvider) && confirmedProvider !== activeProvider);
  const needsReconfirm = enabled && (rawNeedsReconfirm || !recipientAvailable || policy.effective_enabled === false);
  const includeNotes = enabled && !needsReconfirm && policy.include_notes && !notesNeedsReconfirm && policy.effective_include_notes !== false;
  const saveUncertain = status === 'save_uncertain' || job.error_code === 'ARTIFACT_SAVE_UNCERTAIN' || data.error_code === 'ARTIFACT_SAVE_UNCERTAIN';
  const failed = ['failed_manual_retry', 'failed', 'save_uncertain', 'needs_review'].includes(status);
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
  const revision = typeof job.revision_id === 'string' && /^weekly-(enclosure|reference)-(\d{4}-\d\d-\d\d)-\d{13}$/.exec(job.revision_id);
  const retryWeek = revision && revision[1] === scopeKind && (!job.saturday || job.saturday === revision[2]) &&
    new Date(revision[2]).getUTCDay() === 6 && new Date(revision[2]).toISOString().startsWith(revision[2]) ? revision[2] : null;
  const retryRevisionId = retryWeek ? job.revision_id : null;
  const errorCode = [job.error_code, data.error_code, data.failure_code, data.last_error_code]
    .find(code => typeof code === 'string' && code) || '';
  const rejection = sanitizeServerRejection(job.rejection || data.rejection);
  const canRetry = Boolean(data.can_retry === true && !data.running && ['failed_manual_retry', 'save_uncertain'].includes(job.status) && enabled && !needsReconfirm &&
    activeProvider && activeProvider === confirmedProvider && providerReady && retryRevisionId);
  return Object.freeze({
    enabled, includeNotes, bindingChanged, activeProvider, activeConnection, confirmedProvider,
    consentRevision, providerConfigEpoch, scopeKind, recipientAvailable, providerReady, retryWeek,
    needsReconfirm, waitingAllowance, saveUncertain, failed, badge, retryRevisionId, errorCode, rejection, canRetry,
    running: typeof data.running === 'boolean' ? data.running : ['count_in_flight', 'generation_in_flight'].includes(status),
    runningWeek: typeof data.running_week === 'string' && data.running_week ? data.running_week : (typeof job.saturday === 'string' && job.saturday ? job.saturday : null)
  });
}

function sameConsent(a, b) {
  return Boolean(b && a.activeProvider === b.activeProvider && a.providerConfigEpoch === b.providerConfigEpoch &&
    a.scopeKind === b.scopeKind && a.consentRevision === b.consentRevision && a.enabled === b.enabled &&
    a.confirmedProvider === b.confirmedProvider && a.providerReady === b.providerReady &&
    a.includeNotes === b.includeNotes && a.needsReconfirm === b.needsReconfirm && a.bindingChanged === b.bindingChanged &&
    sameConnection(a.activeConnection, b.activeConnection));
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
    message: `Retry sending the saved weekly report for ${scopeName}, scheduled ${scopeState.retryWeek}, to ${recipient} under the Owner's unchanged standing consent (${notesCopy})? This uses the shared daily provider request cap.`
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
  if (scopeState.saveUncertain) return 'Save unconfirmed. Refresh weekly history to check for a saved synthesis.';
  if (scopeState.failed) {
    if (!scopeState.canRetry) return 'Retry unavailable. Refresh weekly history to check the saved report.';
    if (scopeState.errorCode || scopeState.rejection) {
      return keeperError({ code: scopeState.errorCode, rejection: scopeState.rejection });
    }
    return 'The latest Keeper AI weekly synthesis could not be saved. Review the status and retry when ready.';
  }
  if (scopeState.badge === 'needs_review') return 'Check the weekly report status. No synthesis retry is available.';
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

  function unknownConsent(message, fallback = 'Refresh history before trying again.') {
    stopPoll();
    state.scopeState = null;
    state.busy = false;
    state.actionStatus = '';
    const guidance = pending.has(consentKey())
      ? 'Refresh history to check. Stopping changes blocks all pending edits to this version, including opt-outs in other tabs. Saved choices and sends in progress stay in effect.'
      : fallback;
    state.errorText = `${message ? `${message} ` : ''}Weekly settings are unknown. ${guidance}`;
    renderPanel();
  }

  // Keep the revision and recipient across tab and scope changes, without
  // putting Keeper AI settings in browser storage. A newer revision prevents
  // the original compare-and-set from committing after the confirming read.
  const pending = new Map();
  const consentKey = () => JSON.stringify([ports.getIdentityKey(), state.scopeId,
    ctx.state.terrariumsRegistry?.find(item => item.id === state.scopeId)?.role === 'reference' ? 'reference' : 'enclosure']);
  const normalize = raw => normalizeWeeklyScope(raw, state.scopeId, ctx.state.terrariumsRegistry);
  function confirmScope(next) {
    if (next.consentRevision < state.lastConfirmed?.consentRevision) throw clientContractError('Stale consent');
    const key = consentKey(), prior = pending.get(key);
    if (prior && (next.consentRevision <= prior.expected_consent_revision || !recipientMatches(next, prior))) {
      throw clientContractError('Unconfirmed consent');
    }
    pending.delete(key);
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
        const next = normalize(raw);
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
    const resolve = node(ctx, 'reports-weekly-ai-resolve');
    if (resolve) resolve.hidden = state.busy || !state.errorText || !pending.has(consentKey()) || !ports.isOwner() || ports.isDemo();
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
    enabledInput.disabled = state.busy || ((!expOn || !s.recipientAvailable) && !s.enabled);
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
    reconfirmBtn.disabled = state.busy || !s.recipientAvailable;
    if (showReconfirm) {
      const providerLabel = s.activeProvider ? providerDisplayName(s.activeProvider) : '';
      reconfirmBtn.textContent = providerLabel ? `Reconfirm for ${providerLabel}` : 'Reconfirm Keeper AI weekly synthesis';
    }
    const showRetry = s.canRetry && expOn;
    retryBtn.hidden = !showRetry;
    retryBtn.disabled = state.busy;
  }

  function resetScopeRequests() {
    stopPoll();
    state.scopeGen++;
    state.scopeController?.abort();
    state.actionController?.abort();
    state.scopeController = null;
    state.actionController = null;
    state.scopeState = null;
    state.busy = false;
    state.actionStatus = '';
    state.errorText = '';
  }

  function reset() {
    resetScopeRequests();
    state.scopeId = null;
    state.scopeName = '';
    state.workspace = '';
    state.lastConfirmed = null;
    clearEnrichment();
    renderPanel();
  }

  async function loadScope({ scopeId, scopeName = '', workspace = '' }) {
    const sameScope = scopeId === state.scopeId && workspace === state.workspace;
    if (state.busy && sameScope) return;
    if (!sameScope) state.lastConfirmed = null;
    resetScopeRequests();
    state.scopeId = scopeId || null;
    state.scopeName = scopeName || scopeId || '';
    state.workspace = workspace;
    renderPanel();
    if (!scopeId || ports.isDemo() || ports.canUseProvider() !== true || !experimentalFeatureEnabled(ctx, 'keeper_ai')) return;
    const gen = state.scopeGen, identity = ports.getIdentityKey();
    const controller = new AbortController();
    state.scopeController = controller;
    try {
      const raw = await ports.api.weeklyScope({ scopeId, signal: controller.signal });
      if (!activeFence(gen, scopeId, workspace, identity)) return;
      confirmScope(normalize(raw));
      renderPanel();
    } catch (error) {
      if (!activeFence(gen, scopeId, workspace, identity)) return;
      unknownConsent(error?.code === 'RESPONSE_INVALID' ? '' : keeperError(error));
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
    const key = consentKey();
    const settling = Object.hasOwn(body, 'settle_consent_revision');
    if (!settling) {
      body = { ...body, expected_consent_revision: state.scopeState.consentRevision, expected_scope_kind: state.scopeState.scopeKind };
      pending.set(key, body);
    }
    try {
      const raw = await ports.api.updateWeeklyScope({ scopeId, body, signal: controller.signal });
      if (!activeFence(gen, scopeId, workspace, identity)) return;
      const saved = normalize(raw);
      if (settling && (raw.settled_consent_revision !== body.settle_consent_revision || raw.enrichment_triggered !== false ||
          saved.consentRevision <= body.settle_consent_revision)) throw clientContractError('Unconfirmed settlement');
      if (settling && !recipientMatches(saved, pending.get(key))) {
        pending.delete(key);
        unknownConsent('The recipient changed. Check its current settings.');
        return;
      }
      if (!recipientMatches(saved, body) ||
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
    } catch (error) {
      if (!activeFence(gen, scopeId, workspace, identity)) return;
      if (!settling && [400, 403, 409].includes(error?.status) && error.code !== 'RESPONSE_INVALID') pending.delete(key);
      const optOut = body.enabled === false || (body.include_notes === false && body.enabled !== true);
      if (optOut && error?.code === 'CONSENT_STALE' && error.status === 409) {
        unknownConsent('Your opt-out was not saved.', 'Notes may still be shared. Refresh history and turn it off again.');
      } else unknownConsent(error?.code && !['RESPONSE_INVALID', 'TIMEOUT'].includes(error.code) ? keeperError(error) : '');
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
    if (!s.recipientAvailable || !experimentalFeatureEnabled(ctx, 'keeper_ai')) { renderPanel(); return; }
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

  function retryUnavailable(scope) {
    confirmScope(Object.freeze({ ...scope, canRetry: false }));
    state.actionStatus = 'This retry is no longer available. Nothing was sent. Refresh weekly history.';
    state.busy = false;
    renderPanel();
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
    let stage = 'checking';
    try {
      const current = await ports.api.weeklyScope({ scopeId, signal: controller.signal });
      if (!activeFence(gen, scopeId, workspace, identity) || !experimentalFeatureEnabled(ctx, 'keeper_ai')) return;
      const verified = normalize(current);
      if (!sameConsent(s, verified)) {
        unknownConsent('Settings or the selected retry changed. Nothing was sent.');
        return;
      }
      if (!verified.canRetry || verified.retryRevisionId !== s.retryRevisionId) return retryUnavailable(verified);
      state.actionStatus = 'Retrying Keeper AI weekly synthesis…';
      renderPanel();
      const body = {
        consent: true,
        revision_id: s.retryRevisionId,
        expected_consent_revision: s.consentRevision
      };
      stage = 'posting';
      const result = await ports.api.retryWeeklyEnrichment({ scopeId, body, signal: controller.signal });
      if (!activeFence(gen, scopeId, workspace, identity)) return;
      stage = 'refreshing';
      if (result && typeof result === 'object' && (Object.hasOwn(result, 'policy') || Object.hasOwn(result, 'enabled'))) {
        confirmScope(normalize(result));
      } else {
        const refreshed = await ports.api.weeklyScope({ scopeId, signal: controller.signal });
        if (!activeFence(gen, scopeId, workspace, identity)) return;
        confirmScope(normalize(refreshed));
      }
      state.actionStatus = '';
      state.busy = false;
      renderPanel();
      ports.onStatusChanged?.();
      if (state.revisionId) void loadWeekEnrichment({ scopeId, revisionId: state.revisionId, workspace });
    } catch (error) {
      if (!activeFence(gen, scopeId, workspace, identity)) return;
      if (stage === 'posting' && error?.code === 'REPORT_WEEKLY_ABSENT' && error.status === 404) return retryUnavailable(s);
      unknownConsent(stage === 'checking' ? 'Could not check settings. Nothing was sent.' : `Retry outcome unconfirmed. ${keeperError(error)}`);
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
    node(ctx, 'reports-weekly-ai-resolve')?.addEventListener('click', () => {
      const prior = pending.get(consentKey());
      if (!prior || !ports.isOwner() || !experimentalFeatureEnabled(ctx, 'keeper_ai')) return;
      void mutateScope({ settle_consent_revision: prior.expected_consent_revision, expected_scope_kind: prior.expected_scope_kind });
    }, opts);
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
        resetScopeRequests();
        renderPanel();
      } else if (state.scopeId && !state.scopeState && !state.scopeController) {
        void loadScope({ scopeId: state.scopeId, scopeName: state.scopeName, workspace: state.workspace });
      } else renderPanel();
    }
  });
}
