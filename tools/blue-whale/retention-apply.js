'use strict';

const defaultFs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  pathsOverlap,
  destinationSnapshot,
  openDestinationRoot,
  parseMountInfo
} = require('../../lib/backup-destination-config');
const { APPROVED_PYTHON_BINS } = require('../../lib/backup-schedule-config');
const { createBackupDestinationJournal } = require('../../lib/backup-destination-journal');
const { readScheduleJournalReadOnly } = require('../../lib/backup-health-schedule-readonly');
const {
  validatePreviewRequest, validateApplyPolicy, validateApplyRequest, evaluateRetentionPreview, canonicalJson
} = require('../../lib/backup-retention-preview');
const {
  inspectArchiveDestinationReadOnly, inspectRawCameraDestReadOnly,
  inspectActiveRestoreAnchorsReadOnly, inspectScheduleAndDeliveryAnchorsReadOnly,
  sameStat, privateStat
} = require('../../lib/backup-retention-inventory');
const { openStrictPrivateDir, acquireDirectoryFenceAsync } = require('../../lib/backup-retention-fences');
const { createBackupRetentionAuditStore, sanitizeAuditRecord } = require('../../lib/backup-retention-audit');
const {
  recoverArchiveQuarantine, mapCameraPruneError, validateCameraRecoveryPayload, reconcileCameraDestAfterIncompleteChild
} = require('../../lib/backup-retention-apply');
const { invokeCameraWithVerifiedSource, buildCameraPruneArgs, runCameraCli } = require('../../lib/backup-schedule-runner');
const { executeRetentionApply } = require('../../lib/backup-retention-apply-orchestrator');
const { evergreenCutover } = require('../../lib/evergreen-cutover');
const { resolveInstallationTimezone } = require('../../lib/trend-window');

const REPO_ROOT = path.resolve(__dirname, '../..');
const MAX_CONFIG_FILE_BYTES = 64 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SAFE_AUDIT_STATUS = new Set(['in_progress', 'applied', 'noop', 'partial_failure', 'failed']);
const CAMERA_WITNESS_KEYS = ['fs_type', 'major_minor', 'mount_point', 'root', 'source'];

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

const KNOWN_SAFE_ARTIFACT_LEAF_RE = /^(?:(?:backup-delivery|scheduled-backup)-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:zip|receipt\.json|tmp|receipt\.tmp)|\.retention-archive-journal\.json(?:\.tmp)?|\.retention-quarantine-[0-9a-f]{32}\.d|pending-[0-9a-f]{32}|pending-receipt-[0-9a-f]{32}\.json|retiring-point-[0-9a-f]{32}|retiring-receipt-[0-9a-f]{32}\.json|\.c15-prune-journal\.json(?:\.(?:tmp|stage))?|\.c15-q-[0-9a-f]{32}\.d)$/;

const SENSITIVE_LEAK_PATTERNS = [
  /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/,
  /(?:^|[^0-9A-Za-z:])(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}(?:%[A-Za-z0-9._-]+)?(?=$|[^0-9A-Za-z:])/i,
  /(?:^|[^0-9A-Za-z:])(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4}::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?(?:%[A-Za-z0-9._-]+)?(?=$|[^0-9A-Za-z:])/i,
  /(?:^|[^0-9A-Za-z:])::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})(?:%[A-Za-z0-9._-]+)?(?=$|[^0-9A-Za-z:])/i,
  /\b[a-z0-9-]+\.local\b/i,
  /\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/i,
  /(?<![\w-])[0-9a-f]{12}(?![\w-])/i,
  /\b(?:shelly[a-z0-9]*|esp[0-9a-z]*|tasmota|sonoff|kasa|tapo|hw)[-_][0-9a-f]{6,24}\b/i,
  /\b(?:s\/?n|serial(?:[_\s-]*number)?)(?:\s*[:=#-]\s*|\s+)[A-Za-z0-9][A-Za-z0-9._-]{3,}\b/i,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  /\b(?:Bearer\s+[A-Za-z0-9._~+/-]+|Basic\s+[A-Za-z0-9+/=]{8,}|Digest\s+(?:username|realm|nonce|uri|response)\s*=|(?:github_pat|ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}|AIza[0-9A-Za-z_-]{16,}|sk-[A-Za-z0-9_-]{12,}|(?:password|passwd|passphrase|secret|token|api_?key)\s*[:=]\s*\S+)/i
];

const DEST_ID_UNSEPARATED_MAC_RE = /(?:^|[-_:.])[0-9a-f]{12}(?:$|[-_:.])/i;

function cliError(code) {
  return Object.assign(new Error(code), { code });
}

function buildValidatedAuditReference(record) {
  if (!record || typeof record !== 'object') return null;
  if (typeof record.apply_id !== 'string' || !UUID_RE.test(record.apply_id)) return null;
  if (typeof record.status !== 'string' || !SAFE_AUDIT_STATUS.has(record.status)) return null;
  if (typeof record.audit_persisted !== 'boolean') return null;
  return {
    apply_id: record.apply_id,
    status: record.status,
    audit_persisted: record.audit_persisted
  };
}

function parseApplyCliArgs(args) {
  if (!Array.isArray(args)) throw cliError('INVALID_ARGUMENT');
  const result = {
    apply: false,
    dryRun: false,
    reconcileInterrupted: false,
    recoverArchiveQuarantine: false,
    recoverCameraRetiring: false,
    reconcileApplyId: null,
    confirmPreviewDigest: null,
    auditDir: null,
    pythonBin: '/usr/bin/python3',
    mountWitnessFile: null,
    scrubTimeoutSeconds: null,
    cameraSessionTimeoutSeconds: null,
    installationMode: null,
    installationTimezone: null,
    archiveDestinationsFile: null,
    destinationIds: [],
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
  const presenceFlags = new Set([
    '--apply', '--dry-run', '--reconcile-interrupted',
    '--recover-archive-quarantine', '--recover-camera-retiring'
  ]);
  const repeated = {
    '--destination-id': 'destinationIds',
    '--camera-scratch-dir': 'cameraScratchDirs',
    '--pin': 'pins',
    '--active-anchor': 'anchors'
  };
  const singular = {
    '--archive-destinations-file': 'archiveDestinationsFile',
    '--camera-dest': 'cameraDestination',
    '--restore-staging-dir': 'restoreStagingDir',
    '--export-staging-dir': 'exportStagingDir',
    '--schedule-state-dir': 'scheduleStateDir',
    '--mount-witness-file': 'mountWitnessFile',
    '--audit-dir': 'auditDir',
    '--apply-id': 'reconcileApplyId',
    '--confirm-preview-digest': 'confirmPreviewDigest',
    '--python-bin': 'pythonBin',
    '--scrub-timeout-seconds': 'scrubTimeoutSeconds',
    '--camera-session-timeout-seconds': 'cameraSessionTimeoutSeconds',
    '--installation-mode': 'installationMode',
    '--installation-timezone': 'installationTimezone',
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
      else if (flag === '--reconcile-interrupted') result.reconcileInterrupted = true;
      else if (flag === '--recover-camera-retiring') result.recoverCameraRetiring = true;
      else result.recoverArchiveQuarantine = true;
      continue;
    }
    const value = args[++index];
    if (!value || value.startsWith('-')) throw cliError('INVALID_ARGUMENT');
    if (!Object.hasOwn(repeated, flag) && seen.has(flag)) throw cliError('INVALID_ARGUMENT');
    seen.add(flag);
    if (Object.hasOwn(repeated, flag)) result[repeated[flag]].push(value);
    else if (flag === '--scrub-timeout-seconds' || flag === '--camera-session-timeout-seconds') {
      if (!/^[1-9][0-9]*$/.test(value)) throw cliError('INVALID_ARGUMENT');
      const sec = Number(value);
      const maxSec = flag === '--camera-session-timeout-seconds' ? 7200 : 3600;
      if (!Number.isSafeInteger(sec) || sec < 1 || sec > maxSec) throw cliError('INVALID_ARGUMENT');
      result[singular[flag]] = sec;
    } else if (Object.hasOwn(singular, flag)) result[singular[flag]] = value;
    else if (flag === '--older-than' || flag === '--resolved-cutoff') result.policy[policies[flag]] = value;
    else {
      if (!/^[1-9][0-9]*$/.test(value)) throw cliError('INVALID_ARGUMENT');
      result.policy[policies[flag]] = Number(value);
    }
  }

  if (result.apply && result.dryRun) throw cliError('INVALID_ARGUMENT');
  if (result.apply && result.now !== undefined) throw cliError('INVALID_ARGUMENT');
  const specialModes = [result.reconcileInterrupted, result.recoverArchiveQuarantine, result.recoverCameraRetiring].filter(Boolean).length;
  if (specialModes > 1) throw cliError('INVALID_ARGUMENT');
  if (result.reconcileApplyId !== null && !result.reconcileInterrupted) throw cliError('INVALID_ARGUMENT');
  if (result.reconcileInterrupted) {
    if (!result.auditDir || result.confirmPreviewDigest !== null || result.archiveDestinationsFile ||
        result.cameraDestination || Object.keys(result.policy).length > 0 || result.destinationIds.length > 0 ||
        result.pins.length > 0 || result.anchors.length > 0 ||
        result.installationMode !== null || result.installationTimezone !== null ||
        (result.reconcileApplyId !== null && !UUID_RE.test(result.reconcileApplyId))) {
      throw cliError('INVALID_ARGUMENT');
    }
  } else if (result.recoverArchiveQuarantine) {
    if (!result.archiveDestinationsFile || result.cameraDestination || result.confirmPreviewDigest !== null ||
        Object.keys(result.policy).length > 0 ||
        (result.installationMode !== null && result.installationMode !== 'authority' && result.installationMode !== 'legacy')) {
      throw cliError('INVALID_ARGUMENT');
    }
  } else if (result.recoverCameraRetiring) {
    if (!result.cameraDestination || result.archiveDestinationsFile || result.confirmPreviewDigest !== null ||
        Object.keys(result.policy).length > 0 || result.destinationIds.length > 0 ||
        result.installationMode !== null || result.installationTimezone !== null) {
      throw cliError('INVALID_ARGUMENT');
    }
    if (result.apply && !result.mountWitnessFile) throw cliError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
  } else {
    if (result.installationMode !== null && result.installationMode !== 'authority' && result.installationMode !== 'legacy') {
      throw cliError('INVALID_ARGUMENT');
    }
    if (!result.apply && result.confirmPreviewDigest !== null) throw cliError('INVALID_ARGUMENT');
    if (result.destinationIds.length && !result.archiveDestinationsFile) throw cliError('INVALID_ARGUMENT');
    if (result.mountWitnessFile && !result.cameraDestination) throw cliError('INVALID_ARGUMENT');
    if (result.cameraDestination && !result.mountWitnessFile) throw cliError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
    if (!result.archiveDestinationsFile && !result.cameraDestination) throw cliError('INVALID_ARGUMENT');
  }
  if (!APPROVED_PYTHON_BINS.has(result.pythonBin)) throw cliError('INVALID_ARGUMENT');

  const allPaths = collectConfiguredPaths(result);
  for (const value of allPaths) {
    if (value.includes('\0') || !path.isAbsolute(value) || path.resolve(value) !== value ||
        path.normalize(value) !== value) {
      throw cliError('INVALID_ARGUMENT');
    }
  }
  if (result.auditDir) {
    const dataRoots = [
      ...result.cameraScratchDirs, result.cameraDestination, result.restoreStagingDir,
      result.exportStagingDir, result.scheduleStateDir, result.archiveDestinationsFile,
      result.mountWitnessFile
    ].filter(Boolean);
    if (dataRoots.some(root => pathsOverlap(result.auditDir, root, path))) {
      throw cliError('INVALID_ARGUMENT');
    }
  }
  return result;
}

function collectConfiguredPaths(options, extraPaths = []) {
  return [...new Set([
    options.archiveDestinationsFile, ...options.cameraScratchDirs,
    options.cameraDestination, options.restoreStagingDir,
    options.exportStagingDir, options.scheduleStateDir,
    options.mountWitnessFile, options.auditDir,
    ...extraPaths
  ].filter(v => typeof v === 'string' && v.length > 1))];
}

function readPrivateTextFile({ filePath, maxBytes = MAX_CONFIG_FILE_BYTES, fs = defaultFs, effectiveUid }) {
  const uid = typeof effectiveUid === 'function' ? effectiveUid() : process.getuid();
  const dirHandle = openStrictPrivateDir({
    root: path.dirname(filePath), fs, path, uid, allowMissing: false,
    unavailableCode: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', unavailableStatus: 409
  });
  let fd;
  try {
    const procPath = `/proc/self/fd/${dirHandle.fd}/${path.basename(filePath)}`;
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
    fd = fs.openSync(procPath, flags);
    const stat = fs.fstatSync(fd, { bigint: true });
    const lstat = fs.lstatSync(procPath, { bigint: true });
    if (!privateStat(stat, uid) || Number(stat.nlink) !== 1 ||
        stat.size <= 0n || stat.size > BigInt(maxBytes) || !sameStat(stat, lstat)) {
      throw cliError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
    }
    const buf = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < buf.length) {
      const read = fs.readSync(fd, buf, offset, buf.length - offset, offset);
      if (!Number.isInteger(read) || read <= 0) throw cliError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
      offset += read;
    }
    if (!sameStat(stat, fs.fstatSync(fd, { bigint: true })) ||
        !sameStat(stat, fs.lstatSync(procPath, { bigint: true }))) {
      throw cliError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
    }
    dirHandle.assertPlacement();
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (error) {
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw cliError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) { /* best effort */ } }
    try { dirHandle.close(); } catch (_) { /* best effort */ }
  }
}

function loadArchiveDestinationsSnapshot(options, { fs = defaultFs, effectiveUid, readMountInfo } = {}) {
  const excludedRoots = [
    options.auditDir, options.restoreStagingDir, options.exportStagingDir,
    options.scheduleStateDir, options.cameraDestination, ...options.cameraScratchDirs
  ].filter(Boolean);
  const text = readPrivateTextFile({ filePath: options.archiveDestinationsFile, fs, effectiveUid });
  const extraPaths = [];
  try {
    const raw = JSON.parse(text);
    for (const d of raw?.destinations || []) {
      if (typeof d?.root === 'string') extraPaths.push(d.root);
      if (typeof d?.mount?.mountPoint === 'string') extraPaths.push(d.mount.mountPoint);
      if (typeof d?.mount?.source === 'string') extraPaths.push(d.mount.source);
    }
  } catch (_) { /* destinationSnapshot will fail closed below */ }
  const snapshot = destinationSnapshot({
    env: { BACKUP_DESTINATIONS_ENABLED: '1', BACKUP_DESTINATIONS_JSON: text },
    excludedRoots, fs, path,
    ...(typeof effectiveUid === 'function' ? { effectiveUid } : {}),
    ...(typeof readMountInfo === 'function' ? { readMountInfo } : {})
  });
  return { snapshot, extraPaths };
}

function verifyCameraMountWitnessReadOnly({ destRoot, mountWitnessFile, fs = defaultFs, effectiveUid, readMountInfo }) {
  const uid = typeof effectiveUid === 'function' ? effectiveUid() : process.getuid();
  const extraPaths = [];
  let handle;
  try {
    const rawText = readPrivateTextFile({ filePath: mountWitnessFile, fs, effectiveUid });
    const witness = JSON.parse(rawText);
    if (!witness || typeof witness !== 'object' || Array.isArray(witness) ||
        Object.keys(witness).sort().join(',') !== CAMERA_WITNESS_KEYS.join(',') ||
        CAMERA_WITNESS_KEYS.some(k => typeof witness[k] !== 'string' || !witness[k])) {
      return { ok: false, extraPaths };
    }
    extraPaths.push(witness.mount_point, witness.source);
    handle = openStrictPrivateDir({
      root: destRoot, fs, path, uid, allowMissing: false,
      unavailableCode: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', unavailableStatus: 409
    });
    const fdinfo = fs.readFileSync(`/proc/self/fdinfo/${handle.fd}`, 'utf8');
    const mntMatch = /^mnt_id:\s*(\d+)\s*$/m.exec(fdinfo);
    if (!mntMatch) return { ok: false, extraPaths };
    const mountId = mntMatch[1];
    const mountText = typeof readMountInfo === 'function'
      ? readMountInfo('/proc/self/mountinfo')
      : fs.readFileSync('/proc/self/mountinfo', 'utf8');
    const matchingLines = String(mountText || '').split('\n').filter(line => line.split(' ')[0] === mountId);
    if (matchingLines.length !== 1) return { ok: false, extraPaths };
    const parsed = parseMountInfo(matchingLines[0]);
    if (!parsed || parsed.length !== 1) return { ok: false, extraPaths };
    const info = parsed[0];
    const ok = info.mountPoint === witness.mount_point &&
      info.root === witness.root &&
      info.fsType === witness.fs_type &&
      info.source === witness.source &&
      info.majorMinor === witness.major_minor;
    return { ok, extraPaths };
  } catch (_) {
    return { ok: false, extraPaths };
  } finally {
    if (handle) { try { handle.close(); } catch (_) { /* best effort */ } }
  }
}

function assertExistingSafeContentionDir(dirPath, { fs = defaultFs, effectiveUid } = {}) {
  const uid = typeof effectiveUid === 'function' ? effectiveUid() : process.getuid();
  let handle;
  try {
    handle = openStrictPrivateDir({
      root: dirPath, fs, path, uid, allowMissing: false,
      unavailableCode: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', unavailableStatus: 409
    });
    handle.assertPlacement();
  } finally {
    if (handle) { try { handle.close(); } catch (_) { /* best effort */ } }
  }
}

function buildCliJournalPorts(options, { requireExisting = false, fs = defaultFs, effectiveUid } = {}) {
  let destinationJournal = null;
  if (options.exportStagingDir) {
    let pinnedIdentity = null;
    const readCombined = () => {
      if (requireExisting) assertExistingSafeContentionDir(options.exportStagingDir, { fs, effectiveUid });
      const journal = createBackupDestinationJournal({ stagingDir: options.exportStagingDir, fs, path });
      const st = journal.loadBeforeCleanup();
      if (requireExisting && pinnedIdentity && (!st.stagingIdentity ||
          pinnedIdentity.dev !== st.stagingIdentity.dev || pinnedIdentity.ino !== st.stagingIdentity.ino ||
          pinnedIdentity.uid !== st.stagingIdentity.uid || pinnedIdentity.mode !== st.stagingIdentity.mode)) {
        return {
          status: Object.freeze({ loaded: true, blocked: true, preserveAll: true, hasSourceHolds: true }),
          pending: Object.freeze([])
        };
      }
      if (!pinnedIdentity && st.stagingIdentity) pinnedIdentity = st.stagingIdentity;
      return {
        status: journal.status(),
        pending: st.blocked ? Object.freeze([]) : journal.listPending()
      };
    };
    destinationJournal = Object.freeze({
      snapshot: () => readCombined(),
      status: () => readCombined().status,
      listPending: () => {
        const combined = readCombined();
        if (combined.status.blocked) throw new Error('destination journal unavailable');
        return combined.pending;
      }
    });
  }
  let inspectScheduleStatus = null;
  if (options.scheduleStateDir) {
    inspectScheduleStatus = () => {
      if (requireExisting) {
        try { assertExistingSafeContentionDir(options.scheduleStateDir, { fs, effectiveUid }); }
        catch (_) { return { schedule_enabled: true, state: 'journal-unavailable', history_visibility: 'unavailable' }; }
      }
      const read = readScheduleJournalReadOnly({ stateDir: options.scheduleStateDir });
      if (!read.ok) return { schedule_enabled: true, state: 'journal-unavailable', history_visibility: 'unavailable' };
      const st = read.state;
      const fenced = Boolean(read.restoreFenceMarker || st?.restoreFenced);
      if (!st) return fenced ? { schedule_enabled: false, state: 'restore-fenced', restore_fenced: true } : { schedule_enabled: false, state: 'disabled' };
      const latest = st.latestVerifiedCycle;
      return {
        schedule_enabled: true,
        state: fenced ? 'restore-fenced' : (st.reconciliationLatched ? 'reconciliation-required' : st.activeCycle ? 'running' : 'ready'),
        restore_fenced: fenced, history_visibility: 'inspected',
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

function redactDestinationIdentifier(value) {
  if (typeof value !== 'string' || !value) return value;
  if (UUID_RE.test(value)) return value;
  if (DEST_ID_UNSEPARATED_MAC_RE.test(value) || SENSITIVE_LEAK_PATTERNS.some(p => p.test(value))) {
    return '<REDACTED_DEST_ID>';
  }
  return value;
}

function redactScopeId(scopeId, destinationId) {
  if (typeof scopeId !== 'string' || !scopeId) return scopeId;
  if (scopeId.startsWith('dest:')) {
    const raw = scopeId.slice('dest:'.length);
    const safe = redactDestinationIdentifier(raw);
    return `dest:${safe}`;
  }
  if (scopeId.startsWith('archive:')) {
    const raw = scopeId.slice('archive:'.length);
    const safe = redactDestinationIdentifier(raw);
    return `archive:${safe}`;
  }
  const safeDest = redactDestinationIdentifier(destinationId);
  if (safeDest === '<REDACTED_DEST_ID>' && destinationId && scopeId.includes(destinationId)) {
    return scopeId.split(destinationId).join('<REDACTED_DEST_ID>');
  }
  return redactDestinationIdentifier(scopeId) === '<REDACTED_DEST_ID>' ? '<REDACTED_SCOPE_ID>' : scopeId;
}

function redactReportScopes(report) {
  if (!report || typeof report !== 'object' || !Array.isArray(report.scopes)) return report;
  return {
    ...report,
    scopes: report.scopes.map(scope => {
      const safeDestId = scope.destination_id ? redactDestinationIdentifier(scope.destination_id) : scope.destination_id;
      const safeScopeId = redactScopeId(scope.scope_id, scope.destination_id);
      const next = {
        ...scope,
        scope_id: safeScopeId,
        destination_id: safeDestId
      };
      if (Object.hasOwn(scope, 'destination_label')) {
        next.destination_label = safeDestId ||
          (scope.category === 'raw_camera_media' ? 'camera' : 'application_archives');
      }
      if (Array.isArray(scope.unverified_entries)) {
        next.unverified_entries = scope.unverified_entries.map(entry => (
          Object.hasOwn(entry, 'leaf')
            ? { ...entry, leaf: redactDiagnosticLeaf(entry.leaf) }
            : entry
        ));
      }
      return next;
    })
  };
}

function redactDryRunReport(preview) {
  return {
    ...redactReportScopes(preview),
    dry_run: true
  };
}

function hasSensitiveLeak(serializedJson, configuredPaths) {
  for (const hostPath of configuredPaths) {
    if (hostPath.length > 1 && serializedJson.includes(hostPath)) return true;
  }
  for (const pattern of SENSITIVE_LEAK_PATTERNS) {
    if (pattern.test(serializedJson)) return true;
  }
  return false;
}

function assertNoSensitiveLeak(serializedJson, configuredPaths, errorCode = 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE') {
  if (hasSensitiveLeak(serializedJson, configuredPaths)) {
    throw cliError(errorCode);
  }
}

function failClosedScope(category, scopeId, destinationId, label, reason, anchorsInspected) {
  return {
    category, scope_id: scopeId, destination_id: destinationId, destination_label: label,
    status: reason, fail_closed_reason: reason, verification_mode: 'receipt_metadata_only',
    points: [], unverified_entries: [], pinned_ids: [], active_anchors: [],
    required_latest_point_id: null, restore_anchors_inspected: anchorsInspected
  };
}

function validateDryRunRequest(options, categories, nowMs) {
  const input = {
    policy: options.policy.resolved_cutoff_iso !== undefined
      ? { keep_last: options.policy.keep_last, keep_days: options.policy.keep_days, older_than_iso: options.policy.older_than_iso }
      : options.policy,
    categories,
    ...(options.destinationIds.length ? { destination_ids: options.destinationIds } : {}),
    pinned_point_ids: options.pins,
    active_restore_anchors: options.anchors
  };
  const base = validatePreviewRequest(input, nowMs);
  if (options.policy.resolved_cutoff_iso === undefined) return base;
  const policy = validateApplyPolicy(options.policy, nowMs);
  return Object.freeze({ ...base, policy });
}

function runDryRun(options, nowMs, journalPorts, { archiveLoaded, cameraWitnessCheck, fs = defaultFs, effectiveUid, readMountInfo } = {}) {
  const categories = [];
  if (options.archiveDestinationsFile) categories.push('application_archives');
  if (options.cameraDestination) categories.push('raw_camera_media');
  const request = validateDryRunRequest(options, categories, nowMs);
  const restore = inspectActiveRestoreAnchorsReadOnly({
    restoreStagingDir: options.restoreStagingDir,
    cameraScratchDirs: options.cameraScratchDirs
  });
  const journalAnchors = inspectScheduleAndDeliveryAnchorsReadOnly(journalPorts);
  const scopes = [];
  if (options.archiveDestinationsFile) {
    const snap = archiveLoaded.snapshot;
    if (snap.state !== 'available' || !Array.isArray(snap.destinations)) {
      scopes.push(failClosedScope('application_archives', 'dest:invalid', null,
        'Application Archives', 'destination_config_invalid', Boolean(options.restoreStagingDir)));
    } else {
      const selected = request.destination_ids
        ? request.destination_ids.map(id => snap.destinations.find(d => d.id === id) || { id, label: id, state: 'unavailable' })
        : snap.destinations;
      if (!selected.length) {
        scopes.push(failClosedScope('application_archives', 'dest:none', null,
          'Application Archives', null, Boolean(options.restoreStagingDir)));
        scopes[scopes.length - 1].status = 'not_configured';
      }
      for (const destination of selected) {
        if (destination.state !== 'available') {
          scopes.push(failClosedScope('application_archives', `dest:${destination.id}`, destination.id,
            destination.label || destination.id, 'destination_unavailable', Boolean(options.restoreStagingDir)));
        } else {
          scopes.push(inspectArchiveDestinationReadOnly({
            destination,
            openDestination: d => openDestinationRoot({
              destination: d, fs, path,
              ...(typeof effectiveUid === 'function' ? { effectiveUid } : {}),
              ...(typeof readMountInfo === 'function' ? { readMountInfo } : {})
            }),
            enforceDestinationId: true,
            latestScheduledAttemptId: journalAnchors.latestScheduledDestinationId === destination.id
              ? journalAnchors.latestScheduledAttemptId : null,
            activeAnchors: [...restore.appAnchors, ...journalAnchors.deliveryAnchors, ...journalAnchors.scheduleAppAnchors]
          }));
        }
      }
    }
  }
  if (options.cameraDestination) {
    if (cameraWitnessCheck && !cameraWitnessCheck.ok) {
      scopes.push(failClosedScope('raw_camera_media', 'camera', null, 'camera',
        'destination_unavailable', options.cameraScratchDirs.length > 0));
    } else {
      scopes.push(inspectRawCameraDestReadOnly({
        destRoot: options.cameraDestination, scopeId: 'camera', destinationLabel: 'camera',
        mountWitnessFile: options.mountWitnessFile, readMountInfo,
        latestScheduledRunId: journalAnchors.latestScheduledRunId,
        activeAnchors: [...restore.cameraAnchors, ...journalAnchors.scheduleCameraAnchors]
      }));
    }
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
  const evaluated = evaluateRetentionPreview({ request, scopes, nowMs });
  return redactDryRunReport(evaluated);
}

function validateApplyContentionFlags(options, ioOpts) {
  if (!options.confirmPreviewDigest) throw cliError('BACKUP_RETENTION_CONFIRMATION_REQUIRED');
  if (!options.auditDir) throw cliError('BACKUP_RETENTION_AUDIT_UNAVAILABLE');
  if (options.archiveDestinationsFile && !options.restoreStagingDir) throw cliError('INVALID_ARGUMENT');
  if (options.cameraDestination && !options.cameraScratchDirs.length) throw cliError('INVALID_ARGUMENT');
  if (options.archiveDestinationsFile && !options.exportStagingDir) {
    throw cliError('INVALID_ARGUMENT');
  }
  if (!options.scheduleStateDir) throw cliError('INVALID_ARGUMENT');

  const suppliedContentionRoots = [
    options.restoreStagingDir,
    ...options.cameraScratchDirs,
    options.exportStagingDir,
    options.scheduleStateDir
  ].filter(Boolean);
  for (const dirPath of suppliedContentionRoots) {
    assertExistingSafeContentionDir(dirPath, ioOpts);
  }
}

function buildArchiveApplyTargets(options, archiveLoaded, request, ioOpts) {
  if (!options.archiveDestinationsFile) return { earlyFailure: false, destinations: [] };
  const snap = archiveLoaded.snapshot;
  if (snap.state !== 'available' || !Array.isArray(snap.destinations)) {
    return { earlyFailure: true, destinations: [] };
  }
  const selected = request.destination_ids
    ? request.destination_ids.map(id => snap.destinations.find(d => d.id === id) || { id, state: 'unavailable' })
    : snap.destinations;
  const openDest = d => openDestinationRoot({
    destination: d, fs: ioOpts.fs, path,
    ...(typeof ioOpts.effectiveUid === 'function' ? { effectiveUid: ioOpts.effectiveUid } : {}),
    ...(typeof ioOpts.readMountInfo === 'function' ? { readMountInfo: ioOpts.readMountInfo } : {})
  });
  return {
    earlyFailure: false,
    destinations: selected,
    openDestination: openDest,
    enforceDestinationId: true,
    verifyConfigUnchanged: () => {
      try {
        const fresh = loadArchiveDestinationsSnapshot(options, ioOpts);
        return fresh.snapshot.state === 'available' && fresh.snapshot.revision === snap.revision;
      } catch (_) { return false; }
    }
  };
}

function resolveCliRuntimeSettings(options, env = {}) {
  let authorityEnabled;
  if (options.installationMode === 'authority') authorityEnabled = true;
  else if (options.installationMode === 'legacy') authorityEnabled = false;
  else {
    try {
      authorityEnabled = evergreenCutover(env?.EVERGREEN_CUTOVER).baseline_migration === true;
    } catch (_) {
      throw cliError('INVALID_ARGUMENT');
    }
  }
  let installationTimezone;
  try {
    const rawTz = options.installationTimezone !== null ? options.installationTimezone : env?.TZ;
    if (typeof rawTz === 'string' && rawTz.includes('\0')) throw new Error('null byte');
    installationTimezone = resolveInstallationTimezone(rawTz);
  } catch (_) {
    throw cliError('INVALID_ARGUMENT');
  }
  return { authorityEnabled, installationTimezone };
}

function recordRecoveredCameraPoints(scopeState, payload, retiringId, retiringSha) {
  scopeState.pending_point = null;
  scopeState.surviving_verified = payload.surviving_points_verified || 0;
  scopeState.reclaimed_bytes = payload.reclaimed_bytes || 0;
  scopeState.preserved_shared_links = payload.preserved_shared_links || 0;
  for (const rec of payload.recovered_points || []) {
    scopeState.deleted_points.push({
      point_id: rec.run_id || retiringId || '', category: 'raw_camera_media', source_kind: 'raw_camera_point',
      sha256: null, manifest_sha256: retiringSha,
      reclaimed_bytes: rec.reclaimed_bytes || 0, preserved_shared_links: rec.preserved_shared_links || 0
    });
  }
}

async function runCameraRetiringRecoveryCli({ options, now, repoRoot, signal, ioOpts,
  invokeCameraFn = invokeCameraWithVerifiedSource, createAuditStoreFn = createBackupRetentionAuditStore }) {
  const { fs, effectiveUid } = ioOpts;
  const uid = typeof effectiveUid === 'function' ? effectiveUid() : process.getuid();
  const timeoutMs = (options.scrubTimeoutSeconds !== null ? options.scrubTimeoutSeconds : 600) * 1000;
  const wallSeconds = timeoutMs >= 10000 ? Math.floor(timeoutMs / 1000) - 5 : Math.max(1, Math.floor(timeoutMs / 1000));
  const baseSchedule = {
    pythonBin: options.pythonBin, scriptMode: 'module', zipappPath: null, zipappSha256: null,
    timezone: 'Etc/UTC', mountWitnessFile: options.mountWitnessFile || null,
    camera: { dest: options.cameraDestination, sourceMode: 'local', mountWitnessFile: options.mountWitnessFile || null }
  };
  const runChild = async (pruneOpts, auditRunLockFd = null, scheduleFenceFd = null) => invokeCameraFn({
    schedule: { ...baseSchedule, prune: { ...pruneOpts, wallSeconds } },
    repoRoot, excludedRoots: options.auditDir ? [options.auditDir] : [],
    buildArgsFn: buildCameraPruneArgs, runCameraCliFn: runCameraCli,
    timeoutMs, signal, includeStdoutOnError: true,
    ...(auditRunLockFd !== null ? { auditRunLockFd } : {}),
    ...(scheduleFenceFd !== null ? { scheduleFenceFd } : {}),
    fs, path, crypto, effectiveUid: () => uid
  });
  if (!options.apply) {
    try {
      let dryAnchors = options.anchors;
      if (options.scheduleStateDir) {
        const dryPorts = buildCliJournalPorts(options, { requireExisting: false, ...ioOpts });
        const dryJAnchors = inspectScheduleAndDeliveryAnchorsReadOnly({
          destinationJournal: null, inspectScheduleStatus: dryPorts.inspectScheduleStatus
        });
        if (dryJAnchors.latestScheduledRunId) {
          dryAnchors = [...new Set([...(options.anchors || []), dryJAnchors.latestScheduledRunId])];
        }
      }
      const { parsed } = await runChild({
        recoverRetiring: true, apply: false, pins: options.pins, activeAnchors: dryAnchors,
        cameraScratchDirs: options.cameraScratchDirs
      });
      return { ...parsed, recover_camera_retiring: true };
    } catch (err) {
      throw mapCameraPruneError(err?.code);
    }
  }
  if (!options.auditDir) throw cliError('BACKUP_RETENTION_AUDIT_UNAVAILABLE');
  if (!options.cameraScratchDirs.length || !options.scheduleStateDir) throw cliError('INVALID_ARGUMENT');
  for (const dirPath of [...options.cameraScratchDirs, options.scheduleStateDir]) {
    assertExistingSafeContentionDir(dirPath, ioOpts);
  }
  const journalPorts = buildCliJournalPorts(options, { requireExisting: true, ...ioOpts });
  const schedFence = await acquireDirectoryFenceAsync({
    root: options.scheduleStateDir, shared: true, fs, path, effectiveUid: () => uid,
    allowMissing: false, conflictCode: 'BACKUP_RETENTION_ACTIVE_CONTENTION', conflictStatus: 409,
    unavailableCode: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', unavailableStatus: 409
  });
  let runLock = null;
  let intentRecorded = false;
  let outcomeRecorded = false;
  try {
    const readFreshScheduleAnchors = () => {
      schedFence.assertPlacement();
      const fresh = inspectScheduleAndDeliveryAnchorsReadOnly({
        destinationJournal: null, inspectScheduleStatus: journalPorts.inspectScheduleStatus
      });
      if (fresh.scheduleUnavailable || fresh.scheduleRestoreFenced || fresh.scheduleActiveRunUnresolved || fresh.scheduleCameraAnchors.length > 0) {
        throw cliError('BACKUP_RETENTION_ACTIVE_CONTENTION');
      }
      return fresh;
    };
    const jAnchors = readFreshScheduleAnchors();
    const effectiveAnchors = [...new Set([
      ...(options.anchors || []),
      ...(jAnchors.latestScheduledRunId ? [jAnchors.latestScheduledRunId] : [])
    ])];
    let dry;
    try {
      const rawDry = (await runChild({
        recoverRetiring: true, apply: false, pins: options.pins, activeAnchors: effectiveAnchors,
        cameraScratchDirs: options.cameraScratchDirs
      })).parsed;
      dry = validateCameraRecoveryPayload(rawDry, { expectDryRun: true, expectSuccess: true });
      if (!dry) throw cliError('BACKUP_RETENTION_APPLY_UNAVAILABLE');
    } catch (err) { throw err?.code?.startsWith('BACKUP_RETENTION_') ? err : mapCameraPruneError(err?.code); }
    const assertScheduleUnchanged = () => {
      const rechecked = readFreshScheduleAnchors();
      if (rechecked.latestScheduledRunId !== jAnchors.latestScheduledRunId) {
        throw cliError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
      }
    };
    assertScheduleUnchanged();
    const retiringId = Array.isArray(dry?.retiring_points) && dry.retiring_points.length === 1
      ? dry.retiring_points[0] : null;
    const retiringSha = typeof dry?.retiring_manifest_sha256 === 'string' ? dry.retiring_manifest_sha256 : null;
    const auditStore = createAuditStoreFn({ auditDir: options.auditDir, fs, path, effectiveUid });
    const applyId = crypto.randomUUID();
    const startedAt = new Date(now()).toISOString();
    runLock = auditStore.acquireRunLock(applyId);
    const scopeState = {
      category: 'raw_camera_media', scope_id: 'camera:default', destination_id: null, status: 'in_progress',
      surviving_verified: 0, reclaimed_bytes: 0, preserved_shared_links: 0,
      planned_candidates: retiringId ? [{
        point_id: retiringId, category: 'raw_camera_media', source_kind: 'raw_camera_point',
        sha256: null, manifest_sha256: retiringSha
      }] : [],
      pending_point: retiringId ? {
        point_id: retiringId, category: 'raw_camera_media', source_kind: 'raw_camera_point',
        sha256: null, manifest_sha256: retiringSha
      } : null,
      deleted_points: [], preserved_points: [], failed_points: []
    };
    const buildRec = (status, errorCode = null, completedAt = null) => sanitizeAuditRecord({
      apply_id: applyId, status, error_code: errorCode, started_at: startedAt, completed_at: completedAt,
      preview_digest: '0'.repeat(64), actor_id: null, interface_kind: 'cli', policy: {},
      totals: {
        scopes_applied: scopeState.deleted_points.length > 0 ? 1 : 0,
        deleted_points: scopeState.deleted_points.length, preserved_points: 0,
        failed_points: scopeState.failed_points.length, reclaimed_bytes: scopeState.reclaimed_bytes,
        surviving_verified: scopeState.surviving_verified, preserved_shared_links: scopeState.preserved_shared_links
      },
      scopes: [scopeState]
    });
    await auditStore.recordIntent(buildRec('in_progress'), {
      beforeWrite: () => {
        if (signal?.aborted) throw cliError('BACKUP_RETENTION_APPLY_UNAVAILABLE');
        assertScheduleUnchanged();
      }
    });
    intentRecorded = true;
    assertScheduleUnchanged();
    let parsed;
    try {
      const rawParsed = (await runChild({
        recoverRetiring: true, apply: true, applyId, auditDir: options.auditDir,
        scheduleStateDir: options.scheduleStateDir, pins: options.pins,
        activeAnchors: effectiveAnchors, cameraScratchDirs: options.cameraScratchDirs
      }, runLock.fd, schedFence.fd)).parsed;
      parsed = validateCameraRecoveryPayload(rawParsed, {
        expectedRetiringId: retiringId, expectedRetiringSha: retiringSha, expectDryRun: false, expectSuccess: true
      });
      if (!parsed) throw Object.assign(new Error('invalid camera recovery output'), { code: 'PRUNE_IO_FAILED', rawStdout: '' });
    } catch (childErr) {
      const mapped = mapCameraPruneError(childErr?.code);
      let rawPartial = null;
      if (typeof childErr?.rawStdout === 'string' && childErr.rawStdout.trim()) {
        try { rawPartial = JSON.parse(childErr.rawStdout.trim().split('\n').pop()); } catch (_) { rawPartial = null; }
      }
      const completedOutput = validateCameraRecoveryPayload(rawPartial, {
        expectedRetiringId: retiringId, expectedRetiringSha: retiringSha, expectDryRun: false, expectSuccess: true
      });
      const partial = completedOutput || validateCameraRecoveryPayload(rawPartial, {
        expectedRetiringId: retiringId, expectedRetiringSha: retiringSha, expectDryRun: false, expectSuccess: false
      });
      if (partial === null) {
        // Child exited without valid structured JSON: mutation progress is unknown!
        const reconciled = retiringId ? reconcileCameraDestAfterIncompleteChild({
          destRoot: options.cameraDestination,
          candidates: [{ point_id: retiringId, manifest_sha256: retiringSha }],
          activePointId: retiringId, errorCode: mapped.code, fs, path, effectiveUid: () => uid
        }) : null;
        const recFailed = reconciled?.failed_points?.[0];
        scopeState.status = 'partial_failure';
        scopeState.failed_points.push({
          point_id: retiringId || '', category: 'raw_camera_media', source_kind: 'raw_camera_point',
          sha256: null, manifest_sha256: retiringSha, error_code: mapped.code,
          retired: Boolean(recFailed?.retired ?? true), files_unlinked: 0, mutation_uncertain: true
        });
        const finalRec = buildRec('partial_failure', mapped.code, new Date(now()).toISOString());
        const outErr = mapped.code === 'BACKUP_RETENTION_DISK_FULL'
          ? cliError('BACKUP_RETENTION_DISK_FULL') : cliError('BACKUP_RETENTION_APPLY_PARTIAL');
        outErr.partialApply = Object.freeze({ ...finalRec, audit_persisted: false });
        throw outErr;
      }
      let mutated;
      if (completedOutput) {
        recordRecoveredCameraPoints(scopeState, completedOutput, retiringId, retiringSha);
        mutated = scopeState.deleted_points.length > 0 || scopeState.reclaimed_bytes > 0;
        scopeState.status = mutated ? 'partial_failure' : 'failed';
      } else {
        scopeState.pending_point = null;
        mutated = Boolean(partial.mutated);
        scopeState.reclaimed_bytes = partial.reclaimed_bytes || 0;
        scopeState.preserved_shared_links = partial.preserved_shared_links || 0;
        scopeState.surviving_verified = partial.surviving_points_verified || 0;
        scopeState.status = mutated ? 'partial_failure' : 'failed';
        scopeState.failed_points.push({
          point_id: retiringId || '', category: 'raw_camera_media', source_kind: 'raw_camera_point',
          sha256: null, manifest_sha256: retiringSha, error_code: mapped.code,
          retired: true, files_unlinked: partial.failed_points?.[0]?.files_unlinked || 0,
          ...(partial.mutation_uncertain ? { mutation_uncertain: true } : {})
        });
      }
      const finalRec = buildRec(scopeState.status, mapped.code, new Date(now()).toISOString());
      let persisted = false;
      try { await auditStore.recordOutcome(applyId, finalRec); persisted = true; outcomeRecorded = true; }
      catch (_) { /* preserve primary failure */ }
      const outErr = mutated
        ? (mapped.code === 'BACKUP_RETENTION_DISK_FULL' ? cliError('BACKUP_RETENTION_DISK_FULL') : cliError('BACKUP_RETENTION_APPLY_PARTIAL'))
        : mapped;
      if (mutated) outErr.partialApply = Object.freeze({ ...finalRec, audit_persisted: persisted });
      throw outErr;
    }
    recordRecoveredCameraPoints(scopeState, parsed, retiringId, retiringSha);
    scopeState.status = scopeState.deleted_points.length > 0 ? 'applied' : 'noop';
    const completedRec = buildRec(scopeState.status, null, new Date(now()).toISOString());
    try {
      await auditStore.recordOutcome(applyId, completedRec);
      outcomeRecorded = true;
    } catch (outcomeErr) {
      const outErr = outcomeErr?.code === 'BACKUP_RETENTION_DISK_FULL'
        ? cliError('BACKUP_RETENTION_DISK_FULL') : cliError('BACKUP_RETENTION_AUDIT_UNAVAILABLE');
      outErr.auditPersisted = false;
      if (scopeState.deleted_points.length > 0 || scopeState.reclaimed_bytes > 0) {
        outErr.partialApply = Object.freeze({ ...completedRec, audit_persisted: false });
      }
      throw outErr;
    }
    return { ...parsed, recover_camera_retiring: true, apply_id: applyId, audit_persisted: true };
  } finally {
    try { schedFence.close(); } catch (_) { /* best effort */ }
    if (runLock) { try { runLock.close({ unlink: !intentRecorded || outcomeRecorded }); } catch (_) { /* best effort */ } }
  }
}

async function runRetentionApplyCli({ args = process.argv.slice(2), stdout = process.stdout,
  stderr = process.stderr, now = Date.now, repoRoot = REPO_ROOT, proc = process,
  env = proc?.env || process.env,
  fs = defaultFs, effectiveUid, readMountInfo,
  executeRetentionApplyFn = executeRetentionApply } = {}) {
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  const hasSignals = typeof proc?.on === 'function' && typeof proc?.off === 'function';
  if (hasSignals) { proc.on('SIGINT', onSignal); proc.on('SIGTERM', onSignal); }
  let configuredPaths = [];
  const ioOpts = { fs, effectiveUid, readMountInfo };
  try {
    const options = parseApplyCliArgs(args);
    configuredPaths = collectConfiguredPaths(options);
    const nowMs = resolveNowMs(options, now);
    if (options.reconcileInterrupted) {
      const auditStore = createBackupRetentionAuditStore({ auditDir: options.auditDir, fs, path, effectiveUid });
      if (!options.apply) {
        if (controller.signal.aborted) throw cliError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
        const interrupted = auditStore.listInterrupted();
        const filtered = options.reconcileApplyId
          ? interrupted.filter(r => r.apply_id === options.reconcileApplyId) : interrupted;
        const out = canonicalJson({
          ok: true, dry_run: true, reconcile_interrupted: true,
          interrupted_count: filtered.length,
          interrupted: filtered.map(r => ({ apply_id: r.apply_id, status: r.status, started_at: r.started_at, totals: r.totals }))
        });
        assertNoSensitiveLeak(out, configuredPaths, 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
        stdout.write(`${out}\n`);
        return 0;
      }
      const outcome = await auditStore.reconcileInterrupted({
        applyId: options.reconcileApplyId, actorId: null, interfaceKind: 'cli', nowFn: now,
        beforeWrite: () => {
          if (controller.signal.aborted) throw cliError('BACKUP_RETENTION_APPLY_UNAVAILABLE');
        }
      });
      const out = canonicalJson({
        ok: true, dry_run: false, reconcile_interrupted: true,
        reconciled_count: outcome.reconciled.length,
        remaining_in_progress: outcome.remaining_in_progress,
        reconciled: outcome.reconciled.map(r => ({
          apply_id: r.apply_id, status: r.status, error_code: r.error_code,
          reconciled_at: r.reconciled_at, totals: r.totals
        }))
      });
      assertNoSensitiveLeak(out, configuredPaths, 'BACKUP_RETENTION_APPLY_UNAVAILABLE');
      stdout.write(`${out}\n`);
      return 0;
    }
    const archiveLoaded = options.archiveDestinationsFile
      ? loadArchiveDestinationsSnapshot(options, ioOpts) : null;
    if (archiveLoaded) {
      configuredPaths = collectConfiguredPaths(options, archiveLoaded.extraPaths);
    }
    if (options.recoverArchiveQuarantine) {
      if (controller.signal.aborted) {
        throw cliError(options.apply ? 'BACKUP_RETENTION_APPLY_UNAVAILABLE' : 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
      }
      const archiveTargets = buildArchiveApplyTargets(
        options, archiveLoaded,
        { destination_ids: options.destinationIds.length ? options.destinationIds : null },
        ioOpts
      );
      if (archiveTargets.earlyFailure || !archiveTargets.destinations.length ||
          archiveTargets.destinations.some(d => !d || d.state !== 'available')) {
        throw cliError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
      }
      let runtimeSettings = { authorityEnabled: true, installationTimezone: 'Etc/UTC' };
      let journalPorts = { destinationJournal: null, inspectScheduleStatus: null };
      let auditStore = null;
      if (options.apply) {
        if (!options.auditDir) throw cliError('BACKUP_RETENTION_AUDIT_UNAVAILABLE');
        if (!options.restoreStagingDir || !options.exportStagingDir || !options.scheduleStateDir) {
          throw cliError('INVALID_ARGUMENT');
        }
        for (const dirPath of [options.restoreStagingDir, options.exportStagingDir, options.scheduleStateDir]) {
          assertExistingSafeContentionDir(dirPath, ioOpts);
        }
        runtimeSettings = resolveCliRuntimeSettings(options, env);
        journalPorts = buildCliJournalPorts(options, { requireExisting: true, ...ioOpts });
        auditStore = createBackupRetentionAuditStore({ auditDir: options.auditDir, fs, path, effectiveUid });
      }
      const recovered = await recoverArchiveQuarantine({
        destinations: archiveTargets.destinations,
        openDestination: archiveTargets.openDestination,
        apply: options.apply,
        pins: options.pins, activeAnchors: options.anchors,
        restoreStagingDir: options.restoreStagingDir,
        scheduleStateDir: options.scheduleStateDir,
        destinationJournal: journalPorts.destinationJournal,
        inspectScheduleStatus: journalPorts.inspectScheduleStatus,
        verifyConfigUnchanged: archiveTargets.verifyConfigUnchanged,
        auditStore, interfaceKind: 'cli', actorId: null,
        authorityEnabled: runtimeSettings.authorityEnabled,
        installationTimezone: runtimeSettings.installationTimezone,
        ...(options.scrubTimeoutSeconds !== null ? { scrubTimeoutMs: options.scrubTimeoutSeconds * 1000 } : {}),
        signal: controller.signal, nowFn: now, fs, path, effectiveUid
      });
      const out = canonicalJson({
        ...recovered,
        recover_archive_quarantine: true,
        destinations: recovered.destinations.map(r => ({
          ...r, destination_id: redactDestinationIdentifier(r.destination_id)
        }))
      });
      if (hasSensitiveLeak(out, configuredPaths)) {
        const leakErr = cliError(options.apply ? 'BACKUP_RETENTION_APPLY_UNAVAILABLE' : 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
        if (options.apply) {
          const ref = buildValidatedAuditReference(recovered);
          if (ref) leakErr.auditReference = ref;
        }
        throw leakErr;
      }
      stdout.write(`${out}\n`);
      return 0;
    }
    const cameraWitnessCheck = (options.cameraDestination && options.mountWitnessFile)
      ? verifyCameraMountWitnessReadOnly({
        destRoot: options.cameraDestination, mountWitnessFile: options.mountWitnessFile, ...ioOpts
      })
      : null;
    if (cameraWitnessCheck) {
      configuredPaths = collectConfiguredPaths(options, [
        ...(archiveLoaded?.extraPaths || []), ...cameraWitnessCheck.extraPaths
      ]);
    }
    if (options.recoverCameraRetiring) {
      if (controller.signal.aborted) {
        throw cliError(options.apply ? 'BACKUP_RETENTION_APPLY_UNAVAILABLE' : 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
      }
      if (options.apply && cameraWitnessCheck && !cameraWitnessCheck.ok) {
        throw cliError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
      }
      const recovered = await runCameraRetiringRecoveryCli({
        options, now, repoRoot, signal: controller.signal, ioOpts
      });
      const encoded = canonicalJson(recovered);
      if (hasSensitiveLeak(encoded, configuredPaths)) {
        const leakErr = cliError(options.apply ? 'BACKUP_RETENTION_APPLY_UNAVAILABLE' : 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
        if (options.apply) {
          const ref = buildValidatedAuditReference(recovered);
          if (ref) leakErr.auditReference = ref;
        }
        throw leakErr;
      }
      stdout.write(`${encoded}\n`);
      return 0;
    }
    if (!options.apply) {
      const journalPorts = buildCliJournalPorts(options, { requireExisting: false, ...ioOpts });
      const dryRun = runDryRun(options, nowMs, journalPorts, { archiveLoaded, cameraWitnessCheck, ...ioOpts });
      const encoded = canonicalJson(dryRun);
      assertNoSensitiveLeak(encoded, configuredPaths, 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE');
      stdout.write(`${encoded}\n`);
      return 0;
    }
    validateApplyContentionFlags(options, ioOpts);
    const { authorityEnabled, installationTimezone } = resolveCliRuntimeSettings(options, env);
    if (cameraWitnessCheck && !cameraWitnessCheck.ok) {
      throw cliError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
    }
    const journalPorts = buildCliJournalPorts(options, { requireExisting: true, ...ioOpts });
    const categories = [];
    if (options.archiveDestinationsFile) categories.push('application_archives');
    if (options.cameraDestination) categories.push('raw_camera_media');

    const applyRequest = validateApplyRequest({
      policy: options.policy,
      confirm_preview_digest: options.confirmPreviewDigest,
      categories,
      ...(options.destinationIds.length ? { destination_ids: options.destinationIds } : {}),
      pinned_point_ids: options.pins,
      active_restore_anchors: options.anchors
    }, nowMs);

    const auditStore = createBackupRetentionAuditStore({ auditDir: options.auditDir, ...ioOpts });
    const archiveTargets = buildArchiveApplyTargets(options, archiveLoaded, applyRequest.previewRequest, ioOpts);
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
        timezone: installationTimezone,
        mountWitnessFile: options.mountWitnessFile
      },
      repoRoot,
      excludedRoots: [options.auditDir]
    } : { configState: null, destRoot: null, targetConfig: null };

    const result = await executeRetentionApplyFn({
      ...ioOpts,
      applyRequest, nowMs, nowFn: now, interfaceKind: 'cli', actorId: null,
      archiveTargets, cameraTarget,
      authorityEnabled,
      installationTimezone,
      restoreStagingDir: options.restoreStagingDir,
      scheduleStateDir: options.scheduleStateDir,
      requireExistingContentionRoots: true,
      requireScheduleFence: true,
      destinationJournal: journalPorts.destinationJournal,
      inspectScheduleStatus: journalPorts.inspectScheduleStatus,
      signal: controller.signal,
      ...(options.scrubTimeoutSeconds !== null ? { scrubMaxDurationMs: options.scrubTimeoutSeconds * 1000 } : {}),
      ...(options.cameraSessionTimeoutSeconds !== null
        ? { cameraSessionMaxDurationMs: options.cameraSessionTimeoutSeconds * 1000 } : {}),
      scratchContext: { resolvedScratchDirs: options.cameraScratchDirs, scratchResolveFailed: false,
        cameraAnchorsInspected: options.cameraScratchDirs.length > 0 },
      auditStore
    });
    const encoded = canonicalJson(redactReportScopes(result));
    if (hasSensitiveLeak(encoded, configuredPaths)) {
      const ref = buildValidatedAuditReference(result);
      const leakErr = cliError('BACKUP_RETENTION_APPLY_UNAVAILABLE');
      if (ref) leakErr.auditReference = ref;
      throw leakErr;
    }
    stdout.write(`${encoded}\n`);
    return 0;
  } catch (error) {
    const code = ALLOWED_CLI_ERROR_CODES.has(error?.code) ? error.code : 'BACKUP_RETENTION_APPLY_UNAVAILABLE';
    const payload = { code, ok: false };
    if (error?.auditReference) payload.audit_reference = error.auditReference;
    if (error?.partialApply) payload.partial_apply = redactReportScopes(error.partialApply);
    let encoded = canonicalJson(payload);
    if (hasSensitiveLeak(encoded, configuredPaths)) {
      const ref = error?.auditReference || buildValidatedAuditReference(error?.partialApply);
      encoded = canonicalJson({ code, ok: false, ...(ref ? { audit_reference: ref } : {}) });
    }
    stderr.write(`${encoded}\n`);
    return 1;
  } finally {
    if (hasSignals) { proc.off('SIGINT', onSignal); proc.off('SIGTERM', onSignal); }
  }
}

if (require.main === module) runRetentionApplyCli().then(code => { process.exitCode = code; });

module.exports = Object.freeze({
  parseApplyCliArgs, redactDryRunReport, hasSensitiveLeak, assertNoSensitiveLeak,
  buildValidatedAuditReference, runCameraRetiringRecoveryCli, runRetentionApplyCli
});
