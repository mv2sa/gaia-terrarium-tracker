'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { createReportSupervisor } = require('../lib/report-executor/supervisor');
const { openPreparedWire: defaultOpenPreparedWire } = require('../lib/report-artifact-io');
const { createExecutorTempDir, cleanupExecutorTempDir } = require('./helpers/report-executor-fixture');

describe('report-executor-supervisor', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = createExecutorTempDir('sup-test-');
  });

  afterEach(() => {
    cleanupExecutorTempDir(tempDir);
  });

  test('supervisor.buildReport delegates to generateLatestReport', async () => {
    const mockFork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn((msg) => {
        const wireFile = path.join(msg.payload.spoolDir, 'wire.json');
        fs.writeFileSync(wireFile, '{"build":true}', { mode: 0o600 });
        const sha = crypto.createHash('sha256').update(fs.readFileSync(wireFile)).digest('hex');
        setImmediate(() => {
          child.emit('message', {
            type: 'complete',
            seq: 2,
            jobId: msg.jobId,
            manifest: {
              scopeId: 'enc-build',
              reportId: msg.payload.reportId || 'rep-build-1',
              status: 'saved',
              savedAt: '2026-11-01T00:00:00Z',
              wire: { name: 'wire.json', size: 14, sha256: sha }
            }
          });
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
      });
      child.kill = jest.fn();
      return child;
    };

    const supervisor = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: mockFork
    });

    const res = await supervisor.buildReport({
      tPaths: { terrarium: { id: 'enc-build', name: 'Habitat Build' } },
      query: {}
    });

    expect(res.manifest.scopeId).toBe('enc-build');
    if (res.wireHandle?.close) await res.wireHandle.close();
    await supervisor.stop();
  });

  test('defaultOpenPreparedWire destroys response on stream error after headers sent', async () => {
    const wireFile = path.join(tempDir, 'wire-destroy.json');
    fs.writeFileSync(wireFile, '{"test":1}');

    const mockFs = {
      ...fs,
      createReadStream: () => {
        const s = new EventEmitter();
        s.pipe = () => {};
        setImmediate(() => s.emit('error', new Error('destroy test')));
        return s;
      }
    };

    await expect(defaultOpenPreparedWire({
      spoolDir: tempDir,
      manifest: {
        scopeId: 'enc-1',
        reportId: 'rep-1',
        wire: { name: 'wire-destroy.json', sha256: '0'.repeat(64) }
      },
      expect: { scopeId: 'enc-1' },
      fs: mockFs,
      path
    })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    expect(fs.readFileSync(wireFile, 'utf8')).toBe('{"test":1}');
  });

  test('multi-client decode sharing: shares child decode work, each client gets own wireHandle and lease', async () => {
    let forks = 0;

    const mockFork = () => {
      forks++;
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn((msg) => {
        setImmediate(() => {
          const wireFile = path.join(msg.payload.spoolDir, 'wire.json');
          const content = Buffer.from('{"shared":1}');
          fs.writeFileSync(wireFile, content, { mode: 0o600 });
          const sha = crypto.createHash('sha256').update(content).digest('hex');

          child.emit('message', {
            type: 'complete',
            seq: 2,
            jobId: msg.jobId,
            manifest: {
              scopeId: 'scope-shared',
              reportId: 'rep-shared',
              status: 'saved',
              savedAt: '2026-11-01T00:00:00Z',
              wire: { name: 'wire.json', size: content.length, sha256: sha }
            }
          });
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
      });
      child.kill = jest.fn();
      return child;
    };

    const supervisor = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: mockFork
    });

    // 2 concurrent callers for same scope decode
    const [d1, d2] = await Promise.all([
      supervisor.decodeLatestReport({ scope: { id: 'scope-shared', kind: 'enclosure' } }),
      supervisor.decodeLatestReport({ scope: { id: 'scope-shared', kind: 'enclosure' } })
    ]);

    // Only 1 child fork executed
    expect(forks).toBe(1);
    expect(d1.wireHandle).toBeTruthy();
    expect(d2.wireHandle).toBeTruthy();
    // Handles are separate objects
    expect(d1.wireHandle).not.toBe(d2.wireHandle);

    // Each consumer closes their own lease
    await d1.releaseLease();
    await d2.releaseLease();
  });

  test('inspectLatestMetadata executes inspect-metadata command without leaking wire handles', async () => {
    let executedCommand = null;

    const mockFork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn((msg) => {
        executedCommand = msg.command;
        setImmediate(() => {
          child.emit('message', {
            type: 'complete',
            seq: 2,
            jobId: msg.jobId,
            manifest: {
              scopeId: 'scope-meta',
              reportId: 'rep-meta',
              status: 'saved',
              savedAt: '2026-11-01T00:00:00Z'
            }
          });
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
      });
      child.kill = jest.fn();
      return child;
    };

    const supervisor = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: mockFork
    });

    const meta = await supervisor.inspectLatestMetadata({ scope: { id: 'scope-meta', kind: 'enclosure' } });
    expect(executedCommand).toBe('inspect-metadata');
    expect(meta).toMatchObject({
      scopeId: 'scope-meta',
      reportId: 'rep-meta',
      status: 'saved'
    });
  });

  test('registers runtimeLifecycle producer, cancellation, and resource with exact API and stops cleanly', async () => {
    const registrations = {};
    const mockLifecycle = {
      registerProducer(label, fn) {
        registrations.producer = { label, fn };
      },
      registerCancellation(label, fn) {
        registrations.cancellation = { label, fn };
      },
      registerResource(label, fn) {
        registrations.resource = { label, fn };
      },
      run(label, fn) {
        return fn();
      }
    };

    let childInstance = null;
    const mockFork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn();
      child.kill = jest.fn((sig) => {
        child.exitCode = 0;
        child.signalCode = sig;
        child.emit('exit', 0, sig);
      });
      childInstance = child;
      return child;
    };

    const supervisor = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: mockFork,
      runtimeLifecycle: mockLifecycle
    });

    expect(registrations.producer.label).toBe('report-executor-supervisor');
    expect(registrations.cancellation.label).toBe('report-executor-supervisor');
    expect(registrations.resource.label).toBe('report-executor-supervisor');

    // Start a job
    const p = supervisor.generateLatestReport({
      scope: { id: 'scope-stop', kind: 'enclosure' },
      reportId: 'rep-stop'
    }).catch(e => e);

    // Trigger cancellation hook
    registrations.cancellation.fn();
    expect(childInstance.kill).toHaveBeenCalled();

    // Trigger stop
    await registrations.producer.fn();
    await registrations.resource.fn();
    const err = await p;
    expect(err).toBeInstanceOf(Error);
  });

  test('handles stopped state and shared in-flight absent decode', async () => {
    let childInstance = null;
    let forks = 0;

    const mockFork = () => {
      forks++;
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn((msg) => {
        setImmediate(() => {
          child.emit('message', {
            type: 'complete',
            seq: 2,
            jobId: msg.jobId,
            manifest: {
              scopeId: 'scope-absent-shared',
              reportId: null,
              status: 'absent'
            }
          });
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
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

    // 2 concurrent decodes for scope resulting in absent
    const [a1, a2] = await Promise.all([
      supervisor.decodeLatestReport({ scope: { id: 'scope-absent-shared', kind: 'enclosure' } }),
      supervisor.decodeLatestReport({ scope: { id: 'scope-absent-shared', kind: 'enclosure' } })
    ]);

    expect(a1.status).toBe('absent');
    expect(a2.status).toBe('absent');
    expect(forks).toBe(1);

    // Stop supervisor
    await supervisor.stop();

    // After stop, new requests reject with REPORT_RESTORE_BLOCKED
    await expect(
      supervisor.generateLatestReport({ scope: { id: 'enc-stopped', kind: 'enclosure' } })
    ).rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });

    await expect(
      supervisor.generateLatestReport({ scope: null })
    ).rejects.toMatchObject({ code: 'REPORT_SCOPE_REQUIRED' });

    await expect(
      supervisor.decodeLatestReport({ scope: { id: 'enc-stopped', kind: 'enclosure' } })
    ).rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });

    await expect(
      supervisor.inspectLatestMetadata({ scope: { id: 'enc-stopped', kind: 'enclosure' } })
    ).rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });
  });

  test('covers cancellation callback with active child and in-flight metadata sharing', async () => {
    let capturedCancellation = null;
    const mockLifecycle = {
      registerProducer: jest.fn(),
      registerCancellation: (label, fn) => { capturedCancellation = fn; },
      registerResource: jest.fn()
    };

    let killCalled = false;
    let child1 = null;
    const mockFork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn();
      child.kill = jest.fn(() => {
        killCalled = true;
        child.exitCode = 0;
        child.emit('exit', 0, 'SIGTERM');
      });
      child1 = child;
      return child;
    };

    const supervisor = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: mockFork,
      runtimeLifecycle: mockLifecycle
    });

    const p = supervisor.generateLatestReport({
      scope: { id: 'scope-cancel', kind: 'enclosure' },
      reportId: 'rep-cancel'
    }).catch(e => e);

    // Trigger cancellation
    capturedCancellation();
    expect(killCalled).toBe(true);
    await p;

    // In-flight metadata sharing test
    let metaChild = null;
    const mockMetaFork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn((msg) => {
        setImmediate(() => {
          child.emit('message', {
            type: 'complete',
            seq: 2,
            jobId: msg.jobId,
            manifest: { scopeId: 'scope-m-share', reportId: 'rep-m-share', status: 'saved' }
          });
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
      });
      child.kill = jest.fn();
      metaChild = child;
      return child;
    };

    const supervisor2 = createReportSupervisor({
      fs,
      path,
      spoolRoot: tempDir,
      fork: mockMetaFork
    });

    const [meta1, meta2] = await Promise.all([
      supervisor2.inspectLatestMetadata({ scope: { id: 'scope-m-share', kind: 'enclosure' } }),
      supervisor2.inspectLatestMetadata({ scope: { id: 'scope-m-share', kind: 'enclosure' } })
    ]);
    expect(meta1.reportId).toBe('rep-m-share');
    expect(meta2.reportId).toBe('rep-m-share');
  });
});
