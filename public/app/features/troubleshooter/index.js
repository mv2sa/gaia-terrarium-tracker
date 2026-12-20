import { experimentalFeatureEnabled } from '../../core/experimental-access.js';
import { canUseKeeperProvider } from '../keeper-ai/identity.js';
import { keeperError } from '../keeper-ai/presentation.js';
import { clientContractError, sanitizeServerRejection } from '../keeper-ai/api.js';

let renderModPromise = null;
let renderMod = null;
let demoModPromise = null;

function loadRenderMod() {
  if (renderMod) return Promise.resolve(renderMod);
  if (!renderModPromise) {
    renderModPromise = import('./render.js').then(mod => { renderMod = mod; return mod; });
  }
  return renderModPromise;
}

function loadDemoMod() {
  if (!demoModPromise) demoModPromise = import('./demo-explain.js');
  return demoModPromise;
}

const ENDPOINTS = Object.freeze({
  inspect: '/api/keeper-ai/troubleshooter/inspect',
  prepare: '/api/keeper-ai/troubleshooter/prepare',
  explain: '/api/keeper-ai/troubleshooter/explain',
  evidence: '/api/keeper-ai/troubleshooter/evidence',
  close: '/api/keeper-ai/troubleshooter/close'
});
const REQUEST_TIMEOUT_MS = 120000;
const MAX_TIMEOUT_MS = 2147483647;
const PAUSED_NOTICE = 'Keeper AI is currently off. This guidance remains readable here, and new requests are paused.';
const EXPIRY_NOTICE = 'This Keeper AI troubleshooting session expired and was cleared.';
const STALE_NOTICE = 'Diagnostic facts changed. Run a fresh diagnostic check before preparing AI guidance.';

const bindings = new WeakMap();
const getEl = (doc, id) => doc?.getElementById?.(id) || null;
const getFetch = model => model.ctx?.deps?.fetch || model.win?.fetch?.bind(model.win) || globalThis.fetch;

function workspaceIdentity(ctx) {
  const s = ctx?.state;
  return JSON.stringify([Boolean(s?.demoModeActive), s?.demoTerrariumId || '', Boolean(s?.auth?.enabled),
    Boolean(s?.auth?.authenticated), s?.auth?.role || '', s?.auth?.userId || '']);
}

function isDemo(ctx) {
  return ctx?.state?.demoModeActive === true || ctx?.state?.auth?.role === 'demo';
}

function isOwner(ctx) {
  const auth = ctx?.state?.auth;
  if (!auth?.enabled) return true;
  return auth.role === 'owner' || auth.role === 'admin';
}

function createAiState() {
  return {
    phase: 'idle',
    prepared: null,
    result: null,
    consentChecked: false,
    error: '',
    notice: '',
    activeEvidenceId: '',
    evidenceError: '',
    evidenceCache: new Map(),
    idleExpiresAt: '',
    controller: null,
    evidenceController: null,
    expiryTimer: null,
    serial: 0,
    evidenceSerial: 0
  };
}

function clearTimer(model) {
  const ai = model?.ai;
  if (!ai || ai.expiryTimer == null) return;
  (typeof model.win?.clearTimeout === 'function' ? model.win.clearTimeout : clearTimeout)(ai.expiryTimer);
  ai.expiryTimer = null;
}

function effectiveExpiryMs(ai) {
  const values = [ai?.result?.expires_at, ai?.prepared?.expires_at, ai?.idleExpiresAt]
    .map(v => (v ? Date.parse(v) : NaN)).filter(Number.isFinite);
  return values.length ? Math.min(...values) : NaN;
}

function scheduleExpiry(model) {
  clearTimer(model);
  const target = effectiveExpiryMs(model.ai);
  if (!Number.isFinite(target)) return;
  const delay = target - Date.now();
  if (delay <= 0) {
    resetAi(model, { sendClose: true, notice: EXPIRY_NOTICE });
    renderAll(model);
    return;
  }
  const setT = typeof model.win?.setTimeout === 'function' ? model.win.setTimeout.bind(model.win) : setTimeout;
  model.ai.expiryTimer = setT(() => {
    model.ai.expiryTimer = null;
    if (Date.now() < effectiveExpiryMs(model.ai)) scheduleExpiry(model);
    else {
      resetAi(model, { sendClose: true, notice: EXPIRY_NOTICE });
      renderAll(model);
    }
  }, Math.min(delay, MAX_TIMEOUT_MS));
}

function sendCloseRequest(model, sessionId, { keepalive = false } = {}) {
  if (!sessionId || sessionId.startsWith('demo-ts-')) return;
  const fetchImpl = getFetch(model);
  if (typeof fetchImpl !== 'function') return;
  try {
    void Promise.resolve(fetchImpl(ENDPOINTS.close, {
      method: 'POST', cache: 'no-store', keepalive,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId })
    })).catch(() => {});
  } catch {}
}

function resetAi(model, { sendClose = false, keepalive = false, notice = '' } = {}) {
  const ai = model.ai;
  const sessionId = ai.result?.session_id || ai.prepared?.session_id || '';
  clearTimer(model);
  ai.serial += 1;
  ai.evidenceSerial += 1;
  ai.controller?.abort();
  ai.evidenceController?.abort();
  ai.controller = null;
  ai.evidenceController = null;
  ai.phase = 'idle';
  ai.prepared = null;
  ai.result = null;
  ai.consentChecked = false;
  ai.error = '';
  ai.notice = notice;
  ai.activeEvidenceId = '';
  ai.evidenceError = '';
  ai.evidenceCache = new Map();
  ai.idleExpiresAt = '';
  if (sendClose && sessionId) sendCloseRequest(model, sessionId, { keepalive });
}

async function postJson(model, url, body, signal) {
  const fetchImpl = getFetch(model);
  if (typeof fetchImpl !== 'function') throw new Error('Fetch unavailable');
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener?.('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  let timer;
  try {
    const response = await Promise.race([
      fetchImpl(url, {
        method: 'POST', cache: 'no-store', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(Object.assign(new Error('Request timed out'), { code: 'TIMEOUT' })); }, REQUEST_TIMEOUT_MS);
      })
    ]);
    let data;
    try { data = await response.json(); }
    catch { throw Object.assign(clientContractError('Unreadable response'), { status: response.status }); }
    if (!response.ok) {
      const rejection = sanitizeServerRejection(data?.rejection);
      throw Object.assign(new Error(data?.message || 'Request failed'), {
        code: typeof data?.code === 'string' ? data.code : 'REQUEST_FAILED',
        status: response.status,
        retryAfter: data?.retry_after,
        ...(rejection ? { rejection } : {})
      });
    }
    return data;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

function setBanner(doc, id, text, tone = '') {
  const node = getEl(doc, id);
  if (!node) return;
  node.textContent = text || '';
  node.hidden = !text;
  if (tone) node.dataset.tone = tone;
  else delete node.dataset.tone;
}

function syncRoleOptions(model) {
  const select = getEl(model.doc, 'troubleshooter-subsystem');
  if (!select) return;
  const opt = select.querySelector('option[value="backup_diagnostics"]');
  const owner = isOwner(model.ctx);
  if (opt) {
    opt.hidden = !owner;
    opt.disabled = !owner;
  }
  if (!owner && select.value === 'backup_diagnostics') select.value = 'all';
}

function renderAiSection(model) {
  const doc = model.doc;
  const panel = getEl(doc, 'troubleshooter-ai-panel');
  if (!panel) return;
  const ai = model.ai;
  const snapshot = model.snapshot;
  const demo = isDemo(model.ctx);
  const expOn = demo || experimentalFeatureEnabled(model.ctx, 'keeper_ai');
  const hasVisibleOutput = Boolean(ai.result);
  const eligible = Boolean(snapshot?.ai_eligible && snapshot?.matched_runbooks?.length);

  if (!snapshot || (!expOn && !hasVisibleOutput) || (!eligible && !hasVisibleOutput)) {
    panel.hidden = true;
    setBanner(doc, 'troubleshooter-ai-notice', '');
    setBanner(doc, 'troubleshooter-ai-error', '');
    const body = getEl(doc, 'troubleshooter-ai-body');
    if (body) body.innerHTML = '';
    return;
  }

  panel.hidden = false;
  const paused = !expOn && hasVisibleOutput;
  const prepareBtn = getEl(doc, 'btn-troubleshooter-ai-prepare');
  const canUse = demo || canUseKeeperProvider(model.ctx?.state?.auth);
  if (prepareBtn) {
    prepareBtn.disabled = model.loading || paused || !eligible || !canUse || ai.phase === 'preparing' || ai.phase === 'explaining';
    prepareBtn.setAttribute('aria-busy', ai.phase === 'preparing' ? 'true' : 'false');
    prepareBtn.textContent = ai.phase === 'preparing' ? 'Preparing…' : (ai.result ? 'Refresh AI guidance' : 'Prepare AI guidance');
  }
  const notice = paused ? PAUSED_NOTICE
    : (!canUse ? 'Keeper AI guidance requires a signed-in Owner or Keeper in a real workspace.' : ai.notice);
  setBanner(doc, 'troubleshooter-ai-notice', notice, paused ? 'warning' : '');
  setBanner(doc, 'troubleshooter-ai-error', ai.error);

  const body = getEl(doc, 'troubleshooter-ai-body');
  if (!body) return;
  if (!renderMod) {
    body.innerHTML = '';
    if (ai.result || ai.prepared) void loadRenderMod().then(() => { if (!model.disposed) renderAll(model); });
    return;
  }
  if (ai.result) {
    body.innerHTML = renderMod.renderAiOutputMarkup(ai, snapshot, { paused });
  } else if (ai.prepared) {
    body.innerHTML = renderMod.renderAiManifestMarkup(ai, { paused, isDemo: demo });
  } else {
    body.innerHTML = '';
  }
}

function scopeLabel(model, id) {
  if (!id) return 'All enclosures';
  const scope = model.ctx.state.terrariumsRegistry?.find(item => item.id === id);
  return `${scope?.role === 'reference' ? 'Reference zone' : 'Enclosure'}: ${scope?.name || id}`;
}

function nextScope(model) {
  return getEl(model.doc, 'troubleshooter-all-enclosures')?.checked ? null : (model.originId ?? model.ctx.state.activeTerrarium);
}

function describeNextScope(model) {
  setBanner(model.doc, 'troubleshooter-scope', `Next check · ${scopeLabel(model, nextScope(model))}`);
}

function renderAll(model) {
  const doc = model.doc;
  syncRoleOptions(model);
  const runBtn = getEl(doc, 'btn-troubleshooter-inspect');
  if (runBtn) {
    runBtn.disabled = model.loading;
    runBtn.setAttribute('aria-busy', model.loading ? 'true' : 'false');
    runBtn.textContent = model.loading ? 'Checking…' : 'Run diagnostic check';
  }
  const badge = getEl(doc, 'reports-troubleshooter-badge');
  if (badge) {
    const faultCount = model.snapshot?.symptoms?.length || 0;
    badge.textContent = faultCount > 0 ? `${faultCount} ${faultCount === 1 ? 'fault' : 'faults'}` : '';
    badge.hidden = faultCount === 0;
  }
  describeNextScope(model);
  setBanner(doc, 'troubleshooter-status', model.loading ? `Checking system summaries… ${scopeLabel(model, model.requestedId)}` : '');
  setBanner(doc, 'troubleshooter-error', model.error);

  const output = getEl(doc, 'troubleshooter-output');
  if (output) {
    if (model.snapshot && !renderMod) {
      output.innerHTML = '<p class="evidence-meta">Loading diagnostic view…</p>';
      void loadRenderMod().then(() => { if (!model.disposed) renderAll(model); });
    } else {
      output.innerHTML = model.snapshot && renderMod
        ? renderMod.renderDeterministicMarkup(model.snapshot, { launchContext: model.launchContext, hasAiOutput: Boolean(model.ai.result),
          resultScope: scopeLabel(model, model.requestedId) })
        : model.resultsCleared ? '<p class="evidence-meta">Previous results cleared. Run a diagnostic check for the current scope.</p>' : '';
    }
  }
  renderAiSection(model);
}

async function runInspect(model, { subsystem, terrariumId, triggerCode, sourceLabel } = {}) {
  if (model.disposed) return null;
  const doc = model.doc;
  const select = getEl(doc, 'troubleshooter-subsystem');
  const scopeCheck = getEl(doc, 'troubleshooter-all-enclosures');
  const chosenSub = subsystem || select?.value || 'all';
  if (select && chosenSub) select.value = chosenSub;
  if (terrariumId !== undefined) {
    model.originId = terrariumId;
    if (scopeCheck) scopeCheck.checked = terrariumId === null;
    model.launchContext = sourceLabel ? { sourceLabel, triggerCode } : null;
  }
  const explicitTerrarium = nextScope(model);
  model.requestedId = explicitTerrarium;
  model.resultsCleared = false;
  // Clear prior snapshot immediately so failed or in-flight reinspections can never pair an older
  // enclosure's AI guidance with a newer request.
  model.snapshot = null;
  resetAi(model, { sendClose: true });
  model.inspectController?.abort();
  const controller = new AbortController();
  model.inspectController = controller;
  const serial = ++model.inspectSerial;
  const identity = workspaceIdentity(model.ctx);

  model.loading = true;
  model.error = '';
  renderAll(model);

  const payload = { subsystem: chosenSub };
  if (explicitTerrarium) payload.terrarium_id = explicitTerrarium;
  if (triggerCode) payload.trigger_code = triggerCode;

  try {
    if (explicitTerrarium !== null && !explicitTerrarium) throw clientContractError('Missing diagnostic scope');
    const [snapshot] = await Promise.all([
      postJson(model, ENDPOINTS.inspect, payload, controller.signal),
      loadRenderMod()
    ]);
    if (model.disposed || serial !== model.inspectSerial || workspaceIdentity(model.ctx) !== identity) return null;
    const requested = snapshot?.requested;
    if (!requested || (requested.navigation_id ?? requested.terrarium_id) !== explicitTerrarium) {
      throw Object.assign(clientContractError('Wrong diagnostic scope'), { code: 'TROUBLESHOOTER_SCOPE_INVALID' });
    }
    model.snapshot = snapshot;
    model.error = '';
    return snapshot;
  } catch (err) {
    if (model.disposed || serial !== model.inspectSerial || err?.name === 'AbortError') return null;
    model.error = err?.code === 'FORBIDDEN'
      ? 'This subsystem requires Owner access.'
      : err?.code === 'TROUBLESHOOTER_SCOPE_INVALID'
        ? 'The selected enclosure could not be verified. Select a registered enclosure and try again.'
        : 'Diagnostic check could not complete. Retry to inspect current facts.';
    return null;
  } finally {
    if (!model.disposed && serial === model.inspectSerial) {
      model.loading = false;
      model.inspectController = null;
      renderAll(model);
    }
  }
}

async function prepareAi(model) {
  const snapshot = model.snapshot;
  if (model.loading || !snapshot?.ai_eligible || !snapshot.matched_runbooks?.length) return;
  const demo = isDemo(model.ctx);
  if (!demo && !experimentalFeatureEnabled(model.ctx, 'keeper_ai')) return;
  const expectedHash = snapshot.diagnostic_snapshot_hash;
  resetAi(model, { sendClose: true });

  if (demo) {
    const [{ createDemoTroubleshooterManifest }] = await Promise.all([loadDemoMod(), loadRenderMod()]);
    if (model.disposed || model.snapshot?.diagnostic_snapshot_hash !== expectedHash) return;
    model.ai.prepared = createDemoTroubleshooterManifest(snapshot);
    model.ai.idleExpiresAt = model.ai.prepared.idle_expires_at;
    model.ai.phase = 'manifest';
    scheduleExpiry(model);
    renderAll(model);
    getEl(model.doc, 'troubleshooter-ai-manifest-heading')?.focus?.({ preventScroll: true });
    return;
  }

  const controller = new AbortController();
  model.ai.controller = controller;
  const serial = ++model.ai.serial;
  const identity = workspaceIdentity(model.ctx);
  model.ai.phase = 'preparing';
  model.ai.error = '';
  renderAiSection(model);

  try {
    const prepared = await postJson(model, ENDPOINTS.prepare, { diagnostic_snapshot_hash: expectedHash }, controller.signal);
    if (model.disposed || serial !== model.ai.serial || workspaceIdentity(model.ctx) !== identity ||
        model.snapshot?.diagnostic_snapshot_hash !== expectedHash || prepared?.diagnostic_snapshot_hash !== expectedHash) {
      if (prepared?.session_id) sendCloseRequest(model, prepared.session_id);
      return;
    }
    model.ai.prepared = prepared;
    model.ai.idleExpiresAt = prepared.idle_expires_at || '';
    model.ai.phase = 'manifest';
    scheduleExpiry(model);
    renderAiSection(model);
    getEl(model.doc, 'troubleshooter-ai-manifest-heading')?.focus?.({ preventScroll: true });
  } catch (err) {
    if (model.disposed || serial !== model.ai.serial || err?.name === 'AbortError') return;
    model.ai.phase = 'idle';
    model.ai.error = err?.code === 'NO_MATCHING_RUNBOOK'
      ? 'No curated Gaia runbook matched these symptoms. AI guidance cannot run without a matched runbook.'
      : err?.code === 'SNAPSHOT_MISMATCH' ? STALE_NOTICE : keeperError(err);
    renderAiSection(model);
  } finally {
    if (model.ai.controller === controller) model.ai.controller = null;
  }
}

async function runExplain(model) {
  const ai = model.ai;
  if (model.loading || !ai.prepared || !ai.consentChecked || ai.phase === 'explaining') return;
  const demo = isDemo(model.ctx);
  if (!demo && !experimentalFeatureEnabled(model.ctx, 'keeper_ai')) return;
  const expectedHash = ai.prepared.diagnostic_snapshot_hash;
  if (!expectedHash || model.snapshot?.diagnostic_snapshot_hash !== expectedHash) {
    resetAi(model, { sendClose: true, notice: STALE_NOTICE });
    renderAll(model);
    return;
  }

  if (demo) {
    const [{ createDemoTroubleshooterExplanation }] = await Promise.all([loadDemoMod(), loadRenderMod()]);
    if (model.disposed || model.snapshot?.diagnostic_snapshot_hash !== expectedHash) return;
    ai.result = createDemoTroubleshooterExplanation(model.snapshot, ai.prepared.session_id);
    ai.idleExpiresAt = ai.result.idle_expires_at;
    ai.phase = 'ready';
    scheduleExpiry(model);
    renderAll(model);
    getEl(model.doc, 'troubleshooter-ai-output-heading')?.focus?.({ preventScroll: true });
    return;
  }

  const controller = new AbortController();
  ai.controller = controller;
  const serial = ++ai.serial;
  const identity = workspaceIdentity(model.ctx);
  ai.phase = 'explaining';
  ai.error = '';
  renderAiSection(model);

  try {
    const result = await postJson(model, ENDPOINTS.explain, { session_id: ai.prepared.session_id, consent: true }, controller.signal);
    if (model.disposed || serial !== ai.serial || workspaceIdentity(model.ctx) !== identity ||
        model.snapshot?.diagnostic_snapshot_hash !== expectedHash || result?.diagnostic_snapshot_hash !== expectedHash) return;
    ai.result = result;
    ai.idleExpiresAt = result.idle_expires_at || ai.idleExpiresAt;
    ai.phase = 'ready';
    scheduleExpiry(model);
    renderAll(model);
    getEl(model.doc, 'troubleshooter-ai-output-heading')?.focus?.({ preventScroll: true });
  } catch (err) {
    if (model.disposed || serial !== ai.serial || err?.name === 'AbortError') return;
    ai.phase = 'manifest';
    ai.consentChecked = false;
    ai.error = keeperError(err);
    renderAiSection(model);
  } finally {
    if (ai.controller === controller) ai.controller = null;
  }
}

async function inspectFact(model, factId) {
  const ai = model.ai;
  if (!ai.result || !factId) return;
  if (ai.activeEvidenceId === factId) {
    ai.evidenceController?.abort();
    ai.evidenceSerial += 1;
    ai.activeEvidenceId = '';
    renderAiSection(model);
    return;
  }
  ai.activeEvidenceId = factId;
  ai.evidenceError = '';
  if (ai.evidenceCache.has(factId)) {
    ai.evidenceController?.abort();
    ai.evidenceSerial += 1;
    renderAiSection(model);
    getEl(model.doc, 'troubleshooter-ai-inspector-heading')?.focus?.({ preventScroll: true });
    return;
  }
  if (isDemo(model.ctx)) {
    const found = (model.snapshot?.facts || []).find(item => item.id === factId);
    if (found) ai.evidenceCache.set(factId, { data: found });
    else ai.evidenceError = 'Fact not found in demo snapshot.';
    renderAiSection(model);
    getEl(model.doc, 'troubleshooter-ai-inspector-heading')?.focus?.({ preventScroll: true });
    return;
  }
  if (!experimentalFeatureEnabled(model.ctx, 'keeper_ai')) return;
  renderAiSection(model);

  ai.evidenceController?.abort();
  const controller = new AbortController();
  ai.evidenceController = controller;
  const serial = ++ai.evidenceSerial;
  try {
    const data = await postJson(model, ENDPOINTS.evidence, { session_id: ai.result.session_id, fact_id: factId }, controller.signal);
    if (model.disposed || serial !== ai.evidenceSerial) return;
    if (data?.id !== factId || !Object.hasOwn(data, 'value') ||
        (data.session_id && data.session_id !== ai.result.session_id) ||
        (data.diagnostic_snapshot_hash && data.diagnostic_snapshot_hash !== ai.result.diagnostic_snapshot_hash)) {
      throw clientContractError('Wrong diagnostic fact');
    }
    ai.evidenceCache.set(factId, { data });
    if (data.idle_expires_at) { ai.idleExpiresAt = data.idle_expires_at; scheduleExpiry(model); }
  } catch (err) {
    if (model.disposed || serial !== ai.evidenceSerial || err?.name === 'AbortError') return;
    ai.evidenceError = keeperError(err);
  } finally {
    if (ai.evidenceController === controller) ai.evidenceController = null;
    if (!model.disposed && serial === ai.evidenceSerial) {
      renderAiSection(model);
      getEl(model.doc, 'troubleshooter-ai-inspector-heading')?.focus?.({ preventScroll: true });
    }
  }
}

export function bindTroubleshooter(ctx, ports = {}, { signal } = {}) {
  const doc = ctx?.deps?.document || (typeof document !== 'undefined' ? document : null);
  const win = ctx?.deps?.window || (typeof window !== 'undefined' ? window : null);
  const disclosure = getEl(doc, 'reports-troubleshooter-disclosure');
  if (!disclosure || signal?.aborted) return ctx;

  const model = {
    ctx, doc, win, ports,
    loading: false,
    error: '',
    snapshot: null,
    launchContext: null,
    inspectController: null,
    inspectSerial: 0,
    ai: createAiState(),
    disposed: false
  };
  bindings.set(ctx, model);

  const opts = signal ? { signal } : undefined;
  disclosure.addEventListener('toggle', () => {
    if (disclosure.open && !model.snapshot && !model.loading && !model.error) void runInspect(model);
  }, opts);

  disclosure.addEventListener('click', event => {
    const inspectBtn = event.target?.closest?.('#btn-troubleshooter-inspect');
    if (inspectBtn) { void runInspect(model); return; }

    const aiAction = event.target?.closest?.('[data-troubleshooter-ai-action]')?.dataset?.troubleshooterAiAction;
    if (aiAction === 'prepare') { void prepareAi(model); return; }
    if (aiAction === 'explain') { void runExplain(model); return; }
    if (aiAction === 'cancel' || aiAction === 'close') {
      resetAi(model, { sendClose: true });
      renderAll(model);
      getEl(doc, 'btn-troubleshooter-ai-prepare')?.focus?.({ preventScroll: true });
      return;
    }
    if (aiAction === 'dismiss-evidence') {
      const prev = model.ai.activeEvidenceId;
      model.ai.evidenceController?.abort();
      model.ai.evidenceSerial += 1;
      model.ai.activeEvidenceId = '';
      renderAiSection(model);
      const chip = [...(doc.querySelectorAll('[data-troubleshooter-evidence]') || [])].find(el => el.dataset.troubleshooterEvidence === prev);
      (chip || getEl(doc, 'troubleshooter-ai-output-heading'))?.focus?.({ preventScroll: true });
      return;
    }

    const evBtn = event.target?.closest?.('[data-troubleshooter-evidence]');
    if (evBtn) { void inspectFact(model, evBtn.dataset.troubleshooterEvidence); return; }

    const navBtn = event.target?.closest?.('[data-troubleshooter-nav]');
    if (navBtn) {
      void ports.navigateToTarget?.(navBtn.dataset.troubleshooterNav, navBtn.dataset.terrarium || '');
    }
  }, opts);

  disclosure.addEventListener('change', event => {
    if (event.target?.id === 'troubleshooter-all-enclosures') describeNextScope(model);
    if (event.target?.id === 'troubleshooter-ai-consent') {
      model.ai.consentChecked = Boolean(event.target.checked);
      const sendBtn = getEl(doc, 'btn-troubleshooter-ai-send');
      if (sendBtn) sendBtn.disabled = !model.ai.consentChecked || model.ai.phase === 'explaining';
    }
  }, opts);

  signal?.addEventListener('abort', () => {
    model.disposed = true;
    model.inspectController?.abort();
    resetAi(model, { sendClose: true });
    bindings.delete(ctx);
  }, { once: true });

  renderAll(model);
  return ctx;
}

export async function openDiagnosticTroubleshooter(ctx, { subsystem = 'all', terrariumId = null, triggerCode = null, sourceLabel = '' } = {}) {
  const model = bindings.get(ctx);
  if (!model || model.disposed) return false;
  if (typeof model.ports.openReportsTab === 'function') {
    const moved = await model.ports.openReportsTab();
    if (moved === false) return false;
  }
  const disclosure = getEl(model.doc, 'reports-troubleshooter-disclosure');
  if (disclosure) disclosure.open = true;
  const heading = getEl(model.doc, 'troubleshooter-heading');
  heading?.focus?.({ preventScroll: true });
  heading?.scrollIntoView?.({ block: 'start', behavior: 'auto' });
  await runInspect(model, { subsystem, terrariumId, triggerCode, sourceLabel });
  return true;
}

export function syncTroubleshooterAdmission(ctx) {
  const model = bindings.get(ctx);
  if (!model || model.disposed) return;
  if (!experimentalFeatureEnabled(ctx, 'keeper_ai') && !model.ai.result) {
    resetAi(model, { sendClose: true });
  }
  renderAll(model);
}

export function closeTroubleshooterForTabExit(ctx) {
  const model = bindings.get(ctx);
  if (!model || model.disposed) return;
  model.inspectController?.abort();
  resetAi(model, { sendClose: true });
  renderAll(model);
}

export function invalidateTroubleshooter(ctx, { keepalive = false } = {}) {
  const model = bindings.get(ctx);
  if (!model || model.disposed) return;
  model.inspectController?.abort();
  model.inspectSerial++;
  model.loading = false;
  model.resultsCleared = Boolean(model.snapshot);
  model.snapshot = null;
  model.launchContext = null;
  model.originId = undefined;
  model.requestedId = undefined;
  getEl(model.doc, 'troubleshooter-all-enclosures').checked = false;
  model.error = '';
  resetAi(model, { sendClose: true, keepalive });
  renderAll(model);
}
