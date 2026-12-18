'use strict';

const { createBackupHealthService } = require('../lib/services/backup-health');

test('coalesces scans and refreshes camera only when requested', async () => {
  let release;
  const measureBackupStorageFn = jest.fn(() => new Promise(resolve => { release = resolve; }));
  const getCameraStatus = jest.fn(() => ({ status: 'cached' }));
  const refreshCameraStatus = jest.fn(() => ({ status: 'fresh' }));
  const inspectScheduleStatus = jest.fn(() => { throw Error(); });
  const service = createBackupHealthService({ measureBackupStorageFn, getCameraStatus, refreshCameraStatus,
    inspectScheduleStatus, clock: () => 'time' });
  const first = service.getHealth();
  const second = service.getHealth({ includeCameraStatus: true });
  await new Promise(resolve => setImmediate(resolve));
  expect(measureBackupStorageFn).toHaveBeenCalledTimes(1);
  release({ status: 'ok' });
  const [a, b] = await Promise.all([first, second]);
  expect(a.schedule.state).toBe('journal-unavailable');
  expect(a.camera_repository.status).toBe('cached');
  expect(b.camera_repository.status).toBe('fresh');
  expect(refreshCameraStatus).toHaveBeenCalledTimes(1);
  expect(Object.isFrozen(a)).toBe(true);
});

test('defaults to the scanner, degrades missing dependencies and handles destination failures', async () => {
  const service = createBackupHealthService({
    notesDir: '/does-not-exist',
    loadRegistry: () => ({ terrariums: [] }),
    openScheduledDestination: () => { throw Error(); },
    getCameraDestRoot: () => '/does-not-exist',
    getCameraStatus: () => { throw Error(); }
  });
  const result = await service.getHealth();
  expect(result.schedule.state).toBe('journal-unavailable');
  expect(result.camera_repository.state).toBe('unavailable');
  expect(result.storage.registry_status).toBe('empty');
  expect(result.storage.pools).toContainEqual(expect.objectContaining({
    roles: ['scheduled_destination'], status: 'unavailable', available_bytes: null
  }));
});

test('shared scans ignore caller abort and camera fallbacks distinguish missing from failed', async () => {
  let release;
  const measureBackupStorageFn = jest.fn(() => new Promise(resolve => { release = resolve; }));
  const shutdown = new AbortController();
  const caller = new AbortController();
  const service = createBackupHealthService({ measureBackupStorageFn, shutdownSignal: shutdown.signal });
  const first = service.getHealth({ signal: caller.signal });
  const second = service.getHealth();
  await new Promise(resolve => setImmediate(resolve));
  caller.abort();
  expect(measureBackupStorageFn.mock.calls[0][0].signal).toBe(shutdown.signal);
  release({});
  const results = await Promise.all([first, second]);
  expect(results[0].camera_repository.state).toBe('not_configured');
  expect(results[1].schedule.code).toBe('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
});

test('storage rejection preserves schedule and camera', async () => {
  const service = createBackupHealthService({
    clock: () => 'now',
    inspectScheduleStatus: () => ({ state: 'ready' }),
    getCameraStatus: () => ({ state: 'ready' }),
    measureBackupStorageFn: () => Promise.reject(Error('failure'))
  });
  const result = await service.getHealth();
  expect(result.schedule.state).toBe('ready');
  expect(result.camera_repository.state).toBe('ready');
  expect(result.storage).toMatchObject({ status: 'unavailable', measured_at: 'now', registry_status: 'unavailable' });
  expect(result.storage.categories).toHaveLength(5);
  expect(result.storage.categories.every(item => item.reason === 'storage_scan_failed')).toBe(true);
});

test('health and registry share an admitted snapshot and failures return null', async () => {
  const registry = { terrariums: [{ id: 'moss' }] };
  const service = createBackupHealthService({ measureBackupStorageFn: async ({ onAdmittedRegistry }) => {
    onAdmittedRegistry(registry);
    return { status: 'complete' };
  } });
  const result = await service.getHealthWithRegistry();
  expect(result.registry).toBe(registry);
  expect(result.health.storage.status).toBe('complete');
  const failed = createBackupHealthService({ measureBackupStorageFn: () => { throw Error(); } });
  expect((await failed.getHealthWithRegistry()).registry).toBeNull();
});
