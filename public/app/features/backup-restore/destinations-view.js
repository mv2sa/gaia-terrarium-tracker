const DIGEST = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RISK_CONDITIONS = new Set(['same-filesystem', 'different-filesystem-unverified', 'unknown']);
const CATALOG_STATES = new Set(['disabled', 'invalid-configuration', 'available', 'reconciliation-required']);
const ATTEMPT_STATES = new Set([
  'accepted', 'copying', 'verifying', 'verified', 'cancel-requested', 'cancelled', 'failed',
  'completion-uncertain', 'reconciliation-required'
]);

const ATTEMPT_COPY = Object.freeze({
  accepted: 'Copy accepted. Preparing the registered destination.',
  copying: 'Copying the selected archive.',
  verifying: 'Checking copied bytes against the prepared archive.',
  verified: 'Verified · destination readback and the completion receipt were recorded.',
  'cancel-requested': 'Cancellation requested; waiting for the server to confirm closure.',
  cancelled: 'The copy was cancelled before publication.',
  failed: 'The attempt failed. Refresh its status before taking another action.',
  'completion-uncertain': 'Completion uncertain. The archive may have published; reconcile this same attempt.',
  'reconciliation-required': 'Reconciliation required. Do not start another copy.'
});

const PHASE_COPY = Object.freeze({
  'source-acquisition': 'Confirming the settled source',
  'temporary-ownership': 'Creating a private temporary file',
  'temporary-create': 'Creating a private temporary file',
  copy: 'Copying archive bytes',
  'copy-readback': 'Reading back the copied bytes',
  readback: 'Reading back the copied bytes',
  'publication-intent': 'Preparing no-clobber publication',
  published: 'Archive published · checking its receipt',
  receipt: 'Recording the completion receipt',
  'durable-completion': 'Recording durable completion'
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeCode(value) {
  return value === null || (typeof value === 'string' && /^[A-Z0-9_]{1,80}$/.test(value));
}

function validateDestination(value, seenIds) {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id.length < 1 || value.id.length > 64
      || !/^[\x20-\x7e]+$/.test(value.id) || seenIds.has(value.id)
      || typeof value.label !== 'string' || value.label.length < 1 || value.label.length > 120
      || value.label.trim() !== value.label || !/^[^\u0000-\u001f\u007f]*$/.test(value.label)
      || !['local', 'mounted'].includes(value.kind) || !['available', 'unavailable'].includes(value.state)
      || !safeCode(value.code) || (value.risk_condition !== null && !RISK_CONDITIONS.has(value.risk_condition))
      || value.independence !== 'unverified') {
    throw new Error('Registered destination status could not be verified. No path or copy target was selected.');
  }
  seenIds.add(value.id);
  return Object.freeze({
    id: value.id,
    label: value.label,
    kind: value.kind,
    state: value.state,
    code: value.code,
    risk_condition: value.risk_condition,
    independence: 'unverified'
  });
}

export function validateDestinationSource(value) {
  if (!isRecord(value) || !UUID.test(value.job_id || '') || !DIGEST.test(value.sha256 || '')
      || !Number.isSafeInteger(value.bytes) || value.bytes <= 0
      || !['plain', 'managed'].includes(value.encryption)) {
    throw new Error('The prepared archive source could not be verified. Prepare a new selective-v2 archive.');
  }
  return Object.freeze({
    job_id: value.job_id,
    sha256: value.sha256,
    bytes: value.bytes,
    encryption: value.encryption
  });
}

function validateReceipt(value, attemptId, source) {
  if (value === null) return null;
  if (!isRecord(value) || value.version !== 1 || value.attempt_id !== attemptId
      || value.sha256 !== source.sha256 || value.bytes !== source.bytes
      || typeof value.verified_at !== 'string' || !Number.isFinite(Date.parse(value.verified_at))) {
    throw new Error('The destination completion receipt could not be verified. Keep this attempt for reconciliation.');
  }
  return Object.freeze({
    version: 1,
    attempt_id: attemptId,
    sha256: source.sha256,
    bytes: source.bytes,
    verified_at: value.verified_at
  });
}

export function validateDestinationAttempt(value) {
  if (!isRecord(value) || !UUID.test(value.attempt_id || '') || !isRecord(value.destination)
      || typeof value.destination.id !== 'string' || value.destination.id.length < 1 || value.destination.id.length > 64
      || typeof value.destination.label !== 'string' || value.destination.label.length < 1 || value.destination.label.length > 120
      || !['local', 'mounted'].includes(value.destination.kind) || !DIGEST.test(value.destination.config_revision || '')
      || !UUID.test(value.idempotency_key || '')
      || !isRecord(value.source) || !UUID.test(value.source.job_id || '') || !DIGEST.test(value.source.sha256 || '')
      || !Number.isSafeInteger(value.source.bytes) || value.source.bytes <= 0
      || !['plain', 'managed'].includes(value.source.encryption) || !ATTEMPT_STATES.has(value.status)
      || typeof value.phase !== 'string' || value.phase.length < 1 || value.phase.length > 80
      || !/^[a-z0-9_-]+$/i.test(value.phase)
      || !Number.isSafeInteger(value.copied_bytes) || value.copied_bytes < 0 || value.copied_bytes > value.source.bytes
      || typeof value.reconciliation_required !== 'boolean'
      || typeof value.source_release_reconciliation_required !== 'boolean'
      || (value.source_release_reconciliation_required && value.reconciliation_required !== true)
      || typeof value.cancel_available !== 'boolean'
      || !isRecord(value.risk) || !RISK_CONDITIONS.has(value.risk.condition)
      || value.risk.independence !== 'unverified' || value.risk.acknowledged !== true
      || (value.capacity !== null && !isRecord(value.capacity))
      || (value.error !== null && (!isRecord(value.error) || typeof value.error.code !== 'string'
        || !safeCode(value.error.code)
        || typeof value.error.message !== 'string' || value.error.message.length > 240))) {
    throw new Error('Delivery status could not be verified. Keep the source and refresh this attempt.');
  }
  const source = validateDestinationSource(value.source);
  const receipt = validateReceipt(value.receipt, value.attempt_id, source);
  if (value.status === 'verified' && !receipt) {
    throw new Error('The server marked this copy verified without a matching receipt. Keep the attempt for reconciliation.');
  }
  return Object.freeze({
    attempt_id: value.attempt_id,
    idempotency_key: value.idempotency_key,
    destination: Object.freeze({
      id: value.destination.id,
      label: value.destination.label,
      kind: value.destination.kind,
      config_revision: value.destination.config_revision
    }),
    source,
    status: value.status,
    phase: value.phase,
    copied_bytes: value.copied_bytes,
    capacity: value.capacity,
    risk: Object.freeze({ condition: value.risk.condition, independence: 'unverified', acknowledged: true }),
    receipt,
    reconciliation_required: value.reconciliation_required,
    source_release_reconciliation_required: value.source_release_reconciliation_required,
    cancel_available: value.cancel_available,
    error: value.error === null ? null : Object.freeze({ code: value.error.code, message: value.error.message })
  });
}

export function validateDestinationCatalog(value) {
  if (!isRecord(value) || typeof value.enabled !== 'boolean' || !CATALOG_STATES.has(value.state)
      || (value.config_revision !== null && !DIGEST.test(value.config_revision || ''))
      || !Array.isArray(value.destinations) || value.destinations.length > 64
      || !Array.isArray(value.attempts) || value.attempts.length > 128) {
    throw new Error('Registered destination status is unavailable or invalid. No copy was started.');
  }
  const ids = new Set();
  const destinations = value.destinations.map(item => validateDestination(item, ids));
  const attempts = value.attempts.map(validateDestinationAttempt);
  const attemptIds = new Set();
  for (const attempt of attempts) {
    if (attemptIds.has(attempt.attempt_id)) throw new Error('Pending delivery status contains a duplicate attempt.');
    attemptIds.add(attempt.attempt_id);
  }
  return Object.freeze({
    enabled: value.enabled,
    state: value.state,
    config_revision: value.config_revision,
    destinations: Object.freeze(destinations),
    attempts: Object.freeze(attempts)
  });
}

export function destinationSourceKey(source) {
  if (!source) return '';
  return `${source.job_id}\u0000${source.sha256}\u0000${source.bytes}`;
}

export function destinationRiskCopy(condition) {
  if (condition === 'same-filesystem') {
    return 'Same filesystem as source; this is not independent storage.';
  }
  if (condition === 'different-filesystem-unverified') {
    return 'Different filesystem observed. It may still share a device, site, or failure.';
  }
  if (condition === 'unknown') {
    return 'Filesystem relationship unknown.';
  }
  return 'Choose an available destination to see its filesystem relationship.';
}

export function catalogStatusCopy(catalog, freshness = 'fresh') {
  if (freshness === 'loading') return 'Checking destinations. This does not create or copy an archive.';
  if (freshness === 'unavailable') return 'Registered destinations could not be checked. No copy was started; refresh status before continuing.';
  if (!catalog) return 'Destination status is available only to an authenticated Owner while Data & Support is open.';
  if (catalog.state === 'disabled') return 'Manual copy is off. Backup and restore are unaffected.';
  if (catalog.state === 'invalid-configuration') return 'Destination configuration is invalid. No path or alternate target is shown.';
  if (catalog.state === 'reconciliation-required') return 'An earlier delivery needs reconciliation. Refresh it before preparing or starting another copy.';
  if (!catalog.destinations.length) return 'No registered destinations. Ask an administrator to configure one.';
  if (catalog.destinations.every(item => item.state === 'unavailable')) return 'Registered destinations are unavailable. No browser, plain-text, or alternate-target fallback is offered.';
  return 'Registered destinations ready.';
}

function formatScopeSummary(sourceScope) {
  if (!sourceScope || !Array.isArray(sourceScope.terrariumLabels) || !sourceScope.terrariumLabels.length) return '';
  return sourceScope.terrariumLabels.length <= 2
    ? sourceScope.terrariumLabels.join(', ')
    : `${sourceScope.terrariumLabels.length} enclosures`;
}

export function formatDestinationCopyLabel(source, sourceScope = null) {
  if (!source) return 'Copy this archive';
  const mode = source.encryption === 'managed' ? 'encrypted' : 'plain';
  const scopeLabel = formatScopeSummary(sourceScope);
  return scopeLabel ? `Copy ${scopeLabel} (${mode})` : `Copy prepared archive (${mode})`;
}

export function sourceStatusCopy(state, source, { preparationAvailable = true, sourceScope = null } = {}) {
  if (state === 'preparing') return 'Preparing one archive. The browser will not download it automatically.';
  if (state === 'unavailable') return 'No eligible settled selective-v2 application archive is ready. Protected-profile, keeper-continuity, and native-point jobs are separate scopes.';
  if (!source) {
    return preparationAvailable
      ? 'No prepared source yet. Prepare one above; Create & download keeps its existing behavior.'
      : 'No prepared source.';
  }
  const encryption = source.encryption === 'managed' ? 'Managed ciphertext' : 'Plain archive';
  const formattedSize = formatDestinationBytes(source.bytes);
  const compactSize = formattedSize.match(/\(([^)]+)\)$/)?.[1] || formattedSize;
  const scopeLabel = formatScopeSummary(sourceScope);
  return scopeLabel
    ? `Ready to copy · ${scopeLabel} · ${encryption} · ${compactSize}.`
    : `Ready to copy · ${encryption} · ${compactSize}.`;
}

export function attemptStatusCopy(attempt) {
  if (!attempt) return '';
  if (attempt.source_release_reconciliation_required) {
    if (attempt.status === 'verified') {
      return 'Verified. Destination readback and receipt remain valid; local source cleanup needs reconciliation.';
    }
    if (attempt.status === 'failed' || attempt.status === 'cancelled') {
      return `${ATTEMPT_COPY[attempt.status]} Local source cleanup still needs reconciliation; the destination outcome is unchanged.`;
    }
    return `${ATTEMPT_COPY[attempt.status] || ATTEMPT_COPY['reconciliation-required']} Local source cleanup also needs reconciliation.`;
  }
  return ATTEMPT_COPY[attempt.status] || 'The server is updating this delivery attempt.';
}

export function attemptReconciliationCopy(attempt) {
  return attempt?.source_release_reconciliation_required ? 'Reconcile source cleanup' : 'Reconcile same attempt';
}

export function attemptPhaseCopy(phase) {
  return PHASE_COPY[phase] || 'The server is recording the current copy phase.';
}

export function attemptIsUnresolved(attempt) {
  return Boolean(attempt && (attempt.reconciliation_required || attempt.source_release_reconciliation_required
    || !['verified', 'cancelled', 'failed'].includes(attempt.status)));
}

export function destinationAttemptMatchesBinding(attempt, binding) {
  return Boolean(attempt && binding
    && attempt.destination.id === binding.destination_id
    && attempt.destination.config_revision === binding.config_revision
    && attempt.source.job_id === binding.source_job_id
    && attempt.source.sha256 === binding.sha256
    && attempt.source.bytes === binding.bytes
    && attempt.idempotency_key === binding.idempotency_key
    && binding.risk_acknowledgement?.accepted === true
    && attempt.risk.condition === binding.risk_acknowledgement?.condition
    && attempt.risk.acknowledged === true);
}

export function destinationAttemptRequestBinding(value) {
  const attempt = validateDestinationAttempt(value);
  return Object.freeze({
    destination_id: attempt.destination.id,
    config_revision: attempt.destination.config_revision,
    source_job_id: attempt.source.job_id,
    sha256: attempt.source.sha256,
    bytes: attempt.source.bytes,
    idempotency_key: attempt.idempotency_key,
    risk_acknowledgement: Object.freeze({ accepted: true, condition: attempt.risk.condition })
  });
}

// These refusals occur after the server checks for an existing request key.
// Recorded attempts instead return their status, including any cleanup hold.
const PRE_ATTEMPT_REFUSALS = new Map([
  ['BACKUP_DELIVERY_CONFIG_STALE', 409],
  ['BACKUP_DELIVERY_CONFIG_UNAVAILABLE', 503],
  ['BACKUP_DELIVERY_DESTINATION_UNAVAILABLE', 503],
  ['BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED', 503],
  ['BACKUP_DELIVERY_SOURCE_UNAVAILABLE', 409],
  ['BACKUP_DELIVERY_SOURCE_MISMATCH', 409],
  ['BACKUP_DELIVERY_CAPACITY_INSUFFICIENT', 507]
]);

export function isDefinitivePreAttemptRejection(error, replay = false) {
  if (PRE_ATTEMPT_REFUSALS.has(error?.code)) return PRE_ATTEMPT_REFUSALS.get(error.code) === error.status;
  // An authorization or parsing error on replay says nothing about the first POST.
  return !replay && ((error?.code === 'BACKUP_DELIVERY_INVALID_INPUT' && error.status === 400)
    || (error?.code === 'BACKUP_DELIVERY_AUTHORITY_REQUIRED' && error.status === 403));
}

export function isExpiredSourceRefusal(error) {
  return error?.status === 409 && (error.code === 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE'
    || error.code === 'BACKUP_DELIVERY_SOURCE_MISMATCH');
}

export function isDestinationConfigurationRefusal(code) {
  return Boolean(typeof code === 'string' && (code.includes('CONFIG')
    || code.endsWith('_DESTINATION_UNAVAILABLE') || code.endsWith('_FILESYSTEM_UNSUPPORTED')));
}

export function sourceReleaseFailureCopy(error, attempt) {
  const outcome = attempt?.status === 'verified'
    ? 'The verified destination and receipt remain unchanged.'
    : 'The recorded destination outcome remains unchanged.';
  if (error?.status === 401 || error?.status === 403) {
    return `Owner session or permission changed. ${outcome} Sign in again before reconciling source cleanup.`;
  }
  if (error?.status === 429) {
    return `The destination service is receiving too many requests. ${outcome} Wait, then refresh this attempt.`;
  }
  if (isDestinationConfigurationRefusal(error?.code)) {
    return `The original destination configuration or availability changed. ${outcome} Refresh status; no alternate target will be used.`;
  }
  return `Source cleanup reconciliation was not confirmed. ${outcome} Refresh this same attempt; no new copy was started.`;
}

export function destinationReconciliationBlockedCopy(binding, catalog, freshness) {
  if (freshness !== 'fresh' || !catalog) return 'Refresh destination status before reconciliation. No alternate target will be used.';
  if (catalog.state === 'disabled') return 'Destination copying is disabled. Keep this attempt; no alternate target will be used.';
  if (catalog.state === 'invalid-configuration') return 'Destination configuration is invalid. Keep this attempt; no alternate target will be used.';
  if (!catalog.enabled || !['available', 'reconciliation-required'].includes(catalog.state)) {
    return 'Destination service status does not permit reconciliation. Keep this attempt; no alternate target will be used.';
  }
  if (binding.config_revision !== catalog.config_revision) {
    return 'Destination configuration changed since this attempt. Keep the original binding; no alternate target will be used.';
  }
  const destination = catalog.destinations.find(item => item.id === binding.destination_id);
  if (!destination || destination.state !== 'available') {
    return 'The original registered destination is unavailable. Keep this attempt; no alternate target will be used.';
  }
  return '';
}

export function formatDestinationBytes(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return 'Unavailable';
  if (bytes < 1024) return `${bytes.toLocaleString()} bytes`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unitIndex = -1;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  const formatted = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);
  return `${bytes.toLocaleString()} bytes (${formatted} ${units[unitIndex]})`;
}

export function renderDestinationOptions(documentRef, select, destinations, selectedId = '') {
  select.replaceChildren();
  const prompt = documentRef.createElement('option');
  prompt.value = '';
  prompt.textContent = 'Choose one registered destination';
  select.appendChild(prompt);
  for (const destination of destinations) {
    const option = documentRef.createElement('option');
    option.value = destination.id;
    option.textContent = `${destination.label} · ${destination.kind === 'mounted' ? 'Mounted' : 'Local'} · ${destination.state === 'available' ? 'Available' : 'Unavailable'}`;
    option.disabled = destination.state !== 'available';
    option.selected = destination.id === selectedId;
    select.appendChild(option);
  }
}
