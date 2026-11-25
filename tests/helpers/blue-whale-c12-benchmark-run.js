'use strict';

const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { createC12Infrastructure } = require('./blue-whale-c12-benchmark-io');
const { safeCode, fail, takeCapacityReason } = require('./blue-whale-c12-benchmark-errors');

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const nativeId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function defaultPorts() {
  return {
    source: require('../../tools/blue-whale/bw-c20-synthetic-evaluation/c12-source'),
    measurement: require('./blue-whale-c12-measurement'),
    createResticRepository: require('../../lib/backup-engine-restic').createResticRepository,
    inspectC12Snapshot: require('../../tools/blue-whale/bw-c20-synthetic-evaluation/c12-native-inspection').inspectC12Snapshot
  };
}
function closedEnvironment(scratch, passwordFile) {
  return { HOME: path.join(scratch, 'home'), TMPDIR: path.join(scratch, 'tmp'),
    RESTIC_CACHE_DIR: path.join(scratch, 'cache'), RESTIC_PASSWORD_FILE: passwordFile,
    PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' };
}

async function inspectPoint({ measured, binaryPath, repositoryDir, scratchDir, passwordFile,
  id, expectedFiles, sourceLimits, commandMs, signal, inspector }) {
  if (!nativeId(id)) throw fail('C12_NATIVE_ID_INVALID');
  const child = measured.spawn(binaryPath, ['ls', '--json', '--long', '--repo', repositoryDir, id], {
    cwd: scratchDir, env: closedEnvironment(scratchDir, passwordFile)
  });
  let stderrBytes = 0;
  child.stderr.on('data', chunk => {
    stderrBytes += chunk.length;
    if (stderrBytes > MiB) child.kill('SIGTERM');
  });
  const closed = new Promise((resolve, reject) => child.once('close', (code, termSignal) => {
    if (code === 0 && termSignal === null) resolve();
    else reject(fail('C12_LISTING_FAILED'));
  }));
  const done = Promise.all([closed, child.measurement]);
  done.catch(() => {});
  const abort = () => child.kill('SIGTERM');
  signal.addEventListener('abort', abort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; abort(); }, commandMs);
  try {
    if (signal.aborted) abort();
    const result = await inspector({ chunks: child.stdout, nativeId: id, expectedFiles,
      limits: { ...sourceLimits, maxOutputBytes: 64 * MiB, maxRecordBytes: 64 * 1024 } });
    await done;
    if (stderrBytes > MiB || signal.aborted || timedOut) throw fail('C12_LISTING_FAILED');
    if (!result || result.nativeId !== id || result.fileCount !== expectedFiles.length ||
        result.payloadBytes !== expectedFiles.reduce((sum, file) => sum + file.size, 0)) throw fail('C12_READBACK_MISMATCH');
    return result;
  } catch (error) {
    child.kill('SIGTERM'); await done.catch(() => {}); throw error;
  } finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
}

async function executeC12Profile({ plan, limits, calibration }, dependencies = {}) {
  const ports = dependencies.ports || defaultPorts();
  const now = dependencies.now || (() => performance.now());
  const nodeHwm = dependencies.nodeHwm || (() => process.resourceUsage().maxRSS * 1024);
  const io = dependencies.io || createC12Infrastructure({ plan, limits, source: ports.source });
  const controller = new AbortController();
  const started = now();
  const deadline = started + limits.overallMs;
  let abortCode = null;
  const timeout = setTimeout(() => { abortCode = 'C12_OVERALL_DEADLINE'; controller.abort(); }, Math.max(1, limits.overallMs - 5000));
  timeout.unref?.();
  const memoryGuard = setInterval(() => {
    try { if (io.availableMemory() >= 8 * GiB) return; } catch (_) { /* Unknown memory is not unlimited. */ }
    abortCode ||= 'C12_MEMORY_RESERVE'; controller.abort();
  }, 250);
  memoryGuard.unref?.();
  const checkBudget = () => {
    if (abortCode || controller.signal.aborted || now() >= deadline) throw fail(abortCode || 'C12_OVERALL_DEADLINE');
    return deadline - now();
  };
  const sourceLimits = Object.freeze({ maxPayloadEntries: limits.maxEntries,
    maxFileBytes: limits.maxFileBytes, maxTotalBytes: limits.maxPayloadBytes });
  const runtime = { checkBudget };
  const records = [];
  const seen = new WeakMap();
  let state = 'admission';
  let locations;
  let sourceWithheld = false;
  let primaryFailure = null;
  const harness = { sourceReadBytes: 0, readbackReadBytes: 0, appendReadBytes: 0, appendWrittenBytes: 0 };
  const addCounter = (key, value) => {
    if (!Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(harness[key] + value)) throw fail('C12_MEASUREMENT_INVALID');
    harness[key] += value;
  };
  try {
    locations = io.createRoots();
    await io.capacity(checkBudget);
    const before = await io.captureBindings();
    if (!before || typeof before.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(before.sha256)) throw fail('C12_IDENTITY_UNKNOWN');
    io.publish('source-bindings.json', before);
    state = 'generation';
    checkBudget();
    const generated = await ports.source.generateC12Corpus({ runRoot: locations.archiveRoot,
      initialDays: limits.initialDays, framesPerDay: limits.framesPerDay, appendDays: limits.appendDays,
      startDate: '2025-01-01', calibration, limits: sourceLimits }, runtime);
    if (!generated || !Array.isArray(generated.initial) || !Array.isArray(generated.append) ||
        generated.initial.length !== limits.initialFiles || generated.append.length !== limits.appendFiles) {
      throw fail('C12_SOURCE_ENVELOPE');
    }
    const initialFiles = generated.initial;
    const appendFiles = generated.append;
    const combined = [...initialFiles, ...appendFiles];
    const payload = files => files.reduce((total, file) => total + file.size, 0);
    const initialBytes = payload(initialFiles), appendBytes = payload(appendFiles);
    if (!Number.isSafeInteger(initialBytes + appendBytes) || initialBytes < 1 || appendBytes < 1 ||
        initialBytes + appendBytes > limits.maxPayloadBytes || combined.some(file => file.size > limits.maxFileBytes)) {
      throw fail('C12_SOURCE_ENVELOPE');
    }
    async function verifySource(expected) {
      checkBudget();
      const proof = await ports.source.verifyC12Tree({ root: generated.sourceRoot, expectedFiles: expected, limits: sourceLimits }, runtime);
      if (proof.fileCount !== expected.length || proof.payloadBytes !== payload(expected)) throw fail('C12_SOURCE_MISMATCH');
      addCounter('sourceReadBytes', proof.sourceReadBytes);
    }
    await verifySource(initialFiles);
    const makeMeasured = (root, spoolRoot, traced) => ports.measurement.createC12MeasuredSpawn({
      binaryPath: plan.binaryPath, sourceRoot: root, spoolRoot, traced,
      limits: { maxTraceBytes: limits.traceBytes, maxLineBytes: 64 * 1024, maxPendingCalls: 1024,
        maxSourceReadBytes: 2 * limits.maxPayloadBytes + 64 * MiB, maxNativeRssBytes: 2 * GiB,
        settlementMs: 5000, commandMs: limits.commandMs }
    });
    function repository(measured, repoRoot, passwordFile, scratchDir) {
      return ports.createResticRepository({ binaryPath: plan.binaryPath, repositoryDir: repoRoot,
        passwordFile, scratchDir, spawn: measured.spawn, timeoutMs: limits.commandMs, maxOutputBytes: 100 * MiB });
    }
    async function call(measured, traced, ordinal, phase, operation) {
      checkBudget(); state = `${ordinal}-${phase}`;
      await io.capacity(checkBudget);
      const result = await operation();
      const current = await measured.finish();
      const previous = seen.get(measured) || 0;
      const fresh = current.slice(previous);
      if (!fresh.length || fresh.length > 2 || records.length + fresh.length > 32) throw fail('C12_MEASUREMENT_INVALID');
      for (const record of fresh) {
        if (record.groupQuiescent !== true || !Number.isFinite(record.elapsedMs) || record.elapsedMs < 0 ||
            record.elapsedMs > limits.commandMs || !Number.isSafeInteger(record.nativeRssBytes) || record.nativeRssBytes < 1 ||
            record.nativeRssBytes > 2 * GiB || !Number.isSafeInteger(record.nativeCpuUserUs) || record.nativeCpuUserUs < 0 ||
            !Number.isSafeInteger(record.nativeCpuSystemUs) || record.nativeCpuSystemUs < 0 ||
            (traced && (record.trace?.status !== 'COMPLETE' || !Number.isSafeInteger(record.trace.sourceReadBytes) ||
              record.trace.sourceReadBytes < 0))) {
          throw fail('C12_MEASUREMENT_INVALID');
        }
        records.push(Object.freeze({ ordinal, phase, traced, elapsedMs: record.elapsedMs,
          nativeRssBytes: record.nativeRssBytes, nativeCpuUserUs: record.nativeCpuUserUs,
          nativeCpuSystemUs: record.nativeCpuSystemUs,
          sourceReadBytes: traced ? record.trace.sourceReadBytes : null, groupQuiescent: true }));
      }
      seen.set(measured, current.length); checkBudget();
      return result;
    }
    async function trial(traced, ordinal) {
      const repoRoot = io.mkdir(path.join(locations.ssdRoot, `repository-${ordinal}`));
      const scratchDir = io.mkdir(path.join(locations.ssdRoot, `scratch-${ordinal}`));
      const passwordFile = path.join(locations.ssdRoot, `password-${ordinal}`); io.password(passwordFile);
      const readInitial = io.mkdir(path.join(locations.archiveRoot, `read-initial-${ordinal}`));
      const readAppend = io.mkdir(path.join(locations.archiveRoot, `read-append-${ordinal}`));
      const spoolRoot = io.mkdir(path.join(locations.archiveRoot, `traces-${ordinal}`));
      const measured = makeMeasured(generated.sourceRoot, spoolRoot, traced);
      const repo = repository(measured, repoRoot, passwordFile, scratchDir);
      const run = (phase, operation) => call(measured, traced, ordinal, phase, operation);
      await run('initialize', () => repo.initialize({ signal: controller.signal }));
      const initial = await run('initial', () => repo.backup({ inputDir: generated.sourceRoot,
        tag: `c12-${plan.runId}-${ordinal}-initial`, signal: controller.signal }));
      await verifySource(initialFiles);
      const usage = async () => {
        const value = await ports.source.measureC12Allocation({ root: repoRoot, maxEntries: 200000 }, runtime);
        if (!value || !Number.isSafeInteger(value.allocatedBytes) || value.allocatedBytes < 0 ||
            !Number.isSafeInteger(value.logicalBytes) || value.logicalBytes < 0) throw fail('C12_MEASUREMENT_INVALID');
        return value;
      };
      const initialUsage = await usage();
      await run('no-change', () => repo.backup({ inputDir: generated.sourceRoot,
        tag: `c12-${plan.runId}-${ordinal}-no-change`, signal: controller.signal }));
      await verifySource(initialFiles);
      const unchangedUsage = await usage();
      const copied = await ports.source.applyC12Append({ sourceRoot: generated.sourceRoot,
        appendRoot: generated.appendRoot, expectedFiles: appendFiles, limits: sourceLimits }, runtime);
      addCounter('appendReadBytes', copied.bytesRead); addCounter('appendWrittenBytes', copied.bytesWritten);
      const appended = await run('append', () => repo.backup({ inputDir: generated.sourceRoot,
        tag: `c12-${plan.runId}-${ordinal}-append`, signal: controller.signal }));
      await verifySource(combined);
      const appendedUsage = await usage();
      await run('verify', () => repo.verify({ signal: controller.signal }));
      if (!nativeId(initial?.nativeId) || !nativeId(appended?.nativeId) || initial.nativeId === appended.nativeId) {
        throw fail('C12_NATIVE_ID_INVALID');
      }
      for (const point of [{ id: initial.nativeId, files: initialFiles }, { id: appended.nativeId, files: combined }]) {
        await run('inspect', () => inspectPoint({ measured, binaryPath: plan.binaryPath, repositoryDir: repoRoot,
          scratchDir, passwordFile, id: point.id, expectedFiles: point.files, sourceLimits,
          commandMs: limits.commandMs, signal: controller.signal, inspector: ports.inspectC12Snapshot }));
      }
      await measured.finish();
      state = `${ordinal}-withhold`; sourceWithheld = null;
      const token = io.withholdSource(generated.sourceRoot, ordinal); sourceWithheld = true;
      const restoreMeasured = makeMeasured(token.hidden, spoolRoot, traced);
      const restore = repository(restoreMeasured, repoRoot, passwordFile, scratchDir);
      for (const point of [{ id: initial.nativeId, files: initialFiles, root: readInitial },
        { id: appended.nativeId, files: combined, root: readAppend }]) {
        await call(restoreMeasured, traced, ordinal, 'readback', () => restore.restore({ nativeId: point.id,
          targetDir: point.root, signal: controller.signal }));
        const proof = await ports.source.verifyC12Tree({ root: point.root, expectedFiles: point.files, limits: sourceLimits }, runtime);
        if (proof.fileCount !== point.files.length || proof.payloadBytes !== payload(point.files)) throw fail('C12_READBACK_MISMATCH');
        addCounter('readbackReadBytes', proof.sourceReadBytes);
      }
      if (records.filter(record => record.ordinal === ordinal && record.phase === 'readback')
        .some(record => traced && record.sourceReadBytes !== 0)) throw fail('C12_RESTORE_SOURCE_READ');
      await restoreMeasured.finish();
      state = `${ordinal}-source-return`; sourceWithheld = null;
      io.restoreSource(token); sourceWithheld = false;
      const currentBindings = await io.captureBindings();
      if (!currentBindings || currentBindings.sha256 !== before.sha256) throw fail('C12_IDENTITY_CHANGED');
      const observation = Object.freeze({ ordinal, traced, initialNativeId: initial.nativeId,
        appendedNativeId: appended.nativeId, initialPayloadBytes: initialBytes, appendPayloadBytes: appendBytes,
        initialAllocatedBytes: initialUsage.allocatedBytes,
        noChangeAllocatedGrowthBytes: unchangedUsage.allocatedBytes - initialUsage.allocatedBytes,
        appendAllocatedGrowthBytes: appendedUsage.allocatedBytes - unchangedUsage.allocatedBytes,
        readbackVerified: true, sourceUnchanged: true });
      io.publish(`trial-${ordinal}.json`, { authority: false, requiresSuccessfulProfileExit: true,
        observation, commands: records.filter(record => record.ordinal === ordinal) });
      // Only a positively verified and reported trial reaches this cleanup path.
      io.retire([repoRoot, scratchDir, passwordFile, readInitial, readAppend, token.container]);
      return observation;
    }
    const performanceTrial = await trial(false, 1);
    await ports.source.resetC12Append({ sourceRoot: generated.sourceRoot, appendRoot: generated.appendRoot,
      expectedFiles: appendFiles, limits: sourceLimits });
    await verifySource(initialFiles);
    const tracedTrial = await trial(true, 2);
    const after = await io.captureBindings();
    if (after.sha256 !== before.sha256) throw fail('C12_IDENTITY_CHANGED');
    await io.capacity(checkBudget); checkBudget();
    const hwm = nodeHwm();
    if (!Number.isSafeInteger(hwm) || hwm < 1) throw fail('C12_MEASUREMENT_INVALID');
    const footprint = trial => trial.initialAllocatedBytes <= 1.10 * initialBytes + 64 * MiB &&
      trial.noChangeAllocatedGrowthBytes <= 16 * MiB && trial.appendAllocatedGrowthBytes <= 1.10 * appendBytes + 16 * MiB;
    const viable = footprint(performanceTrial) && footprint(tracedTrial) && hwm <= 512 * MiB &&
      records.every(record => record.nativeRssBytes <= GiB);
    if (calibration && !viable) throw fail('C12_CALIBRATION_FAILED');
    const report = Object.freeze({ version: 1, runId: plan.runId, authority: false,
      fullGateReceipt: false, productionActivated: false, requiresSuccessfulProfileExit: true,
      profile: calibration ? 'calibration' : 'representative', representativeComplete: !calibration,
      decision: calibration ? 'INCOMPLETE_CALIBRATION' : viable ? 'RESTIC_REPOSITORY_VIABLE' : 'RESTIC_REPOSITORY_NEGATIVE',
      routineCaptureQualified: false, nodeProcessLifetimeHwmBytes: hwm,
      elapsedMs: now() - started, bounds: limits, generation: generated.generation,
      sourceBindingSha256: before.sha256, performanceTrial, tracedTrial, commands: records, harness,
      limitations: ['forced-content-scan-does-not-qualify-routine-incremental-source-reads',
        'untraced-and-traced-results-are-different-executions', 'cache-state-not-controlled-or-cold-qualified',
        'filesystem-allocation-is-not-physical-device-or-NAS-consumption'] });
    io.publish('report.json', report);
    return report;
  } catch (error) {
    const failure = fail(abortCode || safeCode(error));
    const capacityReason = takeCapacityReason(error, failure.code);
    primaryFailure = failure;
    try { if (locations) io.publish('failure.json', { version: 1, runId: plan.runId, status: 'INCOMPLETE',
      authority: false, phase: state, sourceWithheld, requiresSuccessfulProfileExit: true,
      ...(capacityReason ? { capacityReason } : {}) }); } catch (_) { /* Retain earlier evidence. */ }
    throw failure;
  } finally {
    clearTimeout(timeout); clearInterval(memoryGuard);
    try { io.close(); }
    catch (_) {
      if (primaryFailure) primaryFailure.cleanupUncertain = true;
      else throw fail('C12_CLEANUP_UNCERTAIN');
    }
  }
}

module.exports = { executeC12Profile, inspectPoint };
