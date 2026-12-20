'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  AUDIT_FILE, AUDIT_VERSION, MAX_AUDIT_RECORDS, MAX_AUDIT_BYTES,
  resolveRetentionAuditDir, resolveCameraRestoreScratchDirs, sanitizeAuditRecord, createBackupRetentionAuditStore
} = require('../lib/backup-retention-audit');
const createTempDirCleanup = require('./temp-dir-cleanup');

const cleanup = createTempDirCleanup(fs, { restoreWritable: true });
let root;

function fsOverrides(overrides) {
  return new Proxy(fs, {
    get(target, key) {
      return Object.hasOwn(overrides, key) ? overrides[key] : target[key];
    }
  });
}

function sampleRecord(applyId, overrides = {}) {
  return {
    apply_id: applyId,
    status: 'applied',
    error_code: null,
    started_at: '2026-01-01T00:00:00.000Z',
    completed_at: '2026-01-01T00:00:01.000Z',
    preview_digest: 'a'.repeat(64),
    actor_id: 'owner-1',
    interface_kind: 'http',
    policy: { keep_last: 2, keep_days: null, older_than_iso: null, resolved_cutoff_iso: null },
    totals: {
      scopes_applied: 1, deleted_points: 1, preserved_points: 2, failed_points: 0,
      reclaimed_bytes: 512, surviving_verified: 2, preserved_shared_links: 0
    },
    scopes: [{
      category: 'application_archives',
      scope_id: 'dest:a',
      destination_id: 'a',
      destination_label: '/mnt/private-backup-label-never-persisted',
      status: 'applied',
      surviving_verified: 2,
      reclaimed_bytes: 512,
      preserved_shared_links: 0,
      planned_candidates: [{
        point_id: 'p1', category: 'application_archives', source_kind: 'manual_delivery',
        sha256: 'b'.repeat(64), manifest_sha256: null
      }],
      deleted_points: [{
        point_id: 'p1', category: 'application_archives', source_kind: 'manual_delivery',
        sha256: 'b'.repeat(64), manifest_sha256: null, reclaimed_bytes: 512
      }],
      preserved_points: [{
        point_id: 'p2', category: 'application_archives', source_kind: 'manual_delivery',
        sha256: 'c'.repeat(64), manifest_sha256: null, reasons: ['latest_verified']
      }],
      failed_points: []
    }],
    ...overrides
  };
}

beforeEach(() => {
  root = cleanup.trackTempDir(path.join(os.tmpdir(), 'retention-audit-'));
});
afterEach(() => {
  cleanup.cleanupTempDirs();
});

describe('resolveRetentionAuditDir', () => {
  test('defaults to sibling directory and validates explicit env override', () => {
    const notesDir = path.join(root, 'notes');
    const custom = path.join(root, 'custom-audit');
    expect(resolveRetentionAuditDir({ notesDir })).toBe(path.join(root, 'backup-retention-audit'));
    expect(resolveRetentionAuditDir({ env: { BACKUP_RETENTION_AUDIT_DIR: '' }, notesDir }))
      .toBe(path.join(root, 'backup-retention-audit'));
    expect(resolveRetentionAuditDir({ env: { BACKUP_RETENTION_AUDIT_DIR: custom }, notesDir })).toBe(custom);
    expect(resolveRetentionAuditDir({ env: new Proxy({}, {}), notesDir }))
      .toBe(path.join(root, 'backup-retention-audit'));
  });

  test.each([
    { notesDir: '' },
    { notesDir: 'relative/notes' },
    { notesDir: '/tmp/notes', env: { BACKUP_RETENTION_AUDIT_DIR: 'relative' } },
    { notesDir: '/tmp/notes', env: { BACKUP_RETENTION_AUDIT_DIR: '/tmp/a/../b' } },
    { notesDir: '/tmp/notes', env: { BACKUP_RETENTION_AUDIT_DIR: '/tmp/bad\0path' } },
    { notesDir: '/tmp/notes', env: { BACKUP_RETENTION_AUDIT_DIR: 123 } },
    { notesDir: '/tmp/notes', env: { BACKUP_RETENTION_AUDIT_DIR: '/tmp/notes/sub' } },
    { notesDir: '/tmp/notes', env: { BACKUP_RETENTION_AUDIT_DIR: '/tmp/notes' } }
  ])('rejects invalid or overlapping audit dir %#', args => {
    expect(() => resolveRetentionAuditDir(args)).toThrow(
      expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 })
    );
  });

  test('resolveCameraRestoreScratchDirs validates BACKUP_CAMERA_RESTORE_SCRATCH_DIRS strictly', () => {
    const notesDir = path.join(root, 'notes');
    const s1 = path.join(root, 'scratch-1');
    const s2 = path.join(root, 'scratch-2');
    expect(resolveCameraRestoreScratchDirs({ notesDir })).toEqual([]);
    expect(resolveCameraRestoreScratchDirs({ env: new Proxy({}, {}), notesDir })).toEqual([]);
    expect(resolveCameraRestoreScratchDirs({
      env: { BACKUP_CAMERA_RESTORE_SCRATCH_DIRS: JSON.stringify([s1, s2]) }, notesDir
    })).toEqual([s1, s2]);
    for (const bad of ['{', '"str"', JSON.stringify(['relative']), JSON.stringify([s1, s1]),
      JSON.stringify([path.join(notesDir, 'sub')]), JSON.stringify(Array.from({ length: 17 }, (_, i) => `/s${i}`)),
      'x'.repeat(17000)]) {
      expect(() => resolveCameraRestoreScratchDirs({
        env: { BACKUP_CAMERA_RESTORE_SCRATCH_DIRS: bad }, notesDir
      })).toThrow();
    }
  });
});

describe('sanitizeAuditRecord', () => {
  test('strips destination_label/private fields, preserves per-file mutation evidence, and clamps invalid enums', () => {
    const dirty = {
      apply_id: 123, status: 'bogus', error_code: 'bad /secret/path',
      started_at: 42, completed_at: null, preview_digest: null,
      actor_id: 99, interface_kind: 'cli', hostPath: '/secret/host',
      policy: {}, totals: { deleted_points: 'x' },
      scopes: [{
        category: 'raw_camera_media', scope_id: 'camera', destination_id: 9,
        destination_label: '/mnt/private-backup', status: 7, surviving_verified: -1, reclaimed_bytes: 'bad',
        planned_candidates: [{ point_id: 'c1', category: 'raw_camera_media', source_kind: 'raw_camera_point', manifest_sha256: 'a'.repeat(64) }],
        deleted_points: [{
          point_id: 1, category: 'raw_camera_media', reclaimed_bytes: -5,
          preserved_shared_links: 3, sync_uncertain: true, secret: '/private'
        }],
        preserved_points: [{ point_id: 'p', reasons: ['ok', 5] }],
        failed_points: [{
          point_id: 'f', error_code: 'invalid lower',
          receipt_unlinked: true, archive_unlinked: false, reclaimed_bytes: 77,
          retired: true, files_unlinked: 4, mutation_uncertain: true
        }]
      }]
    };
    const clean = sanitizeAuditRecord(dirty);
    const json = JSON.stringify(clean);
    expect(json).not.toContain('/secret');
    expect(json).not.toContain('/private');
    expect(json).not.toContain('/mnt/private-backup');
    expect(clean.scopes[0].destination_label).toBeUndefined();
    expect(clean).toMatchObject({
      apply_id: '', status: 'failed', error_code: null, interface_kind: 'cli',
      totals: { deleted_points: 0, reclaimed_bytes: 0 }
    });
    expect(clean.scopes[0].planned_candidates).toHaveLength(1);
    expect(clean.scopes[0].deleted_points[0]).toMatchObject({
      reclaimed_bytes: 0, preserved_shared_links: 3, sync_uncertain: true
    });
    expect(clean.scopes[0].preserved_points[0].reasons).toEqual(['ok']);
    expect(clean.scopes[0].failed_points[0]).toMatchObject({
      error_code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE',
      receipt_unlinked: true, archive_unlinked: false, reclaimed_bytes: 77,
      retired: true, files_unlinked: 4, mutation_uncertain: true
    });
  });
});

describe('createBackupRetentionAuditStore', () => {
  test('validates auditDir argument', () => {
    expect(() => createBackupRetentionAuditStore()).toThrow(
      expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' })
    );
    expect(() => createBackupRetentionAuditStore({ auditDir: 'relative' })).toThrow(
      expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' })
    );
  });

  test('writes atomic mode-0600 ledger asynchronously, persists per-point progress, lists interrupted applies, and strips destination_label', async () => {
    const auditDir = path.join(root, 'audit');
    const store = createBackupRetentionAuditStore({ auditDir });
    const intent = await store.recordIntent(sampleRecord('apply-1', { status: 'applied' }));
    expect(intent.status).toBe('in_progress');
    expect(store.listInterrupted().map(r => r.apply_id)).toEqual(['apply-1']);
    expect(fs.statSync(auditDir).mode & 0o7777).toBe(0o700);
    const ledgerPath = path.join(auditDir, AUDIT_FILE);
    expect(fs.statSync(ledgerPath).mode & 0o7777).toBe(0o600);
    expect(fs.statSync(ledgerPath).nlink).toBe(1);
    expect(fs.readFileSync(ledgerPath, 'utf8')).not.toContain('/mnt/private-backup');

    const progress = await store.recordProgress('apply-1', sampleRecord('apply-1', { status: 'applied' }));
    expect(progress.status).toBe('in_progress');
    expect(progress.scopes[0].planned_candidates).toHaveLength(1);

    const done = await store.recordOutcome('apply-1', sampleRecord('apply-1', { status: 'applied' }));
    expect(done.status).toBe('applied');
    expect(store.listInterrupted()).toEqual([]);

    await store.recordIntent(sampleRecord('apply-2', { status: 'noop' }));
    await store.recordOutcome('apply-2', sampleRecord('apply-2', { status: 'noop' }));
    const records = store.readRecords();
    expect(records.map(r => [r.apply_id, r.status])).toEqual([
      ['apply-2', 'noop'], ['apply-1', 'applied']
    ]);
    expect(AUDIT_VERSION).toBe(1);
    expect(MAX_AUDIT_RECORDS).toBe(200);
    expect(MAX_AUDIT_BYTES).toBe(4 * 1024 * 1024);
  });

  test('bounds records to MAX_AUDIT_RECORDS and MAX_AUDIT_BYTES', async () => {
    const auditDir = path.join(root, 'bounded');
    const store = createBackupRetentionAuditStore({ auditDir });
    await store.recordIntent(sampleRecord('seed-0'));
    await store.recordOutcome('seed-0', sampleRecord('seed-0'));
    const ledgerPath = path.join(auditDir, AUDIT_FILE);
    const current = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    current.records = Array.from({ length: MAX_AUDIT_RECORDS }, (_, i) => sanitizeAuditRecord(sampleRecord(`old-${i}`)));
    fs.writeFileSync(ledgerPath, `${JSON.stringify(current)}\n`, { mode: 0o600 });
    await store.recordIntent(sampleRecord('newest'));
    await store.recordOutcome('newest', sampleRecord('newest'));
    const after = store.readRecords();
    expect(after).toHaveLength(MAX_AUDIT_RECORDS);
    expect(after[0].apply_id).toBe('newest');

    const huge = sampleRecord('huge', {
      scopes: [{
        category: 'application_archives', scope_id: 'dest:a', status: 'applied',
        deleted_points: Array.from({ length: 30000 }, (_, i) => ({
          point_id: `point-${i}-${'x'.repeat(120)}`, category: 'application_archives',
          source_kind: 'manual_delivery', sha256: 'a'.repeat(64), reclaimed_bytes: 1
        })),
        preserved_points: [], failed_points: []
      }]
    });
    await expect(store.recordIntent(huge)).rejects.toMatchObject({
      code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503
    });
    expect(store.readRecords()[0].apply_id).toBe('newest');
  });

  test('fails closed on unsafe audit dir mode, symlink, corrupt ledger, wrong permissions, hardlink, and root identity mismatch', async () => {
    const pubDir = path.join(root, 'public');
    fs.mkdirSync(pubDir, { mode: 0o755 });
    fs.chmodSync(pubDir, 0o755);
    await expect(createBackupRetentionAuditStore({ auditDir: pubDir }).recordIntent(sampleRecord('x')))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' });

    const linkDir = path.join(root, 'link');
    fs.symlinkSync(pubDir, linkDir);
    await expect(createBackupRetentionAuditStore({ auditDir: linkDir }).recordIntent(sampleRecord('x')))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' });

    const goodDir = path.join(root, 'good');
    const store = createBackupRetentionAuditStore({ auditDir: goodDir });
    await store.recordIntent(sampleRecord('ok'));
    await store.recordOutcome('ok', sampleRecord('ok'));
    const ledgerPath = path.join(goodDir, AUDIT_FILE);

    fs.chmodSync(ledgerPath, 0o644);
    expect(() => store.readRecords()).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));
    fs.chmodSync(ledgerPath, 0o600);

    const hl = path.join(root, 'hl');
    fs.linkSync(ledgerPath, hl);
    expect(() => store.readRecords()).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));
    fs.unlinkSync(hl);

    const wrongId = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    wrongId.root_identity.ino = '999999999999';
    fs.writeFileSync(ledgerPath, JSON.stringify(wrongId), { mode: 0o600 });
    expect(() => store.readRecords()).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    fs.writeFileSync(ledgerPath, '{bad', { mode: 0o600 });
    expect(() => store.readRecords()).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    const emptyDir = path.join(root, 'empty');
    fs.mkdirSync(emptyDir, { mode: 0o700 });
    expect(createBackupRetentionAuditStore({ auditDir: emptyDir }).readRecords()).toEqual([]);
  });

  test('maps ENOSPC on mkdir and write to BACKUP_RETENTION_DISK_FULL (507) and cleans temp file', async () => {
    const dirNoSpace = path.join(root, 'no-space-dir');
    const enospc = () => Object.assign(new Error('no space'), { code: 'ENOSPC' });
    const mkdirFail = fsOverrides({ mkdirSync: () => { throw enospc(); } });
    await expect(createBackupRetentionAuditStore({ auditDir: dirNoSpace, fs: mkdirFail })
      .recordIntent(sampleRecord('x'))).rejects.toMatchObject({
      code: 'BACKUP_RETENTION_DISK_FULL', status: 507
    });

    const writeDir = path.join(root, 'write-enospc');
    const realStore = createBackupRetentionAuditStore({ auditDir: writeDir });
    await realStore.recordIntent(sampleRecord('keep'));
    await realStore.recordOutcome('keep', sampleRecord('keep'));
    const writeFail = fsOverrides({
      write: (_fd, _buf, _off, _len, _pos, cb) => cb(enospc()),
      writeSync: () => { throw enospc(); }
    });
    await expect(createBackupRetentionAuditStore({ auditDir: writeDir, fs: writeFail })
      .recordIntent(sampleRecord('next'))).rejects.toMatchObject({
      code: 'BACKUP_RETENTION_DISK_FULL', status: 507
    });
    expect(fs.readdirSync(writeDir)).toEqual([AUDIT_FILE]);
    expect(realStore.readRecords().map(r => r.apply_id)).toEqual(['keep']);
  });

  test('handles injected read/write/close/stat/placement faults and non-blocking async flock/IO cleanly', async () => {
    const dir = path.join(root, 'faults');
    const realStore = createBackupRetentionAuditStore({ auditDir: dir });
    await realStore.recordIntent(sampleRecord('init'));
    await realStore.recordOutcome('init', sampleRecord('init'));

    // Pass 10 Finding 9: 4 MiB CSPRNG reservation and ledger write run off the event loop (timer fires during I/O)!
    let timerTicks = 0;
    const tickInterval = setInterval(() => { timerTicks++; }, 1);
    const slowAsyncFs = fsOverrides({
      write: (fd, buf, off, len, pos, cb) => setTimeout(() => fs.write(fd, buf, off, len, pos, cb), 5)
    });
    try {
      const asyncDir = path.join(root, 'async-event-loop');
      const asyncStore = createBackupRetentionAuditStore({ auditDir: asyncDir, fs: slowAsyncFs });
      await asyncStore.recordIntent(sampleRecord('nonblock'));
      expect(timerTicks).toBeGreaterThan(0);
    } finally {
      clearInterval(tickInterval);
    }

    const shortRead = fsOverrides({ readSync: () => 0 });
    expect(() => createBackupRetentionAuditStore({ auditDir: dir, fs: shortRead }).readRecords())
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    let reads = 0;
    const changedRead = fsOverrides({
      readSync: (...a) => { reads++; return fs.readSync(...a); },
      fstatSync: (fd, opts) => {
        const st = fs.fstatSync(fd, opts);
        if (reads > 0) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: st.size + 1n });
        return st;
      }
    });
    expect(() => createBackupRetentionAuditStore({ auditDir: dir, fs: changedRead }).readRecords())
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    const shortWrite = fsOverrides({
      write: (_fd, _buf, _off, _len, _pos, cb) => cb(null, 0),
      writeSync: () => 0
    });
    await expect(createBackupRetentionAuditStore({ auditDir: dir, fs: shortWrite }).recordIntent(sampleRecord('z')))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' });

    const openFail = fsOverrides({
      openSync: (p, ...rest) => {
        if (String(p).endsWith(AUDIT_FILE)) throw Object.assign(new Error('eacces'), { code: 'EACCES' });
        return fs.openSync(p, ...rest);
      }
    });
    expect(() => createBackupRetentionAuditStore({ auditDir: dir, fs: openFail }).readRecords())
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    const closeFail = fsOverrides({
      closeSync: fd => { fs.closeSync(fd); throw new Error('close err'); }
    });
    expect(() => createBackupRetentionAuditStore({ auditDir: dir, fs: closeFail }).readRecords())
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    let renamed = false;
    const badPostStat = fsOverrides({
      rename: (a, b, cb) => { renamed = true; return fs.rename(a, b, cb); },
      renameSync: (...a) => { renamed = true; return fs.renameSync(...a); },
      lstatSync: (p, opts) => {
        const st = fs.lstatSync(p, opts);
        if (renamed && String(p).endsWith(AUDIT_FILE)) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mode: 0o100644n });
        }
        return st;
      }
    });
    await expect(createBackupRetentionAuditStore({ auditDir: dir, fs: badPostStat }).recordIntent(sampleRecord('bad')))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' });

    let wrote = false;
    const badWritten = fsOverrides({
      write: (fd, buf, off, len, pos, cb) => { wrote = true; return fs.write(fd, buf, off, len, pos, cb); },
      writeSync: (...a) => { wrote = true; return fs.writeSync(...a); },
      fstatSync: (fd, opts) => {
        const st = fs.fstatSync(fd, opts);
        if (wrote) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mode: 0o100644n });
        return st;
      }
    });
    await expect(createBackupRetentionAuditStore({ auditDir: dir, fs: badWritten }).recordIntent(sampleRecord('bad2')))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' });

    expect(() => createBackupRetentionAuditStore({ auditDir: dir, effectiveUid: () => process.getuid() + 1 }).readRecords())
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    const driftDir = path.join(root, 'drift-audit');
    fs.mkdirSync(driftDir, { mode: 0o700 });
    let closedTemp = false;
    const driftFs = fsOverrides({
      close: (fd, cb) => fs.close(fd, err => {
        if (!closedTemp) { closedTemp = true; fs.chmodSync(driftDir, 0o755); }
        cb(err);
      }),
      closeSync: fd => { fs.closeSync(fd); if (!closedTemp) { closedTemp = true; fs.chmodSync(driftDir, 0o755); } }
    });
    await expect(createBackupRetentionAuditStore({ auditDir: driftDir, fs: driftFs }).recordIntent(sampleRecord('d')))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' });
    fs.chmodSync(driftDir, 0o700);

    const eioWrite = fsOverrides({
      rename: (_a, _b, cb) => cb(Object.assign(new Error('eio'), { code: 'EIO' })),
      renameSync: () => { throw Object.assign(new Error('eio'), { code: 'EIO' }); }
    });
    await expect(createBackupRetentionAuditStore({ auditDir: driftDir, fs: eioWrite }).recordIntent(sampleRecord('e')))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' });

    // Async audit flock does not block the event loop while waiting!
    let tickRanWhileLocked = false;
    let releaseFlock;
    const deferredSpawn = () => {
      const ee = new EventEmitter();
      ee.kill = () => {};
      releaseFlock = () => ee.emit('close', 0, null);
      return ee;
    };
    const pendingWrite = createBackupRetentionAuditStore({ auditDir: driftDir, spawn: deferredSpawn })
      .recordIntent(sampleRecord('non-blocking'));
    await new Promise(resolve => setImmediate(() => { tickRanWhileLocked = true; resolve(); }));
    expect(tickRanWhileLocked).toBe(true);
    releaseFlock();
    await pendingWrite;

    // Audit flock error/non-zero/throw fails closed
    const failSpawn = code => () => {
      const ee = new EventEmitter();
      ee.kill = () => {};
      setImmediate(() => ee.emit('close', code, null));
      return ee;
    };
    await expect(createBackupRetentionAuditStore({ auditDir: driftDir, spawn: failSpawn(1) })
      .recordIntent(sampleRecord('lock-fail'))).rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' });
    const errSpawn = () => {
      const ee = new EventEmitter();
      ee.kill = () => {};
      setImmediate(() => ee.emit('error', new Error('enoent')));
      return ee;
    };
    await expect(createBackupRetentionAuditStore({ auditDir: driftDir, spawn: errSpawn })
      .recordIntent(sampleRecord('lock-err'))).rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' });
    await expect(createBackupRetentionAuditStore({ auditDir: driftDir, spawn: () => { throw new Error('no flock'); } })
      .recordIntent(sampleRecord('lock-throw'))).rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' });

    // Trimming preserves active in_progress records even when older than MAX_AUDIT_RECORDS terminal records
    const trimDir = path.join(root, 'trim-active');
    const trimStore = createBackupRetentionAuditStore({ auditDir: trimDir });
    await trimStore.recordIntent(sampleRecord('seed'));
    await trimStore.recordOutcome('seed', sampleRecord('seed'));
    const trimLedger = path.join(trimDir, AUDIT_FILE);
    const data = JSON.parse(fs.readFileSync(trimLedger, 'utf8'));
    data.records = [
      ...Array.from({ length: MAX_AUDIT_RECORDS - 1 }, (_, i) => sanitizeAuditRecord(sampleRecord(`term-${i}`))),
      sanitizeAuditRecord(sampleRecord('still-active', { status: 'in_progress' }))
    ];
    fs.writeFileSync(trimLedger, `${JSON.stringify(data)}\n`, { mode: 0o600 });
    await trimStore.recordIntent(sampleRecord('brand-new'));
    await trimStore.recordOutcome('brand-new', sampleRecord('brand-new'));
    const retainedIds = trimStore.readRecords().map(r => r.apply_id);
    expect(retainedIds).toContain('brand-new');
    expect(retainedIds).toContain('still-active');
    expect(retainedIds).toHaveLength(MAX_AUDIT_RECORDS);
  });

  test('enforces inherited run-lock FD protection, pending_point reconciliation, and audit lock validation', async () => {
    const { spawn } = require('node:child_process');
    const inhDir = path.join(root, 'inherited-lock-audit');
    const inhStore = createBackupRetentionAuditStore({ auditDir: inhDir });
    const appId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const appId2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const runLock = inhStore.acquireRunLock(appId);
    const holder = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); process.stdin.resume();'], {
      stdio: ['pipe', 'pipe', 'ignore', runLock.fd],
      shell: false
    });
    await new Promise(resolve => holder.stdout.once('data', resolve));
    await inhStore.recordIntent(sampleRecord(appId, {
      status: 'in_progress',
      scopes: [{
        category: 'application_archives', scope_id: 'archive:dest-a', destination_id: 'dest-a', status: 'pending',
        pending_point: { point_id: appId2, category: 'application_archives', source_kind: 'delivery', sha256: 'a'.repeat(64) },
        planned_candidates: [{ point_id: appId2, category: 'application_archives', source_kind: 'delivery', sha256: 'a'.repeat(64) }],
        deleted_points: [], preserved_points: [], failed_points: []
      }]
    }));
    const reservePath = path.join(inhDir, `.retention-audit-${appId}.reserve`);
    expect(fs.statSync(reservePath).size).toBe(MAX_AUDIT_BYTES);
    runLock.close({ unlink: false });
    await expect(inhStore.reconcileInterrupted({ applyId: appId }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_LOCK_HELD', status: 409 });
    const childDone = new Promise(resolve => holder.once('close', resolve));
    holder.stdin.end();
    await childDone;
    const recRes = await inhStore.reconcileInterrupted({ applyId: appId, actorId: 'owner-1', interfaceKind: 'http' });
    expect(recRes.reconciled).toHaveLength(1);
    expect(recRes.reconciled[0]).toMatchObject({
      apply_id: appId, status: 'partial_failure', error_code: 'BACKUP_RETENTION_APPLY_INTERRUPTED'
    });
    expect(recRes.reconciled[0].totals.failed_points).toBe(1);
    expect(recRes.reconciled[0].scopes[0].pending_point).toBeNull();
    expect(recRes.reconciled[0].scopes[0].failed_points[0]).toMatchObject({
      point_id: appId2, error_code: 'BACKUP_RETENTION_APPLY_INTERRUPTED', mutation_uncertain: true
    });
    expect(fs.existsSync(reservePath)).toBe(false);

    expect(() => inhStore.acquireRunLock('not-a-uuid')).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));
    expect(() => inhStore.reconcileInterrupted({ applyId: 'not-a-uuid' }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_INVALID_INPUT', status: 400 }));
    await expect(inhStore.assertOutcomeCapacity(sampleRecord(appId2))).resolves.toBe(true);
    const badLockDir = path.join(root, 'bad-lock-audit');
    fs.mkdirSync(badLockDir, { mode: 0o700 });
    const badLockPath = path.join(badLockDir, `.retention-apply-${appId2}.lock`);
    fs.writeFileSync(badLockPath, '', { mode: 0o644 });
    expect(() => createBackupRetentionAuditStore({ auditDir: badLockDir }).acquireRunLock(appId2))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));
    const badStore = createBackupRetentionAuditStore({ auditDir: badLockDir });
    await badStore.recordIntent(sampleRecord(appId2, {
      status: 'in_progress', totals: { scopes_applied: 0, deleted_points: 0 }, scopes: []
    }));
    await expect(badStore.reconcileInterrupted({ applyId: appId2 }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
    fs.chmodSync(badLockPath, 0o600);
    await expect(badStore.reconcileInterrupted({ applyId: appId2 })).resolves.toMatchObject({ remaining_in_progress: 0 });
    expect(badStore.readRecords()[0].status).toBe('failed');
  }, 30000);

  test('rechecks reconciliation eligibility immediately before ledger rename and sweeps unheld orphan reservations', async () => {
    const dir = path.join(root, 'reconcile-before-rename');
    const id1 = '11111111-1111-4111-8111-111111111111';
    const orphanId = '22222222-2222-4222-8222-222222222222';
    const liveOrphanId = '33333333-3333-4333-8333-333333333333';
    const nextId = '44444444-4444-4444-8444-444444444444';
    const baseStore = createBackupRetentionAuditStore({ auditDir: dir });
    await baseStore.recordIntent(sampleRecord(id1, { status: 'in_progress' }));

    // Authority revocation / cancellation arriving DURING async temp write blocks rename!
    let revoked = false;
    let renameCalled = false;
    const raceFs = fsOverrides({
      write: (fd, buf, off, len, pos, cb) => {
        revoked = true;
        return fs.write(fd, buf, off, len, pos, cb);
      },
      rename: (a, b, cb) => { renameCalled = true; return fs.rename(a, b, cb); }
    });
    await expect(createBackupRetentionAuditStore({ auditDir: dir, fs: raceFs }).reconcileInterrupted({
      applyId: id1,
      beforeWrite: () => {
        if (revoked) throw Object.assign(new Error('revoked'), { code: 'BACKUP_RETENTION_AUTHORITY_REQUIRED', status: 403 });
      }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUTHORITY_REQUIRED', status: 403 });
    expect(renameCalled).toBe(false);
    expect(baseStore.listInterrupted().map(r => r.apply_id)).toEqual([id1]);

    // Finish reconciling id1, then simulate pre-intent crash leaving orphan .reserve + .lock files!
    await baseStore.reconcileInterrupted({ applyId: id1 });
    const deadReserve = path.join(dir, `.retention-audit-${orphanId}.reserve`);
    const deadLock = path.join(dir, `.retention-apply-${orphanId}.lock`);
    fs.writeFileSync(deadReserve, Buffer.alloc(1024, 1), { mode: 0o600 });
    fs.writeFileSync(deadLock, '', { mode: 0o600 });
    const liveLock = baseStore.acquireRunLock(liveOrphanId);
    const liveReserve = path.join(dir, `.retention-audit-${liveOrphanId}.reserve`);
    fs.writeFileSync(liveReserve, Buffer.alloc(1024, 2), { mode: 0o600 });
    try {
      const cleaned = await baseStore.reconcileInterrupted();
      expect(cleaned.orphans_cleaned).toBe(1);
      expect(fs.existsSync(deadReserve)).toBe(false);
      expect(fs.existsSync(deadLock)).toBe(false);
      // Live pre-intent process's reserve and lock are preserved!
      expect(fs.existsSync(liveReserve)).toBe(true);
    } finally {
      liveLock.close({ unlink: false });
    }
    // Automatic pre-intent sweep in recordIntent reclaims dead orphan reserve/lock once lock is released!
    await baseStore.recordIntent(sampleRecord(nextId, { status: 'in_progress' }));
    expect(fs.existsSync(liveReserve)).toBe(false);
    expect(fs.existsSync(path.join(dir, `.retention-apply-${liveOrphanId}.lock`))).toBe(false);

    // acquireRunLockAsync serializes with orphan sweeping under the audit root lock and verifies the named inode!
    const serId = '55555555-5555-4555-8555-555555555555';
    const [serLock, sweepWhileLocking] = await Promise.all([
      baseStore.acquireRunLockAsync(serId),
      baseStore.reconcileInterrupted()
    ]);
    try {
      expect(fs.existsSync(path.join(dir, `.retention-apply-${serId}.lock`))).toBe(true);
      expect(sweepWhileLocking.orphans_cleaned).toBe(0);
    } finally {
      serLock.close({ unlink: true });
    }
  });

  test('enforces incremental spec cap, physical reserve block allocation, and archive heavy validation rules', async () => {
    const {
      verifySurvivingArchiveRestoreEquivalentAsync,
      runBoundedVerificationChild
    } = require('../lib/backup-retention-archive-verify');
    const {
      runArchiveHeavyValidation,
      runCliFromStreams
    } = require('../lib/backup-retention-verify-worker');
    const { buildStoredZipSync, buildValidSelectiveArchiveSync } = require('./helpers/retention-valid-archive');
    const { WIRE_FORMAT } = require('../lib/keeper-continuity-schema');
    const { migrateLegacyOccupancy } = require('../lib/occupancy-authority');
    const appId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const appId2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    const archDir = path.join(root, 'spec-cap-arch');
    fs.mkdirSync(archDir, { mode: 0o700 });
    const zipPath = path.join(archDir, `backup-delivery-${appId}.zip`);
    fs.writeFileSync(zipPath, buildValidSelectiveArchiveSync({ payloadText: 'spec-cap' }), { mode: 0o600 });
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: zipPath, maxSpecBytes: 128
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
    let childSpawned = false;
    await expect(runBoundedVerificationChild({
      archiveFd: 0, spec: { huge: 'x'.repeat(200) }, maxSpecBytes: 64,
      spawnImpl: () => { childSpawned = true; throw new Error('should not spawn'); }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
    expect(childSpawned).toBe(false);

    const sparseDir = path.join(root, 'sparse-reserve-audit');
    fs.mkdirSync(sparseDir, { mode: 0o700 });
    const compressedFs = fsOverrides({
      fstatSync: (fd, opts) => {
        const st = fs.fstatSync(fd, opts);
        if (st.isFile() && st.size === BigInt(MAX_AUDIT_BYTES)) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { blocks: 8n });
        }
        return st;
      }
    });
    await expect(createBackupRetentionAuditStore({ auditDir: sparseDir, fs: compressedFs }).recordIntent(
      sampleRecord(appId2, { status: 'in_progress', totals: { scopes_applied: 0, deleted_points: 0 }, scopes: [] })
    )).rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
    expect(fs.existsSync(path.join(sparseDir, `.retention-audit-${appId2}.reserve`))).toBe(false);

    // 4. Archived registry cameraConfigurationValidation (CAMERA_PREFIX_REQUIRED) & reference terrarium baseline parity!
    const crypto = require('node:crypto');
    const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
    const validBaseBuf = Buffer.from(JSON.stringify(migrateLegacyOccupancy({
      baseline: { terrarium_id: 'alpha', bioactive: true, residents: [{ id: 'res-1', name: 'Gecko', active: true }] },
      installationTimezone: 'Etc/UTC',
      migrationInstant: '2026-01-01T00:00:00.000Z'
    })));
    const buildCustomZip = ({ terrariums, includeBaselines = true }) => {
      const files = [];
      const entries = [];
      const regBuf = Buffer.from(JSON.stringify({ default_terrarium: terrariums[0].id, terrariums }));
      entries.push({ name: 'notes/terrariums.json', content: regBuf });
      files.push({
        path: 'notes/terrariums.json', category: 'core', terrarium_id: null,
        size: regBuf.length, sha256: sha(regBuf), transform: 'registry-subset-v2', derived_from: 'registry'
      });
      if (includeBaselines) {
        for (const t of terrariums) {
          const p = `notes/${t.id}/enclosure_baseline.json`;
          entries.push({ name: p, content: validBaseBuf });
          files.push({
            path: p, category: 'core', terrarium_id: t.id,
            size: validBaseBuf.length, sha256: sha(validBaseBuf), transform: 'verbatim'
          });
        }
      }
      files.sort((a, b) => a.path.localeCompare(b.path));
      const ids = terrariums.map(t => t.id).sort();
      const manifest = {
        format: WIRE_FORMAT, version: 2, archive_scope: 'selective',
        generated_at: '2026-01-01T00:00:00.000Z',
        selection: { terrariums: ids, categories: ['core'] },
        default_terrarium: terrariums[0].id,
        terrariums: terrariums.map(t => ({ id: t.id, name: t.name, role: t.role, has_camera: t.has_camera, has_sensors: t.has_sensors })),
        categories: [
          { id: 'core', status: 'included' },
          { id: 'observations', status: 'excluded', reason: 'not-selected' },
          { id: 'reports', status: 'excluded', reason: 'not-selected' },
          { id: 'uploads', status: 'excluded', reason: 'not-selected' },
          { id: 'sensor_cache', status: 'excluded', reason: 'not-selected' },
          { id: 'sensor_authority', status: 'unavailable', reason: 'not-enabled' }
        ],
        exclusions: ['auth-protected-paths'], excluded_roots: [], exclusions_summary: [], omissions: [],
        files, sensor_authority: null
      };
      const mBuf = Buffer.from(JSON.stringify(manifest));
      entries.unshift({ name: 'backup-manifest.json', content: mBuf });
      const outPath = path.join(archDir, `custom-${crypto.randomUUID()}.zip`);
      fs.writeFileSync(outPath, buildStoredZipSync(entries), { mode: 0o600 });
      const entryNames = entries.map(e => e.name);
      const entryDigests = Object.fromEntries(entries.map(e => [e.name, { size: e.content.length, sha256: sha(e.content) }]));
      return { outPath, entryNames, entryDigests };
    };
    const limits = { maxEntries: 1000, maxEntryBytes: 10 * 1024 * 1024, maxTotalBytes: 50 * 1024 * 1024 };
    // 4a. Two camera-enabled terrariums without distinct camera_prefix -> CAMERA_PREFIX_REQUIRED!
    const ambigCam = buildCustomZip({
      terrariums: [
        { id: 'alpha', name: 'Alpha', role: 'animal', has_camera: true, has_sensors: false },
        { id: 'beta', name: 'Beta', role: 'animal', has_camera: true, has_sensors: false }
      ],
      includeBaselines: true
    });
    await expect(runArchiveHeavyValidation({
      archiveSource: ambigCam.outPath, entryNames: ambigCam.entryNames, entryDigests: ambigCam.entryDigests,
      limits, authorityEnabled: true
    })).rejects.toMatchObject({ code: 'CAMERA_PREFIX_REQUIRED' });

    // 4b. Only animal enclosures need an authority baseline.
    const refNoBase = buildCustomZip({
      terrariums: [{ id: 'room-ref', name: 'Room Ref', role: 'reference', has_camera: false, has_sensors: true }],
      includeBaselines: false
    });
    await expect(runArchiveHeavyValidation({
      archiveSource: refNoBase.outPath, entryNames: refNoBase.entryNames, entryDigests: refNoBase.entryDigests,
      limits, authorityEnabled: true
    })).resolves.toMatchObject({ verified: true, files_verified: 1 });
    await expect(runArchiveHeavyValidation({
      archiveSource: refNoBase.outPath, entryNames: refNoBase.entryNames, entryDigests: refNoBase.entryDigests,
      limits, authorityEnabled: false
    })).resolves.toMatchObject({ verified: true });
    const animalNoBase = buildCustomZip({
      terrariums: [{ id: 'alpha', name: 'Alpha', role: 'animal', has_camera: false, has_sensors: true }],
      includeBaselines: false
    });
    const animalInput = { archiveSource: animalNoBase.outPath, entryNames: animalNoBase.entryNames,
      entryDigests: animalNoBase.entryDigests, limits };
    await expect(runArchiveHeavyValidation({ ...animalInput, authorityEnabled: true }))
      .rejects.toMatchObject({ code: 'BASELINE_MISSING' });
    await expect(runArchiveHeavyValidation({ ...animalInput, authorityEnabled: false }))
      .resolves.toMatchObject({ verified: true, files_verified: 1 });

    // 4c. runArchiveHeavyValidation in-process ZIP scanning (valid, maxSpecBytes, forbidden journal, missing manifest, entry > maxEntryBytes)
    await expect(runArchiveHeavyValidation({ archiveSource: zipPath, limits })).resolves.toMatchObject({ verified: true });
    await expect(runArchiveHeavyValidation({ archiveSource: zipPath, limits, maxSpecBytes: 128 }))
      .rejects.toMatchObject({ code: 'INVENTORY_BUDGET_EXCEEDED' });
    const noManifestZip = path.join(archDir, 'no-manifest.zip');
    fs.writeFileSync(noManifestZip, buildStoredZipSync([{ name: 'notes/a.txt', content: Buffer.from('hi') }]), { mode: 0o600 });
    await expect(runArchiveHeavyValidation({ archiveSource: noManifestZip, limits }))
      .rejects.toMatchObject({ code: 'MANIFEST_INVALID' });
    const forbiddenZip = path.join(archDir, 'forbidden-journal.zip');
    fs.writeFileSync(forbiddenZip, buildStoredZipSync([
      { name: 'notes/p/enclosure_baseline.json.lifecycle-journals/j.json', content: Buffer.from('{}') }
    ]), { mode: 0o600 });
    await expect(runArchiveHeavyValidation({ archiveSource: forbiddenZip, limits }))
      .rejects.toMatchObject({ code: 'ARCHIVE_CORRUPT' });
    await expect(runArchiveHeavyValidation({
      archiveSource: zipPath, limits: { maxEntries: 100, maxEntryBytes: 10, maxTotalBytes: 10000 }
    })).rejects.toMatchObject({ code: 'ENTRY_SIZE_LIMIT' });
    await expect(runArchiveHeavyValidation({
      archiveSource: zipPath, limits: { maxEntries: 100, maxEntryBytes: 10000, maxTotalBytes: 10 }
    })).rejects.toMatchObject({ code: 'TOTAL_SIZE_LIMIT' });

    // 4d. runCliFromStreams invalid spec branch
    const { Readable } = require('node:stream');
    let cliOut = '';
    const badSpecRc = await runCliFromStreams({
      stdin: Readable.from([Buffer.from('null')]),
      stdout: { write: s => { cliOut += s; } },
      archiveSource: refNoBase.outPath
    });
    expect(badSpecRc).toBe(1);
    expect(JSON.parse(cliOut)).toEqual({ ok: false, code: 'VERIFY_FAILED' });
  }, 30000);

  test('binds progress and outcome updates to acquired root, run-lock inode, existing in_progress intent, and reservation', async () => {
    const bindDir = path.join(root, 'bound-audit');
    const bindStore = createBackupRetentionAuditStore({ auditDir: bindDir });
    const id1 = '11111111-1111-4111-8111-111111111111';
    const id2 = '22222222-2222-4222-8222-222222222222';
    const id3 = '33333333-3333-4333-8333-333333333333';

    // Missing applyId rejected by both recordProgress and recordOutcome (never silently inserted!)
    await expect(bindStore.recordProgress(id1, sampleRecord(id1)))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
    await expect(bindStore.recordOutcome(id1, sampleRecord(id1)))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });

    // Terminal record rejected by recordProgress, recordOutcome, and duplicate recordIntent!
    const lk1 = bindStore.acquireRunLock(id1);
    try {
      await bindStore.recordIntent(sampleRecord(id1));
      await bindStore.recordOutcome(id1, sampleRecord(id1, { status: 'applied' }));
      await expect(bindStore.recordProgress(id1, sampleRecord(id1)))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
      await expect(bindStore.recordOutcome(id1, sampleRecord(id1, { status: 'failed' })))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
      await expect(bindStore.recordIntent(sampleRecord(id1)))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
    } finally { lk1.close({ unlink: true }); }

    // Missing/deleted reservation rejected BEFORE progress mutation!
    const lk2 = bindStore.acquireRunLock(id2);
    try {
      await bindStore.recordIntent(sampleRecord(id2));
      const resPath = path.join(bindDir, `.retention-audit-${id2}.reserve`);
      const origRes = fs.readFileSync(resPath);
      fs.unlinkSync(resPath);
      await expect(bindStore.recordProgress(id2, sampleRecord(id2)))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
      fs.writeFileSync(resPath, origRes, { mode: 0o600 });
      // Unlinked/replaced run-lock inode rejected!
      const lockPath = path.join(bindDir, `.retention-apply-${id2}.lock`);
      fs.unlinkSync(lockPath);
      fs.writeFileSync(lockPath, '', { mode: 0o600 });
      await expect(bindStore.recordProgress(id2, sampleRecord(id2)))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
    } finally { lk2.close({ unlink: false }); }

    // Replaced audit root directory after intent publication rejected!
    const swapDir = path.join(root, 'swap-audit');
    const movedDir = path.join(root, 'swap-audit-old');
    const swapStore = createBackupRetentionAuditStore({ auditDir: swapDir });
    const lk3 = swapStore.acquireRunLock(id3);
    try {
      await swapStore.recordIntent(sampleRecord(id3));
      fs.renameSync(swapDir, movedDir);
      fs.mkdirSync(swapDir, { mode: 0o700 });
      await expect(swapStore.recordProgress(id3, sampleRecord(id3)))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
      await expect(swapStore.recordOutcome(id3, sampleRecord(id3, { status: 'applied' })))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
    } finally { lk3.close({ unlink: false }); }

    // ENOSPC progress retry consumes reservation and fails reallocation -> further recordProgress fails,
    // while terminal recordOutcome STILL closes the in_progress record under the original binding!
    const enospcDir = path.join(root, 'enospc-term-audit');
    const id4 = '44444444-4444-4444-8444-444444444444';
    let failWrites = 0;
    let failReallocAfterSuccess = false;
    const enospcTermFs = fsOverrides({
      write: (fd, buf, off, len, pos, cb) => {
        if (failWrites > 0) {
          failWrites--;
          return cb(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
        }
        if (failReallocAfterSuccess && buf.length > 4096) {
          return cb(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
        }
        return fs.write(fd, buf, off, len, pos, cb);
      }
    });
    const enospcStore = createBackupRetentionAuditStore({ auditDir: enospcDir, fs: enospcTermFs });
    const lk4 = enospcStore.acquireRunLock(id4);
    try {
      await enospcStore.recordIntent(sampleRecord(id4));
      // First write fails ENOSPC -> frees reserve -> retry succeeds -> reserve reallocation fails ENOSPC!
      failWrites = 1;
      failReallocAfterSuccess = true;
      await expect(enospcStore.recordProgress(id4, sampleRecord(id4)))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_DISK_FULL', status: 507 });
      failReallocAfterSuccess = false;
      // Further progress (deletion) MUST still be refused because reserve is missing!
      await expect(enospcStore.recordProgress(id4, sampleRecord(id4)))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
      // Terminal recordOutcome MUST succeed under original root + run-lock binding!
      const closed = await enospcStore.recordOutcome(id4, sampleRecord(id4, { status: 'partial_failure' }));
      expect(closed.status).toBe('partial_failure');
    } finally { lk4.close({ unlink: true }); }

    // Removing reservation file DURING async progress write is caught at beforeRename publication!
    const midResDir = path.join(root, 'mid-res-audit');
    const id5 = '55555555-5555-4555-8555-555555555555';
    let unlinkReserveDuringWrite = false;
    const midResFs = fsOverrides({
      write: (fd, buf, off, len, pos, cb) => {
        if (unlinkReserveDuringWrite) {
          unlinkReserveDuringWrite = false;
          fs.unlinkSync(path.join(midResDir, `.retention-audit-${id5}.reserve`));
        }
        return fs.write(fd, buf, off, len, pos, cb);
      }
    });
    const midResStore = createBackupRetentionAuditStore({ auditDir: midResDir, fs: midResFs });
    const lk5 = midResStore.acquireRunLock(id5);
    try {
      await midResStore.recordIntent(sampleRecord(id5));
      unlinkReserveDuringWrite = true;
      await expect(midResStore.recordProgress(id5, sampleRecord(id5)))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
    } finally { lk5.close({ unlink: false }); }

    // Stale retention-audit.json.<uuid>.tmp files are swept under exclusive lock and ledger reads use async fs.read!
    const sweepDir = path.join(root, 'stale-tmp-audit');
    const id6 = '66666666-6666-4666-8666-666666666666';
    const id7 = '77777777-7777-4777-8777-777777777777';
    let asyncReads = 0;
    const asyncReadFs = fsOverrides({
      read: (...args) => { asyncReads++; return fs.read(...args); }
    });
    const sweepStore = createBackupRetentionAuditStore({ auditDir: sweepDir, fs: asyncReadFs });
    const lk6 = sweepStore.acquireRunLock(id6);
    try {
      await sweepStore.recordIntent(sampleRecord(id6));
      await sweepStore.recordOutcome(id6, sampleRecord(id6, { status: 'applied' }));
    } finally { lk6.close({ unlink: true }); }
    const staleTmp = path.join(sweepDir, `retention-audit.json.${id7}.tmp`);
    fs.writeFileSync(staleTmp, '{"stale":true}', { mode: 0o600 });
    const lk7 = sweepStore.acquireRunLock(id7);
    try {
      await sweepStore.recordIntent(sampleRecord(id7));
      expect(fs.existsSync(staleTmp)).toBe(false);
      expect(asyncReads).toBeGreaterThan(0);
    } finally { lk7.close({ unlink: true }); }

    // Bound run_lock_identity prevents reconciliation when original run-lock is missing or replaced by a different inode!
    const lockBindDir = path.join(root, 'reconcile-lock-bind');
    const lockBindStore = createBackupRetentionAuditStore({ auditDir: lockBindDir });
    const id8 = '88888888-8888-4888-8888-888888888888';
    const lk8 = lockBindStore.acquireRunLock(id8);
    await lockBindStore.recordIntent(sampleRecord(id8));
    lk8.close({ unlink: false });
    const lk8Path = path.join(lockBindDir, `.retention-apply-${id8}.lock`);
    const origLk8Ino = fs.lstatSync(lk8Path, { bigint: true }).ino;
    // Allocate the replacement inode before unlinking lk8Path so ext4 cannot immediately reuse
    // the freed inode when testing replaced-inode refusal.
    const lk8Replacement = path.join(root, 'reconcile-lock-replacement');
    fs.writeFileSync(lk8Replacement, '', { mode: 0o600 });
    fs.unlinkSync(lk8Path);
    // Missing bound lock fails closed
    await expect(lockBindStore.reconcileInterrupted({ applyId: id8 }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
    // Replaced unlocked inode also fails closed!
    fs.renameSync(lk8Replacement, lk8Path);
    expect(fs.lstatSync(lk8Path, { bigint: true }).ino).not.toBe(origLk8Ino);
    await expect(lockBindStore.reconcileInterrupted({ applyId: id8 }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });

    // Post-spawn child error waits for 'close' before settling in awaitChildStatus!
    const { renameAt2NoReplaceAsync } = require('../lib/backup-retention-fences');
    const postErrDir = path.join(root, 'post-spawn-err-dir');
    fs.mkdirSync(postErrDir, { mode: 0o700 });
    const pfd = fs.openSync(postErrDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      const ee = new EventEmitter();
      ee.pid = 99999;
      ee.kill = () => true;
      let settled = false;
      const p = renameAt2NoReplaceAsync({
        srcDirFd: pfd, srcLeaf: 'a', dstDirFd: pfd, dstLeaf: 'b', spawn: () => ee
      }).catch(err => { settled = true; return err; });
      ee.emit('error', new Error('EPERM kill'));
      await new Promise(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
      ee.emit('close', null, 'SIGKILL');
      const err = await p;
      expect(err).toMatchObject({ code: 'EIO' });
    } finally { fs.closeSync(pfd); }

    // Post-rename directory fsync failure during recordIntent retains reservation AND run-lock inode
    // when orchestrator releases with { unlink: outcomeRecorded } so reconcileInterrupted succeeds cleanly!
    const postRenameDir = path.join(root, 'post-rename-fsync-fail');
    let renameDone = false;
    let failNextDirFsync = false;
    const postRenameFs = Object.assign(Object.create(fs), {
      rename: (src, dst, cb) => {
        if (String(dst).endsWith('retention-audit.json')) { renameDone = true; failNextDirFsync = true; }
        fs.rename(src, dst, cb);
      },
      fsync: (fd, cb) => {
        if (failNextDirFsync) { failNextDirFsync = false; return cb(Object.assign(new Error('EIO'), { code: 'EIO' })); }
        return fs.fsync(fd, cb);
      }
    });
    const prStore = createBackupRetentionAuditStore({ auditDir: postRenameDir, fs: postRenameFs });
    const id9 = '99999999-9999-4999-8999-999999999999';
    const lk9 = prStore.acquireRunLock(id9);
    let outcomeRecorded = false;
    try {
      await expect(prStore.recordIntent(sampleRecord(id9)))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503, ledgerRenamed: true });
    } finally {
      lk9.close({ unlink: outcomeRecorded });
    }
    expect(renameDone).toBe(true);
    expect(fs.existsSync(path.join(postRenameDir, `.retention-apply-${id9}.lock`))).toBe(true);
    expect(fs.existsSync(path.join(postRenameDir, `.retention-audit-${id9}.reserve`))).toBe(true);
    const cleanStore = createBackupRetentionAuditStore({ auditDir: postRenameDir });
    const rec9 = await cleanStore.reconcileInterrupted({ applyId: id9 });
    expect(rec9.reconciled.map(r => r.apply_id)).toEqual([id9]);
    expect(rec9.remaining_in_progress).toBe(0);
    expect(fs.existsSync(path.join(postRenameDir, `.retention-apply-${id9}.lock`))).toBe(false);
    expect(fs.existsSync(path.join(postRenameDir, `.retention-audit-${id9}.reserve`))).toBe(false);
  });
});
