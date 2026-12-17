'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { types } = require('node:util');
const { parseTree, findNodeAtLocation } = require('jsonc-parser');
const { validAbsolutePath, pathsOverlap, comparisonPath, hasUnpairedSurrogate,
  readMountInfo, sameMount } = require('./backup-destination-config');
const { APPROVED_PYTHON_BINS } = require('./backup-schedule-config');
const { nsToIsoInstant, computeRpoAgeSeconds } = require('./backup-schedule-calendar');
const { invokeCameraWithVerifiedSource, runCameraCli, buildCameraStatusArgs,
  PREFLIGHT_STATUS_TIMEOUT_MS, normalizeErrorCode } = require('./backup-schedule-runner');

function configResult(configured, source, state, code, target) {
  return Object.freeze({ configured, source, state, code, target: target && Object.freeze(target) });
}

function uniqueKeys(node) {
  if (!node.children) return true;
  if (node.type === 'object') {
    const keys = node.children.map(child => child.children[0].value);
    if (new Set(keys).size !== keys.length) return false;
  }
  return node.children.every(uniqueKeys);
}

function parseStrict(text) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 8192 || hasUnpairedSurrogate(text)) return null;
  const errors = [];
  const tree = parseTree(text, errors, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false });
  if (!tree || tree.type !== 'object' || errors.length || !uniqueKeys(tree)) return null;
  const value = JSON.parse(text);
  return Object.values(value).some(item => typeof item === 'string' && hasUnpairedSurrogate(item)) ? null : value;
}

function overlaps(dest, roots, fsImpl, pathImpl) {
  for (const root of roots.filter(Boolean)) {
    if (typeof root !== 'string' || pathsOverlap(dest, root, pathImpl)) return true;
    const a = comparisonPath(dest, fsImpl, pathImpl);
    const b = comparisonPath(root, fsImpl, pathImpl);
    if (!a || !b || pathsOverlap(a.path, b.path, pathImpl) ||
        (a.identity && b.identity && a.identity.dev === b.identity.dev && a.identity.ino === b.identity.ino)) return true;
  }
  return false;
}

function safePath(value, pathImpl) {
  return validAbsolutePath(value, pathImpl) && !hasUnpairedSurrogate(value) && !/[\u0000-\u001f\u007f]/.test(value);
}

function placementError(code = 'BACKUP_CAMERA_STATUS_PLACEMENT_UNSAFE') {
  return Object.assign(new Error(code), { code });
}

function captureDestPlacement(dest, fsImpl, pathImpl, readMountInfoFn) {
  const constants = fsImpl.constants;
  if (typeof fsImpl.openSync !== 'function' || !constants?.O_DIRECTORY || !constants.O_NOFOLLOW) throw placementError();
  const resolved = pathImpl.resolve(dest);
  let current = pathImpl.parse(resolved).root;
  const parts = resolved.slice(current.length).split(pathImpl.sep).filter(Boolean);
  const fds = [];
  let exists = true;
  try {
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_CLOEXEC;
    let fd = fsImpl.openSync(current, flags);
    fds.push(fd);
    if (fsImpl.realpathSync(`/proc/self/fd/${fd}`) !== current) throw placementError();
    for (const part of parts) {
      const expected = pathImpl.join(current, part);
      try { fd = fsImpl.openSync(`/proc/self/fd/${fd}/${part}`, flags); }
      catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        exists = false;
        break;
      }
      fds.push(fd);
      if (fsImpl.realpathSync(`/proc/self/fd/${fd}`) !== expected) throw placementError();
      current = expected;
    }
    const stat = fsImpl.fstatSync(fd, { bigint: true });
    const entries = readMountInfo(fsImpl, '/proc/self/mountinfo', readMountInfoFn);
    const mount = entries?.filter(entry => {
      const relative = pathImpl.relative(entry.mountPoint, current);
      return relative === '' || (!relative.startsWith(`..${pathImpl.sep}`) && relative !== '..' && !pathImpl.isAbsolute(relative));
    }).sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0] || null;
    return { exists, matchedPath: current, dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode, mount };
  } catch (_) {
    throw placementError();
  } finally {
    let closeFailed = false;
    for (const fd of fds.reverse()) {
      try { fsImpl.closeSync(fd); } catch (_) { closeFailed = true; }
    }
    if (closeFailed) throw placementError();
  }
}

function samePlacement(before, after) {
  return ['exists', 'matchedPath', 'dev', 'ino', 'uid', 'mode'].every(key => before[key] === after[key]) &&
    ((before.mount === null && after.mount === null) || sameMount(before.mount, after.mount));
}

function dynamicRoots(getDynamicExcludedRoots) {
  const roots = getDynamicExcludedRoots();
  if (!Array.isArray(roots)) throw new Error('Invalid dynamic exclusions');
  return roots;
}

function parseBackupCameraStatusConfig({ env = {}, scheduleConfig = null, excludedRoots = [],
  notesDir = null, timelapseDir = null, repoRoot = null, installationTimezone = 'Etc/UTC',
  restoredInstallation = false, getDynamicExcludedRoots = () => [], fs: fsImpl = fs, path: pathImpl = path } = {}) {
  if (restoredInstallation) return configResult(false, 'none', 'disabled_restored_mode', null, null);
  const invalid = code => configResult(false, 'none', 'invalid_configuration', code, null);
  try {
    if (!env || typeof env !== 'object' || types.isProxy(env)) return invalid('BACKUP_CAMERA_STATUS_CONFIG_INVALID');
    const desc = Object.getOwnPropertyDescriptor(env, 'BACKUP_CAMERA_STATUS_JSON');
    if (!desc || (Object.hasOwn(desc, 'value') && desc.value === undefined)) {
      const schedule = scheduleConfig?.schedule;
      if (scheduleConfig?.enabled === true && scheduleConfig.state === 'available' && schedule?.camera?.dest) {
        return configResult(true, 'schedule_config', 'idle', null, {
          dest: schedule.camera.dest, pythonBin: schedule.pythonBin, scriptMode: schedule.scriptMode,
          zipappPath: schedule.zipappPath, zipappSha256: schedule.zipappSha256, timezone: schedule.timezone,
          mountWitnessFile: schedule.camera.mountWitnessFile || null
        });
      }
      return configResult(false, 'none', 'not_configured', null, null);
    }
    const raw = Object.hasOwn(desc, 'value') ? parseStrict(desc.value) : null;
    if (!raw || Object.keys(raw).some(key => !['version', 'dest', 'pythonBin', 'scriptMode', 'zipappPath', 'zipappSha256', 'mountWitnessFile'].includes(key)) ||
        raw.version !== 1 || !safePath(raw.dest, pathImpl)) return invalid('BACKUP_CAMERA_STATUS_CONFIG_INVALID');
    const pythonBin = raw.pythonBin === undefined ? '/usr/bin/python3' : raw.pythonBin;
    const scriptMode = raw.scriptMode === undefined ? 'zipapp' : raw.scriptMode;
    const zipappPath = raw.zipappPath ?? null, zipappSha256 = raw.zipappSha256 ?? null;
    // Optional canonical absolute path to a private 0600 JSON mount witness ({ mount_point, root,
    // fs_type, source, major_minor }); required for HTTP raw camera retention apply (fails closed without it).
    const mountWitnessFile = raw.mountWitnessFile ?? null;
    if (!APPROVED_PYTHON_BINS.has(pythonBin) ||
        (mountWitnessFile !== null && !safePath(mountWitnessFile, pathImpl)) ||
        (scriptMode === 'zipapp' && (!safePath(zipappPath, pathImpl) || typeof zipappSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(zipappSha256))) ||
        (scriptMode === 'module' && (zipappPath !== null || zipappSha256 !== null)) ||
        !['zipapp', 'module'].includes(scriptMode)) return invalid('BACKUP_CAMERA_STATUS_CONFIG_INVALID');
    if (overlaps(raw.dest, [...excludedRoots, notesDir, timelapseDir, repoRoot,
      ...dynamicRoots(getDynamicExcludedRoots)], fsImpl, pathImpl)) {
      return invalid('BACKUP_CAMERA_STATUS_PATH_OVERLAP');
    }
    return configResult(true, 'standalone_config', 'idle', null,
      { dest: raw.dest, pythonBin, scriptMode, zipappPath, zipappSha256, timezone: installationTimezone, mountWitnessFile });
  } catch (_) { return invalid('BACKUP_CAMERA_STATUS_CONFIG_INVALID'); }
}

function decimal(tree, raw, location) {
  const node = findNodeAtLocation(tree, location);
  if (!node || node.type !== 'number') throw new Error('Invalid integer');
  const text = raw.slice(node.offset, node.offset + node.length);
  if (!/^(0|[1-9]\d*)$/.test(text)) throw new Error('Invalid integer');
  return text;
}

function safeInteger(value) { return Number.isSafeInteger(value) && value >= 0; }

function parseObservation(raw, nowMs) {
  const errors = [];
  const tree = parseTree(raw, errors, { disallowComments: true, allowTrailingComma: false });
  if (!tree || errors.length || !uniqueKeys(tree)) throw new Error('Invalid status');
  const data = JSON.parse(raw);
  if (data.ok !== true || !safeInteger(data.verified_point_count) ||
      !Array.isArray(data.corrupt_points) || !Array.isArray(data.incomplete_publications) ||
      !Array.isArray(data.pending_dirs) || typeof data.bitrot_scrub_note !== 'string' ||
      !data.allocation || !safeInteger(data.allocation.unique_inodes)) throw new Error('Invalid status');
  const allocated = decimal(tree, raw, ['allocation', 'observed_bytes']);
  let latest = null, age = null;
  if (data.latest_point !== null) {
    const point = data.latest_point;
    if (!point || typeof point.run_id !== 'string' || (point.mode !== null && typeof point.mode !== 'string') ||
        !safeInteger(point.files) || !safeInteger(point.published_seq)) throw new Error('Invalid point');
    const iso = nsToIsoInstant(decimal(tree, raw, ['latest_point', 'inventory_ns']));
    if (!iso) throw new Error('Invalid timestamp');
    latest = Object.freeze({ run_id: point.run_id, mode: point.mode, files: point.files,
      point_logical_bytes: decimal(tree, raw, ['latest_point', 'bytes']),
      inventory_iso: iso, published_seq: point.published_seq });
    age = computeRpoAgeSeconds(nowMs, iso);
  }
  return Object.freeze({ verified_point_count: data.verified_point_count, latest_point: latest,
    rpo_age_seconds: age, corrupt_point_count: data.corrupt_points.length,
    incomplete_publication_count: data.incomplete_publications.length, pending_dir_count: data.pending_dirs.length,
    allocated_bytes: allocated, unique_inodes: data.allocation.unique_inodes, bitrot_scrub_note: data.bitrot_scrub_note });
}

function createBackupCameraObserver(deps = {}) {
  const { env, scheduleConfig, excludedRoots = [], notesDir, timelapseDir, repoRoot,
    installationTimezone, restoredInstallation, runtimeLifecycle, fs: fsImpl = fs, path: pathImpl = path,
    crypto: cryptoImpl = crypto, spawn, nowFn = Date.now, runCameraCliFn = runCameraCli,
    invokeCameraFn = invokeCameraWithVerifiedSource, getDynamicExcludedRoots = () => [], readMountInfoFn } = deps;
  const config = parseBackupCameraStatusConfig({ env, scheduleConfig, excludedRoots, notesDir, timelapseDir,
    repoRoot, installationTimezone, restoredInstallation, getDynamicExcludedRoots, fs: fsImpl, path: pathImpl });
  let lastSuccess = null, lastOutcome = null, activeFlight = null, retiringCleanup = Promise.resolve();
  runtimeLifecycle?.registerProducer?.('backup-health-camera', () => activeFlight?.controller.abort());
  function liveData(success) {
    const data = success.data;
    return Object.freeze({ ...data, rpo_age_seconds: data.latest_point
      ? computeRpoAgeSeconds(nowFn(), data.latest_point.inventory_iso) : null });
  }
  function previous() {
    return lastSuccess ? Object.freeze({ checked_at: lastSuccess.checked_at, ...liveData(lastSuccess) }) : null;
  }
  function getCachedStatus() {
    if (lastOutcome && !lastOutcome.ok) return Object.freeze({
      configured: config.configured, source: config.source, state: 'unavailable', code: lastOutcome.code,
      checked_at: lastOutcome.checked_at, inspection_scope: 'metadata_and_hardlink_usage_not_full_readback_scrub',
      counts_as_complete_recovery_point: false, observed: null, previous_observed: previous()
    });
    return Object.freeze({ configured: config.configured, source: config.source,
      state: lastSuccess ? (lastSuccess.attention ? 'attention' : 'ok') : config.state,
      code: config.code, checked_at: lastSuccess?.checked_at || null,
      inspection_scope: 'metadata_and_hardlink_usage_not_full_readback_scrub',
      counts_as_complete_recovery_point: false, observed: lastSuccess ? liveData(lastSuccess) : null, previous_observed: null });
  }
  function unavailable(error) {
    return Object.freeze({ ...getCachedStatus(), state: 'unavailable',
      code: normalizeErrorCode(error, 'BACKUP_CAMERA_STATUS_UNAVAILABLE'),
      checked_at: new Date(nowFn()).toISOString(), observed: null,
      previous_observed: previous() });
  }
  function waitForFlight(flight, signal) {
    flight.waiters++;
    return new Promise(resolve => {
      let finished = false;
      const finish = (value, cancelled = false) => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener('abort', abort);
        flight.waiters--;
        if (cancelled && flight.waiters === 0 && !flight.cancelled) {
          flight.cancelled = true;
          if (activeFlight === flight) activeFlight = null;
          retiringCleanup = flight.done;
          flight.controller.abort();
        }
        resolve(value);
      };
      const abort = () => finish(unavailable({ code: 'BACKUP_SCHEDULE_CANCELLED' }), true);
      if (signal?.aborted) abort();
      else {
        signal?.addEventListener('abort', abort, { once: true });
        flight.task.then(value => finish(value));
      }
    });
  }
  async function refreshStatus({ signal } = {}) {
    if (signal?.aborted) return unavailable({ code: 'BACKUP_SCHEDULE_CANCELLED' });
    if (!config.configured || config.state !== 'idle') return getCachedStatus();
    if (activeFlight && !activeFlight.cancelled) return waitForFlight(activeFlight, signal);
    const flight = { controller: new AbortController(), waiters: 0, cancelled: false, task: null, done: null };
    const cleanup = retiringCleanup;
    flight.task = (async () => {
      try {
        await cleanup;
        if (flight.controller.signal.aborted) throw Object.assign(new Error('Cancelled'), { code: 'BACKUP_SCHEDULE_CANCELLED' });
        const target = config.target;
        const effectiveExcluded = [...excludedRoots, notesDir, timelapseDir, repoRoot,
          ...dynamicRoots(getDynamicExcludedRoots)].filter(Boolean);
        if (overlaps(target.dest, effectiveExcluded, fsImpl, pathImpl)) {
          throw Object.assign(new Error('Path overlap'), { code: 'BACKUP_CAMERA_STATUS_PATH_OVERLAP' });
        }
        const before = captureDestPlacement(target.dest, fsImpl, pathImpl, readMountInfoFn);
        const schedule = { ...target, camera: { dest: target.dest, sourceMode: 'local' } };
        const output = await invokeCameraFn({ schedule, repoRoot,
          excludedRoots: effectiveExcluded.filter(root => root !== repoRoot),
          buildArgsFn: buildCameraStatusArgs, timeoutMs: PREFLIGHT_STATUS_TIMEOUT_MS,
          signal: flight.controller.signal, fs: fsImpl, path: pathImpl, crypto: cryptoImpl, spawn, runCameraCliFn });
        if (flight.controller.signal.aborted) throw Object.assign(new Error('Cancelled'), { code: 'BACKUP_SCHEDULE_CANCELLED' });
        let after;
        try { after = captureDestPlacement(target.dest, fsImpl, pathImpl, readMountInfoFn); }
        catch (_) { throw placementError('BACKUP_CAMERA_STATUS_PLACEMENT_CHANGED'); }
        if (!samePlacement(before, after) || overlaps(target.dest, effectiveExcluded, fsImpl, pathImpl)) {
          throw placementError('BACKUP_CAMERA_STATUS_PLACEMENT_CHANGED');
        }
        const nowMs = nowFn();
        const data = parseObservation(output.rawStdout, nowMs);
        lastSuccess = Object.freeze({ checked_at: new Date(nowMs).toISOString(),
          attention: data.corrupt_point_count > 0 || data.incomplete_publication_count > 0 || data.pending_dir_count > 0, data });
        lastOutcome = Object.freeze({ ok: true });
        return getCachedStatus();
      } catch (error) {
        const result = unavailable(error);
        if (!flight.cancelled) lastOutcome = Object.freeze({ ok: false, checked_at: result.checked_at, code: result.code });
        return result;
      }
    })();
    flight.done = flight.task.then(() => { if (activeFlight === flight) activeFlight = null; });
    activeFlight = flight;
    return waitForFlight(flight, signal);
  }
  return Object.freeze({ getCachedStatus, refreshStatus, getTargetDest: () => config.target?.dest || null,
    getTargetConfig: () => config.target || null });
}

module.exports = Object.freeze({ parseBackupCameraStatusConfig, createBackupCameraObserver });
