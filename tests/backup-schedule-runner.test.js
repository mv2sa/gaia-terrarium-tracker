'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { CATEGORY_IDS } = require('../lib/backup-v2-categories');
const runner = require('../lib/backup-schedule-runner');

const mkTempDir = prefix => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));

const attemptId = '12345678-1234-4234-8234-123456789abc';
const camera = { dest: '/camera', sourceMode: 'local', sourceDir: '/frames', registryFile: '/notes/terrariums.json',
  mountWitnessFile: null, minFreeBytes: null, minFreeInodes: null, maxAllocatedBytes: null,
  checkQuota: false, allowUnknownQuota: false };
const schedule = { scriptMode: 'module', pythonBin: '/usr/bin/python3', timezone: 'Etc/UTC',
  destinationId: 'main', appPhaseTimeoutSeconds: 60, cameraPhaseTimeoutSeconds: 60, camera };
const repoRoot = path.resolve(__dirname, '..');
const tagged = code => Object.assign(new Error(code), { code });
const status = { enabled: true, state: 'available', revision: 'revision',
  destinations: [{ id: 'main', state: 'available' }] };

test('minimal environment never passes application secrets', () => {
  process.env.BACKUP_SECRET = 'private';
  const local = runner.buildMinimalChildEnv({ timezone: 'UTC', sourceMode: 'local', tmpDir: '/tmp', homeDir: '/home' });
  expect(local).toEqual({ PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC', TMPDIR: '/tmp' });
  expect(runner.buildMinimalChildEnv({ sourceMode: 'ssh', homeDir: '/home' }).HOME).toBe('/home');
  expect(runner.buildMinimalChildEnv({ sourceMode: 'ssh', homeDir: '' }).HOME).toBeUndefined();
  delete process.env.BACKUP_SECRET;
});

test('module and camera argument forms retain capacity limits and separate local from ssh', () => {
  const statusArgs = runner.buildCameraStatusArgs({ schedule, repoRoot });
  expect(statusArgs.slice(0, 4)).toEqual(['-I', '-S', '-B', '-c']);
  expect(statusArgs[5]).toBe(repoRoot);
  expect(statusArgs.slice(-3)).toEqual(['status', '--dest', '/camera']);
  expect(() => runner.buildCameraStatusArgs({ schedule })).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_CONFIG_INVALID' }));
  expect(() => runner.buildCameraStatusArgs({ schedule, repoRoot: '/nonexistent-repo-without-camera-module' }))
    .toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_CAMERA_MODULE_MISSING' }));
  const local = runner.buildCameraBackupArgs({ schedule, repoRoot });
  expect(local).toEqual(expect.arrayContaining(['--source-dir', '/frames', '--registry-file']));
  expect(local).not.toContain('--batch');
  const sshCamera = { ...camera, sourceMode: 'ssh', sourceSsh: 'user@host', forcedCommand: true,
    identityFile: '/identity', knownHosts: '/known', hostKeyAlias: 'alias', port: 22, connectTimeout: 10,
    mountWitnessFile: '/witness', minFreeBytes: 1, minFreeInodes: 2, maxAllocatedBytes: 3,
    checkQuota: true, allowUnknownQuota: true };
  const ssh = runner.buildCameraBackupArgs({ schedule: { ...schedule, camera: sshCamera }, repoRoot });
  expect(ssh).toEqual(expect.arrayContaining(['--source-ssh', '--batch', '--forced-command', '--identity-file',
    '--known-hosts', '--host-key-alias', '--port', '--connect-timeout', '--mount-witness-file',
    '--min-free-bytes', '--min-free-inodes', '--max-allocated-bytes', '--check-quota', '--allow-unknown-quota']));
  expect(ssh).not.toContain('--registry-file');
  expect(runner.buildCameraBackupArgs({ schedule: { ...schedule, camera: { ...sshCamera, forcedCommand: false,
    remoteCommand: 'run' } }, repoRoot })).toEqual(expect.arrayContaining(['--remote-command', 'run']));
});

test('zipapp requires a canonical private regular file and optional matching hash', () => {
  const dir = mkTempDir('bw-runner-');
  try {
    const file = path.join(dir, 'backup.pyz');
    fs.writeFileSync(file, 'bundle', { mode: 0o600 });
    const hash = crypto.createHash('sha256').update('bundle').digest('hex');
    const zipped = { ...schedule, scriptMode: 'zipapp', zipappPath: file, zipappSha256: hash };
    expect(runner.buildCameraStatusArgs({ schedule: zipped })[3]).toBe(file);
    for (const zipappPath of [path.join(dir, 'missing'), dir]) {
      expect(() => runner.buildCameraStatusArgs({ schedule: { ...zipped, zipappPath } }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_ZIPAPP_INVALID' }));
    }
    fs.symlinkSync(file, path.join(dir, 'link'));
    expect(() => runner.buildCameraStatusArgs({ schedule: { ...zipped, zipappPath: path.join(dir, 'link') } }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_ZIPAPP_INVALID' }));
    expect(() => runner.buildCameraStatusArgs({ schedule: { ...zipped, zipappSha256: '0'.repeat(64) } }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_ZIPAPP_INVALID' }));
    fs.chmodSync(file, 0o622);
    expect(() => runner.buildCameraStatusArgs({ schedule: zipped }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_ZIPAPP_INVALID' }));
    fs.chmodSync(file, 0o600);
    expect(() => runner.buildCameraStatusArgs({ schedule: zipped, excludedRoots: [dir] }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_ZIPAPP_INVALID' }));
    fs.chmodSync(dir, 0o777);
    expect(() => runner.buildCameraStatusArgs({ schedule: zipped }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_ZIPAPP_INVALID' }));
    fs.chmodSync(dir, 0o700);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function childHarness(extra = {}) {
  const child = new EventEmitter();
  child.pid = 1234; child.exitCode = null; child.signalCode = null;
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  const spawn = jest.fn(() => child);
  const promise = runner.runCameraCli({ pythonBin: 'python', args: [], timeoutMs: 10000, spawn, ...extra });
  return { child, promise, spawn };
}

test('child results, failures, invalid output and pre-abort', async () => {
  const controller = new AbortController(); controller.abort();
  await expect(runner.runCameraCli({ signal: controller.signal })).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CANCELLED' });
  await expect(runner.runCameraCli({ spawn() { throw Error(); } })).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CAMERA_SPAWN_FAILED' });
  const error = childHarness(); error.child.emit('error', Error());
  await expect(error.promise).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CAMERA_SPAWN_FAILED' });
  for (const [exit, output, stderr, code] of [
    [1, '', '{"ok":false,"code":"INCOMPLETE_PUBLICATION"}', 'INCOMPLETE_PUBLICATION'],
    [1, '', 'broken', 'BACKUP_SCHEDULE_CAMERA_FAILED'],
    [0, 'broken', '', 'BACKUP_SCHEDULE_CAMERA_INVALID_OUTPUT']
  ]) {
    const run = childHarness();
    run.child.stdout.emit('data', Buffer.from(output)); run.child.stderr.emit('data', Buffer.from(stderr));
    run.child.emit('close', exit);
    await expect(run.promise).rejects.toMatchObject({ code });
  }
  const success = childHarness();
  success.child.stdout.emit('data', Buffer.from('{"ok":true}')); success.child.emit('close', 0);
  await expect(success.promise).resolves.toMatchObject({ parsed: { ok: true } });
});

test.each(['timeout', 'abort', 'stdout', 'stderr'])('child %s awaits detached process group SIGKILL escalation even if Python closes early', async mode => {
  jest.useFakeTimers();
  try {
    const killFn = jest.fn(), controller = new AbortController();
    const run = childHarness({ timeoutMs: 100, signal: controller.signal, killFn, killGraceMs: 10 });
    if (mode === 'timeout') jest.advanceTimersByTime(100);
    else if (mode === 'abort') controller.abort();
    else run.child[mode].emit('data', Buffer.alloc(runner.MAX_CHILD_OUTPUT_BYTES + 1));
    expect(killFn).toHaveBeenCalledWith(-1234, 'SIGTERM');
    let settled = false;
    const outcome = run.promise.catch(err => { settled = true; return err; });
    // Close Python BEFORE SIGKILL grace elapses: promise must wait for SIGKILL to fire!
    run.child.emit('close', 1);
    await Promise.resolve();
    expect(settled).toBe(false);
    jest.advanceTimersByTime(10);
    expect(killFn).toHaveBeenCalledWith(-1234, 'SIGKILL');
    const err = await outcome;
    expect(err).toMatchObject({ code: mode === 'timeout' ? 'BACKUP_SCHEDULE_CAMERA_TIMEOUT' :
      mode === 'abort' ? 'BACKUP_SCHEDULE_CANCELLED' : 'BACKUP_SCHEDULE_CAMERA_OUTPUT_EXCEEDED' });
  } finally { jest.useRealTimers(); }
});

test('preflight rejects fences, missing authorities, destination and unsafe camera status', async () => {
  const base = { schedule, repoRoot, destinationConfig: status, sensorAuthorityAvailable: true,
    runCameraCliFn: async () => ({ parsed: { ok: true } }) };
  for (const [overrides, code] of [
    [{ isRestoreFenced: () => true }, 'BACKUP_SCHEDULE_RESTORE_FENCED'],
    [{ isRestoreBlocked: () => true }, 'BACKUP_SCHEDULE_RESTORE_FENCED'],
    [{ isManualExportActive: () => true }, 'BACKUP_SCHEDULE_MANUAL_EXPORT_BUSY'],
    [{ sensorAuthorityAvailable: false }, 'SENSOR_AUTHORITY_UNAVAILABLE'],
    [{ destinationConfig: null }, 'BACKUP_DELIVERY_CONFIG_UNAVAILABLE'],
    [{ destinationConfig: { ...status, destinations: [{ id: 'main', state: 'unavailable' }] } }, 'BACKUP_DELIVERY_CONFIG_UNAVAILABLE'],
    [{ runCameraCliFn: async () => ({ parsed: {} }) }, 'BACKUP_SCHEDULE_CAMERA_PREFLIGHT_FAILED'],
    [{ runCameraCliFn: async () => ({ parsed: { ok: true, corrupt_points: [1] } }) }, 'INTEGRITY'],
    [{ runCameraCliFn: async () => ({ parsed: { ok: true, incomplete_publications: [1] } }) }, 'INCOMPLETE_PUBLICATION']
  ]) await expect(runner.preflightScheduledCycle({ ...base, ...overrides })).rejects.toMatchObject({ code });
  await expect(runner.preflightScheduledCycle({ ...base, destinationConfig: { snapshot: () => status } }))
    .resolves.toMatchObject({ configRevision: 'revision', destination: status.destinations[0], cameraStatus: { ok: true } });
});

function cycleOptions(dir) {
  fs.chmodSync(dir, 0o700);
  const manifest = { categories: CATEGORY_IDS.map(id => ({ id, status: 'included' })),
    sensor_authority: { context: { snapshot_time: '2024-01-01T00:00:05.000Z' } } };
  const receipt = { status: 'VERIFIED_RAW_CAMERA_POINT', run_id: 'a'.repeat(32), mode: 'full', files: 1,
    bytes: 1, transferred_files: 1, transferred_bytes: 1, reused_files: 0,
    manifest_sha256: 'b'.repeat(64), inventory_ns: 1704067208000000000, published_seq: 1 };
  const parsed = { ok: true, receipt };
  return { schedule, stateDir: dir, destination: { id: 'main' }, configRevision: 'revision',
    cycleId: attemptId, attemptId, scheduleDay: '2024-01-01', notesDir: '/notes', repoRoot,
    nowFn: () => Date.parse('2024-01-01T00:00:10Z'), loadRegistry: () => ({ terrariums: [{ id: 't' }] }),
    createBackupArchiveToFile: jest.fn(async () => ({ manifest, path: '/archive', sha256: 'a'.repeat(64), size: 1 })),
    publishFn: jest.fn(async ({ onIntent }) => { onIntent({ phase: 'publication-intent', archiveLeaf: 'a.zip' });
      return { archiveLeaf: 'a.zip', receiptLeaf: 'a.json', sha256: 'a'.repeat(64), bytes: 1,
        verifiedAt: '2024-01-01T00:00:10.000Z', riskCondition: 'unknown' }; }),
    runCameraCliFn: jest.fn(async () => ({ parsed, rawStdout: JSON.stringify(parsed) })) };
}

test('executes all categories, verifies both tracks, computes conservative cutoff and removes staging', async () => {
  const dir = mkTempDir('bw-cycle-');
  try {
    const opts = cycleOptions(dir), onProgress = jest.fn();
    const result = await runner.executeScheduledCycle({ ...opts, onProgress });
    expect(opts.createBackupArchiveToFile.mock.calls[0][0]).toMatchObject({
      selectionPlan: { categories: CATEGORY_IDS }, ports: { sensorAuthorityArchiveEnabled: true } });
    expect(opts.publishFn).toHaveBeenCalledTimes(1);
    expect(onProgress.mock.calls.map(call => call[0].phase)).toEqual(
      ['track1_export', 'track1_publish', 'track2_camera', 'track2_camera', 'committing']);
    expect(result).toMatchObject({ cutoff: '2024-01-01T00:00:05.000Z',
      track1: { status: 'verified' }, track2: { status: 'verified' } });
    expect(fs.readdirSync(dir)).toEqual([]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a successful scheduled archive supplies the published receipt with captured membership only', async () => {
  const dir = mkTempDir('bw-cycle-membership-');
  try {
    const opts = cycleOptions(dir);
    const record = jest.fn();
    const generated = await opts.createBackupArchiveToFile();
    const { BACKUP_WIRE_FORMAT } = require('../lib/backup-manifest-v2');
    Object.assign(generated.manifest, { format: BACKUP_WIRE_FORMAT, version: 2, archive_scope: 'selective',
      selection: { terrariums: ['t'], categories: [...CATEGORY_IDS] }, terrariums: [{ id: 't', role: 'animal' }] });
    const receipt = Buffer.from('synthetic scheduled receipt');
    const publishFn = async options => {
      const result = await opts.publishFn(options);
      generated.manifest.terrariums[0].id = 'changed-after-publication';
      options.recordCoverage(receipt);
      return result;
    };
    const result = await runner.executeScheduledCycle({ ...opts, publishFn, archiveCoverage: { record } });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(receipt, { terrarium_ids: ['t'], reference_ids: [] });
    expect(result.track1.status).toBe('verified');
    expect(result.track1).not.toHaveProperty('terrarium_ids');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('cycle failures preserve correct track state and remove staging', async () => {
  const dir = mkTempDir('bw-cycle-');
  try {
    const opts = cycleOptions(dir);
    await expect(runner.executeScheduledCycle({ ...opts, loadRegistry: () => ({ terrariums: [] }) }))
      .rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CATEGORY_INCOMPLETE' });
    await expect(runner.executeScheduledCycle({ ...opts, createBackupArchiveToFile: async () => ({
      manifest: { categories: CATEGORY_IDS.filter(id => id !== 'sensor_authority').map(id => ({ id, status: 'included' })) }
    }) })).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CATEGORY_INCOMPLETE' });
    await expect(runner.executeScheduledCycle({ ...opts, runCameraCliFn: async () => { throw tagged('SOURCE_FILES_REMOVED'); } }))
      .rejects.toMatchObject({ code: 'SOURCE_FILES_REMOVED', track1: { status: 'verified' }, track2: { status: 'failed' } });
    await expect(runner.executeScheduledCycle({ ...opts, checkFence: () => { throw tagged('BACKUP_SCHEDULE_RESTORE_FENCED'); } }))
      .rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_RESTORE_FENCED' });
    const controller = new AbortController();
    await expect(runner.executeScheduledCycle({ ...opts, signal: controller.signal, runCameraCliFn: async () => {
      controller.abort(); return opts.runCameraCliFn();
    } })).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CANCELLED', track2: { status: 'verified' } });
    expect(fs.readdirSync(dir)).toEqual([]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test.each(['timeout', 'cancel'])('Track 1 %s aborts and reports its status', async mode => {
  jest.useFakeTimers();
  const dir = mkTempDir('bw-cycle-');
  try {
    const controller = new AbortController();
    const opts = cycleOptions(dir);
    opts.createBackupArchiveToFile = ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(tagged('ABORT_ERR')), { once: true });
    });
    const run = runner.executeScheduledCycle({ ...opts, signal: controller.signal });
    if (mode === 'timeout') jest.advanceTimersByTime(60000); else controller.abort();
    await expect(run).rejects.toMatchObject({ code: mode === 'timeout' ? 'BACKUP_SCHEDULE_APP_TIMEOUT' : 'BACKUP_SCHEDULE_CANCELLED' });
  } finally { jest.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('invalid camera receipts fail after a verified archive', async () => {
  const dir = mkTempDir('bw-cycle-');
  try {
    const opts = cycleOptions(dir);
    for (const parsed of [{ ok: false }, { ok: true, receipt: { status: 'VERIFIED_RAW_CAMERA_POINT', inventory_ns: -1 } }]) {
      await expect(runner.executeScheduledCycle({ ...opts, runCameraCliFn: async () => ({ parsed, rawStdout: JSON.stringify(parsed) }) }))
        .rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CAMERA_INVALID_OUTPUT', track1: { status: 'verified' } });
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('archive completion after phase abort is rejected before publication', async () => {
  const dir = mkTempDir('bw-cycle-');
  try {
    const opts = cycleOptions(dir), controller = new AbortController();
    const archive = opts.createBackupArchiveToFile;
    opts.createBackupArchiveToFile = async input => {
      input.ports.effectiveUid();
      const result = await archive(input);
      controller.abort();
      return result;
    };
    await expect(runner.executeScheduledCycle({ ...opts, signal: controller.signal }))
      .rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CANCELLED' });
    expect(opts.publishFn).not.toHaveBeenCalled();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('children without process ids use child.kill for termination', async () => {
  jest.useFakeTimers();
  try {
    const controller = new AbortController();
    const run = childHarness({ signal: controller.signal });
    run.child.pid = undefined;
    run.child.kill = jest.fn();
    controller.abort();
    expect(run.child.kill).toHaveBeenCalledWith('SIGTERM');
    jest.advanceTimersByTime(2500);
    expect(run.child.kill).toHaveBeenCalledWith('SIGKILL');
    run.child.emit('close', 1);
    await expect(run.promise).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CANCELLED' });
  } finally { jest.useRealTimers(); }
});

test('aborts cleanly before export, before Track 2, after Track 2 before commit, and classifies post-export timeout', async () => {
  const dir = mkTempDir('bw-cycle-');
  try {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(runner.executeScheduledCycle({ ...cycleOptions(dir), signal: preAborted.signal }))
      .rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CANCELLED', track1: { status: 'cancelled' } });

    const beforeT2 = new AbortController();
    const optsT2 = cycleOptions(dir);
    optsT2.onProgress = patch => { if (patch.phase === 'track2_camera' && patch.track1?.status === 'verified') beforeT2.abort(); };
    await expect(runner.executeScheduledCycle({ ...optsT2, signal: beforeT2.signal }))
      .rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CANCELLED', track1: { status: 'verified' }, track2: { status: 'cancelled' } });

    const beforeCommit = new AbortController();
    const optsCommit = cycleOptions(dir);
    const origCam = optsCommit.runCameraCliFn;
    optsCommit.runCameraCliFn = async input => { const res = await origCam(input); beforeCommit.abort(); return res; };
    await expect(runner.executeScheduledCycle({ ...optsCommit, signal: beforeCommit.signal }))
      .rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CANCELLED', track1: { status: 'verified' }, track2: { status: 'verified' } });

    jest.useFakeTimers();
    try {
      const optsTo = cycleOptions(dir);
      const origArch = optsTo.createBackupArchiveToFile;
      optsTo.createBackupArchiveToFile = async input => {
        const res = await origArch(input);
        jest.advanceTimersByTime(60000);
        return res;
      };
      await expect(runner.executeScheduledCycle(optsTo)).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_APP_TIMEOUT' });
    } finally { jest.useRealTimers(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('preserves foreign staging dir on EEXIST, rejects missing sensor context snapshot_time, and defers if manual export becomes active', async () => {
  const dir = mkTempDir('bw-cycle-');
  try {
    const foreignDir = path.join(dir, `attempt-staging-${attemptId}`);
    fs.mkdirSync(foreignDir, { mode: 0o700 });
    fs.writeFileSync(path.join(foreignDir, 'keep.txt'), 'foreign', { mode: 0o600 });
    await expect(runner.executeScheduledCycle(cycleOptions(dir))).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readFileSync(path.join(foreignDir, 'keep.txt'), 'utf8')).toBe('foreign');
    fs.rmSync(foreignDir, { recursive: true, force: true });

    const noSnap = cycleOptions(dir);
    noSnap.createBackupArchiveToFile = async () => ({
      manifest: { categories: CATEGORY_IDS.map(id => ({ id, status: 'included' })), sensor_authority: {} },
      path: '/archive', sha256: 'a'.repeat(64), size: 1
    });
    await expect(runner.executeScheduledCycle(noSnap)).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CATEGORY_INCOMPLETE' });

    await expect(runner.executeScheduledCycle({ ...cycleOptions(dir), isManualExportActive: () => true }))
      .rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_MANUAL_EXPORT_BUSY' });

    // Non-regular module entry rejected
    const fakeRepo = mkTempDir('bw-fakerepo-');
    try {
      fs.mkdirSync(path.join(fakeRepo, 'raw_camera_backup', 'cli.py'), { recursive: true });
      expect(() => runner.buildCameraStatusArgs({ schedule, repoRoot: fakeRepo }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_CAMERA_MODULE_MISSING' }));
    } finally { fs.rmSync(fakeRepo, { recursive: true, force: true }); }

    // Zipapp symlink ancestor and fd-path mismatch rejected
    const zipDir = mkTempDir('bw-zipbad-');
    try {
      const zFile = path.join(zipDir, 'b.pyz');
      fs.writeFileSync(zFile, 'abc', { mode: 0o600 });
      const badFs = { ...fs, realpathSync: p => String(p).startsWith('/proc/self/fd/') ? '/other' : fs.realpathSync(p) };
      expect(() => runner.buildCameraStatusArgs({
        schedule: { ...schedule, scriptMode: 'zipapp', zipappPath: zFile, zipappSha256: null },
        fs: badFs
      })).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_ZIPAPP_INVALID' }));
      const nonOwnerFs = { ...fs, lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === zipDir) return { ...s, uid: 999999, isSymbolicLink: () => false, isDirectory: () => true };
        return s;
      } };
      expect(() => runner.buildCameraStatusArgs({
        schedule: { ...schedule, scriptMode: 'zipapp', zipappPath: zFile, zipappSha256: null },
        fs: nonOwnerFs
      })).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_ZIPAPP_INVALID' }));
      const symAncFs = { ...fs, lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === zipDir) return { ...s, isSymbolicLink: () => true, isDirectory: () => false };
        return s;
      } };
      expect(() => runner.buildCameraStatusArgs({
        schedule: { ...schedule, scriptMode: 'zipapp', zipappPath: zFile, zipappSha256: null },
        fs: symAncFs
      })).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_ZIPAPP_INVALID' }));
      const badOwnerZipFs = { ...fs, fstatSync: fd => ({ ...fs.fstatSync(fd), uid: 999999, isFile: () => true }) };
      expect(() => runner.buildCameraStatusArgs({
        schedule: { ...schedule, scriptMode: 'zipapp', zipappPath: zFile, zipappSha256: null },
        fs: badOwnerZipFs
      })).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_ZIPAPP_INVALID' }));
      const rootOwnedZipFs = { ...fs, fstatSync: fd => ({ ...fs.fstatSync(fd), uid: 0, isFile: () => true }) };
      expect(runner.buildCameraStatusArgs({
        schedule: { ...schedule, scriptMode: 'zipapp', zipappPath: zFile, zipappSha256: null },
        fs: rootOwnedZipFs
      })[3]).toBe(zFile);
      const eofFs = { ...fs, readSync: () => 0 };
      expect(() => runner.buildCameraStatusArgs({
        schedule: { ...schedule, scriptMode: 'zipapp', zipappPath: zFile, zipappSha256: 'a'.repeat(64) },
        fs: eofFs
      })).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_ZIPAPP_INVALID' }));
    } finally { fs.rmSync(zipDir, { recursive: true, force: true }); }

    // Replaced staging directory during export is rejected AND preserved by non-recursive identity guard
    const swapped = cycleOptions(dir);
    const origExport = swapped.createBackupArchiveToFile;
    swapped.createBackupArchiveToFile = async input => {
      const res = await origExport(input);
      const stageDir = path.join(dir, `attempt-staging-${attemptId}`);
      fs.rmSync(stageDir, { recursive: true, force: true });
      fs.mkdirSync(stageDir, { mode: 0o700 });
      fs.writeFileSync(path.join(stageDir, 'swapped.txt'), 'keep');
      return res;
    };
    await expect(runner.executeScheduledCycle(swapped)).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_STAGING_REPLACED' });
    expect(fs.existsSync(path.join(dir, `attempt-staging-${attemptId}`, 'swapped.txt'))).toBe(true);
    fs.rmSync(path.join(dir, `attempt-staging-${attemptId}`), { recursive: true, force: true });

    // Track 1 timeout occurring during/after publishFn surfaces BACKUP_DELIVERY_COMPLETION_UNCERTAIN (never retryable!)
    jest.useFakeTimers();
    try {
      const postPubTo = cycleOptions(dir);
      const origPublish = postPubTo.publishFn;
      postPubTo.publishFn = async input => {
        const res = await origPublish(input);
        jest.advanceTimersByTime(60000);
        return res;
      };
      await expect(runner.executeScheduledCycle(postPubTo)).rejects.toMatchObject({
        code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN',
        track1: { phase: 'publication-intent' }
      });
      expect(postPubTo.runCameraCliFn).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }

    // Zipapp executes via inherited verified fd (/proc/self/fd/3) and rejects canonical data-root aliases
    const aliasParent = mkTempDir('bw-zip-alias-');
    try {
      const realData = path.join(aliasParent, 'real-data');
      const aliasLink = path.join(aliasParent, 'alias-data');
      fs.mkdirSync(realData, { mode: 0o700 });
      fs.symlinkSync(realData, aliasLink);
      const insideZip = path.join(realData, 'bundle.pyz');
      fs.writeFileSync(insideZip, 'zipbytes', { mode: 0o600 });
      const okZip = path.join(aliasParent, 'safe.pyz');
      fs.writeFileSync(okZip, 'zipbytes', { mode: 0o600 });
      const okHash = crypto.createHash('sha256').update('zipbytes').digest('hex');

      await expect(runner.preflightScheduledCycle({
        schedule: { ...schedule, scriptMode: 'zipapp', zipappPath: insideZip, zipappSha256: okHash },
        repoRoot,
        excludedRoots: [aliasLink],
        destinationConfig: status,
        sensorAuthorityAvailable: true,
        runCameraCliFn: jest.fn()
      })).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_ZIPAPP_INVALID' });

      const capturedCalls = [];
      await runner.preflightScheduledCycle({
        schedule: { ...schedule, scriptMode: 'zipapp', zipappPath: okZip, zipappSha256: okHash },
        repoRoot,
        excludedRoots: [aliasLink],
        destinationConfig: status,
        sensorAuthorityAvailable: true,
        runCameraCliFn: async call => {
          capturedCalls.push(call);
          return { parsed: { ok: true } };
        }
      });
      expect(capturedCalls[0].args[3]).toBe('/proc/self/fd/3');
      expect(capturedCalls[0].extraFds).toHaveLength(1);

      await expect(runner.preflightScheduledCycle({
        schedule: { ...schedule, scriptMode: 'zipapp', zipappPath: okZip, zipappSha256: okHash },
        repoRoot,
        excludedRoots: ['', null, aliasLink],
        destinationConfig: status,
        sensorAuthorityAvailable: true,
        runCameraCliFn: () => { throw new Error('sync fail'); }
      })).rejects.toThrow('sync fail');

      // Cleanup removes attempt-owned temp zip via pinned stagingFd while preserving any foreign scratch dir
    const leftoverOpts = cycleOptions(dir);
    leftoverOpts.createBackupArchiveToFile = async ({ tmpPath, scratchDir, ports }) => {
      expect(tmpPath).toMatch(/^\/proc\/self\/fd\/\d+\/scheduled-/);
      ports.check();
      fs.writeFileSync(tmpPath, 'partial', { mode: 0o600 });
      fs.mkdirSync(scratchDir, { mode: 0o700 });
      fs.writeFileSync(path.join(scratchDir, 'foreign-keep.bin'), 'x', { mode: 0o600 });
      throw tagged('BACKUP_EXPORT_FAILED');
    };
    await expect(runner.executeScheduledCycle(leftoverOpts)).rejects.toMatchObject({ code: 'BACKUP_EXPORT_FAILED' });
    // Owned temp zip was removed, foreign scratch dir was NOT recursively deleted (rmdir refused non-empty)!
    expect(fs.existsSync(path.join(dir, `attempt-staging-${attemptId}`, `scheduled-${attemptId}.zip.tmp`))).toBe(false);
    expect(fs.existsSync(path.join(dir, `attempt-staging-${attemptId}`, `scheduled-${attemptId}.d`, 'foreign-keep.bin'))).toBe(true);
    fs.rmSync(path.join(dir, `attempt-staging-${attemptId}`), { recursive: true, force: true });

    // Replacement detected BEFORE real createBackupArchiveToFile writes scratch (via onProgress right before ensureExportScratchDir!)
    const { createBackupArchiveToFile: realExporter } = require('../lib/backup-export');
    const realNotes = mkTempDir('bw-real-notes-');
    try {
      fs.chmodSync(realNotes, 0o700);
      fs.writeFileSync(path.join(realNotes, 'terrariums.json'), JSON.stringify({ terrariums: [{ id: 'terra', name: 'Terra' }] }), { mode: 0o600 });
      const realSwapOpts = cycleOptions(dir);
      realSwapOpts.notesDir = realNotes;
      realSwapOpts.loadRegistry = () => ({ terrariums: [{ id: 'terra', name: 'Terra' }] });
      let swappedDuringPlan = false;
      realSwapOpts.createBackupArchiveToFile = opts => {
        const origOnProgress = opts.onProgress;
        return realExporter({
          ...opts,
          onProgress: event => {
            if (!swappedDuringPlan && event.phase === 'hashing') {
              swappedDuringPlan = true;
              const stageDir = path.join(dir, `attempt-staging-${attemptId}`);
              fs.rmSync(stageDir, { recursive: true, force: true });
              fs.mkdirSync(stageDir, { mode: 0o700 });
              fs.writeFileSync(path.join(stageDir, 'keep.txt'), 'before-scratch-write');
            }
            origOnProgress?.(event);
          }
        });
      };
      await expect(runner.executeScheduledCycle(realSwapOpts)).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_STAGING_REPLACED' });
      expect(fs.existsSync(path.join(dir, `attempt-staging-${attemptId}`, 'keep.txt'))).toBe(true);
      expect(fs.existsSync(path.join(dir, `attempt-staging-${attemptId}`, `scheduled-${attemptId}.d`))).toBe(false);
      fs.rmSync(path.join(dir, `attempt-staging-${attemptId}`), { recursive: true, force: true });
    } finally { fs.rmSync(realNotes, { recursive: true, force: true }); }

    // Non-LOCK_HELD / throwing killFn in child termination settles immediately when group reports ESRCH
      jest.useFakeTimers();
      try {
        const killFail = jest.fn(() => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); });
        const ctrl = new AbortController();
        const run = childHarness({ signal: ctrl.signal, killFn: killFail, killGraceMs: 10 });
        ctrl.abort();
        run.child.emit('close', 1);
        await expect(run.promise).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CANCELLED' });
        expect(killFail).toHaveBeenCalledWith(-1234, 'SIGTERM');
        expect(killFail).toHaveBeenCalledWith(-1234, 0);

        const epermKill = jest.fn((_p, sig) => {
          if (sig === 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        });
        const ctrl2 = new AbortController();
        const run2 = childHarness({ signal: ctrl2.signal, killFn: epermKill, killGraceMs: 10 });
        ctrl2.abort();
        run2.child.emit('close', 1);
        jest.advanceTimersByTime(10);
        await expect(run2.promise).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_CANCELLED' });
        expect(epermKill).toHaveBeenCalledWith(-1234, 'SIGKILL');
      } finally { jest.useRealTimers(); }
    } finally { fs.rmSync(aliasParent, { recursive: true, force: true }); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
