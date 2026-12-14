'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { parseCliArgs, runRetentionPreviewCli } = require('../tools/blue-whale/retention-preview');

const NOW = '2026-01-01T00:00:00.000Z';
const MANUAL = '00000000-0000-4000-8000-000000000001';
const SCHEDULED = '00000000-0000-4000-8000-000000000002';
let root;
function dir(name) {
  const result = path.join(root, name);
  fs.mkdirSync(result, { mode: 0o700 });
  return result;
}
function write(file, contents) {
  fs.writeFileSync(file, contents, { mode: 0o600 });
}
function archivePoint(destination, id, scheduled) {
  const prefix = scheduled ? 'scheduled-backup' : 'backup-delivery';
  write(path.join(destination, `${prefix}-${id}.zip`), 'archive');
  write(path.join(destination, `${prefix}-${id}.receipt.json`), JSON.stringify({
    version: 1, attempt_id: id, destination: { id: 'archive-1' },
    source: { sha256: 'a'.repeat(64), bytes: 7, archive_version: 2 },
    verification: { outcome: 'verified', verified_at: scheduled ? '2025-02-01T00:00:00.000Z' : '2025-01-01T00:00:00.000Z' },
    ...(scheduled ? { kind: 'scheduled_backup_app_archive', cycle_id: MANUAL } : {})
  }));
}
function cameraPoints(destination) {
  const ids = ['1'.repeat(32), '2'.repeat(32)];
  ids.forEach((id, index) => {
    const point = path.join(destination, `point-${id}`);
    fs.mkdirSync(point, { mode: 0o700 });
    const inventory = index ? 1738368000000000000 : 1735689600000000000;
    const rel = '2025/01/01/terra_20250101000000.jpg';
    fs.mkdirSync(path.join(point, 'frames', '2025', '01', '01'), { recursive: true, mode: 0o700 });
    const manifest = JSON.stringify({ version: 1, run_id: id, inventory_ns: inventory,
      files: [{ path: rel, size: 19, mtime_ns: 1, sha256: crypto.createHash('sha256').update('shared camera frame').digest('hex') }] });
    write(path.join(point, 'expected.json'), manifest);
    const frame = path.join(point, 'frames', rel);
    if (index === 0) write(frame, 'shared camera frame');
    else fs.linkSync(path.join(destination, `point-${ids[0]}`, 'frames', rel), frame);
    write(path.join(destination, `receipt-${id}.json`), JSON.stringify({
      run_id: id, status: 'VERIFIED_AS_FOUND',
      manifest_sha256: crypto.createHash('sha256').update(manifest).digest('hex'),
      inventory_ns: inventory,
      published_ns: 1738368000000000000, published_seq: index + 1, files: 1, bytes: 19
    }));
  });
  return ids;
}
function run(args, now = () => Date.parse(NOW)) {
  let stdout = '', stderr = '';
  const code = runRetentionPreviewCli({ args, now, stdout: { write: value => { stdout += value; } },
    stderr: { write: value => { stderr += value; } } });
  return { code, stdout, stderr };
}
function restorePermissions(target) {
  const stat = fs.lstatSync(target);
  if (stat.isDirectory()) {
    fs.chmodSync(target, 0o700);
    fs.readdirSync(target).forEach(name => restorePermissions(path.join(target, name)));
  } else fs.chmodSync(target, 0o600);
}
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-cli-')); });
afterEach(() => { restorePermissions(root); fs.rmSync(root, { recursive: true, force: true }); });

test('parser accepts repeated anchors, pins, scratch paths and both policy forms', () => {
  const second = path.join(root, 'second');
  expect(parseCliArgs(['--archive-dest', root, '--archive-dest', second, '--camera-dest', root,
    '--restore-staging-dir', root, '--camera-scratch-dir', root, '--pin', 'one', '--pin', 'two',
    '--active-anchor', 'three', '--keep-last', '2', '--keep-days', '7', '--now', NOW]))
    .toMatchObject({ archiveDestinations: [root, second], cameraDestination: root, restoreStagingDir: root,
      cameraScratchDirs: [root], pins: ['one', 'two'], anchors: ['three'], policy: { keep_last: 2, keep_days: 7 }, now: NOW });
  expect(parseCliArgs(['--camera-dest', root, '--older-than', '2025-01-01T00:00:00.000Z']).policy)
    .toEqual({ older_than_iso: '2025-01-01T00:00:00.000Z' });
});

test('real manual and scheduled archives and hardlinked camera points work on read-only trees', () => {
  const archives = dir('archives'), camera = dir('camera'), restore = dir('restore'), scratch = dir('scratch');
  archivePoint(archives, MANUAL, false); archivePoint(archives, SCHEDULED, true);
  const ids = cameraPoints(camera);
  const paths = [archives, camera, restore, scratch, ...fs.readdirSync(camera)
    .filter(name => name.startsWith('point-')).map(name => path.join(camera, name))];
  paths.forEach(target => fs.chmodSync(target, 0o500));
  [archives, camera, ...paths.slice(4)].forEach(target => fs.readdirSync(target).forEach(name => {
    const file = path.join(target, name);
    if (fs.lstatSync(file).isFile()) fs.chmodSync(file, 0o400);
  }));
  const args = ['--archive-dest', archives, '--camera-dest', camera, '--keep-last', '1',
    '--keep-days', '30', '--pin', MANUAL, '--active-anchor', ids[0], '--now', NOW,
    '--restore-staging-dir', restore, '--camera-scratch-dir', scratch];
  const first = run(args), second = run(args);
  expect(first.code).toBe(0);
  expect(first.stderr).toBe('');
  expect(first.stdout).toBe(second.stdout);
  const result = JSON.parse(first.stdout);
  expect(result).toMatchObject({ read_only: true, apply_supported: false, automatic_deletion_enabled: false,
    totals: { verified_points: 4, scopes_fail_closed: 0 } });
  expect(result.preview_digest).toBe(JSON.parse(second.stdout).preview_digest);
  expect(result.scopes.map(scope => [scope.restore_anchors_inspected, scope.verification_mode]))
    .toEqual([[true, 'receipt_metadata_only'], [true, 'receipt_metadata_only']]);
  expect(result.scopes[0].protected_points.map(p => p.point_id)).toEqual(expect.arrayContaining([MANUAL, SCHEDULED]));
  expect(result.scopes[1].protected_points.map(p => p.point_id)).toEqual(expect.arrayContaining(ids));
  const subprocess = execFileSync(process.execPath, ['tools/blue-whale/retention-preview.js', ...args],
    { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
  expect(subprocess).toBe(first.stdout);
});

test('absent restore and scratch arguments disclose that neither scope inspected restore anchors', () => {
  const archives = dir('archives'), camera = dir('camera');
  const result = run(['--archive-dest', archives, '--camera-dest', camera, '--keep-last', '1', '--now', NOW]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).scopes.map(scope => [scope.restore_anchors_inspected, scope.verification_mode]))
    .toEqual([[false, 'receipt_metadata_only'], [false, 'receipt_metadata_only']]);
});

test('older-than works and corrupt restore state fails closed without replacing inventory corruption', () => {
  const archives = dir('archives'), restore = dir('restore');
  archivePoint(archives, MANUAL, false);
  write(path.join(restore, 'restore.lock'), '{broken');
  const args = ['--archive-dest', archives, '--older-than', '2025-12-01T00:00:00.000Z',
    '--restore-staging-dir', restore, '--now', NOW];
  const first = run(args);
  expect(first.code).toBe(0);
  expect(JSON.parse(first.stdout).scopes[0].fail_closed_reason).toBe('active_restore_state_unreadable');
  write(path.join(archives, '.retention-pins.json'), 'invalid');
  const second = run(args);
  expect(second.code).toBe(0);
  expect(JSON.parse(second.stdout).scopes[0].fail_closed_reason).toBe('pins_unreadable');
});

test('corrupt camera scratch state fails closed and preserves camera inventory corruption', () => {
  const camera = dir('camera'), scratch = dir('scratch');
  write(path.join(scratch, 'merge-journal.json'), '{bad');
  const args = ['--camera-dest', camera, '--camera-scratch-dir', scratch, '--keep-last', '1', '--now', NOW];
  const first = run(args);
  expect(first.code).toBe(0);
  expect(JSON.parse(first.stdout).scopes[0].fail_closed_reason).toBe('active_restore_state_unreadable');
  write(path.join(camera, 'unknown'), 'bad');
  const second = run(args);
  expect(second.code).toBe(0);
  expect(JSON.parse(second.stdout).scopes[0].fail_closed_reason).toBe('corrupt_inventory');
});

test('unexpected output failures and invalid injected clocks produce safe canonical errors', () => {
  let stderr = '';
  const code = runRetentionPreviewCli({ args: ['--camera-dest', root, '--keep-last', '1'], now: () => Date.parse(NOW),
    stdout: { write: () => { throw new Error('/secret'); } }, stderr: { write: chunk => { stderr += chunk; } } });
  expect(code).toBe(1);
  expect(stderr).toBe('{"code":"BACKUP_RETENTION_PREVIEW_UNAVAILABLE","ok":false}\n');
  expect(run(['--camera-dest', root, '--keep-last', '1'], () => NaN))
    .toEqual({ code: 1, stdout: '', stderr: '{"code":"BACKUP_RETENTION_PREVIEW_UNAVAILABLE","ok":false}\n' });
});

test.each(['--apply', '--delete', '--prune', '--force', '--apply=true'])('rejects destructive flag %s', flag => {
  const result = run([flag]);
  expect(result).toEqual({ code: 1, stdout: '', stderr: '{"code":"APPLY_NOT_SUPPORTED","ok":false}\n' });
  expect(() => parseCliArgs([flag])).toThrow(expect.objectContaining({ code: 'APPLY_NOT_SUPPORTED' }));
});

test.each([
  [[], 'INVALID_ARGUMENT'],
  [['--archive-dest', 'relative', '--keep-last', '1'], 'INVALID_ARGUMENT'],
  [['--archive-dest', '/tmp/a/../b', '--keep-last', '1'], 'INVALID_ARGUMENT'],
  [['--archive-dest', '/tmp', '--archive-dest', '/tmp', '--keep-last', '1'], 'INVALID_ARGUMENT'],
  [['--camera-dest', '/tmp', '--camera-dest', '/tmp', '--keep-last', '1'], 'INVALID_ARGUMENT'],
  [['--camera-dest'], 'INVALID_ARGUMENT'],
  [['--camera-dest', '--keep-last'], 'INVALID_ARGUMENT'],
  [['--camera-dest', '/tmp', '--keep-last', '0'], 'INVALID_ARGUMENT'],
  [['--camera-dest', '/tmp', '--keep-last', '1', '--now', 'bad'], 'INVALID_ARGUMENT'],
  [['--camera-dest', '/tmp', '--keep-last', '1', '--now', '1969-12-31T23:59:59.000Z'], 'INVALID_ARGUMENT'],
  [['--camera-dest', '/tmp', '--keep-last', '1', '--now', '2026-01-01'], 'INVALID_ARGUMENT'],
  [['--camera-dest', '/tmp', '--wat', 'x'], 'INVALID_ARGUMENT'],
  [['--camera-dest', '/tmp', '--keep-last', '1', '--pin', 'a', '--pin', 'a'], 'BACKUP_RETENTION_INVALID_INPUT'],
  [['--camera-dest', '/tmp'], 'BACKUP_RETENTION_INVALID_POLICY'],
  [['--camera-dest', '/tmp', '--keep-last', '1', '--keep-days', '1', '--older-than', '2025-01-01T00:00:00.000Z'],
    'BACKUP_RETENTION_INVALID_POLICY']
])('invalid CLI arguments return canonical JSON without details', (args, expected) => {
  expect(run(args)).toEqual({ code: 1, stdout: '', stderr: `${JSON.stringify({ code: expected, ok: false })}\n` });
});
