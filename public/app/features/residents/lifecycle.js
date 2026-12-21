/* v8 ignore start -- Resident lifecycle DOM/network orchestration extracted from public/app.js;
   covered by focused Vitest coverage plus smoke/browser journeys. */
// Evergreen EV-01B: the four lifecycle mutations (create, archive, reactivate, succession) share
// one durable server contract (`lib/services/resident-lifecycle.js`) -- every request carries a
// fresh `operation_id` and the `expected_context_epoch` the keeper's browser last saw, and every
// response/error uses the exact vocabulary documented at the top of this file's error map. This
// module is the single frontend seam that speaks that contract; dialogs/roster rendering call
// these functions and never build the request body or read `error.code` themselves.
import { appState } from '../../app-state.js';
import { MAX_ACTIVE_RESIDENTS, generateLifecycleOperationId, hasLifecycleAuthority } from './model.js';
import { captureRosterScope } from './roster-scope.js';
import { recordWriteReady } from '../evidence/record-actor.js';
import { validDate } from '../weights/values.js';

let activeCtx = null;

export function init(ctx) {
  activeCtx = ctx;
  return ctx;
}

function dep(name) {
  return activeCtx?.deps?.[name];
}

function action(name) {
  return activeCtx?.actions?.[name];
}

function call(name, ...args) {
  const fn = dep(name) || action(name);
  return typeof fn === 'function' ? fn(...args) : undefined;
}

function apiPathForTerrarium(...args) { return call('apiPathForTerrarium', ...args); }

// Grounded copy for every typed `LIFECYCLE_*` code the route can return
// (`routes/resident-lifecycle.js`). `retryable` mirrors the server's own `retryable` flag so a
// caller never has to re-derive it from the code.
const LIFECYCLE_ERROR_COPY = {
  LIFECYCLE_INVALID_REQUEST: { message: 'That request was missing required information. Try again.', retryable: false },
  LIFECYCLE_INVALID_PROFILE: { message: 'A complete, unique resident profile (name and species) is required.', retryable: false },
  LIFECYCLE_INVALID_REASON: { message: 'Choose an archive reason before continuing.', retryable: false },
  LIFECYCLE_INVALID_DATE: { message: 'That date is invalid, incomplete, or in the future. A completed date must be a full past day.', retryable: false },
  LIFECYCLE_INVALID_SUCCESSION: { message: 'The outgoing resident must be the current primary with an open occupancy period, and the new arrival cannot be before their departure.', retryable: false },
  LIFECYCLE_ACTIVE_LIMIT: { message: `You can have up to ${MAX_ACTIVE_RESIDENTS} active residents at once.`, retryable: false },
  LIFECYCLE_REPLACEMENT_REQUIRED: { message: 'Choose which active resident becomes primary before archiving the current primary.', retryable: false },
  LIFECYCLE_DECEASED_CONFIRMATION: { message: 'Confirm this was recorded in error before reactivating a resident marked deceased.', retryable: false },
  LIFECYCLE_CONFLICT: { message: 'That resident\u2019s status already changed. Reload and try again.', retryable: true },
  LIFECYCLE_INVALID_OPERATION: { message: 'That action is not available.', retryable: false },
  LIFECYCLE_INVALID_TRANSITION: { message: 'That change would leave the resident roster in an invalid state.', retryable: false },
  LIFECYCLE_EPOCH_CONFLICT: { message: 'This enclosure\u2019s resident data changed elsewhere. Reload Settings and try again.', retryable: true },
  LIFECYCLE_OPERATION_CONFLICT: { message: 'That request was already sent with different details. Reload and try again.', retryable: true },
  LIFECYCLE_OPERATION_SUPERSEDED: { message: 'That request was superseded by a newer change. Reload to see the current roster.', retryable: false },
  LIFECYCLE_LOCK_BUSY: { message: 'Resident data is busy saving elsewhere. Try again in a moment.', retryable: true },
  LIFECYCLE_REPAIR_PENDING: { message: 'Resident data is finishing a previous save. Try again in a moment.', retryable: true },
  LIFECYCLE_FORBIDDEN: { message: 'You do not have permission to change residents.', retryable: false },
  LIFECYCLE_AUTHORITY_UNAVAILABLE: { message: 'Resident data could not be read. Try again.', retryable: true },
  LIFECYCLE_DURABLE_STATE_CORRUPT: { message: 'Resident data could not be verified. Try again.', retryable: true }
};
const LIFECYCLE_DEFAULT_ERROR = { message: 'Could not save that change. Try again.', retryable: false };

export function lifecycleErrorCopy(code) {
  return LIFECYCLE_ERROR_COPY[code] || LIFECYCLE_DEFAULT_ERROR;
}

// The durability contract guarantees that once a mutation is `committed: true`, the JSON was
// already replaced -- a caller must apply `error.response` (the exact envelope the keeper would
// have received on success) rather than treat this as a failed, un-applied change. See
// `.slim/deepwork/evergreen-ev01b.md` "Authoritative commit and derived repair".
//
// The grounded, keeper-facing copy always wins over the server's raw technical `error` string
// (`lifecycleErrorCopy(code)` is spread last), so a dialog never has to re-derive copy from a
// code itself; an unrecognized code still falls back to `LIFECYCLE_DEFAULT_ERROR`.
function lifecycleError(code, extra = {}) {
  return Object.assign(new Error(''), { code, ...lifecycleErrorCopy(code), ...extra });
}

const pendingChanges = new WeakMap();

async function postResidentLifecycle(path, body, scope = captureRosterScope(appState)) {
  if (!scope.current() || !hasLifecycleAuthority(appState.currentBaseline)) {
    throw lifecycleError('LIFECYCLE_AUTHORITY_UNAVAILABLE', { message: 'Resident data is not ready yet. Reload Settings and try again.' });
  }
  if ([body.arrival_date, body.departure_date].some(value => value != null && !validDate(value))) {
    throw lifecycleError('LIFECYCLE_INVALID_DATE');
  }
  const previous = pendingChanges.get(scope);
  if (!recordWriteReady(activeCtx)) throw lifecycleError('LIFECYCLE_FORBIDDEN', { uncertain: Boolean(previous) });
  const fingerprint = JSON.stringify([path, body]);
  if (previous && previous.fingerprint !== fingerprint) throw lifecycleError('LIFECYCLE_OPERATION_CONFLICT');
  const operation = previous || { fingerprint, id: generateLifecycleOperationId() };
  pendingChanges.set(scope, operation);
  let resp, data;
  try {
    resp = await fetch(apiPathForTerrarium(path, scope.terrarium), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operation_id: operation.id, expected_context_epoch: scope.revision, ...body })
    });
    data = await resp.json();
    const receipt = resp.ok ? data : data?.committed === true ? data.response : null;
    if (resp.ok || data?.committed === true) {
      if (!receipt?.authority || receipt.operation_id !== operation.id) throw new Error();
    } else if (!data?.code) throw new Error();
  } catch {
    throw lifecycleError('LIFECYCLE_UNAVAILABLE', { uncertain: true,
      message: 'Save status unknown. Retry sends the same request. Check the roster before starting another change.' });
  }
  // Retryable copy can also mean “reload the roster”. A definitive conflict
  // releases the old operation; an unavailable authority cannot settle it.
  const unconfirmed = resp.status >= 500 || ['LIFECYCLE_LOCK_BUSY', 'LIFECYCLE_REPAIR_PENDING',
    'LIFECYCLE_AUTHORITY_UNAVAILABLE', 'LIFECYCLE_DURABLE_STATE_CORRUPT'].includes(data.code);
  if (!resp.ok && data.committed !== true && unconfirmed) {
    throw lifecycleError(data.code, { uncertain: true });
  }
  pendingChanges.delete(scope);
  if (!resp.ok) {
    throw lifecycleError(data.code, {
      committed: data.committed === true,
      response: data.response,
      repairStatus: data.repair_status
    });
  }
  return data;
}

export async function createResident({ resident, arrivalDate = null, primary, scope } = {}) {
  const body = {
    resident,
    arrival_date: arrivalDate,
    ...(primary === true ? { primary: true } : {})
  };
  return postResidentLifecycle('/api/residents', body, scope);
}

export async function archiveResident(residentId, { reason, departureDate = null, replacementPrimaryId = null, scope } = {}) {
  const body = {
    reason,
    departure_date: departureDate,
    ...(replacementPrimaryId ? { replacement_primary_id: replacementPrimaryId } : {})
  };
  return postResidentLifecycle(`/api/residents/${encodeURIComponent(residentId)}/archive`, body, scope);
}

export async function reactivateResident(residentId, { arrivalDate = null, primary, correctionConfirmation, scope } = {}) {
  const body = {
    arrival_date: arrivalDate,
    ...(primary === true ? { primary: true } : {}),
    ...(correctionConfirmation === true ? { correction_confirmation: true } : {})
  };
  return postResidentLifecycle(`/api/residents/${encodeURIComponent(residentId)}/reactivate`, body, scope);
}

export async function succeedResident({ outgoingResidentId, resident, reason, departureDate = null, arrivalDate = null, scope } = {}) {
  const body = {
    outgoing_resident_id: outgoingResidentId,
    resident,
    reason,
    departure_date: departureDate,
    arrival_date: arrivalDate
  };
  return postResidentLifecycle('/api/residents/succession', body, scope);
}

// Applies a successful lifecycle response to shared app state without touching any other
// unsaved Settings section: lifecycle mutations only ever change resident/occupancy topology
// (`lib/resident-lifecycle.js` never writes enclosure/soil/schedule fields), so this intentionally
// merges just the resident-related keys from the returned authority rather than replacing the
// whole `appState.currentBaseline` (which would silently discard an in-progress edit elsewhere on
// the form).
//
// This only protects the in-memory `appState.currentBaseline` object. The sibling DOM-level risk --
// an unsaved keeper edit still sitting in the Enclosure Baseline Settings form itself when the
// roster DOM gets re-rendered from this same authority -- is guarded separately in
// `lifecycle-dialogs.js` (`confirmProceedWithUnsavedBaseline()`, finding 7): every dialog that
// leads here has already required the keeper to save or explicitly discard that first.
export function applyLifecycleAuthority(authority) {
  if (!authority) return;
  appState.currentBaseline = {
    ...(appState.currentBaseline || {}),
    residents: authority.residents,
    resident: authority.residents.find(r => r.id === authority.primary_resident_id) || null,
    primary_resident_id: authority.primary_resident_id,
    context_epoch: authority.context_epoch
  };
}
