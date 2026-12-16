'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseSensorCliArgs, runSensorRetentionPreviewCli } = require('../tools/blue-whale/sensor-retention-preview');
const {
  createSensorRetentionFixture,
  exportVerifiedProofArchive,
  snapshotDirectoryHashes
} = require('./helpers/sensor-retention-preview-fixture');

const NOW = '2026-01-01T00:00:00.000Z';
const CUTOFF = '2025-06-01T00:00:00.000Z';

function restorePermissions(target) {
  if (!fs.existsSync(target)) return;
  const stat = fs.lstatSync(target);
  if (stat.isDirectory()) {
    fs.chmodSync(target, 0o700);
    for (const name of fs.readdirSync(target)) restorePermissions(path.join(target, name));
  } else if (stat.isFile()) {
    fs.chmodSync(target, 0o600);
  }
}

async function runCli(args, now = () => Date.parse(NOW)) {
  let stdout = '';
  let stderr = '';
  const code = await runSensorRetentionPreviewCli({
    args,
    now,
    stdout: { write: value => { stdout += value; } },
    stderr: { write: value => { stderr += value; } }
  });
  return { code, stdout, stderr };
}

describe('BW-C16-a sensor retention preview CLI', () => {
  let fixture;
  beforeEach(() => { fixture = createSensorRetentionFixture({ walMode: false }); });
  afterEach(() => {
    restorePermissions(fixture.root);
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });

  test('parser accepts repeated flags, pin-series, terrarium filters, and policy bounds', () => {
    const parsed = parseSensorCliArgs([
      '--db', fixture.dbPath,
      '--archive-dest', fixture.destDir,
      '--terrarium', 'paludarium-north',
      '--registry-file', fixture.registryFile,
      '--restore-staging-dir', fixture.restoreDir,
      '--pin-series', 'paludarium-north:canopy-temp',
      '--active-anchor', 'anchor-1',
      '--keep-days', '180',
      '--protected-tail-hours', '48',
      '--protected-tail-events', '2',
      '--now', NOW
    ]);
    expect(parsed).toMatchObject({
      dbPath: fixture.dbPath,
      archiveDestinations: [fixture.destDir],
      terrariums: ['paludarium-north'],
      registryFile: fixture.registryFile,
      restoreStagingDir: fixture.restoreDir,
      pinnedSeries: [{ terrarium_id: 'paludarium-north', label: 'canopy-temp' }],
      anchors: ['anchor-1'],
      policy: { keep_days: 180, protected_tail_hours: 48, protected_tail_events: 2 },
      now: NOW
    });
  });

  test('runs deterministically on read-only 0500/0400 trees, subprocess matches, and mutates zero DB bytes', async () => {
    await exportVerifiedProofArchive(fixture, { destinationId: 'dest-a', scheduled: true });
    const beforeHashes = snapshotDirectoryHashes(fixture.authorityDir);

    // Lock authority + destination + restore trees strictly read-only (0500 dirs / 0400 files)
    for (const dir of [fixture.authorityDir, fixture.destDir, fixture.restoreDir]) {
      for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        if (fs.lstatSync(file).isFile()) fs.chmodSync(file, 0o400);
      }
      fs.chmodSync(dir, 0o500);
    }

    const args = [
      '--db', fixture.dbPath,
      '--archive-dest', fixture.destDir,
      '--registry-file', fixture.registryFile,
      '--restore-staging-dir', fixture.restoreDir,
      '--older-than', CUTOFF,
      '--now', NOW
    ];
    const first = await runCli(args);
    const second = await runCli(args);
    expect(first.code).toBe(0);
    expect(first.stderr).toBe('');
    expect(first.stdout).toBe(second.stdout);

    const result = JSON.parse(first.stdout);
    expect(result).toMatchObject({
      read_only: true,
      apply_supported: false,
      automatic_deletion_enabled: false,
      restore_anchors_inspected: true,
      status: 'ok',
      totals: { terrariums_inspected: 2, candidate_events: 7 }
    });
    expect(JSON.stringify(result)).not.toContain(fixture.root);

    const subprocessOut = execFileSync(process.execPath, ['tools/blue-whale/sensor-retention-preview.js', ...args], {
      cwd: path.resolve(__dirname, '..'),
      encoding: 'utf8'
    });
    expect(subprocessOut).toBe(first.stdout);

    // Restore read permissions to hash authorityDir and prove zero DB mutation
    restorePermissions(fixture.authorityDir);
    expect(snapshotDirectoryHashes(fixture.authorityDir)).toEqual(beforeHashes);
  }, 15000);

  test('supports explicit terrarium filter, refuses unknown terrarium with and without registry, and fails closed on corrupt restore lock', async () => {
    await exportVerifiedProofArchive(fixture, { destinationId: 'dest-a', scheduled: true });

    // Valid single terrarium without --registry-file
    const single = await runCli([
      '--db', fixture.dbPath, '--archive-dest', fixture.destDir,
      '--terrarium', 'vivarium-west', '--older-than', CUTOFF, '--now', NOW
    ]);
    expect(single.code).toBe(0);
    const singleJson = JSON.parse(single.stdout);
    expect(singleJson.totals).toMatchObject({ terrariums_inspected: 1, candidate_events: 2 });
    expect(singleJson.restore_anchors_inspected).toBe(false);

    // Unknown explicit terrarium fails with BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM (both with and without --registry-file)
    for (const extra of [[], ['--registry-file', fixture.registryFile]]) {
      const unk = await runCli([
        '--db', fixture.dbPath, '--terrarium', 'ghost-tank', '--older-than', CUTOFF, '--now', NOW, ...extra
      ]);
      expect(unk).toEqual({
        code: 1, stdout: '', stderr: '{"code":"BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM","ok":false}\n'
      });
    }

    // Corrupt restore lock fails closed
    fs.writeFileSync(path.join(fixture.restoreDir, 'restore.lock'), '{bad', { mode: 0o600 });
    const corruptRestore = await runCli([
      '--db', fixture.dbPath, '--archive-dest', fixture.destDir,
      '--restore-staging-dir', fixture.restoreDir, '--older-than', CUTOFF, '--now', NOW
    ]);
    expect(corruptRestore.code).toBe(0);
    expect(JSON.parse(corruptRestore.stdout).fail_closed_reason).toBe('active_restore_state_unreadable');
  }, 15000);

  test.each(['--apply', '--delete', '--prune', '--force', '--vacuum', '--apply=true'])(
    'rejects destructive flag %s with APPLY_NOT_SUPPORTED', async flag => {
      const res = await runCli([flag]);
      expect(res).toEqual({ code: 1, stdout: '', stderr: '{"code":"APPLY_NOT_SUPPORTED","ok":false}\n' });
      expect(() => parseSensorCliArgs([flag])).toThrow(expect.objectContaining({ code: 'APPLY_NOT_SUPPORTED' }));
    }
  );

  test('rejects invalid CLI arguments, invalid clocks, and unexpected stdout errors without leaking paths', async () => {
    const cases = [
      [[], 'INVALID_ARGUMENT'],
      [['--db', 'relative.db', '--keep-days', '30'], 'INVALID_ARGUMENT'],
      [['--db', '/tmp/a/../b.db', '--keep-days', '30'], 'INVALID_ARGUMENT'],
      [['--db', fixture.dbPath, '--db', fixture.dbPath, '--keep-days', '30'], 'INVALID_ARGUMENT'],
      [['--db', fixture.dbPath, '--archive-dest', fixture.destDir, '--archive-dest', fixture.destDir, '--keep-days', '30'], 'INVALID_ARGUMENT'],
      [['--db', fixture.dbPath, '--pin-series', 'no-colon', '--keep-days', '30'], 'INVALID_ARGUMENT'],
      [['--db', fixture.dbPath, '--keep-days', '0'], 'INVALID_ARGUMENT'],
      [['--db', fixture.dbPath, '--keep-days', '30', '--now', 'not-iso'], 'INVALID_ARGUMENT'],
      [['--db', fixture.dbPath, '--unknown', '1'], 'INVALID_ARGUMENT'],
      [['--db', fixture.dbPath], 'BACKUP_SENSOR_RETENTION_INVALID_POLICY'],
      [['--db', fixture.dbPath, '--keep-days', '30', '--older-than', CUTOFF], 'BACKUP_SENSOR_RETENTION_INVALID_POLICY'],
      [['--db', fixture.dbPath, '--keep-days', '30', '--protected-tail-hours', '12'], 'BACKUP_SENSOR_RETENTION_INVALID_POLICY'],
      [['--db', fixture.dbPath, '--keep-days', '30', '--registry-file', path.join(fixture.root, 'missing.json')], 'BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE']
    ];
    for (const [args, expectedCode] of cases) {
      const res = await runCli(args);
      expect(res).toEqual({ code: 1, stdout: '', stderr: `${JSON.stringify({ code: expectedCode, ok: false })}\n` });
    }

    // Invalid clock & throwing stdout return safe error
    expect(await runCli(['--db', fixture.dbPath, '--keep-days', '30'], () => NaN))
      .toEqual({ code: 1, stdout: '', stderr: '{"code":"BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE","ok":false}\n' });
    let stderr = '';
    const code = await runSensorRetentionPreviewCli({
      args: ['--db', fixture.dbPath, '--keep-days', '30', '--now', NOW],
      stdout: { write: () => { throw new Error('/secret/path'); } },
      stderr: { write: chunk => { stderr += chunk; } }
    });
    expect(code).toBe(1);
    expect(stderr).toBe('{"code":"BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE","ok":false}\n');
  });
});
