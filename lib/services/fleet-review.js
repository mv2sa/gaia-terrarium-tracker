'use strict';

const { createFleetReviewStore } = require('../fleet-review-store');
const { buildDemoFleetReviewSnapshot } = require('../fleet-review-demo');
const { PROBE_SAFETY_DISCLOSURE, RETROSPECTIVE_SCHEDULE_DISCLOSURE } = require('../basking-probes');
const { CALIBRATION_VERSION, EVALUATION_WINDOW_MS, CARRY_IN_MS, EMPTY_QUEUE_LABEL, isBuzzActive,
  projectBuzzEpisodes, evaluateEnclosureTriage, rankFleetItems, reSurfaceDecision } = require('../fleet-review-rules');

class FleetReviewError extends Error {
  constructor(code, status) { super(code); this.code = code; this.status = status; }
}
const failure = (code, status) => new FleetReviewError(code, status);

function buzzDigest(buzz) {
  return JSON.stringify([buzz?.monitoring, buzz?.coverage, buzz?.checkedAt,
    (buzz?.episodes || []).map(e => [e.id, e.revision, e.reviewedAt, e.recoveredAt, e.retiredAt]),
    buzz?.mutes || []]);
}

function countsFor(items, reviewed, enclosures) {
  return { total_active: items.length, buzz_active: items.filter(i => i.source === 'buzz').length,
    non_buzz_active: items.filter(i => i.source !== 'buzz').length,
    tier1_active: items.filter(i => i.tier === 1).length, tier2_active: items.filter(i => i.tier === 2).length,
    reviewed: reviewed.length, insufficient_coverage: enclosures.reduce((n, e) =>
      n + Object.values(e.checks || {}).filter(check => check?.status === 'insufficient_coverage').length, 0) };
}

function validateReview(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 2 ||
      typeof input.issue_key !== 'string' || !input.issue_key.trim() || input.issue_key.length > 256 ||
      typeof input.evidence_fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(input.evidence_fingerprint)) {
    throw failure('FLEET_REVIEW_INVALID', 400);
  }
  if (input.issue_key.startsWith('buzz:')) throw failure('FLEET_REVIEW_USE_BUZZ_ENDPOINT', 400);
}

async function evaluateOne(terrarium, context, outerSignal) {
    const { readBaseline, readConfig, readSensors, readSensorHistory, timezone, perTimeout } = context;
    const controller = new AbortController();
    const abort = () => controller.abort();
    outerSignal.addEventListener('abort', abort, { once: true });
    if (outerSignal.aborted) controller.abort();
    let timer;
    try {
      const operation = (async () => {
        const baseline = readBaseline(terrarium.id) || {}, config = readConfig(terrarium.id) || {};
        let historyFailed = false, sensorFailed = false;
        const [latestSensors, sensorHistory] = await Promise.all([
          context.restored || terrarium.has_sensors === false ? null : Promise.resolve()
            .then(() => readSensors(terrarium)).catch(error => { if (controller.signal.aborted) throw error; sensorFailed = true; return null; }),
          terrarium.has_sensors === false ? null : Promise.resolve()
            .then(() => readSensorHistory(terrarium, context.window, { signal: controller.signal }))
            .catch(error => { if (controller.signal.aborted) throw error; historyFailed = true; return null; })
        ]);
        historyFailed ||= sensorHistory?.metadata?.available === false;
        const result = await evaluateEnclosureTriage({ terrarium, baseline, config, latestSensors, sensorHistory,
          camera: context.cameras[terrarium.id], nowMs: context.nowMs, timezone,
          hardwareCardsEnabled: context.hardware, restoredMode: context.restored, buzzActive: context.buzzActive,
          buzzCoveredHub: context.projection.coveredHub, buzzCoveredProbes: context.projection.coveredProbes });
        return { ...result, degraded: Boolean(historyFailed || sensorFailed) };
      })();
      return await Promise.race([operation, new Promise(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(null); }, perTimeout);
      })]);
    } finally { clearTimeout(timer); outerSignal.removeEventListener('abort', abort); }
}

function createFleetReviewService(deps) {
  const { listTerrariums, readBaseline, readConfig, readSensors, readSensorHistory, readCameras,
    readBuzzSnapshot = () => null, hardwareCardsEnabled = () => false, restoredMode = false,
    buildDemoSnapshot = buildDemoFleetReviewSnapshot, timezone = 'Etc/UTC', now = Date.now, limits = {} } = deps;
  for (const fn of [listTerrariums, readBaseline, readConfig, readSensors, readSensorHistory, readCameras]) {
    if (typeof fn !== 'function') throw new TypeError('Fleet review readers are required');
  }
  const store = deps.store || createFleetReviewStore(deps);
  const concurrency = Math.max(1, limits.concurrency ?? 4), ttl = limits.cacheTtlMs ?? 60000;
  const perTimeout = limits.perEnclosureTimeoutMs ?? 5000, deadline = limits.totalDeadlineMs ?? 15000;
  const cache = new Map(), inflight = new Map(), freshInflight = new Map();
  let epoch = 0;
  function invalidateCache() { epoch++; cache.clear(); inflight.clear(); freshInflight.clear(); }

  async function buildReal(buzz, readOnly, signal, restored) {
    const nowMs = now(), rawTerrariums = listTerrariums();
    if (!Array.isArray(rawTerrariums)) throw failure('FLEET_REVIEW_UNAVAILABLE', 503);
    const terrariums = rawTerrariums.filter(t => t && t.role !== 'reference');
    if (restored) buzz = null;
    const projection = restored ? { items: [], coveredHub: false, coveredProbes: new Set() } :
      projectBuzzEpisodes(buzz, new Map(terrariums.map(t => [t.id, t])));
    const buzzActive = !restored && isBuzzActive(buzz);
    const cameraIds = terrariums.filter(t => t.has_camera === true).map(t => t.id);
    let cameras = {};
    if (!restored && cameraIds.length) {
      try { cameras = await readCameras(cameraIds); }
      catch (_) { cameras = Object.fromEntries(cameraIds.map(id => [id, { status: 'unavailable' }])); }
    }
    const context = { nowMs, restored, projection, buzzActive, cameras: cameras || {}, hardware: hardwareCardsEnabled(),
      readBaseline, readConfig, readSensors, readSensorHistory, timezone, perTimeout,
      window: { start_ms: nowMs - EVALUATION_WINDOW_MS - CARRY_IN_MS, end_ms: nowMs,
        duration_ms: EVALUATION_WINDOW_MS + CARRY_IN_MS, is_rolling: true } };
    const results = new Array(terrariums.length); let cursor = 0;
    async function worker() {
      while (cursor < terrariums.length && !signal.aborted) {
        const index = cursor++, terrarium = terrariums[index];
        try { results[index] = await evaluateOne(terrarium, context, signal); }
        catch (_) { results[index] = null; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, terrariums.length) }, worker));
    if (signal.aborted) throw failure('FLEET_REVIEW_TIMEOUT', 503);
    const enclosures = terrariums.map((t, i) => ({ id: t.id, name: t.name || t.id,
      terrarium_id: t.id, enclosure_name: t.name || t.id,
      sensor_status: !results[i] ? 'timeout' : results[i].degraded ? 'unavailable' : 'available',
      checks: results[i]?.checks || { sensor_source: { status: 'timeout' } } }));
    const kaItems = results.flatMap(result => result?.items || []);
    const state = !readOnly && !restored && results.every(result => result && !result.degraded)
      ? store.reconcileActiveKeys(new Set(kaItems.map(item => item.issue_key)), nowMs) : store.readState();
    const active = [], reviewed = [];
    for (const item of kaItems) {
      const record = state.entries[item.issue_key], decision = reSurfaceDecision({ ...item,
        target_key: item.target_key ?? null, probe_set: item.probe_set || [] }, record);
      if (decision.reviewed) reviewed.push({ ...item, reviewed: true, reviewed_at: record.reviewed_at, reviewed_by: record.reviewed_by });
      else active.push({ ...item, resurfaced: decision.resurface, resurface_reason: decision.reason });
    }
    for (const item of projection.items) (item.reviewed ? reviewed : active).push(item);
    const items = rankFleetItems(active), reviewedItems = rankFleetItems(reviewed);
    return { contract_version: 'fleet-review-v1', calibration_version: CALIBRATION_VERSION, scope: 'real',
      read_only: Boolean(readOnly), generated_at: new Date(nowMs).toISOString(), timezone,
      window: { start_at: new Date(nowMs - EVALUATION_WINDOW_MS).toISOString(), end_at: new Date(nowMs).toISOString(),
        duration_ms: EVALUATION_WINDOW_MS },
      buzz: { active: buzzActive, monitoring: Boolean(buzz?.monitoring), coverage: buzz?.coverage || 'unconfigured',
        basis: restored ? 'historical' : buzzActive ? 'buzz' : 'telemetry_freshness' },
      restored_mode: restored, empty_label: EMPTY_QUEUE_LABEL, counts: countsFor(items, reviewedItems, enclosures),
      items, reviewed_items: reviewedItems, enclosures,
      disclosures: { probe_safety: PROBE_SAFETY_DISCLOSURE, retrospective_schedule: RETROSPECTIVE_SCHEDULE_DISCLOSURE } };
  }

  async function getSnapshot({ demo = false, readOnly = false, fresh = false } = {}) {
    if (demo) return buildDemoSnapshot({ now, timezone });
    const restored = typeof restoredMode === 'function' ? Boolean(restoredMode()) : Boolean(restoredMode);
    let buzz = null;
    if (!restored) { try { buzz = await readBuzzSnapshot(); } catch (_) { buzz = null; } }
    const key = JSON.stringify(['real', Boolean(readOnly), restored, buzzDigest(buzz), epoch]), at = now();
    const freshKey = JSON.stringify([Boolean(readOnly), restored, epoch]);
    const cached = cache.get(key);
    if (!fresh && cached && at >= cached.at && at - cached.at < ttl) return cached.value;
    if (!fresh && inflight.has(key)) return inflight.get(key);
    if (fresh && freshInflight.has(freshKey)) return freshInflight.get(freshKey);
    const controller = new AbortController(), startedEpoch = epoch;
    let timer;
    const operation = Promise.race([buildReal(buzz, readOnly, controller.signal, restored), new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(failure('FLEET_REVIEW_TIMEOUT', 503)); }, deadline);
    })]).then(value => {
      if (epoch === startedEpoch) {
        const completedAt = now();
        for (const [oldKey, entry] of cache) {
          if (completedAt < entry.at || completedAt - entry.at >= ttl) cache.delete(oldKey);
        }
        cache.delete(key);
        cache.set(key, { at: completedAt, value });
        while (cache.size > 32) cache.delete(cache.keys().next().value);
      }
      return value;
    }).catch(error => { throw error instanceof FleetReviewError ? error : failure('FLEET_REVIEW_UNAVAILABLE', 503); })
      .finally(() => { clearTimeout(timer); if (inflight.get(key) === operation) inflight.delete(key);
        if (freshInflight.get(freshKey) === operation) freshInflight.delete(freshKey); });
    if (fresh) freshInflight.set(freshKey, operation); else inflight.set(key, operation);
    return operation;
  }

  async function reviewItem(input, actor) {
    validateReview(input);
    const reviewEpoch = epoch;
    const current = await getSnapshot({ fresh: true });
    if (epoch !== reviewEpoch) return reviewItem(input, actor);
    const already = current.reviewed_items.find(item => item.issue_key === input.issue_key);
    if (already) {
      if (already.evidence_fingerprint !== input.evidence_fingerprint) throw failure('FLEET_REVIEW_CONFLICT', 409);
      return { ok: true, reviewed: store.readState().entries[input.issue_key], snapshot: current };
    }
    const item = current.items.find(row => row.issue_key === input.issue_key);
    if (!item) throw failure('FLEET_REVIEW_NOT_FOUND', 404);
    if (item.evidence_fingerprint !== input.evidence_fingerprint) throw failure('FLEET_REVIEW_CONFLICT', 409);
    const snapshot = { severity: item.severity, condition_key: item.condition_key, target_key: item.target_key ?? null,
      probe_set: item.probe_set || [], peak_exceedance: item.evidence?.peak_exceedance ?? null,
      out_share_pct: item.evidence?.out_share_pct ?? null, metric: item.metric ?? null };
    const entry = store.recordReview({ issueKey: item.issue_key, evidenceFingerprint: item.evidence_fingerprint,
      actor, snapshot, at: now() });
    invalidateCache();
    return { ok: true, reviewed: entry, snapshot: await getSnapshot({ fresh: true }) };
  }
  return { getSnapshot, reviewItem, invalidateCache };
}

module.exports = { createFleetReviewService };
