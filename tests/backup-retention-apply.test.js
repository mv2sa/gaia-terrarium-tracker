'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const createTempDirCleanup = require('./temp-dir-cleanup');
const {
  validateApplyPolicy, validateApplyRequest, computeCameraPrunePlanSha256, evaluateRetentionPreview
} = require('../lib/backup-retention-preview');
const {
  openApplyDestinationRoot, acquireDestinationExclusiveLock,
  detectApplyContention, readArchivePins, scrubSurvivingArchivePointAsync, unlinkPinnedArchivePoint,
  mapCameraPruneError, executeCameraPruneApply, reconcileCameraDestAfterIncompleteChild
} = require('../lib/backup-retention-apply');
const {
  openStrictPrivateDir, acquireDirectoryFence, acquireDestinationSharedFence, acquireRestoreStagingSharedFence
} = require('../lib/backup-retention-fences');
const { buildStoredZipSync, buildValidSelectiveArchiveSync, writeCameraMountWitnessSync } = require('./helpers/retention-valid-archive');

const cleanup = createTempDirCleanup(fs, { restoreWritable: true });
const REPO_ROOT = path.resolve(__dirname, '..');
const NOW = Date.parse('2026-01-10T00:00:00.000Z');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const DIGEST = 'a'.repeat(64);
const hash = data => crypto.createHash('sha256').update(data).digest('hex');

let root;

function fsOverrides(overrides) {
  return new Proxy(fs, {
    get(target, key) {
      return Object.hasOwn(overrides, key) ? overrides[key] : target[key];
    }
  });
}

function c09Dest(dir, id = 'dest-a') {
  const st = fs.lstatSync(dir, { bigint: true });
  return {
    id, label: id, kind: 'local', root: dir, mount: null,
    expectedRoot: { dev: String(st.dev), ino: String(st.ino), uid: String(st.uid), mode: 0o700 }
  };
}

function writeArchive(dir, id, content, { scheduled = false, destId = 'dest-a',
  verifiedAt = '2026-01-05T00:00:00.000Z', badSha = null, rawBytes = false, encryption = 'plain',
  archiveOptions = {} } = {}) {
  const prefix = scheduled ? 'scheduled-backup' : 'backup-delivery';
  const buf = rawBytes
    ? (Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'))
    : buildValidSelectiveArchiveSync(id, { payload: content, ...archiveOptions });
  const zipPath = path.join(dir, `${prefix}-${id}.zip`);
  const receiptPath = path.join(dir, `${prefix}-${id}.receipt.json`);
  fs.writeFileSync(zipPath, buf, { mode: 0o600 });
  const sha = badSha || hash(buf);
  fs.writeFileSync(receiptPath, JSON.stringify({
    version: 1, attempt_id: id, destination: { id: destId },
    source: { sha256: sha, bytes: buf.length, archive_version: 2, encryption, job_id: 'job-1' },
    verification: { outcome: 'verified', verified_at: verifiedAt },
    ...(scheduled ? { kind: 'scheduled_backup_app_archive', cycle_id: A } : {})
  }), { mode: 0o600 });
  return {
    point_id: id,
    category: 'application_archives',
    source_kind: scheduled ? 'scheduled_cycle' : 'manual_delivery',
    sha256: sha,
    source_job_id: 'job-1',
    cycle_id: scheduled ? A : null,
    timestamp_ms: Date.parse(verifiedAt),
    archive_prefix: prefix,
    archive_bytes: buf,
    archive_stat: fs.lstatSync(zipPath, { bigint: true }),
    receipt_stat: fs.lstatSync(receiptPath, { bigint: true })
  };
}

beforeEach(() => {
  root = cleanup.trackTempDir(path.join(os.tmpdir(), 'retention-apply-core-'));
});
afterEach(() => {
  cleanup.cleanupTempDirs();
});

describe('apply policy and request validation', () => {
  test('validates apply policy with and without resolved_cutoff_iso', () => {
    const p1 = validateApplyPolicy({ keep_last: 2 }, NOW);
    expect(p1).toMatchObject({ keep_last: 2, resolved_cutoff_iso: null });

    // Echoing preview.policy with keep_days + resolved_cutoff_iso slightly in the past works!
    const previewCutoff = new Date(NOW - 7 * 86400000 - 5000).toISOString();
    const p2 = validateApplyPolicy({ keep_days: 7, resolved_cutoff_iso: previewCutoff }, NOW);
    expect(p2.resolved_cutoff_iso).toBe(previewCutoff);

    // evaluateRetentionPreview honors pre-validated keep_days resolved_cutoff_iso
    const evalRes = evaluateRetentionPreview({
      request: { policy: p2, categories: ['application_archives'], destination_ids: null, pinned_point_ids: [], active_restore_anchors: [] },
      scopes: [], nowMs: NOW
    });
    expect(evalRes.policy.resolved_cutoff_iso).toBe(previewCutoff);

    // Echoing older_than_iso matching resolved_cutoff_iso works
    const p3 = validateApplyPolicy({ older_than_iso: '2026-01-01T00:00:00.000Z', resolved_cutoff_iso: '2026-01-01T00:00:00.000Z' }, NOW);
    expect(p3.resolved_cutoff_iso).toBe('2026-01-01T00:00:00.000Z');
  });

  test('rejects invalid apply policies, future cutoffs, and stale (>24h) keep_days cutoffs', () => {
    expect(() => validateApplyPolicy({ keep_last: 1, extra: true }, NOW))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_INVALID_POLICY', status: 400 }));
    expect(() => validateApplyPolicy({ keep_last: 1, resolved_cutoff_iso: '2026-01-01T00:00:00.000Z' }, NOW))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_INVALID_POLICY', status: 400 }));
    expect(() => validateApplyPolicy({ keep_days: 7 }, NOW))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_INVALID_POLICY', status: 400 }));
    expect(() => validateApplyPolicy({ keep_days: 7, resolved_cutoff_iso: 123 }, NOW))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_INVALID_POLICY', status: 400 }));
    expect(() => validateApplyPolicy({ older_than_iso: '2026-01-01T00:00:00.000Z', resolved_cutoff_iso: '2026-01-02T00:00:00.000Z' }, NOW))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_INVALID_POLICY', status: 400 }));
    // Future of now - keep_days cannot widen deletion!
    const wider = new Date(NOW - 7 * 86400000 + 60000).toISOString();
    expect(() => validateApplyPolicy({ keep_days: 7, resolved_cutoff_iso: wider }, NOW))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_INVALID_POLICY', status: 400 }));
    // Older than 24h fails closed as stale!
    const stale = new Date(NOW - 7 * 86400000 - 25 * 3600000).toISOString();
    expect(() => validateApplyPolicy({ keep_days: 7, resolved_cutoff_iso: stale }, NOW))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 }));
  });

  test('validates confirm_preview_digest and rejects malformed apply requests', () => {
    const req = validateApplyRequest({ policy: { keep_last: 1 }, confirm_preview_digest: DIGEST }, NOW);
    expect(req.confirm_preview_digest).toBe(DIGEST);
    expect(() => validateApplyRequest({ policy: { keep_last: 1 } }, NOW))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_CONFIRMATION_REQUIRED', status: 400 }));
    expect(() => validateApplyRequest({ policy: { keep_last: 1 }, confirm_preview_digest: 'bad' }, NOW))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_CONFIRMATION_REQUIRED', status: 400 }));
    expect(() => validateApplyRequest({ policy: { keep_last: 1 }, confirm_preview_digest: DIGEST, unknown: 1 }, NOW))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_INVALID_INPUT', status: 400 }));
  });
});

describe('strict private root opening and exclusive flock', () => {
  test('enforces exact mode 0700 and detects placement drift', () => {
    const dir = path.join(root, 'dest');
    fs.mkdirSync(dir, { mode: 0o700 });
    const session = openStrictPrivateDir({
      root: dir, fs, path, uid: process.getuid(),
      unavailableCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', unavailableStatus: 503
    });
    session.assertPlacement();
    // Mode change after open caught by assertPlacement
    fs.chmodSync(dir, 0o755);
    expect(() => session.assertPlacement())
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }));
    fs.chmodSync(dir, 0o700);
    session.close();
    // Closed session rejects assertPlacement; double close is idempotent
    expect(() => session.assertPlacement()).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE' }));
    expect(() => session.close()).not.toThrow();

    // Read-only 0500 dir rejected for apply
    const expected = c09Dest(dir);
    fs.chmodSync(dir, 0o500);
    expect(() => openApplyDestinationRoot({ destination: expected }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }));
    fs.chmodSync(dir, 0o700);

    // Relative path and missing path rejected
    expect(() => openStrictPrivateDir({
      root: 'relative', fs, path, uid: process.getuid(),
      unavailableCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', unavailableStatus: 503
    }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE' }));
    expect(() => openStrictPrivateDir({
      root: path.join(root, 'nonexistent'), fs, path, uid: process.getuid(),
      unavailableCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', unavailableStatus: 503
    }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE' }));

    // Custom openDestination returning bad session or non-0700 mode rejected (and closed cleanly)
    expect(() => openApplyDestinationRoot({ destination: { root: dir }, openDestination: () => null }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE' }));
    const pubDir = path.join(root, 'pub-dest');
    fs.mkdirSync(pubDir, { mode: 0o755 });
    fs.chmodSync(pubDir, 0o755);
    const closedPub = jest.fn();
    expect(() => openApplyDestinationRoot({
      destination: { root: pubDir },
      openDestination: () => {
        const fd = fs.openSync(pubDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
        return { fd, close: () => { closedPub(); fs.closeSync(fd); } };
      }
    })).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE' }));
    expect(closedPub).toHaveBeenCalledTimes(1);
    // Real C09 destination descriptor with valid expectedRoot uses openDestinationRoot cleanly
    const c09Session = openApplyDestinationRoot({ destination: c09Dest(dir, 'dest-c09') });
    c09Session.assertPlacement();
    c09Session.close();
    expect(() => openApplyDestinationRoot({ destination: { id: 'x', root: dir } }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE' }));

    // Close error on strict root fails closed
    const closeFail = fsOverrides({ closeSync: fd => { fs.closeSync(fd); throw new Error('close'); } });
    const s2 = openStrictPrivateDir({
      root: dir, fs: closeFail, path, uid: process.getuid(),
      unavailableCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', unavailableStatus: 503
    });
    expect(() => s2.close()).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE' }));

    // openApplyDestinationRoot detects post-open mode drift via assertPlacement
    const s3 = openApplyDestinationRoot({
      destination: { root: dir },
      openDestination: () => {
        const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
        return { fd, assertPlacement: jest.fn(), close: () => fs.closeSync(fd) };
      }
    });
    s3.assertPlacement();
    fs.chmodSync(dir, 0o750);
    expect(() => s3.assertPlacement()).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE' }));
    fs.chmodSync(dir, 0o700);
    s3.close();
  });

  test('acquires real kernel exclusive flock and rejects concurrent lock holder with 409', async () => {
    const dir = path.join(root, 'locked');
    fs.mkdirSync(dir, { mode: 0o700 });
    const s1 = openApplyDestinationRoot({ destination: c09Dest(dir) });
    try {
      expect(acquireDestinationExclusiveLock({ fd: s1.fd })).toBe(true);
      // Spawn a separate process that tries to lock the same directory -> must fail while s1 holds flock
      const holder = spawn('python3', ['-c',
        'import fcntl, os, sys; fd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY); ' +
        'fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); print("acquired")', dir],
      { stdio: ['ignore', 'pipe', 'pipe'] });
      const exitCode = await new Promise(resolve => holder.once('close', resolve));
      expect(exitCode).not.toBe(0);
    } finally {
      s1.close();
    }

    // Now have a separate process hold the lock -> Node must throw BACKUP_RETENTION_LOCK_HELD (409)!
    const child = spawn('python3', ['-c',
      'import fcntl, os, sys; fd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY); ' +
      'fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); print("ready", flush=True); sys.stdin.read()', dir],
    { stdio: ['pipe', 'pipe', 'pipe'] });
    const s2 = openApplyDestinationRoot({ destination: c09Dest(dir) });
    try {
      await new Promise((resolve, reject) => {
        child.stdout.once('data', resolve);
        child.once('error', reject);
      });
      expect(() => acquireDestinationExclusiveLock({ fd: s2.fd }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_LOCK_HELD', status: 409 }));
    } finally {
      s2.close();
      child.stdin.end();
      await new Promise(resolve => child.once('close', resolve));
    }

    // Error / signal / unexpected exit / bad fd branches
    expect(() => acquireDestinationExclusiveLock({ fd: -1 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }));
    expect(() => acquireDestinationExclusiveLock({ fd: 3, spawnSync: () => { throw new Error('enoent'); } }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }));
    expect(() => acquireDestinationExclusiveLock({ fd: 3, spawnSync: () => ({ error: new Error('x') }) }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }));
    expect(() => acquireDestinationExclusiveLock({ fd: 3, spawnSync: () => ({ status: 2 }) }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }));
  });
});

describe('detectApplyContention', () => {
  test('classifies every active contention and unreadable state', () => {
    const both = ['application_archives', 'raw_camera_media'];
    expect(detectApplyContention({ categories: both, restoreAnchors: {}, journalAnchors: {} })).toBeNull();
    expect(detectApplyContention({ categories: ['application_archives'], restoreAnchors: { appFailClosedReason: 'bad' }, journalAnchors: {} })).toBe('bad');
    expect(detectApplyContention({ categories: ['application_archives'], restoreAnchors: { appAnchors: ['j'] }, journalAnchors: {} })).toBe('active_app_restore');
    expect(detectApplyContention({ categories: ['application_archives'], restoreAnchors: {}, journalAnchors: { destinationJournalUnavailable: true } })).toBe('journal_unavailable');
    expect(detectApplyContention({ categories: ['application_archives'], restoreAnchors: {}, journalAnchors: { deliveryAnchors: ['a'] } })).toBe('active_delivery_in_progress');
    expect(detectApplyContention({ categories: ['raw_camera_media'], restoreAnchors: { cameraFailClosedReason: 'cam_bad' }, journalAnchors: {} })).toBe('cam_bad');
    expect(detectApplyContention({ categories: ['raw_camera_media'], restoreAnchors: { cameraAnchors: ['r'] }, journalAnchors: {} })).toBe('active_camera_restore');
    expect(detectApplyContention({ categories: both, restoreAnchors: {}, journalAnchors: { scheduleUnavailable: true } })).toBe('schedule_journal_unavailable');
    expect(detectApplyContention({ categories: both, restoreAnchors: {}, journalAnchors: { scheduleActiveRunUnresolved: true } })).toBe('active_scheduled_run_in_progress');
    expect(detectApplyContention({ categories: ['application_archives'], restoreAnchors: {}, journalAnchors: { scheduleAppAnchors: ['a'] } })).toBe('active_scheduled_run_in_progress');
    expect(detectApplyContention({ categories: ['raw_camera_media'], restoreAnchors: {}, journalAnchors: { scheduleCameraAnchors: ['c'] } })).toBe('active_scheduled_run_in_progress');
  });
});

describe('full-content archive scrub and descriptor-pinned unlink', () => {
  test('scrubs multi-chunk archive cooperatively and rejects bit-rot, size mismatch, symlink, hardlink, stat drift, and budget exhaustion', async () => {
    const dir = path.join(root, 'archives');
    fs.mkdirSync(dir, { mode: 0o700 });
    // >256 KiB valid v2 selective archive exercises multi-chunk streaming + yielding + restore-equivalent ZIP validation
    const rawPayload = Buffer.alloc(300 * 1024, 0x42);
    const point = writeArchive(dir, A, rawPayload);
    const payload = point.archive_bytes;
    const session = openApplyDestinationRoot({ destination: c09Dest(dir) });
    let yields = 0;
    try {
      const ok = await scrubSurvivingArchivePointAsync({
        session, rootDev: session.dev, point, expectedDestinationId: 'dest-a',
        enforceDestinationId: true, uid: process.getuid(), fs, crypto,
        yieldEvery: 1, yieldFn: async () => { yields++; }
      });
      expect(ok).toMatchObject({
        point_id: A, bytes: payload.length, sha256: point.sha256, archive_prefix: 'backup-delivery'
      });
      expect(ok.archive_stat).toBeDefined();
      expect(ok.receipt_stat).toBeDefined();
      expect(yields).toBeGreaterThan(0);

      // Restore-equivalent survivor checks: matching receipt SHA-256 on non-ZIP, corrupt checksum,
      // invalid bioactive baseline, forbidden journal entry, symlink entry, or corrupt sensor_authority MUST fail closed (409)!
      const badCases = [
        { id: '66666666-6666-4666-8666-666666666661', opts: { rawBytes: true }, content: 'not-a-zip-even-with-valid-receipt', code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT' },
        { id: '66666666-6666-4666-8666-666666666662', opts: { archiveOptions: { corruptChecksum: true } }, content: 'ok', code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT' },
        { id: '66666666-6666-4666-8666-666666666663', opts: { archiveOptions: { baselineBuf: Buffer.from(JSON.stringify({ schema_version: 1, terrarium_id: 'primary', bioactive: 'invalid-string' })) } }, content: 'ok', code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT' },
        { id: '66666666-6666-4666-8666-666666666664', opts: { archiveOptions: { registryBuf: Buffer.from('{"terrariums":"not-array"}') } }, content: 'ok', code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT' },
        { id: '66666666-6666-4666-8666-666666666665', opts: { archiveOptions: { extraEntries: [{ name: 'notes/primary/enclosure_baseline.json.lifecycle-journals/x.json', content: '{}' }] } }, content: 'ok', code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT' },
        { id: '66666666-6666-4666-8666-666666666666', opts: { rawBytes: true }, content: buildStoredZipSync([{ name: 'backup-manifest.json', content: '{}', isSymlink: true }]), code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT' },
        { id: '66666666-6666-4666-8666-666666666667', opts: { encryption: 'managed' }, content: 'ok', code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED' },
        { id: '66666666-6666-4666-8666-666666666668', opts: { rawBytes: true }, content: buildStoredZipSync([{ name: 'backup-manifest.json', content: '{}', isEncrypted: true }]), code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED' }
      ];
      for (const tc of badCases) {
        const ptBad = writeArchive(dir, tc.id, tc.content, tc.opts);
        await expect(scrubSurvivingArchivePointAsync({
          session, rootDev: session.dev, point: ptBad, expectedDestinationId: 'dest-a',
          enforceDestinationId: true, uid: process.getuid(), fs, crypto
        })).rejects.toMatchObject({ code: tc.code, status: 409 });
      }

      // Scheduled archive without explicit archive_prefix works
      const sched = writeArchive(dir, B, 'sched-data', { scheduled: true });
      delete sched.archive_prefix;
      await expect(scrubSurvivingArchivePointAsync({
        session, rootDev: session.dev, point: sched, expectedDestinationId: 'dest-a',
        enforceDestinationId: true, uid: process.getuid(), fs, crypto
      })).resolves.toMatchObject({ point_id: B });

      // Silent 1-byte bit-rot (same file length!) -> BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT (409)
      const zipPath = path.join(dir, `backup-delivery-${A}.zip`);
      const rotted = Buffer.from(payload);
      rotted[100] = 0x99;
      fs.writeFileSync(zipPath, rotted, { mode: 0o600 });
      const freshStat = fs.lstatSync(zipPath, { bigint: true });
      await expect(scrubSurvivingArchivePointAsync({
        session, rootDev: session.dev, point: { ...point, archive_stat: freshStat },
        expectedDestinationId: 'dest-a', enforceDestinationId: true, uid: process.getuid(), fs, crypto
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

      // Restore valid bytes -> test wrong destination id, invalid point_id, missing zip, short read, budget exceeded
      fs.writeFileSync(zipPath, payload, { mode: 0o600 });
      const validStat = fs.lstatSync(zipPath, { bigint: true });
      await expect(scrubSurvivingArchivePointAsync({
        session, rootDev: session.dev, point: { ...point, archive_stat: validStat },
        expectedDestinationId: 'other-dest', enforceDestinationId: true, uid: process.getuid(), fs, crypto
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

      await expect(scrubSurvivingArchivePointAsync({
        session, rootDev: session.dev, point: { ...point, point_id: '../evil' },
        expectedDestinationId: 'dest-a', enforceDestinationId: true, uid: process.getuid(), fs, crypto
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

      // Budget exhaustion maps to 503
      let tick = 0;
      await expect(scrubSurvivingArchivePointAsync({
        session, rootDev: session.dev, point: { ...point, archive_stat: validStat },
        expectedDestinationId: 'dest-a', enforceDestinationId: true, uid: process.getuid(), fs, crypto,
        deadlineMs: 0, nowFn: () => ++tick
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

      // Short read specifically on the .zip fd (async fs.read) -> 409
      let zipFdShort;
      const shortFs = fsOverrides({
        openSync: (p, ...a) => { const fd = fs.openSync(p, ...a); if (String(p).endsWith('.zip')) zipFdShort = fd; return fd; },
        read: (fd, buf, off, len, pos, cb) => fd === zipFdShort ? setImmediate(() => cb(null, 0, buf)) : fs.read(fd, buf, off, len, pos, cb)
      });
      await expect(scrubSurvivingArchivePointAsync({
        session, rootDev: session.dev, point: { ...point, archive_stat: validStat },
        expectedDestinationId: 'dest-a', enforceDestinationId: true, uid: process.getuid(), fs: shortFs, crypto
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

      // Stalled async fs.read aborts promptly via AbortSignal without blocking the event loop!
      let zipFdStall, releaseStall = null;
      const stallFs = fsOverrides({
        openSync: (p, ...a) => { const fd = fs.openSync(p, ...a); if (String(p).endsWith('.zip')) zipFdStall = fd; return fd; },
        read: (fd, buf, off, len, pos, cb) => {
          if (fd === zipFdStall) { releaseStall = () => cb(null, 0, buf); return; }
          fs.read(fd, buf, off, len, pos, cb);
        }
      });
      const acStall = new AbortController();
      const stallPromise = scrubSurvivingArchivePointAsync({
        session, rootDev: session.dev, point: { ...point, archive_stat: validStat },
        expectedDestinationId: 'dest-a', enforceDestinationId: true, uid: process.getuid(), fs: stallFs, crypto,
        signal: acStall.signal
      });
      await new Promise(resolve => setImmediate(resolve));
      acStall.abort();
      await expect(stallPromise).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
      if (releaseStall) releaseStall();
      await new Promise(resolve => setImmediate(resolve));

      // Strict readArchivePins rejects duplicate JSON keys and unknown fields (matching preview pinsAtGen)!
      const pinFile = path.join(dir, '.retention-pins.json');
      fs.writeFileSync(pinFile, '{"version":1,"pinned_point_ids":["a"],"pinned_point_ids":[]}', { mode: 0o600 });
      expect(() => readArchivePins({ session, uid: process.getuid(), fs }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 }));
      fs.writeFileSync(pinFile, '{"version":1,"pinned_point_ids":[],"extra":true}', { mode: 0o600 });
      expect(() => readArchivePins({ session, uid: process.getuid(), fs }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 }));
      fs.unlinkSync(pinFile);

      // Hardlink (nlink=2), stat drift mid-scrub on .zip fd, and unexpected read error on .zip fd -> 409
      const validZip = path.join(dir, `backup-delivery-${A}.zip`);
      fs.unlinkSync(validZip);
      fs.writeFileSync(validZip, payload, { mode: 0o600 });
      const fresh = fs.lstatSync(validZip, { bigint: true });
      const hl = path.join(root, 'zip-hl');
      fs.linkSync(validZip, hl);
      await expect(scrubSurvivingArchivePointAsync({
        session, rootDev: session.dev, point: { ...point, archive_stat: null },
        expectedDestinationId: 'dest-a', enforceDestinationId: true, uid: process.getuid(), fs, crypto
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
      fs.unlinkSync(hl);
      const freshAfterUnlink = fs.lstatSync(validZip, { bigint: true });

      let zipFdDrift, zipReadsDone = false;
      const driftFs = fsOverrides({
        openSync: (p, ...a) => { const fd = fs.openSync(p, ...a); if (String(p).endsWith('.zip')) zipFdDrift = fd; return fd; },
        read: (fd, buf, off, len, pos, cb) => fs.read(fd, buf, off, len, pos, (err, n, b) => {
          if (!err && fd === zipFdDrift && n === 0) zipReadsDone = true;
          cb(err, n, b);
        }),
        fstatSync: (fd, opts) => {
          const st = fs.fstatSync(fd, opts);
          return fd === zipFdDrift && zipReadsDone
            ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: st.size + 1n }) : st;
        }
      });
      await expect(scrubSurvivingArchivePointAsync({
        session, rootDev: session.dev, point: { ...point, archive_stat: freshAfterUnlink },
        expectedDestinationId: 'dest-a', enforceDestinationId: true, uid: process.getuid(), fs: driftFs, crypto
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

      let zipFdThrow;
      const throwFs = fsOverrides({
        openSync: (p, ...a) => { const fd = fs.openSync(p, ...a); if (String(p).endsWith('.zip')) zipFdThrow = fd; return fd; },
        read: (fd, buf, off, len, pos, cb) => fd === zipFdThrow
          ? setImmediate(() => cb(new Error('eio')))
          : fs.read(fd, buf, off, len, pos, cb)
      });
      await expect(scrubSurvivingArchivePointAsync({
        session, rootDev: session.dev, point: { ...point, archive_stat: freshAfterUnlink },
        expectedDestinationId: 'dest-a', enforceDestinationId: true, uid: process.getuid(), fs: throwFs, crypto
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

      // Budget exhaustion during .zip chunk streaming -> 503
      let zipFdBudget, budgetTick = 0;
      const budgetFs = fsOverrides({
        openSync: (p, ...a) => { const fd = fs.openSync(p, ...a); if (String(p).endsWith('.zip')) zipFdBudget = fd; return fd; },
        read: (fd, buf, off, len, pos, cb) => {
          if (fd === zipFdBudget) budgetTick = 500;
          fs.read(fd, buf, off, len, pos, cb);
        }
      });
      await expect(scrubSurvivingArchivePointAsync({
        session, rootDev: session.dev, point: { ...point, archive_stat: freshAfterUnlink },
        expectedDestinationId: 'dest-a', enforceDestinationId: true, uid: process.getuid(), fs: budgetFs, crypto,
        deadlineMs: 100, nowFn: () => budgetTick
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

      // Receipt read budget exhaustion maps to 503
      let rTick = 0;
      await expect(scrubSurvivingArchivePointAsync({
        session, rootDev: session.dev, point: { ...point, archive_stat: freshAfterUnlink },
        expectedDestinationId: 'dest-a', enforceDestinationId: true, uid: process.getuid(), fs, crypto,
        deadlineMs: 1, nowFn: () => ++rTick
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

      // Missing/symlink zip open error -> 409
      fs.unlinkSync(validZip);
      fs.symlinkSync('/etc/passwd', validZip);
      await expect(scrubSurvivingArchivePointAsync({
        session, rootDev: session.dev, point: { ...point, archive_stat: null },
        expectedDestinationId: 'dest-a', enforceDestinationId: true, uid: process.getuid(), fs, crypto
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
    } finally {
      session.close();
    }
  }, 30000);

  test('unlinks pinned archive pair and refuses symlink swap, inode swap, hardlink, and ENOSPC', () => {
    const dir = path.join(root, 'unlink');
    fs.mkdirSync(dir, { mode: 0o700 });
    const pt = writeArchive(dir, A, 'archive-bytes');
    const session = openApplyDestinationRoot({ destination: c09Dest(dir) });
    try {
      // Inode swap caught BEFORE unlink
      const zipPath = path.join(dir, `backup-delivery-${A}.zip`);
      const receiptPath = path.join(dir, `backup-delivery-${A}.receipt.json`);
      const fakeExpected = { ...pt, receipt_stat: Object.assign(Object.create(Object.getPrototypeOf(pt.receipt_stat)), pt.receipt_stat, { ino: pt.receipt_stat.ino + 99n }) };
      expect(() => unlinkPinnedArchivePoint({ fs, session, rootDev: session.dev, point: fakeExpected, uid: process.getuid() }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }));
      expect(fs.existsSync(receiptPath)).toBe(true);
      expect(fs.existsSync(zipPath)).toBe(true);

      // Symlink swap caught by O_NOFOLLOW (target survives untouched!)
      const victim = path.join(root, 'victim.txt');
      fs.writeFileSync(victim, 'keep-me', { mode: 0o600 });
      const origReceipt = fs.readFileSync(receiptPath);
      fs.unlinkSync(receiptPath);
      fs.symlinkSync(victim, receiptPath);
      expect(() => unlinkPinnedArchivePoint({ fs, session, rootDev: session.dev, point: { ...pt, receipt_stat: null }, uid: process.getuid() }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }));
      expect(fs.readFileSync(victim, 'utf8')).toBe('keep-me');
      fs.unlinkSync(receiptPath);
      fs.writeFileSync(receiptPath, origReceipt, { mode: 0o600 });
      pt.receipt_stat = fs.lstatSync(receiptPath, { bigint: true });

      // ENOSPC on zip unlink after receipt unlinked -> marks partialUnlink + 507
      let unlinks = 0;
      const enospcOnSecond = fsOverrides({
        unlinkSync: p => {
          unlinks++;
          if (unlinks === 2) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          return fs.unlinkSync(p);
        }
      });
      try {
        unlinkPinnedArchivePoint({ fs: enospcOnSecond, session, rootDev: session.dev, point: pt, uid: process.getuid() });
        throw new Error('expected throw');
      } catch (error) {
        expect(error).toMatchObject({
          code: 'BACKUP_RETENTION_DISK_FULL', status: 507,
          partialUnlink: true, reclaimedBytes: Number(pt.receipt_stat.size)
        });
      }

      // Generic unlink error, openSync ENOSPC, post-unlink nlink!=0, post-unlink stillPresent/EIO, and fsyncSync ENOSPC/EIO
      const resetPt3 = () => {
        for (const f of fs.readdirSync(dir)) {
          if (f === '.retention-archive-journal.json' || f.startsWith('.retention-quarantine-')) {
            fs.rmSync(path.join(dir, f), { recursive: true, force: true });
          }
        }
        return writeArchive(dir, '33333333-3333-4333-8333-333333333333', 'data-3');
      };
      let pt3 = resetPt3();
      const openEnospc = fsOverrides({ openSync: () => { throw Object.assign(new Error('nospace'), { code: 'ENOSPC' }); } });
      expect(() => unlinkPinnedArchivePoint({ fs: openEnospc, session, rootDev: session.dev, point: pt3, uid: process.getuid() }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_DISK_FULL', status: 507 }));

      pt3 = resetPt3();
      const eioUnlink = fsOverrides({ unlinkSync: () => { throw Object.assign(new Error('eio'), { code: 'EIO' }); } });
      expect(() => unlinkPinnedArchivePoint({ fs: eioUnlink, session, rootDev: session.dev, point: pt3, uid: process.getuid() }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }));

      pt3 = resetPt3();
      let unlinkedFake = false;
      const badAfterNlink = fsOverrides({
        unlinkSync: () => { unlinkedFake = true; },
        fstatSync: (fd, opts) => {
          const st = fs.fstatSync(fd, opts);
          return unlinkedFake ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { nlink: 1n }) : st;
        }
      });
      expect(() => unlinkPinnedArchivePoint({ fs: badAfterNlink, session, rootDev: session.dev, point: pt3, uid: process.getuid() }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }));

      pt3 = resetPt3();
      unlinkedFake = false;
      const stillPresentFs = fsOverrides({
        unlinkSync: () => { unlinkedFake = true; },
        fstatSync: (fd, opts) => {
          const st = fs.fstatSync(fd, opts);
          return unlinkedFake ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { nlink: 0n }) : st;
        }
      });
      expect(() => unlinkPinnedArchivePoint({ fs: stillPresentFs, session, rootDev: session.dev, point: pt3, uid: process.getuid() }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }));

      pt3 = resetPt3();
      unlinkedFake = false;
      const lstatEioFs = fsOverrides({
        unlinkSync: () => { unlinkedFake = true; },
        fstatSync: (fd, opts) => {
          const st = fs.fstatSync(fd, opts);
          return unlinkedFake ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { nlink: 0n }) : st;
        },
        lstatSync: (p, opts) => {
          if (unlinkedFake) throw Object.assign(new Error('eio'), { code: 'EIO' });
          return fs.lstatSync(p, opts);
        }
      });
      expect(() => unlinkPinnedArchivePoint({ fs: lstatEioFs, session, rootDev: session.dev, point: pt3, uid: process.getuid() }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }));
      resetPt3();

      const ptEnospc = writeArchive(dir, '66666666-6666-4666-8666-666666666666', 'enospc-fsync-test');
      const expectedPtEnospcBytes = Number(ptEnospc.receipt_stat.size + ptEnospc.archive_stat.size);
      const enospcZipPath = path.join(dir, 'backup-delivery-66666666-6666-4666-8666-666666666666.zip');
      const enospcFsync = fsOverrides({
        fsyncSync: fd => {
          if (fd === session.fd && !fs.existsSync(enospcZipPath)) {
            throw Object.assign(new Error('nospace'), { code: 'ENOSPC' });
          }
          return fs.fsyncSync(fd);
        }
      });
      expect(() => unlinkPinnedArchivePoint({ fs: enospcFsync, session, rootDev: session.dev, point: ptEnospc, uid: process.getuid() }))
        .toThrow(expect.objectContaining({
          code: 'BACKUP_RETENTION_DISK_FULL', status: 507,
          partialUnlink: true, receiptUnlinked: true, archiveUnlinked: true, reclaimedBytes: expectedPtEnospcBytes
        }));

      // closeSync failure AFTER unlinkSync succeeded still preserves partialUnlink + reclaimedBytes!
      const ptClose = writeArchive(dir, '55555555-5555-4555-8555-555555555555', 'close-test');
      let closeReceiptFd;
      const closeAfterUnlink = fsOverrides({
        openSync: (p, ...a) => {
          const fd = fs.openSync(p, ...a);
          if (String(p).endsWith('55555555-5555-4555-8555-555555555555.receipt.json')) closeReceiptFd = fd;
          return fd;
        },
        closeSync: fd => {
          fs.closeSync(fd);
          if (fd === closeReceiptFd) throw new Error('close failed');
        }
      });
      expect(() => unlinkPinnedArchivePoint({ fs: closeAfterUnlink, session, rootDev: session.dev, point: ptClose, uid: process.getuid() }))
        .toThrow(expect.objectContaining({
          code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503,
          partialUnlink: true, receiptUnlinked: true, reclaimedBytes: Number(ptClose.receipt_stat.size)
        }));
      // Pair journal is intentionally preserved after receipt-only unlink so recovery can finish the orphan .zip
      expect(fs.existsSync(path.join(dir, '.retention-archive-journal.json'))).toBe(true);
      resetPt3();

      // readArchivePins reads valid pins, returns [] on absent, and rejects corrupt/unsafe/unreadable pins
      expect(readArchivePins({ session, uid: process.getuid(), fs })).toEqual([]);
      const pinsFile = path.join(dir, '.retention-pins.json');
      fs.writeFileSync(pinsFile, JSON.stringify({ version: 1, pinned_point_ids: [A] }), { mode: 0o600 });
      expect(readArchivePins({ session, uid: process.getuid(), fs })).toEqual([A]);
      // Wrong permissions (0644) -> 409 stale
      fs.chmodSync(pinsFile, 0o644);
      expect(() => readArchivePins({ session, uid: process.getuid(), fs }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 }));
      fs.chmodSync(pinsFile, 0o600);
      // Short read -> 409 stale
      expect(() => readArchivePins({ session, uid: process.getuid(), fs: fsOverrides({ readSync: () => 0 }) }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 }));
      // Bad schema (version 2) -> 409 stale
      fs.writeFileSync(pinsFile, JSON.stringify({ version: 2, pinned_point_ids: [] }), { mode: 0o600 });
      expect(() => readArchivePins({ session, uid: process.getuid(), fs }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 }));
      // Non-ENOENT open error -> 409 stale
      expect(() => readArchivePins({
        session, uid: process.getuid(),
        fs: fsOverrides({ openSync: () => { throw Object.assign(new Error('eacces'), { code: 'EACCES' }); } })
      })).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 }));
      fs.writeFileSync(pinsFile, '{bad', { mode: 0o600 });
      expect(() => readArchivePins({ session, uid: process.getuid(), fs }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 }));
      fs.unlinkSync(pinsFile);

      const pt4 = writeArchive(dir, '44444444-4444-4444-8444-444444444444', 'data-4');
      const pt4ZipPath = path.join(dir, 'backup-delivery-44444444-4444-4444-8444-444444444444.zip');
      const eioFsync = fsOverrides({
        fsyncSync: fd => {
          if (fd === session.fd && !fs.existsSync(pt4ZipPath)) {
            throw Object.assign(new Error('eio'), { code: 'EIO' });
          }
          return fs.fsyncSync(fd);
        }
      });
      expect(() => unlinkPinnedArchivePoint({ fs: eioFsync, session, rootDev: session.dev, point: pt4, uid: process.getuid() }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503, partialUnlink: true }));

      // Invalid point_id fails leaf regex
      expect(() => unlinkPinnedArchivePoint({ fs, session, rootDev: session.dev, point: { point_id: '../x' }, uid: process.getuid() }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 }));

      // Happy path on fresh scheduled point
      const pt2 = writeArchive(dir, B, 'hello-world', { scheduled: true });
      const expectedBytes = Number(pt2.archive_stat.size + pt2.receipt_stat.size);
      const removed = unlinkPinnedArchivePoint({ fs, session, rootDev: session.dev, point: pt2, uid: process.getuid() });
      expect(removed).toEqual({ deleted: true, reclaimed_bytes: expectedBytes });
      expect(fs.existsSync(path.join(dir, `scheduled-backup-${B}.zip`))).toBe(false);
      expect(fs.existsSync(path.join(dir, `scheduled-backup-${B}.receipt.json`))).toBe(false);
    } finally {
      session.close();
    }
  });
});

describe('camera prune bridge and Python plan_sha256 parity', () => {
  test('maps every Python prune error code accurately', () => {
    expect(mapCameraPruneError('SURVIVING_POINT_CORRUPT')).toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
    expect(mapCameraPruneError('PLAN_MISMATCH')).toMatchObject({ code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 });
    expect(mapCameraPruneError('ACTIVE_RESTORE_LOCK')).toMatchObject({ code: 'BACKUP_RETENTION_ACTIVE_CONTENTION', status: 409 });
    expect(mapCameraPruneError('DESTINATION_BUSY')).toMatchObject({ code: 'BACKUP_RETENTION_LOCK_HELD', status: 409 });
    expect(mapCameraPruneError('RETIRING_CLEANUP_REQUIRED')).toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
    expect(mapCameraPruneError('SCRATCH_INSPECTION_REQUIRED')).toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
    expect(mapCameraPruneError('DISK_FULL')).toMatchObject({ code: 'BACKUP_RETENTION_DISK_FULL', status: 507 });
    expect(mapCameraPruneError('INSUFFICIENT_SPACE')).toMatchObject({ code: 'BACKUP_RETENTION_DISK_FULL', status: 507 });
    expect(mapCameraPruneError('UNKNOWN')).toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
  });

  test('executes real Python raw_camera_backup prune with exact Node/Python plan_sha256 parity', async () => {
    const src = path.join(root, 'cam-src');
    const dst = path.join(root, 'cam-dst');
    fs.mkdirSync(path.join(src, '2025', '01', '01'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(dst, { mode: 0o700 });
    fs.writeFileSync(path.join(src, '2025/01/01/terra_20250101000000.jpg'), 'shared-frame');
    fs.writeFileSync(path.join(src, '2025/01/01/terra_20250101000001.jpg'), 'old-only');

    const runPy = (...args) => JSON.parse(execFileSync('/usr/bin/python3',
      ['-I', '-S', '-B', '-c',
        'import sys; sys.path.insert(0, sys.argv.pop(1)); from raw_camera_backup.cli import main; sys.exit(main(sys.argv[1:]))',
        REPO_ROOT, ...args], { encoding: 'utf8' }));
    const b1 = runPy('backup', '--source-dir', src, '--dest', dst, '--min-free-bytes', '0', '--min-free-inodes', '0');
    fs.unlinkSync(path.join(src, '2025/01/01/terra_20250101000001.jpg'));
    const b2 = runPy('backup', '--source-dir', src, '--dest', dst, '--allow-removals', '--min-free-bytes', '0', '--min-free-inodes', '0');

    const cameraScope = {
      protected_points: [{ point_id: b2.receipt.run_id, manifest_sha256: b2.receipt.manifest_sha256 }],
      candidates: [{ point_id: b1.receipt.run_id, manifest_sha256: b1.receipt.manifest_sha256 }]
    };
    const nodePlanHash = computeCameraPrunePlanSha256(cameraScope);
    const pyDry = runPy('prune', '--dest', dst, '--point', b1.receipt.run_id);
    expect(nodePlanHash).toBe(pyDry.plan_sha256);

    const scratchDir = path.join(root, 'cam-scratch');
    fs.mkdirSync(scratchDir, { mode: 0o700 });
    const verified = await executeCameraPruneApply({
      targetConfig: {
        dest: dst, pythonBin: '/usr/bin/python3', scriptMode: 'module',
        zipappPath: null, zipappSha256: null, timezone: 'Etc/UTC'
      },
      cameraScope,
      cameraScratchDirs: [scratchDir],
      verifyOnly: true,
      repoRoot: REPO_ROOT
    });
    expect(verified.ok).toBe(true);
    expect(verified.verify_only).toBe(true);
    expect(fs.existsSync(path.join(dst, `point-${b1.receipt.run_id}`))).toBe(true);

    const witDir = path.join(root, 'cam-wit');
    fs.mkdirSync(witDir, { mode: 0o700 });
    const witPath = writeCameraMountWitnessSync(dst, path.join(witDir, 'w.json'));
    const camAuditDir = path.join(root, 'cam-aud');
    fs.mkdirSync(camAuditDir, { mode: 0o700 });
    const camSchedDir = path.join(root, 'cam-sched');
    fs.mkdirSync(camSchedDir, { mode: 0o700 });
    const { createBackupRetentionAuditStore } = require('../lib/backup-retention-audit');
    const camAuditStore = createBackupRetentionAuditStore({ auditDir: camAuditDir });
    const applyId = '22222222-2222-4222-8222-222222222222';
    const runLock = camAuditStore.acquireRunLock(applyId);
    const schedFence = acquireDirectoryFence({ root: camSchedDir, shared: true });
    const { openCameraPruneSession } = require('../lib/backup-retention-camera-session');
    try {
      const session = await openCameraPruneSession({
        targetConfig: {
          dest: dst, pythonBin: '/usr/bin/python3', scriptMode: 'module',
          zipappPath: null, zipappSha256: null, timezone: 'Etc/UTC', mountWitnessFile: witPath
        },
        cameraScope,
        cameraScratchDirs: [scratchDir],
        applyId,
        auditDir: camAuditStore.auditDir,
        runLockFd: runLock.fd,
        scheduleStateDir: camSchedDir,
        scheduleFenceFd: schedFence.fd,
        repoRoot: REPO_ROOT
      });
      await camAuditStore.recordIntent({
        apply_id: applyId, started_at: '2026-01-15T00:00:00.000Z', preview_digest: 'a'.repeat(64),
        interface_kind: 'cli', policy: { keep_last: 1 }, totals: { scopes_applied: 0 },
        scopes: [{
          category: 'raw_camera_media', scope_id: 'camera:default', status: 'pending',
          pending_point: { point_id: b1.receipt.run_id, category: 'raw_camera_media', source_kind: 'raw_camera_point', manifest_sha256: b1.receipt.manifest_sha256 },
          planned_candidates: [{ point_id: b1.receipt.run_id, category: 'raw_camera_media', source_kind: 'raw_camera_point', manifest_sha256: b1.receipt.manifest_sha256 }]
        }]
      });
      expect(session.survivingPointsVerified).toBe(1);
      await session.revalidateSurvivors();
      await session.awaitReadyForPoint(b1.receipt.run_id);
      const deletedPoint = await session.authorizeRetire(cameraScope.candidates[0]);
      await session.finish();
      expect(deletedPoint.run_id).toBe(b1.receipt.run_id);
      expect(fs.existsSync(path.join(dst, `point-${b1.receipt.run_id}`))).toBe(false);
      expect(fs.existsSync(path.join(dst, `point-${b2.receipt.run_id}`, 'frames/2025/01/01/terra_20250101000000.jpg'))).toBe(true);
    } finally {
      schedFence.close();
      runLock.close({ unlink: true });
    }
  }, 30000);

  test('rejects non-verifyOnly executeCameraPruneApply, validates verifyOnly response, and reconciles partial camera failure cleanly', async () => {
    const { parsePartialCameraResult } = require('../lib/backup-retention-camera-session');
    await expect(executeCameraPruneApply({ targetConfig: null, cameraScope: { candidates: [], protected_points: [] } }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
    await expect(executeCameraPruneApply({
      targetConfig: { dest: '/cam', pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC' },
      cameraScope: { protected_points: [], candidates: [{ point_id: '1'.repeat(32), manifest_sha256: DIGEST }] },
      verifyOnly: false,
      repoRoot: REPO_ROOT
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

    await expect(executeCameraPruneApply({
      targetConfig: { dest: '/cam', pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC' },
      cameraScope: { protected_points: [], candidates: [{ point_id: '1'.repeat(32), manifest_sha256: DIGEST }] },
      verifyOnly: true,
      repoRoot: REPO_ROOT,
      invokeCameraFn: async () => {
        throw Object.assign(new Error('bad'), { code: 'PLAN_MISMATCH', rawStdout: '{not-json' });
      }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 });

    await expect(executeCameraPruneApply({
      targetConfig: { dest: '/cam', pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC' },
      cameraScope: { protected_points: [], candidates: [{ point_id: '1'.repeat(32), manifest_sha256: DIGEST }] },
      verifyOnly: true,
      repoRoot: REPO_ROOT,
      invokeCameraFn: async () => ({ parsed: { ok: true, verify_only: false } })
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

    // parsePartialCameraResult handles partial, completed-before-cancel, invalid JSON, and non-partial outputs!
    const doneScope = { protected_points: [], candidates: [{ point_id: '1'.repeat(32), manifest_sha256: DIGEST }] };
    const donePlan = computeCameraPrunePlanSha256(doneScope);
    const partialJson = JSON.stringify({
      ok: false, partial: true, plan_sha256: donePlan, surviving_points_verified: 1,
      deleted_points: [{ run_id: '1'.repeat(32), manifest_sha256: DIGEST, reclaimed_bytes: 10, preserved_shared_links: 1 }],
      failed_points: [{ run_id: '2'.repeat(32), manifest_sha256: DIGEST, error_code: 'DISK_FULL' }],
      preserved_points: [], reclaimed_bytes: 10, preserved_shared_links: 1
    });
    expect(parsePartialCameraResult(partialJson, donePlan).deleted_points).toHaveLength(1);
    expect(parsePartialCameraResult('{not-json', donePlan)).toBeNull();
    expect(parsePartialCameraResult('{"ok":true}', donePlan)).toBeNull();
    const completedStdout = JSON.stringify({
      ok: true, dry_run: false, plan_sha256: donePlan, surviving_points_verified: 1,
      deleted_points: [{ run_id: '1'.repeat(32), manifest_sha256: DIGEST, reclaimed_bytes: 99, preserved_shared_links: 0 }],
      reclaimed_bytes: 99, preserved_shared_links: 0
    });
    expect(parsePartialCameraResult(completedStdout, donePlan)).toMatchObject({ mutated: true, reclaimed_bytes: 99 });

    // SIGKILL/cancellation with EMPTY stdout reconciles durable on-disk state and marks mutation_uncertain: true!
    const killCamDir = path.join(root, 'kill-cam');
    fs.mkdirSync(killCamDir, { mode: 0o700 });
    fs.mkdirSync(path.join(killCamDir, `retiring-point-${'1'.repeat(32)}`), { mode: 0o700 });
    const recKill = reconcileCameraDestAfterIncompleteChild({
      destRoot: killCamDir,
      candidates: doneScope.candidates,
      survivingPointsVerified: 1,
      errorCode: 'BACKUP_RETENTION_APPLY_UNAVAILABLE'
    });
    expect(recKill).toMatchObject({ mutated: true, mutation_uncertain: true });
    expect(recKill.failed_points[0]).toMatchObject({
      run_id: '1'.repeat(32), retired: true, mutation_uncertain: true
    });
    const recMissingDir = reconcileCameraDestAfterIncompleteChild({
      destRoot: path.join(root, 'missing-cam'),
      candidates: [{ point_id: '1'.repeat(32), manifest_sha256: DIGEST }]
    });
    expect(recMissingDir).toMatchObject({ mutated: true, mutation_uncertain: true });

    // Shared admission fences exclude conflicting exclusive/shared operations cleanly
    const fenceDir = path.join(root, 'fence-dir');
    fs.mkdirSync(fenceDir, { mode: 0o700 });
    const exFence = acquireDirectoryFence({ root: fenceDir, shared: false });
    try {
      expect(() => acquireDirectoryFence({ root: fenceDir, shared: true }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_ACTIVE_CONTENTION', status: 409 }));
      expect(() => acquireRestoreStagingSharedFence({ restoreStagingDir: fenceDir }))
        .toThrow(expect.objectContaining({ code: 'RESTORE_LOCKED', status: 409 }));
      const fd = fs.openSync(fenceDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try {
        expect(() => acquireDestinationSharedFence({ fd }))
          .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE', status: 503 }));
      } finally { fs.closeSync(fd); }
    } finally { exFence.close(); }
    // Missing directory returns null when allowMissing: true and throws when allowMissing: false
    expect(acquireDirectoryFence({ root: path.join(root, 'absent-fence'), allowMissing: true })).toBeNull();
    expect(() => acquireDirectoryFence({ root: path.join(root, 'absent-fence'), allowMissing: false }))
      .toThrow(expect.objectContaining({ status: 503 }));

    // Invalid response shape from camera CLI fails closed with 503
    await expect(executeCameraPruneApply({
      targetConfig: { dest: '/cam', pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC' },
      cameraScope: { protected_points: [], candidates: [{ point_id: '1'.repeat(32), manifest_sha256: DIGEST }] },
      repoRoot: REPO_ROOT,
      invokeCameraFn: async () => ({ parsed: { ok: true, dry_run: true } })
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

    // computeCameraPrunePlanSha256 handles empty/null scopes safely
    expect(computeCameraPrunePlanSha256(null)).toMatch(/^[0-9a-f]{64}$/);

    // Pass 8, 9 & 10: Descriptor-pinned 0700 LOCK_EX archive quarantine, renameat2(RENAME_NOREPLACE),
    // atomic no-replace rollback, SHA-256/job/cycle pin parity, survivor verification, and audited partial recovery!
    const {
      ARCHIVE_JOURNAL_LEAF,
      ARCHIVE_QUARANTINE_DIR_PREFIX,
      recoverArchiveQuarantine
    } = require('../lib/backup-retention-apply');
    const { renameAt2NoReplaceSync } = require('../lib/backup-retention-fences');
    const { createBackupRetentionAuditStore } = require('../lib/backup-retention-audit');
    const qDir = path.join(root, 'quarantine-arch');
    const qRest = path.join(root, 'quarantine-rest');
    const qSched = path.join(root, 'quarantine-sched');
    const qAud = path.join(root, 'quarantine-aud');
    for (const d of [qDir, qRest, qSched, qAud]) fs.mkdirSync(d, { mode: 0o700 });
    const qAuditStore = createBackupRetentionAuditStore({ auditDir: qAud });
    const qId = '99999999-9999-4999-8999-999999999999';
    const qSurvId = '88888888-8888-4888-8888-888888888888';
    const qSha = 'f'.repeat(64);
    const qJobId = 'job-9999';
    const qCycleId = 'cycle-9999';
    const qRecLeaf = `backup-delivery-${qId}.receipt.json`;
    const qRec = path.join(qDir, qRecLeaf);
    const qZip = path.join(qDir, `backup-delivery-${qId}.zip`);
    fs.writeFileSync(qRec, '{}', { mode: 0o600 });
    fs.writeFileSync(qZip, 'orig', { mode: 0o600 });
    // Write a valid newer surviving archive point for destination 'q'!
    writeArchive(qDir, qSurvId, 'q-surv', { destId: 'q', verifiedAt: '2026-01-10T00:00:00.000Z' });
    const qSurvZipPath = path.join(qDir, `backup-delivery-${qSurvId}.zip`);
    const openQ = () => {
      const fd = fs.openSync(qDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      return { fd, close() { try { fs.closeSync(fd); } catch (_) { /* ok */ } } };
    };
    const findQDir = dirPath => fs.readdirSync(dirPath).find(n => n.startsWith(ARCHIVE_QUARANTINE_DIR_PREFIX));
    const qPointObj = {
      point_id: qId, sha256: qSha, source_job_id: qJobId, cycle_id: qCycleId,
      timestamp_ms: Date.parse('2026-01-01T00:00:00.000Z'),
      source_kind: 'delivery', archive_prefix: 'backup-delivery'
    };
    const qSession = openApplyDestinationRoot({ destination: { id: 'q', root: qDir }, openDestination: openQ });
    try {
      // (a0) Atomic no-replace quarantine transition fails closed 409 on EEXIST!
      expect(() => unlinkPinnedArchivePoint({
        fs, session: qSession, rootDev: qSession.dev, point: qPointObj, uid: process.getuid(),
        renameNoReplaceFn: () => { throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' }); }
      })).toThrow(expect.objectContaining({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 }));
      expect(fs.existsSync(qRec)).toBe(true);

      // (a) Racing replacement before renameat2 -> preserved inside 0700 quarantine dir, audited as
      //     partial/mutationUncertain, AND guarded recovery REFUSES to delete the mismatched inode!
      const origRecIno = fs.lstatSync(qRec, { bigint: true }).ino;
      let replacedRecIno = null;
      const swapRename = opts => {
        if (String(opts.srcLeaf).endsWith('.receipt.json')) {
          const tmpRec = path.join(path.dirname(qDir), 'swap-receipt-replacement');
          fs.writeFileSync(tmpRec, '{"replacement":true}', { mode: 0o600 });
          fs.renameSync(tmpRec, qRec);
          replacedRecIno = fs.lstatSync(qRec, { bigint: true }).ino;
        }
        return renameAt2NoReplaceSync(opts);
      };
      expect(() => unlinkPinnedArchivePoint({
        fs, session: qSession, rootDev: qSession.dev, point: qPointObj, uid: process.getuid(),
        renameNoReplaceFn: swapRename
      })).toThrow(expect.objectContaining({
        code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503,
        partialUnlink: true, fileQuarantined: true, mutationUncertain: true
      }));
      expect(replacedRecIno).not.toBeNull();
      expect(replacedRecIno).not.toBe(origRecIno);
      const qSubLeaf = findQDir(qDir);
      expect(qSubLeaf).toMatch(/^\.retention-quarantine-[0-9a-f]{32}\.d$/);
      const qSubDir = path.join(qDir, qSubLeaf);
      const qEntries = fs.readdirSync(qSubDir);
      expect(qEntries).toHaveLength(1);
      expect(fs.readFileSync(path.join(qSubDir, qEntries[0]), 'utf8')).toBe('{"replacement":true}');
      expect(fs.existsSync(path.join(qDir, ARCHIVE_JOURNAL_LEAF))).toBe(true);
      expect(fs.existsSync(qZip)).toBe(true);
    } finally {
      qSession.close();
    }
    const baseRecOpts = {
      destination: { id: 'q', root: qDir }, openDestination: openQ, apply: true,
      restoreStagingDir: qRest, scheduleStateDir: qSched, auditStore: qAuditStore
    };
    // Guarded recovery refuses mismatched replacement inode!
    await expect(recoverArchiveQuarantine(baseRecOpts))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
    const qSubAfter = path.join(qDir, findQDir(qDir));
    for (const e of fs.readdirSync(qSubAfter)) fs.unlinkSync(path.join(qSubAfter, e));
    // Pair-level recovery detects and cleans up the remaining orphan companion .zip (Finding 11)!
    await expect(recoverArchiveQuarantine(baseRecOpts)).resolves.toMatchObject({
      ok: true, dry_run: false,
      destinations: [expect.objectContaining({
        state: 'recovered',
        recovered_files: [`backup-delivery-${qId}.zip`],
        surviving_verified: 1
      })]
    });
    expect(fs.existsSync(qZip)).toBe(false);
    expect(fs.existsSync(path.join(qDir, ARCHIVE_JOURNAL_LEAF))).toBe(false);
    expect(findQDir(qDir)).toBeUndefined();

    // (b) Failed unlinkSync after another writer recreates target -> atomic no-replace renameat2 rollback
    //     fails EEXIST WITHOUT overwriting the recreated file and WITHOUT leaving a two-link state!
    fs.writeFileSync(qRec, '{"verified":true}', { mode: 0o600 });
    fs.writeFileSync(qZip, 'orig', { mode: 0o600 });
    const qSession2 = openApplyDestinationRoot({ destination: { id: 'q', root: qDir }, openDestination: openQ });
    try {
      const recreatedFs = fsOverrides({
        unlinkSync: p => {
          if (String(p).includes('/proc/self/fd/')) {
            fs.writeFileSync(qRec, '{"recreated_must_survive":true}', { mode: 0o600 });
            throw Object.assign(new Error('eio'), { code: 'EIO' });
          }
          return fs.unlinkSync(p);
        }
      });
      expect(() => unlinkPinnedArchivePoint({
        fs: recreatedFs, session: qSession2, rootDev: qSession2.dev, point: qPointObj, uid: process.getuid()
      })).toThrow(expect.objectContaining({
        code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503,
        partialUnlink: true, fileQuarantined: true, mutationUncertain: true
      }));
      expect(fs.readFileSync(qRec, 'utf8')).toBe('{"recreated_must_survive":true}');
      const qSub2 = path.join(qDir, findQDir(qDir));
      const qEnt2 = fs.readdirSync(qSub2);
      expect(qEnt2).toHaveLength(1);
      expect(fs.lstatSync(path.join(qSub2, qEnt2[0])).nlink).toBe(1);
      expect(fs.readFileSync(path.join(qSub2, qEnt2[0]), 'utf8')).toBe('{"verified":true}');
    } finally {
      qSession2.close();
    }
    // Corrupt recreated receipt on disk fails closed during survivor inspection; once cleared, companion .zip is tolerated!
    await expect(recoverArchiveQuarantine(baseRecOpts))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
    fs.unlinkSync(qRec);

    // Finding 4: recovery honors pins by sha256, source_job_id, AND cycle_id (not just point_id)!
    for (const pinId of [qSha, qJobId, qCycleId]) {
      await expect(recoverArchiveQuarantine({ ...baseRecOpts, pins: [pinId] }))
        .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
    }
    // Finding 5: corrupt survivor blocks recovery and preserves quarantine!
    const origSurvBytes = fs.readFileSync(qSurvZipPath);
    fs.writeFileSync(qSurvZipPath, Buffer.from('corrupt-zip'), { mode: 0o600 });
    await expect(recoverArchiveQuarantine(baseRecOpts))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
    expect(findQDir(qDir)).toBeDefined();
    fs.writeFileSync(qSurvZipPath, origSurvBytes, { mode: 0o600 });

    // Dry-run and real apply with intact survivor succeed and persist audit!
    const recDry = await recoverArchiveQuarantine({ destination: { id: 'q', root: qDir }, openDestination: openQ, apply: false });
    expect(recDry).toMatchObject({ ok: true, dry_run: true, destinations: [expect.objectContaining({ state: 'quarantined' })] });
    const recApply = await recoverArchiveQuarantine(baseRecOpts);
    expect(recApply).toMatchObject({
      ok: true, dry_run: false, audit_persisted: true,
      destinations: [expect.objectContaining({ state: 'recovered', surviving_verified: 1 })]
    });
    expect(findQDir(qDir)).toBeUndefined();
    expect(fs.existsSync(path.join(qDir, ARCHIVE_JOURNAL_LEAF))).toBe(false);

    // Finding 11: post-unlink rmdirSync failure returns BACKUP_RETENTION_APPLY_PARTIAL with sanitized partialApply!
    fs.writeFileSync(qRec, '{"post_unlink_test":true}', { mode: 0o600 });
    fs.writeFileSync(qZip, 'post-zip', { mode: 0o600 });
    const qSession3 = openApplyDestinationRoot({ destination: { id: 'q', root: qDir }, openDestination: openQ });
    try {
      let rnCalls = 0;
      const failUnlinkFs = fsOverrides({
        unlinkSync: p => {
          if (String(p).includes('/proc/self/fd/')) throw Object.assign(new Error('eio'), { code: 'EIO' });
          return fs.unlinkSync(p);
        }
      });
      expect(() => unlinkPinnedArchivePoint({
        fs: failUnlinkFs, session: qSession3, rootDev: qSession3.dev, point: qPointObj, uid: process.getuid(),
        renameNoReplaceFn: opts => {
          rnCalls++;
          if (rnCalls > 1) throw Object.assign(new Error('eio'), { code: 'EIO' });
          return renameAt2NoReplaceSync(opts);
        }
      })).toThrow();
    } finally {
      qSession3.close();
    }
    const rmdirFailFs = fsOverrides({
      rmdirSync: () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); }
    });
    let postUnlinkErr;
    try {
      await recoverArchiveQuarantine({ ...baseRecOpts, fs: rmdirFailFs });
    } catch (e) { postUnlinkErr = e; }
    expect(postUnlinkErr).toMatchObject({
      code: 'BACKUP_RETENTION_APPLY_PARTIAL', status: 503, auditPersisted: true
    });
    expect(postUnlinkErr.partialApply).toMatchObject({
      status: 'partial_failure', audit_persisted: true,
      totals: expect.objectContaining({ reclaimed_bytes: '{"post_unlink_test":true}'.length + 'post-zip'.length })
    });
    // Clean up leftover empty qDir + journal cleanly!
    await expect(recoverArchiveQuarantine(baseRecOpts)).resolves.toMatchObject({
      ok: true, destinations: [expect.objectContaining({ state: 'journal_only' })]
    });

    // Edge coverage for renameAt2NoReplaceSync, createTarget provisioning, and recovery fail-closed branches:
    expect(() => renameAt2NoReplaceSync({ srcDirFd: -1, srcLeaf: 'a', dstDirFd: 1, dstLeaf: 'b' }))
      .toThrow(expect.objectContaining({ code: 'EINVAL' }));
    expect(() => renameAt2NoReplaceSync({
      srcDirFd: 3, srcLeaf: 'a', dstDirFd: 4, dstLeaf: 'b',
      spawnSync: () => { throw new Error('spawn failed'); }
    })).toThrow(expect.objectContaining({ code: 'EIO' }));
    expect(() => renameAt2NoReplaceSync({
      srcDirFd: 3, srcLeaf: 'a', dstDirFd: 4, dstLeaf: 'b',
      spawnSync: () => ({ status: 77 })
    })).toThrow(expect.objectContaining({ code: 'ENOSPC' }));
    expect(() => renameAt2NoReplaceSync({
      srcDirFd: 3, srcLeaf: 'a', dstDirFd: 4, dstLeaf: 'b',
      spawnSync: () => ({ status: 78 })
    })).toThrow(expect.objectContaining({ code: 'EIO' }));

    const createdDir = path.join(root, 'created-private-dir');
    const createdSess = openStrictPrivateDir({ root: createdDir, createTarget: true });
    expect(fs.lstatSync(createdDir).mode & 0o7777).toBe(0o700);
    createdSess.close();
    const existingRaceSess = openStrictPrivateDir({ root: createdDir, createTarget: true });
    existingRaceSess.close();

    // Missing contention root or auditStore on apply -> fail closed
    await expect(recoverArchiveQuarantine({ destination: { id: 'q', root: qDir }, openDestination: openQ, apply: true }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
    await expect(recoverArchiveQuarantine({
      destination: { id: 'q', root: qDir }, openDestination: openQ, apply: true,
      restoreStagingDir: qRest, scheduleStateDir: qSched
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });

    // Active delivery contention and stale config revision block recovery apply!
    await expect(recoverArchiveQuarantine({
      ...baseRecOpts,
      destinationJournal: { status: () => ({ loaded: true, blocked: false }), listPending: () => [{ attemptId: qId }] }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_ACTIVE_CONTENTION', status: 409 });
    await expect(recoverArchiveQuarantine({
      ...baseRecOpts, verifyConfigUnchanged: () => false
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_PREVIEW_STALE', status: 409 });

    // Non-empty orphan quarantine dir without journal -> 409; corrupt journal JSON -> 409!
    const orphanQ = path.join(qDir, `${ARCHIVE_QUARANTINE_DIR_PREFIX}${'d'.repeat(32)}.d`);
    fs.mkdirSync(orphanQ, { mode: 0o700 });
    fs.writeFileSync(path.join(orphanQ, 'stray'), 'x', { mode: 0o600 });
    await expect(recoverArchiveQuarantine(baseRecOpts))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
    fs.writeFileSync(path.join(qDir, ARCHIVE_JOURNAL_LEAF), '{bad', { mode: 0o600 });
    await expect(recoverArchiveQuarantine(baseRecOpts))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
    fs.unlinkSync(path.join(qDir, ARCHIVE_JOURNAL_LEAF));
    fs.unlinkSync(path.join(orphanQ, 'stray'));
    fs.rmdirSync(orphanQ);

    // Post-recovery recordOutcome failure attaches sanitized partialApply with audit_persisted: false!
    fs.writeFileSync(qRec, '{"outcome_fail":true}', { mode: 0o600 });
    fs.writeFileSync(qZip, 'outcome-zip', { mode: 0o600 });
    const qSession4 = openApplyDestinationRoot({ destination: { id: 'q', root: qDir }, openDestination: openQ });
    try {
      let rn4 = 0;
      const failUnlink4 = fsOverrides({
        unlinkSync: p => {
          if (String(p).includes('/proc/self/fd/')) throw Object.assign(new Error('eio'), { code: 'EIO' });
          return fs.unlinkSync(p);
        }
      });
      expect(() => unlinkPinnedArchivePoint({
        fs: failUnlink4, session: qSession4, rootDev: qSession4.dev, point: qPointObj, uid: process.getuid(),
        renameNoReplaceFn: opts => {
          rn4++;
          if (rn4 > 1) throw Object.assign(new Error('eio'), { code: 'EIO' });
          return renameAt2NoReplaceSync(opts);
        }
      })).toThrow();
    } finally { qSession4.close(); }
    const failingOutcomeStore = {
      recordIntent: async rec => rec,
      recordProgress: async (_id, rec) => rec,
      recordOutcome: async () => { throw Object.assign(new Error('audit fail'), { code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 }); }
    };
    let outcomeFailErr;
    try {
      await recoverArchiveQuarantine({ ...baseRecOpts, auditStore: failingOutcomeStore });
    } catch (e) { outcomeFailErr = e; }
    expect(outcomeFailErr).toMatchObject({
      code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503, auditPersisted: false
    });
    expect(outcomeFailErr.partialApply).toMatchObject({ audit_persisted: false, status: 'applied' });
  });
});
