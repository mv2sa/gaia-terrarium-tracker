'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const {
  createReportSupervisor,
  buildSanitizedEnv
} = require('../lib/report-executor/supervisor');
const { createExecutorTempDir, cleanupExecutorTempDir } = require('./helpers/report-executor-fixture');

describe('report-executor-protocol', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = createExecutorTempDir('sup-proto-');
  });

  afterEach(() => {
    cleanupExecutorTempDir(tempDir);
  });

  test('buildSanitizedEnv strips sensitive environment keys and retains safe ones', () => {
    const rawEnv = {
      PATH: '/bin:/usr/bin',
      NODE_ENV: 'test',
      TZ: 'Etc/UTC',
      SUPER_SECRET_TOKEN: 'secret123',
      DATABASE_PASSWORD: 'pass',
      TIMELAPSE_HOST_DIR: '/timelapse'
    };

    const sanitized = buildSanitizedEnv(rawEnv);
    expect(sanitized.PATH).toBe('/bin:/usr/bin');
    expect(sanitized.NODE_ENV).toBe('test');
    expect(sanitized.TZ).toBe('Etc/UTC');
    expect(sanitized.TIMELAPSE_HOST_DIR).toBe('/timelapse');
    expect(sanitized.SUPER_SECRET_TOKEN).toBeUndefined();
    expect(sanitized.DATABASE_PASSWORD).toBeUndefined();
  });

  test('terminates child and rejects with IPC_PROTOCOL_ERROR on out-of-order seq or jobId mismatch', async () => {
    let killed = false;
    let childInstance = null;

    const mockFork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn();
      child.kill = jest.fn(() => {
        killed = true;
        child.exitCode = 1;
        child.emit('exit', 1, 'SIGKILL');
      });
      childInstance = child;
      return child;
    };

    const supervisor = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: mockFork
    });

    const jobPromise = supervisor.generateLatestReport({
      scope: { id: 'scope-ipc', kind: 'enclosure' },
      reportId: 'rep-ipc'
    });

    // Message with mismatched jobId
    childInstance.emit('message', {
      type: 'progress',
      seq: 1,
      jobId: 'wrong-job-id',
      entry: { pct: 10 }
    });

    await expect(jobPromise).rejects.toMatchObject({ code: 'IPC_PROTOCOL_ERROR' });
    expect(killed).toBe(true);
  });

  test('terminates child and rejects on manifest scope mismatch', async () => {
    let childInstance = null;
    let capturedJobId = null;

    const mockFork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn((msg) => {
        capturedJobId = msg.jobId;
      });
      child.kill = jest.fn(() => {
        child.exitCode = 1;
        child.emit('exit', 1, 'SIGKILL');
      });
      childInstance = child;
      return child;
    };

    const supervisor = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: mockFork
    });

    const jobPromise = supervisor.generateLatestReport({
      scope: { id: 'scope-expected', kind: 'enclosure' },
      reportId: 'rep-expected'
    });

    childInstance.emit('message', {
      type: 'complete',
      seq: 2,
      jobId: capturedJobId,
      manifest: {
        scopeId: 'scope-wrong', // Wrong scope!
        reportId: 'rep-expected',
        wire: { name: 'wire.json', size: 10, sha256: '0'.repeat(64) }
      }
    });

    await expect(jobPromise).rejects.toMatchObject({ code: 'IPC_PROTOCOL_ERROR' });
  });

  test('terminates child and rejects on manifest reportId mismatch', async () => {
    let childInstance = null;
    let capturedJobId = null;

    const mockFork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn((msg) => {
        capturedJobId = msg.jobId;
      });
      child.kill = jest.fn(() => {
        child.exitCode = 1;
        child.emit('exit', 1, 'SIGKILL');
      });
      childInstance = child;
      return child;
    };

    const supervisor = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: mockFork
    });

    const jobPromise = supervisor.generateLatestReport({
      scope: { id: 'scope-expected', kind: 'enclosure' },
      reportId: 'rep-expected'
    });

    childInstance.emit('message', {
      type: 'complete',
      seq: 2,
      jobId: capturedJobId,
      manifest: {
        scopeId: 'scope-expected',
        reportId: 'rep-wrong-id', // Wrong reportId!
        wire: { name: 'wire.json', size: 10, sha256: '0'.repeat(64) }
      }
    });

    await expect(jobPromise).rejects.toMatchObject({ code: 'IPC_PROTOCOL_ERROR' });
  });

  test('handles worker IPC error message, malformed string, and child error event', async () => {
    let capturedJobId = null;
    let childInstance = null;

    const mockFork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn((msg) => {
        capturedJobId = msg.jobId;
      });
      child.kill = jest.fn(() => {
        child.exitCode = 1;
        child.emit('exit', 1, null);
      });
      childInstance = child;
      return child;
    };

    const supervisor = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: mockFork
    });

    const p = supervisor.generateLatestReport({
      scope: { id: 'scope-err', kind: 'enclosure' },
      reportId: 'rep-err'
    });

    childInstance.emit('message', {
      type: 'error',
      seq: 2,
      jobId: capturedJobId,
      error: { code: 'REPORT_VALIDATION_FAILED', message: 'Invalid report' }
    });

    childInstance.emit('exit', 1, null);
    await expect(p).rejects.toMatchObject({ code: 'REPORT_VALIDATION_FAILED' });
  });

  test('handles malformed raw IPC string by terminating child with IPC_PROTOCOL_ERROR', async () => {
    let childInstance = null;
    const mockFork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn();
      child.kill = jest.fn(() => {
        child.exitCode = 1;
        child.emit('exit', 1, null);
      });
      childInstance = child;
      return child;
    };

    const supervisor = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: mockFork
    });

    const p = supervisor.generateLatestReport({
      scope: { id: 'enc-malformed', kind: 'enclosure' },
      reportId: 'rep-mal'
    });

    childInstance.emit('message', '{ invalid json syntax');
    await expect(p).rejects.toMatchObject({ code: 'IPC_PROTOCOL_ERROR' });
  });

  test('handles spawn failure and send failure gracefully', async () => {
    const failingFork = () => {
      throw new Error('EACCES');
    };

    const supervisor1 = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: failingFork
    });

    await expect(
      supervisor1.generateLatestReport({ scope: { id: 'enc-fail', kind: 'enclosure' } })
    ).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });

    const failingSendFork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn(() => { throw new Error('send fail'); });
      child.kill = jest.fn(() => {
        child.exitCode = 1;
        child.emit('exit', 1, null);
      });
      return child;
    };

    const supervisor2 = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: failingSendFork
    });

    await expect(
      supervisor2.generateLatestReport({ scope: { id: 'enc-send-fail', kind: 'enclosure' } })
    ).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
  });
});
