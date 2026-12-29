import { requirePorts } from '../../core/ports.js';
import { experimentalRecoveryAuthorityVerified } from '../../core/experimental-access.js';
import { createBackupOwnerAccess } from './owner-access.js';
import {
  latestBackupKeyExport,
  managedSelectionFor,
  recoveryBinding,
  restoreKeyChoices,
  validateBackupKeyStatus
} from './owner-workflow-contract.js';

const bindings = new WeakMap();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const ERROR_COPY = Object.freeze({
  BACKUP_KEY_CONFIRM_RATE_LIMITED: 'Too many recent Owner confirmations. Wait before trying again; no key action was started.',
  BACKUP_KEY_CONFIRM_UNAVAILABLE: 'Password confirmation is unavailable. Sign in again or ask the administrator to review Local Auth.',
  BACKUP_KEY_CONFIRMATION_FAILED: 'Owner password confirmation failed. Check your password and try again; no key action was started.',
  BACKUP_KEY_DISABLED: 'Managed keys are off on the server. Plain ZIPs remain available.',
  BACKUP_KEY_MANAGEMENT_DISABLED: 'Managed keys are off on the server. Plain ZIPs remain available.',
  BACKUP_KEY_NOT_CONFIGURED: 'Managed backup keys are not configured. Ask the administrator to review installation configuration.',
  BACKUP_KEY_NOT_INITIALIZED: 'Protected key storage is not initialized. Refresh status before choosing an action.',
  BACKUP_KEY_ARTIFACT_UNAVAILABLE: 'The published recovery file is unavailable and was not regenerated. Refresh status and ask the maintainer to review it.',
  C07C_CONFLICT: 'Key state changed or this operation id was already used differently. Refresh status before choosing another action.',
  C07C_REVISION_MISMATCH: 'Key state changed in another session. Refresh status and review the current key before continuing.',
  C07C_RECOVERY_REQUIRED: 'A durable key operation needs recovery. This screen cannot clear a hold or retry provider effects; ask the maintainer to review the current status.',
  C07C_NOT_INITIALIZED: 'Protected key storage is not initialized. Refresh status before choosing an action.',
  C07C_NOT_CONFIGURED: 'Managed backup keys are not configured. Ask the administrator to review installation configuration.',
  C07C_KEY_UNAVAILABLE: 'The selected key is unavailable. Refresh status and choose an available key explicitly.',
  C07C_INVALID_TRANSITION: 'This action is no longer available for the current key state. Refresh status before continuing.',
  C07C_BINDING_MISMATCH: 'The recovery-file binding no longer matches this key. Refresh status before continuing.'
});

function safeErrorCopy(code, status) {
  if (status === 401 || status === 403) return 'Your Owner session or permission changed. Sign in as Owner and reload this page.';
  if (status === 429) return ERROR_COPY.BACKUP_KEY_CONFIRM_RATE_LIMITED;
  return ERROR_COPY[code] || 'The managed key action could not be completed. Refresh status before trying again.';
}

function safeError(code, status) {
  const error = new Error(safeErrorCopy(code, status));
  error.code = typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'BACKUP_KEY_UNAVAILABLE';
  error.status = status;
  error.safeCopy = true;
  return error;
}

function responseCode(data) {
  return typeof data?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(data.code) ? data.code : '';
}

async function responseJson(response) {
  try { return await response.json(); } catch { return {}; }
}

function newOperationId(win) {
  const cryptoApi = win?.crypto;
  if (typeof cryptoApi?.randomUUID === 'function') {
    const value = cryptoApi.randomUUID();
    if (UUID.test(value)) return value;
  }
  if (typeof cryptoApi?.getRandomValues !== 'function') throw Object.assign(new Error('Secure browser randomness is unavailable. No key action was started.'), { safeCopy: true });
  const bytes = new Uint8Array(16);
  try { cryptoApi.getRandomValues(bytes); }
  catch { throw Object.assign(new Error('Secure browser randomness failed. No key action was started.'), { safeCopy: true }); }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function element(documentRef, id) { return documentRef.getElementById(id); }

function appendText(documentRef, parent, tag, className, value) {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  node.textContent = value;
  parent.appendChild(node);
  return node;
}

function button(documentRef, parent, label, className, onClick) {
  const node = documentRef.createElement('button');
  node.type = 'button';
  node.className = className;
  node.textContent = label;
  node.addEventListener('click', onClick);
  parent.appendChild(node);
  return node;
}

function statusMessage({ allowed, loading, freshness, status, notice }) {
  let message;
  if (!allowed) message = 'Managed backup keys are Owner-only and unavailable in Demo Mode. Checking status never initializes storage or creates a key.';
  else if (loading) message = 'Refreshing managed key status. No key is created by this read.';
  else if (freshness === 'unavailable') message = 'Managed key status is unavailable. No key action was started. Retry status before continuing; plain selective backups remain separate.';
  else if (!status) message = 'Checking managed backup-key availability. This read does not initialize storage or create a key.';
  else if (status.state === 'disabled') message = 'Managed keys are off on the server. Plain ZIPs remain available.';
  else if (status.state === 'not-configured') message = 'Managed backup keys are not configured. Ask the administrator to review installation configuration. Nothing is initialized automatically.';
  else if (status.state === 'not-initialized') message = 'Protected key storage is not initialized. A separate, freshly confirmed Owner action is required; this status check created nothing.';
  else if (status.state === 'recovery-required' || status.recoveryRequired) message = 'Recovery required. A durable key operation needs review. This screen cannot clear a hold, replace files, or retry provider effects automatically. If this status still identifies a decrypt-only historical key, the restore picker may offer that exact key; the server decides whether its separate decrypt lease is allowed. No key is guessed.';
  else {
    const pending = status.keys.some(key => key.role === 'pending');
    const active = status.keys.some(key => key.role === 'active');
    const lost = status.keys.some(key => key.role === 'retired' && key.reason === 'reported-lost');
    const historical = status.keys.some(key => key.role === 'decrypt-only');
    if (pending && active) message = 'Rotation in progress. The previous active key remains selected for future encryption until the acknowledged candidate is deliberately activated.';
    else if (pending) message = 'A recovery-key candidate is pending. Managed encryption stays unavailable for it until its exact recovery file is acknowledged and it is activated.';
    else if (active) message = 'An active key is available for future managed exports. Earlier encrypted archives still need their matching recovery material.';
    else if (lost) message = 'A key has been reported lost. No older key is selected automatically; future managed encryption stays blocked until a new key is deliberately activated.';
    else if (historical) message = 'Only decrypt-only historical keys remain. Keep their recovery files for earlier archives; no key is selected automatically for new exports.';
    else message = 'Protected key storage is initialized, but no active managed key is available. Plain selective backups remain separate.';
  }
  return notice ? `${notice} ${message}` : message;
}

function roleLabel(key) {
  if (key.role === 'pending') return 'Pending candidate';
  if (key.role === 'active') return 'Active';
  if (key.role === 'decrypt-only') return 'Decrypt-only historical key';
  if (key.reason === 'reported-lost') return 'Reported lost';
  return 'Cancelled candidate';
}

function latestExportLabel(item) {
  if (!item) return 'No recovery file has been published for this key.';
  if (item.status === 'pending') return 'Recovery-file publication is pending; refresh status. The file will not be recreated automatically.';
  if (item.status === 'published') return 'Published on this server · awaiting the Owner’s explicit acknowledgement.';
  return 'Owner acknowledgement recorded. This does not verify where the recovery file is stored.';
}

export function createBackupKeyOwnerWorkflow(ctx, capabilities) {
  const ports = Object.freeze({
    ...requirePorts('backup-key-owner-workflow', capabilities, ['fetch', 'currentRole', 'onStatusChange', 'isExperimentalEnabled']),
    document: capabilities.document,
    window: capabilities.window,
    isExperimentalEnabled: capabilities.isExperimentalEnabled,
    isRecoveryAllowed: capabilities.isRecoveryAllowed || (() => false)
  });
  const d = ports.document;
  const el = {
    root: element(d, 'backup-key-workflow'), status: element(d, 'backup-key-status'),
    inventory: element(d, 'backup-key-inventory'), actions: element(d, 'backup-key-actions'),
    refresh: element(d, 'backup-key-refresh'), confirmation: element(d, 'backup-key-confirmation'),
    confirmationTitle: element(d, 'backup-key-confirmation-title'), confirmationCopy: element(d, 'backup-key-confirmation-copy'),
    password: element(d, 'backup-key-password'), ackRow: element(d, 'backup-key-ack-row'),
    ackCheck: element(d, 'backup-key-ack-check'), ackText: element(d, 'backup-key-ack-row')?.querySelector('span'),
    error: element(d, 'backup-key-confirmation-error'), submit: element(d, 'backup-key-confirm-submit'),
    cancel: element(d, 'backup-key-confirm-cancel')
  };
  if (!el.root) return null;

  let status = null;
  let freshness = 'idle';
  let loading = false;
  let busy = false;
  let notice = '';
  let disposed = false;
  let generation = 0;
  let statusController = null;
  let actionController = null;
  let pending = null;
  let lastTrigger = null;
  // The key controls can be hidden while the parent restore view still owns the
  // same-job key readback. Scope visibility follows that parent, not the controls.
  const access = createBackupOwnerAccess(ctx, ports, el.root.parentElement);
  let scopeIdentity = access.identity();
  let surfaceActive = false;

  const surfaceAllowed = () => !disposed && access.allowed();
  const allowed = () => surfaceAllowed() && (ports.isExperimentalEnabled() || busy || loading || Boolean(pending));
  const restoreAllowed = () => surfaceAllowed() && (ports.isExperimentalEnabled() || ports.isRecoveryAllowed());
  const authorityVerified = () => ports.isExperimentalEnabled() || experimentalRecoveryAuthorityVerified(ctx);
  const standaloneRecoveryConfirm = expectedRevision => expectedRevision === 0;
  const restoreStateAllowed = expectedRevision => status?.state !== 'not-configured'
    && (status?.state !== 'disabled' || standaloneRecoveryConfirm(expectedRevision));
  const canConfirm = action => !ctx.state.retentionWriteBusy && (action.kind === 'restore'
    ? restoreAllowed() && authorityVerified() && restoreStateAllowed(action.request?.expectedRevision)
    : ports.isExperimentalEnabled());
  const current = requestGeneration => requestGeneration === generation && allowed()
    && scopeIdentity === access.identity();
  const currentRestore = requestGeneration => requestGeneration === generation && restoreAllowed()
    && scopeIdentity === access.identity();

  function clearConfirmationFields() {
    el.password.value = '';
    el.ackCheck.checked = false;
    el.error.textContent = '';
    el.error.hidden = true;
  }

  function closeConfirmation({ restoreFocus = true } = {}) {
    const prior = pending;
    const trigger = lastTrigger;
    pending = null;
    if (prior) prior.run = null;
    if (prior?.kind === 'restore' && typeof prior.resolve === 'function') prior.resolve(null);
    el.confirmation.hidden = true;
    clearConfirmationFields();
    lastTrigger = null;
    render();
    if (restoreFocus && prior?.kind !== 'restore') {
      if (trigger?.isConnected) trigger.focus();
      else if (el.status?.isConnected) el.status.focus();
    }
  }

  function renderInventory() {
    el.inventory.replaceChildren();
    if (!status || !status.keys.length) return;
    const sorted = [...status.keys].sort((a, b) => b.generation - a.generation);
    for (const key of sorted) {
      const card = d.createElement('article');
      card.className = `backup-key-record backup-key-record-${key.role}`;
      const heading = d.createElement('div');
      heading.className = 'backup-key-record-heading';
      appendText(d, heading, 'strong', '', `Generation ${key.generation} · ${roleLabel(key)}`);
      appendText(d, heading, 'span', 'backup-key-record-mark', key.role === 'active' ? 'Future exports' : key.role === 'decrypt-only' ? 'Historical only' : key.role === 'pending' ? 'Not active' : 'Not selectable');
      card.appendChild(heading);
      const latest = latestBackupKeyExport(status, key.keyId);
      appendText(d, card, 'p', 'backup-key-export-state', latestExportLabel(latest));
      const fingerprint = d.createElement('p');
      fingerprint.className = 'backup-key-fingerprint';
      const fingerprintLabel = d.createElement('span');
      fingerprintLabel.textContent = 'Fingerprint';
      const fingerprintCode = d.createElement('code');
      fingerprintCode.textContent = key.fingerprint;
      fingerprint.append(fingerprintLabel, fingerprintCode);
      card.appendChild(fingerprint);
      if (!ctx.state.retentionWriteBusy && freshReady() && latest && ['published', 'acknowledged'].includes(latest.status)) {
        const row = d.createElement('div');
        row.className = 'backup-key-record-actions';
        const binding = recoveryBinding(latest);
        if (binding) button(d, row, latest.status === 'acknowledged' ? 'Download recovery file again' : 'Download recovery file', 'btn secondary small', () => {
          if (status?.revision !== null && status?.revision !== undefined) beginRecoveryDownload(binding);
        });
        card.appendChild(row);
      }
      el.inventory.appendChild(card);
    }
  }

  function freshReady() {
    return ports.isExperimentalEnabled() && allowed() && scopeIdentity === access.identity() && freshness === 'fresh' && status?.state === 'ready' && status.enabled === true
      && status.recoveryRequired !== true && status.revision !== null;
  }

  function queueOperation(type, actionFields, { label, copy, variant = 'primary', ackText = '', trigger } = {}) {
    if (ctx.state.retentionWriteBusy || !ports.isExperimentalEnabled() || !allowed() || freshness !== 'fresh' || !status || busy || pending) return;
    try {
      const { expectedRevision = status.revision, ...fields } = actionFields;
      const request = { opId: newOperationId(ports.window), expectedRevision, type, ...fields };
      if (!UUID.test(request.opId)) throw Object.assign(new Error('Secure browser randomness is unavailable. No key action was started.'), { safeCopy: true });
      showConfirmation({ kind: 'operation', request, label, copy, variant, ackText, trigger });
    } catch (error) {
      notice = error?.safeCopy === true ? error.message : 'Secure browser randomness is unavailable. No key action was started.';
      render();
    }
  }

  function showConfirmation(action) {
    pending = action;
    lastTrigger = action.trigger || d.activeElement;
    el.confirmationTitle.textContent = action.kind === 'restore' ? 'Fresh Owner confirmation' : 'Confirm this key action';
    el.confirmationCopy.textContent = action.copy || '';
    el.ackRow.hidden = !action.ackText;
    if (el.ackText) el.ackText.textContent = action.ackText || '';
    el.submit.textContent = action.label || 'Confirm';
    el.submit.className = `btn ${action.variant || 'primary'}`;
    el.submit.disabled = false;
    el.cancel.disabled = false;
    el.confirmation.hidden = false;
    clearConfirmationFields();
    render();
    el.password.focus();
  }

  function closeAfterAction({ restoreFocus = true, focusStatus = true } = {}) {
    pending = null;
    el.confirmation.hidden = true;
    clearConfirmationFields();
    const trigger = lastTrigger;
    lastTrigger = null;
    if (restoreFocus) {
      if (trigger?.isConnected) trigger.focus();
      else if (focusStatus) el.status.focus();
    }
  }

  async function sendOperation(request, grant, signal) {
    const response = await ports.fetch('/api/backup/keys/operations', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request, grant }), signal
    });
    const data = await responseJson(response);
    if (!response.ok) throw safeError(responseCode(data), response.status);
    return data;
  }

  async function downloadArtifact(request, grant, signal, requestGeneration) {
    const response = await ports.fetch(`/api/backup/keys/exports/${encodeURIComponent(request.binding.exportId)}/download`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request, grant }), signal
    });
    if (!response.ok) {
      const data = await responseJson(response);
      throw safeError(responseCode(data), response.status);
    }
    let blob = null;
    let url = '';
    let link = null;
    try {
      blob = await response.blob();
      if (!current(requestGeneration)) return;
      url = ports.window.URL.createObjectURL(blob);
      link = d.createElement('a');
      link.href = url;
      link.download = 'backup-recovery-key.json';
      link.hidden = true;
      d.body.appendChild(link);
      link.click();
      notice = 'The browser was asked to start downloading the published recovery file. This does not confirm saving or independent custody; the file was not recreated.';
    } finally {
      link?.remove();
      if (url) ports.window.URL.revokeObjectURL(url);
      blob = null;
    }
  }

  async function dispatchConfirmedAction(action, grant, actionSignal, requestGeneration) {
    if (action.kind === 'operation') {
      await sendOperation(action.request, grant, actionSignal);
      if (!current(requestGeneration) || pending !== action) return;
      closeAfterAction();
      busy = false;
      status = null;
      freshness = 'idle';
      notice = 'The Owner-confirmed request was sent. Checking the durable key status; do not repeat key creation or recovery publication if status is unavailable.';
      render();
      await refresh({ settling: true });
      return;
    }
    if (action.kind === 'download') {
      await downloadArtifact(action.request, grant, actionSignal, requestGeneration);
      if (!current(requestGeneration) || pending !== action) return;
      closeAfterAction();
      busy = false;
      render();
      return;
    }
    if (action.kind === 'restore') {
      const run = action.run;
      action.run = null;
      if (typeof run !== 'function') throw safeError('BACKUP_KEY_CONFIRM_UNAVAILABLE', 500);
      let result;
      try { result = await run({ request: action.request, grant }); }
      finally { grant = null; }
      if (!current(requestGeneration) || pending !== action) return;
      closeAfterAction({ restoreFocus: false });
      busy = false;
      action.resolve(result);
    }
  }

  async function submit(event) {
    event.preventDefault();
    const action = pending;
    if (!action || busy || !allowed()) return;
    if (action.kind === 'restore' && !action.stillCurrent()) { cancelRestoreMaterial(); return; }
    if (!canConfirm(action)) {
      el.error.textContent = 'Backup & Restore access is off or unverified. No confirmation was sent.';
      el.error.hidden = false;
      return;
    }
    if (action.ackText && !el.ackCheck.checked) {
      el.error.textContent = 'Confirm the action-specific acknowledgement before continuing.';
      el.error.hidden = false;
      el.ackCheck.focus();
      return;
    }
    let password = el.password.value;
    if (password.length === 0) {
      el.error.textContent = 'Enter your Owner password to continue.';
      el.error.hidden = false;
      el.password.focus();
      return;
    }
    el.password.value = '';
    busy = true;
    el.error.textContent = '';
    el.error.hidden = true;
    actionController?.abort();
    const operationController = new AbortController();
    actionController = operationController;
    const actionSignal = operationController.signal;
    const requestGeneration = generation;
    render();
    let grant = null;
    let passwordBody = null;
    try {
      passwordBody = JSON.stringify({ request: action.request, password });
      password = '';
      const confirmationResponse = await ports.fetch('/api/backup/keys/confirm', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: passwordBody, signal: actionSignal
      });
      passwordBody = null;
      const confirmation = await responseJson(confirmationResponse);
      if (!confirmationResponse.ok) throw safeError(responseCode(confirmation), confirmationResponse.status);
      if (typeof confirmation.grant !== 'string' || confirmation.grant.length < 1 || confirmation.grant.length > 128
          || typeof confirmation.expiresAt !== 'string' || !Number.isFinite(Date.parse(confirmation.expiresAt))) {
        throw safeError('BACKUP_KEY_CONFIRM_UNAVAILABLE', 500);
      }
      grant = confirmation.grant;
      if (!current(requestGeneration) || pending !== action) return;
      if (action.kind === 'restore' && !action.stillCurrent()) { cancelRestoreMaterial(); return; }
      if (!canConfirm(action)) {
        // The confirmation may have reached the server; do not start its separate operation.
        el.error.textContent = 'Backup & Restore visibility changed during confirmation. No key operation or download was started.';
        el.error.hidden = false;
        return;
      }
      await dispatchConfirmedAction(action, grant, actionSignal, requestGeneration);
      grant = null;
    } catch (error) {
      if (actionSignal.aborted || pending !== action || !current(requestGeneration)) return;
      if (action.kind === 'restore' && !action.stillCurrent()) { cancelRestoreMaterial(); return; }
      const message = error?.safeCopy === true
        ? error.message
        : error?.code && ERROR_COPY[error.code]
          ? ERROR_COPY[error.code]
          : 'The managed key action could not be completed. Refresh status before continuing.';
      if (action.kind === 'restore' && grant === null && action.run) {
        el.error.textContent = message;
        el.error.hidden = false;
      } else {
        const restoreAction = action.kind === 'restore';
        closeAfterAction({ restoreFocus: !restoreAction });
        notice = message;
        if (action.kind === 'operation') {
          status = null;
          freshness = 'unavailable';
          ports.onStatusChange();
        }
        if (restoreAction) action.reject(error?.safeCopy === true ? error : safeError('BACKUP_KEY_CONFIRM_UNAVAILABLE', 500));
        render();
      }
    } finally {
      password = '';
      passwordBody = null;
      grant = null;
      if (current(requestGeneration)) {
        busy = false;
        if (pending === action) {
          el.submit.disabled = false;
          el.cancel.disabled = false;
        }
        render();
      }
      if (actionController === operationController) actionController = null;
    }
  }

  function queueLifecycleAction(type, fields, options) {
    queueOperation(type, fields, options);
  }

  function beginRecoveryDownload(binding) {
    if (ctx.state.retentionWriteBusy || !freshReady() || !binding || binding.modelId !== status.modelId || busy || pending) return;
    let opId;
    try { opId = newOperationId(ports.window); }
    catch (error) { notice = error?.safeCopy === true ? error.message : 'Secure browser randomness is unavailable. No key action was started.'; render(); return; }
    const request = { opId, expectedRevision: status.revision, type: 'DOWNLOAD_RECOVERY', binding };
    showConfirmation({ kind: 'download', request, label: 'Confirm & download', variant: 'primary',
      copy: 'This sends the same published recovery file, not a new export. The file is plaintext key material; anyone who obtains it can decrypt backups made with this key. The browser response does not prove that the file was saved or stored separately.',
      trigger: d.activeElement });
  }

  function candidateActionCopy(type, key, active) {
    if (type === 'ACTIVATE_CANDIDATE') return active
      ? 'Activating this candidate changes the key used for future managed backups. Existing archives are not rewritten. The previous active key becomes decrypt-only; preserve its matching recovery file for earlier backups.'
      : 'Activating this candidate makes it the key used for future managed backups. No historical archive is changed.';
    if (type === 'CANCEL_CANDIDATE') return active
      ? 'This cancels the pending candidate and leaves the current active key unchanged. Any already-published recovery file remains on the server; cancellation does not delete or regenerate it.'
      : 'This cancels the pending candidate. No active-key fallback is selected. Any already-published recovery file remains on the server.';
    if (type === 'REPORT_LOST') return 'Reporting this key lost removes it from future managed encryption. The app will not fall back to an older key. Existing backups require their exact matching recovery material; reporting loss does not delete published recovery files.';
    return `Confirm the action for key generation ${key.generation}.`;
  }

  function renderActions() {
    el.actions.replaceChildren();
    const ownerAllowed = allowed();
    const actionable = !ctx.state.retentionWriteBusy && ports.isExperimentalEnabled() && freshness === 'fresh' && status && ownerAllowed && !loading && !busy && !pending;
    if (!ownerAllowed || !status || !actionable) return;
    if (status.state === 'not-initialized') {
      button(d, el.actions, 'Initialize protected key storage', 'btn primary', event => {
        queueLifecycleAction('INITIALIZE', { expectedRevision: 0 }, {
          label: 'Confirm initialization',
          copy: 'Initialize only the fixed protected backup-key storage configured for this installation. This does not create a key or choose a recovery location.',
          trigger: event.currentTarget
        });
      });
      return;
    }
    if (!freshReady()) return;
    const active = status.keys.find(key => key.role === 'active');
    const pendingKey = status.keys.find(key => key.role === 'pending');
    if (!pendingKey) {
      const label = active ? 'Create rotation candidate' : 'Create recovery key';
      const copy = active
        ? `Create a new pending key for deliberate rotation. Generation ${active.generation} remains active for future exports until the new recovery file is separately downloaded, acknowledged, and activated.`
        : 'Create a pending recovery key. It cannot encrypt backups until its exact recovery file is published, downloaded, acknowledged by you, and deliberately activated.';
      button(d, el.actions, label, 'btn primary', event => {
        let keyId;
        try { keyId = newOperationId(ports.window); }
        catch (error) { notice = error.message; render(); return; }
        queueLifecycleAction('CREATE_CANDIDATE', { keyId }, { label: 'Confirm & create candidate', copy, trigger: event.currentTarget });
      });
      if (active) button(d, el.actions, 'Report active key lost', 'btn danger', event => {
        queueLifecycleAction('REPORT_LOST', { keyId: active.keyId }, {
          label: 'Confirm key loss', variant: 'danger',
          copy: candidateActionCopy('REPORT_LOST', active, active),
          ackText: 'I understand no older key will be selected automatically and existing backups need matching recovery material.',
          trigger: event.currentTarget
        });
      });
      else if (status.keys.some(key => key.role === 'decrypt-only')) {
        const latestHistorical = [...status.keys].filter(key => key.role === 'decrypt-only').sort((a, b) => b.generation - a.generation)[0];
        button(d, el.actions, 'Report a historical key lost', 'btn danger', event => {
          queueLifecycleAction('REPORT_LOST', { keyId: latestHistorical.keyId }, {
            label: 'Confirm historical key loss', variant: 'danger',
            copy: candidateActionCopy('REPORT_LOST', latestHistorical, null),
            ackText: 'I understand older backups may remain unreadable unless I have their matching recovery file.',
            trigger: event.currentTarget
          });
        });
      }
      return;
    }

    const latest = latestBackupKeyExport(status, pendingKey.keyId);
    const binding = latest && recoveryBinding(latest);
    if (!latest) {
      button(d, el.actions, 'Publish recovery file', 'btn primary', event => {
        let exportId;
        try { exportId = newOperationId(ports.window); }
        catch (error) { notice = error.message; render(); return; }
        queueLifecycleAction('EXPORT_RECOVERY', { keyId: pendingKey.keyId, exportId }, {
          label: 'Confirm & publish recovery file',
          copy: 'Publish the canonical plaintext recovery file for this pending key. Publication is on this server only; it is not a browser download or independent custody. No earlier file is overwritten.',
          trigger: event.currentTarget
        });
      });
    } else if (latest.status === 'published' && binding) {
      button(d, el.actions, 'Download recovery file', 'btn secondary', event => beginRecoveryDownload(binding));
      button(d, el.actions, 'Acknowledge this recovery file', 'btn primary', event => {
        queueLifecycleAction('ACK_EXPORT', { binding }, {
          label: 'Confirm acknowledgement',
          copy: 'This acknowledges the exact published nine-field recovery-file binding. Download initiation is not proof of saving. Continue only if you have separately kept this plaintext file away from its backup and this server.',
          ackText: 'I have kept this exact recovery file separately from its backup and away from this server. I understand the app cannot verify custody.',
          trigger: event.currentTarget
        });
      });
    } else if (latest.status === 'acknowledged') {
      if (binding) button(d, el.actions, 'Download recovery file again', 'btn secondary', event => beginRecoveryDownload(binding));
      button(d, el.actions, active ? 'Activate rotation candidate' : 'Activate recovery key', 'btn primary', event => {
        queueLifecycleAction('ACTIVATE_CANDIDATE', { keyId: pendingKey.keyId }, {
          label: 'Confirm & activate',
          copy: candidateActionCopy('ACTIVATE_CANDIDATE', pendingKey, active),
          ackText: active ? 'I will preserve the previous key’s recovery file for every backup encrypted before this rotation.' : '',
          trigger: event.currentTarget
        });
      });
    }
    button(d, el.actions, 'Cancel pending candidate', 'btn danger', event => {
      queueLifecycleAction('CANCEL_CANDIDATE', { keyId: pendingKey.keyId }, {
        label: 'Confirm cancellation', variant: 'danger',
        copy: candidateActionCopy('CANCEL_CANDIDATE', pendingKey, active),
        trigger: event.currentTarget
      });
    });
  }

  function render() {
    if (!el.root) return;
    const show = allowed() && (ports.isExperimentalEnabled() || busy || Boolean(pending));
    if (el.root.hidden === show) el.root.hidden = !show;
    const confirmationOnly = !ports.isExperimentalEnabled() && pending?.kind === 'restore';
    for (const item of el.root.children) {
      if (item !== el.confirmation && item.hidden !== confirmationOnly) item.hidden = confirmationOnly;
    }
    el.root.setAttribute('aria-busy', String(loading || busy));
    el.refresh.disabled = !allowed() || loading || busy || Boolean(pending);
    el.status.textContent = statusMessage({ allowed: allowed(), loading, freshness, status, notice });
    renderInventory();
    renderActions();
    if (busy) {
      el.submit.disabled = true;
      el.cancel.disabled = true;
    }
  }

  async function refresh({ settling = false } = {}) {
    if (!surfaceAllowed() || !authorityVerified() || (!settling && !restoreAllowed()) || loading || busy || pending) return null;
    statusController?.abort();
    const controller = new AbortController();
    statusController = controller;
    const requestGeneration = ++generation;
    const requestSignal = controller.signal;
    loading = true;
    freshness = 'loading';
    status = null;
    notice = '';
    ports.onStatusChange();
    render();
    try {
      const response = await ports.fetch('/api/backup/keys/status', { cache: 'no-store', signal: requestSignal });
      const data = await responseJson(response);
      if (!current(requestGeneration) && !currentRestore(requestGeneration)) return null;
      if (!response.ok) throw safeError(responseCode(data), response.status);
      status = validateBackupKeyStatus(data);
      freshness = 'fresh';
      ports.onStatusChange();
      return status;
    } catch (error) {
      if (requestSignal.aborted || (!current(requestGeneration) && !currentRestore(requestGeneration))) return null;
      status = null;
      freshness = 'unavailable';
      notice = error?.safeCopy === true
        ? error.message
        : 'Managed key status could not be verified. No key action is available until Refresh status succeeds.';
      ports.onStatusChange();
      return null;
    } finally {
      if (current(requestGeneration) || currentRestore(requestGeneration)) {
        loading = false;
        render();
      }
      if (statusController === controller) statusController = null;
    }
  }

  function sync() {
    if (disposed) return;
    const nextIdentity = access.identity();
    if (nextIdentity !== scopeIdentity) { scopeIdentity = nextIdentity; reset(); }
    render();
    const nextActive = (allowed() || restoreAllowed()) && access.active();
    if (surfaceActive && !nextActive) reset();
    surfaceActive = nextActive;
    if (nextActive && ports.isExperimentalEnabled() && freshness === 'idle' && !loading) void refresh();
  }

  function reset() {
    generation++;
    statusController?.abort();
    actionController?.abort();
    statusController = null;
    actionController = null;
    loading = false;
    busy = false;
    status = null;
    freshness = 'idle';
    notice = '';
    if (pending) closeConfirmation({ restoreFocus: false });
    else { el.confirmation.hidden = true; clearConfirmationFields(); }
    ports.onStatusChange();
    render();
  }

  function getManagedSelection() {
    if (!freshReady()) return null;
    const key = status.keys.find(item => item.role === 'active');
    return key ? managedSelectionFor(status, key) : null;
  }

  function getManagedSelectionSummary() {
    if (!freshReady()) return null;
    const key = status.keys.find(item => item.role === 'active');
    const selection = key ? managedSelectionFor(status, key) : null;
    return selection ? Object.freeze({ generation: key.generation, fingerprint: key.fingerprint,
      expectedRevision: selection.expectedRevision }) : null;
  }

  function getManagedRestoreSelections() {
    return restoreAllowed() && scopeIdentity === access.identity() && freshness === 'fresh' && status ? restoreKeyChoices(status) : [];
  }

  function cancelRestoreMaterial() {
    if (pending?.kind === 'restore') closeConfirmation({ restoreFocus: false });
  }

  function confirmRestoreMaterial({ expectedRevision, jobId, sha256, phase, sourceSha256, summary, run, stillCurrent = () => true }) {
    if (ctx.state.retentionWriteBusy || !restoreAllowed() || !authorityVerified() || !restoreStateAllowed(expectedRevision)
        || typeof run !== 'function' || !UUID.test(jobId || '') || !DIGEST.test(sha256 || '')
        || !DIGEST.test(sourceSha256 || '') || !['preview', 'apply'].includes(phase)
        || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || pending || busy) {
      return Promise.reject(Object.assign(new Error('Fresh Owner confirmation is unavailable. Re-enter the material and try again.'), { safeCopy: true }));
    }
    let opId;
    try { opId = newOperationId(ports.window); }
    catch (error) { return Promise.reject(error); }
    const request = { opId, expectedRevision, type: 'RESTORE_MATERIAL', jobId, sha256, phase, sourceSha256 };
    return new Promise((resolve, reject) => {
      showConfirmation({ kind: 'restore', request, label: `Confirm ${phase} with Owner password`,
        copy: `${summary || 'Confirm this restore material'} This confirmation is bound to this staged archive, its exact SHA-256, the ${phase} phase, and the selected source. Re-enter material for every preview, apply, or resume.`,
        resolve, reject, run, stillCurrent, variant: 'primary', trigger: d.activeElement });
    });
  }

  function bind({ signal } = {}) {
    if (signal?.aborted) return () => {};
    bindings.get(el.root)?.();
    const local = new AbortController();
    const options = { signal: local.signal };
    el.refresh.addEventListener('click', () => void refresh(), options);
    el.confirmation.addEventListener('submit', event => void submit(event), options);
    el.cancel.addEventListener('click', () => closeConfirmation(), options);
    el.ackCheck.addEventListener('change', () => { if (el.ackCheck.checked) { el.error.hidden = true; el.error.textContent = ''; } }, options);
    access.bind(sync, reset, options);
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      local.abort();
      reset();
      bindings.delete(el.root);
    };
    bindings.set(el.root, dispose);
    signal?.addEventListener('abort', dispose, { once: true });
    if (signal?.aborted) dispose(); else sync();
    return dispose;
  }

  function getStatusSnapshot() {
    if (!allowed() || scopeIdentity !== access.identity()) {
      return Object.freeze({ freshness: 'idle', status: null, notice: '' });
    }
    return Object.freeze({ freshness, status: freshness === 'fresh' ? status : null, notice });
  }

  return Object.freeze({ bind, refresh, reset, sync, getManagedSelection,
    getManagedSelectionSummary, getManagedRestoreSelections, getStatusSnapshot, confirmRestoreMaterial,
    cancelRestoreMaterial,
    get active() { return busy || Boolean(pending); },
    get status() { return allowed() && scopeIdentity === access.identity() && freshness === 'fresh' ? status : null; } });
}
