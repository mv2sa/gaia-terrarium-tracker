'use strict';

const { installDatasetIoObservation } = require('./helpers/blue-whale-c06b-profile-io');

const constants = Object.freeze({
  O_RDONLY: 0,
  O_DIRECTORY: 1,
  O_NOFOLLOW: 2,
  O_CREAT: 4,
  O_EXCL: 8,
  O_WRONLY: 16
});

function makeFakeFs(trace = []) {
  return {
    constants,
    openSync(...args) { trace.push(['openSync', this]); return 7; },
    closeSync(...args) { trace.push(['closeSync', this]); },
    readSync(_fd, _buffer, _offset, length) { trace.push(['readSync', this]); return Math.min(length, 3); },
    writeSync(_fd, _buffer, _offset, length) { trace.push(['writeSync', this]); return Math.min(length, 2); },
    fsyncSync() { trace.push(['fsyncSync', this]); },
    fstatSync() { trace.push(['fstatSync', this]); return {}; },
    lstatSync() { trace.push(['lstatSync', this]); return {}; },
    realpathSync(value) { trace.push(['realpathSync', this]); return value; }
  };
}

describe('dataset I/O profile observation helper', () => {
  test('forwards options except for the injected fs port and preserves the exact handle', async () => {
    const trace = [];
    const baseFs = makeFakeFs(trace);
    let dynamicallyPatchedOpenCalls = 0;
    const datasetHandle = { entries: [{}, {}] };
    const originalOptions = {
      archivePath: '/private/archive.zip',
      passphrase: 'private-passphrase',
      marker: { unchanged: true },
      fsImpl: baseFs
    };
    const originalKeys = Object.keys(originalOptions);
    const receiver = { operationReceiver: true };
    let receivedOptions;
    let receivedExtra;
    const datasetModule = {
      async openEncryptedRestoreDataset(options, extra) {
        receivedOptions = options;
        receivedExtra = extra;
        expect(this).toBe(receiver);
        options.fsImpl.openSync('/private/archive.zip');
        options.fsImpl.readSync(7, Buffer.alloc(8), 0, 8, 0);
        options.fsImpl.writeSync(7, Buffer.alloc(8), 0, 8, 0);
        options.fsImpl.fstatSync(7);
        options.fsImpl.lstatSync('/private');
        options.fsImpl.realpathSync('/private');
        options.fsImpl.fsyncSync(7);
        return datasetHandle;
      }
    };
    const originalFactory = datasetModule.openEncryptedRestoreDataset;
    let clock = 0;
    let phase = 'profile:dataset-open';
    const observation = installDatasetIoObservation({
      datasetModule,
      fsImpl: baseFs,
      currentPhase: () => phase,
      now: () => { const time = clock; clock += 5; return time; }
    });
    baseFs.openSync = function patchedAfterInstall(...args) {
      dynamicallyPatchedOpenCalls++;
      trace.push(['dynamic-openSync', this]);
      return 9;
    };

    try {
      const returned = await datasetModule.openEncryptedRestoreDataset.call(receiver, originalOptions, 'extra-argument');
      expect(returned).toBe(datasetHandle);
      expect(receivedOptions.archivePath).toBe(originalOptions.archivePath);
      expect(receivedOptions.passphrase).toBe(originalOptions.passphrase);
      expect(receivedOptions.marker).toBe(originalOptions.marker);
      expect(receivedOptions.fsImpl).not.toBe(baseFs);
      expect(receivedExtra).toBe('extra-argument');
      expect(originalOptions.fsImpl).toBe(baseFs);
      expect(Object.keys(originalOptions)).toEqual(originalKeys);
      expect(dynamicallyPatchedOpenCalls).toBe(1);
      expect(trace.filter(row => row[1] === baseFs).length).toBeGreaterThan(0);

      phase = 'profile:verified-use';
      receivedOptions.fsImpl.closeSync(7);
      receivedOptions.fsImpl.fsyncSync(7);

      const report = observation.report();
      expect(report.phases['profile:dataset-open']).toEqual({
        openingCalls: 1,
        openingSuccess: 1,
        openingFailure: 0,
        authenticatedEntries: 2,
        openElapsedMs: expect.any(Number),
        firstFsyncMemory: {
          rss: expect.any(Number),
          heapUsed: expect.any(Number),
          heapTotal: expect.any(Number),
          external: expect.any(Number),
          arrayBuffers: expect.any(Number),
          maxRssBytes: expect.any(Number)
        },
        stages: {
          datasetOpening: {
            openCalls: 1,
            closeCalls: 0,
            readCalls: 1,
            readBytes: 3,
            writeCalls: 1,
            writeBytes: 2,
            fsyncCalls: 1,
            fsyncTotalMs: 5,
            fsyncMaxMs: 5,
            statCalls: 2,
            realpathCalls: 1
          },
          verifiedSourceUse: {
            openCalls: 0,
            closeCalls: 1,
            readCalls: 0,
            readBytes: 0,
            writeCalls: 0,
            writeBytes: 0,
            fsyncCalls: 1,
            fsyncTotalMs: 5,
            fsyncMaxMs: 5,
            statCalls: 0,
            realpathCalls: 0
          }
        }
      });
      expect(report.phases['profile:dataset-open'].firstFsyncMemory.rss).toBeGreaterThan(0);
      expect(report.phases['profile:verified-use']).toBeUndefined();

      report.phases['profile:dataset-open'].stages.datasetOpening.readBytes = -1;
      expect(observation.report().phases['profile:dataset-open'].stages.datasetOpening.readBytes).toBe(3);
      report.phases['profile:dataset-open'].firstFsyncMemory.rss = -1;
      expect(observation.report().phases['profile:dataset-open'].firstFsyncMemory.rss).not.toBe(-1);
      const json = JSON.stringify(observation.report());
      expect(json).not.toContain('/private/archive.zip');
      expect(json).not.toContain('private-passphrase');
      expect(json).not.toContain('extra-argument');
      expect(Buffer.byteLength(json)).toBeLessThan(16 * 1024);
      expect(originalFactory).not.toBe(datasetModule.openEncryptedRestoreDataset);
    } finally {
      observation.restore();
    }
    expect(datasetModule.openEncryptedRestoreDataset).toBe(originalFactory);
  });

  test('factory and fsync failures retain original error identity without recording error text', async () => {
    const baseFs = makeFakeFs();
    const factoryFailure = new Error('secret-factory-error');
    const fsyncFailure = new Error('secret-fsync-error');
    let mode = 'factory';
    baseFs.fsyncSync = function fakeFsync() {
      if (mode === 'fsync') throw fsyncFailure;
    };
    const datasetModule = {
      async openEncryptedRestoreDataset(options) {
        options.fsImpl.fsyncSync(3);
        if (mode === 'factory') throw factoryFailure;
        return { entries: [] };
      }
    };
    let clock = 0;
    const observation = installDatasetIoObservation({
      datasetModule,
      fsImpl: baseFs,
      currentPhase: () => 'preview:decode',
      now: () => { const value = clock; clock += 7; return value; }
    });
    try {
      await expect(datasetModule.openEncryptedRestoreDataset({ archivePath: '/private/failure.zip' }))
        .rejects.toBe(factoryFailure);
      const phase = observation.report().phases['preview:decode'];
      expect(phase).toMatchObject({ openingCalls: 1, openingSuccess: 0, openingFailure: 1, authenticatedEntries: 0 });
      expect(phase.openElapsedMs).toBeGreaterThan(0);
      expect(phase.stages.datasetOpening.fsyncCalls).toBe(1);
      expect(phase.stages.datasetOpening.fsyncTotalMs).toBe(7);
      expect(phase.stages.datasetOpening.fsyncMaxMs).toBe(7);

      mode = 'fsync';
      await expect(datasetModule.openEncryptedRestoreDataset({ archivePath: '/private/fsync-failure.zip' }))
        .rejects.toBe(fsyncFailure);
      const afterFsyncFailure = observation.report().phases['preview:decode'];
      expect(afterFsyncFailure).toMatchObject({ openingCalls: 2, openingSuccess: 0, openingFailure: 2 });
      expect(afterFsyncFailure.stages.datasetOpening.fsyncCalls).toBe(2);
      expect(afterFsyncFailure.stages.datasetOpening.fsyncTotalMs).toBe(14);
      expect(JSON.stringify(observation.report())).not.toContain('secret-factory-error');
      expect(JSON.stringify(observation.report())).not.toContain('secret-fsync-error');
      expect(JSON.stringify(observation.report())).not.toContain('/private/failure.zip');
      expect(JSON.stringify(observation.report())).not.toContain('/private/fsync-failure.zip');
    } finally {
      observation.restore();
    }
  });

  test('failure after fsync forwards its original filesystem error and restores only its own export', async () => {
    const baseFs = makeFakeFs();
    const fsyncFailure = Object.assign(new Error('secret-storage-failure'), { code: 'EIO' });
    baseFs.fsyncSync = function fakeFsync() { throw fsyncFailure; };
    const datasetModule = {
      async openEncryptedRestoreDataset(options) {
        options.fsImpl.fsyncSync(4);
        return { entries: [] };
      }
    };
    const originalFactory = datasetModule.openEncryptedRestoreDataset;
    let clock = 0;
    const observation = installDatasetIoObservation({
      datasetModule,
      fsImpl: baseFs,
      currentPhase: () => 'apply:operation',
      now: () => { const value = clock; clock += 3; return value; }
    });
    let caught;
    try {
      try { await datasetModule.openEncryptedRestoreDataset({}); }
      catch (error) { caught = error; }
      expect(caught).toBe(fsyncFailure);
      expect(observation.report().phases['apply:operation']).toMatchObject({
        openingCalls: 1,
        openingSuccess: 0,
        openingFailure: 1,
        authenticatedEntries: 0,
        stages: { datasetOpening: { fsyncCalls: 1, fsyncTotalMs: 3, fsyncMaxMs: 3 } }
      });

      const replacement = async () => ({ replacement: true });
      datasetModule.openEncryptedRestoreDataset = replacement;
      observation.restore();
      expect(datasetModule.openEncryptedRestoreDataset).toBe(replacement);

      const secondModule = { openEncryptedRestoreDataset: originalFactory };
      const second = installDatasetIoObservation({ datasetModule: secondModule, fsImpl: baseFs });
      second.restore();
      second.restore();
      expect(secondModule.openEncryptedRestoreDataset).toBe(originalFactory);
    } finally {
      observation.restore();
    }
  });

  test('static phase labels are validated and overflow is folded into a bounded other bucket', async () => {
    const datasetModule = { async openEncryptedRestoreDataset() { return { entries: [] }; } };
    let phase = '/private/path/with-secret';
    const observation = installDatasetIoObservation({
      datasetModule,
      fsImpl: makeFakeFs(),
      currentPhase: () => phase
    });
    try {
      await datasetModule.openEncryptedRestoreDataset({});
      for (let index = 0; index < 20; index++) {
        phase = `phase-${index}`;
        await datasetModule.openEncryptedRestoreDataset({});
      }
      const report = observation.report();
      expect(report.phases.other.openingCalls).toBe(5);
      expect(Object.keys(report.phases)).toHaveLength(17);
      expect(JSON.stringify(report)).not.toContain('/private/path/with-secret');
      expect(JSON.stringify(report)).not.toContain('phase-19');
      expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThan(16 * 1024);
      expect(report.phases.other.firstFsyncMemory).toBeNull();
    } finally { observation.restore(); }
  });

  test('captures first memory sample before base fsync and bounds supplier to exactly one call across 5000 fsyncs', async () => {
    const trace = [];
    let baseFsFsyncCalls = 0;
    const baseFs = makeFakeFs();
    baseFs.fsyncSync = function fakeFsync(...args) {
      baseFsFsyncCalls++;
      trace.push(['baseFsync', baseFsFsyncCalls]);
    };
    let supplierCalls = 0;
    let baseFsCallsAtSample = null;
    const mockSample = {
      rss: 104857600,
      heapUsed: 52428800,
      heapTotal: 73400320,
      external: 2097152,
      arrayBuffers: 1048576,
      maxRssBytes: 157286400
    };
    const supplier = jest.fn(() => {
      supplierCalls++;
      trace.push(['memorySupplier', supplierCalls]);
      baseFsCallsAtSample = baseFsFsyncCalls;
      return mockSample;
    });

    const datasetModule = {
      async openEncryptedRestoreDataset(options) {
        for (let i = 0; i < 5000; i++) {
          options.fsImpl.fsyncSync(10);
        }
        return { entries: [{}, {}, {}] };
      }
    };

    let clock = 0;
    const observation = installDatasetIoObservation({
      datasetModule,
      fsImpl: baseFs,
      currentPhase: () => 'batch:fsync-5000',
      now: () => { const t = clock; clock += 2; return t; },
      memorySupplier: supplier
    });

    try {
      const handle = await datasetModule.openEncryptedRestoreDataset({});
      expect(handle.entries).toHaveLength(3);
      expect(supplier).toHaveBeenCalledTimes(1);
      expect(baseFsFsyncCalls).toBe(5000);
      expect(baseFsCallsAtSample).toBe(0);
      expect(trace[0]).toEqual(['memorySupplier', 1]);
      expect(trace[1]).toEqual(['baseFsync', 1]);

      const report = observation.report();
      const phaseData = report.phases['batch:fsync-5000'];
      expect(phaseData.stages.datasetOpening.fsyncCalls).toBe(5000);
      expect(phaseData.stages.datasetOpening.fsyncTotalMs).toBe(10000);
      expect(phaseData.stages.datasetOpening.fsyncMaxMs).toBe(2);
      expect(phaseData.firstFsyncMemory).toEqual(mockSample);
    } finally {
      observation.restore();
    }
  });

  test('retains allowlisted exact numeric fields only, strips sensitive extras, and detaches memory snapshots', async () => {
    const baseFs = makeFakeFs();
    const sourceSample = {
      rss: 123456,
      heapUsed: 65432,
      heapTotal: 98765,
      external: 4321,
      arrayBuffers: 1234,
      maxRssBytes: 234567,
      secretKey: 'top-secret-signing-key',
      credentialPath: '/vault/keys/sensitive.pem',
      leakedObject: { inside: true },
      nestedArray: [1, 2, 3]
    };

    const datasetModule = {
      async openEncryptedRestoreDataset(options) {
        options.fsImpl.fsyncSync(1);
        return { entries: [] };
      }
    };

    const observation = installDatasetIoObservation({
      datasetModule,
      fsImpl: baseFs,
      currentPhase: () => 'secure:filter',
      memorySupplier: () => sourceSample
    });

    try {
      await datasetModule.openEncryptedRestoreDataset({});

      sourceSample.rss = 999999999;
      sourceSample.maxRssBytes = -1;

      const report1 = observation.report();
      const phase1 = report1.phases['secure:filter'];
      expect(phase1.firstFsyncMemory).toEqual({
        rss: 123456,
        heapUsed: 65432,
        heapTotal: 98765,
        external: 4321,
        arrayBuffers: 1234,
        maxRssBytes: 234567
      });
      expect(Object.keys(phase1.firstFsyncMemory)).toEqual([
        'rss', 'heapUsed', 'heapTotal', 'external', 'arrayBuffers', 'maxRssBytes'
      ]);

      const json = JSON.stringify(report1);
      expect(json).not.toContain('top-secret-signing-key');
      expect(json).not.toContain('/vault/keys/sensitive.pem');
      expect(json).not.toContain('leakedObject');
      expect(json).not.toContain('nestedArray');

      phase1.firstFsyncMemory.rss = 7777777;
      const report2 = observation.report();
      expect(report2.phases['secure:filter'].firstFsyncMemory.rss).toBe(123456);
    } finally {
      observation.restore();
    }
  });

  test('sampler throwing or returning invalid/nonfinite values does not interrupt fsync, preserves original thrown errors, and records null without retrying', async () => {
    const baseFs = makeFakeFs();
    let supplierMode = 'throw';
    const supplier = jest.fn(() => {
      if (supplierMode === 'throw') {
        throw new Error('sampler-exception');
      }
      return null;
    });

    const datasetModule = {
      async openEncryptedRestoreDataset(options) {
        options.fsImpl.fsyncSync(1);
        options.fsImpl.fsyncSync(2);
        options.fsImpl.fsyncSync(3);
        return { entries: [] };
      }
    };

    const observation = installDatasetIoObservation({
      datasetModule,
      fsImpl: baseFs,
      currentPhase: () => 'fault:sampler',
      memorySupplier: supplier
    });

    try {
      supplierMode = 'throw';
      await datasetModule.openEncryptedRestoreDataset({});
      expect(supplier).toHaveBeenCalledTimes(1);
      const phaseReport = observation.report().phases['fault:sampler'];
      expect(phaseReport.firstFsyncMemory).toBeNull();
      expect(phaseReport.stages.datasetOpening.fsyncCalls).toBe(3);
    } finally {
      observation.restore();
    }

    for (const mode of ['non-object', 'non-finite', 'missing-key']) {
      const modeSupplier = jest.fn(() => {
        if (mode === 'non-object') return 'not-an-object';
        if (mode === 'non-finite') return { rss: 10, heapUsed: Infinity, heapTotal: 30, external: 4, arrayBuffers: 5, maxRssBytes: 6 };
        if (mode === 'missing-key') return { rss: 10, heapUsed: 20, heapTotal: 30, external: 4, arrayBuffers: 5 };
        return null;
      });
      const obs = installDatasetIoObservation({
        datasetModule,
        fsImpl: baseFs,
        currentPhase: () => `fault:${mode}`,
        memorySupplier: modeSupplier
      });
      try {
        await datasetModule.openEncryptedRestoreDataset({});
        expect(modeSupplier).toHaveBeenCalledTimes(1);
        expect(obs.report().phases[`fault:${mode}`].firstFsyncMemory).toBeNull();
      } finally {
        obs.restore();
      }
    }

    const fsyncErr = new Error('original-fsync-error');
    baseFs.fsyncSync = function failFsync() { throw fsyncErr; };

    const failingObs1 = installDatasetIoObservation({
      datasetModule,
      fsImpl: baseFs,
      currentPhase: () => 'fault:both',
      memorySupplier: () => { throw new Error('sampler-fatal'); }
    });
    try {
      await expect(datasetModule.openEncryptedRestoreDataset({})).rejects.toBe(fsyncErr);
      expect(failingObs1.report().phases['fault:both'].firstFsyncMemory).toBeNull();
      expect(failingObs1.report().phases['fault:both'].stages.datasetOpening.fsyncCalls).toBe(1);
    } finally {
      failingObs1.restore();
    }

    const validSample = { rss: 100, heapUsed: 50, heapTotal: 80, external: 5, arrayBuffers: 2, maxRssBytes: 150 };
    const failingObs2 = installDatasetIoObservation({
      datasetModule,
      fsImpl: baseFs,
      currentPhase: () => 'fault:fsync-only',
      memorySupplier: () => validSample
    });
    try {
      await expect(datasetModule.openEncryptedRestoreDataset({})).rejects.toBe(fsyncErr);
      expect(failingObs2.report().phases['fault:fsync-only'].firstFsyncMemory).toEqual(validSample);
      expect(failingObs2.report().phases['fault:fsync-only'].stages.datasetOpening.fsyncCalls).toBe(1);
    } finally {
      failingObs2.restore();
    }
  });

  test('no memory sample recorded when opening has no fsync or verifiedSourceUse-only fsync', async () => {
    const baseFs = makeFakeFs();
    const supplier = jest.fn(() => ({
      rss: 100, heapUsed: 50, heapTotal: 80, external: 5, arrayBuffers: 2, maxRssBytes: 150
    }));

    let receivedOptions;
    const datasetModule = {
      async openEncryptedRestoreDataset(options) {
        receivedOptions = options;
        options.fsImpl.openSync('/test/file');
        options.fsImpl.readSync(1, Buffer.alloc(4), 0, 4, 0);
        return { entries: [] };
      }
    };

    const observation = installDatasetIoObservation({
      datasetModule,
      fsImpl: baseFs,
      currentPhase: () => 'nofsync:phase',
      memorySupplier: supplier
    });

    try {
      await datasetModule.openEncryptedRestoreDataset({});
      expect(supplier).toHaveBeenCalledTimes(0);
      const reportNoFsync = observation.report().phases['nofsync:phase'];
      expect(reportNoFsync.firstFsyncMemory).toBeNull();
      expect(reportNoFsync.stages.datasetOpening.fsyncCalls).toBe(0);

      receivedOptions.fsImpl.fsyncSync(1);
      receivedOptions.fsImpl.fsyncSync(2);
      expect(supplier).toHaveBeenCalledTimes(0);
      const reportAfterVerified = observation.report().phases['nofsync:phase'];
      expect(reportAfterVerified.firstFsyncMemory).toBeNull();
      expect(reportAfterVerified.stages.verifiedSourceUse.fsyncCalls).toBe(2);
    } finally {
      observation.restore();
    }
  });

  test('sampling elapsed time does not count into fsync duration', async () => {
    const baseFs = makeFakeFs();
    let clock = 100;
    const datasetModule = {
      async openEncryptedRestoreDataset(options) {
        options.fsImpl.fsyncSync(5);
        return { entries: [] };
      }
    };

    const observation = installDatasetIoObservation({
      datasetModule,
      fsImpl: baseFs,
      currentPhase: () => 'clock:sample',
      now: () => {
        const val = clock;
        clock += 10;
        return val;
      },
      memorySupplier: () => {
        clock += 1000;
        return { rss: 1, heapUsed: 2, heapTotal: 3, external: 4, arrayBuffers: 5, maxRssBytes: 6 };
      }
    });

    try {
      await datasetModule.openEncryptedRestoreDataset({});
      const phase = observation.report().phases['clock:sample'];
      expect(phase.stages.datasetOpening.fsyncCalls).toBe(1);
      expect(phase.stages.datasetOpening.fsyncTotalMs).toBe(10);
      expect(phase.stages.datasetOpening.fsyncMaxMs).toBe(10);
    } finally {
      observation.restore();
    }
  });
});
