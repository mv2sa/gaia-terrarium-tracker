'use strict';
const path = require('path');
const { startSchedulers } = require('../lib/schedulers');

function setup(source) {
  const deps = {
    cron: { schedule: jest.fn() }, fs: { existsSync: jest.fn(() => false), mkdirSync: jest.fn() },
    path, piClient: { getJson: jest.fn() }, loadRegistry: () => ({ terrariums: [] }),
    getRegistryTerrariums: jest.fn(() => []), getSensorTerrariumParam: t => t.id,
    getTerrariumPaths: id => ({ sensorsDir: `/sensors/${id}` }), writeSensorLogAtomic: jest.fn(),
    sweepIdleSessionWorkspaces: jest.fn(async () => ({ removed: [] })), demoNotesDir: '/demo', notesDir: '/notes',
    demoWorkspaceIdleTtlMs: 1000, logger: { log: jest.fn(), error: jest.fn() },
    now: () => new Date(2026, 6, 9, 12), sensorHistorySource: source
  };
  startSchedulers(deps);
  return deps;
}

test.each([undefined, 'pi', 'server'])('only sensor sync and workspace cleanup are scheduled (%s)', source => {
  const deps = setup(source);
  expect(deps.cron.schedule.mock.calls.map(([expression]) => expression)).toEqual(source === 'server'
    ? ['17 * * * *'] : ['5 0 * * *', '17 * * * *']);
});

test('sensor sync preserves per-terrarium failures and handles absent/empty/nonempty histories', async () => {
  const deps = setup('pi');
  deps.getRegistryTerrariums.mockReturnValue([
    { id: 'arbitrary-a', has_sensors: true }, { id: 'arbitrary-b', has_sensors: true },
    { id: 'empty', has_sensors: true }, { id: 'absent', has_sensors: true },
    { id: 'failed', has_sensors: true }, { id: 'no-sensors', has_sensors: false }
  ]);
  deps.piClient.getJson.mockResolvedValueOnce([{ label: 'a', temp_c: 22 }])
    .mockResolvedValueOnce([{ label: 'b', temp_c: 23 }]).mockResolvedValueOnce([])
    .mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('offline'));
  deps.fs.existsSync.mockReturnValueOnce(false).mockReturnValueOnce(true);
  await deps.cron.schedule.mock.calls[0][1]();
  expect(deps.writeSensorLogAtomic).toHaveBeenCalledTimes(2);
  expect(deps.writeSensorLogAtomic).toHaveBeenCalledWith('/sensors/arbitrary-a/2026-07-08-sensors.jsonl', [{ label: 'a', temp_c: 22 }]);
  expect(deps.fs.mkdirSync).toHaveBeenCalledTimes(1);
  expect(deps.piClient.getJson).toHaveBeenCalledTimes(5);
  expect(deps.logger.error).toHaveBeenCalledWith('Failed to sync history for failed on 2026-07-08:', 'offline');
});

test('workspace cleanup handles empty/successful/error results', async () => {
  const deps = setup('server');
  const task = deps.cron.schedule.mock.calls[0][1];
  await task();
  expect(deps.logger.log).not.toHaveBeenCalled();
  deps.sweepIdleSessionWorkspaces.mockResolvedValueOnce({ removed: ['expired'] });
  await task();
  expect(deps.logger.log).toHaveBeenCalledWith('[arcadia] Removed 1 expired demo workspace(s).');
  deps.sweepIdleSessionWorkspaces.mockRejectedValueOnce(new Error('cleanup failed'));
  await task();
  expect(deps.logger.error).toHaveBeenCalledWith('[arcadia] Demo workspace cleanup failed:', expect.any(Error));
});

test('scheduler handles stop immediately and accepted callbacks retain actual settlement', async () => {
  const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
  const lifecycle = createRuntimeLifecycle();
  const deps = setup('pi');
  const handles = [{ stop: jest.fn() }, { stop: jest.fn() }];
  deps.cron.schedule.mockClear().mockReturnValueOnce(handles[0]).mockReturnValueOnce(handles[1]);
  deps.runtime = { lifecycle };
  let release;
  deps.piClient.getJson.mockReturnValue(new Promise(resolve => { release = resolve; }));
  deps.getRegistryTerrariums.mockReturnValue([{ id: 'arbitrary', has_sensors: true }]);
  expect(startSchedulers(deps)).toEqual(handles);
  const task = deps.cron.schedule.mock.calls[0][1];
  const operation = task();
  const close = jest.fn();
  lifecycle.registerResource('consumer-resource', close);
  const result = lifecycle.shutdown('SIGTERM');
  expect(handles.every(handle => handle.stop.mock.calls.length === 1)).toBe(true);
  expect(task()).toBeUndefined();
  expect(close).not.toHaveBeenCalled();
  release([{ label: 'probe', temp_c: 22 }]); await operation;
  expect((await result).status).toBe('drained');
  expect(deps.writeSensorLogAtomic).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
  deps.cron.schedule.mockClear();
  expect(startSchedulers(deps)).toEqual([]);
  expect(deps.cron.schedule).not.toHaveBeenCalled();
});
