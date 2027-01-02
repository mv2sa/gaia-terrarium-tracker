import {
  attemptIsUnresolved,
  attemptPhaseCopy,
  attemptReconciliationCopy,
  attemptStatusCopy,
  catalogStatusCopy,
  destinationReconciliationBlockedCopy,
  destinationRiskCopy,
  destinationAttemptRequestBinding,
  formatDestinationBytes,
  renderDestinationOptions,
  sourceStatusCopy
} from './destinations-view.js';

function setHidden(element, hidden) {
  if (element && element.hidden !== hidden) element.hidden = hidden;
}

function receiptCopy(attempt) {
  if (attempt.receipt) {
    return `Receipt recorded · ${formatDestinationBytes(attempt.receipt.bytes)} · SHA-256 ${attempt.receipt.sha256}. Filesystem independence remains unverified.`;
  }
  return attempt.reconciliation_required
    ? 'No confirmed completion receipt is available. Keep this same attempt for reconciliation.'
    : 'No completion receipt has been recorded yet.';
}

function setAttemptDetails(elements, attempt) {
  elements.attemptTarget.textContent = `${attempt.destination.label} · ${attempt.destination.kind === 'mounted' ? 'Mounted' : 'Local'}`;
  elements.attemptPhase.textContent = attemptPhaseCopy(attempt.phase);
  elements.attemptSource.textContent = `${attempt.source.job_id} · ${formatDestinationBytes(attempt.source.bytes)} · SHA-256 ${attempt.source.sha256}`;
  elements.attemptCopied.textContent = `${formatDestinationBytes(attempt.copied_bytes)} of ${formatDestinationBytes(attempt.source.bytes)}`;
  elements.attemptReceipt.textContent = receiptCopy(attempt);
}

function renderDestinationSource(elements, model, preparationAvailable) {
  const summary = sourceStatusCopy(model.sourceState, model.source, { preparationAvailable, sourceScope: model.sourceScope });
  if (elements.sourceStatus.textContent !== summary) elements.sourceStatus.textContent = summary;
  setHidden(elements.sourceDetails, !model.source);
  if (!model.source) {
    elements.sourceDetails.open = false;
    return;
  }
  elements.sourceJob.textContent = model.source.job_id;
  elements.sourceHash.textContent = model.source.sha256;
  elements.sourceBytes.textContent = formatDestinationBytes(model.source.bytes);
  elements.sourceEncryption.textContent = model.source.encryption === 'managed'
    ? 'Managed ciphertext · not decrypted or re-encrypted.'
    : 'Plain archive · unencrypted, as explicitly selected above.';
}

export function renderDestinationPanel(documentRef, elements, model, callbacks) {
  if (!elements.root) return;
  const permitted = callbacks.allowed();
  model.lastAllowed = permitted;
  setHidden(elements.root, !permitted);
  elements.root.dataset.state = !permitted ? 'unavailable' : model.currentAttempt?.status || model.sourceState;
  elements.root.setAttribute('aria-busy', String(model.catalogFreshness === 'loading' || model.busy || model.cancelBusy));
  const binding = callbacks.currentReconciliationBinding();
  const blockedCopy = binding
    ? destinationReconciliationBlockedCopy(binding, model.catalog, model.catalogFreshness) : '';
  const status = model.notice || blockedCopy || catalogStatusCopy(model.catalog, model.catalogFreshness);
  if (elements.status.textContent !== status) elements.status.textContent = status;
  const warning = model.catalog?.state === 'disabled' || model.catalog?.state === 'invalid-configuration'
    || model.catalogFreshness === 'unavailable' || Boolean(model.notice);
  if (elements.status.dataset.tone !== (warning ? 'warning' : 'info')) {
    elements.status.dataset.tone = warning ? 'warning' : 'info';
  }
  renderDestinationSource(elements, model, callbacks.preparationAvailable);
  renderDestinationOptions(documentRef, elements.destinations, model.catalog?.destinations || [], model.selectedId);
  const risk = callbacks.currentRisk();
  elements.risk.textContent = destinationRiskCopy(risk);
  elements.risk.dataset.condition = risk || 'unavailable';
  const hasUnresolved = callbacks.hasUnresolvedAttempt();
  elements.destinations.disabled = !permitted || model.catalogFreshness !== 'fresh' || model.sourceState !== 'ready'
    || !model.source || model.busy || model.cancelBusy || hasUnresolved || model.requestBinding !== null;
  elements.riskAck.checked = model.acknowledgedRisk;
  elements.riskAck.disabled = !risk || model.busy || model.cancelBusy || hasUnresolved || model.requestBinding !== null;
  const canReconcileRequest = callbacks.canReconcile();
  const reconciliationNeeded = Boolean(model.requestBinding) || attemptIsUnresolved(model.currentAttempt);
  elements.copy.textContent = model.busy
    ? model.reconciliationKind === 'source-release' ? 'Reconciling source cleanup…'
      : model.reconciliationKind ? 'Reconciling same attempt…' : 'Sending copy request…'
    : reconciliationNeeded ? attemptReconciliationCopy(model.currentAttempt)
      : 'Copy this archive';
  elements.copy.disabled = reconciliationNeeded ? !canReconcileRequest : !callbacks.canCopy();
  elements.refresh.disabled = !permitted || model.catalogFreshness === 'loading' || model.busy || model.cancelBusy;
  renderDestinationAttempt(elements, model);
  renderDestinationPending(documentRef, elements, model, {
    canCancel: callbacks.canCancel,
    canReconcile: callbacks.canReconcileStoredAttempt,
    blockedCopy: attempt => destinationReconciliationBlockedCopy(destinationAttemptRequestBinding(attempt),
      model.catalog, model.catalogFreshness)
  });
  callbacks.onStateChange?.();
}

function renderDestinationAttempt(elements, model) {
  const attempt = model.currentAttempt;
  const showUnansweredRequest = Boolean(model.requestBinding && model.submissionUncertain && !attempt);
  setHidden(elements.attempt, !attempt && !showUnansweredRequest);
  if (!attempt && !showUnansweredRequest) elements.attemptInspection.open = false;
  setHidden(elements.attemptRefresh, !attempt);
  setHidden(elements.cancel, !attempt?.cancel_available);
  elements.cancel.disabled = model.busy || model.cancelBusy || !attempt?.cancel_available;

  if (showUnansweredRequest) {
    elements.attemptStatus.textContent = 'The response was not confirmed. The server may still be copying or may have finished. Reconcile the same request; this browser status does not cancel server work.';
    elements.attemptPhase.textContent = 'Attempt details are not yet available.';
    elements.attemptTarget.textContent = model.requestBinding.destination_id;
    elements.attemptSource.textContent = `${model.requestBinding.source_job_id} · ${formatDestinationBytes(model.requestBinding.bytes)} · SHA-256 ${model.requestBinding.sha256}`;
    elements.attemptCopied.textContent = 'Status not confirmed';
    elements.attemptReceipt.textContent = 'No receipt has been confirmed in this browser.';
  }

  if (attempt) {
    elements.attemptStatus.textContent = attemptStatusCopy(attempt);
    setAttemptDetails(elements, attempt);
  }

  const inProgress = Boolean(attempt && ['accepted', 'copying', 'verifying', 'cancel-requested'].includes(attempt.status));
  setHidden(elements.progress, !inProgress);
  if (inProgress) {
    elements.progressBar.max = attempt.source.bytes;
    elements.progressBar.value = attempt.copied_bytes;
    elements.progressText.textContent = `${formatDestinationBytes(attempt.copied_bytes)} copied of ${formatDestinationBytes(attempt.source.bytes)}.`;
  }

  if (!elements.pollNote) return;
  if (attempt?.source_release_reconciliation_required) {
    elements.pollNote.textContent = attempt.status === 'verified'
      ? 'The destination copy remains verified. Reconcile local source cleanup only; the published archive and receipt stay in place.'
      : 'Reconcile local source cleanup only. This does not start a copy or change the recorded destination outcome.';
  } else if (attempt?.status === 'verified') {
    elements.pollNote.textContent = 'The destination copy is verified. This page will not remove the archive or receipt.';
  } else if (attempt && ['failed', 'cancelled'].includes(attempt.status)) {
    elements.pollNote.textContent = 'This attempt has a recorded terminal outcome. A new copy requires a separate explicit action.';
  } else {
    elements.pollNote.textContent = 'Browser status checks do not cancel server work. Request cancellation when available; published archives are not removed.';
  }
}

function createAttemptInspection(documentRef, attempt) {
  const details = documentRef.createElement('details');
  details.className = 'backup-destination-attempt-inspection';
  const summary = documentRef.createElement('summary');
  summary.textContent = 'Show copy details and receipt';
  const list = documentRef.createElement('dl');
  list.className = 'backup-destination-attempt-details';
  const rows = [
    ['Destination', `${attempt.destination.label} · ${attempt.destination.kind === 'mounted' ? 'Mounted' : 'Local'}`],
    ['Current step', attemptPhaseCopy(attempt.phase)],
    ['Source binding', `${attempt.source.job_id} · ${formatDestinationBytes(attempt.source.bytes)} · SHA-256 ${attempt.source.sha256}`],
    ['Copied', `${formatDestinationBytes(attempt.copied_bytes)} of ${formatDestinationBytes(attempt.source.bytes)}`]
  ];
  for (const [label, value] of rows) {
    const row = documentRef.createElement('div');
    const term = documentRef.createElement('dt');
    const description = documentRef.createElement('dd');
    term.textContent = label;
    description.textContent = value;
    row.append(term, description);
    list.appendChild(row);
  }
  const receipt = documentRef.createElement('p');
  receipt.className = 'backup-destination-attempt-receipt';
  receipt.textContent = receiptCopy(attempt);
  details.append(summary, list, receipt);
  return details;
}

function renderDestinationPending(documentRef, elements, model, { canCancel, canReconcile, blockedCopy }) {
  elements.pending.replaceChildren();
  const remote = model.remoteAttempts.filter(attempt => attemptIsUnresolved(attempt)
    && attempt.attempt_id !== model.currentAttempt?.attempt_id);
  setHidden(elements.pending, remote.length === 0);
  if (!remote.length) return;

  const heading = documentRef.createElement('h5');
  heading.textContent = 'Earlier delivery needs attention';
  elements.pending.appendChild(heading);
  const list = documentRef.createElement('ul');
  list.className = 'backup-destination-pending-list';

  for (const attempt of remote) {
    const item = documentRef.createElement('li');
    item.className = 'backup-destination-pending-item';
    const title = documentRef.createElement('strong');
    title.textContent = `${attempt.destination.label} · ${attemptStatusCopy(attempt)}`;
    const detail = documentRef.createElement('p');
    detail.textContent = `Source ${attempt.source.job_id} · ${formatDestinationBytes(attempt.source.bytes)} · SHA-256 ${attempt.source.sha256}`;
    const inspection = createAttemptInspection(documentRef, attempt);

    const refresh = documentRef.createElement('button');
    refresh.type = 'button';
    refresh.className = 'btn secondary small';
    refresh.textContent = 'Refresh this attempt';
    refresh.dataset.destinationAttemptRefresh = attempt.attempt_id;
    refresh.disabled = model.busy || model.cancelBusy;

    const reconcile = documentRef.createElement('button');
    reconcile.type = 'button';
    reconcile.className = 'btn secondary small';
    reconcile.textContent = attemptReconciliationCopy(attempt);
    reconcile.dataset.destinationAttemptReconcile = attempt.attempt_id;
    reconcile.disabled = !canReconcile(attempt);

    item.append(title, detail, inspection, refresh, reconcile);
    if (attempt.cancel_available) {
      const cancel = documentRef.createElement('button');
      cancel.type = 'button';
      cancel.className = 'btn secondary small';
      cancel.textContent = 'Request cancellation';
      cancel.setAttribute('aria-label', `Request cancellation for ${attempt.destination.label}`);
      cancel.dataset.destinationAttemptCancel = attempt.attempt_id;
      cancel.disabled = !canCancel(attempt);
      item.appendChild(cancel);
    }
    const blocked = blockedCopy(attempt);
    if (blocked) {
      const note = documentRef.createElement('p');
      note.className = 'backup-destination-pending-note';
      note.textContent = blocked;
      item.appendChild(note);
    }
    list.appendChild(item);
  }

  elements.pending.appendChild(list);
  const note = documentRef.createElement('p');
  note.className = 'backup-destination-pending-note';
  note.textContent = 'These server-recorded attempts remain separate. This page will not make another copy for them or guess their original request key.';
  elements.pending.appendChild(note);
}

export function handleDestinationPendingAction(event, pending, callbacks) {
  const cancel = event.target.closest('[data-destination-attempt-cancel]');
  if (cancel && pending.contains(cancel)) {
    callbacks.onCancel(cancel.dataset.destinationAttemptCancel);
    return;
  }
  const reconcile = event.target.closest('[data-destination-attempt-reconcile]');
  if (reconcile && pending.contains(reconcile)) {
    callbacks.onReconcile(reconcile.dataset.destinationAttemptReconcile);
    return;
  }
  const refresh = event.target.closest('[data-destination-attempt-refresh]');
  if (refresh && pending.contains(refresh)) callbacks.onRefresh(refresh.dataset.destinationAttemptRefresh);
}
