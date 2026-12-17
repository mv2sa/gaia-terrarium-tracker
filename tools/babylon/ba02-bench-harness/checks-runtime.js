'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createShellyClient } = require('../../../lib/smart-plug-sync/shelly-client');
const { POWER_WHILE_OFF_THRESHOLD_W, electricalFault, safeOffConfiguration } = require('../../../lib/smart-plug-sync/telemetry');
const { matchesOwnedActiveTimer } = require('../../../lib/smart-plug-sync/shelly-reconcile');
const { AUDIT_LOG_FILE } = require('../../../lib/smart-plug-sync/audit-log');
const { createInstrumentedTransport } = require('./transport');
const {
  WRITE_METHODS,
  foreignJobsPreserved,
  verifiedBenchOff,
  sessionOwnedJobs,
  makeCheckResult
} = require('./checks-core');

async function verifyArmedOverrideOn(ctx, traceMark, expectedMinTimerSec = 1) {
  const outlet = await ctx.client.connect({ address: ctx.host, password: ctx.password, deviceId: ctx.state.deviceId });
  const sw = await outlet.getSwitch();
  const trace = ctx.transport.getTraceSince(traceMark);
  const switchSetWithTimer = trace.find(
    entry => entry.method === 'Switch.Set' && entry.status === 200 &&
      entry.paramsSummary?.on === true && Number.isInteger(entry.paramsSummary?.toggle_after)
  );
  const binding = ctx.store.read().bindings.find(b => b.id === ctx.state.bindingId);
  const timer = binding?.journal?.activeOverride;
  const ok = sw.output === true && !electricalFault(sw) && binding?.override?.state === 'active' &&
    timer?.overrideId === binding.override.id && matchesOwnedActiveTimer(sw, timer) &&
    Number.isInteger(sw.timer_duration) &&
    sw.timer_duration >= expectedMinTimerSec &&
    Number.isFinite(sw.timer_started_at) &&
    sw.timer_started_at > 0 &&
    Boolean(switchSetWithTimer) &&
    switchSetWithTimer.paramsSummary.toggle_after === sw.timer_duration;
  return { ok, sw, toggleAfterSent: switchSetWithTimer?.paramsSummary?.toggle_after ?? null };
}

async function runManualOverrideLifecycleCheck(ctx, meta) {
  const startedMs = ctx.nowMs();
  const { overrideDurationSec, expiryDurationSec } = ctx.options;
  const subchecks = {};
  const failed = reason => makeCheckResult(meta, 'fail', reason, startedMs, ctx.nowMs, { subchecks });

  try {
    // 6a. Override ON + hardware toggle_after readback + explicit Cancel.
    const cancelMark = ctx.transport.markTrace();
    const startedCancel = await ctx.service.startOverride(ctx.tPaths, {
      target: 'ventilation',
      bindingId: ctx.state.bindingId,
      output: true,
      durationSec: overrideDurationSec
    }, ctx.issuer);
    const cancelOverrideId = startedCancel.bindings[0]?.override?.id;
    const applyCancelRes = await ctx.service.runOnce();
    const armedCancel = await verifyArmedOverrideOn(ctx, cancelMark);
    if (applyCancelRes.results?.[0]?.status !== 'synced' || !armedCancel.ok) return failed('Cancel test ON was not verified.');

    await ctx.service.cancelOverride(ctx.tPaths, {
      target: 'ventilation',
      bindingId: ctx.state.bindingId,
      overrideId: cancelOverrideId
    }, ctx.issuer);
    const afterCancelRes = await ctx.service.runOnce();
    const outletAfterCancel = await ctx.client.connect({ address: ctx.host, password: ctx.password, deviceId: ctx.state.deviceId });
    const swAfterCancel = await outletAfterCancel.getSwitch();
    subchecks.cancel = {
      ok: applyCancelRes.results?.[0]?.status === 'synced' &&
        armedCancel.ok &&
        afterCancelRes.results?.[0]?.status === 'synced' &&
        afterCancelRes.results?.[0]?.output === false &&
        verifiedBenchOff(swAfterCancel),
      toggleAfterSent: armedCancel.toggleAfterSent,
      relayAfterCancel: swAfterCancel.output
    };

    if (!subchecks.cancel.ok) return failed('Cancel did not verify safe OFF.');
    if (ctx.isAborted?.()) {
      return makeCheckResult(meta, 'fail', 'Manual override check aborted by operator.', startedMs, ctx.nowMs, { aborted: true, subchecks });
    }

    // 6b. Override ON + natural timer expiry.
    const expiryMark = ctx.transport.markTrace();
    const startedExpiry = await ctx.service.startOverride(ctx.tPaths, {
      target: 'ventilation',
      bindingId: ctx.state.bindingId,
      output: true,
      durationSec: expiryDurationSec
    }, ctx.issuer);
    const expiryOverride = startedExpiry.bindings[0]?.override;
    const applyExpiryRes = await ctx.service.runOnce();
    const armedExpiry = await verifyArmedOverrideOn(ctx, expiryMark);
    if (applyExpiryRes.results?.[0]?.status !== 'synced' || !armedExpiry.ok) return failed('Expiry test ON was not verified.');

    await ctx.operator.waitForOverrideExpiry({
      expiresAtMs: expiryOverride.expiresAtMs,
      durationSec: expiryDurationSec,
      hardwareToggleAfterSec: armedExpiry.toggleAfterSent,
      timerStartedAt: armedExpiry.sw.timer_started_at
    });
    // Read relay state directly BEFORE reconciliation to prove the plug's hardware toggle_after
    // actually turned the relay OFF rather than relying on Gaia's software_deadline fallback.
    const outletBeforeReconcile = await ctx.client.connect({ address: ctx.host, password: ctx.password, deviceId: ctx.state.deviceId });
    const swBeforeReconcile = await outletBeforeReconcile.getSwitch();
    const naturalTimerSource = swBeforeReconcile.source == null ||
      ['timer', 'toggle_after'].includes(swBeforeReconcile.source);
    const naturalHardwareExpiryObserved = swBeforeReconcile.output === false &&
      swBeforeReconcile.timer_duration == null &&
      swBeforeReconcile.timer_started_at == null &&
      naturalTimerSource;

    if (!naturalHardwareExpiryObserved || electricalFault(swBeforeReconcile)) return failed('Hardware timer expiry was not verified.');
    const afterExpiryRes = await ctx.service.runOnce();
    const outletAfterExpiry = await ctx.client.connect({ address: ctx.host, password: ctx.password, deviceId: ctx.state.deviceId });
    const swAfterExpiry = await outletAfterExpiry.getSwitch();
    const expiryAudit = (await ctx.service.readAuditLog({ limit: 50 })).events.find(
      evt => evt.event === 'override_expired' && evt.details?.overrideId === expiryOverride.id
    );
    subchecks.expiry = {
      ok: applyExpiryRes.results?.[0]?.status === 'synced' &&
        armedExpiry.ok &&
        naturalHardwareExpiryObserved &&
        afterExpiryRes.results?.[0]?.status === 'synced' &&
        afterExpiryRes.results?.[0]?.output === false &&
        swAfterExpiry.output === false &&
        swAfterExpiry.timer_duration == null &&
        expiryAudit?.details?.expiredCause === 'device_timer_completed',
      toggleAfterSent: armedExpiry.toggleAfterSent,
      naturalHardwareExpiryObserved,
      relayBeforeReconcile: swBeforeReconcile.output,
      sourceBeforeReconcile: swBeforeReconcile.source ?? null,
      expiredCause: expiryAudit?.details?.expiredCause || null,
      relayAfterExpiry: swAfterExpiry.output
    };

    if (!subchecks.expiry.ok || !verifiedBenchOff(swAfterExpiry)) return failed('Expiry did not verify safe OFF.');
    if (ctx.isAborted?.()) {
      return makeCheckResult(meta, 'fail', 'Manual override check aborted by operator.', startedMs, ctx.nowMs, { aborted: true, subchecks });
    }

    // 6c. Physical button shutoff detection during active Override ON.
    const shutoffMark = ctx.transport.markTrace();
    const requestedAt = ctx.nowMs();
    const startedShutoff = await ctx.service.startOverride(ctx.tPaths, {
      target: 'ventilation',
      bindingId: ctx.state.bindingId,
      output: true,
      durationSec: overrideDurationSec
    }, ctx.issuer);
    const shutoffOverrideId = startedShutoff.bindings[0]?.override?.id;
    const applyShutoffRes = await ctx.service.runOnce();
    const armedShutoff = await verifyArmedOverrideOn(ctx, shutoffMark);

    const safeUntil = Math.min(requestedAt, armedShutoff.sw.timer_started_at * 1000) + armedShutoff.toggleAfterSent * 1000 - 2000;
    const remaining = Math.floor((safeUntil - ctx.nowMs()) / 1000);
    if (applyShutoffRes.results?.[0]?.status !== 'synced' || !armedShutoff.ok || remaining < 3 || ctx.isAborted?.()) {
      return failed('No verified ON window for physical shutoff.');
    }
    const checkpoint = await ctx.operator.physicalShutoffCheckpoint({ overrideDurationSec: remaining });
    if (ctx.nowMs() >= safeUntil) return failed('Physical shutoff window expired.');
    if (checkpoint?.status === 'skipped') {
      await ctx.service.cancelOverride(ctx.tPaths, {
        target: 'ventilation',
        bindingId: ctx.state.bindingId,
        overrideId: shutoffOverrideId
      }, ctx.issuer);
      const cancelled = await ctx.service.runOnce();
      if (cancelled.results?.[0]?.status !== 'synced' || cancelled.results[0].output !== false) return failed('Skip did not verify OFF.');
      subchecks.physicalShutoff = { ok: false, skipped: true };
      const autoOk = subchecks.cancel.ok && subchecks.expiry.ok;
      return makeCheckResult(
        meta,
        autoOk ? 'skipped' : 'fail',
        autoOk
          ? 'Override ON toggle_after cancel and expiry verified; manual physical-button shutoff checkpoint was skipped.'
          : 'Automated override cancel or expiry subcheck failed (physical shutoff skipped).',
        startedMs,
        ctx.nowMs,
        { subchecks }
      );
    }

    if (checkpoint?.status !== 'confirmed') {
      subchecks.physicalShutoff = { ok: false, operatorStatus: checkpoint?.status || 'failed' };
      return makeCheckResult(
        meta,
        'fail',
        'Operator reported physical shutoff checkpoint failed.',
        startedMs,
        ctx.nowMs,
        { subchecks }
      );
    }

    const detectRes = await ctx.service.runOnce();
    const interrupted = result => result.results?.[0]?.status === 'attention' &&
      result.results[0].reason === 'external-override-interrupted';
    if (!interrupted(detectRes)) return failed('Physical shutoff was not detected.');
    const repeatRes = await ctx.service.runOnce();
    const outletAfterShutoff = await ctx.client.connect({ address: ctx.host, password: ctx.password, deviceId: ctx.state.deviceId });
    const swAfterShutoff = await outletAfterShutoff.getSwitch();
    const shutoffEvents = (await ctx.service.readAuditLog({ limit: 50 })).events;
    const anomalyLogged = shutoffEvents.some(
      evt => evt.event === 'relay_anomaly_detected' && evt.reason === 'external-override-interrupted'
    );
    const cancelLogged = shutoffEvents.some(
      evt => evt.event === 'override_cancelled' && evt.reason === 'external-override-interrupted'
    );

    // Clear the paused interruption fence via verified Stop sync, then re-bind cleanly for Checks 7-8.
    if (!interrupted(repeatRes) || !verifiedBenchOff(swAfterShutoff) || !anomalyLogged || !cancelLogged) {
      return failed('Physical OFF or interruption evidence failed verification.');
    }
    await ctx.service.stop(ctx.tPaths, { target: 'ventilation', bindingId: ctx.state.bindingId }, 'ba02-operator');
    const disarmAfterShutoff = await ctx.service.runOnce();
    if (disarmAfterShutoff.results?.[0]?.status !== 'stopped') return failed('Stop after interruption was not verified.');
    ctx.state.bindingId = null;
    ctx.state.mutated = false;
    const rebound = await ctx.service.bind(ctx.tPaths, {
      target: 'ventilation',
      plugId: ctx.state.plugId,
      bulbOnly: true,
      expectedSchedule: { intervals: ctx.state.schedules.multiCycleEdit.intervals, timezone: ctx.timezone }
    }, ctx.issuer);
    ctx.state.bindingId = rebound.bindings[0]?.id;
    ctx.state.mutated = true;
    const rebindRes = await ctx.service.runOnce();

    subchecks.physicalShutoff = {
      ok: applyShutoffRes.results?.[0]?.status === 'synced' &&
        armedShutoff.ok &&
        detectRes.results?.[0]?.status === 'attention' &&
        detectRes.results?.[0]?.reason === 'external-override-interrupted' &&
        repeatRes.results?.[0]?.status === 'attention' &&
        repeatRes.results?.[0]?.reason === 'external-override-interrupted' &&
        swAfterShutoff.output === false &&
        anomalyLogged &&
        cancelLogged &&
        disarmAfterShutoff.results?.[0]?.status === 'stopped' &&
        rebindRes.results?.[0]?.status === 'synced',
      detectedStatus: detectRes.results?.[0]?.status || null,
      detectedReason: detectRes.results?.[0]?.reason || null,
      relayRemainedOff: swAfterShutoff.output === false,
      anomalyLogged,
      cancelLogged,
      verifiedDisarmAfterInterruption: disarmAfterShutoff.results?.[0]?.status === 'stopped'
    };

    const allOk = subchecks.cancel.ok && subchecks.expiry.ok && subchecks.physicalShutoff.ok;
    return makeCheckResult(
      meta,
      allOk ? 'pass' : 'fail',
      allOk
        ? `Verified bounded Override ON toggle_after (${subchecks.cancel.toggleAfterSent}s cancel, ${subchecks.expiry.toggleAfterSent}s expiry via ${subchecks.expiry.expiredCause}), physical-button shutoff fence (external-override-interrupted, relay stayed OFF), and verified disarm.`
        : `Manual override lifecycle failed (cancel=${subchecks.cancel.ok}, expiry=${subchecks.expiry.ok}, physicalShutoff=${subchecks.physicalShutoff.ok}).`,
      startedMs,
      ctx.nowMs,
      { subchecks }
    );
  } catch (err) {
    return makeCheckResult(
      meta,
      'fail',
      `Manual override check failed with sanitized code "${err?.code || 'error'}".`,
      startedMs,
      ctx.nowMs,
      { errorCode: err?.code || 'error', subchecks }
    );
  }
}

function findAuditNdjsonLeaks(redactor, ndjsonText) {
  const leaks = [];
  for (const line of String(ndjsonText || '').split('\n')) {
    if (!line.trim()) continue;
    try {
      leaks.push(...redactor.findSensitiveLeaksInValue(JSON.parse(line)));
    } catch (_) {
      leaks.push(...redactor.findSensitiveLeaks(line));
    }
  }
  return [...new Set(leaks)];
}

async function runTelemetryAndAuditRedactionCheck(ctx, meta) {
  const startedMs = ctx.nowMs();
  try {
    const probed = await ctx.service.probePlug({ plugId: ctx.state.plugId }, ctx.issuer);
    const plugView = probed.plugs.find(p => p.id === ctx.state.plugId);
    const health = plugView?.health;
    const telemetry = plugView?.telemetry;

    const telemetryFailures = [];
    if (!health || health.reachability !== 'reachable' || !Number.isFinite(health.lastSeenMs)) {
      telemetryFailures.push('plug-not-reachable');
    }
    if (!telemetry || typeof telemetry.output !== 'boolean' || !Array.isArray(telemetry.errors)) {
      telemetryFailures.push('telemetry-missing');
    } else {
      if (!Number.isFinite(telemetry.apowerW)) telemetryFailures.push('missing-telemetry:apower');
      if (!Number.isFinite(telemetry.voltageV)) telemetryFailures.push('missing-telemetry:voltage');
      if (!Number.isFinite(telemetry.internalTempC)) telemetryFailures.push('missing-telemetry:temperature');
      if (telemetry.errors.length > 0) telemetryFailures.push(`electrical-faults:${telemetry.errors.join(',')}`);
      if (telemetry.output === false && telemetry.apowerW !== null && telemetry.apowerW > POWER_WHILE_OFF_THRESHOLD_W) {
        telemetryFailures.push(`power-while-off:${telemetry.apowerW}W`);
      }
    }

    const auditQuery = await ctx.service.readAuditLog({ limit: 200 });
    const sanitizedExport = await ctx.service.exportAuditLog({ mode: 'sanitized' });
    const localExport = await ctx.service.exportAuditLog({ mode: 'local' });

    const auditFilePath = path.join(ctx.scratchDir, 'auth', AUDIT_LOG_FILE);
    const auditStat = fs.statSync(auditFilePath);
    const auditFileModeOk = (auditStat.mode & 0o777) === 0o600;
    const rawAuditDiskText = fs.readFileSync(auditFilePath, 'utf8');

    const leaksInQuery = ctx.redactor.findSensitiveLeaksInValue(auditQuery);
    const leaksInSanitized = findAuditNdjsonLeaks(ctx.redactor, sanitizedExport.ndjson);
    const leaksInLocal = findAuditNdjsonLeaks(ctx.redactor, localExport.ndjson);
    const leaksInDisk = findAuditNdjsonLeaks(ctx.redactor, rawAuditDiskText);

    const sanitizedAnonymized = !sanitizedExport.ndjson.includes('BA-02 Isolated Test Bulb') &&
      !sanitizedExport.ndjson.includes(ctx.tPaths.terrariumId);

    const recordedEventNames = new Set(auditQuery.events.map(e => e.event));
    const requiredEvents = ['plug_registered', 'binding_created', 'schedule_cutover_completed', 'plug_probe_completed'];
    const missingEvents = requiredEvents.filter(name => !recordedEventNames.has(name));

    const allLeaks = [...new Set([...leaksInQuery, ...leaksInSanitized, ...leaksInLocal, ...leaksInDisk])];
    const ok = telemetryFailures.length === 0 &&
      auditFileModeOk &&
      allLeaks.length === 0 &&
      sanitizedAnonymized &&
      missingEvents.length === 0;

    ctx.state.auditSummary = {
      auditEventCount: auditQuery.totalMatched,
      auditFileModeOk,
      sanitizedAnonymized,
      canaryLeakCheckPassed: allLeaks.length === 0,
      missingRequiredEvents: missingEvents
    };

    return makeCheckResult(
      meta,
      ok ? 'pass' : 'fail',
      ok
        ? `Telemetry readback healthy (apower=${telemetry.apowerW ?? 'n/a'}W, voltage=${telemetry.voltageV ?? 'n/a'}V, temp=${telemetry.internalTempC ?? 'n/a'}C, errors=[]); ${auditQuery.totalMatched} audit events verified with 0 sensitive leaks and 0600 storage.`
        : `Telemetry/audit check failed (telemetryFailures=${telemetryFailures.join(',') || 'none'}, leaks=${allLeaks.join(',') || 'none'}, modeOk=${auditFileModeOk}, anonymized=${sanitizedAnonymized}, missingEvents=${missingEvents.join(',') || 'none'}).`,
      startedMs,
      ctx.nowMs,
      {
        telemetry: telemetry ? {
          output: telemetry.output,
          apowerW: telemetry.apowerW,
          aenergyWh: telemetry.aenergyWh,
          voltageV: telemetry.voltageV,
          currentA: telemetry.currentA,
          pf: telemetry.pf,
          freqHz: telemetry.freqHz,
          internalTempC: telemetry.internalTempC,
          errors: telemetry.errors,
          source: telemetry.source
        } : null,
        health: health ? {
          reachability: health.reachability,
          hasElectricalFault: health.hasElectricalFault,
          consecutiveFailures: health.consecutiveFailures
        } : null,
        telemetryFailures,
        auditEventCount: auditQuery.totalMatched,
        auditFileModeOk,
        sanitizedAnonymized,
        canaryLeaksDetected: allLeaks,
        missingEvents
      }
    );
  } catch (err) {
    return makeCheckResult(
      meta,
      'fail',
      `Telemetry/audit check failed with sanitized code "${err?.code || 'error'}".`,
      startedMs,
      ctx.nowMs,
      { errorCode: err?.code || 'error' }
    );
  }
}

async function runOfflineStopReconnectDisarmCheck(ctx, meta) {
  const startedMs = ctx.nowMs();
  try {
    const offlineCheckpoint = await ctx.operator.offlineCheckpoint();
    const skippedOffline = offlineCheckpoint?.status === 'skipped';
    if (offlineCheckpoint?.status && !['confirmed', 'skipped'].includes(offlineCheckpoint.status)) {
      return makeCheckResult(
        meta,
        'fail',
        'Operator reported offline-stop disconnect checkpoint failed.',
        startedMs,
        ctx.nowMs,
        { operatorStatus: offlineCheckpoint.status }
      );
    }

    await ctx.service.stop(ctx.tPaths, {
      target: 'ventilation',
      bindingId: ctx.state.bindingId
    }, 'ba02-operator');

    let deferredVerified = false;
    if (!skippedOffline) {
      const offlineRun = await ctx.service.runOnce();
      const snapWhileOffline = await ctx.service.snapshot();
      deferredVerified = offlineRun.results?.[0]?.status === 'stop_pending' &&
        snapWhileOffline.bindings.length === 1 &&
        snapWhileOffline.bindings[0].status === 'stop_pending';

      const reconnectCheckpoint = await ctx.operator.reconnectCheckpoint();
      if (reconnectCheckpoint?.status !== 'confirmed') {
        return makeCheckResult(
          meta,
          'fail',
          'Plug was not reconnected for verified disarm.',
          startedMs,
          ctx.nowMs,
          { deferredVerified, reconnectStatus: reconnectCheckpoint?.status || 'failed' }
        );
      }
    }

    const reconnectRun = await ctx.service.runOnce();
    const snapAfter = await ctx.service.snapshot();
    const outlet = await ctx.client.connect({ address: ctx.host, password: ctx.password, deviceId: ctx.state.deviceId });
    const jobsAfter = (await outlet.listJobs()).jobs;
    const swAfter = await outlet.getSwitch();
    const remainingOwned = sessionOwnedJobs(ctx, jobsAfter);
    const foreignPreserved = foreignJobsPreserved(jobsAfter, ctx.state.foreignJobsBaseline);

    const disarmedOk = reconnectRun.results?.[0]?.status === 'stopped' &&
      snapAfter.bindings.length === 0 &&
      remainingOwned.length === 0 &&
      jobsAfter.length === ctx.state.foreignJobsBaseline.length &&
      verifiedBenchOff(swAfter) &&
      foreignPreserved && safeOffConfiguration(await outlet.getConfig());

    if (disarmedOk) {
      await ctx.service.remove({ plugId: ctx.state.plugId }, ctx.issuer);
      ctx.state.bindingId = null;
      ctx.state.plugId = null;
      ctx.state.mutated = false;
    }

    if (skippedOffline) {
      return makeCheckResult(
        meta,
        disarmedOk ? 'skipped' : 'fail',
        disarmedOk
          ? 'Offline disconnect checkpoint skipped; live verified disarm succeeded (0 owned jobs, relay confirmed OFF, foreign jobs preserved).'
          : 'Offline disconnect checkpoint skipped and live verified disarm failed.',
        startedMs,
        ctx.nowMs,
        {
          offlineDeferredVerified: false,
          disarmedOk,
          remainingOwnedJobs: remainingOwned.length,
          relayOutput: swAfter.output,
          foreignPreserved
        }
      );
    }

    const allOk = deferredVerified && disarmedOk;
    return makeCheckResult(
      meta,
      allOk ? 'pass' : 'fail',
      allOk
        ? 'Verified offline stop stayed reserved (stop_pending) while unreachable, then reconnected to remove all owned jobs, preserve foreign jobs, and confirm relay OFF.'
        : `Offline-stop/reconnect disarm failed (deferredVerified=${deferredVerified}, disarmedOk=${disarmedOk}, remainingOwned=${remainingOwned.length}, relay=${swAfter.output}).`,
      startedMs,
      ctx.nowMs,
      {
        offlineDeferredVerified: deferredVerified,
        disarmedOk,
        remainingOwnedJobs: remainingOwned.length,
        relayOutput: swAfter.output,
        foreignPreserved
      }
    );
  } catch (err) {
    return makeCheckResult(
      meta,
      'fail',
      `Offline-stop/disarm check failed with sanitized code "${err?.code || 'error'}".`,
      startedMs,
      ctx.nowMs,
      { errorCode: err?.code || 'error' }
    );
  }
}

async function runNegativeWrongDeviceAndAuthCheck(ctx, meta) {
  const startedMs = ctx.nowMs();
  const subchecks = {};

  // 9a. Mismatched device identity expectation: must reject with 'identity' BEFORE sending Authorization or any writes.
  {
    const mark = ctx.transport.markTrace();
    let caughtCode = null;
    try {
      await ctx.client.connect({
        address: ctx.host,
        password: 'ba02-identity-test-placeholder',
        deviceId: 'shellyplugusg4-000000000000-wrong-identity'
      });
    } catch (err) {
      caughtCode = err?.code || 'unknown';
    }
    const slice = ctx.transport.getTraceSince(mark);
    const authSent = slice.some(entry => entry.authenticated);
    const writesSent = slice.filter(entry => WRITE_METHODS.has(entry.method)).length;
    const expectedCodes = new Set(['identity', 'model', 'auth-disabled']);
    subchecks.mismatchedIdentity = {
      ok: expectedCodes.has(caughtCode) && !authSent && writesSent === 0,
      errorCode: caughtCode,
      authHeaderSent: authSent,
      writeRpcCount: writesSent
    };
  }

  // 9b. Wrong password: must reject with 'auth' (or pre-auth identity/model/auth-disabled if device itself was ineligible) and zero writes.
  {
    const mark = ctx.transport.markTrace();
    const wrongPassword = 'ba02-synthetic-wrong-password-9999';
    ctx.redactor.addSensitive(wrongPassword, 'password');
    let caughtCode = null;
    try {
      await ctx.client.connect({
        address: ctx.host,
        password: wrongPassword,
        ...(ctx.state.deviceId ? { deviceId: ctx.state.deviceId } : {})
      });
    } catch (err) {
      caughtCode = err?.code || 'unknown';
    }
    const slice = ctx.transport.getTraceSince(mark);
    const writesSent = slice.filter(entry => WRITE_METHODS.has(entry.method)).length;
    const acceptedCodes = ctx.state.deviceId ? new Set(['auth']) : new Set(['auth', 'model', 'auth-disabled', 'identity']);
    subchecks.wrongPassword = {
      ok: acceptedCodes.has(caughtCode) && writesSent === 0,
      errorCode: caughtCode,
      writeRpcCount: writesSent
    };
  }

  // 9c. Optional secondary wrong-device host (e.g. non-S4PL-00116US or auth-disabled plug on the bench LAN).
  if (ctx.wrongDeviceHost) {
    const wrongHostProbePassword = 'ba02-wrong-device-probe-only-0000';
    ctx.redactor.addSensitive(wrongHostProbePassword, 'password');
    const wrongTransport = createInstrumentedTransport({
      baseRequest: ctx.baseRequest,
      redactor: ctx.redactor
    });
    const wrongClient = createShellyClient({
      allowedHosts: [ctx.wrongDeviceHost],
      request: wrongTransport.request,
      nowMs: ctx.nowMs
    });
    let caughtCode = null;
    try {
      await wrongClient.connect({
        address: ctx.wrongDeviceHost,
        password: wrongHostProbePassword
      });
    } catch (err) {
      caughtCode = err?.code || 'unknown';
    }
    const slice = wrongTransport.getTrace();
    const authSent = slice.some(entry => entry.authenticated);
    const writesSent = slice.filter(entry => WRITE_METHODS.has(entry.method)).length;
    const preAuthCodes = new Set(['model', 'auth-disabled', 'identity', 'challenge']);
    const ok = preAuthCodes.has(caughtCode)
      ? (!authSent && writesSent === 0)
      : (caughtCode === 'auth' && writesSent === 0);
    subchecks.wrongDeviceHost = {
      ok,
      errorCode: caughtCode,
      authHeaderSent: authSent,
      writeRpcCount: writesSent
    };
  }

  const allOk = subchecks.mismatchedIdentity.ok &&
    subchecks.wrongPassword.ok &&
    (!subchecks.wrongDeviceHost || subchecks.wrongDeviceHost.ok);

  return makeCheckResult(
    meta,
    allOk ? 'pass' : 'fail',
    allOk
      ? `Verified zero actuation on mismatched identity (code=${subchecks.mismatchedIdentity.errorCode}, authSent=false, writes=0) and bad password (code=${subchecks.wrongPassword.errorCode}, writes=0)${subchecks.wrongDeviceHost ? `, plus wrong-device host refusal (code=${subchecks.wrongDeviceHost.errorCode}, writes=0)` : ''}.`
      : `Negative refusal check failed (identity=${subchecks.mismatchedIdentity.ok}, wrongPassword=${subchecks.wrongPassword.ok}${subchecks.wrongDeviceHost ? `, wrongDeviceHost=${subchecks.wrongDeviceHost.ok}` : ''}).`,
    startedMs,
    ctx.nowMs,
    { subchecks }
  );
}

module.exports = {
  runManualOverrideLifecycleCheck,
  runTelemetryAndAuditRedactionCheck,
  runOfflineStopReconnectDisarmCheck,
  runNegativeWrongDeviceAndAuthCheck
};
