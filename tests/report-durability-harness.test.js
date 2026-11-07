'use strict';

const { EventEmitter } = require('events');
const { startReportDurabilityServer } = require('./helpers/report-durability-server');

const options = { notesDir: '/fixture/notes', registryFile: '/fixture/registry', spoolRoot: '/fixture/spool',
  dbPath: '/fixture/authority.db', terrariumId: 'fixture-a', asOf: '2026-11-07T03:02:36Z' };
const worker = () => Object.assign(new EventEmitter(), { pid: 123456, connected: true, exitCode: null, signalCode: null, send: jest.fn() });
const exit = (child, code, signal = null) => { child.exitCode = code; child.signalCode = signal; child.emit('exit', code, signal); child.emit('close', code, signal); };

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

test('readiness timeout waits for owned termination and never sends fixture data', async () => {
  const child = worker(); const killGroup = jest.fn((_pid, signal) => exit(child, null, signal));
  const result = startReportDurabilityServer({ ...options, originalSourceBytes: Buffer.from('private-sentinel') }, {
    forkImpl: () => child, killGroup, startupMs: 20000
  }).catch(error => error);
  expect(child.send.mock.calls[0][0].options).toEqual(options);
  await jest.advanceTimersByTimeAsync(20000);
  expect(await result).toMatchObject({ message: 'Durability server readiness deadline exceeded.' });
  expect(killGroup).toHaveBeenCalledWith(child.pid, 'SIGTERM');
  expect(jest.getTimerCount()).toBe(0);
});

test('spawn error and close without exit settle readiness without inventing a PID', async () => {
  const child = worker(); child.pid = undefined; child.connected = false;
  const killGroup = jest.fn();
  const result = startReportDurabilityServer(options, { forkImpl: () => child, killGroup }).catch(error => error);
  child.emit('error', new Error('private-sentinel')); child.emit('close', -2, null);
  expect(await result).toMatchObject({ message: 'Durability server failed to start.' });
  expect(killGroup).not.toHaveBeenCalled(); expect(jest.getTimerCount()).toBe(0);
});

test('a control timeout is bounded and cleanup remains idempotent', async () => {
  const child = worker(); const killGroup = jest.fn();
  const starting = startReportDurabilityServer(options, { forkImpl: () => child, killGroup });
  child.emit('message', { type: 'ready', baseURL: 'http://127.0.0.1:1', pid: child.pid });
  const server = await starting;
  const pending = server.control({ compilerFault: true }).catch(error => error);
  await jest.advanceTimersByTimeAsync(10000);
  expect(await pending).toMatchObject({ message: 'Durability control reply deadline exceeded.' });
  child.send.mockImplementation(() => exit(child, 0));
  await server.stop(); await server.stop();
  expect(child.send.mock.lastCall[0]).toEqual({ type: 'stop' });
  expect(killGroup).not.toHaveBeenCalled(); expect(jest.getTimerCount()).toBe(0);
});

test('exit rejects pending control instead of leaving an unresolved operation', async () => {
  const child = worker();
  const starting = startReportDurabilityServer(options, { forkImpl: () => child });
  child.emit('message', { type: 'ready', baseURL: 'http://127.0.0.1:1', pid: child.pid });
  const server = await starting;
  const pending = server.stats().catch(error => error);
  exit(child, 0);
  expect(await pending).toMatchObject({ message: 'Durability server stopped before its reply.' });
  await server.stop(); expect(jest.getTimerCount()).toBe(0);
});
