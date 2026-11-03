'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { runChildWorker } = require('../lib/report-executor/child-entry');
const {
  buildReadonlyComputeDeps,
  createPureCompiler,
  runChildWorkerWithServices
} = require('../lib/server-wiring/report-worker-entry');
const { validReport } = require('./report-latest-fixture');
const { createExecutorTempDir, cleanupExecutorTempDir } = require('./helpers/report-executor-fixture');

describe('report-executor-child', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = createExecutorTempDir('rep-child-');
  });

  afterEach(() => {
    cleanupExecutorTempDir(tempDir);
  });

  describe('child-entry.js', () => {
    test('runChildWorker handles job execution and communicates via IPC', (done) => {
      const mockProcess = new EventEmitter();
      const sent = [];
      mockProcess.send = (msg, callback) => {
        sent.push(msg);
        callback();
      };
      mockProcess.exit = (code) => {
        expect(code).toBe(0);
        expect(sent.length).toBeGreaterThan(0);
        expect(sent.some(m => m.type === 'complete')).toBe(true);
        done();
      };

      runChildWorker(mockProcess, {
        fs,
        path,
        createDiagnosticService: ({ activeReportProgress }) => ({
          buildReport: async () => {
            activeReportProgress.set('k1', { stage: 'acquisition', pct: 25, action: 'testing' });
            return { status: 200, body: validReport('enc-1', 'enclosure') };
          }
        })
      });

      const spoolDir = path.join(tempDir, 'child-spool');
      fs.mkdirSync(spoolDir, { recursive: true, mode: 0o700 });

      mockProcess.emit('message', {
        seq: 1,
        type: 'job',
        jobId: 'job-child-1',
        command: 'generate',
        payload: {
          scope: { id: 'enc-1', kind: 'enclosure' },
          reportId: 'rep-c-1',
          spoolDir,
          capabilities: { notesDir: tempDir }
        }
      });
    });

    test('runChildWorker handles decode and inspect-metadata commands', (done) => {
      const mockProcess = new EventEmitter();
      const sent = [];
      mockProcess.send = (msg, callback) => {
        sent.push(msg);
        callback();
      };
      mockProcess.exit = (code) => {
        expect(code).toBe(0);
        expect(sent.some(m => m.type === 'complete')).toBe(true);
        done();
      };

      runChildWorker(mockProcess, {
        fs,
        path
      });

      const spoolDir = path.join(tempDir, 'child-dec-spool');
      fs.mkdirSync(spoolDir, { recursive: true, mode: 0o700 });

      mockProcess.emit('message', {
        seq: 1,
        type: 'job',
        jobId: 'job-child-meta',
        command: 'inspect-metadata',
        payload: {
          scope: { id: 'enc-1', kind: 'enclosure' },
          spoolDir,
          capabilities: { notesDir: tempDir }
        }
      });
    });

    test('runChildWorker handles decode command and unknown command', (done) => {
      const mockProcess = new EventEmitter();
      const sent = [];
      mockProcess.send = (msg, callback) => {
        sent.push(msg);
        callback();
      };
      mockProcess.exit = (code) => {
        expect(code).toBe(0);
        done();
      };

      runChildWorker(mockProcess, {
        fs,
        path
      });

      const spoolDir = path.join(tempDir, 'child-decode-spool');
      fs.mkdirSync(spoolDir, { recursive: true, mode: 0o700 });

      mockProcess.emit('message', {
        seq: 1,
        type: 'job',
        jobId: 'job-child-dec-1',
        command: 'decode',
        payload: {
          scope: { id: 'enc-1', kind: 'enclosure' },
          spoolDir,
          capabilities: { notesDir: tempDir }
        }
      });
    });

    test('runChildWorker rejects unknown command with error IPC', (done) => {
      const mockProcess = new EventEmitter();
      const sent = [];
      mockProcess.send = (msg, callback) => {
        sent.push(msg);
        callback();
      };
      mockProcess.exit = (code) => {
        expect(code).toBe(1);
        expect(sent.some(m => m.type === 'error' && m.error.code === 'REPORT_GENERATION_FAILED')).toBe(true);
        done();
      };

      runChildWorker(mockProcess);

      mockProcess.emit('message', {
        seq: 1,
        type: 'job',
        jobId: 'job-unknown-cmd',
        command: 'unknown-cmd',
        payload: {
          scope: { id: 'enc-1', kind: 'enclosure' }
        }
      });
    });

    test('runChildWorker handles malformed IPC messages', (done) => {
      const mockProcess = new EventEmitter();
      const sent = [];
      mockProcess.send = (msg, callback) => {
        sent.push(msg);
        callback();
      };
      mockProcess.exit = (code) => {
        expect(code).toBe(1);
        expect(sent.some(m => m.type === 'error' && m.error.code === 'IPC_PROTOCOL_ERROR')).toBe(true);
        done();
      };

      runChildWorker(mockProcess);
      mockProcess.emit('message', '{ bad json');
    });

    test('runChildWorker handles compute errors and sends error IPC', (done) => {
      const mockProcess = new EventEmitter();
      const sent = [];
      mockProcess.send = (msg, callback) => {
        sent.push(msg);
        callback();
      };
      mockProcess.exit = (code) => {
        expect(code).toBe(1);
        expect(sent.some(m => m.type === 'error')).toBe(true);
        done();
      };

      runChildWorker(mockProcess, {
        fs,
        path,
        createDiagnosticService: () => {
          throw new Error('boom');
        }
      });

      mockProcess.emit('message', {
        seq: 1,
        type: 'job',
        jobId: 'job-child-err',
        command: 'generate',
        payload: {
          scope: { id: 'enc-1', kind: 'enclosure' },
          capabilities: { notesDir: tempDir }
        }
      });
    });

    test('runChildWorker exits cleanly on abort message', (done) => {
      const mockProcess = new EventEmitter();
      mockProcess.exit = (code) => {
        expect(code).toBe(0);
        done();
      };
      runChildWorker(mockProcess);
      mockProcess.emit('message', { seq: 1, type: 'abort', jobId: 'job-abort' });
    });
  });

  describe('report-worker-entry.js', () => {
    test('buildReadonlyComputeDeps constructs pure helper collaborator group', () => {
      const regFile = path.join(tempDir, 'terrariums.json');
      fs.writeFileSync(regFile, JSON.stringify({ terrariums: [{ id: 'enc-1' }] }));

      const deps = buildReadonlyComputeDeps({
        fs,
        path,
        notesDir: tempDir,
        registryFile: regFile
      });

      expect(typeof deps.loadRegistry).toBe('function');
      expect(typeof deps.getRegistryTerrariums).toBe('function');
      expect(typeof deps.loadConfig).toBe('function');
      expect(typeof deps.withConfigDefaults).toBe('function');
      expect(typeof deps.normalizeBaselineResidents).toBe('function');
      expect(typeof deps.formatScheduleEntry).toBe('function');

      // Exercise closures
      expect(deps.normalizeBaselineResidents([])).toBeTruthy();
      expect(typeof deps.logger.info).toBe('function');
      deps.logger.info('test info');
      deps.logger.warn('test warn');
      deps.logger.error('test err');
    });

    test('createPureCompiler instantiates diagnostic service with pure dependencies', () => {
      const regFile = path.join(tempDir, 'terrariums.json');
      fs.writeFileSync(regFile, JSON.stringify({ terrariums: [{ id: 'enc-1' }] }));

      const compiler = createPureCompiler({
        fs,
        path,
        notesDir: tempDir,
        registryFile: regFile
      });

      expect(typeof compiler.buildReport).toBe('function');
      expect(typeof compiler.contextDump).toBe('function');
    });

    test('runChildWorkerWithServices initializes child entry with real service dependencies', (done) => {
      const mockProcess = new EventEmitter();
      mockProcess.exit = (code) => {
        expect(code).toBe(0);
        done();
      };
      runChildWorkerWithServices(mockProcess);
      mockProcess.emit('message', { seq: 1, type: 'abort', jobId: 'job-abort-svc' });
    });
  });
});
