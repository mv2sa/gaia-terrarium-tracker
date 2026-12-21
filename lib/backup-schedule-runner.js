'use strict';

const { manifestMembership } = require('./backup-archive-coverage');

const defaultFs = require('node:fs');
const defaultOs = require('node:os');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { spawn: defaultSpawn } = require('node:child_process');
const { CATEGORY_IDS } = require('./backup-v2-categories');
const { parseSelectionRequest } = require('./backup-v2-selection');
const { extractRawJsonDecimalField, nsToIsoInstant, computeCycleCutoff } = require('./backup-schedule-calendar');
const { publishScheduledAppArchive } = require('./backup-schedule-publication');
const { createEmptyTrack1, createEmptyTrack2 } = require('./backup-schedule-journal');
const { pathsOverlap, comparisonPath } = require('./backup-destination-config');
const { openPrivateStagingRoot, assertRootPlacement } = require('./backup-managed-export-staging');

const MAX_CHILD_OUTPUT_BYTES = 512 * 1024;
const PREFLIGHT_STATUS_TIMEOUT_MS = 30 * 1000;
const KILL_GRACE_MS = 2500;
const FIXED_CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const MODULE_WRAPPER = 'import sys; sys.path.insert(0, sys.argv.pop(1)); from raw_camera_backup.cli import main; sys.exit(main(sys.argv[1:]))';

function defaultEffectiveUid() {
  return process.getuid();
}

function runnerError(code, message, extra = {}) {
  return Object.assign(new Error(message || code), { code, ...extra });
}

function normalizeErrorCode(error, fallback = 'BACKUP_SCHEDULE_EXECUTION_FAILED') {
  const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
  return FIXED_CODE.test(code) ? code : fallback;
}

function buildMinimalChildEnv({ timezone, sourceMode, tmpDir = defaultOs.tmpdir(), homeDir = null }) {
  const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: timezone || 'Etc/UTC', TMPDIR: tmpDir };
  if (sourceMode === 'ssh' && typeof homeDir === 'string' && homeDir.length > 0) env.HOME = homeDir;
  return env;
}

function assertTrustedAncestry(targetPath, fsImpl, pathImpl, currentUid) {
  const root = pathImpl.parse(targetPath).root;
  const parts = targetPath.slice(root.length).split(pathImpl.sep).filter(Boolean);
  let cursor = root;
  for (let i = 0; i < parts.length - 1; i++) {
    cursor = pathImpl.join(cursor, parts[i]);
    const st = fsImpl.lstatSync(cursor);
    if (st.isSymbolicLink() || !st.isDirectory()) throw runnerError('BACKUP_SCHEDULE_ZIPAPP_INVALID', 'Untrusted zipapp ancestor.');
    const writable = (st.mode & 0o022) !== 0;
    const stickyRoot = st.uid === 0 && (st.mode & 0o1000) !== 0;
    const trustedOwner = st.uid === 0 || st.uid === currentUid;
    if (!trustedOwner || (writable && !stickyRoot)) {
      throw runnerError('BACKUP_SCHEDULE_ZIPAPP_INVALID', 'Zipapp ancestor directory has unsafe ownership or permissions.');
    }
  }
}

function hashOpenDescriptor(fsImpl, fd, size, cryptoImpl) {
  const hash = cryptoImpl.createHash('sha256');
  const buf = Buffer.alloc(65536);
  let offset = 0;
  while (offset < size) {
    const read = fsImpl.readSync(fd, buf, 0, Math.min(buf.length, size - offset), offset);
    if (!Number.isInteger(read) || read <= 0) throw runnerError('BACKUP_SCHEDULE_ZIPAPP_INVALID', 'Unexpected EOF reading zipapp.');
    hash.update(buf.subarray(0, read));
    offset += read;
  }
  return hash.digest('hex');
}

function verifyZipappDescriptor({
  zipappPath, zipappSha256, excludedRoots = [], keepOpenForExec = false,
  fs: fsImpl = defaultFs, path: pathImpl = defaultPath, crypto: cryptoImpl = defaultCrypto,
  effectiveUid = defaultEffectiveUid
}) {
  const uid = effectiveUid();
  let fd;
  try {
    const real = fsImpl.realpathSync(zipappPath);
    if (real !== zipappPath) throw runnerError('BACKUP_SCHEDULE_ZIPAPP_INVALID', 'Zipapp path must be canonical.');
    assertTrustedAncestry(zipappPath, fsImpl, pathImpl, uid);
    const zipComp = comparisonPath(zipappPath, fsImpl, pathImpl);
    for (const root of excludedRoots) {
      if (typeof root !== 'string' || !root) continue;
      if (pathsOverlap(zipappPath, root, pathImpl)) {
        throw runnerError('BACKUP_SCHEDULE_ZIPAPP_INVALID', 'Zipapp path must not reside inside runtime data roots.');
      }
      const rootComp = comparisonPath(root, fsImpl, pathImpl);
      if (!zipComp || !rootComp || pathsOverlap(zipComp.path, rootComp.path, pathImpl) ||
          (zipComp.identity && rootComp.identity && zipComp.identity.dev === rootComp.identity.dev &&
            zipComp.identity.ino === rootComp.identity.ino)) {
        throw runnerError('BACKUP_SCHEDULE_ZIPAPP_INVALID', 'Zipapp path aliases a protected runtime data root.');
      }
    }
    const flags = fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW |
      (keepOpenForExec ? 0 : fsImpl.constants.O_CLOEXEC);
    fd = fsImpl.openSync(zipappPath, flags);
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0 || (stat.uid !== 0 && stat.uid !== uid)) {
      throw runnerError('BACKUP_SCHEDULE_ZIPAPP_INVALID', 'Configured zipapp bundle has unsafe file permissions.');
    }
    if (fsImpl.realpathSync(`/proc/self/fd/${fd}`) !== zipappPath) {
      throw runnerError('BACKUP_SCHEDULE_ZIPAPP_INVALID', 'Zipapp identity changed while opening.');
    }
    if (zipappSha256) {
      const actual = hashOpenDescriptor(fsImpl, fd, stat.size, cryptoImpl);
      if (actual !== zipappSha256) {
        throw runnerError('BACKUP_SCHEDULE_ZIPAPP_INVALID', 'Configured zipapp bundle SHA-256 mismatch.');
      }
    }
    if (keepOpenForExec) {
      const openFd = fd;
      fd = undefined;
      return openFd;
    }
    return null;
  } catch (error) {
    if (error?.code === 'BACKUP_SCHEDULE_ZIPAPP_INVALID') throw error;
    throw runnerError('BACKUP_SCHEDULE_ZIPAPP_INVALID', 'Configured zipapp bundle is unavailable.');
  } finally {
    if (fd !== undefined) { try { fsImpl.closeSync(fd); } catch (_) {} }
  }
}

function buildPythonPrefix({ schedule, repoRoot, excludedRoots = [], zipappExecPath = null, fs: fsImpl = defaultFs, path: pathImpl = defaultPath, crypto: cryptoImpl = defaultCrypto, effectiveUid = defaultEffectiveUid }) {
  if (schedule.scriptMode === 'zipapp') {
    if (zipappExecPath) return ['-I', '-S', '-B', zipappExecPath];
    verifyZipappDescriptor({
      zipappPath: schedule.zipappPath, zipappSha256: schedule.zipappSha256,
      excludedRoots, keepOpenForExec: false, fs: fsImpl, path: pathImpl, crypto: cryptoImpl, effectiveUid
    });
    return ['-I', '-S', '-B', schedule.zipappPath];
  }
  if (typeof repoRoot !== 'string' || !repoRoot) {
    throw runnerError('BACKUP_SCHEDULE_CONFIG_INVALID', 'Repository root is required for module scriptMode.');
  }
  const moduleEntry = pathImpl.join(repoRoot, 'raw_camera_backup', 'cli.py');
  let st;
  try { st = fsImpl.lstatSync(moduleEntry); }
  catch (_) { throw runnerError('BACKUP_SCHEDULE_CAMERA_MODULE_MISSING', 'raw_camera_backup module is unavailable; use zipapp scriptMode.'); }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw runnerError('BACKUP_SCHEDULE_CAMERA_MODULE_MISSING', 'raw_camera_backup module entry is invalid.');
  }
  return ['-I', '-S', '-B', '-c', MODULE_WRAPPER, repoRoot];
}

function appendCameraCapacityArgs(args, camera) {
  if (camera.mountWitnessFile) args.push('--mount-witness-file', camera.mountWitnessFile);
  if (camera.minFreeBytes !== null) args.push('--min-free-bytes', String(camera.minFreeBytes));
  if (camera.minFreeInodes !== null) args.push('--min-free-inodes', String(camera.minFreeInodes));
  if (camera.maxAllocatedBytes !== null) args.push('--max-allocated-bytes', String(camera.maxAllocatedBytes));
  if (camera.checkQuota) args.push('--check-quota');
  if (camera.allowUnknownQuota) args.push('--allow-unknown-quota');
}

function buildCameraStatusArgs({ schedule, repoRoot, excludedRoots = [], zipappExecPath = null, fs: fsImpl, path: pathImpl, crypto: cryptoImpl, effectiveUid }) {
  return [...buildPythonPrefix({ schedule, repoRoot, excludedRoots, zipappExecPath, fs: fsImpl, path: pathImpl, crypto: cryptoImpl, effectiveUid }), 'status', '--dest', schedule.camera.dest];
}

function buildCameraPruneArgs({ schedule, repoRoot, excludedRoots = [], zipappExecPath = null,
  childAuditRunLockFd = null, childScheduleFenceFd = null, fs: fsImpl, path: pathImpl, crypto: cryptoImpl, effectiveUid }) {
  const prune = schedule.prune;
  const args = [
    ...buildPythonPrefix({ schedule, repoRoot, excludedRoots, zipappExecPath, fs: fsImpl, path: pathImpl, crypto: cryptoImpl, effectiveUid }),
    'prune', '--dest', schedule.camera.dest
  ];
  for (const id of prune.pointIds || []) args.push('--point', id);
  for (const pin of prune.pins || []) args.push(`--pin=${pin}`);
  for (const anchor of prune.activeAnchors || []) args.push(`--active-anchor=${anchor}`);
  for (const scratch of prune.cameraScratchDirs || []) args.push('--camera-scratch-dir', scratch);
  const witness = schedule.mountWitnessFile || schedule.camera?.mountWitnessFile || null;
  if (witness) args.push('--mount-witness-file', witness);
  if (prune.recoverRetiring) {
    args.push('--recover-retiring');
    if (prune.apply) {
      args.push('--apply');
      if (prune.applyId) args.push('--apply-id', prune.applyId);
      if (prune.auditDir) args.push('--audit-dir', prune.auditDir);
      if (Number.isInteger(childAuditRunLockFd) && childAuditRunLockFd >= 3) {
        args.push('--audit-run-lock-fd', String(childAuditRunLockFd));
      }
      if (prune.scheduleStateDir) args.push('--schedule-state-dir', prune.scheduleStateDir);
      if (Number.isInteger(childScheduleFenceFd) && childScheduleFenceFd >= 3) {
        args.push('--schedule-fence-fd', String(childScheduleFenceFd));
      }
    }
  } else if (prune.verifyOnly) {
    args.push('--verify-only', '--confirm-plan', prune.confirmPlan);
  } else if (prune.apply) {
    args.push('--apply', '--confirm-plan', prune.confirmPlan);
    if (prune.authorizeEachPoint) args.push('--authorize-each-point');
    if (prune.applyId) args.push('--apply-id', prune.applyId);
    if (prune.auditDir) args.push('--audit-dir', prune.auditDir);
    if (Number.isInteger(childAuditRunLockFd) && childAuditRunLockFd >= 3) {
      args.push('--audit-run-lock-fd', String(childAuditRunLockFd));
    }
    if (prune.scheduleStateDir) args.push('--schedule-state-dir', prune.scheduleStateDir);
    if (Number.isInteger(childScheduleFenceFd) && childScheduleFenceFd >= 3) {
      args.push('--schedule-fence-fd', String(childScheduleFenceFd));
    }
  }
  if (Number.isSafeInteger(prune.wallSeconds) && prune.wallSeconds > 0) {
    args.push('--wall-seconds', String(prune.wallSeconds));
  }
  return args;
}

function buildCameraBackupArgs({ schedule, repoRoot, excludedRoots = [], zipappExecPath = null, fs: fsImpl, path: pathImpl, crypto: cryptoImpl, effectiveUid }) {
  const { camera } = schedule;
  const args = [...buildPythonPrefix({ schedule, repoRoot, excludedRoots, zipappExecPath, fs: fsImpl, path: pathImpl, crypto: cryptoImpl, effectiveUid }), 'backup'];
  if (camera.sourceMode === 'local') {
    args.push('--source-dir', camera.sourceDir, '--registry-file', camera.registryFile);
  } else {
    args.push('--source-ssh', camera.sourceSsh, '--batch');
    if (camera.forcedCommand) args.push('--forced-command');
    else args.push('--remote-command', camera.remoteCommand);
    if (camera.identityFile) args.push('--identity-file', camera.identityFile);
    if (camera.knownHosts) args.push('--known-hosts', camera.knownHosts);
    if (camera.hostKeyAlias) args.push('--host-key-alias', camera.hostKeyAlias);
    if (camera.port !== null) args.push('--port', String(camera.port));
    args.push('--connect-timeout', String(camera.connectTimeout));
  }
  args.push('--dest', camera.dest, '--mode', 'auto', '--wall-seconds', String(schedule.cameraPhaseTimeoutSeconds));
  appendCameraCapacityArgs(args, camera);
  return args;
}

function isProcessGroupAlive(pid, killFn) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killFn(-pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function sendGroupSigterm(child, killFn) {
  if (!child) return;
  const target = Number.isInteger(child.pid) && child.pid > 0 ? -child.pid : null;
  if (target === null && (child.exitCode !== null || child.signalCode !== null)) return;
  try {
    if (target !== null) killFn(target, 'SIGTERM');
    else child.kill('SIGTERM');
  } catch (_) {}
}

function awaitProcessGroupEscalation(child, killFn, setTimer, graceMs) {
  const target = Number.isInteger(child?.pid) && child.pid > 0 ? -child.pid : null;
  if (target === null) {
    return new Promise(resolve => {
      setTimer(() => {
        try { child?.kill('SIGKILL'); } catch (_) {}
        resolve();
      }, graceMs);
    });
  }
  if (!isProcessGroupAlive(child.pid, killFn)) return Promise.resolve();
  // Keep timer referenced so graceful shutdown waits until surviving descendants receive SIGKILL.
  return new Promise(resolve => {
    setTimer(() => {
      try { killFn(target, 'SIGKILL'); } catch (_) {}
      resolve();
    }, graceMs);
  });
}

function parseCameraErrorCode(stderrText, fallback) {
  try {
    const parsed = JSON.parse(String(stderrText || '').trim());
    if (parsed && parsed.ok === false && typeof parsed.code === 'string' && FIXED_CODE.test(parsed.code)) {
      return parsed.code;
    }
  } catch (_) {}
  return fallback;
}

function runCameraCli({
  pythonBin, args, cwd, env, timeoutMs, signal = null, extraFds = [],
  includeStdoutOnError = false, streamEvents = false, onSpawn = null, onStdoutLine = null,
  spawn: spawnImpl = defaultSpawn, killFn = process.kill,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, killGraceMs = KILL_GRACE_MS
}) {
  if (signal?.aborted) return Promise.reject(runnerError('BACKUP_SCHEDULE_CANCELLED', 'Camera CLI aborted before start.'));
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let overflow = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let lineRemainder = '';

    let child;
    try {
      child = spawnImpl(pythonBin, args, { cwd, env, stdio: [onSpawn ? 'pipe' : 'ignore', 'pipe', 'pipe', ...extraFds], detached: true, shell: false });
    } catch (error) {
      reject(runnerError(normalizeErrorCode(error, 'BACKUP_SCHEDULE_CAMERA_SPAWN_FAILED'), 'Failed to spawn raw_camera_backup.'));
      return;
    }

    const cleanup = () => {
      clearTimeoutFn(timeoutTimer);
      // Retain any pending SIGKILL escalation so detached SSH grandchildren on separate pipes
      // are still terminated even if Python closes early.
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };
    let stopTriggered = false;
    let escalationPromise = null;
    const triggerStop = () => {
      if (!stopTriggered) {
        stopTriggered = true;
        sendGroupSigterm(child, killFn);
        escalationPromise = awaitProcessGroupEscalation(child, killFn, setTimeoutFn, killGraceMs);
      }
    };
    const onAbort = () => { aborted = true; triggerStop(); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (typeof onSpawn === 'function') onSpawn({ child, triggerStop });

    const timeoutTimer = setTimeoutFn(() => { timedOut = true; triggerStop(); }, timeoutMs);
    if (timeoutTimer && typeof timeoutTimer.unref === 'function') timeoutTimer.unref();

    child.stdout?.on('data', chunk => {
      if (streamEvents) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
        while (stdoutBytes > MAX_CHILD_OUTPUT_BYTES && stdoutChunks.length > 1) {
          stdoutBytes -= stdoutChunks.shift().length;
        }
        if (stdoutBytes > MAX_CHILD_OUTPUT_BYTES && stdoutChunks.length === 1) {
          stdoutChunks[0] = stdoutChunks[0].subarray(stdoutChunks[0].length - MAX_CHILD_OUTPUT_BYTES);
          stdoutBytes = stdoutChunks[0].length;
        }
        lineRemainder += chunk.toString('utf8');
        let nl;
        while ((nl = lineRemainder.indexOf('\n')) !== -1) {
          const line = lineRemainder.slice(0, nl);
          lineRemainder = lineRemainder.slice(nl + 1);
          if (Buffer.byteLength(line, 'utf8') > MAX_CHILD_OUTPUT_BYTES) {
            overflow = true;
            triggerStop();
            return;
          }
          if (typeof onStdoutLine === 'function' && line.trim()) onStdoutLine(line);
        }
        if (Buffer.byteLength(lineRemainder, 'utf8') > MAX_CHILD_OUTPUT_BYTES) {
          overflow = true;
          triggerStop();
        }
        return;
      }
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_CHILD_OUTPUT_BYTES) { overflow = true; triggerStop(); return; }
      stdoutChunks.push(chunk);
      if (typeof onStdoutLine === 'function') {
        lineRemainder += chunk.toString('utf8');
        let nl;
        while ((nl = lineRemainder.indexOf('\n')) !== -1) {
          const line = lineRemainder.slice(0, nl);
          lineRemainder = lineRemainder.slice(nl + 1);
          if (line.trim()) onStdoutLine(line);
        }
      }
    });
    child.stderr?.on('data', chunk => {
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_CHILD_OUTPUT_BYTES) { overflow = true; triggerStop(); return; }
      stderrChunks.push(chunk);
    });
    child.once('error', error => {
      finish(runnerError(normalizeErrorCode(error, 'BACKUP_SCHEDULE_CAMERA_SPAWN_FAILED'), 'Camera CLI process failed.'));
    });
    child.once('close', exitCode => {
      if (typeof onStdoutLine === 'function' && lineRemainder.trim()) onStdoutLine(lineRemainder);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const settleAfterStop = err => {
        escalationPromise.then(() => finish(err));
      };
      const extraOut = includeStdoutOnError ? { rawStdout: stdout } : {};
      if (aborted) return settleAfterStop(runnerError('BACKUP_SCHEDULE_CANCELLED', 'Camera CLI was cancelled.', extraOut));
      if (timedOut) return settleAfterStop(runnerError('BACKUP_SCHEDULE_CAMERA_TIMEOUT', 'Camera backup phase exceeded timeout.', extraOut));
      if (overflow) return settleAfterStop(runnerError('BACKUP_SCHEDULE_CAMERA_OUTPUT_EXCEEDED', 'Camera CLI output exceeded limit.'));
      if (exitCode !== 0) {
        return finish(runnerError(
          parseCameraErrorCode(stderr, 'BACKUP_SCHEDULE_CAMERA_FAILED'),
          'Camera backup failed.',
          extraOut
        ));
      }
      if (streamEvents) return finish(null, { parsed: null, rawStdout: stdout });
      try {
        const parsed = JSON.parse(stdout);
        return finish(null, { parsed, rawStdout: stdout });
      } catch (_) {
        return finish(runnerError('BACKUP_SCHEDULE_CAMERA_INVALID_OUTPUT', 'Camera CLI returned malformed JSON.'));
      }
    });
  });
}

function createPhaseAbortSignal(parentSignal, timeoutMs, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout) {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeoutFn(() => { timedOut = true; controller.abort(); }, timeoutMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup() {
      clearTimeoutFn(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    }
  };
}

function sameDirStat(stat, expected) {
  return Boolean(stat && expected && !stat.isSymbolicLink() && stat.isDirectory() &&
    stat.dev === expected.dev && stat.ino === expected.ino &&
    stat.uid === expected.uid && (stat.mode & 0o7777) === expected.mode);
}

function removeOwnedAttemptChildren(fsImpl, stagingFd, attemptId) {
  // Only unlink the exact two attempt-owned archive files through the pinned stagingFd.
  // Scratch directory cleanup (scheduled-<id>.d) is left strictly to createBackupArchiveToFile's
  // own exclusive-creation ownership checks so a foreign/unowned scratch directory is never deleted.
  const ownedFiles = [`scheduled-${attemptId}.zip`, `scheduled-${attemptId}.zip.tmp`];
  for (const name of ownedFiles) {
    const filePath = `/proc/self/fd/${stagingFd}/${name}`;
    try {
      const st = fsImpl.lstatSync(filePath);
      if (st.isFile() && !st.isSymbolicLink()) fsImpl.unlinkSync(filePath);
    } catch (_) {}
  }
}

function removePinnedStagingDir(fsImpl, stateRoot, stagingFd, leaf, expectedIdentity, attemptId) {
  if (!stateRoot || stateRoot.fd === undefined || !leaf || !expectedIdentity) return;
  try {
    if (stagingFd !== undefined) {
      const fdStat = fsImpl.fstatSync(stagingFd);
      if (sameDirStat(fdStat, expectedIdentity)) removeOwnedAttemptChildren(fsImpl, stagingFd, attemptId);
    }
    assertRootPlacement(fsImpl, stateRoot);
    const target = `/proc/self/fd/${stateRoot.fd}/${leaf}`;
    const stat = fsImpl.lstatSync(target);
    if (!sameDirStat(stat, expectedIdentity)) return;
    // Non-recursive rmdirSync: refuses if any foreign/unowned file exists inside the directory.
    fsImpl.rmdirSync(target);
  } catch (_) {}
}

async function invokeCameraWithVerifiedSource({
  schedule, repoRoot, excludedRoots, buildArgsFn, timeoutMs, signal,
  includeStdoutOnError = false, streamEvents = false, onSpawn = null, onStdoutLine = null,
  auditRunLockFd = null, scheduleFenceFd = null, fs: fsImpl, path: pathImpl, crypto: cryptoImpl, effectiveUid,
  spawn: spawnImpl, runCameraCliFn, tmpDir, homeDir
}) {
  let zipappFd = null;
  let zipappExecPath = null;
  if (schedule.scriptMode === 'zipapp') {
    zipappFd = verifyZipappDescriptor({
      zipappPath: schedule.zipappPath, zipappSha256: schedule.zipappSha256,
      excludedRoots, keepOpenForExec: true, fs: fsImpl, path: pathImpl, crypto: cryptoImpl, effectiveUid
    });
    zipappExecPath = '/proc/self/fd/3';
  }
  try {
    const extraFds = [];
    if (zipappFd !== null) extraFds.push(zipappFd);
    let childAuditRunLockFd = null;
    if (Number.isInteger(auditRunLockFd) && auditRunLockFd >= 0) {
      childAuditRunLockFd = 3 + extraFds.length;
      extraFds.push(auditRunLockFd);
    }
    let childScheduleFenceFd = null;
    if (Number.isInteger(scheduleFenceFd) && scheduleFenceFd >= 0) {
      childScheduleFenceFd = 3 + extraFds.length;
      extraFds.push(scheduleFenceFd);
    }
    const args = buildArgsFn({
      schedule, repoRoot, excludedRoots, zipappExecPath, childAuditRunLockFd, childScheduleFenceFd,
      fs: fsImpl, path: pathImpl, crypto: cryptoImpl, effectiveUid
    });
    const env = buildMinimalChildEnv({ timezone: schedule.timezone, sourceMode: schedule.camera.sourceMode, tmpDir, homeDir });
    const promise = runCameraCliFn({
      pythonBin: schedule.pythonBin, args, cwd: repoRoot, env,
      timeoutMs, signal, includeStdoutOnError, streamEvents, onSpawn, onStdoutLine,
      extraFds, spawn: spawnImpl
    });
    if (zipappFd !== null) {
      const closing = zipappFd;
      zipappFd = null;
      try { fsImpl.closeSync(closing); } catch (_) {}
    }
    return await promise;
  } finally {
    if (zipappFd !== null) {
      try { fsImpl.closeSync(zipappFd); } catch (_) {}
    }
  }
}

function assertAllSixCategoriesIncluded(manifest) {
  const cats = Array.isArray(manifest?.categories) ? manifest.categories : [];
  for (const id of CATEGORY_IDS) {
    const match = cats.find(entry => entry && entry.id === id && entry.status === 'included');
    if (!match) {
      throw runnerError('BACKUP_SCHEDULE_CATEGORY_INCOMPLETE', `Scheduled archive missing required category: ${id}`);
    }
  }
}

async function preflightScheduledCycle({
  schedule, destinationConfig, sensorAuthorityAvailable, isRestoreBlocked, isRestoreFenced,
  isManualExportActive, repoRoot, excludedRoots = [], signal = null,
  fs: fsImpl = defaultFs, path: pathImpl = defaultPath, crypto: cryptoImpl = defaultCrypto, spawn: spawnImpl = defaultSpawn,
  effectiveUid = defaultEffectiveUid,
  runCameraCliFn = runCameraCli, tmpDir = defaultOs.tmpdir(), homeDir = process.env.HOME || null
}) {
  if (isRestoreFenced?.() || isRestoreBlocked?.()) {
    throw runnerError('BACKUP_SCHEDULE_RESTORE_FENCED', 'Scheduled backups are fenced while restore is active or completed.');
  }
  if (isManualExportActive?.()) {
    throw runnerError('BACKUP_SCHEDULE_MANUAL_EXPORT_BUSY', 'Deferred because a manual backup export is active.');
  }
  if (!sensorAuthorityAvailable) {
    throw runnerError('SENSOR_AUTHORITY_UNAVAILABLE', 'Canonical sensor authority archive capability is unavailable.');
  }
  const destSnapshot = typeof destinationConfig?.snapshot === 'function' ? destinationConfig.snapshot() : destinationConfig;
  const destination = destSnapshot?.enabled === true && destSnapshot.state === 'available' &&
    Array.isArray(destSnapshot.destinations) &&
    destSnapshot.destinations.find(item => item.id === schedule.destinationId);
  if (!destination || destination.state !== 'available') {
    throw runnerError('BACKUP_DELIVERY_CONFIG_UNAVAILABLE', 'Configured C09 backup destination is unavailable.');
  }
  const { parsed } = await invokeCameraWithVerifiedSource({
    schedule, repoRoot, excludedRoots, buildArgsFn: buildCameraStatusArgs,
    timeoutMs: PREFLIGHT_STATUS_TIMEOUT_MS, signal,
    fs: fsImpl, path: pathImpl, crypto: cryptoImpl, effectiveUid,
    spawn: spawnImpl, runCameraCliFn, tmpDir, homeDir
  });
  if (!parsed || parsed.ok !== true) {
    throw runnerError('BACKUP_SCHEDULE_CAMERA_PREFLIGHT_FAILED', 'Camera destination status check failed.');
  }
  if (Array.isArray(parsed.corrupt_points) && parsed.corrupt_points.length > 0) {
    throw runnerError('INTEGRITY', 'Camera backup repository contains corrupt points.');
  }
  if (Array.isArray(parsed.incomplete_publications) && parsed.incomplete_publications.length > 0) {
    throw runnerError('INCOMPLETE_PUBLICATION', 'Camera backup repository has incomplete publication requiring recovery.');
  }
  return Object.freeze({ destination, configRevision: destSnapshot.revision, cameraStatus: parsed });
}

function parseVerifiedCameraTrack2({ parsed, rawStdout }) {
  const receipt = parsed?.receipt;
  if (!parsed || parsed.ok !== true || !receipt || receipt.status !== 'VERIFIED_RAW_CAMERA_POINT') {
    throw runnerError('BACKUP_SCHEDULE_CAMERA_INVALID_OUTPUT', 'Camera backup did not return a verified point receipt.');
  }
  const rawNs = extractRawJsonDecimalField(rawStdout, 'inventory_ns');
  const inventoryIso = nsToIsoInstant(rawNs !== null ? rawNs : receipt.inventory_ns);
  if (!inventoryIso) {
    throw runnerError('BACKUP_SCHEDULE_CAMERA_INVALID_OUTPUT', 'Camera receipt inventory_ns is invalid.');
  }
  return Object.freeze({
    ...createEmptyTrack2(),
    status: 'verified',
    runId: receipt.run_id,
    mode: receipt.mode,
    files: receipt.files,
    bytes: receipt.bytes,
    transferredFiles: receipt.transferred_files,
    transferredBytes: receipt.transferred_bytes,
    reusedFiles: receipt.reused_files,
    manifestSha256: receipt.manifest_sha256,
    inventoryIso,
    publishedSeq: receipt.published_seq,
    errorCode: null
  });
}

function openPinnedAttemptStaging(fsImpl, pathImpl, stateDir, stagingLeaf) {
  const stateRoot = openPrivateStagingRoot(fsImpl, pathImpl, stateDir, false);
  const anchoredStagingDir = `/proc/self/fd/${stateRoot.fd}/${stagingLeaf}`;
  let stagingFd;
  try {
    fsImpl.mkdirSync(anchoredStagingDir, { recursive: false, mode: 0o700 });
    fsImpl.chmodSync(anchoredStagingDir, 0o700);
    stagingFd = fsImpl.openSync(
      anchoredStagingDir,
      fsImpl.constants.O_RDONLY | fsImpl.constants.O_DIRECTORY | fsImpl.constants.O_NOFOLLOW | fsImpl.constants.O_CLOEXEC
    );
    const createdStat = fsImpl.fstatSync(stagingFd);
    const stagingIdentity = { dev: createdStat.dev, ino: createdStat.ino, uid: createdStat.uid, mode: createdStat.mode & 0o7777 };
    const assertStagingPinned = () => {
      assertRootPlacement(fsImpl, stateRoot);
      const fdStat = fsImpl.fstatSync(stagingFd);
      const leafStat = fsImpl.lstatSync(anchoredStagingDir);
      if (!sameDirStat(fdStat, stagingIdentity) || !sameDirStat(leafStat, stagingIdentity)) {
        throw runnerError('BACKUP_SCHEDULE_STAGING_REPLACED', 'Attempt staging directory identity changed during export.');
      }
    };
    assertStagingPinned();
    return { stateRoot, stagingFd, stagingIdentity, assertStagingPinned };
  } catch (error) {
    if (stagingFd !== undefined) { try { fsImpl.closeSync(stagingFd); } catch (_) {} }
    if (stateRoot?.fd !== undefined) { try { fsImpl.closeSync(stateRoot.fd); } catch (_) {} }
    throw error;
  }
}

function classifyTrack1Failure(error, track1, phaseAbort, signal) {
  let code = normalizeErrorCode(error, 'BACKUP_SCHEDULE_APP_FAILED');
  const postPublication = track1.phase === 'publication-intent';
  if (postPublication && !['BACKUP_DELIVERY_READBACK_UNCERTAIN', 'BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN',
    'BACKUP_DELIVERY_CLOSE_UNCERTAIN', 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED'].includes(code)) {
    code = 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN';
  } else if (phaseAbort.didTimeout() && (code === 'BACKUP_DELIVERY_CANCELLED' || code === 'BACKUP_SCHEDULE_CANCELLED' || code === 'ABORT_ERR')) {
    code = 'BACKUP_SCHEDULE_APP_TIMEOUT';
  } else if (signal?.aborted && (code === 'BACKUP_DELIVERY_CANCELLED' || code === 'ABORT_ERR')) {
    code = 'BACKUP_SCHEDULE_CANCELLED';
  }
  const status = code === 'BACKUP_SCHEDULE_CANCELLED' ? 'cancelled' : 'failed';
  const failedTrack1 = Object.freeze({
    ...track1, status, phase: postPublication ? 'publication-intent' : status, errorCode: code
  });
  return runnerError(code, error?.message || code, { track1: failedTrack1 });
}

async function runTrack1AppArchive({
  schedule, stateDir, destination, configRevision, cycleId, attemptId, scheduleDay,
  notesDir, loadRegistry, createBackupArchiveToFile, snapshotLogicalAuthorityForExport, archiveCoverage,
  onProgress, checkFence, isManualExportActive, signal, fs: fsImpl, path: pathImpl, crypto: cryptoImpl,
  nowFn, effectiveUid, readMountInfo, publishFn, setTimeoutFn, clearTimeoutFn
}) {
  const stagingLeaf = `attempt-staging-${attemptId}`;
  const startedMs = nowFn();
  const deadlineMs = startedMs + schedule.appPhaseTimeoutSeconds * 1000;
  const phaseAbort = createPhaseAbortSignal(signal, schedule.appPhaseTimeoutSeconds * 1000, setTimeoutFn, clearTimeoutFn);
  let track1 = { ...createEmptyTrack1(attemptId), status: 'running', phase: 'exporting', destinationId: destination.id };
  let stateRoot = null;
  let stagingFd;
  let stagingIdentity = null;
  onProgress({ phase: 'track1_export', track1 });
  try {
    checkFence();
    if (isManualExportActive?.()) throw runnerError('BACKUP_SCHEDULE_MANUAL_EXPORT_BUSY', 'Manual export started before Track 1.');
    if (phaseAbort.signal.aborted) throw runnerError('BACKUP_SCHEDULE_CANCELLED');
    const registry = loadRegistry({ strict: true });
    const selectionResult = parseSelectionRequest(
      { format_version: 2, categories: [...CATEGORY_IDS] },
      registry,
      { sensorAuthorityArchiveEnabled: true }
    );
    if (!selectionResult.ok) {
      throw runnerError('BACKUP_SCHEDULE_CATEGORY_INCOMPLETE', `Selection rejected: ${selectionResult.code}`);
    }
    const pinned = openPinnedAttemptStaging(fsImpl, pathImpl, stateDir, stagingLeaf);
    ({ stateRoot, stagingFd, stagingIdentity } = pinned);
    const { assertStagingPinned } = pinned;
    const attemptStagingDir = pathImpl.join(stateRoot.path, stagingLeaf);
    const generatedAt = new Date(nowFn()).toISOString();
    // Anchor ZIP output directly to the pinned stagingFd so archive writes cannot be redirected
    // by a pathname swap; scratchDir uses the canonical path required by V10 snapshot validation
    // while onProgress + ports.check re-verify pinned root and staging directory identity.
    const tmpPath = `/proc/self/fd/${stagingFd}/scheduled-${attemptId}.zip.tmp`;
    const destPath = `/proc/self/fd/${stagingFd}/scheduled-${attemptId}.zip`;
    const scratchDir = pathImpl.join(attemptStagingDir, `scheduled-${attemptId}.d`);
    const verifyBeforeWrite = () => { checkFence(); assertStagingPinned(); };
    const archive = await createBackupArchiveToFile({
      notesDir, registry, generatedAt, selectionPlan: selectionResult.selection,
      tmpPath, destPath, scratchDir, signal: phaseAbort.signal,
      onProgress: verifyBeforeWrite,
      ports: {
        sensorAuthorityArchiveEnabled: true,
        snapshotLogicalAuthorityForExport,
        effectiveUid,
        check: verifyBeforeWrite
      }
    });
    assertStagingPinned();
    const pinnedArchivePath = archive.path;
    assertAllSixCategoriesIncluded(archive.manifest);
    const sensorSnapshotTime = archive.manifest?.sensor_authority?.context?.snapshot_time || null;
    if (typeof sensorSnapshotTime !== 'string' || !Number.isFinite(Date.parse(sensorSnapshotTime)) ||
        new Date(sensorSnapshotTime).toISOString() !== sensorSnapshotTime) {
      throw runnerError('BACKUP_SCHEDULE_CATEGORY_INCOMPLETE', 'Sensor authority manifest missing canonical context.snapshot_time.');
    }
    if (phaseAbort.signal.aborted || nowFn() >= deadlineMs) {
      throw runnerError(phaseAbort.didTimeout() || nowFn() >= deadlineMs ? 'BACKUP_SCHEDULE_APP_TIMEOUT' : 'BACKUP_SCHEDULE_CANCELLED');
    }
    checkFence();
    const membership = archiveCoverage && manifestMembership(archive.manifest, selectionResult.selection);
    const published = await publishFn({
      ...(membership ? { recordCoverage: receipt => archiveCoverage.record(receipt, membership) } : {}),
      destination, configRevision, sourcePath: pinnedArchivePath,
      sourceSha256: archive.sha256, sourceBytes: archive.size,
      cycleId, attemptId, scheduleDay, categories: [...CATEGORY_IDS],
      generatedAt, sensorSnapshotTime, signal: phaseAbort.signal, deadlineMs, checkFence,
      fs: fsImpl, path: pathImpl, crypto: cryptoImpl, nowFn, effectiveUid, readMountInfo,
      onIntent: intent => {
        track1 = {
          ...track1,
          phase: intent.phase,
          archiveLeaf: intent.archiveLeaf || track1.archiveLeaf,
          archiveTempLeaf: intent.archiveTempLeaf || track1.archiveTempLeaf
        };
        onProgress({ phase: 'track1_publish', track1 });
      }
    });
    if (phaseAbort.signal.aborted || nowFn() >= deadlineMs) {
      throw runnerError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', 'Track 1 phase expired after archive publication.');
    }
    checkFence();
    track1 = Object.freeze({
      ...track1,
      status: 'verified',
      phase: 'verified',
      archiveLeaf: published.archiveLeaf,
      archiveTempLeaf: null,
      receiptLeaf: published.receiptLeaf,
      sha256: published.sha256,
      bytes: published.bytes,
      generatedAt,
      sensorSnapshotTime,
      verifiedAt: published.verifiedAt,
      riskCondition: published.riskCondition,
      independence: 'unverified',
      errorCode: null
    });
    onProgress({ phase: 'track2_camera', track1 });
    return { track1, generatedAt, sensorSnapshotTime };
  } catch (error) {
    throw classifyTrack1Failure(error, track1, phaseAbort, signal);
  } finally {
    phaseAbort.cleanup();
    removePinnedStagingDir(fsImpl, stateRoot, stagingFd, stagingLeaf, stagingIdentity, attemptId);
    if (stagingFd !== undefined) {
      const closingStage = stagingFd;
      stagingFd = undefined;
      try { fsImpl.closeSync(closingStage); } catch (_) {}
    }
    if (stateRoot?.fd !== undefined) {
      const closing = stateRoot.fd;
      stateRoot.fd = undefined;
      try { fsImpl.closeSync(closing); } catch (_) {}
    }
  }
}

async function executeScheduledCycle({
  schedule, stateDir, destination, configRevision, cycleId, attemptId, scheduleDay,
  notesDir, repoRoot, excludedRoots = [], loadRegistry, createBackupArchiveToFile, snapshotLogicalAuthorityForExport, archiveCoverage,
  onProgress = () => {}, checkFence = () => {}, isManualExportActive = () => false, signal = null,
  fs: fsImpl = defaultFs, path: pathImpl = defaultPath, crypto: cryptoImpl = defaultCrypto,
  spawn: spawnImpl = defaultSpawn, nowFn = Date.now, effectiveUid = defaultEffectiveUid,
  readMountInfo = undefined, publishFn = publishScheduledAppArchive, runCameraCliFn = runCameraCli,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout,
  tmpDir = defaultOs.tmpdir(), homeDir = process.env.HOME || null
}) {
  let track1 = createEmptyTrack1(attemptId);
  let track2 = createEmptyTrack2();
  try {
    const t1 = await runTrack1AppArchive({
      schedule, stateDir, destination, configRevision, cycleId, attemptId, scheduleDay,
      notesDir, loadRegistry, createBackupArchiveToFile, snapshotLogicalAuthorityForExport, archiveCoverage,
      onProgress, checkFence, isManualExportActive, signal, fs: fsImpl, path: pathImpl, crypto: cryptoImpl,
      nowFn, effectiveUid, readMountInfo, publishFn, setTimeoutFn, clearTimeoutFn
    });
    track1 = t1.track1;

    checkFence();
    if (signal?.aborted) throw runnerError('BACKUP_SCHEDULE_CANCELLED', 'Scheduled cycle aborted before Track 2.');

    track2 = Object.freeze({ ...createEmptyTrack2(), status: 'running' });
    onProgress({ phase: 'track2_camera', track1, track2 });
    const camResult = await invokeCameraWithVerifiedSource({
      schedule, repoRoot, excludedRoots, buildArgsFn: buildCameraBackupArgs,
      timeoutMs: schedule.cameraPhaseTimeoutSeconds * 1000, signal,
      fs: fsImpl, path: pathImpl, crypto: cryptoImpl, effectiveUid,
      spawn: spawnImpl, runCameraCliFn, tmpDir, homeDir
    });
    track2 = parseVerifiedCameraTrack2(camResult);

    checkFence();
    if (signal?.aborted) throw runnerError('BACKUP_SCHEDULE_CANCELLED', 'Scheduled cycle aborted before publication commit.');
    onProgress({ phase: 'committing', track1, track2 });

    const cutoffs = computeCycleCutoff({
      appGeneratedAt: t1.generatedAt,
      sensorSnapshotTime: t1.sensorSnapshotTime,
      cameraInventoryIso: track2.inventoryIso
    });
    return Object.freeze({
      cutoff: cutoffs.cycleCutoff,
      track1Cutoff: cutoffs.track1Cutoff,
      track2Cutoff: cutoffs.track2Cutoff,
      trackSkewSeconds: cutoffs.trackSkewSeconds,
      completedAt: nowFn(),
      track1,
      track2
    });
  } catch (error) {
    const code = normalizeErrorCode(error, 'BACKUP_SCHEDULE_EXECUTION_FAILED');
    const finalTrack1 = error?.track1 || track1;
    const finalTrack2 = track1.status === 'verified' && track2.status !== 'verified'
      ? Object.freeze({ ...track2, status: code === 'BACKUP_SCHEDULE_CANCELLED' ? 'cancelled' : 'failed', errorCode: code })
      : track2;
    throw runnerError(code, error?.message || code, { track1: finalTrack1, track2: finalTrack2 });
  }
}

module.exports = Object.freeze({
  MAX_CHILD_OUTPUT_BYTES,
  PREFLIGHT_STATUS_TIMEOUT_MS,
  buildMinimalChildEnv,
  buildCameraStatusArgs,
  buildCameraPruneArgs,
  buildCameraBackupArgs,
  runCameraCli,
  invokeCameraWithVerifiedSource,
  verifyZipappDescriptor,
  normalizeErrorCode,
  preflightScheduledCycle,
  executeScheduledCycle
});
