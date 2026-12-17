'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const createTempDirCleanup = require('./temp-dir-cleanup');
const { parseApplyCliArgs, runRetentionApplyCli } = require('../tools/blue-whale/retention-apply');
const { runRetentionPreviewCli } = require('../tools/blue-whale/retention-preview');
const { createBackupRetentionAuditStore, AUDIT_FILE } = require('../lib/backup-retention-audit');
const { createBackupScheduleJournal } = require('../lib/backup-schedule-journal');

const cleanup = createTempDirCleanup(fs, { restoreWritable: true });
const REPO_ROOT = path.resolve(__dirname, '..');
const NOW = '2026-01-15T00:00:00.000Z';
const ID1 = '00000000-0000-4000-8000-000000000001';
const ID2 = '00000000-0000-4000-8000-000000000002';
const ID3 = '00000000-0000-4000-8000-000000000003';
const hash = data => crypto.createHash('sha256').update(data).digest('hex');

let root;

function dir(name) {
  const target = path.join(root, name);
  fs.mkdirSync(target, { mode: 0o700, recursive: true });
  fs.chmodSync(target, 0o700);
  return target;
}

function writeArchive(dest, id, data, verifiedAt, scheduled = false) {
  const prefix = scheduled ? 'scheduled-backup' : 'backup-delivery';
  const buf = Buffer.from(data, 'utf8');
  fs.writeFileSync(path.join(dest, `${prefix}-${id}.zip`), buf, { mode: 0o600 });
  fs.writeFileSync(path.join(dest, `${prefix}-${id}.receipt.json`), JSON.stringify({
    version: 1, attempt_id: id, destination: { id: 'archive-1' },
    source: { sha256: hash(buf), bytes: buf.length, archive_version: 2 },
    verification: { outcome: 'verified', verified_at: verifiedAt },
    ...(scheduled ? { kind: 'scheduled_backup_app_archive', cycle_id: ID1 } : {})
  }), { mode: 0o600 });
}

function createCameraPoints(src, dst) {
  const runPy = (...args) => JSON.parse(execFileSync('/usr/bin/python3',
    ['-I', '-S', '-B', '-c',
      'import sys; sys.path.insert(0, sys.argv.pop(1)); from raw_camera_backup.cli import main; sys.exit(main(sys.argv[1:]))',
      REPO_ROOT, ...args], { encoding: 'utf8' }));
  fs.mkdirSync(path.join(src, '2025/01/01'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(src, '2025/01/01/terra_20250101000000.jpg'), 'shared-frame');
  fs.writeFileSync(path.join(src, '2025/01/01/terra_20250101000001.jpg'), 'old-only');
  const b1 = runPy('backup', '--source-dir', src, '--dest', dst, '--min-free-bytes', '0', '--min-free-inodes', '0');
  fs.unlinkSync(path.join(src, '2025/01/01/terra_20250101000001.jpg'));
  const b2 = runPy('backup', '--source-dir', src, '--dest', dst, '--allow-removals', '--min-free-bytes', '0', '--min-free-inodes', '0');
  return { oldId: b1.receipt.run_id, latestId: b2.receipt.run_id };
}

async function runCli(args, now = () => Date.parse(NOW)) {
  let stdout = '', stderr = '';
  const code = await runRetentionApplyCli({
    args, now,
    stdout: { write: chunk => { stdout += chunk; } },
    stderr: { write: chunk => { stderr += chunk; } }
  });
  return { code, stdout, stderr };
}

beforeEach(() => {
  root = cleanup.trackTempDir(path.join(os.tmpdir(), 'retention-apply-cli-'));
});
afterEach(() => {
  cleanup.cleanupTempDirs();
});

describe('tools/blue-whale/retention-apply.js', () => {
  test('dry-run is default, matches retention-preview.js digest byte-for-byte, and executes full confirmed apply via CLI and subprocess', async () => {
    const archives = dir('archives');
    const camSrc = dir('cam-src');
    const camera = dir('camera');
    const restore = dir('restore');
    const scratch = dir('scratch');
    const exportStaging = dir('export-staging');
    const schedState = dir('sched-state');
    const auditDir = path.join(root, 'audit');

    writeArchive(archives, ID1, 'old-archive', '2026-01-01T00:00:00.000Z', false);
    writeArchive(archives, ID2, 'pinned-archive', '2026-01-05T00:00:00.000Z', true);
    writeArchive(archives, ID3, 'latest-archive', '2026-01-10T00:00:00.000Z', false);
    const cam = createCameraPoints(camSrc, camera);

    const previewArgs = [
      '--archive-dest', archives, '--camera-dest', camera,
      '--restore-staging-dir', restore, '--camera-scratch-dir', scratch,
      '--keep-last', '1', '--pin', ID2
    ];

    let previewOut = '';
    const prevCode = runRetentionPreviewCli({
      args: previewArgs, now: () => Date.parse(NOW),
      stdout: { write: c => { previewOut += c; } },
      stderr: { write: () => {} }
    });
    expect(prevCode).toBe(0);
    const previewObj = JSON.parse(previewOut);

    const cliArgs = [...previewArgs, '--export-staging-dir', exportStaging, '--schedule-state-dir', schedState];
    const dry = await runCli(cliArgs);
    expect(dry.code).toBe(0);
    expect(dry.stderr).toBe('');
    const dryObj = JSON.parse(dry.stdout);
    expect(dryObj.dry_run).toBe(true);
    expect(dryObj.preview_digest).toBe(previewObj.preview_digest);
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID1}.zip`))).toBe(true);
    expect(fs.existsSync(path.join(camera, `point-${cam.oldId}`))).toBe(true);

    // Real subprocess apply with --apply --confirm-preview-digest --audit-dir and journal dirs
    const applyOut = execFileSync(process.execPath, [
      'tools/blue-whale/retention-apply.js',
      ...cliArgs, '--apply', '--confirm-preview-digest', dryObj.preview_digest,
      '--audit-dir', auditDir
    ], { cwd: REPO_ROOT, encoding: 'utf8' });
    const applyObj = JSON.parse(applyOut);
    expect(applyObj).toMatchObject({
      read_only: false, automatic_deletion_enabled: false, status: 'applied',
      preview_digest: dryObj.preview_digest, audit_persisted: true,
      totals: { deleted_points: 2, failed_points: 0 }
    });
    expect(applyOut).not.toContain(root);

    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID1}.zip`))).toBe(false);
    expect(fs.existsSync(path.join(archives, `scheduled-backup-${ID2}.zip`))).toBe(true);
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID3}.zip`))).toBe(true);
    expect(fs.existsSync(path.join(camera, `point-${cam.oldId}`))).toBe(false);
    expect(fs.readFileSync(path.join(camera, `point-${cam.latestId}`, 'frames/2025/01/01/terra_20250101000000.jpg'), 'utf8'))
      .toBe('shared-frame');
    expect(fs.statSync(path.join(auditDir, AUDIT_FILE)).mode & 0o7777).toBe(0o600);
    expect(createBackupRetentionAuditStore({ auditDir }).readRecords()).toHaveLength(1);
  });

  test('supports --keep-days with --resolved-cutoff across advancing clock and blocks on active C10 schedule journal', async () => {
    const archives = dir('days-archives');
    const restore = dir('days-restore');
    const schedState = dir('days-sched');
    const auditDir = path.join(root, 'days-audit');
    writeArchive(archives, ID1, 'very-old', '2025-12-01T00:00:00.000Z');
    writeArchive(archives, ID2, 'recent', '2026-01-14T00:00:00.000Z');

    const t0 = Date.parse('2026-01-15T00:00:00.000Z');
    const dry = await runCli([
      '--archive-dest', archives, '--restore-staging-dir', restore,
      '--schedule-state-dir', schedState, '--no-export-staging',
      '--keep-days', '10', '--dry-run'
    ], () => t0);
    expect(dry.code).toBe(0);
    const plan = JSON.parse(dry.stdout);

    // Active C10 schedule cycle in schedState blocks CLI apply fail-closed!
    const schedJournal = createBackupScheduleJournal({ stateDir: schedState, nowFn: () => t0 });
    schedJournal.load();
    schedJournal.beginCycle({ cycleId: ID1, attemptId: ID2, scheduleDay: '2026-01-15', trigger: 'scheduled', startedAt: t0 });
    const blocked = await runCli([
      '--archive-dest', archives, '--restore-staging-dir', restore,
      '--schedule-state-dir', schedState, '--no-export-staging',
      '--keep-days', '10', '--resolved-cutoff', plan.policy.resolved_cutoff_iso,
      '--apply', '--confirm-preview-digest', plan.preview_digest, '--audit-dir', auditDir
    ], () => t0 + 5000);
    expect(blocked.code).toBe(1);
    expect(JSON.parse(blocked.stderr)).toEqual({ code: 'BACKUP_RETENTION_ACTIVE_CONTENTION', ok: false });
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID1}.zip`))).toBe(true);

    // Clean offline apply (using --no-schedule-state --no-export-staging) succeeds 30s later with --resolved-cutoff!
    const applied = await runCli([
      '--archive-dest', archives, '--restore-staging-dir', restore,
      '--no-schedule-state', '--no-export-staging',
      '--keep-days', '10', '--resolved-cutoff', plan.policy.resolved_cutoff_iso,
      '--apply', '--confirm-preview-digest', plan.preview_digest,
      '--audit-dir', auditDir
    ], () => t0 + 30000);
    expect(applied.code).toBe(0);
    expect(JSON.parse(applied.stdout).totals.deleted_points).toBe(1);
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID1}.zip`))).toBe(false);
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID2}.zip`))).toBe(true);

    // Real C10 schedule journal latestVerifiedCycle protects scheduled archive even with real dest id ('nas-primary') vs CLI synthetic 'archive-1'!
    const schedArch = dir('sched-protect-arch');
    const schedRest = dir('sched-protect-rest');
    const schedDir = dir('sched-protect-state');
    const schedAudit = path.join(root, 'sched-protect-audit');
    writeArchive(schedArch, ID1, 'old-manual', '2026-01-01T00:00:00.000Z', false);
    writeArchive(schedArch, ID2, 'latest-scheduled', '2026-01-05T00:00:00.000Z', true);
    writeArchive(schedArch, ID3, 'newer-manual', '2026-01-10T00:00:00.000Z', false);
    const j = createBackupScheduleJournal({ stateDir: schedDir, nowFn: () => t0 });
    j.load();
    j.beginCycle({ cycleId: ID1, attemptId: ID2, scheduleDay: '2026-01-05', trigger: 'scheduled', startedAt: t0 - 1000 });
    const t1 = {
      status: 'verified', phase: 'verified', attemptId: ID2, destinationId: 'nas-primary',
      archiveLeaf: `scheduled-backup-${ID2}.zip`, archiveTempLeaf: null,
      receiptLeaf: `scheduled-backup-${ID2}.receipt.json`, sha256: hash('latest-scheduled'), bytes: 16,
      generatedAt: '2026-01-05T00:00:00.000Z', sensorSnapshotTime: '2026-01-05T00:00:00.000Z',
      verifiedAt: '2026-01-05T00:00:00.000Z', riskCondition: 'same-filesystem', independence: 'unverified', errorCode: null
    };
    const t2 = {
      status: 'verified', runId: 'a'.repeat(32), mode: 'full', files: 1, bytes: 10,
      transferredFiles: 1, transferredBytes: 10, reusedFiles: 0, manifestSha256: 'b'.repeat(64),
      inventoryIso: '2026-01-05T00:00:00.000Z', publishedSeq: 1, errorCode: null
    };
    j.updateActiveCycle({ phase: 'committing', updatedAt: t0 - 500, track1: t1, track2: t2 });
    j.completeCycleVerified({
      cutoff: '2026-01-05T00:00:00.000Z', track1Cutoff: '2026-01-05T00:00:00.000Z',
      track2Cutoff: '2026-01-05T00:00:00.000Z', trackSkewSeconds: 0, completedAt: t0, track1: t1, track2: t2
    });
    const schedArgs = [
      '--archive-dest', schedArch, '--restore-staging-dir', schedRest,
      '--schedule-state-dir', schedDir, '--no-export-staging', '--keep-last', '1'
    ];
    const schedDry = await runCli(schedArgs, () => t0);
    expect(schedDry.code).toBe(0);
    const schedPlan = JSON.parse(schedDry.stdout);
    // ID2 (latest scheduled in real 'nas-primary') is PROTECTED, only ID1 is candidate!
    expect(schedPlan.scopes[0].protected_points.map(p => p.point_id)).toContain(ID2);
    expect(schedPlan.scopes[0].candidates.map(p => p.point_id)).toEqual([ID1]);
    const schedApp = await runCli([
      ...schedArgs, '--apply', '--confirm-preview-digest', schedPlan.preview_digest, '--audit-dir', schedAudit
    ], () => t0 + 1000);
    expect(schedApp.code).toBe(0);
    expect(fs.existsSync(path.join(schedArch, `backup-delivery-${ID1}.zip`))).toBe(false);
    expect(fs.existsSync(path.join(schedArch, `scheduled-backup-${ID2}.zip`))).toBe(true);
    expect(fs.existsSync(path.join(schedArch, `backup-delivery-${ID3}.zip`))).toBe(true);
  });

  test('rejects bit-rot and active restore.lock in apply mode with zero deletions', async () => {
    const archives = dir('bitrot-archives');
    const restore = dir('bitrot-restore');
    const auditDir = path.join(root, 'bitrot-audit');
    writeArchive(archives, ID1, 'older', '2026-01-01T00:00:00.000Z');
    writeArchive(archives, ID2, 'latest', '2026-01-10T00:00:00.000Z');

    const base = [
      '--archive-dest', archives, '--restore-staging-dir', restore,
      '--no-export-staging', '--no-schedule-state', '--keep-last', '1'
    ];
    const dry = await runCli(base);
    const digest = JSON.parse(dry.stdout).preview_digest;

    fs.writeFileSync(path.join(archives, `backup-delivery-${ID2}.zip`), 'LATEST', { mode: 0o600 });
    const rot = await runCli([
      ...base, '--apply', '--confirm-preview-digest', digest, '--audit-dir', auditDir
    ]);
    expect(rot.code).toBe(1);
    expect(JSON.parse(rot.stderr)).toEqual({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', ok: false });
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID1}.zip`))).toBe(true);

    fs.writeFileSync(path.join(archives, `backup-delivery-${ID2}.zip`), 'latest', { mode: 0o600 });
    fs.writeFileSync(path.join(restore, 'restore.lock'), JSON.stringify({ jobId: ID1 }), { mode: 0o600 });
    fs.writeFileSync(path.join(restore, `restore-job-${ID1}.json`),
      JSON.stringify({ id: ID1, status: 'running', sha256: 'a'.repeat(64) }), { mode: 0o600 });
    const cont = await runCli([
      ...base, '--apply', '--confirm-preview-digest', digest, '--audit-dir', auditDir
    ]);
    expect(cont.code).toBe(1);
    expect(JSON.parse(cont.stderr)).toEqual({ code: 'BACKUP_RETENTION_ACTIVE_CONTENTION', ok: false });
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID1}.zip`))).toBe(true);
  });

  test('enforces fail-closed flag parsing without echoing unrecognized tokens or host paths', async () => {
    const dest = dir('flags-dest');
    const restore = dir('flags-restore');
    const auditOk = path.join(root, 'flags-audit');
    const auditOverlap = path.join(dest, 'nested-audit');
    const dig = 'a'.repeat(64);
    const cases = [
      [[], 'INVALID_ARGUMENT'],
      [['--archive-dest', dest, '--keep-last', '1', '--apply=false'], 'INVALID_ARGUMENT'],
      [['--archive-dest', dest, '--keep-last', '1', '--apply=true'], 'INVALID_ARGUMENT'],
      [['--archive-dest', dest, '--keep-last', '1', '--dry-run=false'], 'INVALID_ARGUMENT'],
      [['--archive-dest', dest, '--keep-last', '1', '--apply', '--dry-run'], 'INVALID_ARGUMENT'],
      // --now forbidden with --apply!
      [['--archive-dest', dest, '--restore-staging-dir', restore, '--no-export-staging', '--no-schedule-state',
        '--keep-last', '1', '--now', NOW, '--apply', '--confirm-preview-digest', dig, '--audit-dir', auditOk], 'INVALID_ARGUMENT'],
      // Missing required contention flags on --apply!
      [['--archive-dest', dest, '--keep-last', '1', '--apply', '--confirm-preview-digest', dig, '--audit-dir', auditOk], 'INVALID_ARGUMENT'],
      [['--archive-dest', dest, '--restore-staging-dir', restore, '--keep-last', '1', '--apply', '--confirm-preview-digest', dig, '--audit-dir', auditOk], 'INVALID_ARGUMENT'],
      [['--camera-dest', dest, '--no-schedule-state', '--keep-last', '1', '--apply', '--confirm-preview-digest', dig, '--audit-dir', auditOk], 'INVALID_ARGUMENT'],
      [['--archive-dest', dest, '--keep-last', '1', '--confirm-preview-digest', dig], 'INVALID_ARGUMENT'],
      [['--archive-dest', dest, '--keep-last', '1', '--apply'], 'BACKUP_RETENTION_CONFIRMATION_REQUIRED'],
      [['--archive-dest', dest, '--keep-last', '1', '--apply', '--confirm-preview-digest', dig], 'BACKUP_RETENTION_AUDIT_UNAVAILABLE'],
      [['--archive-dest', dest, '--keep-last', '1', '--apply', '--confirm-preview-digest', dig, '--audit-dir', auditOverlap], 'INVALID_ARGUMENT'],
      [['--archive-dest', dest, '--keep-last', '1', '--secret-unknown-flag', 'token123'], 'INVALID_ARGUMENT'],
      [['--archive-dest', dest, '--keep-last', '1', '--python-bin', '/tmp/evil-python'], 'INVALID_ARGUMENT'],
      [['--archive-dest', 'relative/path', '--keep-last', '1'], 'INVALID_ARGUMENT'],
      [['--archive-dest', dest, '--archive-dest', dest, '--keep-last', '1'], 'INVALID_ARGUMENT'],
      [['--archive-dest', dest, '--keep-last', '0'], 'INVALID_ARGUMENT'],
      [['--archive-dest', dest, '--keep-last', '1', '--now', 'not-iso'], 'INVALID_ARGUMENT'],
      [['--archive-dest', dest, '--keep-last', '1', '--apply', '--apply'], 'INVALID_ARGUMENT'],
      [['--archive-dest', dest, '--keep-last', '1', '--camera-dest'], 'INVALID_ARGUMENT'],
      [['positional'], 'INVALID_ARGUMENT']
    ];
    for (const [args, expectedCode] of cases) {
      const res = await runCli(args);
      expect(res.code).toBe(1);
      expect(res.stdout).toBe('');
      expect(JSON.parse(res.stderr)).toEqual({ code: expectedCode, ok: false });
      expect(res.stderr).not.toContain('secret-unknown-flag');
      expect(res.stderr).not.toContain('token123');
      expect(res.stderr).not.toContain(root);
    }
    expect(() => parseApplyCliArgs(['--archive-dest', dest, '--keep-last', '1', '--older-than', '2025-01-01T00:00:00.000Z']))
      .not.toThrow();
  });
});
