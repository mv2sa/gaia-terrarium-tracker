'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { parseBackupCameraStatusConfig, createBackupCameraObserver } = require('../lib/backup-health-camera');

const raw = { version: 1, dest: '/tmp/camera-status-target', scriptMode: 'module' };
const env = { BACKUP_CAMERA_STATUS_JSON: JSON.stringify(raw) };
const status = '{"ok":true,"verified_point_count":1,"latest_point":{"run_id":"abc","mode":"full","files":1,"bytes":9007199254740993,"inventory_ns":1700000000000000000,"published_seq":1},"allocation":{"observed_bytes":9007199254740995,"unique_inodes":1},"corrupt_points":[],"incomplete_publications":[],"pending_dirs":[],"bitrot_scrub_note":"no scrub"}';

test('standalone validation, fallback and restore', () => {
  expect(parseBackupCameraStatusConfig({ env })).toMatchObject({ configured: true, source: 'standalone_config' });
  for (const text of ['', '{}', '{"version":1,"version":1}', JSON.stringify({ ...raw, pythonBin: '/evil' }),
    JSON.stringify({ version: 1, dest: '/tmp/foo' })]) {
    expect(parseBackupCameraStatusConfig({ env: { BACKUP_CAMERA_STATUS_JSON: text } }).state).toBe('invalid_configuration');
  }
  expect(parseBackupCameraStatusConfig({ env, excludedRoots: ['/tmp'] }).code).toBe('BACKUP_CAMERA_STATUS_PATH_OVERLAP');
  expect(parseBackupCameraStatusConfig({ restoredInstallation: true, env }).state).toBe('disabled_restored_mode');
  expect(parseBackupCameraStatusConfig().state).toBe('not_configured');
  expect(parseBackupCameraStatusConfig({ scheduleConfig: { enabled: true, state: 'available',
    schedule: { camera: { dest: '/foo' }, scriptMode: 'module' } } }).source).toBe('schedule_config');
});

test('real module status inspects an empty repository', async () => {
  const dir = fs.mkdtempSync('/tmp/health-camera-');
  try {
    const observer = createBackupCameraObserver({
      env: { BACKUP_CAMERA_STATUS_JSON: JSON.stringify({ ...raw, dest: dir }) }, repoRoot: path.resolve(__dirname, '..')
    });
    expect(await observer.refreshStatus()).toMatchObject({ state: 'ok',
      observed: { verified_point_count: 0, latest_point: null, allocated_bytes: '0' } });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('lifecycle abort and malformed output preserve cached status', async () => {
  let stop;
  const observer = createBackupCameraObserver({ env, runtimeLifecycle: { registerProducer: (_name, cb) => { stop = cb; } },
    invokeCameraFn: ({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })));
    }) });
  const pending = observer.refreshStatus();
  await Promise.resolve();
  stop();
  expect(await pending).toMatchObject({ state: 'unavailable', code: 'ABORTED', previous_observed: null });
  const broken = createBackupCameraObserver({ env, invokeCameraFn: async () => ({ rawStdout: '{}' }) });
  expect(await broken.refreshStatus()).toMatchObject({ state: 'unavailable', code: 'BACKUP_CAMERA_STATUS_UNAVAILABLE' });
  expect(createBackupCameraObserver({ restoredInstallation: true }).getCachedStatus().state).toBe('disabled_restored_mode');
});

test('aborting one waiter does not cancel a shared inspection', async () => {
  let complete, childSignal;
  const invokeCameraFn = jest.fn(({ signal }) => {
    childSignal = signal;
    return new Promise(resolve => { complete = resolve; });
  });
  const observer = createBackupCameraObserver({ env, invokeCameraFn });
  const controller = new AbortController();
  const a = observer.refreshStatus({ signal: controller.signal });
  const b = observer.refreshStatus();
  await Promise.resolve();
  controller.abort();
  expect((await a).state).toBe('unavailable');
  expect(childSignal.aborted).toBe(false);
  complete({ rawStdout: status });
  expect((await b).state).toBe('ok');
  expect(invokeCameraFn).toHaveBeenCalledTimes(1);
});

test.each([
  { ...raw, dest: '/tmp/a\nb' },
  { ...raw, unexpected: 1 },
  { ...raw, scriptMode: 'bad' },
  { ...raw, zipappPath: '/tmp/app' },
  { ...raw, scriptMode: 'zipapp', zipappPath: '/tmp/app', zipappSha256: 'bad' },
  { ...raw, version: 2 }
])('rejects invalid standalone fields %#', input => {
  expect(parseBackupCameraStatusConfig({ env: { BACKUP_CAMERA_STATUS_JSON: JSON.stringify(input) } }).state).toBe('invalid_configuration');
});

test.each(['corrupt_points', 'incomplete_publications', 'pending_dirs'])('reports %s as attention', async field => {
  const data = JSON.parse(status);
  data[field] = ['problem'];
  const observer = createBackupCameraObserver({ env, invokeCameraFn: async () => ({ rawStdout: JSON.stringify(data) }) });
  expect((await observer.refreshStatus()).state).toBe('attention');
});

test.each(['{}', 'not-json', '{"ok":true}', status.replace('"files":1', '"files":-1'),
  status.replace('1700000000000000000', '-1'), status.replace('"unique_inodes":1', '"unique_inodes":-1')])(
  'rejects malformed observation %#', async rawStdout => {
    const observer = createBackupCameraObserver({ env, invokeCameraFn: async () => ({ rawStdout }) });
    expect((await observer.refreshStatus()).state).toBe('unavailable');
  }
);

test('config rejects aliases, accessors, invalid JSON and invalid path bytes', () => {
  const dir = fs.mkdtempSync('/tmp/health-alias-');
  try {
    const dest = path.join(dir, 'dest'), alias = path.join(dir, 'alias');
    fs.mkdirSync(dest);
    fs.symlinkSync(dest, alias);
    expect(parseBackupCameraStatusConfig({ env: { BACKUP_CAMERA_STATUS_JSON: JSON.stringify({ ...raw, dest }) },
      excludedRoots: [alias] }).code).toBe('BACKUP_CAMERA_STATUS_PATH_OVERLAP');
    const accessor = {};
    Object.defineProperty(accessor, 'BACKUP_CAMERA_STATUS_JSON', { get: () => { throw new Error(); } });
    expect(parseBackupCameraStatusConfig({ env: accessor }).state).toBe('invalid_configuration');
    for (const text of ['{"version":1,}', '{"version":1/*comment*/}', '"abc"', ' '.repeat(8193),
      JSON.stringify({ ...raw, dest: '/tmp/\ud800' })]) {
      expect(parseBackupCameraStatusConfig({ env: { BACKUP_CAMERA_STATUS_JSON: text } }).state).toBe('invalid_configuration');
    }
    expect(parseBackupCameraStatusConfig({ env: { BACKUP_CAMERA_STATUS_JSON: JSON.stringify({
      version: 1, dest: '/tmp/dest', zipappPath: '/opt/app.pyz', zipappSha256: 'a'.repeat(64)
    }) } })).toMatchObject({ state: 'idle', target: { scriptMode: 'zipapp' } });
    expect(parseBackupCameraStatusConfig({ env: { BACKUP_CAMERA_STATUS_JSON: undefined } }).state).toBe('not_configured');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('last waiter aborts shared subprocess and disabled refresh never invokes', async () => {
  let childSignal;
  const invokeCameraFn = jest.fn(({ signal }) => {
    childSignal = signal;
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error(), { code: 'ABORTED' })));
    });
  });
  const observer = createBackupCameraObserver({ env, invokeCameraFn });
  const caller = new AbortController();
  const promise = observer.refreshStatus({ signal: caller.signal });
  await Promise.resolve();
  caller.abort();
  expect((await promise).code).toBe('BACKUP_SCHEDULE_CANCELLED');
  expect(childSignal.aborted).toBe(true);
  expect((await createBackupCameraObserver({ invokeCameraFn }).refreshStatus()).state).toBe('not_configured');
});

test('status timeout terminates the child', async () => {
  jest.useFakeTimers();
  try {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = jest.fn(() => { setTimeout(() => child.emit('close', null), 0); });
    const spawn = jest.fn(() => child);
    const observer = createBackupCameraObserver({ env, repoRoot: path.resolve(__dirname, '..'), spawn });
    const pending = observer.refreshStatus();
    await Promise.resolve();
    jest.advanceTimersByTime(30000);
    jest.advanceTimersByTime(2500);
    expect(await pending).toMatchObject({ state: 'unavailable', code: 'BACKUP_SCHEDULE_CAMERA_TIMEOUT' });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});

test('legacy null mode, live age, and cached failure', async () => {
  let now = Date.parse('2023-11-15T00:00:00Z');
  const invokeCameraFn = jest.fn().mockResolvedValueOnce({ rawStdout: status.replace('"mode":"full"', '"mode":null') })
    .mockRejectedValueOnce(Object.assign(new Error(), { code: 'TIMEOUT' }));
  const observer = createBackupCameraObserver({ env, invokeCameraFn, nowFn: () => now });
  const first = await observer.refreshStatus();
  expect(first.observed.latest_point.mode).toBeNull();
  now += 10000;
  expect(observer.getCachedStatus().observed.rpo_age_seconds).toBe(first.observed.rpo_age_seconds + 10);
  await observer.refreshStatus();
  now += 5000;
  expect(observer.getCachedStatus()).toMatchObject({ state: 'unavailable', code: 'TIMEOUT', observed: null,
    previous_observed: { rpo_age_seconds: first.observed.rpo_age_seconds + 15 } });
});

test('dynamic exclusion and use-time symlink change block invocation', async () => {
  const dir = fs.mkdtempSync('/tmp/health-dynamic-');
  try {
    const dest = path.join(dir, 'dest'), protectedDir = path.join(dir, 'protected');
    fs.mkdirSync(dest);
    fs.mkdirSync(protectedDir);
    const localEnv = { BACKUP_CAMERA_STATUS_JSON: JSON.stringify({ ...raw, dest }) };
    expect(parseBackupCameraStatusConfig({ env: localEnv, getDynamicExcludedRoots: () => [dest] }).code)
      .toBe('BACKUP_CAMERA_STATUS_PATH_OVERLAP');
    const invokeCameraFn = jest.fn();
    const observer = createBackupCameraObserver({ env: localEnv, invokeCameraFn, getDynamicExcludedRoots: () => [protectedDir] });
    fs.rmdirSync(dest);
    fs.symlinkSync(protectedDir, dest);
    expect(await observer.refreshStatus()).toMatchObject({ state: 'unavailable', code: 'BACKUP_CAMERA_STATUS_PATH_OVERLAP' });
    expect(invokeCameraFn).not.toHaveBeenCalled();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('pre-aborted and replacement requests do not share a cancelling process', async () => {
  let finishOld, resolveNew;
  const invokeCameraFn = jest.fn()
    .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve; }));
  const observer = createBackupCameraObserver({ env, invokeCameraFn });
  const pre = new AbortController();
  pre.abort();
  expect((await observer.refreshStatus({ signal: pre.signal })).code).toBe('BACKUP_SCHEDULE_CANCELLED');
  expect(invokeCameraFn).not.toHaveBeenCalled();
  const aborter = new AbortController();
  const first = observer.refreshStatus({ signal: aborter.signal });
  await Promise.resolve();
  aborter.abort();
  expect((await first).state).toBe('unavailable');
  const replacement = observer.refreshStatus();
  await Promise.resolve();
  expect(invokeCameraFn).toHaveBeenCalledTimes(1);
  finishOld({ rawStdout: status });
  await new Promise(resolve => setImmediate(resolve));
  expect(invokeCameraFn).toHaveBeenCalledTimes(2);
  resolveNew({ rawStdout: status });
  expect((await replacement).state).toBe('ok');
});

test('invalid dynamic exclusions fail closed and cancelled replacement never spawns', async () => {
  let calls = 0;
  const invokeCameraFn = jest.fn();
  const observer = createBackupCameraObserver({ env, invokeCameraFn,
    getDynamicExcludedRoots: () => ++calls === 1 ? [] : null });
  expect((await observer.refreshStatus()).state).toBe('unavailable');
  expect(invokeCameraFn).not.toHaveBeenCalled();

  let finish;
  const invoke = jest.fn(() => new Promise(resolve => { finish = resolve; }));
  const next = createBackupCameraObserver({ env, invokeCameraFn: invoke });
  const a = new AbortController(), b = new AbortController();
  const first = next.refreshStatus({ signal: a.signal });
  await Promise.resolve();
  a.abort();
  await first;
  const second = next.refreshStatus({ signal: b.signal });
  b.abort();
  await second;
  finish({ rawStdout: status });
  await new Promise(resolve => setImmediate(resolve));
  expect(invoke).toHaveBeenCalledTimes(1);
});

test.each(['leaf', 'ancestor'])('symlinked %s is rejected before invocation', async kind => {
  const dir = fs.mkdtempSync('/tmp/health-placement-');
  try {
    const actual = path.join(dir, 'actual'), link = path.join(dir, 'link');
    fs.mkdirSync(actual);
    fs.symlinkSync(actual, link);
    const dest = kind === 'leaf' ? link : path.join(link, 'missing');
    const invokeCameraFn = jest.fn();
    const observer = createBackupCameraObserver({ env: { BACKUP_CAMERA_STATUS_JSON: JSON.stringify({ ...raw, dest }) }, invokeCameraFn });
    expect(await observer.refreshStatus()).toMatchObject({ state: 'unavailable', code: 'BACKUP_CAMERA_STATUS_PLACEMENT_UNSAFE' });
    expect(invokeCameraFn).not.toHaveBeenCalled();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test.each(['directory', 'symlink', 'mount'])('rejects changed %s placement after invocation', async kind => {
  const dir = fs.mkdtempSync('/tmp/health-placement-');
  try {
    const dest = path.join(dir, 'dest'), moved = path.join(dir, 'moved');
    fs.mkdirSync(dest);
    let mount = '8:1';
    const readMountInfoFn = () => `1 0 ${mount} / / rw - ext4 /dev/test rw\n`;
    const invokeCameraFn = jest.fn(async () => {
      if (kind === 'mount') mount = '8:2';
      else {
        fs.renameSync(dest, moved);
        if (kind === 'symlink') fs.symlinkSync(moved, dest);
        else fs.mkdirSync(dest);
      }
      return { rawStdout: status };
    });
    const observer = createBackupCameraObserver({
      env: { BACKUP_CAMERA_STATUS_JSON: JSON.stringify({ ...raw, dest }) }, invokeCameraFn, readMountInfoFn
    });
    expect(await observer.refreshStatus()).toMatchObject({ state: 'unavailable', code: 'BACKUP_CAMERA_STATUS_PLACEMENT_CHANGED' });
    expect(invokeCameraFn).toHaveBeenCalledTimes(1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('selects most specific mount and rejects failing startup exclusions', async () => {
  const dir = fs.mkdtempSync('/tmp/health-mount-');
  try {
    const dest = path.join(dir, 'dest');
    fs.mkdirSync(dest);
    const localEnv = { BACKUP_CAMERA_STATUS_JSON: JSON.stringify({ ...raw, dest }) };
    expect(parseBackupCameraStatusConfig({ env: localEnv, getDynamicExcludedRoots: () => { throw new Error(); } }).state)
      .toBe('invalid_configuration');
    const readMountInfoFn = () => `1 0 8:1 / / rw - ext4 /dev/root rw\n2 1 8:2 / ${dir} rw - ext4 /dev/data rw\n`;
    const observer = createBackupCameraObserver({ env: localEnv, readMountInfoFn,
      invokeCameraFn: async () => ({ rawStdout: status }) });
    expect((await observer.refreshStatus()).state).toBe('ok');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('placement fails closed on missing capabilities, descriptor mismatch and close failure', async () => {
  const fakes = [
    { ...fs, openSync: undefined },
    { ...fs, realpathSync: target => String(target).startsWith('/proc/self/fd/') ? '/wrong' : fs.realpathSync(target) },
    { ...fs, closeSync: fd => { fs.closeSync(fd); throw new Error('close failed'); } }
  ];
  for (const fake of fakes) {
    const invokeCameraFn = jest.fn();
    const observer = createBackupCameraObserver({ env, fs: fake, invokeCameraFn });
    expect(await observer.refreshStatus()).toMatchObject({ state: 'unavailable', code: 'BACKUP_CAMERA_STATUS_PLACEMENT_UNSAFE' });
    expect(invokeCameraFn).not.toHaveBeenCalled();
  }
});

test('single flight, precision, attention and previous observation', async () => {
  let resolve;
  const invokeCameraFn = jest.fn(() => new Promise(r => { resolve = r; }));
  let now = Date.parse('2023-11-15T00:00:00Z');
  const observer = createBackupCameraObserver({ env, repoRoot: '/repo', invokeCameraFn, nowFn: () => now });
  expect(observer.getCachedStatus().state).toBe('idle');
  const a = observer.refreshStatus(), b = observer.refreshStatus();
  await Promise.resolve();
  resolve({ rawStdout: status });
  expect(await a).toMatchObject({ state: 'ok', observed: { allocated_bytes: '9007199254740995',
    latest_point: { point_logical_bytes: '9007199254740993', inventory_iso: '2023-11-14T22:13:20.000Z' } } });
  expect(await b).toEqual(await a);
  expect(invokeCameraFn).toHaveBeenCalledTimes(1);
  now += 1000;
  invokeCameraFn.mockResolvedValueOnce({ rawStdout: status.replace('"corrupt_points":[]', '"corrupt_points":[1]') });
  expect((await observer.refreshStatus()).state).toBe('attention');
  invokeCameraFn.mockRejectedValueOnce(Object.assign(new Error('bad'), { code: 'TIMEOUT' }));
  expect(await observer.refreshStatus()).toMatchObject({ state: 'unavailable', code: 'TIMEOUT',
    observed: null, previous_observed: { corrupt_point_count: 1 } });
});
