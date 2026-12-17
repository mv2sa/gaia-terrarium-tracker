'use strict';

const path = require('node:path');
const { pathsOverlap } = require('../../lib/backup-destination-config');
const { APPROVED_PYTHON_BINS } = require('../../lib/backup-schedule-config');
const { createBackupDestinationJournal } = require('../../lib/backup-destination-journal');
const { readScheduleJournalReadOnly } = require('../../lib/backup-health-schedule-readonly');
const {
  validatePreviewRequest, validateApplyRequest, evaluateRetentionPreview, canonicalJson
} = require('../../lib/backup-retention-preview');
const {
  inspectArchiveDestinationReadOnly, inspectRawCameraDestReadOnly,
  inspectActiveRestoreAnchorsReadOnly, inspectScheduleAndDeliveryAnchorsReadOnly
} = require('../../lib/backup-retention-inventory');
const { createBackupRetentionAuditStore } = require('../../lib/backup-retention-audit');
const { executeRetentionApply } = require('../../lib/backup-retention-apply-orchestrator');

const REPO_ROOT = path.resolve(__dirname, '../..');
const ALLOWED_CLI_ERROR_CODES = new Set([
  'INVALID_ARGUMENT',
  'BACKUP_RETENTION_INVALID_INPUT',
  'BACKUP_RETENTION_INVALID_POLICY',
  'BACKUP_RETENTION_CONFIRMATION_REQUIRED',
  'BACKUP_RETENTION_PREVIEW_STALE',
  'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT',
  'BACKUP_RETENTION_ACTIVE_CONTENTION',
  'BACKUP_RETENTION_LOCK_HELD',
  'BACKUP_RETENTION_SCOPE_FAIL_CLOSED',
  'BACKUP_RETENTION_DISK_FULL',
  'BACKUP_RETENTION_AUDIT_UNAVAILABLE',
  'BACKUP_RETENTION_APPLY_PARTIAL',
  'BACKUP_RETENTION_APPLY_UNAVAILABLE',
  'BACKUP_RETENTION_PREVIEW_UNAVAILABLE'
]);

function cliError(code) {
  return Object.assign(new Error(code), { code });
}

function parseApplyCliArgs(args) {
  const result = {
    apply: false,
    dryRun: false,
    noExportStaging: false,
    noScheduleState: false,
    confirmPreviewDigest: null,
    auditDir: null,
    pythonBin: '/usr/bin/python3',
    mountWitnessFile: null,
    archiveDestinations: [],
    cameraDestination: null,
    restoreStagingDir: null,
    exportStagingDir: null,
    scheduleStateDir: null,
    cameraScratchDirs: [],
    pins: [],
    anchors: [],
    policy: {},
    now: undefined
  };
  const presenceFlags = new Set(['--apply', '--dry-run', '--no-export-staging', '--no-schedule-state']);
  const repeated = {
    '--archive-dest': 'archiveDestinations',
    '--camera-scratch-dir': 'cameraScratchDirs',
    '--pin': 'pins',
    '--active-anchor': 'anchors'
  };
  const singular = {
    '--camera-dest': 'cameraDestination',
    '--restore-staging-dir': 'restoreStagingDir',
    '--export-staging-dir': 'exportStagingDir',
    '--schedule-state-dir': 'scheduleStateDir',
    '--mount-witness-file': 'mountWitnessFile',
    '--audit-dir': 'auditDir',
    '--confirm-preview-digest': 'confirmPreviewDigest',
    '--python-bin': 'pythonBin',
    '--now': 'now'
  };
  const policies = {
    '--keep-last': 'keep_last',
    '--keep-days': 'keep_days',
    '--older-than': 'older_than_iso',
    '--resolved-cutoff': 'resolved_cutoff_iso'
  };
  const seen = new Set();

  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (typeof flag !== 'string' || !flag.startsWith('--')) throw cliError('INVALID_ARGUMENT');
    if (flag.includes('=')) throw cliError('INVALID_ARGUMENT');
    if (presenceFlags.has(flag)) {
      if (seen.has(flag)) throw cliError('INVALID_ARGUMENT');
      seen.add(flag);
      if (flag === '--apply') result.apply = true;
      else if (flag === '--dry-run') result.dryRun = true;
      else if (flag === '--no-export-staging') result.noExportStaging = true;
      else result.noScheduleState = true;
      continue;
    }
    if (!Object.hasOwn(repeated, flag) && !Object.hasOwn(singular, flag) && !Object.hasOwn(policies, flag)) {
      throw cliError('INVALID_ARGUMENT');
    }
    const value = args[++index];
    if (!value || value.startsWith('--')) throw cliError('INVALID_ARGUMENT');
    if (!Object.hasOwn(repeated, flag) && seen.has(flag)) throw cliError('INVALID_ARGUMENT');
    seen.add(flag);
    if (Object.hasOwn(repeated, flag)) result[repeated[flag]].push(value);
    else if (Object.hasOwn(singular, flag)) result[singular[flag]] = value;
    else if (flag === '--older-than' || flag === '--resolved-cutoff') result.policy[policies[flag]] = value;
    else {
      if (!/^[1-9][0-9]*$/.test(value)) throw cliError('INVALID_ARGUMENT');
      result.policy[policies[flag]] = Number(value);
    }
  }

  if (result.apply && result.dryRun) throw cliError('INVALID_ARGUMENT');
  if (result.apply && result.now !== undefined) throw cliError('INVALID_ARGUMENT');
  if (!result.apply && result.confirmPreviewDigest !== null) throw cliError('INVALID_ARGUMENT');
  if (result.exportStagingDir && result.noExportStaging) throw cliError('INVALID_ARGUMENT');
  if (result.scheduleStateDir && result.noScheduleState) throw cliError('INVALID_ARGUMENT');
  if (!result.archiveDestinations.length && !result.cameraDestination) throw cliError('INVALID_ARGUMENT');
  if (!APPROVED_PYTHON_BINS.has(result.pythonBin)) throw cliError('INVALID_ARGUMENT');

  const allPaths = [
    ...result.archiveDestinations, ...result.cameraScratchDirs,
    result.cameraDestination, result.restoreStagingDir,
    result.exportStagingDir, result.scheduleStateDir,
    result.mountWitnessFile, result.auditDir
  ].filter(Boolean);
  for (const value of allPaths) {
    if (value.includes('\0') || !path.isAbsolute(value) || path.resolve(value) !== value ||
        path.normalize(value) !== value) {
      throw cliError('INVALID_ARGUMENT');
    }
  }
  if (new Set(result.archiveDestinations).size !== result.archiveDestinations.length) {
    throw cliError('INVALID_ARGUMENT');
  }
  if (result.auditDir) {
    const dataRoots = [
      ...result.archiveDestinations, ...result.cameraScratchDirs,
      result.cameraDestination, result.restoreStagingDir,
      result.exportStagingDir, result.scheduleStateDir
    ].filter(Boolean);
    if (dataRoots.some(root => pathsOverlap(result.auditDir, root, path))) {
      throw cliError('INVALID_ARGUMENT');
    }
  }
  return result;
}

function buildCliJournalPorts(options) {
  let destinationJournal = null;
  if (options.exportStagingDir) {
    // Reload fresh from disk on every status/listPending call so concurrent deliveries are never missed.
    const loadFresh = () => {
      const journal = createBackupDestinationJournal({ stagingDir: options.exportStagingDir });
      journal.loadBeforeCleanup();
      return journal;
    };
    destinationJournal = {
      status: () => loadFresh().status(),
      listPending: () => loadFresh().listPending()
    };
  }
  let inspectScheduleStatus = null;
  if (options.scheduleStateDir) {
    inspectScheduleStatus = () => {
      const read = readScheduleJournalReadOnly({ stateDir: options.scheduleStateDir });
      if (!read.ok) return { schedule_enabled: true, state: 'journal-unavailable', history_visibility: 'unavailable' };
      const st = read.state;
      if (!st) return { schedule_enabled: false, state: 'disabled' };
      const latest = st.latestVerifiedCycle;
      return {
        schedule_enabled: true,
        state: st.reconciliationLatched ? 'reconciliation-required' : st.activeCycle ? 'running' : 'ready',
        history_visibility: 'inspected',
        reconciliation_latched: st.reconciliationLatched || null,
        active_run: st.activeCycle ? {
          cycle_id: st.activeCycle.cycleId, attempt_id: st.activeCycle.attemptId,
          track1: { attempt_id: st.activeCycle.track1?.attemptId || null },
          track2: { run_id: st.activeCycle.track2?.runId || null }
        } : null,
        latest_verified_cycle: latest ? {
          attempt_id: latest.attemptId,
          track1: { destination_id: latest.track1?.destinationId || null },
          track2: { run_id: latest.track2?.runId || null }
        } : null
      };
    };
  }
  return { destinationJournal, inspectScheduleStatus };
}

function resolveNowMs(options, now) {
  const nowMs = options.now === undefined ? now() : Date.parse(options.now);
  if (options.now !== undefined &&
      (!Number.isFinite(nowMs) || nowMs < 0 || new Date(nowMs).toISOString() !== options.now)) {
    throw cliError('INVALID_ARGUMENT');
  }
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw cliError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
  return nowMs;
}

function runDryRun(options, nowMs, journalPorts) {
  const categories = [];
  if (options.archiveDestinations.length) categories.push('application_archives');
  if (options.cameraDestination) categories.push('raw_camera_media');
  const previewPolicy = { ...options.policy };
  delete previewPolicy.resolved_cutoff_iso;
  const request = validatePreviewRequest({
    policy: previewPolicy, categories,
    pinned_point_ids: options.pins, active_restore_anchors: options.anchors
  }, nowMs);
  const restore = inspectActiveRestoreAnchorsReadOnly({
    restoreStagingDir: options.restoreStagingDir,
    cameraScratchDirs: options.cameraScratchDirs
  });
  const journalAnchors = inspectScheduleAndDeliveryAnchorsReadOnly(journalPorts);
  const scheduledAttemptPins = journalAnchors.latestScheduledAttemptId ? [journalAnchors.latestScheduledAttemptId] : [];
  const scopes = options.archiveDestinations.map((root, index) => {
    const id = `archive-${index + 1}`;
    return inspectArchiveDestinationReadOnly({
      destination: { id, label: id, root }, allowReadOnlyRoot: true, enforceDestinationId: false,
      latestScheduledAttemptId: null,
      pinnedIds: scheduledAttemptPins,
      activeAnchors: [...restore.appAnchors, ...journalAnchors.deliveryAnchors, ...journalAnchors.scheduleAppAnchors]
    });
  });
  if (options.cameraDestination) {
    scopes.push(inspectRawCameraDestReadOnly({
      destRoot: options.cameraDestination, scopeId: 'camera', destinationLabel: 'camera',
      latestScheduledRunId: journalAnchors.latestScheduledRunId,
      activeAnchors: [...restore.cameraAnchors, ...journalAnchors.scheduleCameraAnchors]
    }));
  }
  for (const scope of scopes) {
    scope.restore_anchors_inspected = scope.category === 'application_archives'
      ? Boolean(options.restoreStagingDir) : options.cameraScratchDirs.length > 0;
    const failure = scope.category === 'application_archives'
      ? (restore.appFailClosedReason ||
        (journalAnchors.destinationJournalUnavailable && 'journal_unavailable') ||
        (journalAnchors.scheduleUnavailable && 'schedule_journal_unavailable') ||
        (journalAnchors.scheduleActiveRunUnresolved && 'active_scheduled_run_in_progress'))
      : (restore.cameraFailClosedReason ||
        (journalAnchors.scheduleUnavailable && 'schedule_journal_unavailable') ||
        (journalAnchors.scheduleActiveRunUnresolved && 'active_scheduled_run_in_progress'));
    if (failure && !scope.fail_closed_reason && !scope.unverified_entries?.length) {
      scope.status = failure;
      scope.fail_closed_reason = failure;
    }
  }
  return { ...evaluateRetentionPreview({ request, scopes, nowMs }), dry_run: true };
}

function validateApplyContentionFlags(options) {
  if (!options.confirmPreviewDigest) throw cliError('BACKUP_RETENTION_CONFIRMATION_REQUIRED');
  if (!options.auditDir) throw cliError('BACKUP_RETENTION_AUDIT_UNAVAILABLE');
  if (options.archiveDestinations.length && !options.restoreStagingDir) throw cliError('INVALID_ARGUMENT');
  if (options.cameraDestination && !options.cameraScratchDirs.length) throw cliError('INVALID_ARGUMENT');
  if (options.archiveDestinations.length && !options.exportStagingDir && !options.noExportStaging) {
    throw cliError('INVALID_ARGUMENT');
  }
  if (!options.scheduleStateDir && !options.noScheduleState) throw cliError('INVALID_ARGUMENT');
}

async function runRetentionApplyCli({ args = process.argv.slice(2), stdout = process.stdout,
  stderr = process.stderr, now = Date.now, repoRoot = REPO_ROOT, proc = process } = {}) {
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  const hasSignals = typeof proc?.on === 'function' && typeof proc?.off === 'function';
  if (hasSignals) { proc.on('SIGINT', onSignal); proc.on('SIGTERM', onSignal); }
  try {
    const options = parseApplyCliArgs(args);
    const nowMs = resolveNowMs(options, now);
    const journalPorts = buildCliJournalPorts(options);
    if (!options.apply) {
      const dryRun = runDryRun(options, nowMs, journalPorts);
      stdout.write(`${canonicalJson(dryRun)}\n`);
      return 0;
    }
    validateApplyContentionFlags(options);
    const categories = [];
    if (options.archiveDestinations.length) categories.push('application_archives');
    if (options.cameraDestination) categories.push('raw_camera_media');

    const applyRequest = validateApplyRequest({
      policy: options.policy,
      confirm_preview_digest: options.confirmPreviewDigest,
      categories,
      pinned_point_ids: options.pins,
      active_restore_anchors: options.anchors
    }, nowMs);

    const auditStore = createBackupRetentionAuditStore({ auditDir: options.auditDir });
    const initialScheduleAnchors = inspectScheduleAndDeliveryAnchorsReadOnly(journalPorts);
    const extraPinnedIds = initialScheduleAnchors.latestScheduledAttemptId
      ? [initialScheduleAnchors.latestScheduledAttemptId] : [];
    const archiveTargets = {
      earlyFailure: false,
      destinations: options.archiveDestinations.map((root, index) => ({
        id: `archive-${index + 1}`, label: `archive-${index + 1}`, root, state: 'available'
      })),
      allowDirectRoot: true,
      enforceDestinationId: false,
      extraPinnedIds
    };
    const cameraTarget = options.cameraDestination ? {
      configState: 'idle',
      destRoot: options.cameraDestination,
      scopeId: 'camera',
      destinationLabel: 'camera',
      targetConfig: {
        dest: options.cameraDestination,
        pythonBin: options.pythonBin,
        scriptMode: 'module',
        zipappPath: null,
        zipappSha256: null,
        timezone: 'Etc/UTC',
        mountWitnessFile: options.mountWitnessFile
      },
      repoRoot,
      excludedRoots: [options.auditDir]
    } : { configState: null, destRoot: null, targetConfig: null };

    const result = await executeRetentionApply({
      applyRequest, nowMs, nowFn: now, interfaceKind: 'cli', actorId: null,
      archiveTargets, cameraTarget, restoreStagingDir: options.restoreStagingDir,
      destinationJournal: journalPorts.destinationJournal,
      inspectScheduleStatus: journalPorts.inspectScheduleStatus,
      signal: controller.signal,
      scratchContext: {
        resolvedScratchDirs: options.cameraScratchDirs,
        scratchResolveFailed: false,
        cameraAnchorsInspected: options.cameraScratchDirs.length > 0
      },
      auditStore
    });
    stdout.write(`${canonicalJson(result)}\n`);
    return 0;
  } catch (error) {
    const code = ALLOWED_CLI_ERROR_CODES.has(error?.code)
      ? error.code : 'BACKUP_RETENTION_APPLY_UNAVAILABLE';
    const payload = { code, ok: false };
    if (error?.partialApply) payload.partial_apply = error.partialApply;
    stderr.write(`${canonicalJson(payload)}\n`);
    return 1;
  } finally {
    if (hasSignals) { proc.off('SIGINT', onSignal); proc.off('SIGTERM', onSignal); }
  }
}

if (require.main === module) {
  runRetentionApplyCli().then(code => { process.exitCode = code; });
}

module.exports = { parseApplyCliArgs, runRetentionApplyCli };
