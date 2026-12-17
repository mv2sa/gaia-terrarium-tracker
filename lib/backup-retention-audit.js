'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { spawn: defaultSpawn } = require('node:child_process');
const { types } = require('node:util');
const { pathsOverlap } = require('./backup-destination-config');
const { retentionError, canonicalJson } = require('./backup-retention-preview');

const AUDIT_FILE = 'retention-audit.json';
const AUDIT_VERSION = 1;
const MAX_AUDIT_RECORDS = 200;
const MAX_AUDIT_BYTES = 4 * 1024 * 1024;
const AUDIT_LOCK_TIMEOUT_MS = 6000;
const SAFE_STATUS = new Set(['in_progress', 'applied', 'noop', 'partial_failure', 'failed']);
const SAFE_CODE_RE = /^[A-Z][A-Z0-9_]{0,79}$/;

function uidOf(effectiveUid) {
  return typeof effectiveUid === 'function' ? effectiveUid() :
    effectiveUid === undefined ? process.getuid() : effectiveUid;
}

function resolveRetentionAuditDir({ env = {}, notesDir, path: pathImpl = defaultPath } = {}) {
  if (typeof notesDir !== 'string' || !notesDir || !pathImpl.isAbsolute(notesDir)) {
    throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  }
  const resolvedNotes = pathImpl.resolve(notesDir);
  let target = pathImpl.join(pathImpl.dirname(resolvedNotes), 'backup-retention-audit');
  if (env && typeof env === 'object' && !types.isProxy(env)) {
    const desc = Object.getOwnPropertyDescriptor(env, 'BACKUP_RETENTION_AUDIT_DIR');
    if (desc && Object.hasOwn(desc, 'value') && desc.value !== undefined && desc.value !== '') {
      if (typeof desc.value !== 'string' || desc.value.includes('\0') ||
          !pathImpl.isAbsolute(desc.value) || pathImpl.resolve(desc.value) !== desc.value ||
          pathImpl.normalize(desc.value) !== desc.value) {
        throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
      }
      target = desc.value;
    }
  }
  if (pathsOverlap(target, resolvedNotes, pathImpl)) {
    throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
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
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) { /* best effort */ }
      if (!settled) {
        settled = true;
        reject(retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503));
      }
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
      if (signal || code !== 0) done(retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503));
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

function openAuditRoot({ auditDir, create, fs, path, uid }) {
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

function writeLedgerAtRoot({ fs, crypto, root, uid, records, requiredApplyId }) {
  const payload = serializeBoundedLedger(root.identity, records, requiredApplyId);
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
      const written = fs.writeSync(fd, payload, offset, payload.length - offset, null);
      if (!Number.isInteger(written) || written <= 0) {
        throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
      }
      offset += written;
    }
    fs.fsyncSync(fd);
    const writtenStat = fs.fstatSync(fd, { bigint: true });
    if (!writtenStat.isFile() || Number(writtenStat.uid) !== uid ||
        (Number(writtenStat.mode) & 0o7777) !== 0o600 || Number(writtenStat.nlink) !== 1 ||
        Number(writtenStat.size) !== payload.length) {
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
    const closing = fd;
    fd = undefined;
    fs.closeSync(closing);
    root.assertPlacement();
    fs.renameSync(tmpPath, finalPath);
    renamed = true;
    fs.fsyncSync(root.fd);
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
  crypto = defaultCrypto, effectiveUid, spawn = defaultSpawn } = {}) {
  if (typeof auditDir !== 'string' || !auditDir || !path.isAbsolute(auditDir)) {
    throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  }
  const canonicalDir = path.resolve(auditDir);

  async function withLockedRoot(fn) {
    const uid = uidOf(effectiveUid);
    const root = openAuditRoot({ auditDir: canonicalDir, create: true, fs, path, uid });
    try {
      await acquireAuditDirLockAsync({ fd: root.fd, spawn });
      return fn(root, uid);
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
    serializeBoundedLedger(rootIdentity, expanded, worstCandidate.apply_id);
  }

  function upsertRecord(applyId, sanitized, { reserveOutcome = false } = {}) {
    return withLockedRoot((root, uid) => {
      const ledger = readLedgerAtRoot({ fs, root, uid });
      if (reserveOutcome) {
        assertLedgerOutcomeCapacity(root.identity, ledger.records, sanitized);
      }
      const idx = ledger.records.findIndex(r => r.apply_id === applyId);
      const next = idx >= 0
        ? ledger.records.map((r, i) => i === idx ? sanitized : r)
        : [sanitized, ...ledger.records];
      writeLedgerAtRoot({ fs, crypto, root, uid, records: next, requiredApplyId: applyId });
      return sanitized;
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

  function recordIntent(entry) {
    const sanitized = sanitizeAuditRecord({ ...entry, status: 'in_progress' });
    return upsertRecord(sanitized.apply_id, sanitized, { reserveOutcome: true });
  }

  function recordProgress(applyId, entry) {
    const sanitized = sanitizeAuditRecord({ ...entry, apply_id: applyId, status: 'in_progress' });
    return upsertRecord(applyId, sanitized);
  }

  function recordOutcome(applyId, entry) {
    const sanitized = sanitizeAuditRecord({ ...entry, apply_id: applyId });
    return upsertRecord(applyId, sanitized);
  }

  function readRecords() {
    const uid = uidOf(effectiveUid);
    const root = openAuditRoot({ auditDir: canonicalDir, create: false, fs, path, uid });
    try { return readLedgerAtRoot({ fs, root, uid }).records; }
    finally { root.close(); }
  }

  function listInterrupted() {
    return readRecords().filter(r => r.status === 'in_progress');
  }

  return Object.freeze({
    assertOutcomeCapacity, recordIntent, recordProgress, recordOutcome, readRecords, listInterrupted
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
