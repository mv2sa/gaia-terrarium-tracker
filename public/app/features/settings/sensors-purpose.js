import { buildPurposeUpdateRequest, isPurposeConflict, parseLogicalSeriesProjection } from '../../domain/sensor-assignment-v10.js';
import { normalizeFieldWhitespace, trimAsciiWhitespace } from '../../core/form-validation.js';

const IMPACT_COPY = 'This changes current descriptive metadata only. History, calibration, series identity, name, connection, and saved reports remain unchanged.';
const REASSIGN_COPY = 'If the location, subject, terrarium, use, or measurement context changed, cancel and choose Reassign to create a new series.';

function purposeImpactHtml() {
  return `<div class="sensor-purpose-impact"><strong>What this changes</strong><p>${IMPACT_COPY}</p><p>${REASSIGN_COPY}</p></div>`;
}

function errorHtml(state, escapeHtml) {
  return state.error ? `<p class="field-error sensor-purpose-error" role="alert">${escapeHtml(state.error)}</p>` : '';
}

function purposeEditHtml(state, escapeHtml) {
  return `<div class="sensor-purpose-flow" role="region" aria-label="Edit Purpose for ${escapeHtml(state.name)}">
    <p class="sensor-logical-kicker">Current descriptive metadata</p><h4>Edit Purpose for ${escapeHtml(state.name)}</h4>
    ${purposeImpactHtml()}
    ${state.latestPurpose !== undefined ? `<div class="sensor-purpose-latest"><span>Latest saved Purpose</span><strong>${escapeHtml(state.latestPurpose)}</strong></div>` : ''}
    <label for="sensor-purpose-value">Purpose</label>
    <input id="sensor-purpose-value" class="sensor-probe-label form-full-width" type="text" value="${escapeHtml(state.draft)}" data-assignment-role="purpose-value" maxlength="64" aria-describedby="sensor-purpose-help">
    <p id="sensor-purpose-help" class="sensor-canary-note">Use a short description of what this logical series currently represents.</p>
    ${errorHtml(state, escapeHtml)}
    <div class="sensor-assignment-row-actions"><button type="button" class="btn secondary" data-assignment-action="purpose-cancel">Cancel</button><button type="button" class="btn primary" data-assignment-action="purpose-review">Review Purpose</button></div>
  </div>`;
}

function purposeReviewHtml(state, escapeHtml) {
  return `<div class="sensor-purpose-flow" role="region" aria-label="Review Purpose for ${escapeHtml(state.name)}">
    <p class="sensor-logical-kicker">Review current metadata</p><h4>Review Purpose for ${escapeHtml(state.name)}</h4>
    ${purposeImpactHtml()}
    <dl class="sensor-logical-review"><div><dt>Current Purpose</dt><dd>${escapeHtml(state.basePurpose)}</dd></div><div><dt>Proposed Purpose</dt><dd>${escapeHtml(state.draft)}</dd></div></dl>
    ${errorHtml(state, escapeHtml)}
    <div class="sensor-assignment-row-actions"><button type="button" class="btn secondary" data-assignment-action="purpose-back">Back</button><button type="button" class="btn primary" data-assignment-action="purpose-confirm"${state.busy ? ' disabled aria-busy="true"' : ''}>${state.busy ? 'Confirming…' : 'Confirm Purpose'}</button></div>
  </div>`;
}

function purposeStaleHtml(state, escapeHtml) {
  return `<div class="sensor-purpose-flow" role="region" aria-label="Purpose changed elsewhere for ${escapeHtml(state.name)}">
    <div class="sensor-purpose-stale" role="alert"><strong>Purpose changed while you were reviewing</strong><p>The latest saved Purpose was loaded. Your draft is preserved and has not been sent again.</p></div>
    <div class="sensor-purpose-compare"><div><span>Latest saved Purpose</span><strong>${escapeHtml(state.latestPurpose)}</strong></div><div><span>Your preserved draft</span><strong>${escapeHtml(state.draft)}</strong></div></div>
    ${purposeImpactHtml()}${errorHtml(state, escapeHtml)}
    <div class="sensor-assignment-row-actions"><button type="button" class="btn secondary" data-assignment-action="purpose-edit-stale">Edit draft</button>${state.canReview ? '<button type="button" class="btn primary" data-assignment-action="purpose-review-stale">Review preserved draft</button>' : '<button type="button" class="btn secondary" data-assignment-action="purpose-cancel">Close</button>'}</div>
  </div>`;
}

function purposeRefetchErrorHtml(state, escapeHtml) {
  return `<div class="sensor-purpose-flow" role="alert"><p class="sensor-logical-kicker">Purpose update needs confirmation</p><h4>Could not reload authoritative sensor details</h4><p>Your draft is preserved. Mutation controls remain locked until the current browser-v2 projection can be loaded.</p>${errorHtml(state, escapeHtml)}<button type="button" class="btn secondary" data-assignment-action="purpose-retry-refetch">Retry authoritative reload</button></div>`;
}

function purposeFlowHtml(state, { escapeHtml = String } = {}) {
  if (state.step === 'review') return purposeReviewHtml(state, escapeHtml);
  if (state.step === 'stale') return purposeStaleHtml(state, escapeHtml);
  if (state.step === 'refetch-error') return purposeRefetchErrorHtml(state, escapeHtml);
  return purposeEditHtml(state, escapeHtml);
}

function createPurposeController(host) {
  let state = null, generation = 0;
  const lockOwner = Symbol('purpose-controller');
  function retireInvalidatedLock(opGen, capturedState, context) {
    if (generation !== opGen || state !== capturedState || !host.contextIsCurrent || host.contextIsCurrent(context)) return;
    // Publication authority can expire without replacing this editor. Retain the draft and
    // recoverable Back/Cancel flow, but never keep a settled request's lock or unlock a new owner.
    state = { ...capturedState, busy: false };
    host.unlock(lockOwner);
  }
  const body = () => document.getElementById('sensor-assignment-body');
  function render(focusKind) { if (!state || !body()) return; host.setView('purpose-action'); body().innerHTML = purposeFlowHtml(state, { escapeHtml: host.escapeHtml }); if (focusKind === 'field') body().querySelector('[data-assignment-role="purpose-value"]')?.focus({ preventScroll: true }); if (focusKind === 'confirm') body().querySelector('[data-assignment-action="purpose-confirm"]')?.focus({ preventScroll: true }); }
  function open(row) { if (!row || !host.purposeEnabled() || !Number.isInteger(row.purposeVersion) || host.locked()) return; ++generation; state = { step: 'edit', originRowKey: row.key, seriesId: row.seriesId, name: row.name, basePurpose: row.purpose, basePurposeVersion: row.purposeVersion, draft: row.purpose, error: null, busy: false }; render('field'); }
  function draftValue() { return body()?.querySelector('[data-assignment-role="purpose-value"]')?.value ?? state?.draft ?? ''; }
  function review() {
    if (!state || state.step !== 'edit') return;
    const field = body()?.querySelector('[data-assignment-role="purpose-value"]');
    const value = field ? normalizeFieldWhitespace(field) : trimAsciiWhitespace(draftValue());
    state = { ...state, draft: value, error: null };
    if (!host.validatePurpose(field, value)) return;
    if (value === state.basePurpose) { state = { ...state, error: 'Purpose is unchanged. Edit it or cancel.' }; render('field'); return; }
    state = { ...state, step: 'review' };
    render('confirm');
  }
  function back() { if (state) { state = { ...state, step: 'edit', error: null }; render('field'); } }
  function cancel() { if (!state) return; const key = state.originRowKey; state = null; ++generation; host.setView('editor'); host.unlock(lockOwner); host.renderSummary({ kind: 'manage', rowKey: key }); }
  async function refetch({ stale = state?.stale } = {}) {
    const prior = state;
    if (!prior) return false;
    const opGen = ++generation;
    const capturedState = prior;
    const context = host.captureContext?.();
    const isCurrent = () => generation === opGen && state === capturedState &&
      (!host.contextIsCurrent || host.contextIsCurrent(context));
    host.beginOperation?.('purpose-refetch');
    try {
      if (!host.v2Permitted()) throw new Error('The exact browser-v2 Purpose contract could not be confirmed.');
      const response = await host.api().fetchLogicalSeries('v2');
      if (!isCurrent()) return false;
      if (!response.ok) throw new Error('The exact browser-v2 Purpose contract could not be confirmed.');
      const data = await response.json();
      if (!isCurrent()) return false;
      const parsed = parseLogicalSeriesProjection(data, { format: 'v2', mapCapabilities: host.capabilities(), responseHeaders: response.headers });
      if (!parsed || !parsed.valid) throw new Error('The exact browser-v2 Purpose contract could not be confirmed.');
      const latest = parsed.series.find(row => row.series_id === capturedState.seriesId);
      if (!latest || !Number.isInteger(latest.purpose_version)) throw new Error('This logical series is no longer available.');
      if (!isCurrent()) return false;
      host.applyProjection(parsed);
      if (stale || (prior.step === 'refetch-error' && latest.purpose !== capturedState.draft)) {
        state = { ...capturedState, step: 'stale', latestPurpose: latest.purpose, basePurpose: latest.purpose, basePurposeVersion: latest.purpose_version, canReview: latest.purpose !== capturedState.draft, busy: false, error: latest.purpose === capturedState.draft ? 'Your draft now matches the latest saved Purpose. Edit it or close.' : null };
        host.unlock(lockOwner);
        render();
        body()?.querySelector('[data-assignment-action="purpose-review-stale"], [data-assignment-action="purpose-edit-stale"], [data-assignment-action="purpose-cancel"]')?.focus({ preventScroll: true });
        return true;
      }
      state = null;
      host.unlock(lockOwner);
      host.renderFull({ kind: 'manage', rowKey: capturedState.seriesId });
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      state = { ...capturedState, step: 'refetch-error', stale, busy: false, error: error.message };
      host.lock(lockOwner);
      render();
      return false;
    } finally {
      host.endOperation?.('purpose-refetch');
      retireInvalidatedLock(opGen, capturedState, context);
    }
  }
  async function confirm() {
    const prior = state;
    if (!prior || prior.step !== 'review' || prior.busy || host.locked()) return;
    state = { ...prior, busy: true, error: null };
    const capturedState = state;
    const opGen = ++generation;
    const context = host.captureContext?.();
    const isCurrent = () => generation === opGen && state === capturedState &&
      (!host.contextIsCurrent || host.contextIsCurrent(context));
    host.lock(lockOwner);
    render();
    let operationId;
    try {
      operationId = host.operationId();
    } catch (error) {
      if (isCurrent()) { host.unlock(lockOwner); state = { ...prior, error: error.message }; render(); }
      return;
    }
    host.beginOperation?.('purpose-update');
    try {
      const request = buildPurposeUpdateRequest({ operationId, basePurposeVersion: capturedState.basePurposeVersion, purpose: capturedState.draft }),
        response = await host.api().updatePurpose(capturedState.seriesId, request);
      if (!isCurrent()) return;
      const data = await response.json().catch(() => ({}));
      if (!isCurrent()) return;
      if (!response.ok) {
        if (isPurposeConflict(response)) {
          state = { ...capturedState, busy: false };
          await refetch({ stale: true });
          return;
        }
        throw new Error(data.error || data.code || 'Could not update Purpose.');
      }
      host.toast(data.result === 'no_change' ? 'Purpose was already current.' : 'Purpose updated. Current descriptive metadata changed; history and saved reports are unchanged.', 'success');
      state = { ...capturedState, busy: false };
      await refetch({ stale: false });
    } catch (error) {
      if (!isCurrent()) return;
      host.unlock(lockOwner);
      state = { ...capturedState, step: 'review', busy: false, error: error.message };
      render();
    } finally {
      host.endOperation?.('purpose-update');
      retireInvalidatedLock(opGen, capturedState, context);
    }
  }
  function reviewStale() { if (state?.canReview) { state = { ...state, step: 'review', error: null }; render('confirm'); } }
  return { reset() { state = null; ++generation; host.unlock(lockOwner); }, state: () => state, draftValue, open, review, back, cancel, confirm, refetch, reviewStale };
}

export { IMPACT_COPY, REASSIGN_COPY, purposeFlowHtml, createPurposeController };
