'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const createTempDirCleanup = require('./temp-dir-cleanup');
const {
  parseApplyCliArgs,
  hasSensitiveLeak,
  assertNoSensitiveLeak,
  buildValidatedAuditReference,
  runRetentionApplyCli
} = require('../tools/blue-whale/retention-apply');
const { parseMountInfo } = require('../lib/backup-destination-config');
const { createBackupRetentionAuditStore, AUDIT_FILE } = require('../lib/backup-retention-audit');
const { createBackupScheduleJournal } = require('../lib/backup-schedule-journal');
const { buildValidSelectiveArchiveSync, writeCameraMountWitnessSync } = require('./helpers/retention-valid-archive');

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

function writeDestinationsFile(name, entries) {
  const cfgDir = dir(`${name}-cfg`);
  const filePath = path.join(cfgDir, 'destinations.json');
  const destinations = entries.map(entry => {
    const st = fs.lstatSync(entry.root, { bigint: true });
    return {
      id: entry.id,
      label: entry.label || entry.id,
      kind: entry.kind || 'local',
      root: entry.root,
      expectedRoot: entry.expectedRoot || {
        dev: String(st.dev), ino: String(st.ino), uid: String(st.uid), mode: 0o700
      },
      mount: entry.mount ?? null
    };
  });
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, destinations }), { mode: 0o600 });
  return filePath;
}

function readRealMountForDir(dirPath) {
  const fd = fs.openSync(dirPath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    const fdinfo = fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
    const mntId = /^mnt_id:\s*(\d+)\s*$/m.exec(fdinfo)[1];
    const line = fs.readFileSync('/proc/self/mountinfo', 'utf8')
      .split('\n').find(l => l.split(' ')[0] === mntId);
    return parseMountInfo(line)[0];
  } finally {
    fs.closeSync(fd);
  }
}

function writeArchive(dest, id, data, verifiedAt, { scheduled = false, destId = 'nas-primary' } = {}) {
  const prefix = scheduled ? 'scheduled-backup' : 'backup-delivery';
  const buf = buildValidSelectiveArchiveSync(id, { payload: data });
  fs.writeFileSync(path.join(dest, `${prefix}-${id}.zip`), buf, { mode: 0o600 });
  fs.writeFileSync(path.join(dest, `${prefix}-${id}.receipt.json`), JSON.stringify({
    version: 1, attempt_id: id, destination: { id: destId },
    source: { sha256: hash(buf), bytes: buf.length, archive_version: 2, encryption: 'plain' },
    verification: { outcome: 'verified', verified_at: verifiedAt },
    ...(scheduled ? { kind: 'scheduled_backup_app_archive', cycle_id: ID1 } : {})
  }), { mode: 0o600 });
  return buf;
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

async function runCli(args, now = () => Date.parse(NOW), extra = {}) {
  let stdout = '', stderr = '';
  const code = await runRetentionApplyCli({
    args, now, ...extra,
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
  test('dry-run is default with verified destination registry and executes full confirmed apply via CLI and subprocess', async () => {
    const archives = dir('archives');
    const camSrc = dir('cam-src');
    const camera = dir('camera');
    const restore = dir('restore');
    const scratch = dir('scratch');
    const exportStaging = dir('export-staging');
    const schedState = dir('sched-state');
    const auditDir = path.join(root, 'audit');

    writeArchive(archives, ID1, 'old-archive', '2026-01-01T00:00:00.000Z');
    writeArchive(archives, ID2, 'pinned-archive', '2026-01-05T00:00:00.000Z', { scheduled: true });
    writeArchive(archives, ID3, 'latest-archive', '2026-01-10T00:00:00.000Z');
    const cam = createCameraPoints(camSrc, camera);
    const camWit = writeCameraMountWitnessSync(camera, path.join(dir('main-cam-wit'), 'witness.json'));
    const destFile = writeDestinationsFile('main', [{ id: 'nas-primary', label: '/home/operator/private-backups', root: archives }]);

    const cliArgs = [
      '--archive-destinations-file', destFile, '--destination-id', 'nas-primary',
      '--camera-dest', camera, '--mount-witness-file', camWit,
      '--restore-staging-dir', restore, '--camera-scratch-dir', scratch,
      '--export-staging-dir', exportStaging, '--schedule-state-dir', schedState,
      '--keep-last', '1', '--pin', ID2
    ];
    const dry = await runCli(cliArgs);
    expect(dry.code).toBe(0);
    expect(dry.stderr).toBe('');
    // Free-text destination_label containing an unconfigured host path MUST NOT leak on stdout (#15)!
    expect(dry.stdout).not.toContain('/home/operator/private-backups');
    const dryObj = JSON.parse(dry.stdout);
    expect(dryObj.dry_run).toBe(true);
    expect(dryObj.scopes.find(s => s.destination_id === 'nas-primary').destination_label).toBe('nas-primary');
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID1}.zip`))).toBe(true);
    expect(fs.existsSync(path.join(camera, `point-${cam.oldId}`))).toBe(true);

    // Real subprocess apply with --apply --confirm-preview-digest --audit-dir and verified registry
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

  test('binds CLI preview and apply to verified root identity and mount witnesses for both archive and camera destinations (#7)', async () => {
    const archives = dir('nas-real');
    const restore = dir('nas-restore');
    const auditDir = path.join(root, 'nas-audit');
    writeArchive(archives, ID1, 'a1', '2026-01-01T00:00:00.000Z');
    writeArchive(archives, ID2, 'a2', '2026-01-10T00:00:00.000Z');
    const realMount = readRealMountForDir(archives);

    // 1. Mounted archive destination with matching mount witness succeeds in dry-run!
    const mountedFile = writeDestinationsFile('mounted-ok', [{
      id: 'nas-primary', label: 'NAS Mounted', kind: 'mounted', root: archives,
      mount: {
        mountPoint: realMount.mountPoint, root: realMount.root,
        fsType: realMount.fsType, source: realMount.source, majorMinor: realMount.majorMinor
      }
    }]);
    const mountedExport = dir('mounted-export');
    const mountedSched = dir('mounted-sched');
    const okDry = await runCli([
      '--archive-destinations-file', mountedFile, '--restore-staging-dir', restore,
      '--export-staging-dir', mountedExport, '--schedule-state-dir', mountedSched, '--keep-last', '1'
    ]);
    expect(okDry.code).toBe(0);
    const okDigest = JSON.parse(okDry.stdout).preview_digest;

    // 2. Replace archive root with a private 0700 fallback dir having IDENTICAL archives -> apply MUST refuse!
    const movedAway = path.join(root, 'nas-unmounted');
    fs.renameSync(archives, movedAway);
    fs.mkdirSync(archives, { mode: 0o700 });
    fs.chmodSync(archives, 0o700);
    fs.copyFileSync(path.join(movedAway, `backup-delivery-${ID1}.zip`), path.join(archives, `backup-delivery-${ID1}.zip`));
    fs.copyFileSync(path.join(movedAway, `backup-delivery-${ID1}.receipt.json`), path.join(archives, `backup-delivery-${ID1}.receipt.json`));
    fs.copyFileSync(path.join(movedAway, `backup-delivery-${ID2}.zip`), path.join(archives, `backup-delivery-${ID2}.zip`));
    fs.copyFileSync(path.join(movedAway, `backup-delivery-${ID2}.receipt.json`), path.join(archives, `backup-delivery-${ID2}.receipt.json`));
    fs.chmodSync(path.join(archives, `backup-delivery-${ID1}.zip`), 0o600);
    fs.chmodSync(path.join(archives, `backup-delivery-${ID1}.receipt.json`), 0o600);
    fs.chmodSync(path.join(archives, `backup-delivery-${ID2}.zip`), 0o600);
    fs.chmodSync(path.join(archives, `backup-delivery-${ID2}.receipt.json`), 0o600);

    const swappedApply = await runCli([
      '--archive-destinations-file', mountedFile, '--restore-staging-dir', restore,
      '--export-staging-dir', mountedExport, '--schedule-state-dir', mountedSched, '--keep-last', '1',
      '--apply', '--confirm-preview-digest', okDigest, '--audit-dir', auditDir
    ]);
    expect(swappedApply.code).toBe(1);
    expect(JSON.parse(swappedApply.stderr)).toEqual({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', ok: false });
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID1}.zip`))).toBe(true);

    // 3. Mismatched mount witness fails closed in dry-run (destination_unavailable, zero candidates)!
    const badMountFile = writeDestinationsFile('mounted-bad', [{
      id: 'nas-primary', label: 'NAS Bad Mount', kind: 'mounted', root: archives,
      mount: {
        mountPoint: realMount.mountPoint, root: realMount.root,
        fsType: 'nfs4-expected-mismatch', source: realMount.source, majorMinor: realMount.majorMinor
      }
    }]);
    const badMountDry = await runCli([
      '--archive-destinations-file', badMountFile, '--restore-staging-dir', restore,
      '--export-staging-dir', mountedExport, '--schedule-state-dir', mountedSched, '--keep-last', '1'
    ]);
    expect(badMountDry.code).toBe(0);
    const badMountPlan = JSON.parse(badMountDry.stdout);
    expect(badMountPlan.scopes[0].fail_closed_reason).toBe('destination_unavailable');
    expect(badMountPlan.totals.candidate_points).toBe(0);

    // 4. Camera --mount-witness-file is enforced in dry-run as well as apply!
    const camSrc = dir('cam-wit-src');
    const camDst = dir('cam-wit-dst');
    const camScratch = dir('cam-wit-scratch');
    createCameraPoints(camSrc, camDst);
    const camMount = readRealMountForDir(camDst);
    const witDir = dir('cam-wit-cfg');
    const goodWit = path.join(witDir, 'good.json');
    const badWit = path.join(witDir, 'bad.json');
    fs.writeFileSync(goodWit, JSON.stringify({
      mount_point: camMount.mountPoint, root: camMount.root,
      fs_type: camMount.fsType, source: camMount.source, major_minor: camMount.majorMinor
    }), { mode: 0o600 });
    fs.writeFileSync(badWit, JSON.stringify({
      mount_point: camMount.mountPoint, root: camMount.root,
      fs_type: 'wrong-fs', source: camMount.source, major_minor: camMount.majorMinor
    }), { mode: 0o600 });

    const camDryOk = await runCli([
      '--camera-dest', camDst, '--camera-scratch-dir', camScratch,
      '--mount-witness-file', goodWit, '--keep-last', '1'
    ]);
    expect(camDryOk.code).toBe(0);
    expect(JSON.parse(camDryOk.stdout).totals.candidate_points).toBe(1);

    const camDryBad = await runCli([
      '--camera-dest', camDst, '--camera-scratch-dir', camScratch,
      '--mount-witness-file', badWit, '--keep-last', '1'
    ]);
    expect(camDryBad.code).toBe(0);
    expect(JSON.parse(camDryBad.stdout).scopes[0].fail_closed_reason).toBe('destination_unavailable');
    expect(JSON.parse(camDryBad.stdout).totals.candidate_points).toBe(0);

    // Failed camera mount witness MUST also fail closed before calling apply!
    const camGoodDigest = JSON.parse(camDryOk.stdout).preview_digest;
    const camApplyBadWit = await runCli([
      '--camera-dest', camDst, '--camera-scratch-dir', camScratch,
      '--schedule-state-dir', mountedSched, '--mount-witness-file', badWit, '--keep-last', '1',
      '--apply', '--confirm-preview-digest', camGoodDigest, '--audit-dir', path.join(root, 'cam-wit-audit')
    ]);
    expect(camApplyBadWit.code).toBe(1);
    expect(JSON.parse(camApplyBadWit.stderr)).toEqual({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', ok: false });
  });

  test('honors --resolved-cutoff in BOTH dry-run and apply (#13) and blocks on active C10 schedule journal', async () => {
    const archives = dir('days-archives');
    const restore = dir('days-restore');
    const daysExport = dir('days-export');
    const schedState = dir('days-sched');
    const cleanSched = dir('days-sched-clean');
    const auditDir = path.join(root, 'days-audit');
    writeArchive(archives, ID1, 'very-old', '2025-12-01T00:00:00.000Z');
    writeArchive(archives, ID2, 'recent', '2026-01-14T00:00:00.000Z');
    const destFile = writeDestinationsFile('days', [{ id: 'nas-primary', root: archives }]);

    const t0 = Date.parse('2026-01-15T00:00:00.000Z');
    const dry = await runCli([
      '--archive-destinations-file', destFile, '--restore-staging-dir', restore,
      '--schedule-state-dir', schedState, '--export-staging-dir', daysExport,
      '--keep-days', '10', '--dry-run'
    ], () => t0);
    expect(dry.code).toBe(0);
    const plan = JSON.parse(dry.stdout);

    // Re-running dry-run 30 seconds later with --resolved-cutoff MUST honor the cutoff and yield the EXACT same digest (#13)!
    const dryPinned = await runCli([
      '--archive-destinations-file', destFile, '--restore-staging-dir', restore,
      '--schedule-state-dir', schedState, '--export-staging-dir', daysExport,
      '--keep-days', '10', '--resolved-cutoff', plan.policy.resolved_cutoff_iso, '--dry-run'
    ], () => t0 + 30000);
    expect(dryPinned.code).toBe(0);
    const pinnedPlan = JSON.parse(dryPinned.stdout);
    expect(pinnedPlan.policy.resolved_cutoff_iso).toBe(plan.policy.resolved_cutoff_iso);
    expect(pinnedPlan.preview_digest).toBe(plan.preview_digest);

    // Invalid --resolved-cutoff in dry-run (e.g. with --keep-last only) fails closed explicitly!
    const badCutoffDry = await runCli([
      '--archive-destinations-file', destFile, '--restore-staging-dir', restore,
      '--keep-last', '1', '--resolved-cutoff', plan.policy.resolved_cutoff_iso, '--dry-run'
    ], () => t0);
    expect(badCutoffDry.code).toBe(1);
    expect(JSON.parse(badCutoffDry.stderr)).toEqual({ code: 'BACKUP_RETENTION_INVALID_POLICY', ok: false });

    // Active C10 schedule cycle in schedState blocks CLI apply fail-closed!
    const schedJournal = createBackupScheduleJournal({ stateDir: schedState, nowFn: () => t0 });
    schedJournal.load();
    schedJournal.beginCycle({ cycleId: ID1, attemptId: ID2, scheduleDay: '2026-01-15', trigger: 'scheduled', startedAt: t0 });
    const blocked = await runCli([
      '--archive-destinations-file', destFile, '--restore-staging-dir', restore,
      '--schedule-state-dir', schedState, '--export-staging-dir', daysExport,
      '--keep-days', '10', '--resolved-cutoff', plan.policy.resolved_cutoff_iso,
      '--apply', '--confirm-preview-digest', plan.preview_digest, '--audit-dir', auditDir
    ], () => t0 + 5000);
    expect(blocked.code).toBe(1);
    expect(JSON.parse(blocked.stderr)).toEqual({ code: 'BACKUP_RETENTION_ACTIVE_CONTENTION', ok: false });
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID1}.zip`))).toBe(true);

    // Clean offline apply succeeds 30s later with --resolved-cutoff!
    const applied = await runCli([
      '--archive-destinations-file', destFile, '--restore-staging-dir', restore,
      '--schedule-state-dir', cleanSched, '--export-staging-dir', daysExport,
      '--keep-days', '10', '--resolved-cutoff', plan.policy.resolved_cutoff_iso,
      '--apply', '--confirm-preview-digest', plan.preview_digest,
      '--audit-dir', auditDir
    ], () => t0 + 30000);
    expect(applied.code).toBe(0);
    expect(JSON.parse(applied.stdout).totals.deleted_points).toBe(1);
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID1}.zip`))).toBe(false);
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID2}.zip`))).toBe(true);

    // Real C10 schedule journal latestVerifiedCycle protects scheduled archive by real destination ID!
    const schedArch = dir('sched-protect-arch');
    const schedRest = dir('sched-protect-rest');
    const schedDir = dir('sched-protect-state');
    const schedAudit = path.join(root, 'sched-protect-audit');
    writeArchive(schedArch, ID1, 'old-manual', '2026-01-01T00:00:00.000Z');
    writeArchive(schedArch, ID2, 'latest-scheduled', '2026-01-05T00:00:00.000Z', { scheduled: true });
    writeArchive(schedArch, ID3, 'newer-manual', '2026-01-10T00:00:00.000Z');
    const schedDestFile = writeDestinationsFile('sched-protect', [{ id: 'nas-primary', root: schedArch }]);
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
    fs.writeFileSync(path.join(schedArch, '.retention-pins.json'),
      JSON.stringify({ version: 1, pinned_point_ids: [ID2] }), { mode: 0o600 });
    const schedExport = dir('sched-protect-export');
    const schedArgs = [
      '--archive-destinations-file', schedDestFile, '--restore-staging-dir', schedRest,
      '--schedule-state-dir', schedDir, '--export-staging-dir', schedExport, '--keep-last', '1',
      '--scrub-timeout-seconds', '120'
    ];
    const schedDry = await runCli(schedArgs, () => t0);
    expect(schedDry.code).toBe(0);
    const schedPlan = JSON.parse(schedDry.stdout);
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
    const exp = dir('bitrot-export');
    const sched = dir('bitrot-sched');
    const auditDir = path.join(root, 'bitrot-audit');
    writeArchive(archives, ID1, 'older', '2026-01-01T00:00:00.000Z');
    const origId2 = writeArchive(archives, ID2, 'latest', '2026-01-10T00:00:00.000Z');
    const destFile = writeDestinationsFile('bitrot', [{ id: 'nas-primary', root: archives }]);

    const base = [
      '--archive-destinations-file', destFile, '--restore-staging-dir', restore,
      '--export-staging-dir', exp, '--schedule-state-dir', sched, '--keep-last', '1'
    ];
    const dry = await runCli(base);
    const digest = JSON.parse(dry.stdout).preview_digest;

    const rotted = Buffer.from(origId2);
    rotted[10] ^= 0xff;
    fs.writeFileSync(path.join(archives, `backup-delivery-${ID2}.zip`), rotted, { mode: 0o600 });
    const rot = await runCli([
      ...base, '--apply', '--confirm-preview-digest', digest, '--audit-dir', auditDir
    ]);
    expect(rot.code).toBe(1);
    expect(JSON.parse(rot.stderr)).toEqual({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', ok: false });
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID1}.zip`))).toBe(true);

    fs.writeFileSync(path.join(archives, `backup-delivery-${ID2}.zip`), origId2, { mode: 0o600 });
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

  test('enforces leak canary on post-apply stdout (#14) and stderr partial_apply (#15), redacts dry-run leaves, and propagates SIGINT/SIGTERM', async () => {
    const archives = dir('cancel-arch');
    const restore = dir('cancel-rest');
    const cancelExp = dir('cancel-exp');
    const cancelSched = dir('cancel-sched');
    const auditDir = path.join(root, 'cancel-audit');
    writeArchive(archives, ID1, 'a1', '2026-01-01T00:00:00.000Z');
    writeArchive(archives, ID2, 'a2', '2026-01-05T00:00:00.000Z');
    writeArchive(archives, ID3, 'a3', '2026-01-10T00:00:00.000Z');
    const destFile = writeDestinationsFile('cancel', [{ id: 'nas-primary', root: archives }]);

    // 1. Nonexistent supplied contention root fails closed on --apply!
    const missingRestore = path.join(root, 'mistyped-restore-dir');
    const baseMissing = [
      '--archive-destinations-file', destFile, '--restore-staging-dir', missingRestore,
      '--export-staging-dir', cancelExp, '--schedule-state-dir', cancelSched, '--keep-last', '1'
    ];
    const dryMissing = await runCli(baseMissing);
    const missingRes = await runCli([
      ...baseMissing, '--apply', '--confirm-preview-digest', JSON.parse(dryMissing.stdout).preview_digest,
      '--audit-dir', auditDir
    ]);
    expect(missingRes.code).toBe(1);
    expect(JSON.parse(missingRes.stderr)).toEqual({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', ok: false });

    // 2. Dry-run redacts unexpected filenames while keeping leak canary active!
    const leakyLeaf = '192.168.1.42-token=ghp_1234567890abcdef1234-terra.local.tmp';
    fs.writeFileSync(path.join(archives, leakyLeaf), 'stray', { mode: 0o600 });
    const dryLeaky = await runCli([
      '--archive-destinations-file', destFile, '--restore-staging-dir', restore,
      '--export-staging-dir', cancelExp, '--schedule-state-dir', cancelSched, '--keep-last', '1'
    ]);
    expect(dryLeaky.code).toBe(0);
    expect(dryLeaky.stdout).not.toContain('192.168.1.42');
    expect(JSON.parse(dryLeaky.stdout).scopes[0].unverified_entries[0].leaf).toBe('<REDACTED_LEAF>');
    fs.unlinkSync(path.join(archives, leakyLeaf));
    expect(hasSensitiveLeak('{"x":"10.0.0.5"}', [])).toBe(true);
    expect(() => assertNoSensitiveLeak('{"x":"fe80::1%eth0"}', [])).toThrow();
    expect(() => assertNoSensitiveLeak('{"x":"::1"}', [])).toThrow();
    expect(() => assertNoSensitiveLeak('{"x":"Digest username=\\"admin\\""}', [])).toThrow();
    expect(() => assertNoSensitiveLeak(`{"x":"${archives}"}`, [archives])).toThrow();
    expect(() => assertNoSensitiveLeak(JSON.stringify({
      ts: '2026-01-15T00:00:00.000Z', id: ID1, digest: 'a'.repeat(64), scope_id: 'dest:nas-primary'
    }), [])).not.toThrow();
    expect(buildValidatedAuditReference({ apply_id: 'not-a-uuid', status: 'applied', audit_persisted: true })).toBeNull();
    expect(buildValidatedAuditReference({ apply_id: ID1, status: 'bad', audit_persisted: true })).toBeNull();

    // 3. Post-apply stdout leak canary reports BACKUP_RETENTION_APPLY_UNAVAILABLE + validated audit_reference ONLY (#14)!
    const baseReal = [
      '--archive-destinations-file', destFile, '--restore-staging-dir', restore,
      '--export-staging-dir', cancelExp, '--schedule-state-dir', cancelSched, '--keep-last', '1'
    ];
    const dryReal = await runCli(baseReal);
    const digestReal = JSON.parse(dryReal.stdout).preview_digest;

    const postLeak = await runCli(
      [...baseReal, '--apply', '--confirm-preview-digest', digestReal, '--audit-dir', auditDir],
      () => Date.parse(NOW),
      {
        executeRetentionApplyFn: async () => ({
          apply_id: ID1, status: 'applied', audit_persisted: true, leaked_path: archives
        })
      }
    );
    expect(postLeak.code).toBe(1);
    expect(postLeak.stdout).toBe('');
    expect(postLeak.stderr).not.toContain(root);
    expect(JSON.parse(postLeak.stderr)).toEqual({
      code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE',
      ok: false,
      audit_reference: { apply_id: ID1, status: 'applied', audit_persisted: true }
    });

    // 4. Stderr partial_apply leak canary falls back to static error + validated audit_reference ONLY (#15)!
    const partialLeak = await runCli(
      [...baseReal, '--apply', '--confirm-preview-digest', digestReal, '--audit-dir', auditDir],
      () => Date.parse(NOW),
      {
        executeRetentionApplyFn: async () => {
          throw Object.assign(new Error('partial'), {
            code: 'BACKUP_RETENTION_APPLY_PARTIAL',
            partialApply: {
              apply_id: ID2, status: 'partial_failure', audit_persisted: true,
              leaked_secret: 'token=ghp_1234567890abcdef1234', leaked_root: archives
            }
          });
        }
      }
    );
    expect(partialLeak.code).toBe(1);
    expect(partialLeak.stdout).toBe('');
    expect(partialLeak.stderr).not.toContain(root);
    expect(partialLeak.stderr).not.toContain('ghp_1234567890');
    expect(JSON.parse(partialLeak.stderr)).toEqual({
      code: 'BACKUP_RETENTION_APPLY_PARTIAL',
      ok: false,
      audit_reference: { apply_id: ID2, status: 'partial_failure', audit_persisted: true }
    });

    // 5. SIGINT before first mutation and SIGTERM between archive candidates cleanly abort and remove signal listeners!
    const procBefore = new EventEmitter();
    const resBefore = await runCli(
      [...baseReal, '--apply', '--confirm-preview-digest', digestReal, '--audit-dir', auditDir],
      () => Date.parse(NOW),
      {
        proc: procBefore,
        executeRetentionApplyFn: async opts => {
          procBefore.emit('SIGINT');
          return require('../lib/backup-retention-apply-orchestrator').executeRetentionApply(opts);
        }
      }
    );
    expect(resBefore.code).toBe(1);
    expect(JSON.parse(resBefore.stderr)).toEqual({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', ok: false });
    expect(procBefore.listenerCount('SIGINT')).toBe(0);
    expect(procBefore.listenerCount('SIGTERM')).toBe(0);
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID1}.zip`))).toBe(true);

    const procMid = new EventEmitter();
    const origUnlink = require('../lib/backup-retention-apply').unlinkPinnedArchivePoint;
    const resMid = await runCli(
      [...baseReal, '--apply', '--confirm-preview-digest', digestReal, '--audit-dir', auditDir],
      () => Date.parse(NOW),
      {
        proc: procMid,
        executeRetentionApplyFn: async opts => require('../lib/backup-retention-apply-orchestrator').executeRetentionApply({
          ...opts,
          unlinkArchiveFn: args => {
            const out = origUnlink(args);
            procMid.emit('SIGTERM');
            return out;
          }
        })
      }
    );
    expect(resMid.code).toBe(1);
    expect(procMid.listenerCount('SIGINT')).toBe(0);
    expect(procMid.listenerCount('SIGTERM')).toBe(0);
    const midErr = JSON.parse(resMid.stderr);
    expect(midErr.code).toBe('BACKUP_RETENTION_APPLY_PARTIAL');
    expect(midErr.partial_apply).toMatchObject({
      status: 'partial_failure', audit_persisted: true,
      totals: { deleted_points: 1, failed_points: 0 }
    });
    expect(resMid.stderr).not.toContain(root);
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID1}.zip`))).toBe(false);
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID2}.zip`))).toBe(true);
    expect(fs.existsSync(path.join(archives, `backup-delivery-${ID3}.zip`))).toBe(true);
  });

  test('enforces fail-closed flag parsing without echoing unrecognized tokens or host paths', async () => {
    const dest = dir('flags-dest');
    const restore = dir('flags-restore');
    const destFile = writeDestinationsFile('flags', [{ id: 'nas-primary', root: dest }]);
    const auditOk = path.join(root, 'flags-audit');
    const auditOverlap = path.join(path.dirname(destFile), 'nested-audit');
    const dig = 'a'.repeat(64);
    const cases = [
      [[], 'INVALID_ARGUMENT'],
      // Raw unchecked --archive-dest is rejected (#7)!
      [['--archive-dest', dest, '--keep-last', '1'], 'INVALID_ARGUMENT'],
      [['--destination-id', 'nas-primary', '--camera-dest', dest, '--keep-last', '1'], 'INVALID_ARGUMENT'],
      [['--camera-dest', dest, '--keep-last', '1'], 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED'],
      [['--mount-witness-file', destFile, '--archive-destinations-file', destFile, '--keep-last', '1'], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--apply=false'], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--dry-run=false'], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--apply', '--dry-run'], 'INVALID_ARGUMENT'],
      // Skip flags --no-export-staging and --no-schedule-state are rejected!
      [['--archive-destinations-file', destFile, '--restore-staging-dir', restore, '--no-export-staging', '--keep-last', '1'], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--restore-staging-dir', restore, '--no-schedule-state', '--keep-last', '1'], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--restore-staging-dir', restore,
        '--keep-last', '1', '--now', NOW, '--apply', '--confirm-preview-digest', dig, '--audit-dir', auditOk], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--apply', '--confirm-preview-digest', dig, '--audit-dir', auditOk], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--restore-staging-dir', restore, '--keep-last', '1', '--apply', '--confirm-preview-digest', dig, '--audit-dir', auditOk], 'INVALID_ARGUMENT'],
      [['--camera-dest', dest, '--mount-witness-file', destFile, '--keep-last', '1', '--apply', '--confirm-preview-digest', dig, '--audit-dir', auditOk], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--confirm-preview-digest', dig], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--apply'], 'BACKUP_RETENTION_CONFIRMATION_REQUIRED'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--apply', '--confirm-preview-digest', dig], 'BACKUP_RETENTION_AUDIT_UNAVAILABLE'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--secret-unknown-flag', 'token123'], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--pin', '-pSECRET_TOKEN_CANARY'], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--scrub-timeout-seconds', '0'], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--scrub-timeout-seconds', '99999'], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--python-bin', '/tmp/evil-python'], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', 'relative/path', '--keep-last', '1'], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--keep-last', '0'], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--now', 'not-iso'], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--apply', '--apply'], 'INVALID_ARGUMENT'],
      [['--archive-destinations-file', destFile, '--keep-last', '1', '--camera-dest'], 'INVALID_ARGUMENT'],
      [['--camera-dest', dest, '--mount-witness-file', destFile, '--keep-last', '1', '--audit-dir', path.join(dest, 'nested-audit')], 'INVALID_ARGUMENT'],
      [['--reconcile-interrupted'], 'INVALID_ARGUMENT'],
      [['--apply-id', ID1, '--archive-destinations-file', destFile, '--keep-last', '1'], 'INVALID_ARGUMENT'],
      [['positional'], 'INVALID_ARGUMENT']
    ];
    for (const [args, expectedCode] of cases) {
      const res = await runCli(args);
      expect(res.code).toBe(1);
      expect(res.stdout).toBe('');
      expect(JSON.parse(res.stderr)).toEqual({ code: expectedCode, ok: false });
      expect(res.stderr).not.toContain('secret-unknown-flag');
      expect(res.stderr).not.toContain('token123');
      expect(res.stderr).not.toContain('SECRET_TOKEN_CANARY');
      expect(res.stderr).not.toContain(root);
    }
    expect(() => parseApplyCliArgs([
      '--archive-destinations-file', destFile, '--keep-last', '1', '--older-than', '2025-01-01T00:00:00.000Z'
    ])).not.toThrow();
    expect(auditOverlap).toContain('nested-audit');

    // --reconcile-interrupted dry-run and --apply (#11): refuses live run lock and reconciles crashed intent!
    const recAudit = dir('reconcile-cli-audit');
    const recStore = createBackupRetentionAuditStore({ auditDir: recAudit });
    const runLock = recStore.acquireRunLock(ID1);
    await recStore.recordIntent({
      apply_id: ID1, started_at: NOW, preview_digest: dig, interface_kind: 'cli',
      policy: { keep_last: 1 }, totals: { scopes_applied: 1, deleted_points: 1 }, scopes: []
    });
    const recDry = await runCli(['--reconcile-interrupted', '--audit-dir', recAudit]);
    expect(recDry.code).toBe(0);
    expect(JSON.parse(recDry.stdout)).toMatchObject({ ok: true, dry_run: true, interrupted_count: 1 });
    // Live lock held -> fails closed with BACKUP_RETENTION_LOCK_HELD!
    const recLocked = await runCli(['--reconcile-interrupted', '--audit-dir', recAudit, '--apply']);
    expect(recLocked.code).toBe(1);
    expect(JSON.parse(recLocked.stderr)).toEqual({ code: 'BACKUP_RETENTION_LOCK_HELD', ok: false });
    // Simulate process crash (close fd WITHOUT unlinking lock file) -> reconciliation succeeds!
    runLock.close({ unlink: false });
    const recDone = await runCli(['--reconcile-interrupted', '--audit-dir', recAudit, '--apply-id', ID1, '--apply']);
    expect(recDone.code).toBe(0);
    expect(JSON.parse(recDone.stdout)).toMatchObject({
      ok: true, dry_run: false, reconciled_count: 1, remaining_in_progress: 0,
      reconciled: [expect.objectContaining({ apply_id: ID1, status: 'partial_failure', error_code: 'BACKUP_RETENTION_APPLY_INTERRUPTED' })]
    });
    expect(recStore.listInterrupted()).toEqual([]);

    // Pass 5 regressions:
    // (a) Redacts hardware device IDs (shellyplugus-...), unseparated 12-hex MACs, and serial numbers in reports + canary!
    const { redactDryRunReport, hasSensitiveLeak } = require('../tools/blue-whale/retention-apply');
    expect(hasSensitiveLeak('{"id":"shellyplugus-AABBCCDDEEFF"}', [])).toBe(true);
    expect(hasSensitiveLeak('{"id":"dest:AABBCCDDEEFF"}', [])).toBe(true);
    expect(hasSensitiveLeak('{"id":"SN:12345678"}', [])).toBe(true);
    expect(hasSensitiveLeak(`{"apply_id":"${ID1}","sha":"${'a'.repeat(64)}"}`, [])).toBe(false);
    const redactedDev = redactDryRunReport({
      scopes: [
        { category: 'application_archives', scope_id: 'dest:shellyplugus-AABBCCDDEEFF', destination_id: 'shellyplugus-AABBCCDDEEFF', destination_label: 'Plug' },
        { category: 'application_archives', scope_id: 'dest:AABBCCDDEEFF', destination_id: 'AABBCCDDEEFF', destination_label: 'MAC' },
        { category: 'application_archives', scope_id: 'dest:nas-serial-98765432', destination_id: 'nas-serial-98765432', destination_label: 'SN' }
      ]
    });
    const redJson = JSON.stringify(redactedDev);
    expect(redJson).not.toContain('shellyplugus-AABBCCDDEEFF');
    expect(redJson).not.toContain('AABBCCDDEEFF');
    expect(redJson).not.toContain('98765432');
    expect(hasSensitiveLeak(redJson, [])).toBe(false);

    // (b) SIGINT during --reconcile-interrupted --apply aborts inside beforeWrite without mutating ledger!
    await recStore.recordIntent({
      apply_id: ID2, started_at: NOW, preview_digest: dig, interface_kind: 'cli',
      policy: { keep_last: 1 }, totals: { scopes_applied: 0, deleted_points: 0 }, scopes: []
    });
    const fakeProc = {
      handlers: {},
      on(ev, fn) { this.handlers[ev] = fn; fn(); },
      off(ev) { delete this.handlers[ev]; }
    };
    let sigOut = '', sigErr = '';
    const sigCode = await runRetentionApplyCli({
      args: ['--reconcile-interrupted', '--audit-dir', recAudit, '--apply'],
      stdout: { write: s => { sigOut += s; } },
      stderr: { write: s => { sigErr += s; } },
      proc: fakeProc
    });
    expect(sigCode).toBe(1);
    expect(sigOut).toBe('');
    expect(JSON.parse(sigErr)).toEqual({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', ok: false });
    expect(recStore.listInterrupted().map(r => r.apply_id)).toEqual([ID2]);

    // (c) Pass 6: CLI forwards validated installation mode + timezone (flags or env) to orchestrator and rejects invalid values!
    const modeRestore = dir('mode-restore');
    const modeExport = dir('mode-export');
    const modeSched = dir('mode-sched');
    let capturedApplyOpts = null;
    const modeRes = await runRetentionApplyCli({
      args: [
        '--archive-destinations-file', destFile,
        '--restore-staging-dir', modeRestore,
        '--export-staging-dir', modeExport, '--schedule-state-dir', modeSched,
        '--audit-dir', recAudit,
        '--keep-last', '1',
        '--confirm-preview-digest', dig,
        '--installation-mode', 'legacy',
        '--installation-timezone', 'America/New_York',
        '--apply'
      ],
      stdout: { write() {} },
      stderr: { write() {} },
      executeRetentionApplyFn: async opts => {
        capturedApplyOpts = opts;
        return { contract_version: 1, apply_id: ID1, status: 'noop', audit_persisted: true, scopes: [] };
      }
    });
    expect(modeRes).toBe(0);
    expect(capturedApplyOpts).toMatchObject({ authorityEnabled: false, installationTimezone: 'America/New_York' });

    const envModeRes = await runRetentionApplyCli({
      args: [
        '--archive-destinations-file', destFile,
        '--restore-staging-dir', modeRestore,
        '--export-staging-dir', modeExport, '--schedule-state-dir', modeSched,
        '--audit-dir', recAudit,
        '--keep-last', '1',
        '--confirm-preview-digest', dig,
        '--apply'
      ],
      env: { EVERGREEN_CUTOVER: '0', TZ: 'Europe/Berlin' },
      stdout: { write() {} },
      stderr: { write() {} },
      executeRetentionApplyFn: async opts => {
        capturedApplyOpts = opts;
        return { contract_version: 1, apply_id: ID1, status: 'noop', audit_persisted: true, scopes: [] };
      }
    });
    expect(envModeRes).toBe(0);
    expect(capturedApplyOpts).toMatchObject({ authorityEnabled: false, installationTimezone: 'Europe/Berlin' });

    let badTzErr = '';
    expect(await runRetentionApplyCli({
      args: [
        '--archive-destinations-file', destFile,
        '--restore-staging-dir', modeRestore,
        '--export-staging-dir', modeExport, '--schedule-state-dir', modeSched,
        '--audit-dir', recAudit,
        '--keep-last', '1',
        '--confirm-preview-digest', dig,
        '--installation-timezone', 'Not/A_Real_Zone',
        '--apply'
      ],
      stdout: { write() {} },
      stderr: { write: s => { badTzErr += s; } }
    })).toBe(1);
    expect(JSON.parse(badTzErr)).toEqual({ code: 'INVALID_ARGUMENT', ok: false });

    // (d) Pass 9 & Pass 10 Findings 7 & 11: CLI --recover-archive-quarantine dry-run, contention/pin guards,
    //     audited --apply, and multi-destination sanitized partial_apply on stderr!
    const qCliDry = await runCli(['--recover-archive-quarantine', '--archive-destinations-file', destFile]);
    expect(qCliDry.code).toBe(0);
    expect(JSON.parse(qCliDry.stdout)).toMatchObject({
      ok: true, dry_run: true, recover_archive_quarantine: true,
      destinations: [expect.objectContaining({ state: 'clean' })]
    });

    // Missing contention roots on --recover-archive-quarantine --apply -> INVALID_ARGUMENT!
    const qMissingFence = await runCli([
      '--recover-archive-quarantine', '--archive-destinations-file', destFile,
      '--audit-dir', recAudit, '--apply'
    ]);
    expect(qMissingFence.code).toBe(1);
    expect(JSON.parse(qMissingFence.stderr)).toEqual({ code: 'INVALID_ARGUMENT', ok: false });

    // Multi-destination quarantine recovery: dest A recovers, dest B has corrupt survivor -> BACKUP_RETENTION_APPLY_PARTIAL
    // with audited, sanitized partial_apply on stderr (zero host paths leaked)!
    const { openApplyDestinationRoot, unlinkPinnedArchivePoint } = require('../lib/backup-retention-apply');
    const mkSubDir = name => {
      const p = path.join(root, name);
      fs.mkdirSync(p, { mode: 0o700 });
      fs.chmodSync(p, 0o700);
      return p;
    };
    const qMultiDirA = mkSubDir('q-multi-a');
    const qMultiDirB = mkSubDir('q-multi-b');
    const qMultiAud = mkSubDir('q-multi-aud');
    const qMultiCfg = writeDestinationsFile('q-multi', [
      { id: 'q-a', label: 'Secret Multi A', root: qMultiDirA },
      { id: 'q-b', label: 'Secret Multi B', root: qMultiDirB }
    ]);
    const qIdA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const qIdB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const qSurvA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const qShaA = '1'.repeat(64);
    writeArchive(qMultiDirA, qSurvA, 'multi-surv-a', '2026-01-10T00:00:00.000Z', { destId: 'q-a' });
    const { renameAt2NoReplaceSync } = require('../lib/backup-retention-fences');
    const makeQuarantined = (dirPath, destId, ptId, sha) => {
      const rPath = path.join(dirPath, `backup-delivery-${ptId}.receipt.json`);
      fs.writeFileSync(rPath, '{"q":1}', { mode: 0o600 });
      fs.writeFileSync(path.join(dirPath, `backup-delivery-${ptId}.zip`), 'zip', { mode: 0o600 });
      const openD = () => {
        const fd = fs.openSync(dirPath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
        return { fd, close() { try { fs.closeSync(fd); } catch (_) { /* ok */ } } };
      };
      const sess = openApplyDestinationRoot({ destination: { id: destId, root: dirPath }, openDestination: openD });
      let rnCalls = 0;
      const failUnlink = new Proxy(fs, {
        get(target, key) {
          if (key === 'unlinkSync') {
            return p => {
              if (String(p).includes('/proc/self/fd/')) throw Object.assign(new Error('eio'), { code: 'EIO' });
              return target.unlinkSync(p);
            };
          }
          return target[key];
        }
      });
      try {
        expect(() => unlinkPinnedArchivePoint({
          fs: failUnlink, session: sess, rootDev: sess.dev,
          point: { point_id: ptId, sha256: sha, timestamp_ms: Date.parse('2026-01-01T00:00:00.000Z'), source_kind: 'delivery', archive_prefix: 'backup-delivery' },
          uid: process.getuid(),
          renameNoReplaceFn: opts => {
            rnCalls++;
            if (rnCalls > 1) throw Object.assign(new Error('eio'), { code: 'EIO' });
            return renameAt2NoReplaceSync(opts);
          }
        })).toThrow();
      } finally { sess.close(); }
    };
    makeQuarantined(qMultiDirA, 'q-a', qIdA, qShaA);
    // Dest B has NO surviving archive -> fails closed 409 after dest A succeeds!
    makeQuarantined(qMultiDirB, 'q-b', qIdB, '2'.repeat(64));

    // Caller --pin with SHA-256 blocks recovery of q-a (zero deletions)!
    const qPinBlock = await runCli([
      '--recover-archive-quarantine', '--archive-destinations-file', qMultiCfg,
      '--destination-id', 'q-a',
      '--restore-staging-dir', modeRestore, '--export-staging-dir', modeExport, '--schedule-state-dir', modeSched,
      '--audit-dir', qMultiAud, '--pin', qShaA, '--apply'
    ]);
    expect(qPinBlock.code).toBe(1);
    expect(JSON.parse(qPinBlock.stderr)).toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', ok: false });

    // Multi-destination apply where q-b has NO survivor -> Phase 1 fails closed 409 BEFORE deleting q-a!
    const qBlocked = await runCli([
      '--recover-archive-quarantine', '--archive-destinations-file', qMultiCfg,
      '--restore-staging-dir', modeRestore, '--export-staging-dir', modeExport, '--schedule-state-dir', modeSched,
      '--audit-dir', qMultiAud, '--apply'
    ]);
    expect(qBlocked.code).toBe(1);
    expect(qBlocked.stderr).not.toContain(qMultiDirA);
    expect(qBlocked.stderr).not.toContain(qMultiDirB);
    expect(qBlocked.stderr).not.toContain('Secret Multi');
    expect(JSON.parse(qBlocked.stderr)).toEqual({ ok: false, code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED' });
    // Destination A remained completely untouched!
    expect(fs.existsSync(path.join(qMultiDirA, `backup-delivery-${qIdA}.zip`))).toBe(true);

    // Recovering q-a individually succeeds cleanly and persists audit!
    const qSingleOk = await runCli([
      '--recover-archive-quarantine', '--archive-destinations-file', qMultiCfg,
      '--destination-id', 'q-a',
      '--restore-staging-dir', modeRestore, '--export-staging-dir', modeExport, '--schedule-state-dir', modeSched,
      '--audit-dir', qMultiAud, '--apply'
    ]);
    expect(qSingleOk.code).toBe(0);
    expect(JSON.parse(qSingleOk.stdout)).toMatchObject({
      ok: true, dry_run: false, recover_archive_quarantine: true, audit_persisted: true,
      destinations: [expect.objectContaining({ state: 'recovered' })]
    });

    // Camera recovery audit-persistence failure & unknown-child-exit regressions (Findings 4 & 5)!
    const { runCameraRetiringRecoveryCli } = require('../tools/blue-whale/retention-apply');
    const camFaultDest = mkSubDir('cam-fault-dest');
    const camFaultAud = mkSubDir('cam-fault-aud');
    const camFaultScratch = mkSubDir('cam-fault-scratch');
    const camFaultWit = writeCameraMountWitnessSync(camFaultDest, path.join(mkSubDir('cam-fault-wit'), 'w.json'));
    const fakeRunId = 'f'.repeat(32);
    const fakeSha = 'e'.repeat(64);
    const baseCamRecOpts = {
      apply: true, cameraDestination: camFaultDest, mountWitnessFile: camFaultWit,
      cameraScratchDirs: [camFaultScratch], scheduleStateDir: modeSched, auditDir: camFaultAud,
      pythonBin: '/usr/bin/python3', scrubTimeoutSeconds: 60, pins: [], anchors: []
    };
    const realFaultStore = createBackupRetentionAuditStore({ auditDir: camFaultAud });

    // Finding 4: audit recordOutcome failure AFTER child succeeded preserves completed deleted_points & reclaimed_bytes!
    let auditFailErr;
    try {
      await runCameraRetiringRecoveryCli({
        options: baseCamRecOpts, now: () => Date.parse(NOW), repoRoot: REPO_ROOT, signal: null,
        ioOpts: { fs, effectiveUid: () => process.getuid() },
        invokeCameraFn: async ({ schedule }) => (
          schedule.prune.apply
            ? { parsed: { ok: true, dry_run: false, recover_retiring: true, retiring_points: [fakeRunId], surviving_points_verified: 2, reclaimed_bytes: 777, preserved_shared_links: 1, recovered_points: [{ run_id: fakeRunId, reclaimed_bytes: 777, preserved_shared_links: 1 }] } }
            : { parsed: { ok: true, dry_run: true, recover_retiring: true, retiring_points: [fakeRunId], retiring_manifest_sha256: fakeSha, recovered_points: [], reclaimed_bytes: 0, preserved_shared_links: 0 } }
        ),
        createAuditStoreFn: () => ({
          acquireRunLock: id => realFaultStore.acquireRunLock(id),
          recordIntent: (r, o) => realFaultStore.recordIntent(r, o),
          recordOutcome: async () => { throw Object.assign(new Error('audit fail'), { code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE' }); }
        })
      });
    } catch (e) { auditFailErr = e; }
    expect(auditFailErr).toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', auditPersisted: false });
    expect(auditFailErr.partialApply).toMatchObject({
      status: 'applied', audit_persisted: false,
      totals: expect.objectContaining({ deleted_points: 1, failed_points: 0, reclaimed_bytes: 777 })
    });

    // Finding 5: child killed without final JSON retains in_progress checkpoint and returns partialApply with mutation_uncertain!
    const camKillAud = mkSubDir('cam-kill-aud');
    let killErr;
    try {
      await runCameraRetiringRecoveryCli({
        options: { ...baseCamRecOpts, auditDir: camKillAud }, now: () => Date.parse(NOW), repoRoot: REPO_ROOT, signal: null,
        ioOpts: { fs, effectiveUid: () => process.getuid() },
        invokeCameraFn: async ({ schedule }) => {
          if (!schedule.prune.apply) {
            return { parsed: { ok: true, dry_run: true, recover_retiring: true, retiring_points: [fakeRunId], retiring_manifest_sha256: fakeSha, recovered_points: [], reclaimed_bytes: 0, preserved_shared_links: 0 } };
          }
          throw Object.assign(new Error('killed'), { code: 'BACKUP_SCHEDULE_CAMERA_FAILED', rawStdout: '' });
        }
      });
    } catch (e) { killErr = e; }
    expect(killErr.code).toBe('BACKUP_RETENTION_APPLY_PARTIAL');
    expect(killErr.partialApply).toMatchObject({ status: 'partial_failure', audit_persisted: false });
    expect(killErr.partialApply.scopes[0].failed_points[0]).toMatchObject({ point_id: fakeRunId, mutation_uncertain: true });
    // Durable in_progress checkpoint with pending_point was retained in audit ledger for reconciliation!
    const retained = createBackupRetentionAuditStore({ auditDir: camKillAud }).listInterrupted();
    expect(retained).toHaveLength(1);
    expect(retained[0].scopes[0].pending_point).toMatchObject({ point_id: fakeRunId });

    // CLI --recover-camera-retiring dry-run and audited --apply persist durable audit records!
    const camRecSrc = mkSubDir('cam-rec-src');
    const camRecDest = mkSubDir('cam-rec-dest');
    const camRecScratch = mkSubDir('cam-rec-scratch');
    const camRecAud = mkSubDir('cam-rec-aud');
    const camRecWitDir = mkSubDir('cam-rec-wit');
    const camRecWit = writeCameraMountWitnessSync(camRecDest, path.join(camRecWitDir, 'witness.json'));
    const frameDir = path.join(camRecSrc, '2025', '01', '01');
    fs.mkdirSync(frameDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(frameDir, 'cam_20250101000000.jpg'), 'cam-data-1', { mode: 0o600 });
    const runPyBackup = () => JSON.parse(execFileSync('/usr/bin/python3', [
      '-m', 'raw_camera_backup', 'backup', '--source-dir', camRecSrc, '--dest', camRecDest,
      '--min-free-bytes', '0', '--min-free-inodes', '0'
    ], { cwd: REPO_ROOT, encoding: 'utf8' })).receipt.run_id;
    const camP1 = runPyBackup();
    fs.writeFileSync(path.join(frameDir, 'cam_20250101000100.jpg'), 'cam-data-2', { mode: 0o600 });
    const camP2 = runPyBackup();
    // Stage an interrupted retiring camera point (prepared empty quarantine dir + retiring point)
    const camPt1 = path.join(camRecDest, `point-${camP1}`);
    const camRc1 = path.join(camRecDest, `receipt-${camP1}.json`);
    const pt1St = fs.statSync(camPt1);
    const rc1St = fs.statSync(camRc1);
    const rc1Obj = JSON.parse(fs.readFileSync(camRc1, 'utf8'));
    const allowed = [];
    const identities = {};
    const walkCam = (cur, relBase) => {
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
        const full = path.join(cur, ent.name);
        allowed.push(rel);
        identities[rel] = { ino: fs.statSync(full).ino, is_dir: ent.isDirectory() };
        if (ent.isDirectory()) walkCam(full, rel);
      }
    };
    walkCam(camPt1, '');
    fs.renameSync(camPt1, path.join(camRecDest, `retiring-point-${camP1}`));
    fs.writeFileSync(path.join(camRecDest, '.c15-prune-journal.json'), JSON.stringify({
      version: 1, run_id: camP1, manifest_sha256: rc1Obj.manifest_sha256,
      point_ino: pt1St.ino, receipt_ino: rc1St.ino, phase: 'retiring',
      allowed_paths: allowed.sort(), entry_identities: identities
    }), { mode: 0o600 });

    const camDry = await runCli([
      '--recover-camera-retiring', '--camera-dest', camRecDest, '--mount-witness-file', camRecWit
    ]);
    expect(camDry.code).toBe(0);
    expect(JSON.parse(camDry.stdout)).toMatchObject({
      ok: true, dry_run: true, recover_camera_retiring: true, retiring_points: [camP1]
    });

    // Latest verified scheduled camera run in schedule-journal MUST protect retiring point even when a newer manual point exists!
    const protNow = Date.parse('2026-01-12T00:00:00.000Z');
    const protSched = mkSubDir('cam-rec-prot-sched');
    const pj = createBackupScheduleJournal({ stateDir: protSched, nowFn: () => protNow });
    pj.load();
    pj.beginCycle({ cycleId: ID1, attemptId: ID2, scheduleDay: '2026-01-05', trigger: 'scheduled', startedAt: protNow - 1000 });
    const pt1 = {
      status: 'verified', phase: 'verified', attemptId: ID2, destinationId: 'nas-primary',
      archiveLeaf: `scheduled-backup-${ID2}.zip`, archiveTempLeaf: null,
      receiptLeaf: `scheduled-backup-${ID2}.receipt.json`, sha256: hash('prot-sched'), bytes: 16,
      generatedAt: '2026-01-05T00:00:00.000Z', sensorSnapshotTime: '2026-01-05T00:00:00.000Z',
      verifiedAt: '2026-01-05T00:00:00.000Z', riskCondition: 'same-filesystem', independence: 'unverified', errorCode: null
    };
    const pt2 = {
      status: 'verified', runId: camP1, mode: 'full', files: 1, bytes: 10,
      transferredFiles: 1, transferredBytes: 10, reusedFiles: 0, manifestSha256: rc1Obj.manifest_sha256,
      inventoryIso: '2026-01-05T00:00:00.000Z', publishedSeq: 1, errorCode: null
    };
    pj.updateActiveCycle({ phase: 'committing', updatedAt: protNow - 500, track1: pt1, track2: pt2 });
    pj.completeCycleVerified({
      cutoff: '2026-01-05T00:00:00.000Z', track1Cutoff: '2026-01-05T00:00:00.000Z',
      track2Cutoff: '2026-01-05T00:00:00.000Z', trackSkewSeconds: 0, completedAt: protNow, track1: pt1, track2: pt2
    });
    const protAud = mkSubDir('cam-rec-prot-aud');
    const camProtBlocked = await runCli([
      '--recover-camera-retiring', '--camera-dest', camRecDest, '--mount-witness-file', camRecWit,
      '--camera-scratch-dir', camRecScratch, '--schedule-state-dir', protSched,
      '--audit-dir', protAud, '--apply'
    ]);
    expect(camProtBlocked.code).toBe(1);
    expect(JSON.parse(camProtBlocked.stderr).code).toBe('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
    expect(fs.existsSync(path.join(camRecDest, `retiring-point-${camP1}`))).toBe(true);

    const camApply = await runCli([
      '--recover-camera-retiring', '--camera-dest', camRecDest, '--mount-witness-file', camRecWit,
      '--camera-scratch-dir', camRecScratch, '--schedule-state-dir', modeSched,
      '--audit-dir', camRecAud, '--apply'
    ]);
    expect(camApply.code).toBe(0);
    expect(camApply.stdout).not.toContain(camRecDest);
    const camParsed = JSON.parse(camApply.stdout);
    expect(camParsed).toMatchObject({
      ok: true, dry_run: false, recover_camera_retiring: true, audit_persisted: true,
      surviving_points_verified: 1
    });
    expect(fs.existsSync(path.join(camRecDest, `retiring-point-${camP1}`))).toBe(false);
    expect(fs.existsSync(path.join(camRecDest, `point-${camP2}`))).toBe(true);
    const camAuditRecords = createBackupRetentionAuditStore({ auditDir: camRecAud }).readRecords();
    expect(camAuditRecords).toHaveLength(1);
    expect(camAuditRecords[0]).toMatchObject({
      apply_id: camParsed.apply_id, status: 'applied',
      totals: expect.objectContaining({ deleted_points: 1, surviving_verified: 1 })
    });

    // Camera recovery revalidates schedule fence placement before destructive apply AND preserves completed recovered_points on post-output cancellation!
    const swapSched = mkSubDir('cam-swap-sched');
    const swapSchedMoved = path.join(root, 'cam-swap-sched-moved');
    const swapAud = mkSubDir('cam-swap-aud');
    let swapCalls = 0;
    const camRecSwapOpts = {
      apply: true, cameraDestination: camRecDest, mountWitnessFile: camRecWit,
      cameraScratchDirs: [camRecScratch], pins: [], anchors: [],
      pythonBin: '/usr/bin/python3', scrubTimeoutSeconds: 60
    };
    await expect(runCameraRetiringRecoveryCli({
      options: { ...camRecSwapOpts, scheduleStateDir: swapSched, auditDir: swapAud },
      now: Date.now, repoRoot: path.resolve(__dirname, '..'), signal: null, ioOpts: { fs },
      invokeCameraFn: async ({ schedule }) => {
        swapCalls++;
        if (!schedule.prune.apply) {
          fs.renameSync(swapSched, swapSchedMoved);
          fs.mkdirSync(swapSched, { mode: 0o700 });
          return { parsed: { ok: true, dry_run: true, recover_retiring: true, retiring_points: [camP1], retiring_manifest_sha256: rc1Obj.manifest_sha256, recovered_points: [], reclaimed_bytes: 0, preserved_shared_links: 0 } };
        }
        throw new Error('destructive apply must not launch after schedule dir swap');
      }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED' });
    expect(swapCalls).toBe(1);

    const cancelAud = mkSubDir('cam-post-out-cancel-aud');
    let cancelErr = null;
    try {
      await runCameraRetiringRecoveryCli({
        options: { ...camRecSwapOpts, scheduleStateDir: modeSched, auditDir: cancelAud },
        now: Date.now, repoRoot: path.resolve(__dirname, '..'), signal: null, ioOpts: { fs },
        invokeCameraFn: async ({ schedule }) => {
          if (!schedule.prune.apply) {
            return { parsed: { ok: true, dry_run: true, recover_retiring: true, retiring_points: [camP1], retiring_manifest_sha256: rc1Obj.manifest_sha256, recovered_points: [], reclaimed_bytes: 0, preserved_shared_links: 0 } };
          }
          throw Object.assign(new Error('killed after stdout'), {
            code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE',
            rawStdout: JSON.stringify({
              ok: true, dry_run: false, recover_retiring: true, retiring_points: [camP1],
              surviving_points_verified: 1, reclaimed_bytes: 2048, preserved_shared_links: 0,
              recovered_points: [{ run_id: camP1, reclaimed_bytes: 2048, preserved_shared_links: 0 }]
            })
          });
        }
      });
    } catch (err) { cancelErr = err; }
    expect(cancelErr).toMatchObject({ code: 'BACKUP_RETENTION_APPLY_PARTIAL' });
    expect(cancelErr.partialApply).toMatchObject({
      status: 'partial_failure',
      totals: expect.objectContaining({ deleted_points: 1, reclaimed_bytes: 2048, surviving_verified: 1 }),
      scopes: [expect.objectContaining({
        deleted_points: [expect.objectContaining({ point_id: camP1, reclaimed_bytes: 2048 })]
      })]
    });
    const cancelRecords = createBackupRetentionAuditStore({ auditDir: cancelAud }).readRecords();
    expect(cancelRecords[0].totals.deleted_points).toBe(1);
    expect(cancelRecords[0].scopes[0].deleted_points[0].point_id).toBe(camP1);

    // Normal --apply forwards injected fs and effectiveUid to executeRetentionApplyFn!
    const diDir = mkSubDir('di-apply-dest');
    const diRest = mkSubDir('di-apply-rest');
    const diSched = mkSubDir('di-apply-sched');
    const diExport = mkSubDir('di-apply-export');
    const diAud = mkSubDir('di-apply-aud');
    const diId1 = '11111111-1111-4111-8111-111111111111';
    const diId2 = '22222222-2222-4222-8222-222222222222';
    writeArchive(diDir, diId1, 'di-old', '2026-01-01T00:00:00.000Z', { destId: 'di-a' });
    writeArchive(diDir, diId2, 'di-new', '2026-01-10T00:00:00.000Z', { destId: 'di-a' });
    const diCfg = writeDestinationsFile('di-apply', [{ id: 'di-a', label: 'DI A', root: diDir }]);
    const diDry = await runCli([
      '--archive-destinations-file', diCfg, '--restore-staging-dir', diRest,
      '--schedule-state-dir', diSched, '--export-staging-dir', diExport, '--keep-last', '1'
    ]);
    expect(diDry.code).toBe(0);
    const diDigest = JSON.parse(diDry.stdout).preview_digest;
    const customFs = new Proxy(fs, {});
    const customUid = () => process.getuid();
    let capturedApplyArgs = null;
    const diRc = await runRetentionApplyCli({
      args: [
        '--archive-destinations-file', diCfg, '--restore-staging-dir', diRest,
        '--schedule-state-dir', diSched, '--export-staging-dir', diExport, '--keep-last', '1',
        '--apply', '--confirm-preview-digest', diDigest, '--audit-dir', diAud
      ],
      fs: customFs, effectiveUid: customUid,
      stdout: { write() {} }, stderr: { write() {} },
      executeRetentionApplyFn: async callArgs => {
        capturedApplyArgs = callArgs;
        return {
          contract_version: 1, apply_id: diId1, read_only: false, automatic_deletion_enabled: false,
          status: 'noop', preview_digest: diDigest, audit_persisted: true,
          started_at: '2026-01-10T00:00:00.000Z', completed_at: '2026-01-10T00:00:01.000Z',
          policy: { keep_last: 1 }, totals: { scopes_applied: 0, deleted_points: 0, preserved_points: 0, failed_points: 0, reclaimed_bytes: 0, surviving_verified: 1, preserved_shared_links: 0 },
          scopes: []
        };
      }
    });
    expect(diRc).toBe(0);
    expect(capturedApplyArgs.fs).toBe(customFs);
    expect(capturedApplyArgs.effectiveUid).toBe(customUid);
  });
});
