'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
      destination_label: 'Dest A',
      status: 'applied',
      surviving_verified: 2,
      reclaimed_bytes: 512,
      preserved_shared_links: 0,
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
    // Proxy env is safely ignored (falls back to default sibling)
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
  test('strips unknown/private fields and clamps invalid enums', () => {
    const dirty = {
      apply_id: 123, status: 'bogus', error_code: 'bad /secret/path',
      started_at: 42, completed_at: null, preview_digest: null,
      actor_id: 99, interface_kind: 'cli', hostPath: '/secret/host',
      policy: {}, totals: { deleted_points: 'x' },
      scopes: [{
        category: 'raw_camera_media', scope_id: 'camera', destination_id: 9,
        destination_label: 8, status: 7, surviving_verified: -1, reclaimed_bytes: 'bad',
        deleted_points: [{ point_id: 1, category: 'raw_camera_media', reclaimed_bytes: -5, preserved_shared_links: 3, secret: '/private' }],
        preserved_points: [{ point_id: 'p', reasons: ['ok', 5] }],
        failed_points: [{ point_id: 'f', error_code: 'invalid lower' }]
      }]
    };
    const clean = sanitizeAuditRecord(dirty);
    expect(JSON.stringify(clean)).not.toContain('/secret');
    expect(JSON.stringify(clean)).not.toContain('/private');
    expect(clean).toMatchObject({
      apply_id: '', status: 'failed', error_code: null, interface_kind: 'cli',
      totals: { deleted_points: 0, reclaimed_bytes: 0 }
    });
    expect(clean.scopes[0].deleted_points[0]).toMatchObject({ reclaimed_bytes: 0, preserved_shared_links: 3 });
    expect(clean.scopes[0].preserved_points[0].reasons).toEqual(['ok']);
    expect(clean.scopes[0].failed_points[0].error_code).toBe('BACKUP_RETENTION_APPLY_UNAVAILABLE');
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

  test('writes atomic mode-0600 ledger inside created mode-0700 dir and updates intent to outcome', () => {
    const auditDir = path.join(root, 'audit');
    const store = createBackupRetentionAuditStore({ auditDir });
    const intent = store.recordIntent(sampleRecord('apply-1', { status: 'applied' }));
    expect(intent.status).toBe('in_progress');
    expect(fs.statSync(auditDir).mode & 0o7777).toBe(0o700);
    const ledgerPath = path.join(auditDir, AUDIT_FILE);
    expect(fs.statSync(ledgerPath).mode & 0o7777).toBe(0o600);
    expect(fs.statSync(ledgerPath).nlink).toBe(1);

    // Update existing intent
    const done = store.recordOutcome('apply-1', sampleRecord('apply-1', { status: 'applied' }));
    expect(done.status).toBe('applied');
    // Record outcome for a brand-new applyId without prior intent
    store.recordOutcome('apply-2', sampleRecord('apply-2', { status: 'noop' }));
    const records = store.readRecords();
    expect(records.map(r => [r.apply_id, r.status])).toEqual([
      ['apply-2', 'noop'], ['apply-1', 'applied']
    ]);
    expect(AUDIT_VERSION).toBe(1);
    expect(MAX_AUDIT_RECORDS).toBe(200);
    expect(MAX_AUDIT_BYTES).toBe(4 * 1024 * 1024);
  });

  test('bounds records to MAX_AUDIT_RECORDS and MAX_AUDIT_BYTES', () => {
    const auditDir = path.join(root, 'bounded');
    const store = createBackupRetentionAuditStore({ auditDir });
    // Seed 200 records directly through valid ledger format then add one more
    store.recordOutcome('seed-0', sampleRecord('seed-0'));
    const ledgerPath = path.join(auditDir, AUDIT_FILE);
    const current = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    current.records = Array.from({ length: MAX_AUDIT_RECORDS }, (_, i) => sampleRecord(`old-${i}`));
    fs.writeFileSync(ledgerPath, `${JSON.stringify(current)}\n`, { mode: 0o600 });
    store.recordOutcome('newest', sampleRecord('newest'));
    const after = store.readRecords();
    expect(after).toHaveLength(MAX_AUDIT_RECORDS);
    expect(after[0].apply_id).toBe('newest');

    // Oversized single record fails closed without corrupting existing ledger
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
    expect(() => store.recordOutcome('huge', huge)).toThrow(
      expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 })
    );
    expect(store.readRecords()[0].apply_id).toBe('newest');
  });

  test('fails closed on unsafe audit dir mode, symlink, corrupt ledger, wrong permissions, hardlink, and root identity mismatch', () => {
    const pubDir = path.join(root, 'public');
    fs.mkdirSync(pubDir, { mode: 0o755 });
    fs.chmodSync(pubDir, 0o755);
    expect(() => createBackupRetentionAuditStore({ auditDir: pubDir }).recordIntent(sampleRecord('x')))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    const linkDir = path.join(root, 'link');
    fs.symlinkSync(pubDir, linkDir);
    expect(() => createBackupRetentionAuditStore({ auditDir: linkDir }).recordIntent(sampleRecord('x')))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    const goodDir = path.join(root, 'good');
    const store = createBackupRetentionAuditStore({ auditDir: goodDir });
    store.recordOutcome('ok', sampleRecord('ok'));
    const ledgerPath = path.join(goodDir, AUDIT_FILE);

    // Wrong file mode
    fs.chmodSync(ledgerPath, 0o644);
    expect(() => store.readRecords()).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));
    fs.chmodSync(ledgerPath, 0o600);

    // Hardlink nlink === 2
    const hl = path.join(root, 'hl');
    fs.linkSync(ledgerPath, hl);
    expect(() => store.readRecords()).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));
    fs.unlinkSync(hl);

    // Wrong root_identity
    const wrongId = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    wrongId.root_identity.ino = '999999999999';
    fs.writeFileSync(ledgerPath, JSON.stringify(wrongId), { mode: 0o600 });
    expect(() => store.readRecords()).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    // Corrupt JSON
    fs.writeFileSync(ledgerPath, '{bad', { mode: 0o600 });
    expect(() => store.readRecords()).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    // Empty dir read returns []
    const emptyDir = path.join(root, 'empty');
    fs.mkdirSync(emptyDir, { mode: 0o700 });
    expect(createBackupRetentionAuditStore({ auditDir: emptyDir }).readRecords()).toEqual([]);
  });

  test('maps ENOSPC on mkdir and write to BACKUP_RETENTION_DISK_FULL (507) and cleans temp file', () => {
    const dirNoSpace = path.join(root, 'no-space-dir');
    const enospc = () => Object.assign(new Error('no space'), { code: 'ENOSPC' });
    const mkdirFail = fsOverrides({ mkdirSync: () => { throw enospc(); } });
    expect(() => createBackupRetentionAuditStore({ auditDir: dirNoSpace, fs: mkdirFail })
      .recordIntent(sampleRecord('x'))).toThrow(
      expect.objectContaining({ code: 'BACKUP_RETENTION_DISK_FULL', status: 507 })
    );

    const writeDir = path.join(root, 'write-enospc');
    const realStore = createBackupRetentionAuditStore({ auditDir: writeDir });
    realStore.recordOutcome('keep', sampleRecord('keep'));
    const writeFail = fsOverrides({ writeSync: () => { throw enospc(); } });
    expect(() => createBackupRetentionAuditStore({ auditDir: writeDir, fs: writeFail })
      .recordOutcome('next', sampleRecord('next'))).toThrow(
      expect.objectContaining({ code: 'BACKUP_RETENTION_DISK_FULL', status: 507 })
    );
    // Temp file cleaned up and prior ledger intact
    expect(fs.readdirSync(writeDir)).toEqual([AUDIT_FILE]);
    expect(realStore.readRecords().map(r => r.apply_id)).toEqual(['keep']);
  });

  test('handles injected read/write/close/stat/placement faults cleanly', () => {
    const dir = path.join(root, 'faults');
    const realStore = createBackupRetentionAuditStore({ auditDir: dir });
    realStore.recordOutcome('init', sampleRecord('init'));

    // Short read
    const shortRead = fsOverrides({ readSync: () => 0 });
    expect(() => createBackupRetentionAuditStore({ auditDir: dir, fs: shortRead }).readRecords())
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    // Stat changed mid-read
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

    // Short write
    const shortWrite = fsOverrides({ writeSync: () => 0 });
    expect(() => createBackupRetentionAuditStore({ auditDir: dir, fs: shortWrite }).recordIntent(sampleRecord('z')))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    // Open error non-ENOENT
    const openFail = fsOverrides({
      openSync: (p, ...rest) => {
        if (String(p).endsWith(AUDIT_FILE)) throw Object.assign(new Error('eacces'), { code: 'EACCES' });
        return fs.openSync(p, ...rest);
      }
    });
    expect(() => createBackupRetentionAuditStore({ auditDir: dir, fs: openFail }).readRecords())
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    // Close failure fails closed
    const closeFail = fsOverrides({
      closeSync: fd => { fs.closeSync(fd); throw new Error('close err'); }
    });
    expect(() => createBackupRetentionAuditStore({ auditDir: dir, fs: closeFail }).readRecords())
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    // Placement mismatch after rename (lstat mode changed)
    let renamed = false;
    const badPostStat = fsOverrides({
      renameSync: (...a) => { renamed = true; return fs.renameSync(...a); },
      lstatSync: (p, opts) => {
        const st = fs.lstatSync(p, opts);
        if (renamed && String(p).endsWith(AUDIT_FILE)) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mode: 0o100644n });
        }
        return st;
      }
    });
    expect(() => createBackupRetentionAuditStore({ auditDir: dir, fs: badPostStat }).recordOutcome('bad', sampleRecord('bad')))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    // Written temp file wrong mode
    let wrote = false;
    const badWritten = fsOverrides({
      writeSync: (...a) => { wrote = true; return fs.writeSync(...a); },
      fstatSync: (fd, opts) => {
        const st = fs.fstatSync(fd, opts);
        if (wrote) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mode: 0o100644n });
        return st;
      }
    });
    expect(() => createBackupRetentionAuditStore({ auditDir: dir, fs: badWritten }).recordOutcome('bad2', sampleRecord('bad2')))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    // Effective uid mismatch fails closed
    expect(() => createBackupRetentionAuditStore({ auditDir: dir, effectiveUid: () => process.getuid() + 1 }).readRecords())
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    // Placement drift mid-write (auditDir chmod'd right before rename) and generic EIO write error
    const driftDir = path.join(root, 'drift-audit');
    fs.mkdirSync(driftDir, { mode: 0o700 });
    let closedTemp = false;
    const driftFs = fsOverrides({
      closeSync: fd => { fs.closeSync(fd); if (!closedTemp) { closedTemp = true; fs.chmodSync(driftDir, 0o755); } }
    });
    expect(() => createBackupRetentionAuditStore({ auditDir: driftDir, fs: driftFs }).recordIntent(sampleRecord('d')))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));
    fs.chmodSync(driftDir, 0o700);

    const eioWrite = fsOverrides({ renameSync: () => { throw Object.assign(new Error('eio'), { code: 'EIO' }); } });
    expect(() => createBackupRetentionAuditStore({ auditDir: driftDir, fs: eioWrite }).recordIntent(sampleRecord('e')))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    // Audit flock failure fails closed
    expect(() => createBackupRetentionAuditStore({
      auditDir: driftDir, spawnSync: () => ({ status: 1 })
    }).recordIntent(sampleRecord('lock-fail')))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));
    expect(() => createBackupRetentionAuditStore({
      auditDir: driftDir, spawnSync: () => { throw new Error('no flock'); }
    }).recordIntent(sampleRecord('lock-throw')))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }));

    // Trimming preserves active in_progress records even when older than MAX_AUDIT_RECORDS terminal records
    const trimDir = path.join(root, 'trim-active');
    const trimStore = createBackupRetentionAuditStore({ auditDir: trimDir });
    trimStore.recordOutcome('seed', sampleRecord('seed'));
    const trimLedger = path.join(trimDir, AUDIT_FILE);
    const data = JSON.parse(fs.readFileSync(trimLedger, 'utf8'));
    data.records = [
      ...Array.from({ length: MAX_AUDIT_RECORDS - 1 }, (_, i) => sampleRecord(`term-${i}`)),
      sampleRecord('still-active', { status: 'in_progress' })
    ];
    fs.writeFileSync(trimLedger, `${JSON.stringify(data)}\n`, { mode: 0o600 });
    trimStore.recordOutcome('brand-new', sampleRecord('brand-new'));
    const retainedIds = trimStore.readRecords().map(r => r.apply_id);
    expect(retainedIds).toContain('brand-new');
    expect(retainedIds).toContain('still-active');
    expect(retainedIds).toHaveLength(MAX_AUDIT_RECORDS);
  });
});
