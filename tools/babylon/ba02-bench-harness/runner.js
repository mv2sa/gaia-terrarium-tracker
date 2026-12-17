'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createShellyClient } = require('../../../lib/smart-plug-sync/shelly-client');
const { reconcileShelly, sameJob, validateDeviceJobs } = require('../../../lib/smart-plug-sync/shelly-reconcile');
const { createSmartPlugStore } = require('../../../lib/smart-plug-sync/state');
const { createSmartPlugAuditLog } = require('../../../lib/smart-plug-sync/audit-log');
const { createPlugHealthCache, safeOffConfiguration } = require('../../../lib/smart-plug-sync/telemetry');
const { createSmartPlugSyncService } = require('../../../lib/services/smart-plug-sync');
const { isValidIanaTimezone } = require('../../../lib/trend-window');
const { createRedactor } = require('./redaction');
const { isPrivateRfc1918Ipv4, defaultHttpRequest, createInstrumentedTransport } = require('./transport');
const {
  sessionOwnedTags,
  foreignJobsPreserved,
  verifiedBenchOff,
  makeCheckResult,
  runPreflightCheck,
  runScheduleSyncAndCutoverCheck,
  runOfflineAutonomyCheck,
  runColdBootFailClosedCheck,
  runOvernightAndDstCheck
} = require('./checks-core');
const {
  runManualOverrideLifecycleCheck,
  runTelemetryAndAuditRedactionCheck,
  runOfflineStopReconnectDisarmCheck,
  runNegativeWrongDeviceAndAuthCheck
} = require('./checks-runtime');
const {
  ensurePrivateOutputDir,
  buildQualificationReport,
  writeQualificationReports
} = require('./report');

const QUALIFICATION_CHECKS = Object.freeze([
  {
    number: 1,
    id: 'device-identity-preflight',
    title: 'Exact device identity and safety preflight',
    expected: 'S4PL-00116US Gen4, firmware captured, auth_en=true, initial_state=off, auto_on=false, auto_off=false, matching timezone, valid clock, zero enabled foreign jobs.'
  },
  {
    number: 2,
    id: 'schedule-sync-and-cutover',
    title: 'Single-cycle and multi-cycle schedule sync and edit cutover',
    expected: 'Single-cycle and multi-cycle schedules sync and read back cleanly; edit cutover disables old ON jobs and sets relay OFF before enabling new ON jobs; disabled foreign jobs preserved.'
  },
  {
    number: 3,
    id: 'gaia-offline-autonomy',
    title: 'Gaia-offline schedule autonomy checkpoint',
    expected: 'Plug retains and runs its verified device-resident schedule with Gaia silent (0 RPCs) and reads back intact on resume.'
  },
  {
    number: 4,
    id: 'cold-boot-clock-fail-closed',
    title: 'Cold-boot and unsynchronized clock fail-closed verification',
    expected: 'Power restoration leaves relay OFF (initial_state=off); unsynchronized clock (time=null) inhibits automation (status=pending, reason=clock-or-edge, 0 write RPCs).'
  },
  {
    number: 5,
    id: 'overnight-and-dst-transitions',
    title: 'Representable overnight and DST transition validation',
    expected: 'Overnight cycle spanning midnight syncs and reads back accurately; DST spring-forward non-existent and fall-back ambiguous clocks are refused while representable windows pass.'
  },
  {
    number: 6,
    id: 'manual-override-lifecycle',
    title: 'Bounded manual override toggle_after, expiry, physical shutoff, and cancel',
    expected: 'Override ON arms hardware toggle_after, cancels cleanly, expires back to OFF, and detects physical button shutoff (external-override-interrupted) without re-energizing.'
  },
  {
    number: 7,
    id: 'telemetry-and-audit-redaction',
    title: 'Electrical telemetry readback and audit log redaction',
    expected: 'Electrical metering (apower, voltage, temperature, errors=[]) reads back without faults; 0600 audit log and sanitized/local exports contain zero IP, MAC, device ID, or password leaks.'
  },
  {
    number: 8,
    id: 'offline-stop-reconnect-disarm',
    title: 'Offline-stop to reconnect verified disarm',
    expected: 'Stop requested while unreachable stays reserved (stop_pending); after reconnect, owned jobs are deleted, foreign jobs stay intact, and relay is confirmed OFF.'
  },
  {
    number: 9,
    id: 'negative-wrong-device-and-auth',
    title: 'Negative wrong-device and wrong-auth refusal',
    expected: 'Mismatched device identity, bad credentials, and optional wrong-device host fail closed with zero actuation RPCs and zero credential dispatch before identity verification.'
  }
]);

const SAFETY_CHECKLIST = Object.freeze([
  'Only an isolated indoor test lamp is plugged into the Shelly Plug US Gen4 (S4PL-00116US); no enclosure light, heater, mister, fogger, pump, fan, or external controller is connected.',
  'Whole-unit NRTL/regional listing label has been physically inspected and recorded via --regional-listing.',
  'Device is provisioned on an isolated private RFC1918 LAN with WAN traffic blocked.',
  'Shelly Local Auth is enabled (auth_en=true) and power restoration is configured OFF with auto_on=false and auto_off=false.',
  'Password is supplied strictly via SHELLY_BENCH_PASSWORD, --password-stdin, or hidden TTY prompt (never as a CLI flag).',
  'Physical BA-02 holds remain in effect until an Owner reviews the redacted lab evidence.'
]);

function waitAbortable(ms, abortSignal, sleepFn = null) {
  if (abortSignal?.aborted) {
    return Promise.reject(Object.assign(new Error('Operation aborted.'), { code: 'BA02_ABORTED' }));
  }
  if (sleepFn) return sleepFn(ms, abortSignal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Operation aborted.'), { code: 'BA02_ABORTED' }));
    };
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

function makeDefaultOperatorHooks({ skipManualCheckpoints = false, abortSignal = null, sleepFn = null } = {}) {
  const skipped = async () => ({ status: 'skipped', note: 'manual-checkpoint-skipped' });
  return {
    autonomyCheckpoint: skipManualCheckpoints ? skipped : skipped,
    coldBootCheckpoint: skipManualCheckpoints ? skipped : skipped,
    restoreClockCheckpoint: null,
    physicalShutoffCheckpoint: skipManualCheckpoints ? skipped : skipped,
    offlineCheckpoint: skipManualCheckpoints ? skipped : skipped,
    reconnectCheckpoint: skipManualCheckpoints ? skipped : skipped,
    waitForOverrideExpiry: async ({ expiresAtMs, durationSec, hardwareToggleAfterSec, timerStartedAt }) => {
      const targetMs = Number.isFinite(timerStartedAt) && Number.isInteger(hardwareToggleAfterSec)
        ? Math.max(expiresAtMs + 1000, (timerStartedAt + hardwareToggleAfterSec) * 1000 + 2000)
        : expiresAtMs + 1500;
      const remainingMs = Math.max(0, targetMs - Date.now());
      const boundedMs = Math.min(remainingMs, (durationSec + 5) * 1000);
      if (boundedMs > 0) await waitAbortable(boundedMs, abortSignal, sleepFn);
    }
  };
}

function buildDryRunPlan(options = {}) {
  const nowMs = options.nowMs || Date.now;
  const startedAtIso = new Date(nowMs()).toISOString();
  const redactor = createRedactor();
  if (options.host) redactor.addSensitive(options.host, 'ip');
  if (options.wrongDeviceHost) redactor.addSensitive(options.wrongDeviceHost, 'ip');
  if (options.outputDir) redactor.addSensitive(path.resolve(options.outputDir), 'path');

  const checks = QUALIFICATION_CHECKS.map(meta => ({
    id: meta.id,
    number: meta.number,
    title: meta.title,
    status: 'planned',
    expected: meta.expected,
    observed: 'Planned (dry-run; no device contacted).',
    durationMs: 0,
    details: {}
  }));

  const report = buildQualificationReport({
    mode: 'dry-run',
    regionalListing: options.regionalListing || 'not-recorded',
    timezone: options.timezone || 'device-reported',
    deviceInfo: null,
    checks,
    disarm: { attempted: false, status: 'not-needed', remainingOwnedJobs: null, relayVerifiedOff: null, reason: null },
    auditSummary: { auditEventCount: 0, canaryLeakCheckPassed: null },
    safetyChecklist: [...SAFETY_CHECKLIST],
    startedAtIso,
    completedAtIso: new Date(nowMs()).toISOString(),
    redactor
  });

  return { report, redactor };
}

function inspectSessionJobs(ctx, response, errors) {
  const baseline = ctx.state.foreignJobsBaseline || [];
  const jobs = response?.jobs;
  if (!Array.isArray(jobs)) throw new Error('inventory');
  if (!validateDeviceJobs(response) || !foreignJobsPreserved(jobs, baseline)) errors.push('inventory-unverified');
  return jobs.filter(job => {
    if (!job || baseline.some(item => item.id === job.id)) return false;
    const spec = ctx.state.createdJobs?.get(job.id);
    if (spec && typeof job.enable === 'boolean' && jobs.filter(item => item?.id === job.id).length === 1 &&
        sameJob(job, { ...spec, enable: job.enable })) return true;
    errors.push('ownership');
    return false;
  });
}

async function clearSessionJobs(ctx, outlet, errors) {
  const inspect = async () => inspectSessionJobs(ctx, await outlet.listJobs(), errors);
  const isOn = job => job.calls[0].params.on;
  try {
    for (const job of (await inspect()).filter(j => j.enable && isOn(j))) {
      try {
        if ((await inspect()).some(j => j.id === job.id && j.enable)) await outlet.updateJob(job.id, false);
      }
      catch (_) { errors.push('disable-on-failed'); }
    }
  } catch (_) { errors.push('inventory-unverified'); }
  try { await outlet.setOutput(false); }
  catch (_) { errors.push('set-off-failed'); }
  try {
    const jobs = await inspect();
    // Keep every OFF job if an ON may still run, including a delayed, unanswered write.
    for (const job of jobs.filter(isOn)) {
      try {
        if ((await inspect()).some(j => j.id === job.id)) await outlet.deleteJob(job.id);
      } catch (_) { errors.push('delete-on-failed'); }
    }
    for (const job of jobs.filter(j => !isOn(j))) {
      const current = await inspect();
      if (errors.length || current.some(isOn)) break;
      if (!safeOffConfiguration(await outlet.getConfig()) || !verifiedBenchOff(await outlet.getSwitch())) {
        errors.push('off-unverified');
        break;
      }
      const found = current.find(j => j.id === job.id);
      if (!found) throw new Error('ownership');
      if (found.enable) await outlet.updateJob(job.id, false);
      const verified = await inspect();
      if (errors.length || verified.some(isOn) || verified.find(j => j.id === job.id)?.enable !== false) break;
      await outlet.deleteJob(job.id);
    }
    const remaining = await inspect();
    return errors.includes('inventory-unverified') || errors.includes('ownership') ? null : remaining.length;
  } catch (_) {
    errors.push('inventory-unverified');
    return null;
  }
}

function cleanupBinding(ctx, errors) {
  if (ctx.state.unresolvedWrite) {
    errors.push('unknown-mutation');
    return null;
  }
  if (!ctx.state.bindingId && !ctx.state.mutated) return null;
  try {
    const { bindings } = ctx.store.read();
    const binding = bindings.find(b => b.id === ctx.state.bindingId);
    if (bindings.length !== 1 || !binding?.journal || binding.journal.deviceId !== ctx.state.deviceId) {
      errors.push('journal-missing');
    } else if (binding.journal.inFlight || binding.reason === 'unknown-mutation') {
      errors.push('unknown-mutation');
    } else return binding;
  } catch (_) { errors.push('journal-unreadable'); }
  return null;
}

async function performSafeDisarm(ctx) {
  ctx.state.disarming = true;
  const ownedTags = sessionOwnedTags(ctx);
  const hasOwnedState = ctx.state.mutated || ownedTags.size > 0 || Boolean(ctx.state.bindingId);
  if (!hasOwnedState) {
    return { attempted: false, status: 'not-needed', remainingOwnedJobs: 0, relayVerifiedOff: null, reason: null };
  }

  // 1. Prefer Gaia's own verified stop/disarm workflow when scratch state is readable.
  // Only invoke runOnce() if EVERY remaining binding is durably marked stopping=true so the worker
  // can never apply an ON override or enable schedules during shutdown cleanup.
  const stepErrors = ctx.state.inventoryFailure ? ['inventory-unverified'] : [];
  const binding = cleanupBinding(ctx, stepErrors);
  if (ctx.service && binding && !stepErrors.length) {
    try {
      if (!binding.stopping) {
        await ctx.service.stop(ctx.tPaths, { target: binding.target, bindingId: binding.id }, 'ba02-finally-disarm');
      }
      if (cleanupBinding(ctx, stepErrors)?.stopping) {
        const pass = await ctx.service.runOnce({ stopsOnly: true });
        if (pass.results?.some(r => r.id === binding.id && r.status === 'stopped')) {
          ctx.state.mutated = false;
          ctx.state.bindingId = null;
        }
      }
    } catch (_) { /* corrupted/unreadable scratch store must never bypass direct disarm */ }
    if (!stepErrors.length) cleanupBinding(ctx, stepErrors);
  }

  if (ctx.state.inventoryFailure) stepErrors.push('inventory-unverified');
  ctx.state.directCleanup = true;
  // 2. Directly read back the plug and remove any remaining owned gaia* jobs created in this run + confirm relay OFF.
  // Isolate every individual RPC failure so schedule-enumeration or status-read errors never skip setOutput(false).
  try {
    let outlet = null;
    try {
      outlet = await ctx.client.connect({
        address: ctx.host,
        password: ctx.password,
        ...(ctx.state.deviceId ? { deviceId: ctx.state.deviceId } : {})
      });
    } catch (connectErr) {
      if (ctx.state.deviceId && connectErr?.statusReadDeviceId === ctx.state.deviceId &&
          ctx.state.lastVerifiedOutlet?.deviceId === ctx.state.deviceId) {
        // Reuse the identity-bound outlet handle (whose rpc() still requires a fresh realm-matched
        // Digest challenge and src === deviceId) when authenticated Switch.GetStatus inside connect() fails.
        outlet = ctx.state.lastVerifiedOutlet;
      } else {
        throw connectErr;
      }
    }
    const remainingOwned = await clearSessionJobs(ctx, outlet, stepErrors);
    try {
      if (!safeOffConfiguration(await outlet.getConfig())) stepErrors.push('configuration');
    } catch (_) { stepErrors.push('configuration-unverified'); }

    let relayVerifiedOff = null;
    try {
      relayVerifiedOff = verifiedBenchOff(await outlet.getSwitch());
    } catch (err) {
      stepErrors.push(err?.code || 'switch-verify-failed');
    }

    if (ctx.service && ctx.state.plugId && remainingOwned === 0 && relayVerifiedOff === true) {
      try {
        if (ctx.store.read().bindings.length === 0) {
          await ctx.service.remove({ plugId: ctx.state.plugId }, ctx.issuer);
        }
      } catch (_) { /* scratch store will be deleted next */ }
    }

    const verified = !stepErrors.length && remainingOwned === 0 && relayVerifiedOff === true;
    return {
      attempted: true,
      status: verified ? 'verified-off' : 'failed',
      remainingOwnedJobs: remainingOwned,
      relayVerifiedOff,
      reason: verified ? null : (stepErrors[0] || 'disarm-verification-incomplete')
    };
  } catch (err) {
    return {
      attempted: true,
      status: 'failed',
      remainingOwnedJobs: null,
      relayVerifiedOff: null,
      reason: err?.code || stepErrors[0] || 'disarm-error'
    };
  }
}

function validateApplyOptions(options) {
  if (options.confirmIsolatedTestBulb !== true) {
    const err = new Error('Live bench execution requires explicit --confirm-isolated-test-bulb confirmation.');
    err.code = 'BA02_CONFIRMATION_REQUIRED';
    throw err;
  }
  if (!isPrivateRfc1918Ipv4(options.host)) {
    const err = new Error('Live bench execution requires an RFC1918 private IPv4 --host address (10.x, 172.16-31.x, or 192.168.x).');
    err.code = 'BA02_INVALID_HOST';
    throw err;
  }
  if (options.wrongDeviceHost !== undefined && options.wrongDeviceHost !== null) {
    if (!isPrivateRfc1918Ipv4(options.wrongDeviceHost) || options.wrongDeviceHost === options.host) {
      const err = new Error('--wrong-device-host must be a distinct RFC1918 private IPv4 address.');
      err.code = 'BA02_INVALID_HOST';
      throw err;
    }
  }
  if (typeof options.password !== 'string' || !options.password.length ||
      Buffer.byteLength(options.password) > 128 || /[\x00-\x1f\x7f]/.test(options.password)) {
    const err = new Error('Valid Shelly device password required via SHELLY_BENCH_PASSWORD, --password-stdin, or hidden TTY prompt.');
    err.code = 'BA02_PASSWORD_REQUIRED';
    throw err;
  }
  if (options.timezone !== undefined && options.timezone !== null && !isValidIanaTimezone(options.timezone)) {
    const err = new Error('Invalid IANA timezone supplied to --timezone.');
    err.code = 'BA02_INVALID_TIMEZONE';
    throw err;
  }
  if (!options.outputDir) {
    const err = new Error('Live bench execution requires --output-dir <path> (mode 0700) for redacted evidence reports.');
    err.code = 'BA02_OUTPUT_DIR_REQUIRED';
    throw err;
  }
}

async function runBenchQualification(rawOptions = {}) {
  const definedOptions = Object.fromEntries(
    Object.entries(rawOptions).filter(([, value]) => value !== undefined)
  );
  const options = {
    apply: false,
    confirmIsolatedTestBulb: false,
    host: null,
    wrongDeviceHost: null,
    password: '',
    timezone: null,
    regionalListing: 'not-recorded',
    outputDir: null,
    overrideDurationSec: 20,
    expiryDurationSec: 12,
    autonomyWindowSec: 0,
    skipManualCheckpoints: false,
    nowMs: Date.now,
    request: defaultHttpRequest,
    fsImpl: fs,
    scratchParent: os.tmpdir(),
    abortSignal: null,
    operator: null,
    ...definedOptions
  };

  if (options.apply !== true) {
    if (options.host && !isPrivateRfc1918Ipv4(options.host)) {
      const err = new Error('--host must be an RFC1918 private IPv4 address.');
      err.code = 'BA02_INVALID_HOST';
      throw err;
    }
    if (options.timezone && !isValidIanaTimezone(options.timezone)) {
      const err = new Error('Invalid IANA timezone supplied to --timezone.');
      err.code = 'BA02_INVALID_TIMEZONE';
      throw err;
    }
    const { report, redactor } = buildDryRunPlan(options);
    const files = options.outputDir
      ? writeQualificationReports({ fsImpl: options.fsImpl, outputDir: options.outputDir, report, redactor })
      : null;
    return { mode: 'dry-run', report, files };
  }

  validateApplyOptions(options);
  const resolvedOutputDir = ensurePrivateOutputDir(options.fsImpl, options.outputDir);
  const startedAtIso = new Date(options.nowMs()).toISOString();

  const scratchDir = options.fsImpl.mkdtempSync(path.join(options.scratchParent, 'gaia-ba02-scratch-'));
  options.fsImpl.chmodSync(scratchDir, 0o700);
  const benchEnclosureDir = path.join(scratchDir, 'ba02-bench');
  options.fsImpl.mkdirSync(benchEnclosureDir, { recursive: true, mode: 0o700 });
  const baselineJsonFile = path.join(benchEnclosureDir, 'enclosure_baseline.json');

  const redactor = createRedactor({
    initialSensitive: [
      { value: options.host, kind: 'ip' },
      { value: options.password, kind: 'password' },
      { value: scratchDir, kind: 'path' },
      { value: resolvedOutputDir, kind: 'path' },
      ...(options.wrongDeviceHost ? [{ value: options.wrongDeviceHost, kind: 'ip' }] : [])
    ],
    pathReplacements: { notesDir: scratchDir }
  });

  const transport = createInstrumentedTransport({ baseRequest: options.request, redactor });
  const rawClient = createShellyClient({
    allowedHosts: [options.host],
    request: transport.request,
    nowMs: options.nowMs
  });
  const aborted = () => Boolean(options.abortSignal?.aborted);
  function wrapOutletForAbort(outlet) {
    const canDispatchWrite = () => ctx.state.disarming || !aborted();
    const write = async (beforeSend, send) => {
      let dispatched = false;
      try {
        return await send(async () => {
          if (!canDispatchWrite() || (beforeSend && await beforeSend() !== true)) return false;
          dispatched = canDispatchWrite();
          return dispatched;
        });
      } catch (error) {
        if (dispatched && error?.code !== 'aborted') ctx.state.unresolvedWrite = true;
        throw error;
      }
    };
    return Object.freeze({
      ...outlet,
      listJobs: async () => {
        const response = await outlet.listJobs();
        // Guard all service passes, including the intermediate Stop/rebind
        // and reconnect checks. Only direct cleanup can handle partial ownership.
        if (ctx.state.mutated && !ctx.state.directCleanup) {
          const errors = [];
          inspectSessionJobs(ctx, response, errors);
          if (errors.length) {
            ctx.state.inventoryFailure = true;
            throw new Error('inventory');
          }
        }
        return response;
      },
      createJob: async (job, beforeSend) => {
        const result = await write(beforeSend, guard => outlet.createJob(job, guard));
        const { on, tag } = job.calls[0].params;
        ctx.state.createdJobs.set(result.id, { id: result.id, timespec: job.timespec, on, tag });
        return result;
      },
      updateJob: (jobId, enable, beforeSend) => write(beforeSend, guard => outlet.updateJob(jobId, enable, guard)),
      deleteJob: (jobId, beforeSend) => write(beforeSend, guard => outlet.deleteJob(jobId, guard)),
      setOutput: (on, beforeSend, opts) => write(beforeSend, guard => outlet.setOutput(on, guard, opts))
    });
  }
  const client = Object.freeze({
    connect: async args => {
      const boundArgs = args?.address === options.host && args?.deviceId === undefined && ctx.state.deviceId
        ? { ...args, deviceId: ctx.state.deviceId }
        : args;
      const outlet = wrapOutletForAbort(await rawClient.connect(boundArgs));
      if (boundArgs?.address === options.host && outlet?.deviceId &&
          (!ctx.state.deviceId || outlet.deviceId === ctx.state.deviceId)) {
        ctx.state.lastVerifiedOutlet = outlet;
      }
      return outlet;
    }
  });

  const operatorHooks = {
    ...makeDefaultOperatorHooks({
      skipManualCheckpoints: options.skipManualCheckpoints,
      abortSignal: options.abortSignal
    }),
    ...(options.operator || {})
  };

  let currentBaseline = null;
  const ctx = {
    host: options.host,
    wrongDeviceHost: options.wrongDeviceHost,
    password: options.password,
    expectedTimezone: options.timezone,
    timezone: options.timezone,
    nowMs: options.nowMs,
    isAborted: aborted,
    baseRequest: options.request,
    transport,
    client,
    redactor,
    scratchDir,
    service: null,
    store: null,
    auditStore: null,
    telemetryCache: null,
    tPaths: {
      terrariumId: 'ba02-bench',
      baselineJsonFile,
      demo: false,
      terrarium: { id: 'ba02-bench', role: 'bench' }
    },
    issuer: {
      userId: 'ba02-operator',
      isLive: () => ctx.state.disarming || !aborted(),
      run: fn => fn()
    },
    writeBaseline(baseline) {
      currentBaseline = baseline;
      options.fsImpl.writeFileSync(baselineJsonFile, JSON.stringify(baseline), { mode: 0o600 });
      return baseline;
    },
    initService(resolvedTimezone) {
      ctx.store = createSmartPlugStore({ fs: options.fsImpl, path, notesDir: scratchDir });
      ctx.auditStore = createSmartPlugAuditLog({ fs: options.fsImpl, path, notesDir: scratchDir, nowMs: options.nowMs });
      ctx.telemetryCache = createPlugHealthCache({ nowMs: options.nowMs });
      ctx.service = createSmartPlugSyncService({
        fs: options.fsImpl,
        path,
        notesDir: scratchDir,
        timezone: resolvedTimezone,
        available: true,
        hostMode: 'allowlist',
        featureEnabled: () => true,
        hardwareCardsEnabled: () => true,
        canRun: () => ctx.state.disarming || !aborted(),
        connect: ctx.client.connect,
        reconcile: reconcileShelly,
        store: ctx.store,
        auditLog: ctx.auditStore,
        telemetryCache: ctx.telemetryCache,
        readBaseline: terrariumId => {
          if (terrariumId !== 'ba02-bench' || !currentBaseline) throw new Error('baseline-unavailable');
          return currentBaseline;
        },
        nowMs: options.nowMs
      });
    },
    operator: operatorHooks,
    options: {
      overrideDurationSec: options.overrideDurationSec,
      expiryDurationSec: options.expiryDurationSec,
      autonomyWindowSec: options.autonomyWindowSec,
      skipManualCheckpoints: options.skipManualCheckpoints
    },
    state: {
      deviceId: null,
      deviceInfo: null,
      lastVerifiedOutlet: null,
      foreignJobsBaseline: [],
      plugId: null,
      bindingId: null,
      schedules: null,
      createdJobs: new Map(),
      mutated: false,
      unresolvedWrite: false,
      disarming: false,
      auditSummary: null
    }
  };

  const checks = [];
  let disarm = { attempted: false, status: 'not-needed', remainingOwnedJobs: null, relayVerifiedOff: null, reason: null };
  let scratchCleanup = { status: 'cleaned', reason: null };

  const checkRunners = [
    runPreflightCheck,
    runScheduleSyncAndCutoverCheck,
    runOfflineAutonomyCheck,
    runColdBootFailClosedCheck,
    runOvernightAndDstCheck,
    runManualOverrideLifecycleCheck,
    runTelemetryAndAuditRedactionCheck,
    runOfflineStopReconnectDisarmCheck,
    runNegativeWrongDeviceAndAuthCheck
  ];

  async function executeCheckSafely(runnerFn, meta) {
    const startedMs = options.nowMs();
    try {
      return await runnerFn(ctx, meta);
    } catch (err) {
      const code = typeof err?.code === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(err.code) ? err.code : 'unexpected-error';
      return makeCheckResult(
        meta,
        'fail',
        `Check failed with unexpected sanitized error "${code}".`,
        startedMs,
        options.nowMs,
        { errorCode: code }
      );
    }
  }

  try {
    const preflightResult = await executeCheckSafely(checkRunners[0], QUALIFICATION_CHECKS[0]);
    checks.push(preflightResult);

    if (preflightResult.status !== 'pass') {
      for (let i = 1; i <= 7; i++) {
        checks.push(makeCheckResult(
          QUALIFICATION_CHECKS[i],
          'skipped',
          'Skipped because Check 1 preflight failed closed (zero actuation performed).',
          options.nowMs(),
          options.nowMs
        ));
      }
      if (!aborted()) {
        checks.push(await executeCheckSafely(checkRunners[8], QUALIFICATION_CHECKS[8]));
      }
    } else {
      let scheduleEstablished = false;
      for (let i = 1; i < checkRunners.length; i++) {
        if (aborted()) {
          checks.push(makeCheckResult(
            QUALIFICATION_CHECKS[i],
            'skipped',
            'Skipped because operator aborted the qualification run.',
            options.nowMs(),
            options.nowMs
          ));
          continue;
        }
        if (i >= 2 && !scheduleEstablished) {
          checks.push(makeCheckResult(
            QUALIFICATION_CHECKS[i],
            'skipped',
            'Skipped because an earlier safety prerequisite failed.',
            options.nowMs(),
            options.nowMs
          ));
          continue;
        }
        const res = await executeCheckSafely(checkRunners[i], QUALIFICATION_CHECKS[i]);
        checks.push(res);
        if (i === 1 && res.status === 'pass') scheduleEstablished = true;
        if (res.status === 'fail') scheduleEstablished = false;
      }
    }
  } finally {
    try {
      disarm = await performSafeDisarm(ctx);
    } finally {
      ctx.password = '';
      options.password = '';
      try {
        options.fsImpl.rmSync(scratchDir, { recursive: true, force: true });
        if (options.fsImpl.existsSync(scratchDir)) {
          scratchCleanup = { status: 'failed', reason: 'scratch-still-present' };
        }
      } catch (cleanupErr) {
        // Attempt direct unlink of the protected credential store before reporting failure.
        try {
          const credFile = path.join(scratchDir, 'auth', 'smart-plug-sync.json');
          if (options.fsImpl.existsSync(credFile)) options.fsImpl.unlinkSync(credFile);
        } catch (_) { /* surfaced below via scratchCleanup */ }
        scratchCleanup = {
          status: 'failed',
          reason: typeof cleanupErr?.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(cleanupErr.code)
            ? cleanupErr.code
            : 'cleanup-error'
        };
      }
    }
  }

  // Never wait for an operator with a relay hazard or credentials left to clean up.
  if (ctx.state.restoreClockPending) {
    let restored = false;
    if (disarm.status === 'verified-off' && !aborted()) {
      try {
        const reply = await ctx.operator.restoreClockCheckpoint?.({ afterDisarm: true });
        restored = reply?.status === 'confirmed';
      } catch (_) { /* Keep the explicit recovery instruction in the report. */ }
    }
    checks[3].details.clockRestoration = restored ? 'operator-confirmed' : 'required-after-isolation';
  }

  const report = buildQualificationReport({
    mode: 'bench-apply',
    regionalListing: options.regionalListing,
    timezone: ctx.timezone,
    deviceInfo: ctx.state.deviceInfo,
    checks,
    disarm,
    scratchCleanup,
    auditSummary: ctx.state.auditSummary || { auditEventCount: 0, canaryLeakCheckPassed: null },
    startedAtIso,
    completedAtIso: new Date(options.nowMs()).toISOString(),
    redactor
  });

  let files;
  try {
    files = writeQualificationReports({
      fsImpl: options.fsImpl,
      outputDir: resolvedOutputDir,
      report,
      redactor
    });
  } catch (err) {
    if (err && typeof err === 'object') {
      err.disarm = disarm;
      err.scratchCleanup = scratchCleanup;
      err.report = report;
    }
    throw err;
  }

  return { mode: 'bench-apply', report, files };
}

module.exports = {
  QUALIFICATION_CHECKS,
  SAFETY_CHECKLIST,
  buildDryRunPlan,
  performSafeDisarm,
  runBenchQualification
};
