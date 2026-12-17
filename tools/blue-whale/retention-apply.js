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
const { openStrictPrivateDir } = require('../../lib/backup-retention-fences');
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

const KNOWN_SAFE_ARTIFACT_LEAF_RE = /^(?:(?:backup-delivery|scheduled-backup)-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:zip|receipt\.json|tmp|receipt\.tmp)|pending-[0-9a-f]{32}|pending-receipt-[0-9a-f]{32}\.json|retiring-point-[0-9a-f]{32}|retiring-receipt-[0-9a-f]{32}\.json|\.c15-prune-journal\.json(?:\.tmp)?)$/;

const SENSITIVE_LEAK_PATTERNS = [
  /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/,
  /(?:^|[^0-9A-Za-z:])(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}(?:%[A-Za-z0-9._-]+)?(?=$|[^0-9A-Za-z:])/i,
  /(?:^|[^0-9A-Za-z:])(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4}::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?(?:%[A-Za-z0-9._-]+)?(?=$|[^0-9A-Za-z:])/i,
  /(?:^|[^0-9A-Za-z:])::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})(?:%[A-Za-z0-9._-]+)?(?=$|[^0-9A-Za-z:])/i,
  /\b[a-z0-9-]+\.local\b/i,
  /\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/i,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  /\b(?:Bearer\s+[A-Za-z0-9._~+/-]+|Basic\s+[A-Za-z0-9+/=]{8,}|Digest\s+(?:username|realm|nonce|uri|response)\s*=|(?:github_pat|ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}|AIza[0-9A-Za-z_-]{16,}|sk-[A-Za-z0-9_-]{12,}|(?:password|passwd|passphrase|secret|token|api_?key)\s*[:=]\s*\S+)/i
];

function cliError(code) {
  return Object.assign(new Error(code), { code });
}

function parseApplyCliArgs(args) {
  if (!Array.isArray(args)) throw cliError('INVALID_ARGUMENT');
  const result = {
    apply: false,
    dryRun: false,
    noExportStaging: false,
    noScheduleState: false,
    confirmPreviewDigest: null,
    auditDir: null,
    pythonBin: '/usr/bin/python3',
    mountWitnessFile: null,
    scrubTimeoutSeconds: null,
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
    '--scrub-timeout-seconds': 'scrubTimeoutSeconds',
    '--now': 'now'
  };
  const policies = {
    '--keep-last': 'keep_last',
    '--keep-days': 'keep_days',
    '--older-than': 'older_than_iso',
    '--resolved-cutoff': 'resolved_cutoff_iso'
  };
  const allowedFlags = new Set([
    ...presenceFlags, ...Object.keys(repeated), ...Object.keys(singular), ...Object.keys(policies)
  ]);

  // Pre-scan argv before consuming any values so forbidden short/long secret flags like
  // `--pin -pSECRET` or `--passphrase=...` are rejected immediately without echoing them.
  for (const token of args) {
    if (typeof token !== 'string' || !token) throw cliError('INVALID_ARGUMENT');
    if (token.startsWith('-') && !allowedFlags.has(token)) throw cliError('INVALID_ARGUMENT');
  }

  const seen = new Set();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (!allowedFlags.has(flag)) throw cliError('INVALID_ARGUMENT');
    if (presenceFlags.has(flag)) {
      if (seen.has(flag)) throw cliError('INVALID_ARGUMENT');
      seen.add(flag);
      if (flag === '--apply') result.apply = true;
      else if (flag === '--dry-run') result.dryRun = true;
      else if (flag === '--no-export-staging') result.noExportStaging = true;
      else result.noScheduleState = true;
      continue;
    }
    const value = args[++index];
    if (!value || value.startsWith('-')) throw cliError('INVALID_ARGUMENT');
    if (!Object.hasOwn(repeated, flag) && seen.has(flag)) throw cliError('INVALID_ARGUMENT');
    seen.add(flag);
    if (Object.hasOwn(repeated, flag)) result[repeated[flag]].push(value);
    else if (flag === '--scrub-timeout-seconds') {
      if (!/^[1-9][0-9]*$/.test(value)) throw cliError('INVALID_ARGUMENT');
      const sec = Number(value);
      if (!Number.isSafeInteger(sec) || sec < 1 || sec > 3600) throw cliError('INVALID_ARGUMENT');
      result.scrubTimeoutSeconds = sec;
    } else if (Object.hasOwn(singular, flag)) result[singular[flag]] = value;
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

  const allPaths = collectConfiguredPaths(result);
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

function collectConfiguredPaths(options) {
  return [
    ...options.archiveDestinations, ...options.cameraScratchDirs,
    options.cameraDestination, options.restoreStagingDir,
    options.exportStagingDir, options.scheduleStateDir,
    options.mountWitnessFile, options.auditDir
  ].filter(Boolean);
}

function assertExistingSafeContentionDir(dirPath) {
  let handle;
  try {
    handle = openStrictPrivateDir({
      root: dirPath,
      allowMissing: false,
      unavailableCode: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED',
      unavailableStatus: 409
    });
    handle.assertPlacement();
  } finally {
    if (handle) { try { handle.close(); } catch (_) { /* best effort */ } }
  }
}

function buildCliJournalPorts(options, { requireExisting = false } = {}) {
  let destinationJournal = null;
  if (options.exportStagingDir) {
    const loadFresh = () => {
      if (requireExisting) assertExistingSafeContentionDir(options.exportStagingDir);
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
      if (requireExisting) {
        try { assertExistingSafeContentionDir(options.scheduleStateDir); }
        catch (_) { return { schedule_enabled: true, state: 'journal-unavailable', history_visibility: 'unavailable' }; }
      }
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

function redactDiagnosticLeaf(leaf) {
  if (typeof leaf !== 'string' || !leaf) return '<REDACTED_LEAF>';
  return KNOWN_SAFE_ARTIFACT_LEAF_RE.test(leaf) ? leaf : '<REDACTED_LEAF>';
}

function redactDryRunReport(preview) {
  return {
    ...preview,
    scopes: (preview.scopes || []).map(scope => ({
      ...scope,
      unverified_entries: (scope.unverified_entries || []).map(entry => (
        Object.hasOwn(entry, 'leaf')
          ? { ...entry, leaf: redactDiagnosticLeaf(entry.leaf) }
          : entry
      ))
    })),
    dry_run: true
  };
}

function assertNoSensitiveLeak(serializedJson, configuredPaths) {
  for (const hostPath of configuredPaths) {
    if (hostPath.length > 1 && serializedJson.includes(hostPath)) {
      throw cliError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
    }
  }
  for (const pattern of SENSITIVE_LEAK_PATTERNS) {
    if (pattern.test(serializedJson)) {
      throw cliError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
    }
  }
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
  // Bind preview_digest to the original unredacted inventory, then redact diagnostic fields for output.
  const evaluated = evaluateRetentionPreview({ request, scopes, nowMs });
  return redactDryRunReport(evaluated);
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

  // Every explicitly supplied contention directory must exist and pass private directory checks!
  const suppliedContentionRoots = [
    options.restoreStagingDir,
    ...options.cameraScratchDirs,
    options.exportStagingDir,
    options.scheduleStateDir
  ].filter(Boolean);
  for (const dirPath of suppliedContentionRoots) {
    assertExistingSafeContentionDir(dirPath);
  }
}

async function runRetentionApplyCli({ args = process.argv.slice(2), stdout = process.stdout,
  stderr = process.stderr, now = Date.now, repoRoot = REPO_ROOT, proc = process,
  executeRetentionApplyFn = executeRetentionApply } = {}) {
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  const hasSignals = typeof proc?.on === 'function' && typeof proc?.off === 'function';
  if (hasSignals) { proc.on('SIGINT', onSignal); proc.on('SIGTERM', onSignal); }
  try {
    const options = parseApplyCliArgs(args);
    const configuredPaths = collectConfiguredPaths(options);
    const nowMs = resolveNowMs(options, now);
    if (!options.apply) {
      const journalPorts = buildCliJournalPorts(options, { requireExisting: false });
      const dryRun = runDryRun(options, nowMs, journalPorts);
      const encoded = canonicalJson(dryRun);
      assertNoSensitiveLeak(encoded, configuredPaths);
      stdout.write(`${encoded}\n`);
      return 0;
    }
    validateApplyContentionFlags(options);
    const journalPorts = buildCliJournalPorts(options, { requireExisting: true });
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

    const result = await executeRetentionApplyFn({
      applyRequest, nowMs, nowFn: now, interfaceKind: 'cli', actorId: null,
      archiveTargets, cameraTarget,
      restoreStagingDir: options.restoreStagingDir,
      scheduleStateDir: options.scheduleStateDir,
      requireExistingContentionRoots: true,
      destinationJournal: journalPorts.destinationJournal,
      inspectScheduleStatus: journalPorts.inspectScheduleStatus,
      signal: controller.signal,
      ...(options.scrubTimeoutSeconds !== null ? { scrubMaxDurationMs: options.scrubTimeoutSeconds * 1000 } : {}),
      scratchContext: {
        resolvedScratchDirs: options.cameraScratchDirs,
        scratchResolveFailed: false,
        cameraAnchorsInspected: options.cameraScratchDirs.length > 0
      },
      auditStore
    });
    const encoded = canonicalJson(result);
    assertNoSensitiveLeak(encoded, configuredPaths);
    stdout.write(`${encoded}\n`);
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

module.exports = Object.freeze({
  parseApplyCliArgs,
  redactDryRunReport,
  assertNoSensitiveLeak,
  runRetentionApplyCli
});
