// Shared frontend resident-context envelope classifier (Evergreen EV-01A2).
//
// `GET /api/baseline`, `GET /api/last-sighting`, and `GET /api/unconfirmed-sightings` all speak
// one four-outcome vocabulary once the backend cutover is active: `active`, `not_applicable`,
// `unavailable`, and `ambiguous` (see `.slim/deepwork/evergreen-ev01a.md` "Final wire contract").
// With the unified cutover gate off (today's production default), every one of those endpoints
// keeps returning its original legacy raw shape (a bare baseline object, a bare entry-or-null, or
// a bare array) with no envelope at all.
//
// This module is the single place that tells the two shapes apart. It never assumes a gate state
// and never reads a browser-local flag -- Evergreen intentionally has no frontend-only cutover
// flag; the response body itself is the only signal. Every caller stays correct whether the
// backend cutover is off (today) or on (once EV-01A2 backend activation ships), without a second
// frontend change.
//
// `classifyResidentContext(payload)` returns `null` when `payload` does not look like an
// authority envelope (the exact legacy raw shape); callers keep their existing legacy handling
// unchanged in that case. It returns `{ outcome, data, context, code, reason }` when `payload` is
// an envelope, for both the 200 active/not_applicable case and the 503 unavailable/ambiguous case
// (both use the same `{ outcome, data, ... }` vocabulary, so one check covers both).

const RESIDENT_CONTEXT_OUTCOMES = Object.freeze(['active', 'not_applicable', 'unavailable', 'ambiguous']);

// Canonical calm empty-state copy, reused everywhere `not_applicable` renders. Keep this literal
// so "No active residents" reads as one system state across Reports, Observations, Trends, and
// Settings rather than five differently-worded messages.
const RESIDENT_EMPTY_ICON = '🌱';
const RESIDENT_EMPTY_TITLE = 'No active residents';

// A legacy raw baseline/last-sighting/unconfirmed-sightings payload never carries both an
// `outcome` key drawn from this exact vocabulary AND a `data` key at the same time, so this
// heuristic cannot false-positive against real baseline JSON (which has no `outcome`/`data`
// top-level fields) or a real last-sighting entry/array.
function isResidentContextEnvelope(payload) {
  return !!payload &&
    typeof payload === 'object' &&
    !Array.isArray(payload) &&
    RESIDENT_CONTEXT_OUTCOMES.includes(payload.outcome) &&
    Object.prototype.hasOwnProperty.call(payload, 'data');
}

function classifyResidentContext(payload) {
  if (!isResidentContextEnvelope(payload)) return null;
  return {
    outcome: payload.outcome,
    data: payload.data,
    context: (payload.context && typeof payload.context === 'object' && !Array.isArray(payload.context)) ? payload.context : null,
    code: typeof payload.code === 'string' ? payload.code : null,
    reason: typeof payload.reason === 'string' ? payload.reason : null
  };
}

// `unavailable`/`ambiguous` are the two fail-closed outcomes: something is genuinely wrong
// (unreadable/malformed authority, overlapping occupancy, an unknown timestamp) and the UI must
// never render this as the calm "No active residents" empty state.
function residentContextIsError(outcome) {
  return outcome === 'unavailable' || outcome === 'ambiguous';
}

// Grounded copy for `renderErrorState()`. `ambiguous` points the keeper at the one place that can
// actually resolve it (overlapping occupancy periods reviewed in Settings); `unavailable` is a
// generic retry-worthy fault.
function residentContextErrorCopy(classified = {}) {
  if (classified?.outcome === 'ambiguous') {
    return {
      title: 'Resident status is ambiguous',
      message: 'Overlapping occupancy records need review in Settings \u2192 Residents & Care before this can resolve.'
    };
  }
  return {
    title: 'Resident status can\u2019t be determined',
    message: 'Try again. If this keeps happening, check Settings \u2192 Residents & Care.'
  };
}

export {
  RESIDENT_CONTEXT_OUTCOMES,
  RESIDENT_EMPTY_ICON,
  RESIDENT_EMPTY_TITLE,
  isResidentContextEnvelope,
  classifyResidentContext,
  residentContextIsError,
  residentContextErrorCopy
};
