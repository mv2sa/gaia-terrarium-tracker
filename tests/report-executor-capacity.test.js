'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { createReportSupervisor } = require('../lib/report-executor/supervisor');
const { createExecutorTempDir, cleanupExecutorTempDir } = require('./helpers/report-executor-fixture');

describe('report-executor-capacity', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = createExecutorTempDir('sup-cap-');
  });

  afterEach(() => {
    cleanupExecutorTempDir(tempDir);
  });

  test('default capacity is 1 generation worker: rejects with REPORT_GENERATION_BUSY (503) when slot is occupied', async () => {
    let child1 = null;
    let job1Id = null;
    let job1Spool = null;

    const mockFork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn((msg) => {
        job1Id = msg.jobId;
        job1Spool = msg.payload.spoolDir;
      });
      child.kill = jest.fn((sig) => {
        child.exitCode = 0;
        child.signalCode = sig;
        child.emit('exit', 0, sig);
      });
      child1 = child;
      return child;
    };

    const supervisor = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: mockFork
    });

    // Start job 1 on scope-1
    const p1 = supervisor.generateLatestReport({
      scope: { id: 'scope-1', kind: 'enclosure' },
      reportId: 'rep-1'
    });

    // Try job 2 on scope-2 (different scope, but generation capacity = 1 is occupied)
    await expect(
      supervisor.generateLatestReport({
        scope: { id: 'scope-2', kind: 'enclosure' },
        reportId: 'rep-2'
      })
    ).rejects.toMatchObject({
      code: 'REPORT_GENERATION_BUSY',
      status: 503
    });

    // Finish job 1
    const wireContent = Buffer.from('{}');
    const wireSha = crypto.createHash('sha256').update(wireContent).digest('hex');
    fs.writeFileSync(path.join(job1Spool, 'wire.json'), wireContent, { mode: 0o600 });

    child1.emit('message', {
      type: 'complete',
      seq: 2,
      jobId: job1Id,
      manifest: {
        scopeId: 'scope-1',
        reportId: 'rep-1',
        wire: { name: 'wire.json', size: wireContent.length, sha256: wireSha }
      }
    });
    child1.exitCode = 0;
    child1.emit('exit', 0, null);
    const res1 = await p1;
    expect(res1.manifest.reportId).toBe('rep-1');
    await res1.releaseLease();
  });

  test('delayed child exit: retains manifest and does NOT resolve or free slot until actual exit', async () => {
    let childInstance = null;
    let resolved = false;
    let capturedJobId = null;
    let capturedSpool = null;

    const mockFork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn((msg) => {
        capturedJobId = msg.jobId;
        capturedSpool = msg.payload.spoolDir;
      });
      child.kill = jest.fn();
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
      scope: { id: 'scope-delay', kind: 'enclosure' },
      reportId: 'rep-delay'
    }).then((res) => {
      resolved = true;
      return res;
    });

    expect(capturedJobId).toBeTruthy();

    const wireContent = Buffer.from('{"delay":1}');
    const wireSha = crypto.createHash('sha256').update(wireContent).digest('hex');
    fs.writeFileSync(path.join(capturedSpool, 'wire.json'), wireContent, { mode: 0o600 });

    // Worker sends complete IPC
    childInstance.emit('message', {
      type: 'complete',
      seq: 2,
      jobId: capturedJobId,
      manifest: {
        scopeId: 'scope-delay',
        reportId: 'rep-delay',
        wire: { name: 'wire.json', size: wireContent.length, sha256: wireSha }
      }
    });

    // Ensure promise has not resolved yet (manifest received, but child still running!)
    await new Promise((r) => setImmediate(r));
    expect(resolved).toBe(false);

    // Concurrency slot is still occupied; new job must be rejected as busy
    await expect(
      supervisor.generateLatestReport({
        scope: { id: 'scope-other', kind: 'enclosure' },
        reportId: 'rep-other'
      })
    ).rejects.toMatchObject({ code: 'REPORT_GENERATION_BUSY' });

    // Now child emits actual exit
    childInstance.exitCode = 0;
    childInstance.emit('exit', 0, null);

    const result = await jobPromise;
    expect(resolved).toBe(true);
    expect(result.manifest.reportId).toBe('rep-delay');
    await result.releaseLease();
  });

  test('ignored SIGTERM: grace expiry sends SIGKILL and slot is freed only after actual exit', async () => {
    jest.useFakeTimers();

    const killCalls = [];
    const children = [];
    const settlements = [];
    let supervisor;

    const trackSettlement = (promise) => {
      const state = { settled: false, value: undefined, error: undefined };
      const settled = promise.then(
        value => { state.settled = true; state.value = value; },
        error => { state.settled = true; state.error = error; }
      );
      settlements.push(settled);
      return state;
    };

    try {
      const mockFork = () => {
        const child = new EventEmitter();
        child.exitCode = null;
        child.signalCode = null;
        child.killed = false;
        child.send = jest.fn();
        child.kill = jest.fn((sig) => {
          killCalls.push(sig);
          child.killed = true;
        });
        children.push(child);
        return child;
      };

      supervisor = createReportSupervisor({
        fs,
        path,
        spoolRoot: tempDir,
        fork: mockFork,
        wallBudgetMs: 50,
        gracePeriodMs: 100
      });

      const jobState = trackSettlement(supervisor.generateLatestReport({
        scope: { id: 'scope-kill', kind: 'enclosure' },
        reportId: 'rep-kill'
      }));
      const childInstance = children[0];

      // The wall deadline is exact: no termination before 50ms.
      await jest.advanceTimersByTimeAsync(49);
      expect(killCalls).toEqual([]);
      expect(jobState.settled).toBe(false);

      // At the deadline the supervisor sends SIGTERM, but grace has not elapsed.
      await jest.advanceTimersByTimeAsync(1);
      expect(killCalls).toEqual(['SIGTERM']);
      expect(jobState.settled).toBe(false);

      await jest.advanceTimersByTimeAsync(99);
      expect(killCalls).toEqual(['SIGTERM']);
      expect(jobState.settled).toBe(false);

      // The grace boundary escalates to SIGKILL without assuming process exit.
      await jest.advanceTimersByTimeAsync(1);
      expect(killCalls).toEqual(['SIGTERM', 'SIGKILL']);
      expect(jobState.settled).toBe(false);

      // Neither scope lock nor generation capacity is released by signaling alone.
      await expect(supervisor.generateLatestReport({
        scope: { id: 'scope-kill', kind: 'enclosure' },
        reportId: 'rep-new'
      })).rejects.toMatchObject({ code: 'REPORT_GENERATION_IN_PROGRESS' });
      await expect(supervisor.generateLatestReport({
        scope: { id: 'scope-other', kind: 'enclosure' },
        reportId: 'rep-other'
      })).rejects.toMatchObject({ code: 'REPORT_GENERATION_BUSY' });

      // SIGKILL is only a request: actual child exit settles the timeout and releases both locks.
      childInstance.exitCode = 137;
      childInstance.signalCode = 'SIGKILL';
      childInstance.emit('exit', 137, 'SIGKILL');
      await Promise.all(settlements);
      expect(jobState.error).toMatchObject({ code: 'REPORT_TIMEOUT' });

      // Reacquiring the same scope starts a new worker, proving capacity and scope locks were freed.
      const reacquiredState = trackSettlement(supervisor.generateLatestReport({
        scope: { id: 'scope-kill', kind: 'enclosure' },
        reportId: 'rep-reacquired'
      }));
      expect(children).toHaveLength(2);
      const reacquiredChild = children[1];
      reacquiredChild.exitCode = 1;
      reacquiredChild.emit('exit', 1, null);
      await Promise.all(settlements);
      expect(reacquiredState.error).toMatchObject({ code: 'REPORT_PROCESS_CRASHED' });
    } finally {
      try {
        // Ensure every child owned by this test exits before stopping the supervisor.
        for (const child of children) {
          if (child.exitCode === null && child.signalCode === null) {
            child.exitCode = 137;
            child.signalCode = 'SIGKILL';
            child.emit('exit', 137, 'SIGKILL');
          }
        }
        await Promise.all(settlements);
        if (supervisor) await supervisor.stop();
      } finally {
        jest.useRealTimers();
      }
    }
  });

  test('enforces scope presence and decode queue capacity limit', async () => {
    const mockFork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn();
      child.kill = jest.fn();
      return child;
    };

    const supervisor = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: mockFork,
      maxDecodeWorkers: 0
    });

    await expect(supervisor.decodeLatestReport({ scope: null })).rejects.toMatchObject({ code: 'REPORT_SCOPE_REQUIRED' });
    await expect(supervisor.inspectLatestMetadata({ scope: null })).rejects.toMatchObject({ code: 'REPORT_SCOPE_REQUIRED' });

    // Fill decode queue to 8
    for (let i = 0; i < 8; i++) {
      supervisor.decodeLatestReport({ scope: { id: `scope-q-${i}`, kind: 'enclosure' } }).catch(() => {});
    }

    // 9th must reject with REPORT_GENERATION_BUSY
    await expect(
      supervisor.decodeLatestReport({ scope: { id: 'scope-q-overflow', kind: 'enclosure' } })
    ).rejects.toMatchObject({ code: 'REPORT_GENERATION_BUSY', status: 503 });

    await supervisor.stop();
  });

  test('handles job spool creation failure gracefully', async () => {
    const mockFs = {
      ...fs,
      mkdirSync: (directory, ...args) => {
        if (directory !== tempDir) throw new Error('spool mkdir fail');
        return fs.mkdirSync(directory, ...args);
      }
    };
    const supervisor = createReportSupervisor({
      fs: mockFs,
      path,
      spoolRoot: tempDir,
      fork: jest.fn()
    });
    await expect(
      supervisor.generateLatestReport({ scope: { id: 'enc-spool-fail', kind: 'enclosure' } })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('stop() drains waiting tasks in decodeQueue', async () => {
    const supervisor = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: jest.fn(),
      maxDecodeWorkers: 0
    });
    const p1 = supervisor.decodeLatestReport({ scope: { id: 'enc-drain-1', kind: 'enclosure' } });
    const p2 = supervisor.decodeLatestReport({ scope: { id: 'enc-drain-2', kind: 'enclosure' } });
    await supervisor.stop();
    await expect(p1).rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });
    await expect(p2).rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });
  });
});
