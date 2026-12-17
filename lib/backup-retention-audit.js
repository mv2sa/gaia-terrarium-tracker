'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { spawn: defaultSpawn, spawnSync: defaultSpawnSync } = require('node:child_process');
const { types } = require('node:util');
const { pathsOverlap } = require('./backup-destination-config');
const { acquireFdFlock, acquireFdFlockAsync } = require('./backup-retention-fences');
const { retentionError, canonicalJson } = require('./backup-retention-preview');

const AUDIT_FILE = 'retention-audit.json';
const AUDIT_VERSION = 1;
const MAX_AUDIT_RECORDS = 200;
const MAX_AUDIT_BYTES = 4 * 1024 * 1024;
const AUDIT_LOCK_TIMEOUT_MS = 6000;
const RESERVE_CHUNK_BYTES = 65536;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RESERVE_LEAF_RE = /^\.retention-audit-([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.reserve$/;
const RUN_LOCK_LEAF_RE = /^\.retention-apply-([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.lock$/;
const SAFE_STATUS = new Set(['in_progress', 'applied', 'noop', 'partial_failure', 'failed']);
const SAFE_CODE_RE = /^[A-Z][A-Z0-9_]{0,79}$/;

function reserveLeaf(applyId) {
  return `.retention-audit-${applyId}.reserve`;
}

function runLockLeaf(applyId) {
  return `.retention-apply-${applyId}.lock`;
}

function fsWriteAsync(fs, fd, buf, off, len) {
  if (typeof fs.write === 'function') {
    return new Promise((resolve, reject) => {
      fs.write(fd, buf, off, len, null, (err, written) => (err ? reject(err) : resolve(written)));
    });
  }
  return Promise.resolve(fs.writeSync(fd, buf, off, len, null));
}

function fsFsyncAsync(fs, fd) {
  if (typeof fs.fsync === 'function') {
    return new Promise((resolve, reject) => {
      fs.fsync(fd, err => (err ? reject(err) : resolve()));
    });
  }
  fs.fsyncSync(fd);
  return Promise.resolve();
}

function fsRenameAsync(fs, oldPath, newPath) {
  if (typeof fs.rename === 'function') {
    return new Promise((resolve, reject) => {
      fs.rename(oldPath, newPath, err => (err ? reject(err) : resolve()));
    });
  }
  fs.renameSync(oldPath, newPath);
  return Promise.resolve();
}

function fsCloseAsync(fs, fd) {
  if (typeof fs.close === 'function') {
    return new Promise((resolve, reject) => {
      fs.close(fd, err => (err ? reject(err) : resolve()));
    });
  }
  fs.closeSync(fd);
  return Promise.resolve();
}

function randomBytesAsync(crypto, size) {
  return new Promise((resolve, reject) => {
    crypto.randomBytes(size, (err, buf) => (err ? reject(err) : resolve(buf)));
  });
}

async function writeReservationFileAsync({ fs, crypto = defaultCrypto, root, applyId, bytes, uid }) {
  if (!UUID_RE.test(String(applyId || ''))) return;
  const targetBytes = Math.max(4096, Math.min(MAX_AUDIT_BYTES, Number(bytes) || 4096));
  const filePath = `/proc/self/fd/${root.fd}/${reserveLeaf(applyId)}`;
  try { fs.unlinkSync(filePath); } catch (_) { /* ok if absent */ }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
    fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  let fd;
  let created = false;
  try {
    root.assertPlacement();
    fd = fs.openSync(filePath, flags, 0o600);
    created = true;
    let remaining = targetBytes;
    while (remaining > 0) {
      // Unique CSPRNG bytes defeat filesystem compression, sparse holes, and block deduplication.
      const slice = await randomBytesAsync(crypto, Math.min(RESERVE_CHUNK_BYTES, remaining));
      let off = 0;
      while (off < slice.length) {
        const written = await fsWriteAsync(fs, fd, slice, off, slice.length - off);
        if (!Number.isInteger(written) || written <= 0) {
          throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
        }
        off += written;
      }
      remaining -= slice.length;
    }
    await fsFsyncAsync(fs, fd);
    const st = fs.fstatSync(fd, { bigint: true });
    // Verify BOTH logical size and kernel-reported physical 512-byte block allocation!
    const allocatedBytes = typeof st.blocks === 'bigint' ? st.blocks * 512n : 0n;
    if (!st.isFile() || Number(st.uid) !== uid || (Number(st.mode) & 0o7777) !== 0o600 ||
        Number(st.nlink) !== 1 || Number(st.size) < targetBytes ||
        allocatedBytes < BigInt(targetBytes)) {
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
    const closing = fd;
    fd = undefined;
    await fsCloseAsync(fs, closing);
    await fsFsyncAsync(fs, root.fd);
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) { /* already failing */ } }
    if (created) { try { fs.unlinkSync(filePath); } catch (_) { /* best effort */ } }
    if (error?.code === 'ENOSPC') throw retentionError('BACKUP_RETENTION_DISK_FULL', 507);
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  }
}

async function releaseReservationFileAsync({ fs, root, applyId }) {
  if (!UUID_RE.test(String(applyId || ''))) return false;
  const filePath = `/proc/self/fd/${root.fd}/${reserveLeaf(applyId)}`;
  try {
    fs.unlinkSync(filePath);
    await fsFsyncAsync(fs, root.fd);
    return true;
  } catch (_) {
    return false;
  }
}

function unlinkRunLockFile({ fs, root, applyId }) {
  if (!UUID_RE.test(String(applyId || ''))) return;
  try {
    fs.unlinkSync(`/proc/self/fd/${root.fd}/${runLockLeaf(applyId)}`);
    fs.fsyncSync(root.fd);
  } catch (_) { /* best effort */ }
}

function uidOf(effectiveUid) {
  return typeof effectiveUid === 'function' ? effectiveUid() :
    effectiveUid === undefined ? process.getuid() : effectiveUid;
}

const PROTECTED_AUDIT_ENV_KEYS = Object.freeze([
  'PUBLIC_DIR', 'TIMELAPSE_DIR', 'DEMO_NOTES_DIR', 'STAGING_DIR', 'SENSOR_AUTHORITY_DIR',
  'RESIDENT_PROFILE_AUTHORITY_DIR', 'EVERGREEN_INSTALLATION_STATE_DIR',
  'BACKUP_EXPORT_STAGING_DIR', 'BACKUP_RESTORE_STAGING_DIR', 'BACKUP_SCHEDULE_STATE_DIR',
  'BACKUP_KEY_RECOVERY_DELIVERY_DIR', 'MEDIA_QUALITY_CACHE_DIR'
]);
const PROTECTED_AUDIT_SIBLINGS = Object.freeze([
  'demo-notes', 'terrarium-demo-notes', 'timelapse', 'generated-timelapse',
  'sensor-authority', 'resident-profile-authority', 'evergreen-installation-state',
  'backup-export-staging', 'backup-restore-staging', 'backup-scheduler-state', 'media-quality-cache'
]);

function resolveRetentionAuditDir({ env = {}, notesDir, excludedRoots = [], path: pathImpl = defaultPath } = {}) {
  if (typeof notesDir !== 'string' || !notesDir || !pathImpl.isAbsolute(notesDir)) {
    throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  }
  const resolvedNotes = pathImpl.resolve(notesDir);
  const notesParent = pathImpl.dirname(resolvedNotes);
  let target = pathImpl.join(notesParent, 'backup-retention-audit');
  const safeEnv = env && typeof env === 'object' && !types.isProxy(env) ? env : null;
  if (safeEnv) {
    const desc = Object.getOwnPropertyDescriptor(safeEnv, 'BACKUP_RETENTION_AUDIT_DIR');
    if (desc && Object.hasOwn(desc, 'value') && desc.value !== undefined && desc.value !== '') {
      if (typeof desc.value !== 'string' || desc.value.includes('\0') ||
          !pathImpl.isAbsolute(desc.value) || pathImpl.resolve(desc.value) !== desc.value ||
          pathImpl.normalize(desc.value) !== desc.value) {
        throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
      }
      target = desc.value;
    }
  }
  const protectedRoots = [
    resolvedNotes,
    ...PROTECTED_AUDIT_SIBLINGS.map(name => pathImpl.join(notesParent, name)),
    ...(Array.isArray(excludedRoots) ? excludedRoots : [])
  ];
  if (safeEnv) {
    for (const key of PROTECTED_AUDIT_ENV_KEYS) {
      const d = Object.getOwnPropertyDescriptor(safeEnv, key);
      if (d && Object.hasOwn(d, 'value') && typeof d.value === 'string' && d.value && pathImpl.isAbsolute(d.value)) {
        protectedRoots.push(d.value);
      }
    }
  }
  for (const root of protectedRoots) {
    if (typeof root === 'string' && root && pathImpl.isAbsolute(root) &&
        pathsOverlap(target, pathImpl.resolve(root), pathImpl)) {
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
  }
  return target;
}

function resolveCameraRestoreScratchDirs({ env = {}, notesDir, path: pathImpl = defaultPath } = {}) {
  if (!env || typeof env !== 'object' || types.isProxy(env)) return [];
  const desc = Object.getOwnPropertyDescriptor(env, 'BACKUP_CAMERA_RESTORE_SCRATCH_DIRS');
  if (!desc || !Object.hasOwn(desc, 'value') || desc.value === undefined || desc.value === '') return [];
  if (typeof desc.value !== 'string' || Buffer.byteLength(desc.value, 'utf8') > 16384) {
    throw new Error('invalid camera scratch config');
  }
  const parsed = JSON.parse(desc.value);
  if (!Array.isArray(parsed) || parsed.length > 16) throw new Error('invalid camera scratch config');
  const resolvedNotes = typeof notesDir === 'string' && pathImpl.isAbsolute(notesDir) ? pathImpl.resolve(notesDir) : null;
  const seen = new Set();
  const dirs = [];
  for (const item of parsed) {
    if (typeof item !== 'string' || !item || item.includes('\0') ||
        !pathImpl.isAbsolute(item) || pathImpl.resolve(item) !== item ||
        pathImpl.normalize(item) !== item || seen.has(item) ||
        (resolvedNotes && pathsOverlap(item, resolvedNotes, pathImpl))) {
      throw new Error('invalid camera scratch config');
    }
    seen.add(item);
    dirs.push(item);
  }
  return Object.freeze(dirs);
}

function acquireAuditDirLockAsync({ fd, spawn: spawnImpl = defaultSpawn }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let child;
    try {
      child = spawnImpl('/usr/bin/flock', ['--exclusive', '--timeout', '5', '3'], {
        stdio: ['ignore', 'ignore', 'ignore', fd],
        env: { LC_ALL: 'C' },
        shell: false
      });
    } catch (_) {
      reject(retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503));
      return;
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch (_) { /* best effort */ }
    }, AUDIT_LOCK_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    child.once('error', () => done(retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503)));
    child.once('close', (code, signal) => {
      if (timedOut || signal || code !== 0) done(retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503));
      else done(null, true);
    });
  });
}

function dirIdentity(stat) {
  return Object.freeze({
    dev: String(stat.dev), ino: String(stat.ino),
    uid: Number(stat.uid), mode: Number(stat.mode) & 0o7777
  });
}

function sameIdentity(a, b) {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode);
}

function sameFileStat(a, b) {
  return ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs']
    .every(key => String(a[key]) === String(b[key]));
}

function openAuditRoot({ auditDir, create, allowMissing = false, fs, path, uid }) {
  const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY |
    fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  const fds = [];
  try {
    let cursor = path.parse(auditDir).root;
    let fd = fs.openSync(cursor, dirFlags);
    fds.push(fd);
    const segments = auditDir.slice(cursor.length).split(path.sep).filter(Boolean);
    for (let index = -1; index < segments.length; index++) {
      let created = false;
      if (index >= 0) {
        const nextPath = `/proc/self/fd/${fd}/${segments[index]}`;
        cursor = path.join(cursor, segments[index]);
        try {
          fd = fs.openSync(nextPath, dirFlags);
        } catch (error) {
          if (!create && allowMissing && error?.code === 'ENOENT') {
            for (let i = fds.length - 1; i >= 0; i--) {
              try { fs.closeSync(fds[i]); } catch (_) { /* best effort */ }
            }
            return null;
          }
          if (!create || error?.code !== 'ENOENT') throw error;
          fs.mkdirSync(nextPath, { mode: 0o700 });
          created = true;
          fs.chmodSync(nextPath, 0o700);
          fs.fsyncSync(fds[fds.length - 1]);
          fd = fs.openSync(nextPath, dirFlags);
        }
        fds.push(fd);
      }
      if (created) fs.fsyncSync(fd);
      const stat = fs.fstatSync(fd, { bigint: true });
      const target = index === segments.length - 1;
      const mode = Number(stat.mode) & 0o7777;
      const owner = Number(stat.uid);
      const stickyRoot = owner === 0 && (mode & 0o1000) !== 0;
      const safe = target
        ? (stat.isDirectory() && owner === uid && mode === 0o700)
        : (stat.isDirectory() && (owner === 0 || owner === uid) && ((mode & 0o022) === 0 || stickyRoot));
      const lstat = fs.lstatSync(cursor, { bigint: true });
      if (!safe || !sameIdentity(dirIdentity(stat), dirIdentity(lstat)) ||
          fs.realpathSync(`/proc/self/fd/${fd}`) !== cursor) {
        throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
      }
    }
    const targetFd = fds[fds.length - 1];
    const identity = dirIdentity(fs.fstatSync(targetFd, { bigint: true }));
    let closed = false;
    return {
      fd: targetFd,
      identity,
      assertPlacement() {
        if (closed) throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
        const fst = fs.fstatSync(targetFd, { bigint: true });
        const lst = fs.lstatSync(auditDir, { bigint: true });
        if (!fst.isDirectory() || !sameIdentity(dirIdentity(fst), identity) ||
            !sameIdentity(dirIdentity(lst), identity) ||
            fs.realpathSync(`/proc/self/fd/${targetFd}`) !== auditDir) {
          throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
        }
      },
      close() {
        if (closed) return;
        closed = true;
        let failed = false;
        for (let i = fds.length - 1; i >= 0; i--) {
          try { fs.closeSync(fds[i]); } catch (_) { failed = true; }
        }
        if (failed) throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
      }
    };
  } catch (error) {
    for (let i = fds.length - 1; i >= 0; i--) {
      try { fs.closeSync(fds[i]); } catch (_) { /* already failing */ }
    }
    if (error?.code === 'ENOSPC') throw retentionError('BACKUP_RETENTION_DISK_FULL', 507);
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  }
}

function readLedgerAtRoot({ fs, root, uid }) {
  const filePath = `/proc/self/fd/${root.fd}/${AUDIT_FILE}`;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW |
    fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  let fd;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { version: AUDIT_VERSION, root_identity: root.identity, records: [] };
    }
    throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  }
  try {
    const initial = fs.fstatSync(fd, { bigint: true });
    const lstat = fs.lstatSync(filePath, { bigint: true });
    if (!initial.isFile() || Number(initial.uid) !== uid || (Number(initial.mode) & 0o7777) !== 0o600 ||
        Number(initial.nlink) !== 1 || initial.size <= 0n || initial.size > BigInt(MAX_AUDIT_BYTES) ||
        !sameFileStat(initial, lstat)) {
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
    const buf = Buffer.alloc(Number(initial.size));
    let offset = 0;
    while (offset < buf.length) {
      const read = fs.readSync(fd, buf, offset, buf.length - offset, offset);
      if (!Number.isInteger(read) || read <= 0) throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
      offset += read;
    }
    const finalStat = fs.fstatSync(fd, { bigint: true });
    const finalLstat = fs.lstatSync(filePath, { bigint: true });
    if (!sameFileStat(initial, finalStat) || !sameFileStat(initial, finalLstat)) {
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
    const parsed = JSON.parse(buf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        parsed.version !== AUDIT_VERSION || !sameIdentity(parsed.root_identity, root.identity) ||
        !Array.isArray(parsed.records) || parsed.records.length > MAX_AUDIT_RECORDS) {
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
    return parsed;
  } catch (error) {
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  } finally {
    fs.closeSync(fd);
  }
}

function sanitizePointEntry(point, kind) {
  const base = {
    point_id: typeof point?.point_id === 'string' ? point.point_id : '',
    category: point?.category === 'raw_camera_media' ? 'raw_camera_media' : 'application_archives',
    source_kind: typeof point?.source_kind === 'string' ? point.source_kind : null,
    sha256: typeof point?.sha256 === 'string' ? point.sha256 : null,
    manifest_sha256: typeof point?.manifest_sha256 === 'string' ? point.manifest_sha256 : null
  };
  if (kind === 'planned') return base;
  if (kind === 'deleted') {
    return {
      ...base,
      reclaimed_bytes: Number.isSafeInteger(point?.reclaimed_bytes) && point.reclaimed_bytes >= 0 ? point.reclaimed_bytes : 0,
      ...(Number.isSafeInteger(point?.preserved_shared_links) ? { preserved_shared_links: point.preserved_shared_links } : {}),
      ...(point?.sync_uncertain === true ? { sync_uncertain: true } : {})
    };
  }
  if (kind === 'failed') {
    const code = typeof point?.error_code === 'string' && SAFE_CODE_RE.test(point.error_code)
      ? point.error_code : 'BACKUP_RETENTION_APPLY_UNAVAILABLE';
    return {
      ...base,
      error_code: code,
      ...(typeof point?.receipt_unlinked === 'boolean' ? { receipt_unlinked: point.receipt_unlinked } : {}),
      ...(typeof point?.archive_unlinked === 'boolean' ? { archive_unlinked: point.archive_unlinked } : {}),
      ...(Number.isSafeInteger(point?.reclaimed_bytes) && point.reclaimed_bytes >= 0
        ? { reclaimed_bytes: point.reclaimed_bytes } : {}),
      ...(typeof point?.retired === 'boolean' ? { retired: point.retired } : {}),
      ...(Number.isSafeInteger(point?.files_unlinked) && point.files_unlinked >= 0
        ? { files_unlinked: point.files_unlinked } : {}),
      ...(point?.mutation_uncertain === true ? { mutation_uncertain: true } : {})
    };
  }
  return {
    ...base,
    reasons: Array.isArray(point?.reasons) ? point.reasons.filter(v => typeof v === 'string') : []
  };
}

function sanitizeScopeEntry(scope) {
  return {
    category: scope?.category === 'raw_camera_media' ? 'raw_camera_media' : 'application_archives',
    scope_id: typeof scope?.scope_id === 'string' ? scope.scope_id : '',
    destination_id: typeof scope?.destination_id === 'string' ? scope.destination_id : null,
    status: typeof scope?.status === 'string' ? scope.status : 'failed',
    surviving_verified: Number.isSafeInteger(scope?.surviving_verified) ? scope.surviving_verified : 0,
    reclaimed_bytes: Number.isSafeInteger(scope?.reclaimed_bytes) ? scope.reclaimed_bytes : 0,
    preserved_shared_links: Number.isSafeInteger(scope?.preserved_shared_links) ? scope.preserved_shared_links : 0,
    pending_point: scope?.pending_point ? sanitizePointEntry(scope.pending_point, 'planned') : null,
    planned_candidates: (scope?.planned_candidates || []).map(p => sanitizePointEntry(p, 'planned')),
    deleted_points: (scope?.deleted_points || []).map(p => sanitizePointEntry(p, 'deleted')),
    preserved_points: (scope?.preserved_points || []).map(p => sanitizePointEntry(p, 'preserved')),
    failed_points: (scope?.failed_points || []).map(p => sanitizePointEntry(p, 'failed'))
  };
}

function sanitizeAuditRecord(record) {
  const status = SAFE_STATUS.has(record?.status) ? record.status : 'failed';
  const errorCode = typeof record?.error_code === 'string' && SAFE_CODE_RE.test(record.error_code)
    ? record.error_code : null;
  const p = record?.policy || {};
  const t = record?.totals || {};
  return {
    apply_id: typeof record?.apply_id === 'string' ? record.apply_id : '',
    status,
    error_code: errorCode,
    started_at: typeof record?.started_at === 'string' ? record.started_at : null,
    completed_at: typeof record?.completed_at === 'string' ? record.completed_at : null,
    preview_digest: typeof record?.preview_digest === 'string' ? record.preview_digest : '',
    actor_id: typeof record?.actor_id === 'string' ? record.actor_id : null,
    interface_kind: record?.interface_kind === 'cli' ? 'cli' : 'http',
    ...(typeof record?.reconciled_at === 'string' ? { reconciled_at: record.reconciled_at } : {}),
    ...(typeof record?.reconciled_by === 'string' ? { reconciled_by: record.reconciled_by } : {}),
    ...(record?.reconciled_via === 'cli' || record?.reconciled_via === 'http'
      ? { reconciled_via: record.reconciled_via } : {}),
    policy: {
      keep_last: p.keep_last ?? null,
      keep_days: p.keep_days ?? null,
      older_than_iso: p.older_than_iso ?? null,
      resolved_cutoff_iso: p.resolved_cutoff_iso ?? null
    },
    totals: {
      scopes_applied: Number.isSafeInteger(t.scopes_applied) ? t.scopes_applied : 0,
      deleted_points: Number.isSafeInteger(t.deleted_points) ? t.deleted_points : 0,
      preserved_points: Number.isSafeInteger(t.preserved_points) ? t.preserved_points : 0,
      failed_points: Number.isSafeInteger(t.failed_points) ? t.failed_points : 0,
      reclaimed_bytes: Number.isSafeInteger(t.reclaimed_bytes) ? t.reclaimed_bytes : 0,
      surviving_verified: Number.isSafeInteger(t.surviving_verified) ? t.surviving_verified : 0,
      preserved_shared_links: Number.isSafeInteger(t.preserved_shared_links) ? t.preserved_shared_links : 0
    },
    scopes: (record?.scopes || []).map(sanitizeScopeEntry)
  };
}

function serializeBoundedLedger(rootIdentity, records, requiredApplyId) {
  const envelopeOverhead = Buffer.byteLength(
    `${canonicalJson({ version: AUDIT_VERSION, root_identity: rootIdentity, records: [] })}\n`, 'utf8'
  );
  const serialized = records.map(rec => ({
    record: rec,
    bytes: Buffer.byteLength(canonicalJson(rec), 'utf8')
  }));
  const retained = [];
  let totalBytes = envelopeOverhead;
  const activeIndices = new Set();
  for (let i = 0; i < serialized.length; i++) {
    const rec = serialized[i].record;
    if (rec.apply_id === requiredApplyId || rec.status === 'in_progress') activeIndices.add(i);
  }
  for (let i = 0; i < serialized.length; i++) {
    if (!activeIndices.has(i)) continue;
    const cost = serialized[i].bytes + (retained.length > 0 ? 1 : 0);
    if (retained.length >= MAX_AUDIT_RECORDS || totalBytes + cost > MAX_AUDIT_BYTES) {
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
    retained.push({ index: i, record: serialized[i].record });
    totalBytes += cost;
  }
  for (let i = 0; i < serialized.length; i++) {
    if (activeIndices.has(i)) continue;
    if (retained.length >= MAX_AUDIT_RECORDS) break;
    const cost = serialized[i].bytes + (retained.length > 0 ? 1 : 0);
    if (totalBytes + cost > MAX_AUDIT_BYTES) continue;
    retained.push({ index: i, record: serialized[i].record });
    totalBytes += cost;
  }
  retained.sort((a, b) => a.index - b.index);
  const finalRecords = retained.map(item => item.record);
  if (!finalRecords.some(rec => rec.apply_id === requiredApplyId)) {
    throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  }
  const payload = Buffer.from(
    `${canonicalJson({ version: AUDIT_VERSION, root_identity: rootIdentity, records: finalRecords })}\n`, 'utf8'
  );
  if (payload.length > MAX_AUDIT_BYTES) throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  return payload;
}

async function writeLedgerAtRootAsync({ fs, crypto, root, uid, records, requiredApplyId,
  reserveApplyIds = [], beforeRename = null, onConsumeReserve = null }) {
  const payload = serializeBoundedLedger(root.identity, records, requiredApplyId);
  let consumedReserve = false;
  const attemptWrite = async () => {
    const tmpLeaf = `${AUDIT_FILE}.${crypto.randomUUID()}.tmp`;
    const tmpPath = `/proc/self/fd/${root.fd}/${tmpLeaf}`;
    const finalPath = `/proc/self/fd/${root.fd}/${AUDIT_FILE}`;
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
      fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
    let fd;
    let created = false;
    let renamed = false;
    try {
      root.assertPlacement();
      fd = fs.openSync(tmpPath, flags, 0o600);
      created = true;
      let offset = 0;
      while (offset < payload.length) {
        const written = await fsWriteAsync(fs, fd, payload, offset, payload.length - offset);
        if (!Number.isInteger(written) || written <= 0) {
          throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
        }
        offset += written;
      }
      await fsFsyncAsync(fs, fd);
      const writtenStat = fs.fstatSync(fd, { bigint: true });
      if (!writtenStat.isFile() || Number(writtenStat.uid) !== uid ||
          (Number(writtenStat.mode) & 0o7777) !== 0o600 || Number(writtenStat.nlink) !== 1 ||
          Number(writtenStat.size) !== payload.length) {
        throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
      }
      const closing = fd;
      fd = undefined;
      await fsCloseAsync(fs, closing);
      root.assertPlacement();
      if (typeof beforeRename === 'function') await beforeRename({ consumedReserve });
      await fsRenameAsync(fs, tmpPath, finalPath);
      renamed = true;
      await fsFsyncAsync(fs, root.fd);
      const persisted = fs.lstatSync(finalPath, { bigint: true });
      if (!persisted.isFile() || Number(persisted.uid) !== uid ||
          (Number(persisted.mode) & 0o7777) !== 0o600 || Number(persisted.nlink) !== 1 ||
          Number(persisted.size) !== payload.length) {
        throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
      }
      root.assertPlacement();
    } catch (error) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch (_) { /* already failing */ }
      }
      if (created && !renamed) {
        try { fs.unlinkSync(tmpPath); } catch (_) { /* best effort cleanup */ }
      }
      throw error;
    }
  };
  try {
    try {
      await attemptWrite();
    } catch (firstErr) {
      if (firstErr?.code === 'ENOSPC' && Array.isArray(reserveApplyIds) && reserveApplyIds.length > 0) {
        let lastErr = firstErr;
        let freedAny = false;
        for (const id of reserveApplyIds) {
          if (!(await releaseReservationFileAsync({ fs, root, applyId: id }))) continue;
          freedAny = true;
          consumedReserve = true;
          if (typeof onConsumeReserve === 'function') onConsumeReserve(id);
          try {
            await attemptWrite();
            lastErr = null;
            break;
          } catch (retryErr) {
            lastErr = retryErr;
            if (retryErr?.code !== 'ENOSPC') break;
          }
        }
        if (!freedAny || lastErr) throw lastErr;
      } else {
        throw firstErr;
      }
    }
    return { consumedReserve };
  } catch (error) {
    if (error?.code === 'ENOSPC') throw retentionError('BACKUP_RETENTION_DISK_FULL', 507);
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  }
}

function buildWorstCaseOutcomeRecord(intentRecord) {
  const maxCode = 'E'.repeat(80);
  const scopes = (intentRecord?.scopes || []).map(scope => {
    const worstFailed = (scope.planned_candidates || []).map(cand => ({
      ...cand,
      error_code: maxCode,
      receipt_unlinked: true,
      archive_unlinked: true,
      reclaimed_bytes: Number.MAX_SAFE_INTEGER,
      retired: true,
      files_unlinked: 999999,
      mutation_uncertain: true
    }));
    return {
      ...scope,
      status: 'partial_failure',
      reclaimed_bytes: Number.MAX_SAFE_INTEGER,
      preserved_shared_links: 999999,
      deleted_points: [],
      failed_points: worstFailed
    };
  });
  return sanitizeAuditRecord({
    ...intentRecord,
    status: 'partial_failure',
    error_code: maxCode,
    completed_at: intentRecord?.started_at || '2026-01-01T00:00:00.000Z',
    totals: {
      scopes_applied: scopes.length,
      deleted_points: 999999,
      preserved_points: 999999,
      failed_points: 999999,
      reclaimed_bytes: Number.MAX_SAFE_INTEGER,
      surviving_verified: 999999,
      preserved_shared_links: 999999
    },
    scopes
  });
}

function createBackupRetentionAuditStore({ auditDir, fs = defaultFs, path = defaultPath,
  crypto = defaultCrypto, effectiveUid, spawn = defaultSpawn, spawnSync = defaultSpawnSync } = {}) {
  if (typeof auditDir !== 'string' || !auditDir || !path.isAbsolute(auditDir)) {
    throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  }
  const canonicalDir = path.resolve(auditDir);
  const runLockBindings = new Map();
  const intentRoots = new Map();
  const consumedReserveIds = new Set();

  function assertReservationValid(root, applyId, uid) {
    if (!UUID_RE.test(String(applyId || ''))) return;
    const filePath = `/proc/self/fd/${root.fd}/${reserveLeaf(applyId)}`;
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
    let fd;
    try {
      fd = fs.openSync(filePath, flags);
      const st = fs.fstatSync(fd, { bigint: true });
      const lst = fs.lstatSync(filePath, { bigint: true });
      const allocatedBytes = typeof st.blocks === 'bigint' ? st.blocks * 512n : 0n;
      if (!st.isFile() || Number(st.uid) !== uid || (Number(st.mode) & 0o7777) !== 0o600 ||
          Number(st.nlink) !== 1 || st.dev !== lst.dev || st.ino !== lst.ino ||
          Number(st.size) < MAX_AUDIT_BYTES || allocatedBytes < BigInt(MAX_AUDIT_BYTES)) {
        throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
      }
    } catch (error) {
      if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) { /* best effort */ } }
    }
  }

  function assertRunBindingIntact(root, applyId, uid) {
    const binding = runLockBindings.get(applyId);
    if (binding) {
      if (!sameIdentity(root.identity, binding.rootIdentity)) {
        throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
      }
      binding.root.assertPlacement();
      const lockPath = `/proc/self/fd/${root.fd}/${runLockLeaf(applyId)}`;
      verifyNamedRunLockInode(root, binding.lockFd, lockPath, uid);
      const st = fs.fstatSync(binding.lockFd, { bigint: true });
      if (st.dev !== binding.lockDev || st.ino !== binding.lockIno) {
        throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
      }
    }
    const boundRoot = intentRoots.get(applyId);
    if (boundRoot && !sameIdentity(root.identity, boundRoot)) {
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
  }

  async function withLockedRoot(fn) {
    const uid = uidOf(effectiveUid);
    const root = openAuditRoot({ auditDir: canonicalDir, create: true, fs, path, uid });
    try {
      await acquireAuditDirLockAsync({ fd: root.fd, spawn });
      return await fn(root, uid);
    } finally { root.close(); }
  }

  function assertLedgerOutcomeCapacity(rootIdentity, ledgerRecords, candidateIntent) {
    const worstCandidate = buildWorstCaseOutcomeRecord(candidateIntent);
    const expanded = [
      worstCandidate,
      ...ledgerRecords
        .filter(r => r.apply_id !== worstCandidate.apply_id)
        .map(r => (r.status === 'in_progress'
          ? { ...buildWorstCaseOutcomeRecord(r), status: 'in_progress' }
          : r))
    ];
    return serializeBoundedLedger(rootIdentity, expanded, worstCandidate.apply_id);
  }

  function upsertRecord(applyId, sanitized, { mode = 'intent', beforeWrite = null } = {}) {
    const isIntent = mode === 'intent';
    const isOutcome = mode === 'outcome';
    return withLockedRoot(async (root, uid) => {
      if (typeof beforeWrite === 'function') beforeWrite();
      assertRunBindingIntact(root, applyId, uid);
      const ledger = readLedgerAtRoot({ fs, root, uid });
      const idx = ledger.records.findIndex(r => r.apply_id === applyId);
      if (isIntent) {
        if (idx >= 0) throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
        const activeIds = new Set(ledger.records.filter(r => r.status === 'in_progress').map(r => r.apply_id));
        await sweepOrphanArtifactsAsync({
          root, uid, inProgressIds: activeIds, excludeApplyId: applyId, spawnSyncImpl: spawnSync
        });
        assertLedgerOutcomeCapacity(root.identity, ledger.records, sanitized);
        // Reserve full bounded ledger replacement capacity off the event loop so concurrent applies
        // enlarging retention-audit.json up to MAX_AUDIT_BYTES can never outgrow this apply's reserve.
        await writeReservationFileAsync({ fs, crypto, root, applyId, bytes: MAX_AUDIT_BYTES, uid });
      } else {
        if (idx < 0 || ledger.records[idx].status !== 'in_progress') {
          throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
        }
        const allowConsumedForOutcome = isOutcome && consumedReserveIds.has(applyId);
        if (!allowConsumedForOutcome) assertReservationValid(root, applyId, uid);
      }
      const next = idx >= 0
        ? ledger.records.map((r, i) => i === idx ? sanitized : r)
        : [sanitized, ...ledger.records];
      let writeOutcome;
      try {
        writeOutcome = await writeLedgerAtRootAsync({
          fs, crypto, root, uid, records: next, requiredApplyId: applyId,
          reserveApplyIds: isIntent ? [] : [applyId],
          onConsumeReserve: id => { consumedReserveIds.add(id); },
          beforeRename: async ({ consumedReserve = false } = {}) => {
            assertRunBindingIntact(root, applyId, uid);
            const allowConsumed = consumedReserve || (isOutcome && consumedReserveIds.has(applyId));
            if (!isIntent && !allowConsumed) assertReservationValid(root, applyId, uid);
            if (typeof beforeWrite === 'function') await beforeWrite();
          }
        });
      } catch (err) {
        if (isIntent) await releaseReservationFileAsync({ fs, root, applyId });
        throw err;
      }
      if (isIntent) {
        consumedReserveIds.delete(applyId);
        intentRoots.set(applyId, root.identity);
      } else if (isOutcome) {
        consumedReserveIds.delete(applyId);
        intentRoots.delete(applyId);
        await releaseReservationFileAsync({ fs, root, applyId });
      } else if (writeOutcome.consumedReserve) {
        // Progress write consumed the physical reserve due to ENOSPC: record consumption so a
        // subsequent terminal recordOutcome can still close this in_progress record if reallocation fails,
        // while refusing any further progress/deletion until a full reserve is re-allocated.
        consumedReserveIds.add(applyId);
        assertLedgerOutcomeCapacity(root.identity, next, sanitized);
        await writeReservationFileAsync({ fs, crypto, root, applyId, bytes: MAX_AUDIT_BYTES, uid });
        consumedReserveIds.delete(applyId);
      }
      return sanitized;
    });
  }

  function verifyNamedRunLockInode(root, lockFd, lockPath, uid) {
    const st = fs.fstatSync(lockFd, { bigint: true });
    const lst = fs.lstatSync(lockPath, { bigint: true });
    if (!st.isFile() || Number(st.uid) !== uid || (Number(st.mode) & 0o7777) !== 0o600 ||
        Number(st.nlink) !== 1 || st.dev !== lst.dev || st.ino !== lst.ino) {
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
    root.assertPlacement();
  }

  function makeRunLockHandle(root, lockFd, applyId) {
    let closed = false;
    const lockStat = fs.fstatSync(lockFd, { bigint: true });
    const binding = { root, rootIdentity: root.identity, lockFd, lockDev: lockStat.dev, lockIno: lockStat.ino };
    runLockBindings.set(applyId, binding);
    return {
      fd: lockFd,
      close({ unlink = false } = {}) {
        if (closed) return;
        closed = true;
        if (runLockBindings.get(applyId) === binding) runLockBindings.delete(applyId);
        if (unlink) unlinkRunLockFile({ fs, root, applyId });
        try { fs.closeSync(lockFd); } catch (_) { /* best effort */ }
        try { root.close(); } catch (_) { /* best effort */ }
      }
    };
  }

  function acquireRunLock(applyId) {
    if (!UUID_RE.test(String(applyId || ''))) {
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
    const uid = uidOf(effectiveUid);
    const rootLock = openAuditRoot({ auditDir: canonicalDir, create: true, fs, path, uid });
    let root;
    let lockFd;
    try {
      // Serialize run-lock creation + flock with orphan sweeping on the audit root directory!
      acquireFdFlock({
        fd: rootLock.fd, shared: false, spawnSync,
        conflictCode: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', conflictStatus: 503,
        unavailableCode: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', unavailableStatus: 503
      });
      root = openAuditRoot({ auditDir: canonicalDir, create: false, fs, path, uid });
      const lockPath = `/proc/self/fd/${root.fd}/${runLockLeaf(applyId)}`;
      const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
      lockFd = fs.openSync(lockPath, flags, 0o600);
      verifyNamedRunLockInode(root, lockFd, lockPath, uid);
      acquireFdFlock({
        fd: lockFd, shared: false, spawnSync,
        conflictCode: 'BACKUP_RETENTION_LOCK_HELD', conflictStatus: 409,
        unavailableCode: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', unavailableStatus: 503
      });
      verifyNamedRunLockInode(root, lockFd, lockPath, uid);
      fs.fsyncSync(root.fd);
      const handle = makeRunLockHandle(root, lockFd, applyId);
      root = undefined;
      lockFd = undefined;
      return handle;
    } catch (error) {
      if (lockFd !== undefined) { try { fs.closeSync(lockFd); } catch (_) { /* already failing */ } }
      if (root !== undefined) { try { root.close(); } catch (_) { /* already failing */ } }
      if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    } finally {
      try { rootLock.close(); } catch (_) { /* best effort */ }
    }
  }

  function acquireRunLockAsync(applyId) {
    if (!UUID_RE.test(String(applyId || ''))) {
      return Promise.reject(retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503));
    }
    return withLockedRoot(async (lockedRoot, uid) => {
      let ownRoot;
      let lockFd;
      try {
        ownRoot = openAuditRoot({ auditDir: canonicalDir, create: false, fs, path, uid });
        const lockPath = `/proc/self/fd/${ownRoot.fd}/${runLockLeaf(applyId)}`;
        const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
        lockFd = fs.openSync(lockPath, flags, 0o600);
        verifyNamedRunLockInode(ownRoot, lockFd, lockPath, uid);
        await acquireFdFlockAsync({
          fd: lockFd, shared: false, spawn,
          ...(spawnSync !== defaultSpawnSync ? { spawnSync } : {}),
          conflictCode: 'BACKUP_RETENTION_LOCK_HELD', conflictStatus: 409,
          unavailableCode: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', unavailableStatus: 503
        });
        verifyNamedRunLockInode(ownRoot, lockFd, lockPath, uid);
        await fsFsyncAsync(fs, lockedRoot.fd);
        const handle = makeRunLockHandle(ownRoot, lockFd, applyId);
        ownRoot = undefined;
        lockFd = undefined;
        return handle;
      } catch (error) {
        if (lockFd !== undefined) { try { fs.closeSync(lockFd); } catch (_) { /* already failing */ } }
        if (ownRoot !== undefined) { try { ownRoot.close(); } catch (_) { /* already failing */ } }
        if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
        throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
      }
    });
  }

  async function assertNotRunningAsync(root, applyId, uid, spawnSyncImpl) {
    if (!UUID_RE.test(String(applyId || ''))) return;
    const lockPath = `/proc/self/fd/${root.fd}/${runLockLeaf(applyId)}`;
    let fd;
    try {
      fd = fs.openSync(lockPath, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      if (!st.isFile() || Number(st.uid) !== uid || (Number(st.mode) & 0o7777) !== 0o600) {
        throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
      }
      await acquireFdFlockAsync({
        fd, shared: false, spawn,
        ...(spawnSyncImpl && spawnSyncImpl !== defaultSpawnSync ? { spawnSync: spawnSyncImpl } : {}),
        conflictCode: 'BACKUP_RETENTION_LOCK_HELD', conflictStatus: 409,
        unavailableCode: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', unavailableStatus: 503
      });
    } finally {
      try { fs.closeSync(fd); } catch (_) { /* best effort */ }
    }
  }

  async function sweepOrphanArtifactsAsync({ root, uid, inProgressIds, excludeApplyId = null,
    targetApplyId = null, spawnSyncImpl = spawnSync }) {
    let entries;
    try { entries = fs.readdirSync(`/proc/self/fd/${root.fd}`); }
    catch (_) { return 0; }
    const candidateIds = new Set();
    for (const leaf of entries) {
      const m = RESERVE_LEAF_RE.exec(leaf) || RUN_LOCK_LEAF_RE.exec(leaf);
      if (!m) continue;
      const id = m[1];
      if (inProgressIds.has(id) || id === excludeApplyId) continue;
      if (targetApplyId !== null && id !== targetApplyId) continue;
      candidateIds.add(id);
    }
    let cleaned = 0;
    for (const id of candidateIds) {
      try {
        await assertNotRunningAsync(root, id, uid, spawnSyncImpl);
      } catch (err) {
        if (err?.code === 'BACKUP_RETENTION_LOCK_HELD') {
          if (targetApplyId === id) throw err;
          continue;
        }
        throw err;
      }
      const freedRes = await releaseReservationFileAsync({ fs, root, applyId: id });
      const lockPath = `/proc/self/fd/${root.fd}/${runLockLeaf(id)}`;
      let freedLock = false;
      try { fs.unlinkSync(lockPath); freedLock = true; }
      catch (err) { if (err?.code !== 'ENOENT') throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503); }
      if (freedRes || freedLock) cleaned++;
    }
    if (cleaned > 0) {
      try { await fsFsyncAsync(fs, root.fd); } catch (_) { /* best effort */ }
    }
    return cleaned;
  }

  function reconcileInterrupted({ applyId = null, actorId = null, interfaceKind = 'cli',
    nowFn = Date.now, spawnSync: spawnSyncOverride = spawnSync, beforeWrite = null } = {}) {
    if (applyId !== null && !UUID_RE.test(String(applyId))) {
      throw retentionError('BACKUP_RETENTION_INVALID_INPUT', 400);
    }
    return withLockedRoot(async (root, uid) => {
      if (typeof beforeWrite === 'function') beforeWrite();
      const ledger = readLedgerAtRoot({ fs, root, uid });
      const inProgressIds = new Set(ledger.records.filter(r => r.status === 'in_progress').map(r => r.apply_id));
      const orphansCleaned = await sweepOrphanArtifactsAsync({
        root, uid, inProgressIds, targetApplyId: applyId, spawnSyncImpl: spawnSyncOverride
      });
      const targets = ledger.records.filter(r => r.status === 'in_progress' && (applyId === null || r.apply_id === applyId));
      if (!targets.length) {
        return {
          reconciled: [],
          remaining_in_progress: inProgressIds.size,
          orphans_cleaned: orphansCleaned
        };
      }
      for (const rec of targets) await assertNotRunningAsync(root, rec.apply_id, uid, spawnSyncOverride);
      if (typeof beforeWrite === 'function') beforeWrite();
      const nowIso = new Date(nowFn()).toISOString();
      const targetIds = new Set(targets.map(r => r.apply_id));
      const reconciled = [];
      const next = ledger.records.map(rec => {
        if (!targetIds.has(rec.apply_id)) return rec;
        let unresolvedPending = 0;
        const resolvedScopes = (rec.scopes || []).map(scope => {
          if (!scope?.pending_point) return scope;
          const pending = scope.pending_point;
          const alreadyAccounted =
            (scope.deleted_points || []).some(p => p.point_id === pending.point_id) ||
            (scope.failed_points || []).some(p => p.point_id === pending.point_id);
          if (alreadyAccounted) {
            return { ...scope, pending_point: null };
          }
          unresolvedPending++;
          return {
            ...scope,
            status: 'partial_failure',
            pending_point: null,
            failed_points: [
              ...(scope.failed_points || []),
              {
                ...pending,
                error_code: 'BACKUP_RETENTION_APPLY_INTERRUPTED',
                mutation_uncertain: true
              }
            ]
          };
        });
        const mutated = unresolvedPending > 0 || (rec.totals?.deleted_points || 0) > 0 ||
          (rec.totals?.failed_points || 0) > 0 ||
          resolvedScopes.some(s => (s.deleted_points?.length || 0) > 0 || (s.failed_points?.length || 0) > 0);
        const updated = sanitizeAuditRecord({
          ...rec,
          status: mutated ? 'partial_failure' : 'failed',
          error_code: 'BACKUP_RETENTION_APPLY_INTERRUPTED',
          completed_at: nowIso,
          reconciled_at: nowIso,
          reconciled_by: actorId,
          reconciled_via: interfaceKind,
          totals: {
            ...(rec.totals || {}),
            failed_points: (rec.totals?.failed_points || 0) + unresolvedPending
          },
          scopes: resolvedScopes
        });
        reconciled.push(updated);
        return updated;
      });
      await writeLedgerAtRootAsync({
        fs, crypto, root, uid, records: next, requiredApplyId: reconciled[0].apply_id,
        reserveApplyIds: reconciled.map(r => r.apply_id),
        beforeRename: async () => {
          for (const rec of targets) await assertNotRunningAsync(root, rec.apply_id, uid, spawnSyncOverride);
          if (typeof beforeWrite === 'function') beforeWrite();
        }
      });
      for (const rec of reconciled) {
        await releaseReservationFileAsync({ fs, root, applyId: rec.apply_id });
        unlinkRunLockFile({ fs, root, applyId: rec.apply_id });
      }
      return {
        reconciled,
        remaining_in_progress: next.filter(r => r.status === 'in_progress').length,
        orphans_cleaned: orphansCleaned
      };
    });
  }

  function assertOutcomeCapacity(intentOrWorstCase) {
    const sanitized = sanitizeAuditRecord({ ...intentOrWorstCase, status: 'in_progress' });
    return withLockedRoot((root, uid) => {
      const ledger = readLedgerAtRoot({ fs, root, uid });
      assertLedgerOutcomeCapacity(root.identity, ledger.records, sanitized);
      return true;
    });
  }

  function recordIntent(entry, options = {}) {
    const sanitized = sanitizeAuditRecord({ ...entry, status: 'in_progress' });
    return upsertRecord(sanitized.apply_id, sanitized, { mode: 'intent', beforeWrite: options?.beforeWrite || null });
  }

  function recordProgress(applyId, entry) {
    const sanitized = sanitizeAuditRecord({ ...entry, apply_id: applyId, status: 'in_progress' });
    return upsertRecord(applyId, sanitized, { mode: 'progress' });
  }

  function recordOutcome(applyId, entry) {
    const sanitized = sanitizeAuditRecord({ ...entry, apply_id: applyId });
    return upsertRecord(applyId, sanitized, { mode: 'outcome' });
  }

  function readRecords() {
    const uid = uidOf(effectiveUid);
    const root = openAuditRoot({ auditDir: canonicalDir, create: false, allowMissing: true, fs, path, uid });
    if (!root) return [];
    try { return readLedgerAtRoot({ fs, root, uid }).records; }
    finally { root.close(); }
  }

  function listInterrupted() {
    return readRecords().filter(r => r.status === 'in_progress');
  }

  return Object.freeze({
    auditDir: canonicalDir,
    assertOutcomeCapacity, acquireRunLock, acquireRunLockAsync, reconcileInterrupted,
    recordIntent, recordProgress, recordOutcome, readRecords, listInterrupted
  });
}

module.exports = Object.freeze({
  AUDIT_FILE,
  AUDIT_VERSION,
  MAX_AUDIT_RECORDS,
  MAX_AUDIT_BYTES,
  resolveRetentionAuditDir,
  resolveCameraRestoreScratchDirs,
  sanitizeAuditRecord,
  buildWorstCaseOutcomeRecord,
  createBackupRetentionAuditStore
});
