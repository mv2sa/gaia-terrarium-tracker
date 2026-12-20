import { requirePorts } from '../../core/ports.js';
import { applyFieldValidity, clearFieldValidity } from '../../core/form-validation.js';
import { showConfirmDialog as defaultConfirmDialog } from '../../../components.js';
import { keeperError, manifestHtml, manifestProviderName, reportSendDisclosure, reviewAvailability, validatePrepared, validateTurn } from './presentation.js';
import { evidenceHtml } from './evidence.js';
import { clientContractError } from './api.js';
import { actionViewport, finishReviewProgress, placeReviewFeedback, renderReviewError, revealReviewFeedback, stillAtAction } from './review-feedback.js';
import { publishKeeperTurn } from './review-turn.js';
import { reloadPreparationReport, renderPreparationError } from './preparation-feedback.js';
import { experimentalFeatureEnabled } from '../../core/experimental-access.js';
import { hostedByName, knownProvider, providerDisplayName, providerIdOf } from './providers.js';

const PRESETS = Object.freeze({ overview: 'Find meaningful patterns and connections in this saved report, explain the supporting facts and evidence limits, and point out what I might have overlooked. Do not invent statistics or assume causes.',
  changed: 'What changed in this report? Connect recorded trends and changes only where this saved snapshot supports them.',
  review: 'Why did these items appear for review? Explain the supporting facts and their limits without diagnosing a cause.',
  missing: 'What evidence is missing, and which gaps most limit the interpretation of this report?',
  comparison: 'What can an equal-period comparison tell me using only comparisons already present in this saved report? If no comparable evidence is included, say what is missing; do not fetch or invent another period.',
  veterinarian: 'Prepare a factual handoff I could share with a veterinarian using only this saved report: recorded observations, dates, measurements, gaps, and questions. Do not diagnose. Do not recommend treatment. Keep this handoff factual; environmental monitoring is not veterinary advice.' });
const PRESET_HELP = Object.freeze({
  overview: 'Look for connections across recorded trends, probes, targets and timing, with supporting facts and clear limits.',
  changed: 'Explain changes actually recorded in this snapshot, and distinguish supported comparisons from missing history.',
  review: 'Explain which recorded facts deserve a closer look and why, without treating review priorities as a diagnosis.',
  missing: 'Identify gaps that could change the interpretation, and suggest which retained evidence to inspect next.',
  comparison: 'Compare equal periods only where this snapshot already contains compatible evidence. No other period is fetched.',
  veterinarian: 'Organize recorded observations, dates, measurements and gaps for a factual discussion with a veterinarian.',
  custom: 'Ask about the displayed saved report. The answer must stay within its recorded evidence and limits.'
});
const node = (ctx, id) => ctx.deps.document.getElementById(id);
const view = ctx => ctx.state.keeperReview;
const context = ctx => view(ctx).ports.getReportContext();
const preparationLoading = ctx => view(ctx).preparationReload || context(ctx).latestLoading;
const identity = value => [value.epoch, value.scopeId, value.blocked, value.demo].join('|');
const authority = ctx => context(ctx).demo || view(ctx).ports.canUseProvider() === true;
const allowed = ctx => authority(ctx);
const canStart = ctx => experimentalFeatureEnabled(ctx, 'keeper_ai') && authority(ctx);
const authorizationFailure = error => [401, 403].includes(error?.status)
  || /^(AUTH_REQUIRED|AUTHORIZATION_REQUIRED|FORBIDDEN|UNAUTHORIZED)$/.test(String(error?.code || ''));
const contextFailure = error => error?.status === 410 || /EXPIRED|CONTEXT|SNAPSHOT|STALE|NOT_FOUND/.test(String(error?.code || ''));
const AUTH_END_MESSAGE = 'This review has ended because access could not be verified. Sign in again or check your account access before starting a new review.';

function invalidateRejectedContext(ctx, error) {
  const reason = authorizationFailure(error) ? 'auth'
    : error?.code !== 'EVIDENCE_NOT_FOUND' && contextFailure(error) ? 'expired' : null;
  if (!reason) return false;
  const message = reason === 'auth' ? AUTH_END_MESSAGE : keeperError(error);
  invalidateKeeperReview(ctx, { reason });
  setMessage(ctx, 'keeper-error', message);
  return true;
}

function renderPresetHelp(ctx) {
  node(ctx, 'keeper-preset-help').textContent = PRESET_HELP[node(ctx, 'keeper-preset').value] || PRESET_HELP.custom;
}

function ensureAccess(ctx) {
  const v = view(ctx), key = v.ports.getIdentityKey();
  if (!authority(ctx) || (v.identityKey !== undefined && v.identityKey !== key)) invalidateKeeperReview(ctx, { reason: 'auth' });
  v.identityKey = key;
  return authority(ctx);
}

function evidenceController(v) {
  const controller = new AbortController();
  v.evidenceRequests ||= new Set();
  v.evidenceRequests.add(controller);
  return controller;
}

export function initKeeperReview(ctx, ports) {
  if (!ctx.state.keeperReview) ctx.state.keeperReview = { generation: 0, turns: 0, busy: false, status: null };
  if (ports) view(ctx).ports = Object.freeze({ ...requirePorts('Keeper review', ports, ['getReportContext', 'getActiveTabId', 'canUseProvider', 'getIdentityKey']),
    ...(typeof ports.reloadSavedReport === 'function' ? { reloadSavedReport: ports.reloadSavedReport } : {}),
    ...(typeof ports.showConfirmDialog === 'function' ? { showConfirmDialog: ports.showConfirmDialog } : {}),
    ...(typeof ports.onSavedReviewsChanged === 'function' ? { onSavedReviewsChanged: ports.onSavedReviewsChanged } : {}),
    api: Object.freeze({ ...requirePorts('Keeper API', ports.api, ['status', 'prepare', 'turn', 'evidence', 'end']),
      ...(typeof ports.api.saveReviewTurn === 'function' ? { saveReviewTurn: ports.api.saveReviewTurn } : {}) }) });
  return ctx;
}

function setMessage(ctx, id, message) {
  if (id === 'keeper-error') { renderReviewError(ctx, message); return; }
  const el = node(ctx, id);
  if (el) { el.textContent = message; el.hidden = !message; }
}

function ready(ctx) {
  const c = context(ctx), s = view(ctx).status;
  return canStart(ctx) && !c.blocked && c.snapshot?.scope?.id === c.scopeId && Boolean(c.snapshot?.report) && (c.demo || (c.snapshot.status === 'saved' && knownProvider(providerIdOf(s)) && s?.configured && s.validated && s.enabled && s.provider_selection_required !== true && s.usage?.calls < s.daily_limit));
}

const pinnedProviderMatches = (status, manifest) => status?.enabled && status.validated && status.configured
  && !status.provider_selection_required && (status.review_model_id ?? status.model) === manifest.model.id
  && providerDisplayName(providerIdOf(status)) === manifestProviderName(manifest);

const hasQuestionDraft = ctx => Boolean(node(ctx, 'keeper-question')?.value.trim() || node(ctx, 'keeper-followup')?.value.trim());

export function keeperReviewHasWork(ctx) {
  const v = view(ctx);
  return Boolean(v?.busy || v?.prepared || v?.statusRequest || v?.preparationReload || hasQuestionDraft(ctx));
}

export function syncKeeperReviewAdmission(ctx) {
  if (!view(ctx)?.ports || !node(ctx, 'keeper-review')) return;
  renderKeeperAvailability(ctx);
  renderSendAvailability(ctx);
}

function renderKeeperAvailability(ctx) {
  const v = view(ctx);
  if (!v?.ports || !node(ctx, 'keeper-review')) return;
  const c = context(ctx);
  setMessage(ctx, 'keeper-availability', [v.snapshotNotice, reviewAvailability(c, v.status, allowed(ctx))].filter(Boolean).join(' '));
  const showPausedDraft = allowed(ctx) && !experimentalFeatureEnabled(ctx, 'keeper_ai') && (v.busy || hasQuestionDraft(ctx));
  node(ctx, 'keeper-prepare-form').hidden = (!ready(ctx) && !showPausedDraft) || Boolean(v.prepared);
  const report = c.snapshot?.report;
  setMessage(ctx, 'keeper-pinned', report ? `Using ${report.scope.name} · ${report.period.startDate} – ${report.period.endDate} · ${report.period.timezone} · ${c.demo ? 'synthetic snapshot' : `saved ${c.snapshot.saved_at}`}. The controls above do not change this snapshot.` : '');
}

function releaseContext(ctx, prepared, scopeId, local, identityKey) {
  const ports = view(ctx).ports;
  if (prepared?.review_id && (local || (ports.canUseProvider() === true && identityKey === ports.getIdentityKey()))) {
    void ports.api.end({ scopeId, reviewId: prepared.review_id }).catch(() => {});
  }
}

export function invalidateKeeperReview(ctx, { reason = 'changed', focus = false, refresh = true } = {}) {
  const v = view(ctx);
  if (!v?.ports) return;
  const hadReview = Boolean(v.prepared);
  const editing = reason === 'edit' && v.pinned === context(ctx).snapshot && v.scopeId === context(ctx).scopeId
    && v.identityKey === v.ports.getIdentityKey() && allowed(ctx);
  const preserveDraft = editing || (reason === 'snapshot' && !hadReview);
  const restoreFocus = focus || (!preserveDraft && reason !== 'pagehide' && v.ports.getActiveTabId() === 'tab-reports'
    && node(ctx, 'keeper-review')?.contains(ctx.deps.document.activeElement));
  v.generation++;
  if (reason !== 'snapshot') {
    v.statusGeneration = (v.statusGeneration || 0) + 1;
    v.statusRequest?.controller.abort();
    v.statusRequest = null;
    v.snapshotNotice = '';
  }
  v.evidenceRequests?.forEach(controller => controller.abort());
  v.evidenceRequests?.clear();
  v.saveRequests?.forEach(controller => controller.abort());
  v.saveRequests?.clear();
  v.savedTurns?.clear();
  v.controller?.abort();
  if (!preserveDraft) { v.preparationReload?.controller.abort(); v.preparationReload = null; }
  clearTimeout(v.expiryTimer);
  releaseContext(ctx, v.prepared, v.scopeId, v.local, v.identityKey);
  Object.assign(v, { prepared: null, pinned: null, question: '', turns: 0, busy: false, controller: null, scopeId: null, sendBlocked: false, remaining: null, local: false });
  if (['auth', 'scope', 'evidence-reset', 'registry-change', 'unbind', 'settings'].includes(reason)) {
    v.status = null;
    v.statusContext = null;
    v.statusError = '';
  }
  if (hadReview && reason === 'snapshot') v.snapshotNotice = 'The displayed report changed, so the previous Keeper AI review has ended. Prepare a new review of the saved snapshot now shown above.';
  if (!node(ctx, 'keeper-review')) return;
  node(ctx, 'keeper-review').setAttribute('aria-busy', 'false');
  if (editing) node(ctx, 'keeper-prepare-form').append(node(ctx, 'keeper-action-feedback'));
  else if (!preserveDraft) node(ctx, 'keeper-review').append(node(ctx, 'keeper-action-feedback'));
  for (const id of ['keeper-manifest', 'keeper-conversation', 'keeper-working', 'keeper-error', 'keeper-usage', 'keeper-pending-question', 'keeper-response-ready']) node(ctx, id).hidden = true;
  for (const id of ['keeper-transcript', 'keeper-manifest-content']) node(ctx, id).replaceChildren();
  node(ctx, 'keeper-pending-question').textContent = '';
  for (const id of preserveDraft ? ['keeper-followup'] : ['keeper-question', 'keeper-followup']) { node(ctx, id).value = ''; clearFieldValidity(node(ctx, id)); }
  node(ctx, 'keeper-send-consent').checked = false;
  if (!preserveDraft) node(ctx, 'keeper-include-notes').checked = false;
  // Keep the established preset reset for Change question, but never replace a
  // keeper's own question or reset the independently chosen notes draft.
  const preset = node(ctx, 'keeper-preset');
  if (!preserveDraft || (editing && preset.value !== 'custom')) preset.value = 'overview';
  renderPresetHelp(ctx);
  node(ctx, 'keeper-custom-field').hidden = node(ctx, 'keeper-preset').value !== 'custom';
  setBusy(ctx, false);
  renderKeeperAvailability(ctx);
  if (v.statusError) setMessage(ctx, 'keeper-error', v.statusError);
  if (hadReview && reason === 'settings') setMessage(ctx, 'keeper-availability', 'AI settings changed, so the previous review has ended. Availability will refresh when you return to Reports.');
  if (reason === 'expired') setMessage(ctx, 'keeper-error', 'This review has expired and its conversation has ended. Prepare a new review of the displayed saved report.');
  if (editing && !node(ctx, 'keeper-prepare-form').hidden) {
    node(ctx, node(ctx, 'keeper-preset').value === 'custom' ? 'keeper-question' : 'keeper-preset').focus();
  } else if (restoreFocus) node(ctx, 'keeper-review-heading').focus({ preventScroll: reason !== 'restart' });
  if (refresh && reason === 'settings' && v.ports.getActiveTabId() === 'tab-reports') void enterKeeperReview(ctx);
}

export function keeperSnapshotChanged(ctx) {
  invalidateKeeperReview(ctx, { reason: 'snapshot' });
  const v = view(ctx);
  if (!v.status && v.statusContext !== statusContext(ctx) && v.ports.getActiveTabId() === 'tab-reports') void enterKeeperReview(ctx);
}

const statusContext = ctx => JSON.stringify([identity(context(ctx)), view(ctx).ports.getIdentityKey()]);

export async function enterKeeperReview(ctx) {
  const v = view(ctx);
  if (!v?.ports || !node(ctx, 'keeper-review')) return;
  if (!ensureAccess(ctx)) return;
  renderKeeperAvailability(ctx);
  if (!canStart(ctx)) return;
  if (context(ctx).demo) return;
  const contextKey = statusContext(ctx);
  if (v.statusRequest?.contextKey === contextKey && !v.statusRequest.controller.signal.aborted) return v.statusRequest.promise;
  v.statusRequest?.controller.abort();
  const generation = v.statusGeneration = (v.statusGeneration || 0) + 1;
  const key = identity(context(ctx));
  const session = v.ports.getIdentityKey();
  const request = { contextKey, controller: new AbortController() };
  v.statusRequest = request;
  v.statusContext = contextKey;
  if (v.statusError) setMessage(ctx, 'keeper-error', '');
  v.statusError = '';
  const current = () => v.statusRequest === request && generation === v.statusGeneration && key === identity(context(ctx))
    && session === v.ports.getIdentityKey() && allowed(ctx) && v.ports.getActiveTabId() === 'tab-reports';
  request.promise = (async () => {
    try {
      const status = await v.ports.api.status({ signal: request.controller.signal });
      if (!current()) return;
      if (v.prepared && !pinnedProviderMatches(status, v.prepared.manifest)) invalidateKeeperReview(ctx, { reason: 'settings', refresh: false });
      v.status = status;
      renderKeeperAvailability(ctx);
    } catch (error) {
      if (current()) {
        if (invalidateRejectedContext(ctx, error)) return;
        if (error?.code === 'RESPONSE_INVALID') invalidateKeeperReview(ctx, { reason: 'settings', refresh: false });
        v.statusError = keeperError(error);
        setMessage(ctx, 'keeper-error', v.statusError);
      }
    } finally {
      if (v.statusRequest === request) v.statusRequest = null;
      if (generation === v.statusGeneration && (!allowed(ctx) || session !== v.ports.getIdentityKey())) invalidateKeeperReview(ctx, { reason: 'auth' });
    }
  })();
  return request.promise;
}

export function syncKeeperPreparationControls(ctx) {
  const v = view(ctx), prepare = node(ctx, 'keeper-prepare');
  if (!v?.ports || !prepare) return;
  const blocked = v.busy || Boolean(preparationLoading(ctx));
  prepare.disabled = blocked || !canStart(ctx);
  const reload = node(ctx, 'keeper-error').querySelector('[data-keeper-reload-report]');
  if (reload) reload.disabled = blocked;
}

function renderSendAvailability(ctx) {
  const v = view(ctx);
  const blocked = v.busy || !canStart(ctx);
  syncKeeperPreparationControls(ctx);
  node(ctx, 'keeper-generate').disabled = blocked || v.sendBlocked || !node(ctx, 'keeper-send-consent').checked;
  // `remaining` is null when the server sets no question cap; only a legacy server's explicit 0 stops follow-ups.
  node(ctx, 'keeper-send-followup').disabled = blocked || v.sendBlocked || v.remaining === 0;
}

function setBusy(ctx, busy, message = '') {
  const v = view(ctx);
  v.busy = busy;
  node(ctx, 'keeper-review').setAttribute('aria-busy', String(busy));
  for (const id of ['keeper-preset', 'keeper-question', 'keeper-include-notes', 'keeper-followup', 'keeper-send-consent']) node(ctx, id).disabled = busy;
  renderSendAvailability(ctx);
  setMessage(ctx, 'keeper-working', message);
  for (const [action, id] of [['prepare', 'keeper-prepare'], ['initial', 'keeper-generate'], ['followup', 'keeper-send-followup']]) node(ctx, id).setAttribute('aria-busy', String(busy && v.activeAction === action));
  node(ctx, 'keeper-followup-form').setAttribute('aria-busy', String(busy && v.activeAction === 'followup'));
}

function validQuestion(field) {
  field.value = field.value.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  const error = !field.value ? 'Enter a question about this report.' : field.value.length > 1500 ? 'Keep your question to 1,500 characters or fewer.' : '';
  applyFieldValidity(field, error);
  if (error) field.focus();
  return !error;
}

function armExpiry(ctx) {
  const v = view(ctx);
  clearTimeout(v.expiryTimer);
  const now = Date.now(), limits = v.prepared.limits || v.status?.limits || {};
  const expires = Math.min(v.started + (limits.lifetime_minutes || 120) * 60000,
    now + (limits.idle_minutes || 30) * 60000, v.turns ? Infinity : Date.parse(v.prepared.expires_at));
  v.expiryTimer = setTimeout(() => invalidateKeeperReview(ctx, { reason: 'expired' }), Math.max(0, expires - now));
}

async function operation(ctx, message, work, publish, action = 'prepare', question = '') {
  if (!ensureAccess(ctx) || !canStart(ctx)) return;
  const v = view(ctx), generation = ++v.generation, c = context(ctx), key = identity(c), snapshot = c.snapshot;
  const session = v.ports.getIdentityKey();
  const controller = new AbortController();
  const lease = actionViewport(ctx, action);
  v.activeAction = action;
  placeReviewFeedback(ctx, action, question);
  v.controller = controller;
  const current = () => generation === v.generation && key === identity(context(ctx)) && snapshot === context(ctx).snapshot
    && allowed(ctx) && session === v.ports.getIdentityKey() && v.ports.getActiveTabId() === 'tab-reports';
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => {
    controller.abort(); reject(Object.assign(new Error('Timed out'), { code: 'TIMEOUT' }));
  }, 120000); });
  setMessage(ctx, 'keeper-error', '');
  setBusy(ctx, true, message);
  lease.y = ctx.deps.document.defaultView.scrollY;
  revealReviewFeedback(ctx, node(ctx, 'keeper-working'), lease);
  try {
    const result = await Promise.race([work(controller.signal, current), timeout]);
    if (current()) { finishReviewProgress(ctx, lease, () => setBusy(ctx, false)); publish(result, lease); }
  } catch (error) {
    if (current()) {
      const authLost = authorizationFailure(error), code = String(error?.code || '');
       const message = authLost ? AUTH_END_MESSAGE : keeperError(error, manifestProviderName(v.prepared?.manifest));
      if (authLost) {
        invalidateKeeperReview(ctx, { reason: 'auth' });
       } else if (action !== 'prepare' && contextFailure(error)) {
        invalidateKeeperReview(ctx, { reason: 'expired' });
       } else if (action !== 'prepare' && /FOLLOWUP|TOKEN|DAILY|BUDGET|REQUEST_LIMIT/.test(code)) v.sendBlocked = true;
      finishReviewProgress(ctx, lease, () => {
         setBusy(ctx, false);
         if (action === 'prepare' && !authLost) renderPreparationError(ctx, error);
         else setMessage(ctx, 'keeper-error', message);
        node(ctx, 'keeper-pending-question').hidden = true;
      });
      revealReviewFeedback(ctx, node(ctx, 'keeper-error'), lease);
    }
  } finally {
    clearTimeout(timer);
    if (generation === v.generation && (!allowed(ctx) || session !== v.ports.getIdentityKey())) invalidateKeeperReview(ctx, { reason: 'auth' });
    if (current()) {
      v.controller = null; setBusy(ctx, false);
      if (stillAtAction(ctx, lease) && lease.focus?.isConnected && !lease.focus.closest('[hidden]') && !lease.focus.disabled) lease.focus.focus({ preventScroll: true });
    }
  }
}

async function prepare(ctx) {
  if (!ensureAccess(ctx) || !canStart(ctx) || !ready(ctx) || view(ctx).busy || preparationLoading(ctx)) return;
  view(ctx).snapshotNotice = '';
  renderKeeperAvailability(ctx);
  const preset = node(ctx, 'keeper-preset').value, field = node(ctx, 'keeper-question');
  if (preset === 'custom' && !validQuestion(field)) return;
  const question = PRESETS[preset] || field.value;
  const c = context(ctx), v = view(ctx), includeNotes = node(ctx, 'keeper-include-notes').checked;
  const session = v.ports.getIdentityKey();
  await operation(ctx, 'Preparing the report data for your review. Nothing is being sent to a provider.', async (signal, current) => {
    const data = await v.ports.api.prepare({ scopeId: c.scopeId, signal,
      body: { saved_at: c.snapshot.saved_at || c.snapshot.report.period.instantIso, question, include_notes: includeNotes } });
    if (!current() || signal.aborted) { releaseContext(ctx, data, c.scopeId, c.demo, session); return null; }
    let prepared;
    try { prepared = validatePrepared(data); }
    catch (error) { releaseContext(ctx, data, c.scopeId, c.demo, session); throw error; }
    if (prepared.manifest.notes_included !== includeNotes || (!c.demo && !pinnedProviderMatches(v.status, prepared.manifest))) {
      releaseContext(ctx, prepared, c.scopeId, c.demo, session); throw clientContractError('Prepared review does not match the reviewed choices');
    }
    return prepared;
  }, (data, lease) => {
    Object.assign(v, { prepared: data, question, scopeId: c.scopeId, pinned: c.snapshot, started: Date.now(), remaining: null, local: c.demo });
    node(ctx, 'keeper-manifest-content').innerHTML = manifestHtml(data.manifest, question);
    const provider = manifestProviderName(data.manifest);
    const hosted = hostedByName(provider), recipient = hosted?.recipient ?? provider;
    const sendDisclosure = reportSendDisclosure(hosted, data.limits);
    const reportText = includeNotes
      ? 'With your opt-in, this may include notes, saved care sheets, general instructions, and similar text from the saved report that fits the review limits. Redaction is limited.'
      : 'You have not opted in to notes, care sheets, or instructions. Other selected fields, such as resident origin, can still contain text that is sent. Redaction is limited.';
    node(ctx, 'keeper-send-description').textContent = c.demo ? 'This synthetic demonstration runs only on this page. Nothing is sent to a provider.' : `Pressing Send & review can share your question and the selected report evidence with ${recipient}. Gaia does not attach photos or add private file paths. ${reportText}${sendDisclosure}`;
    node(ctx, 'keeper-followup-help').textContent = c.demo ? 'Up to 1,500 characters. This follow-up stays in the local demo. Nothing is sent to a provider.' : `Up to 1,500 characters. Pressing Send follow-up can send ${recipient} your new question and resend the same report evidence, including any notes or other text it contains. The original question and earlier questions and answers can also be sent again, within review limits and with limited redaction. Leave out personal or sensitive details.${reportSendDisclosure(hosted)}`;
    node(ctx, 'keeper-consent-label').textContent = c.demo ? 'Run this local synthetic demonstration.' : `I agree to send this question and report data to ${recipient}.`;
    node(ctx, 'keeper-generate').textContent = c.demo ? 'Run demo review' : 'Send & review';
    node(ctx, 'keeper-manifest').hidden = false;
    node(ctx, 'keeper-send-consent').checked = false;
    node(ctx, 'keeper-prepare-form').hidden = true;
    node(ctx, 'keeper-manifest').append(node(ctx, 'keeper-action-feedback'));
    node(ctx, 'keeper-pending-question').hidden = true;
    if (stillAtAction(ctx, lease)) {
      node(ctx, 'keeper-manifest-heading').focus({ preventScroll: true });
      lease.focus = node(ctx, 'keeper-manifest-heading');
      revealReviewFeedback(ctx, lease.focus, lease);
    }
    armExpiry(ctx);
  });
}

async function sendTurn(ctx, followup = false) {
  if (!ensureAccess(ctx) || !canStart(ctx)) return;
  const v = view(ctx), field = node(ctx, 'keeper-followup');
  if (v.busy || v.sendBlocked || !v.prepared || (followup && (v.remaining === 0 || !validQuestion(field)))
    || (!followup && !node(ctx, 'keeper-send-consent').checked)) return;
  const question = followup ? field.value : v.question;
  await operation(ctx, context(ctx).demo ? 'Preparing a local synthetic response. No provider request is running.' : 'Reviewing the selected report. This can take a little while.', async (signal, current) => {
    // Multi-provider installations expose the active recipient on status.
    // Recheck before dispatch; the server also binds the immutable context.
    if (!v.local && Object.hasOwn(v.status, 'provider')) {
      const status = await v.ports.api.status({ signal });
      if (!current() || signal.aborted) return null;
      if (!canStart(ctx)) throw Object.assign(new Error('Keeper AI paused'), { code: 'KEEPER_AI_DISABLED' });
      if (!pinnedProviderMatches(status, v.prepared.manifest)) {
        v.status = status;
        invalidateKeeperReview(ctx, { reason: followup ? 'settings' : 'edit', refresh: false });
        if (node(ctx, 'keeper-prepare-form').hidden) node(ctx, 'keeper-review').append(node(ctx, 'keeper-action-feedback'));
        renderReviewError(ctx, 'Check the recipient and prepare a new review before sending.', {
          outcome: 'AI settings changed. Nothing was sent.'
        });
        return null;
      }
    }
    const data = await v.ports.api.turn({ scopeId: v.scopeId, reviewId: v.prepared.review_id, question, signal });
    if (!current()) return null;
    validateTurn(data, v.prepared);
    if (!Number.isInteger(data.usage?.calls) && !context(ctx).demo) {
      try {
        const status = await v.ports.api.status({ signal });
        if (!current()) return null;
        if (!pinnedProviderMatches(status, v.prepared.manifest)) throw Object.assign(new Error('Configuration changed'), { code: 'CONTEXT_CHANGED' });
        return { ...data, currentStatus: status };
      } catch (error) {
        if (authorizationFailure(error) || contextFailure(error)) throw error;
        return { ...data, usageTotalsUnavailable: true };
      }
    }
    return data;
  }, (data, lease) => {
    publishKeeperTurn(ctx, data, question, followup, lease);
    armExpiry(ctx);
  }, followup ? 'followup' : 'initial', question);
}

async function inspectEvidence(ctx, button) {
  if (!ensureAccess(ctx) || !canStart(ctx)) return;
  const v = view(ctx);
  if (!v.prepared || v.busy || button.disabled) return;
  const prepared = v.prepared, key = identity(context(ctx)), snapshot = context(ctx).snapshot;
  const session = v.ports.getIdentityKey(), controller = evidenceController(v);
  const current = () => prepared === v.prepared && key === identity(context(ctx)) && snapshot === context(ctx).snapshot
    && allowed(ctx) && session === v.ports.getIdentityKey();
  const target = button.nextElementSibling;
  button.disabled = true;
  target.hidden = false;
  target.textContent = 'Loading the pinned fact…';
  try {
    const fact = await v.ports.api.evidence({ scopeId: v.scopeId, reviewId: prepared.review_id, evidenceId: button.dataset.keeperEvidence, signal: controller.signal });
    if (!current()) return;
    if (fact?.id !== button.dataset.keeperEvidence || typeof fact.label !== 'string') throw clientContractError('Invalid fact');
    target.innerHTML = evidenceHtml(fact);
  } catch (error) {
    if (current() && !invalidateRejectedContext(ctx, error)) target.textContent = keeperError(error);
  } finally {
    v.evidenceRequests.delete(controller);
    if (prepared === v.prepared && v.identityKey === session && (!allowed(ctx) || session !== v.ports.getIdentityKey())) invalidateKeeperReview(ctx, { reason: 'auth' });
    if (button.isConnected) button.disabled = false;
  }
}

async function saveReviewTurnAction(ctx, button) {
  if (!ensureAccess(ctx)) return;
  const v = view(ctx);
  if (!v.prepared || v.local || button.disabled || typeof v.ports.api.saveReviewTurn !== 'function') return;
  const turnIndex = Number(button.dataset.keeperSaveTurn);
  if (!Number.isSafeInteger(turnIndex) || turnIndex < 0) return;
  v.savedTurns ||= new Map();
  if (v.savedTurns.has(turnIndex)) return;
  const prepared = v.prepared, scopeId = v.scopeId;
  const key = identity(context(ctx)), snapshot = context(ctx).snapshot, session = v.ports.getIdentityKey();
  // Fence Save by active review, snapshot, scope, and account identity rather than the shared
  // send generation counter so follow-up turns in the same review do not discard a pending Save.
  const current = () => prepared === v.prepared && key === identity(context(ctx))
    && snapshot === context(ctx).snapshot && allowed(ctx) && session === v.ports.getIdentityKey();
  const statusEl = button.parentElement?.querySelector(`[data-keeper-save-status="${turnIndex}"]`);
  const confirm = v.ports.showConfirmDialog || ctx.deps.showConfirmDialog || defaultConfirmDialog;
  let confirmed = false;
  try {
    confirmed = await confirm({
      title: 'Save this AI answer?',
      icon: 'ℹ️',
      confirmLabel: 'Save answer',
      cancelLabel: 'Cancel',
      scrollable: true,
      reviewLabel: 'Save AI answer details',
      sections: [
        { heading: 'What is saved', body: 'Saves only this selected answer and its cited facts for this scope. The rest of the conversation is not saved.' },
        { heading: 'Access and retention', body: 'Readable by Owners and Keepers with access to this scope. Kept for 12 weeks from generation with no early deletion. Excluded from application backups.' }
      ]
    });
  } catch { confirmed = false; }
  if (!confirmed || !current() || !button.isConnected || v.savedTurns.has(turnIndex)) return;
  const controller = new AbortController();
  v.saveRequests ||= new Set();
  v.saveRequests.add(controller);
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  if (statusEl) statusEl.textContent = 'Saving answer…';
  try {
    const saved = await v.ports.api.saveReviewTurn({ scopeId, reviewId: prepared.review_id, turnIndex, signal: controller.signal });
    if (!current()) return;
    v.savedTurns.set(turnIndex, saved?.id || saved?.save_id || true);
    if (button.isConnected) {
      button.textContent = 'Saved';
      button.disabled = true;
      button.removeAttribute('aria-busy');
    }
    if (statusEl) statusEl.textContent = 'Saved for 12 weeks from generation. Excluded from backups.';
    v.ports.onSavedReviewsChanged?.({ scopeId });
  } catch (error) {
    if (!current()) return;
    if (invalidateRejectedContext(ctx, error)) return;
    if (button.isConnected) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
    if (statusEl) statusEl.textContent = keeperError(error, manifestProviderName(prepared.manifest));
  } finally {
    v.saveRequests.delete(controller);
    if (prepared === v.prepared && v.identityKey === session && (!allowed(ctx) || session !== v.ports.getIdentityKey())) {
      invalidateKeeperReview(ctx, { reason: 'auth' });
    }
  }
}

export function bindKeeperReview(ctx, ports, { signal } = {}) {
  initKeeperReview(ctx, ports);
  const root = node(ctx, 'keeper-review');
  if (!root || view(ctx).bound || signal?.aborted) return;
  view(ctx).bound = true;
  renderPresetHelp(ctx);
  const options = signal ? { signal } : undefined;
  node(ctx, 'keeper-prepare-form').addEventListener('submit', event => { event.preventDefault(); void prepare(ctx); }, options);
  node(ctx, 'keeper-followup-form').addEventListener('submit', event => { event.preventDefault(); void sendTurn(ctx, true); }, options);
  node(ctx, 'keeper-generate').addEventListener('click', () => { void sendTurn(ctx); }, options);
  node(ctx, 'keeper-send-consent').addEventListener('change', () => { node(ctx, 'keeper-generate').disabled = view(ctx).busy || !canStart(ctx) || view(ctx).sendBlocked || !node(ctx, 'keeper-send-consent').checked; }, options);
  node(ctx, 'keeper-preset').addEventListener('change', () => {
    node(ctx, 'keeper-custom-field').hidden = node(ctx, 'keeper-preset').value !== 'custom';
    renderPresetHelp(ctx);
  }, options);
  root.addEventListener('input', event => { if (event.target.matches('textarea')) clearFieldValidity(event.target); }, options);
  root.addEventListener('click', event => {
    const reload = event.target.closest('[data-keeper-reload-report]');
    if (reload) void reloadPreparationReport(ctx, reload, syncKeeperPreparationControls);
    if (event.target.closest('[data-keeper-read-latest]')) {
      const target = node(ctx, `keeper-answer-${view(ctx).turns - 1}`);
      if (target) { target.focus({ preventScroll: true }); revealReviewFeedback(ctx, target, actionViewport(ctx, 'read')); }
    }
    if (event.target.closest('[data-keeper-restart]')) {
      invalidateKeeperReview(ctx, { reason: event.target.closest('#keeper-manifest') ? 'edit' : 'restart', focus: true });
    }
    const saveButton = event.target.closest('[data-keeper-save-turn]');
    if (saveButton) void saveReviewTurnAction(ctx, saveButton);
    const button = event.target.closest('[data-keeper-evidence]');
    if (button) void inspectEvidence(ctx, button);
  }, options);
  signal?.addEventListener('abort', () => { view(ctx).bound = false; invalidateKeeperReview(ctx, { reason: 'unbind' }); }, { once: true });
}
