'use strict';
const { cameraFreshness, CAMERA_FRESHNESS_STATUSES } = require('../camera-freshness');
const { sensorEvidenceTime, probeClock } = require('../sensor-evidence-time');
const { terrariumSetupChecks } = require('../setup-checks');

const {
  cameraOwnersFromRegistry,
  cameraOwnershipConfiguration,
  terrariumHasCameraCapability
} = require('../camera-filename');

function createSetupService(deps) {
  const {
    fs,
    path,
    env,
    notesDir,
    timelapseDir,
    publicDir,
    registryFile,
    setupLiveSensorTimeoutMs,
    setupRetestWindowMs,
    setupCameraFreshMs,
    setupSensorFreshMs,
    setupRetestBuckets = new Map(),
    buildSetupChecks,
    loadRegistry,
    getRegistryTerrariums,
    isReferenceZone,
    smtpValidationCheck,
    findLatestImage,
    getTerrariumPaths,
    getSensorTerrariumParam,
    piClient,
    nowMs,
    dateFactory,
    readiness = deps.readiness || deps.restoredInstallationContext?.readiness || null,
    backupCutoff = deps.backupCutoff || readiness?.backupCutoff || null
  } = deps;

  // Strict: a corrupt or unreadable registry would otherwise yield zero terrariums, and Setup
  // Validation would render as though nothing is configured and nothing is wrong. Failing loudly
  // here is honest - nothing on that page can be trusted while the registry is unreadable - and the
  // route already converts it into a sanitized SETUP_CHECKS_FAILED response.
  function currentSetupSnapshot() {
    const registry = loadRegistry({ strict: true });
    const terrariums = getRegistryTerrariums(registry).filter(t => !isReferenceZone(t));
    return buildCurrentSetupSnapshot(terrariums, setupCapabilityEvidence(terrariums), false);
  }

  function buildCurrentSetupSnapshot(terrariums, capabilityEvidence, liveChecksPerformed = false) {
    const snapshot = buildSetupChecks({
      notesDir: notesDir,
      timelapseDir: timelapseDir,
      timelapseHostDir: env.TIMELAPSE_HOST_DIR || '',
      publicDir: publicDir,
      registryFileExists: fs.existsSync(registryFile),
      terrariums,
      capabilityEvidence,
      piApiUrl: env.PI_API_URL || '',
      smtpCheck: smtpValidationCheck(env)
    });
    if (liveChecksPerformed) {
      snapshot.source = 'live_setup_validation';
      snapshot.live_checks_performed = true;
    }
    if (readiness) {
      snapshot.readiness = readiness;
      snapshot.backup_cutoff = backupCutoff;
      snapshot.backupCutoff = backupCutoff;
    }
    return snapshot;
  }

  function ageMs(value, now = nowMs()) {
    const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
    return Number.isFinite(time) ? now - time : Infinity;
  }

  // Wording stays here; the determination is shared with the keeper-facing Reports status route so
  // the two surfaces cannot drift on what counts as stale (lib/camera-freshness.js).
  function cameraFreshnessEvidence(terrarium, now = nowMs()) {
    if (readiness?.historicalReadReady) {
      return {
        status: 'info',
        check_state: 'historical',
        summary: 'Restored installation: camera hardware is offline; historical frames are preserved up to backup cutoff.'
      };
    }
    let status;
    try {
      ({ status } = cameraFreshness({
        findLatestImage,
        fs,
        cameraPrefix: terrarium.camera_prefix,
        freshMs: setupCameraFreshMs,
        now
      }));
    } catch (err) {
      // The shared determination is strict so a status surface can tell an infrastructure fault
      // from an empty folder. Setup Validation must degrade to a PER-CAMERA warning rather than
      // either failing the whole onboarding snapshot or, worse, reporting a broken mount as a
      // routine "no frame found".
      return {
        status: 'warning',
        summary: `Camera is configured, but its frame storage could not be read (${err.code || 'error'}). Verify TIMELAPSE_DIR is mounted and readable.`
      };
    }
    if (status === CAMERA_FRESHNESS_STATUSES.MISSING) {
      return {
        status: 'warning',
        summary: 'Camera is configured, but no matching frame was found. Verify uploads land under the configured TIMELAPSE_DIR/YYYY/MM/DD/ root and the camera prefix matches.'
      };
    }
    if (status === CAMERA_FRESHNESS_STATUSES.FRESH) {
      return {
        status: 'ok',
        summary: 'Camera is configured and a matching frame was seen within the last 24 hours.'
      };
    }
    return {
      status: 'warning',
      summary: 'Camera is configured, but no matching frame was seen within the last 24 hours. Verify the camera schedule, upload folder, and camera prefix.'
    };
  }

  function latestSensorCacheTimestamp(terrariumId) {
    const sensorsDir = getTerrariumPaths(terrariumId).sensorsDir;
    if (!fs.existsSync(sensorsDir)) return null;
    const files = fs.readdirSync(sensorsDir)
      .filter(name => /^\d{4}-\d{2}-\d{2}-sensors\.jsonl$/.test(name))
      .sort((a, b) => b.localeCompare(a));
    for (const file of files) {
      const lines = fs.readFileSync(path.join(sensorsDir, file), 'utf8').split('\n').filter(Boolean);
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        try {
          const row = JSON.parse(lines[index]);
          if (row.timestamp && sensorEvidenceTime(row.timestamp, Infinity, setupSensorFreshMs).observed_at) return row.timestamp;
        } catch (_) {}
      }
    }
    return null;
  }

  function sensorFreshnessEvidence(terrarium, now = nowMs()) {
    if (readiness?.historicalReadReady) {
      return {
        status: 'info',
        check_state: 'historical',
        code: 'HISTORICAL_RESTORED',
        summary: 'Restored installation: sensor hardware is offline; historical sensor data is read-only up to backup cutoff.'
      };
    }
    const latest = latestSensorCacheTimestamp(terrarium.id);
    const time = sensorEvidenceTime(latest, now, setupSensorFreshMs);
    if (time.freshness === 'invalid') {
      return { status: 'warning', check_state: 'unavailable', code: 'PI_CACHE_TIMESTAMP_INVALID',
        summary: 'Sensors are configured, but the latest cached timestamp is invalid or in the future. Press Retest to contact the Pi sensor API.' };
    }
    if (time.freshness === 'fresh') {
      return {
        status: 'ok',
        check_state: 'fresh', code: 'PI_CACHE_FRESH',
        summary: 'Sensors are configured and a cached reading was seen within the last 30 minutes.'
      };
    }
    if (latest) {
      return {
        status: 'warning',
        check_state: 'stale', code: 'PI_CACHE_STALE',
        summary: 'Sensors are configured, but the latest cached reading is older than 30 minutes. Press Retest to contact the Pi sensor API.'
      };
    }
    if (!String(env.PI_API_URL || '').trim()) {
      return {
        status: 'warning',
        check_state: 'configuration_incomplete', code: 'PI_NOT_CONFIGURED',
        summary: 'Sensors are configured but PI_API_URL is not configured. Set PI_API_URL or disable sensors for this terrarium.'
      };
    }
    return {
      status: 'info',
      check_state: 'missing', code: 'PI_CACHE_MISSING',
      summary: 'Sensors are configured; no cached reading was found yet. Press Retest to contact the Pi sensor API.'
    };
  }

  function isPiApiConfigured() {
    return !!String(env.PI_API_URL || '').trim();
  }

  function hasLiveProbeReadings(payload) {
    if (payload?.contract_version === 'sensor-telemetry-v2') {
      return Array.isArray(payload.probe_series) && payload.probe_series.some(desc =>
        desc && typeof desc.series_id === 'string' && payload.readings && Object.hasOwn(payload.readings, desc.series_id) && payload.readings[desc.series_id] != null);
    }
    const probes = payload && typeof payload === 'object' ? payload.probes : null;
    if (Array.isArray(probes)) return probes.length > 0;
    return !!(probes && typeof probes === 'object' && Object.keys(probes).length);
  }

  function usableReading(reading) {
    return !!reading && typeof reading === 'object' && !Array.isArray(reading) &&
      ['temp_c', 'humidity_pct'].some(key => typeof reading[key] === 'number' && Number.isFinite(reading[key]));
  }

  function liveSensorFreshnessEvidenceFromPayload(payload, now = nowMs()) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { status: 'warning', check_state: 'unavailable', code: 'PI_LATEST_MALFORMED', summary: 'Pi sensor API responded, but its latest reading format could not be checked.' };
    }
    const v2 = payload.contract_version === 'sensor-telemetry-v2';
    if (v2 && (!Array.isArray(payload.probe_series) || !payload.readings || typeof payload.readings !== 'object' || Array.isArray(payload.readings))) {
      return { status: 'warning', check_state: 'unavailable', code: 'PI_LATEST_MALFORMED', summary: 'Pi sensor API responded, but its latest reading format could not be checked.' };
    }
    if (v2 && payload.probe_series.some(desc => !desc || typeof desc.series_id !== 'string' || !desc.series_id)) {
      return { status: 'warning', check_state: 'unavailable', code: 'PI_LATEST_MALFORMED', summary: 'Pi sensor API responded, but its latest probe descriptors could not be checked.' };
    }
    if (v2 && new Set(payload.probe_series.map(desc => desc.series_id)).size !== payload.probe_series.length) {
      return { status: 'warning', check_state: 'unavailable', code: 'PI_LATEST_MALFORMED', summary: 'Pi sensor API responded, but its latest probe descriptors are ambiguous.' };
    }
    if (payload.probes !== undefined && (payload.probes === null || typeof payload.probes !== 'object')) {
      return { status: 'warning', check_state: 'unavailable', code: 'PI_LATEST_MALFORMED', summary: 'Pi sensor API responded, but its latest probe format could not be checked.' };
    }
    if (!hasLiveProbeReadings(payload)) {
      return {
        status: 'warning',
        check_state: 'missing', code: 'PI_LATEST_PROBES_MISSING',
        summary: 'Pi sensor API responded, but no live probe readings were included.'
      };
    }
    const readings = v2 ? payload.probe_series.map(desc => Object.hasOwn(payload.readings, desc.series_id) ? payload.readings[desc.series_id] : null) : Object.values(payload.probes);
    if (!readings.some(usableReading)) {
      return { status: 'warning', check_state: 'unavailable', code: 'PI_LATEST_MALFORMED', summary: 'Pi sensor API responded, but no usable latest probe readings could be checked.' };
    }
    const clock = probeClock(payload, readings);
    const states = readings.map((reading, index) => {
      if (!usableReading(reading)) return 'unavailable';
      return sensorEvidenceTime(clock(reading, v2 ? payload.probe_series[index] : null), now, setupSensorFreshMs).freshness;
    });
    if (new Set(states).size > 1) {
      const evidence_counts = Object.fromEntries(['fresh', 'stale', 'unknown', 'invalid', 'unavailable'].map(state => [state, states.filter(value => value === state).length]));
      return { status: 'warning', check_state: 'partial', code: 'PI_LATEST_PARTIAL', evidence_counts,
        summary: `Live Pi probe evidence is partial: ${evidence_counts.fresh} usable readings within the last 30 minutes, ${evidence_counts.stale} stale, ${evidence_counts.unknown} missing timestamps, ${evidence_counts.invalid} invalid timestamps, and ${evidence_counts.unavailable} unavailable readings.` };
    }
    if (states[0] === 'unknown') {
      return { status: 'warning', check_state: 'missing', code: 'PI_LATEST_TIMESTAMP_MISSING', summary: 'Pi sensor API responded, but the latest probe readings did not include a valid timestamp.' };
    }
    if (states[0] === 'invalid') {
      return { status: 'warning', check_state: 'unavailable', code: 'PI_LATEST_TIMESTAMP_INVALID', summary: 'Pi sensor API responded with invalid or future latest probe timestamps.' };
    }
    if (states[0] === 'fresh') {
      return {
        status: 'ok',
        check_state: 'fresh', code: 'PI_LATEST_FRESH',
        summary: 'Sensors are configured and the live Pi latest reading was seen within the last 30 minutes.'
      };
    }
    return {
      status: 'warning',
      check_state: 'stale', code: 'PI_LATEST_STALE',
      summary: 'Sensors are configured, but the live Pi latest reading is older than 30 minutes.'
    };
  }

  async function liveSensorFreshnessEvidence(terrarium, now = nowMs()) {
    if (readiness?.historicalReadReady) {
      return {
        status: 'info',
        check_state: 'historical',
        code: 'HISTORICAL_RESTORED',
        summary: 'Restored installation: live sensor checks skipped; historical readings retained up to backup cutoff.'
      };
    }
    try {
      const data = await piClient.getJson(
        `/api/sensors/latest?terrarium=${encodeURIComponent(getSensorTerrariumParam(terrarium))}`,
        { timeoutMs: setupLiveSensorTimeoutMs }
      );
      return liveSensorFreshnessEvidenceFromPayload(data, now);
    } catch (error) {
      const code = error?.name === 'AbortError' ? 'PI_ABORTED' :
        ['PI_TIMEOUT', 'PI_BAD_STATUS', 'PI_BAD_JSON'].includes(error?.code) ? error.code : 'PI_CONNECT_FAILED';
      return {
        status: 'warning',
        check_state: 'unavailable',
        summary: 'Sensors are configured, but live Pi latest readings could not be checked. Press Retest to retry the latest reading check.',
        code
      };
    }
  }

  function setupCapabilityEvidence(terrariums = [], now = nowMs()) {
    const cameraConfiguration = cameraOwnershipConfiguration(cameraOwnersFromRegistry({
      terrariums
    }));
    return terrariums.reduce((acc, terrarium) => {
      const evidence = {};
      const ambiguousCameraOwner = cameraConfiguration.status === 'configuration_error' &&
        cameraConfiguration.ambiguousOwnerIds.includes(terrarium.id);
      if (terrarium.has_camera === true && !ambiguousCameraOwner) {
        evidence.camera = cameraFreshnessEvidence(terrarium, now);
      }
      if (terrarium.has_sensors === true) evidence.sensors = sensorFreshnessEvidence(terrarium, now);
      acc[terrarium.id] = evidence;
      return acc;
    }, {});
  }

  async function currentSetupValidationSnapshot() {
    const registry = loadRegistry({ strict: true });
    const terrariums = getRegistryTerrariums(registry).filter(t => !isReferenceZone(t));
    const evidence = setupCapabilityEvidence(terrariums);
    const sensorTerrariums = terrariums.filter(terrarium => terrarium.has_sensors === true);
    if (!isPiApiConfigured() || !sensorTerrariums.length) {
      return buildCurrentSetupSnapshot(terrariums, evidence, false);
    }
    const now = nowMs();
    await Promise.all(sensorTerrariums.map(async terrarium => {
      evidence[terrarium.id] = {
        ...(evidence[terrarium.id] ||
          /* istanbul ignore next: setupCapabilityEvidence initializes every sensor terrarium id before live refresh; this fallback is defensive. */
          {}),
        sensors: await liveSensorFreshnessEvidence(terrarium, now)
      };
    }));
    return buildCurrentSetupSnapshot(terrariums, evidence, true);
  }

  function setupRetestKey(checkId, terrariumId) {
    return `${String(checkId || '').trim()}:${String(terrariumId || 'global').trim()}`;
  }

  function setupRetestAllowed(checkId, terrariumId, now = nowMs()) {
    const key = setupRetestKey(checkId, terrariumId);
    const last = setupRetestBuckets.get(key);
    if (last && now - last < setupRetestWindowMs) {
      return { allowed: false, retryAfterMs: setupRetestWindowMs - (now - last) };
    }
    setupRetestBuckets.set(key, now);
    return { allowed: true, retryAfterMs: 0 };
  }

  function setupRetestResult(id, label, status, summary, extra = {}) {
    return {
      id,
      label,
      status,
      summary,
      checked_at: dateFactory().toISOString(),
      live_check_performed: true,
      ...extra
    };
  }

  function pathHasAccess(targetPath, mode) {
    try {
      fs.accessSync(targetPath, mode);
      return true;
    } catch (_) {
      return false;
    }
  }

  async function runSetupRetest(checkId, tPaths) {
    const terrarium = tPaths.terrarium;
    switch (checkId) {
      case 'storage-notes':
        return setupRetestResult(
          'storage-notes',
          'Notes storage',
          pathHasAccess(notesDir, fs.constants.W_OK) ? 'ok' : 'error',
          pathHasAccess(notesDir, fs.constants.W_OK) ? 'Notes storage is writable.' : 'Notes storage is missing or not writable.'
        );
      case 'storage-timelapse':
        return setupRetestResult(
          'storage-timelapse',
          'Camera frame storage',
          pathHasAccess(timelapseDir, fs.constants.R_OK) ? 'ok' : 'warning',
          pathHasAccess(timelapseDir, fs.constants.R_OK)
            ? 'Camera frame storage is readable at TIMELAPSE_DIR; uploads should use TIMELAPSE_DIR/YYYY/MM/DD/.'
            : 'Camera frame storage is missing or not readable. Verify Docker mounts TIMELAPSE_HOST_DIR to TIMELAPSE_DIR and the camera writes into that host folder.'
        );
      case 'storage-public':
        const generatedMediaDir = path.join(publicDir, 'timelapse');
        return setupRetestResult(
          'storage-public',
          'Generated media storage',
          pathHasAccess(generatedMediaDir, fs.constants.W_OK) ? 'ok' : 'warning',
          pathHasAccess(generatedMediaDir, fs.constants.W_OK) ? 'Generated media storage is writable.' : 'Generated media storage is missing or not writable.'
        );
      case 'camera':
        if (readiness?.historicalReadReady) {
          return setupRetestResult('camera', 'Camera connectivity', 'info', 'Camera hardware is not connected in restored installation; historical frames are preserved.');
        }
        if (!terrarium || !terrariumHasCameraCapability(terrarium)) {
          return setupRetestResult('camera', 'Camera connectivity', 'info', 'Camera capability is disabled; live camera check skipped.');
        }
        {
          // Strict: a corrupt or unreadable registry must not silently yield "no camera owners" and
          // fall through to a routine "No camera frame found", which would send a keeper looking at
          // the camera when the registry itself is the fault.
          let cameraConfiguration;
          try {
            cameraConfiguration = cameraOwnershipConfiguration(cameraOwnersFromRegistry(loadRegistry({ strict: true })));
          } catch (err) {
            return setupRetestResult('camera', 'Camera connectivity', 'warning',
              `The terrarium registry could not be read (${err.code || 'error'}), so camera frames cannot be attributed. Verify the registry file is present and valid.`);
          }
          if (cameraConfiguration.status === 'configuration_error' &&
              cameraConfiguration.ambiguousOwnerIds.includes(terrarium.id)) {
            return setupRetestResult(
              'camera',
              'Camera connectivity',
              'error',
              'Multiple camera-capable terrariums require a unique camera_prefix before frames can be assigned safely.',
              { code: cameraConfiguration.code, camera_status: cameraConfiguration }
            );
          }
        }
        // Strict, and consistent with the passive check above: an I/O fault must not be reported as
        // a routine "no camera frame found", which would send a keeper looking at the camera when
        // the storage itself is unreadable.
        try {
          return findLatestImage(terrarium.camera_prefix, { strict: true })
            ? setupRetestResult('camera', 'Camera connectivity', 'ok', 'Latest camera frame was found for this terrarium.')
            : setupRetestResult('camera', 'Camera connectivity', 'warning', 'No camera frame found for this terrarium. Verify uploads land under TIMELAPSE_DIR/YYYY/MM/DD/ and camera_prefix matches.');
        } catch (err) {
          return setupRetestResult('camera', 'Camera connectivity', 'warning',
            `Camera frame storage could not be read (${err.code || 'error'}). Verify TIMELAPSE_DIR is mounted and readable.`);
        }
      case 'sensors': {
        if (readiness?.historicalReadReady) {
          return setupRetestResult('sensors', 'Sensor connectivity status', 'info',
            'Sensor hardware is not connected in restored installation; historical sensor data is read-only.',
            { code: 'HISTORICAL_RESTORED', check_state: 'historical', live_check_performed: false });
        }
        // tPaths is the already-authorized scope; never resolve it again through a default.
        const target = !terrarium || isReferenceZone(terrarium) ? {} : terrarium;
        const live = target.has_sensors === true && isPiApiConfigured();
        const sensors = target.has_sensors === true
          ? (live ? await liveSensorFreshnessEvidence(target) : sensorFreshnessEvidence(target))
          : undefined;
        const [projected] = terrariumSetupChecks([target], {
          capabilityEvidence: { [target.id]: { sensors } }
        });
        const check = projected.capability_checks.find(item => item.id === 'sensors');
        return setupRetestResult('sensors', 'Sensor connectivity status', check.status, check.summary, {
          code: check.code, check_state: check.check_state, live_check_performed: live
        });
      }
      case 'smtp-email-recovery': {
        const smtp = smtpValidationCheck(env);
        return setupRetestResult(
          'smtp-email-recovery',
          'Email recovery SMTP',
          smtp.severity === 'ok' ? 'ok' : (smtp.severity === 'warning' ? 'warning' : 'info'),
          smtp.summary,
          { missing: smtp.missing || [] }
        );
      }
      default: {
        const err = new Error('Unknown setup validation check id.');
        err.status = 400;
        err.code = 'UNKNOWN_SETUP_CHECK';
        throw err;
      }
    }
  }

  return {
    currentSetupSnapshot,
    buildCurrentSetupSnapshot,
    ageMs,
    cameraFreshnessEvidence,
    latestSensorCacheTimestamp,
    sensorFreshnessEvidence,
    isPiApiConfigured,
    hasLiveProbeReadings,
    liveSensorFreshnessEvidenceFromPayload,
    liveSensorFreshnessEvidence,
    setupCapabilityEvidence,
    currentSetupValidationSnapshot,
    setupRetestBuckets,
    setupRetestKey,
    setupRetestAllowed,
    setupRetestResult,
    pathHasAccess,
    runSetupRetest
  };
}

module.exports = { createSetupService };
