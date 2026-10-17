import { requirePorts } from '../../core/ports.js';
import { applyFieldValidity, clearFieldValidity } from '../../core/form-validation.js';
import { keeperError, manifestHtml, turnHtml, usageText, validatePrepared, validateTurn } from './presentation.js';
import { evidenceHtml } from './evidence.js';
import { clientContractError } from './api.js';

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
const identity = value => [value.epoch, value.scopeId, value.blocked, value.demo].join('|');
const allowed = ctx => context(ctx).demo || view(ctx).ports.canUseProvider() === true;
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
  if (!allowed(ctx) || (v.identityKey !== undefined && v.identityKey !== key)) invalidateKeeperReview(ctx, { reason: 'auth' });
  v.identityKey = key;
  return allowed(ctx);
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
    api: requirePorts('Keeper API', ports.api, ['status', 'prepare', 'turn', 'evidence', 'end']) });
  return ctx;
}

function setMessage(ctx, id, message) {
  const el = node(ctx, id);
  if (el) { el.textContent = message; el.hidden = !message; }
}

function availability(ctx) {
  const c = context(ctx);
  const s = view(ctx).status;
  if (c.blocked) return 'Resolve the report scope above before preparing a review.';
  if (!allowed(ctx)) return 'Keeper AI requires sign-in as an Owner or Keeper. Reports and downloads remain available.';
  if (c.snapshot && c.snapshot.scope?.id !== c.scopeId) return 'The selected enclosure has changed. Load its saved report above before preparing a review.';
  if (!c.snapshot?.report || (!c.demo && c.snapshot.status !== 'saved')) return 'Generate or load a saved report above before preparing a review.';
  if (c.demo) return 'Synthetic demo · this review runs locally. No key, Google request, or real record is used.';
  if (!s) return 'AI availability has not loaded. Reopen Reports to check again.';
  if (!s.configured) return 'Keeper AI is not available, set it up in Keeper AI Settings.';
  if (!s.validated) return 'The saved key and model need a successful test in Keeper AI Settings before a review can run.';
  if (!s.enabled) return 'Keeper AI is off. The Owner can enable it in Keeper AI Settings. Your report and download are still available.';
  if (s.usage?.calls >= s.daily_limit) return 'The daily provider request limit has been reached. Reviews can resume on the next usage day.';
  return 'Ready to prepare a review of the saved snapshot shown above.';
}

function ready(ctx) {
  const c = context(ctx), s = view(ctx).status;
  return allowed(ctx) && !c.blocked && c.snapshot?.scope?.id === c.scopeId && Boolean(c.snapshot?.report) && (c.demo || (c.snapshot.status === 'saved' && s?.configured && s.validated && s.enabled && s.usage?.calls < s.daily_limit));
}

function renderKeeperAvailability(ctx) {
  const v = view(ctx);
  if (!v?.ports || !node(ctx, 'keeper-review')) return;
  const c = context(ctx);
  setMessage(ctx, 'keeper-availability', [v.snapshotNotice, availability(ctx)].filter(Boolean).join(' '));
  node(ctx, 'keeper-prepare-form').hidden = !ready(ctx) || Boolean(v.prepared);
  const report = c.snapshot?.report;
  setMessage(ctx, 'keeper-pinned', report ? `Using ${report.scope.name} · ${report.period.startDate} – ${report.period.endDate} · ${report.period.timezone} · ${c.demo ? 'synthetic snapshot' : `saved ${c.snapshot.saved_at}`}. The controls above do not change this snapshot.` : '');
}

function releaseContext(ctx, prepared, scopeId, local, identityKey) {
  const ports = view(ctx).ports;
  if (prepared?.review_id && (local || (ports.canUseProvider() === true && identityKey === ports.getIdentityKey()))) {
    void ports.api.end({ scopeId, reviewId: prepared.review_id }).catch(() => {});
  }
}

export function invalidateKeeperReview(ctx, { reason = 'changed', focus = false } = {}) {
  const v = view(ctx);
  if (!v?.ports) return;
  const hadReview = Boolean(v.prepared || v.busy);
  const restoreFocus = focus || (reason !== 'pagehide' && v.ports.getActiveTabId() === 'tab-reports'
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
  v.controller?.abort();
  clearTimeout(v.expiryTimer);
  releaseContext(ctx, v.prepared, v.scopeId, v.local, v.identityKey);
  Object.assign(v, { prepared: null, pinned: null, question: '', turns: 0, busy: false, controller: null, scopeId: null, sendBlocked: false, remaining: 10, local: false });
  if (['auth', 'scope', 'evidence-reset', 'registry-change', 'unbind', 'settings'].includes(reason)) {
    v.status = null;
    v.statusContext = null;
    v.statusError = '';
  }
  if (hadReview && reason === 'snapshot') v.snapshotNotice = 'The displayed report changed, so the previous AI review has ended. Prepare a new review of the saved snapshot now shown above.';
  if (!node(ctx, 'keeper-review')) return;
  node(ctx, 'keeper-review').setAttribute('aria-busy', 'false');
  for (const id of ['keeper-manifest', 'keeper-conversation', 'keeper-working', 'keeper-error', 'keeper-usage']) node(ctx, id).hidden = true;
  for (const id of ['keeper-transcript', 'keeper-manifest-content']) node(ctx, id).replaceChildren();
  for (const id of ['keeper-question', 'keeper-followup']) { node(ctx, id).value = ''; clearFieldValidity(node(ctx, id)); }
  node(ctx, 'keeper-send-consent').checked = false;
  node(ctx, 'keeper-include-notes').checked = false;
  node(ctx, 'keeper-preset').value = 'overview';
  renderPresetHelp(ctx);
  node(ctx, 'keeper-custom-field').hidden = true;
  setBusy(ctx, false);
  renderKeeperAvailability(ctx);
  if (v.statusError) setMessage(ctx, 'keeper-error', v.statusError);
  if (hadReview && reason === 'settings') setMessage(ctx, 'keeper-availability', 'AI settings changed, so the previous review has ended. Check AI availability before preparing a new review.');
  if (reason === 'expired') setMessage(ctx, 'keeper-error', 'This review has expired and its conversation has ended. Prepare a new review of the displayed saved report.');
  if (restoreFocus) node(ctx, 'keeper-review-heading').focus();
}

export function keeperSnapshotChanged(ctx) {
  invalidateKeeperReview(ctx, { reason: 'snapshot' });
  const v = view(ctx);
  if (!v.status && v.statusContext !== statusContext(ctx) && v.ports.getActiveTabId() === 'tab-reports') void enterKeeperReview(ctx);
}

function statusContext(ctx) {
  return JSON.stringify([identity(context(ctx)), view(ctx).ports.getIdentityKey()]);
}

export async function enterKeeperReview(ctx) {
  const v = view(ctx);
  if (!v?.ports || !node(ctx, 'keeper-review')) return;
  if (!ensureAccess(ctx)) return;
  renderKeeperAvailability(ctx);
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
      if (v.prepared && (status.model !== v.status?.model || !status.enabled || !status.validated)) invalidateKeeperReview(ctx, { reason: 'settings' });
      v.status = status;
      renderKeeperAvailability(ctx);
    } catch (error) {
      if (current()) {
        if (invalidateRejectedContext(ctx, error)) return;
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

function setBusy(ctx, busy, message = '') {
  const v = view(ctx);
  v.busy = busy;
  node(ctx, 'keeper-review').setAttribute('aria-busy', String(busy));
  for (const id of ['keeper-recheck', 'keeper-prepare', 'keeper-preset', 'keeper-question', 'keeper-include-notes', 'keeper-followup', 'keeper-send-consent']) node(ctx, id).disabled = busy;
  node(ctx, 'keeper-generate').disabled = busy || v.sendBlocked || !node(ctx, 'keeper-send-consent').checked;
  node(ctx, 'keeper-send-followup').disabled = busy || v.sendBlocked || v.remaining === 0;
  setMessage(ctx, 'keeper-working', message);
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

async function operation(ctx, message, work, publish) {
  if (!ensureAccess(ctx)) return;
  const v = view(ctx), generation = ++v.generation, c = context(ctx), key = identity(c), snapshot = c.snapshot;
  const session = v.ports.getIdentityKey();
  const controller = new AbortController();
  v.controller = controller;
  const current = () => generation === v.generation && key === identity(context(ctx)) && snapshot === context(ctx).snapshot
    && allowed(ctx) && session === v.ports.getIdentityKey() && v.ports.getActiveTabId() === 'tab-reports';
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => {
    controller.abort(); reject(Object.assign(new Error('Timed out'), { code: 'TIMEOUT' }));
  }, 120000); });
  setMessage(ctx, 'keeper-error', '');
  setBusy(ctx, true, message);
  try {
    const result = await Promise.race([work(controller.signal, current), timeout]);
    if (current()) publish(result);
  } catch (error) {
    if (current()) {
      const authLost = authorizationFailure(error), code = String(error?.code || '');
      const message = authLost ? AUTH_END_MESSAGE : keeperError(error);
      if (authLost) {
        invalidateKeeperReview(ctx, { reason: 'auth' });
      } else if (contextFailure(error)) {
        invalidateKeeperReview(ctx, { reason: 'expired' });
      } else if (/FOLLOWUP|TOKEN|DAILY|BUDGET|REQUEST_LIMIT/.test(code)) v.sendBlocked = true;
      setMessage(ctx, 'keeper-error', message);
    }
  } finally {
    clearTimeout(timer);
    if (generation === v.generation && (!allowed(ctx) || session !== v.ports.getIdentityKey())) invalidateKeeperReview(ctx, { reason: 'auth' });
    if (current()) { v.controller = null; setBusy(ctx, false); }
  }
}

async function prepare(ctx) {
  if (!ensureAccess(ctx) || !ready(ctx) || view(ctx).busy) return;
  view(ctx).snapshotNotice = '';
  renderKeeperAvailability(ctx);
  const preset = node(ctx, 'keeper-preset').value, field = node(ctx, 'keeper-question');
  if (preset === 'custom' && !validQuestion(field)) return;
  const question = PRESETS[preset] || field.value;
  const c = context(ctx), v = view(ctx), includeNotes = node(ctx, 'keeper-include-notes').checked;
  const session = v.ports.getIdentityKey();
  await operation(ctx, 'Preparing the report data for your review. Nothing is being sent to Google.', async (signal, current) => {
    const data = await v.ports.api.prepare({ scopeId: c.scopeId, signal,
      body: { saved_at: c.snapshot.saved_at || c.snapshot.report.period.instantIso, question, include_notes: includeNotes } });
    if (!current() || signal.aborted) { releaseContext(ctx, data, c.scopeId, c.demo, session); return null; }
    let prepared;
    try { prepared = validatePrepared(data); }
    catch (error) { releaseContext(ctx, data, c.scopeId, c.demo, session); throw error; }
    if (prepared.manifest.notes_included !== includeNotes) { releaseContext(ctx, prepared, c.scopeId, c.demo, session); throw clientContractError('Notes choice mismatch'); }
    return prepared;
  }, data => {
    Object.assign(v, { prepared: data, question, scopeId: c.scopeId, pinned: c.snapshot, started: Date.now(), remaining: 10, local: c.demo });
    node(ctx, 'keeper-manifest-content').innerHTML = manifestHtml(data.manifest, question);
    node(ctx, 'keeper-send-description').textContent = c.demo ? 'This synthetic demonstration runs only on this page. Nothing is sent to Google.' : 'Your question and the selected report data will be sent to Google for this review and any follow-ups you choose to send. No photos are included.';
    node(ctx, 'keeper-consent-label').textContent = c.demo ? 'Run this local synthetic demonstration.' : 'I agree to send this question and report data to Google.';
    node(ctx, 'keeper-generate').textContent = c.demo ? 'Run demo review' : 'Send & review';
    node(ctx, 'keeper-manifest').hidden = false;
    node(ctx, 'keeper-send-consent').checked = false;
    node(ctx, 'keeper-prepare-form').hidden = true;
    node(ctx, 'keeper-manifest-heading').focus();
    armExpiry(ctx);
  });
}

async function sendTurn(ctx, followup = false) {
  if (!ensureAccess(ctx)) return;
  const v = view(ctx), field = node(ctx, 'keeper-followup');
  if (v.busy || v.sendBlocked || !v.prepared || (followup && (v.remaining === 0 || !validQuestion(field)))
    || (!followup && !node(ctx, 'keeper-send-consent').checked)) return;
  const question = followup ? field.value : v.question;
  await operation(ctx, context(ctx).demo ? 'Preparing a local synthetic response. No provider request is running.' : 'Reviewing the selected report. This can take a little while. No automatic retry will run.', async (signal, current) => {
    const data = await v.ports.api.turn({ scopeId: v.scopeId, reviewId: v.prepared.review_id, question, signal });
    if (!current()) return null;
    validateTurn(data, v.prepared);
    if (!Number.isInteger(data.usage?.calls) && !context(ctx).demo) {
      try {
        const status = await v.ports.api.status({ signal });
        if (!current()) return null;
        if (status.model !== v.prepared.manifest.model.id || !status.enabled || !status.validated) throw Object.assign(new Error('Configuration changed'), { code: 'CONTEXT_CHANGED' });
        return { ...data, currentStatus: status };
      } catch (error) {
        if (authorizationFailure(error) || contextFailure(error)) throw error;
        return { ...data, usageTotalsUnavailable: true };
      }
    }
    return data;
  }, data => {
    node(ctx, 'keeper-transcript').insertAdjacentHTML('beforeend', turnHtml(data, question, v.turns));
    node(ctx, 'keeper-conversation').hidden = false;
    node(ctx, 'keeper-manifest').hidden = true;
    node(ctx, `keeper-answer-${v.turns}`).focus();
    v.turns++;
    v.remaining = data.remaining_followups;
    field.value = '';
    const limits = v.prepared.limits || v.status?.limits || {};
    node(ctx, 'keeper-followup-context').textContent = `${v.remaining} of ${limits.followups || 10} follow-ups remaining · ${limits.input_tokens || 16000} input-token / ${limits.output_tokens || 2000} output-token limit · ${limits.idle_minutes || 30} minutes idle / ${limits.lifetime_minutes || 120} minutes total. ${v.prepared.manifest.notes_included ? 'Notes included.' : 'Notes excluded.'}`;
    if (data.currentStatus) v.status = data.currentStatus;
    const responseTokens = data.usageTotalsUnavailable ? ['prompt', 'output', 'thinking'].map(kind => {
      const count = data.usage?.[`${kind}_tokens`];
      return `${Number.isFinite(count) ? count : 'Unreported'} ${kind} tokens`;
    }).join(' · ') : '';
    setMessage(ctx, 'keeper-usage', data.usageTotalsUnavailable
      ? `Daily provider usage totals are unavailable. This response: ${responseTokens}.`
      : usageText(data.currentStatus?.usage || data.usage, v.status?.daily_limit));
    armExpiry(ctx);
  });
}

async function inspectEvidence(ctx, button) {
  if (!ensureAccess(ctx)) return;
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
  node(ctx, 'keeper-recheck').addEventListener('click', () => { void enterKeeperReview(ctx); }, options);
  node(ctx, 'keeper-send-consent').addEventListener('change', () => { node(ctx, 'keeper-generate').disabled = view(ctx).busy || view(ctx).sendBlocked || !node(ctx, 'keeper-send-consent').checked; }, options);
  node(ctx, 'keeper-preset').addEventListener('change', () => {
    node(ctx, 'keeper-custom-field').hidden = node(ctx, 'keeper-preset').value !== 'custom';
    renderPresetHelp(ctx);
  }, options);
  root.addEventListener('input', event => { if (event.target.matches('textarea')) clearFieldValidity(event.target); }, options);
  root.addEventListener('click', event => {
    if (event.target.closest('[data-keeper-restart]')) invalidateKeeperReview(ctx, { reason: 'restart', focus: true });
    const button = event.target.closest('[data-keeper-evidence]');
    if (button) void inspectEvidence(ctx, button);
  }, options);
  signal?.addEventListener('abort', () => { view(ctx).bound = false; invalidateKeeperReview(ctx, { reason: 'unbind' }); }, { once: true });
}
