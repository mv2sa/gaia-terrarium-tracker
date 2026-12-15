'use strict';

const { createFleetReviewStore } = require('../fleet-review-store');
const { computeFleetSnapshotHash } = require('../fleet-review-snapshot-hash');
const { buildDemoFleetReviewSnapshot } = require('../fleet-review-demo');
const { PROBE_SAFETY_DISCLOSURE, RETROSPECTIVE_SCHEDULE_DISCLOSURE } = require('../basking-probes');
const { CALIBRATION_VERSION, EVALUATION_WINDOW_MS, CARRY_IN_MS, EMPTY_QUEUE_LABEL, isBuzzActive,
  isBuzzFullyCovering, isBuzzCameraCovered, computeEvidenceFingerprint,
  projectBuzzEpisodes, evaluateEnclosureTriage, rankFleetItems, reSurfaceDecision } = require('../fleet-review-rules');

class FleetReviewError extends Error {
  constructor(code, status) { super(code); this.code = code; this.status = status; }
}
const failure = (code, status) => new FleetReviewError(code, status);
const abortError = () => Object.assign(new FleetReviewError('FLEET_REVIEW_ABORTED', 499), { name: 'AbortError' });
const RECONCILE_APPLIED = Symbol('reconcileApplied');

function buzzDigest(buzz) {
  return JSON.stringify([buzz?.monitoring, buzz?.coverage, buzz?.domains || null, buzz?.assessedCameras || [], buzz?.checkedAt,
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
    let resolveAbort;
    const aborted = new Promise(resolve => { resolveAbort = resolve; });
    const abort = () => { controller.abort(); resolveAbort(null); };
    outerSignal.addEventListener('abort', abort, { once: true });
    if (outerSignal.aborted) abort();
    let timer;
    try {
      const operation = (async () => {
        const baseline = readBaseline(terrarium.id) || {}, config = readConfig(terrarium.id) || {};
        let historyFailed = false, sensorFailed = false;
        const [latestSensors, sensorHistory] = await Promise.all([
          context.restored || terrarium.has_sensors === false ? null : Promise.resolve()
            .then(() => readSensors(terrarium, { signal: controller.signal })).catch(error => { if (controller.signal.aborted || error.code === 'FLEET_REVIEW_SCOPE_CHANGED') throw error; sensorFailed = true; return null; }),
          !context.restored && terrarium.has_sensors === false ? null : Promise.resolve()
            .then(() => readSensorHistory(terrarium, context.window, { signal: controller.signal }))
            .catch(error => { if (controller.signal.aborted || error.code === 'FLEET_REVIEW_SCOPE_CHANGED') throw error; historyFailed = true; return null; })
        ]);
        historyFailed ||= sensorHistory?.metadata?.available === false;
        const historyEnvelope = sensorHistory?.terrariumHistory || sensorHistory;
        const retained = Boolean(historyEnvelope && ((Array.isArray(historyEnvelope.rows) && historyEnvelope.rows.length > 0) ||
          (Array.isArray(historyEnvelope.probe_series) && historyEnvelope.probe_series.length > 0)));
        const evaluatedTerrarium = context.restored && retained ? { ...terrarium, has_sensors: true } : terrarium;
        const result = await evaluateEnclosureTriage({ terrarium: evaluatedTerrarium, baseline, config, latestSensors, sensorHistory,
          camera: context.cameras[terrarium.id], nowMs: context.nowMs, timezone,
          hardwareCardsEnabled: context.hardware, restoredMode: context.restored, buzzActive: context.buzzActive,
          buzzFullyCovering: context.buzzFullyCovering, buzzCoveredHub: context.projection.coveredHub,
          buzzCoveredProbes: context.projection.coveredProbes,
          buzzCameraCovered: !context.restored && isBuzzCameraCovered(context.buzz, context.nowMs, terrarium.id, context.projection.coveredCameras),
          signal: controller.signal,
          yieldEventLoop: () => new Promise(resolve => setImmediate(resolve)) });
        return { ...result, degraded: Boolean(historyFailed || sensorFailed) };
      })();
      return await Promise.race([operation, aborted, new Promise(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(null); }, perTimeout);
      })]);
    } catch (error) {
      if (error.code === 'FLEET_REVIEW_SCOPE_CHANGED') return { scopeChanged: true };
      throw error;
    } finally { clearTimeout(timer); outerSignal.removeEventListener('abort', abort); }
}

function reconciliationInputs(terrariums, results, items) {
  const conditionStates = {}, evaluatedDomainsByTerrarium = {}, metaByKey = {};
  for (const [index, terrarium] of terrariums.entries()) {
    const result = results[index];
    evaluatedDomainsByTerrarium[terrarium.id] = !result || result.scopeChanged ? [] :
      (result.evaluatedDomains || []).filter(domain => !result.degraded || !domain.startsWith('climate'));
    for (const [key, value] of Object.entries(result?.conditionStates || {})) {
      conditionStates[key] = value;
    }
  }
  for (const item of items) metaByKey[item.issue_key] = { terrarium_id: item.terrarium_id, domain: item.domain };
  return { conditionStates, evaluatedDomainsByTerrarium, metaByKey };
}

function createRealBuilder(deps) {
  const { now, listTerrariums, readCameras, hardwareCardsEnabled, readBaseline, readConfig, readSensors,
    readSensorHistory, timezone, perTimeout, concurrency, store, registryVersion, currentEpoch, restoreBlocked } = deps;
  async function buildReal(buzz, readOnly, signal, restored, startedEpoch, restoreAtScan = false) {
    const restoreStartedBlocked = restoreAtScan || Boolean(restoreBlocked());
    const startRegistryVersion = registryVersion();
    const nowMs = now(), rawTerrariums = listTerrariums();
    if (!Array.isArray(rawTerrariums)) throw failure('FLEET_REVIEW_UNAVAILABLE', 503);
    const terrariums = rawTerrariums.filter(t => t && t.role !== 'reference');
    if (restored) buzz = null;
    const projection = restored ? { items: [], coveredHub: false, coveredProbes: new Set(), coveredCameras: new Set() } :
      projectBuzzEpisodes(buzz, new Map(terrariums.map(t => [t.id, t])));
    const buzzActive = !restored && isBuzzActive(buzz);
    let reviewStateUnavailable = false, scanGeneration;
    try { scanGeneration = store.getGeneration(); }
    catch (_) { reviewStateUnavailable = true; }
    const cameraIds = terrariums.filter(t => t.has_camera === true).map(t => t.id);
    let cameras = {};
    if (!restored && cameraIds.length) {
      try { cameras = await Promise.race([readCameras(cameraIds, { signal }), new Promise(resolve => {
        if (signal.aborted) resolve({});
        else signal.addEventListener('abort', () => resolve({}), { once: true });
      })]); }
      catch (_) { cameras = Object.fromEntries(cameraIds.map(id => [id, { status: 'unavailable' }])); }
    }
    cameras ||= {};
    if (signal.aborted) for (const id of cameraIds) cameras[id] ??= { status: 'unavailable' };
    const startMs = nowMs - EVALUATION_WINDOW_MS - CARRY_IN_MS;
    const context = { nowMs, restored, buzz, projection, buzzActive, buzzFullyCovering: !restored && isBuzzFullyCovering(buzz, nowMs),
      cameras: cameras || {}, hardware: hardwareCardsEnabled(),
      readBaseline, readConfig, readSensors, readSensorHistory, timezone, perTimeout,
      window: { start_ms: startMs, end_ms: nowMs, start_at: new Date(startMs).toISOString(),
        end_at: new Date(nowMs).toISOString(), duration_ms: EVALUATION_WINDOW_MS + CARRY_IN_MS,
        mode: 'rolling_48h', range: '2d', range_days: 2, is_rolling: false, timezone } };
    const results = new Array(terrariums.length); let cursor = 0;
    async function worker() {
      while (cursor < terrariums.length && !signal.aborted) {
        const index = cursor++, terrarium = terrariums[index];
        try { results[index] = await evaluateOne(terrarium, context, signal); }
        catch (_) { results[index] = null; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, terrariums.length) }, worker));
    const scopeChanged = results.some(result => result?.scopeChanged) || registryVersion() !== startRegistryVersion;
    const enclosures = terrariums.map((t, i) => ({ id: t.id, name: t.name || t.id,
      terrarium_id: t.id, enclosure_name: t.name || t.id,
      sensor_status: !results[i] ? 'timeout' : results[i].degraded || results[i].scopeChanged ? 'unavailable' : 'available',
      checks: results[i]?.checks || { sensor_source: { status: 'timeout' },
        ...(t.has_camera && cameras[t.id]?.status === 'unavailable' ? { camera: { status: 'camera_unavailable' } } : {}) } }));
    const kaItems = results.flatMap(result => result?.items || []);
    const { conditionStates, evaluatedDomainsByTerrarium, metaByKey } = reconciliationInputs(terrariums, results, kaItems);
    const restoreActive = restoreStartedBlocked || Boolean(restoreBlocked());
    let state = { version: 1, entries: {} }, reconcileApplied = !restoreActive;
    try {
      if (!reviewStateUnavailable) {
        if (!readOnly && !restored && !scopeChanged && !restoreActive) {
          const reconciled = store.reconcileConditions(conditionStates, { expectedGeneration: scanGeneration,
            expectedEpoch: startedEpoch, currentEpoch, evaluatedDomainsByTerrarium, metaByKey, at: nowMs });
          reconcileApplied = reconciled?.applied !== false;
          state = reconciled.state;
        } else state = store.readState();
      }
    } catch (_) { reviewStateUnavailable = true; }
    const active = [], reviewed = [];
    for (const item of kaItems) {
      const record = state.entries[item.issue_key];
      const occurrenceGeneration = Math.max(state.occurrences?.[item.issue_key]?.generation || 1,
        record ? (record.cleared_at !== null
          ? (record.occurrence_generation || 1) + 1 : (record.occurrence_generation || 1)) : 1);
      item.occurrence_generation = occurrenceGeneration;
      item.evidence_fingerprint = computeEvidenceFingerprint(item, { occurrenceGeneration });
      const decision = reSurfaceDecision({ ...item,
        target_key: item.target_key ?? null, probe_set: item.probe_set || [] }, record);
      if (decision.reviewed) reviewed.push({ ...item, reviewed: true, reviewed_at: record.reviewed_at, reviewed_by: record.reviewed_by });
      else active.push({ ...item, resurfaced: decision.resurface, resurface_reason: decision.reason });
    }
    for (const item of projection.items) (item.reviewed ? reviewed : active).push(item);
    const items = rankFleetItems(active), reviewedItems = rankFleetItems(reviewed);
    const snapshot = { contract_version: 'fleet-review-v1', calibration_version: CALIBRATION_VERSION, scope: 'real',
      read_only: Boolean(readOnly || restored || reviewStateUnavailable || scopeChanged || restoreActive), review_state_unavailable: reviewStateUnavailable,
      degraded: Boolean(signal.aborted || reviewStateUnavailable || scopeChanged || restoreActive),
      degraded_reasons: [...(signal.aborted ? ['deadline_exceeded'] : []),
        ...(restoreActive ? ['restore_in_progress'] : []),
        ...(scopeChanged ? ['scope_changed'] : []),
        ...(reviewStateUnavailable ? ['review_state_unavailable'] : [])],
      generated_at: new Date(nowMs).toISOString(), timezone,
      window: { start_at: new Date(nowMs - EVALUATION_WINDOW_MS).toISOString(), end_at: new Date(nowMs).toISOString(),
        duration_ms: EVALUATION_WINDOW_MS },
      buzz: { active: buzzActive, monitoring: Boolean(buzz?.monitoring), coverage: buzz?.coverage || 'unconfigured',
        basis: restored ? 'historical' : buzzActive ? 'buzz' : 'telemetry_freshness',
        muted_active_count: projection.mutedActiveCount || 0 },
      restored_mode: restored, empty_label: EMPTY_QUEUE_LABEL, counts: countsFor(items, reviewedItems, enclosures),
      items, reviewed_items: reviewedItems, enclosures,
      disclosures: { probe_safety: PROBE_SAFETY_DISCLOSURE, retrospective_schedule: RETROSPECTIVE_SCHEDULE_DISCLOSURE } };
    Object.defineProperty(snapshot, RECONCILE_APPLIED, { value: reconcileApplied });
    snapshot.fleet_snapshot_hash = computeFleetSnapshotHash(snapshot);
    return snapshot;
  }

  return buildReal;
}

function createFleetReviewService(deps) {
  const { listTerrariums, readBaseline, readConfig, readSensors, readSensorHistory, readCameras,
    readBuzzSnapshot = () => null, hardwareCardsEnabled = () => false, restoredMode = false,
    buildDemoSnapshot = buildDemoFleetReviewSnapshot, timezone = 'Etc/UTC', now = Date.now, limits = {},
    restoreBlocked = () => false, registryVersion = () => '' } = deps;
  for (const fn of [listTerrariums, readBaseline, readConfig, readSensors, readSensorHistory, readCameras]) {
    if (typeof fn !== 'function') throw new TypeError('Fleet review readers are required');
  }
  const store = deps.store || createFleetReviewStore(deps);
  const concurrency = Math.max(1, limits.concurrency ?? 4), ttl = limits.cacheTtlMs ?? 60000;
  const perTimeout = limits.perEnclosureTimeoutMs ?? 5000, deadline = limits.totalDeadlineMs ?? 15000;
  const hashTtl = limits.snapshotHashTtlMs ?? Math.max(ttl, 600000);
  const cache = new Map(), inflight = new Map(), freshInflight = new Map(), snapshotsByHash = new Map();
  let epoch = 0, cachedRegistryVersion = null;
  function invalidateCache() { epoch++; cache.clear(); inflight.clear(); freshInflight.clear(); snapshotsByHash.clear(); }
  function syncRegistryVersion() {
    const current = String(registryVersion() ?? '');
    if (cachedRegistryVersion !== null && current !== cachedRegistryVersion) invalidateCache();
    cachedRegistryVersion = current;
    return current;
  }

  function readSnapshotByHash(hash) {
    if (restoreBlocked()) return null;
    let currentVersion;
    try { currentVersion = syncRegistryVersion(); }
    catch (_) { invalidateCache(); return null; }
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return null;
    const entry = snapshotsByHash.get(hash);
    if (!entry) return null;
    const at = now();
    if (at < entry.at || at - entry.at >= hashTtl || entry.epoch !== epoch ||
        entry.registryVersion !== currentVersion) {
      snapshotsByHash.delete(hash);
      return null;
    }
    return structuredClone(entry.value);
  }

  const buildReal = createRealBuilder({ now, listTerrariums, readCameras, hardwareCardsEnabled, readBaseline,
    readConfig, readSensors, readSensorHistory, timezone, perTimeout, concurrency, store, registryVersion,
    currentEpoch: () => epoch, restoreBlocked });

  function attachWaiter(entry, signal) {
    entry.waiters += 1;
    if (!signal) {
      return entry.promise.finally(() => { entry.waiters -= 1; });
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters -= 1;
        fn(value);
      };
      const onAbort = () => {
        finish(reject, abortError());
        if (entry.waiters === 0) {
          entry.cancelled = true;
          clearTimeout(entry.timer);
          if (entry.map?.get(entry.mapKey) === entry) entry.map.delete(entry.mapKey);
          entry.controller.abort();
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(value => finish(resolve, value), error => finish(reject, error));
    });
  }

  async function getSnapshot({ demo = false, readOnly = false, fresh = false, signal = null } = {}) {
    if (signal?.aborted) throw abortError();
    if (demo) return buildDemoSnapshot({ now, timezone });
    const restoreAtEntry = Boolean(restoreBlocked());
    let currentVersion;
    try { currentVersion = syncRegistryVersion(); }
    catch (_) { invalidateCache(); throw failure('FLEET_REVIEW_UNAVAILABLE', 503); }
    const restored = typeof restoredMode === 'function' ? Boolean(restoredMode()) : Boolean(restoredMode);
    let buzz = null;
    if (!restored) { try { buzz = await readBuzzSnapshot(); } catch (_) { buzz = null; } }
    if (signal?.aborted) throw abortError();
    const restoreNow = restoreAtEntry || Boolean(restoreBlocked());
    const key = JSON.stringify(['real', Boolean(readOnly), restored, buzzDigest(buzz), epoch]), at = now();
    const freshKey = JSON.stringify([Boolean(readOnly), restored, epoch]);
    const cached = cache.get(key);
    if (!restoreNow && !fresh && cached && at >= cached.at && at - cached.at < ttl) {
      const hash = cached.value.fleet_snapshot_hash, entry = snapshotsByHash.get(hash);
      if (entry && entry.epoch === epoch && entry.registryVersion === currentVersion &&
          at >= entry.at && at - entry.at < hashTtl) {
        snapshotsByHash.delete(hash);
        snapshotsByHash.set(hash, { ...entry, at });
      }
      return cached.value;
    }
    if (!restoreNow && !fresh && inflight.has(key)) return attachWaiter(inflight.get(key), signal);
    if (!restoreNow && fresh && freshInflight.has(freshKey)) return attachWaiter(freshInflight.get(freshKey), signal);
    const controller = new AbortController(), startedEpoch = epoch;
    const timer = setTimeout(() => controller.abort(), deadline);
    const entry = { promise: null, controller, timer, waiters: 0, cancelled: false, map: null, mapKey: null };
    entry.promise = buildReal(buzz, readOnly, controller.signal, restored, startedEpoch, restoreNow).then(value => {
      if (!entry.cancelled && epoch === startedEpoch && !restoreBlocked() && !value.degraded_reasons.includes('restore_in_progress') &&
          !value.degraded_reasons.includes('scope_changed')) {
        const completedAt = now();
        if (value.fleet_snapshot_hash) {
          for (const [hash, cachedHash] of snapshotsByHash) {
            if (completedAt < cachedHash.at || completedAt - cachedHash.at >= hashTtl) snapshotsByHash.delete(hash);
          }
          snapshotsByHash.delete(value.fleet_snapshot_hash);
          snapshotsByHash.set(value.fleet_snapshot_hash, { at: completedAt, epoch: startedEpoch,
            registryVersion: String(registryVersion() ?? ''), value: structuredClone(value) });
          while (snapshotsByHash.size > 16) snapshotsByHash.delete(snapshotsByHash.keys().next().value);
        }
        for (const [oldKey, cachedSnap] of cache) {
          if (completedAt < cachedSnap.at || completedAt - cachedSnap.at >= ttl) cache.delete(oldKey);
        }
        cache.delete(key);
        cache.set(key, { at: completedAt, value });
        while (cache.size > 32) cache.delete(cache.keys().next().value);
      }
      return value;
    }).catch(error => { throw error instanceof FleetReviewError ? error : failure('FLEET_REVIEW_UNAVAILABLE', 503); })
      .finally(() => {
        clearTimeout(timer);
        if (entry.map?.get(entry.mapKey) === entry) entry.map.delete(entry.mapKey);
      });
    if (!restoreNow && !restoreBlocked()) {
      entry.map = fresh ? freshInflight : inflight;
      entry.mapKey = fresh ? freshKey : key;
      entry.map.set(entry.mapKey, entry);
    }
    return attachWaiter(entry, signal);
  }

  async function reviewItem(input, actor) {
    validateReview(input);
    if (typeof restoredMode === 'function' ? restoredMode() : restoredMode) throw failure('FLEET_REVIEW_FORBIDDEN', 403);
    for (let attempt = 0; attempt < 2; attempt += 1) {
    if (restoreBlocked()) throw failure('FLEET_REVIEW_RESTORE_ACTIVE', 409);
    const reviewEpoch = epoch;
    const current = await getSnapshot({ fresh: true });
    if (restoreBlocked()) throw failure('FLEET_REVIEW_RESTORE_ACTIVE', 409);
    if (epoch !== reviewEpoch) continue;
    if (current[RECONCILE_APPLIED] === false) continue;
    if (current.review_state_unavailable) throw failure('FLEET_REVIEW_UNAVAILABLE', 503);
    if (current.read_only) throw failure('FLEET_REVIEW_FORBIDDEN', 403);
    try {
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
      actor, snapshot, occurrenceGeneration: item.occurrence_generation, requireActiveOccurrence: true,
      terrariumId: item.terrarium_id, domain: item.domain, at: now() });
    invalidateCache();
    return { ok: true, reviewed: entry, snapshot: await getSnapshot({ fresh: true }) };
    } catch (error) {
      if (error?.code === 'FLEET_REVIEW_CONFLICT') throw failure('FLEET_REVIEW_CONFLICT', 409);
      throw error instanceof FleetReviewError ? error : failure('FLEET_REVIEW_UNAVAILABLE', 503);
    }
    }
    throw failure('FLEET_REVIEW_CONFLICT', 409);
  }
  return { getSnapshot, readSnapshotByHash, reviewItem, invalidateCache };
}

module.exports = { createFleetReviewService };
