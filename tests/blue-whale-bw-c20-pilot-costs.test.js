'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createBareCostFixture,
  createCoupledCostFixture,
  computePublicSeedDigest,
  assertMatchedSeeds,
  executeDeterministicPublicWorkload
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-fixtures');
const {
  runPilotCostWorker,
  WORKER_KIND_PILOT_COST
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-worker');
const {
  runPairedPilotCosts,
  computeSignedDelta,
  executeVariantStream,
  spawnChildWorker
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-costs');

describe('BW-C20 Pilot Paired Cost Measurement & Qualification Lane', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-pilot-cost-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('MATCHED SEED INTEGRITY: Bare and Coupled fixtures produce identical 41-table public seed digest', () => {
    const bareRoot = path.join(tmpRoot, 'seed-bare');
    const coupledRoot = path.join(tmpRoot, 'seed-coupled');

    const bare = createBareCostFixture({ scratchRoot: bareRoot, scale: 16 });
    const coupled = createCoupledCostFixture({ scratchRoot: coupledRoot, scale: 16 });

    try {
      expect(bare.publicSeedDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(coupled.publicSeedDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(bare.publicSeedDigest).toBe(coupled.publicSeedDigest);

      expect(() => assertMatchedSeeds(bare, coupled)).not.toThrow();

      // Mutate one file in bare fixture to verify fail-closed seed mismatch detection
      const obsFile = path.join(bare.roots.N, 'forest-1', 'observations', '2026-10-01-observations.jsonl');
      fs.appendFileSync(obsFile, JSON.stringify({ timestamp: '2026-10-01T23:59:59.000Z', resident_sighted: true, notes: 'mutated' }) + '\n');

      const recomputedDigest = computePublicSeedDigest({ db: bare.db, roots: bare.roots, terrariumId: 'forest-1' });
      const mutatedDigestBare = { ...bare, publicSeedDigest: recomputedDigest };

      expect(() => assertMatchedSeeds(mutatedDigestBare, coupled)).toThrow(/NONQUALIFYING_SEED_MISMATCH/);
    } finally {
      bare.close();
      coupled.close();
    }
  });

  test('REAL NATIVE INGEST & POST-STATE EQUALITY: Bare and Coupled public workload produces matching 41-table post-state digest', async () => {
    const bareRoot = path.join(tmpRoot, 'post-bare');
    const coupledRoot = path.join(tmpRoot, 'post-coupled');

    const bare = createBareCostFixture({ scratchRoot: bareRoot, scale: 16 });
    const coupled = createCoupledCostFixture({ scratchRoot: coupledRoot, scale: 16 });

    try {
      assertMatchedSeeds(bare, coupled);

      // Execute same deterministic public workload on Bare and Coupled
      const bareRes = await bare.applyWorkload(1);
      const coupledRes = await coupled.applyWorkload(1);

      expect(bareRes.dbEventsAdded).toBe(32);
      expect(coupledRes.dbEventsAdded).toBe(32);
      expect(bareRes.fileAppended).toBe(1);
      expect(coupledRes.fileAppended).toBe(1);

      // Post-state digest must match across all 41 canonical tables and declared files
      const barePostDigest = computePublicSeedDigest({ db: bare.db, roots: bare.roots, terrariumId: 'forest-1' });
      const coupledPostDigest = computePublicSeedDigest({ db: coupled.db, roots: coupled.roots, terrariumId: 'forest-1' });

      expect(barePostDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(coupledPostDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(barePostDigest).toBe(coupledPostDigest);
    } finally {
      bare.close();
      coupled.close();
    }
  });

  test('REAL NATIVE WORKER EXECUTIONS: Bare vs Coupled at small scale achieve identical semantic updates', async () => {
    const workerRoot = path.join(tmpRoot, 'real-workers');
    fs.mkdirSync(workerRoot, { recursive: true, mode: 0o700 });

    const bareRoot = path.join(workerRoot, 'bare');
    const coupledRoot = path.join(workerRoot, 'coupled');

    const bareFixture = createBareCostFixture({ scratchRoot: bareRoot, scale: 16 });
    const coupledFixture = createCoupledCostFixture({ scratchRoot: coupledRoot, scale: 16 });

    try {
      assertMatchedSeeds(bareFixture, coupledFixture);

      // 1. Run real Bare worker
      const bareOut = await runPilotCostWorker({
        config: {
          kind: WORKER_KIND_PILOT_COST,
          variant: 'bare',
          scale: 16,
          processCondition: 'fresh',
          scratchDir: bareRoot
        },
        outputRoot: bareRoot,
        dependencies: { fixture: bareFixture, keepOpen: true }
      });

      expect(bareOut.status).toBe('COMPLETE');
      expect(bareOut.variant).toBe('bare');
      expect(bareOut.phases.some(p => p.phase === 'startup-openhealth')).toBe(true);
      expect(bareOut.phases.some(p => p.phase === 'bare_native_write')).toBe(true);
      expect(bareOut.phases.some(p => p.phase === 'idle-window')).toBe(true);
      expect(bareOut.records.dbEventsAdded).toBe(32);

      // 2. Run real Coupled worker
      const coupledOut = await runPilotCostWorker({
        config: {
          kind: WORKER_KIND_PILOT_COST,
          variant: 'coupled',
          scale: 16,
          processCondition: 'fresh',
          scratchDir: coupledRoot
        },
        outputRoot: coupledRoot,
        dependencies: { fixture: coupledFixture, keepOpen: true }
      });

      expect(coupledOut.status).toBe('COMPLETE');
      expect(coupledOut.variant).toBe('coupled');
      expect(coupledOut.phases.some(p => p.phase === 'startup-openhealth')).toBe(true);
      expect(coupledOut.phases.some(p => p.phase === 'coupled_native_write')).toBe(true);
      expect(coupledOut.phases.some(p => p.phase === 'witness-read')).toBe(true);
      expect(coupledOut.phases.some(p => p.phase === 'idle-window')).toBe(true);
      expect(coupledOut.records.dbEventsAdded).toBe(32);
      expect(coupledOut.records.witnessBytesRead).toBeGreaterThan(0);

      // Compare semantic results: both added exact 32 sensor events to database
      const bareCount = bareFixture.db.prepare('SELECT count(*) as c FROM sensor_events').get().c;
      const coupledCount = coupledFixture.db.prepare('SELECT count(*) as c FROM sensor_events').get().c;
      expect(bareCount).toBe(coupledCount);
    } finally {
      bareFixture.close();
      coupledFixture.close();
    }
  });

  test('WORKER VALIDATION: Unknown kind or missing configuration fails closed without noop', async () => {
    await expect(runPilotCostWorker({
      config: { kind: 'unknown-kind', variant: 'bare' }
    })).rejects.toThrow(/UNKNOWN_WORKER_KIND/);

    await expect(runPilotCostWorker({
      config: null
    })).rejects.toThrow(TypeError);

    await expect(runPilotCostWorker({
      config: { kind: WORKER_KIND_PILOT_COST, variant: 'invalid-variant' }
    })).rejects.toThrow(TypeError);
  });

  test('PID FRESH VS REUSED LIFECYCLE: Fresh spawns distinct child PIDs; reused retains single PID', async () => {
    const lifecycleRoot = path.join(tmpRoot, 'lifecycle');
    fs.mkdirSync(lifecycleRoot, { recursive: true, mode: 0o700 });

    const bareRoot = path.join(lifecycleRoot, 'bare');
    const fix = createBareCostFixture({ scratchRoot: bareRoot, scale: 16 });
    fix.close();

    // 1. Fresh condition: separate child processes for delta and idle
    const freshStream = await executeVariantStream({
      variant: 'bare',
      condition: 'fresh',
      cellRoot: lifecycleRoot,
      fixtureRoot: bareRoot,
      scale: 16,
      terrariumId: 'forest-1',
      runWorkerFn: (opts) => spawnChildWorker({ config: opts.config, outputRoot: opts.outputRoot }),
      dependencies: {}
    });

    expect(freshStream.lifecycle.condition).toBe('fresh');
    expect(freshStream.lifecycle.deltaPid).toBeDefined();
    expect(freshStream.lifecycle.idlePid).toBeDefined();
    expect(freshStream.lifecycle.distinctPids).toBe(true);
    expect(freshStream.idleResult.stateEvidence.before).toBe(freshStream.writeResult.stateEvidence.after);
    expect(freshStream.idleResult.stateEvidence.idleUnchanged).toBe(true);

    // 2. Reused condition: same child process for delta and idle
    const reusedFixtureRoot = path.join(lifecycleRoot, 'reused-bare');
    const reusedFixture = createBareCostFixture({ scratchRoot: reusedFixtureRoot, scale: 16 });
    reusedFixture.close();
    const reusedStream = await executeVariantStream({
      variant: 'bare',
      condition: 'reused',
      cellRoot: path.join(lifecycleRoot, 'reused-evidence'),
      fixtureRoot: reusedFixtureRoot,
      scale: 16,
      terrariumId: 'forest-1',
      runWorkerFn: (opts) => spawnChildWorker({ config: opts.config, outputRoot: opts.outputRoot }),
      dependencies: {}
    });

    expect(reusedStream.lifecycle.condition).toBe('reused');
    expect(reusedStream.lifecycle.samePid).toBe(true);
    expect(reusedStream.lifecycle.deltaPid).toBe(reusedStream.lifecycle.idlePid);

    // 3. Fresh condition fails closed if runner reports duplicate PID
    const mockFakeFresh = async () => ({ pid: 12345, phases: [] });
    await expect(executeVariantStream({
      variant: 'bare',
      condition: 'fresh',
      cellRoot: path.join(lifecycleRoot, 'duplicate-pid-evidence'),
      fixtureRoot: bareRoot,
      scale: 16,
      terrariumId: 'forest-1',
      runWorkerFn: mockFakeFresh,
      dependencies: { mock: false }
    })).rejects.toThrow(/Fresh process condition invariant violated/);
  });

  test('STALE EVIDENCE REFUSAL: reusing a stream evidence root fails closed', async () => {
    const cellRoot = path.join(tmpRoot, 'stale-evidence');
    const fixtureRoot = path.join(tmpRoot, 'stale-fixture');
    const fix = createBareCostFixture({ scratchRoot: fixtureRoot, scale: 16 });
    fix.close();

    const opts = {
      variant: 'bare',
      condition: 'fresh',
      cellRoot,
      fixtureRoot,
      scale: 16,
      terrariumId: 'forest-1',
      runWorkerFn: (workerOpts) => spawnChildWorker({ config: workerOpts.config, outputRoot: workerOpts.outputRoot }),
      dependencies: {}
    };

    await executeVariantStream(opts);
    await expect(executeVariantStream(opts)).rejects.toThrow(/STALE_EVIDENCE_REJECTED/);
  });

  test('ZERO IDLE WINDOW OPERATIONS: Idle phase executes zero writes and verifies cursors unchanged', async () => {
    const idleRoot = path.join(tmpRoot, 'idle-check');
    fs.mkdirSync(idleRoot, { recursive: true, mode: 0o700 });

    const bareRoot = path.join(idleRoot, 'bare');
    const fix = createBareCostFixture({ scratchRoot: bareRoot, scale: 16 });

    try {
      const initialDbCount = fix.db.prepare('SELECT count(*) as c FROM sensor_events').get().c;

      const idleOut = await runPilotCostWorker({
        config: {
          kind: WORKER_KIND_PILOT_COST,
          variant: 'bare',
          scale: 16,
          window: 'idle',
          scratchDir: bareRoot
        },
        outputRoot: bareRoot,
        dependencies: { fixture: fix, keepOpen: true }
      });

      expect(idleOut.status).toBe('COMPLETE');
      expect(idleOut.records.deltaOperations).toBe(0);
      expect(idleOut.records.dbEventsAdded).toBe(0);
      expect(idleOut.records.fileAppended).toBe(0);

      // Zero database row mutations during idle
      const postDbCount = fix.db.prepare('SELECT count(*) as c FROM sensor_events').get().c;
      expect(postDbCount).toBe(initialDbCount);

      const idlePhase = idleOut.phases.find(p => p.phase === 'idle-window');
      expect(idlePhase).toBeDefined();
      expect(idlePhase.logical.bytes).toBe(0);
    } finally {
      fix.close();
    }
  });

  test('PAIRED SIGNED DELTA: Preserves signed difference, reports observed max RSS without delta subtraction', () => {
    const bareMetrics = {
      variant: 'bare',
      cumulativeMaxRssKb: 85000,
      writeWindow: {
        wallDurationMs: 15.5,
        userCpuMs: 12.0,
        systemCpuMs: 3.0,
        rootCpuMs: 15.0,
        logicalBytes: 1000,
        logicalHashedBytes: 500
      }
    };

    const coupledMetrics = {
      variant: 'coupled',
      cumulativeMaxRssKb: 89000,
      writeWindow: {
        wallDurationMs: 14.0, // Coupled was faster in this sample
        userCpuMs: 14.5,
        systemCpuMs: 4.0,
        rootCpuMs: 18.5,
        logicalBytes: 1384,
        logicalHashedBytes: 756
      }
    };

    const delta = computeSignedDelta(bareMetrics, coupledMetrics);

    expect(delta.clamped).toBe(false);
    expect(delta.wallDurationMs).toBe(-1.5); // Negative value preserved
    expect(delta.rootCpuMs).toBe(3.5);
    expect(delta.userCpuMs).toBe(2.5);
    expect(delta.systemCpuMs).toBe(1.0);
    expect(delta.logicalBytes).toBe(384);

    // Cumulative maxRSS reported as observed max, NOT a subtracted delta
    expect(delta.maxRssKb).toBeUndefined();
    expect(delta.memoryObservation.bareCumulativeMaxRssKb).toBe(85000);
    expect(delta.memoryObservation.coupledCumulativeMaxRssKb).toBe(89000);

    // Missing metric returns null
    const incompleteMetrics = { writeWindow: { wallDurationMs: null, rootCpuMs: null } };
    const nullDelta = computeSignedDelta(incompleteMetrics, coupledMetrics);
    expect(nullDelta.wallDurationMs).toBeNull();
    expect(nullDelta.rootCpuMs).toBeNull();
  });

  test('PAIRED COSTS RUNNER ARCHITECTURE: Produces 6-cell paired receipt with honest disclosures', async () => {
    const runnerRoot = path.join(tmpRoot, 'runner-receipt');
    fs.mkdirSync(runnerRoot, { recursive: true, mode: 0o700 });

    let pidCounter = 5000;
    const mockWorker = async ({ config }) => {
      const isCoupled = config.variant === 'coupled';
      const pid = (config.processCondition === 'fresh' && config.window === 'idle')
        ? ++pidCounter
        : (config.processCondition === 'fresh' ? ++pidCounter : 5000);

      return {
        kind: WORKER_KIND_PILOT_COST,
        status: 'COMPLETE',
        variant: config.variant,
        scale: config.scale,
        processCondition: config.processCondition,
        pid,
        resourceUsage: { maxRSS: 65000 },
        phases: [
          { phase: 'startup-openhealth', durationMs: 2.0, cpu: { userMs: 1.5, systemMs: 0.5 }, logical: { bytes: 0 } },
          { phase: isCoupled ? 'coupled_native_write' : 'bare_native_write', durationMs: isCoupled ? 12.0 : 8.0, cpu: { userMs: isCoupled ? 9.0 : 6.0, systemMs: 1.0 }, logical: { bytes: isCoupled ? 2000 : 1500 } },
          ...(isCoupled ? [{ phase: 'witness-read', durationMs: 3.0, cpu: { userMs: 2.0, systemMs: 0.5 }, logical: { bytes: 500 } }] : []),
          { phase: 'idle-window', durationMs: 1.0, cpu: { userMs: 0.1, systemMs: 0.0 }, logical: { bytes: 0 } }
        ]
      };
    };

    const receipt = await runPairedPilotCosts({
      scratchRoot: runnerRoot,
      scales: [128, 512, 2048],
      processConditions: ['fresh', 'reused'],
      runInstrumentedWorker: mockWorker,
      dependencies: { mock: true, mockFixtures: true }
    });

    expect(receipt.kind).toBe('bw-c20-pilot-paired-cost-receipt');
    expect(receipt.cellsCount).toBe(6);
    expect(receipt.cells.length).toBe(6);

    const cellIds = receipt.cells.map(c => c.cellId);
    expect(cellIds).toEqual([
      '128-fresh', '128-reused',
      '512-fresh', '512-reused',
      '2048-fresh', '2048-reused'
    ]);

    for (const cell of receipt.cells) {
      expect(cell.status).toBe('NONQUALIFYING');
      expect(cell.bare).toBeDefined();
      expect(cell.coupled).toBeDefined();
      expect(cell.signedDelta).toBeDefined();
      expect(cell.signedDelta.clamped).toBe(false);
      expect(cell.lifecycleEvidence).toBeDefined();
    }

    // Provenance and limitation disclosures
    expect(receipt.sourceProvenance).toBeDefined();
    expect(receipt.sourceProvenance.codeUnchanged).toBe(true);
    expect(receipt.candidateEngines.restic.retained).toBe(true);
    expect(receipt.candidateEngines.restic.performanceRanking).toBe('NOT_RANKED');
    expect(receipt.candidateEngines.borg.retained).toBe(true);
    expect(receipt.candidateEngines.borg.performanceRanking).toBe('NOT_RANKED');

    expect(receipt.limitations.defaultRuntimeIo).toBe('NOT_MEASURED');
    expect(receipt.limitations.physicalSourceIo).toBe('NOT_MEASURED');
    expect(receipt.limitations.namespaceChildCPURSS).toBe('NOT_MEASURED');
    expect(receipt.limitations.wholeWorkflow).toBe('INCOMPLETE');

    const persistedPath = path.join(runnerRoot, 'paired-cost-receipt.json');
    expect(fs.existsSync(persistedPath)).toBe(true);
  });

  test('WORKER LIFECYCLE INTEGRITY: real close precedes output, fails closed without written output, and keepOpen seam is nonqualifying', async () => {
    const lifecycleTestRoot = path.join(tmpRoot, 'lifecycle-integrity');
    fs.mkdirSync(lifecycleTestRoot, { recursive: true, mode: 0o700 });

    // 1. Owned fixture lifecycle: close happens before output and is observed/metered
    const ownedRoot = path.join(lifecycleTestRoot, 'owned');
    fs.mkdirSync(ownedRoot, { recursive: true, mode: 0o700 });
    const ownedFixture = createBareCostFixture({ scratchRoot: ownedRoot, scale: 16 });

    let closeCallCount = 0;
    const originalClose = ownedFixture.close;
    ownedFixture.close = function () {
      closeCallCount++;
      return originalClose.call(this);
    };

    const ownedResult = await runPilotCostWorker({
      config: {
        kind: WORKER_KIND_PILOT_COST,
        variant: 'bare',
        scale: 16,
        processCondition: 'fresh',
        scratchDir: ownedRoot
      },
      outputRoot: ownedRoot,
      dependencies: { fixture: ownedFixture }
    });

    expect(closeCallCount).toBe(1);
    expect(ownedResult.status).toBe('COMPLETE');
    expect(ownedResult.lifecycle.fixtureClosed).toBe(true);
    expect(ownedResult.lifecycle.closeMeasured).toBe(true);
    expect(ownedResult.lifecycle.keepOpen).toBe(false);
    expect(ownedResult.lifecycle.qualifying).toBe(true);
    expect(ownedResult.phases.some(p => p.phase === 'close-checkpoint')).toBe(true);

    const writtenJson = JSON.parse(fs.readFileSync(path.join(ownedRoot, 'worker-output.json'), 'utf8'));
    expect(writtenJson.status).toBe('COMPLETE');
    expect(writtenJson.lifecycle.fixtureClosed).toBe(true);

    // 2. Failure during close cannot leave newly written COMPLETE output
    const failCloseRoot = path.join(lifecycleTestRoot, 'fail-close');
    fs.mkdirSync(failCloseRoot, { recursive: true, mode: 0o700 });
    const failCloseFixture = createBareCostFixture({ scratchRoot: failCloseRoot, scale: 16 });
    const origFailClose = failCloseFixture.close;

    failCloseFixture.close = function () {
      throw new Error('SIMULATED_CLOSE_CHECKPOINT_FAILURE');
    };

    try {
      await expect(runPilotCostWorker({
        config: {
          kind: WORKER_KIND_PILOT_COST,
          variant: 'bare',
          scale: 16,
          processCondition: 'fresh',
          scratchDir: failCloseRoot
        },
        outputRoot: failCloseRoot,
        dependencies: { fixture: failCloseFixture }
      })).rejects.toThrow(/SIMULATED_CLOSE_CHECKPOINT_FAILURE/);

      // Output file must NOT exist after failed close
      expect(fs.existsSync(path.join(failCloseRoot, 'worker-output.json'))).toBe(false);
    } finally {
      failCloseFixture.close = origFailClose;
      failCloseFixture.close();
      expect(failCloseFixture.db.open).toBe(false);
    }

    // 3. Injected dependencies.keepOpen seam remains usable but clearly nonqualifying with unmeasured close
    const keepOpenRoot = path.join(lifecycleTestRoot, 'keep-open');
    fs.mkdirSync(keepOpenRoot, { recursive: true, mode: 0o700 });
    const keepOpenFixture = createBareCostFixture({ scratchRoot: keepOpenRoot, scale: 16 });

    try {
      const keepOpenResult = await runPilotCostWorker({
        config: {
          kind: WORKER_KIND_PILOT_COST,
          variant: 'bare',
          scale: 16,
          processCondition: 'fresh',
          scratchDir: keepOpenRoot
        },
        outputRoot: keepOpenRoot,
        dependencies: { fixture: keepOpenFixture, keepOpen: true }
      });

      expect(keepOpenResult.status).toBe('COMPLETE');
      expect(keepOpenResult.lifecycle.fixtureClosed).toBe(false);
      expect(keepOpenResult.lifecycle.closeMeasured).toBe(false);
      expect(keepOpenResult.lifecycle.keepOpen).toBe(true);
      expect(keepOpenResult.lifecycle.qualifying).toBe(false);
      expect(keepOpenResult.phases.some(p => p.phase === 'close-checkpoint')).toBe(false);
    } finally {
      keepOpenFixture.close();
      expect(keepOpenFixture.db.open).toBe(false);
    }

    // 4. Earlier failure cleanup: cleans up owned fixture without accidental double-close and preserves original error
    const earlyFailRoot = path.join(lifecycleTestRoot, 'early-fail');
    fs.mkdirSync(earlyFailRoot, { recursive: true, mode: 0o700 });
    const earlyFailFixture = createBareCostFixture({ scratchRoot: earlyFailRoot, scale: 16 });

    let earlyCloseCount = 0;
    const origEarlyClose = earlyFailFixture.close;
    earlyFailFixture.close = function () {
      earlyCloseCount++;
      return origEarlyClose.call(this);
    };
    earlyFailFixture.prepareWorkload = function () {
      throw new Error('SIMULATED_PREPARATION_FAILURE');
    };

    try {
      await expect(runPilotCostWorker({
        config: {
          kind: WORKER_KIND_PILOT_COST,
          variant: 'bare',
          scale: 16,
          processCondition: 'fresh',
          scratchDir: earlyFailRoot
        },
        outputRoot: earlyFailRoot,
        dependencies: { fixture: earlyFailFixture }
      })).rejects.toThrow(/SIMULATED_PREPARATION_FAILURE/);

      expect(earlyCloseCount).toBe(1);
      expect(fs.existsSync(path.join(earlyFailRoot, 'worker-output.json'))).toBe(false);
      expect(earlyFailFixture.db.open).toBe(false);
    } finally {
      if (earlyFailFixture.db.open) {
        earlyFailFixture.close();
      }
    }

    // 5. Bare fixture db.close exception swallowed by fixture.close fails closed to rejection, db remains open, no output written
    const bareDbFailRoot = path.join(lifecycleTestRoot, 'bare-db-fail');
    fs.mkdirSync(bareDbFailRoot, { recursive: true, mode: 0o700 });
    const bareDbFailFixture = createBareCostFixture({ scratchRoot: bareDbFailRoot, scale: 16 });
    const origBareDbClose = bareDbFailFixture.db.close;
    bareDbFailFixture.db.close = function () {
      throw new Error('REVIEW_DB_CLOSE_FAILED');
    };

    try {
      await expect(runPilotCostWorker({
        config: {
          kind: WORKER_KIND_PILOT_COST,
          variant: 'bare',
          scale: 16,
          processCondition: 'fresh',
          scratchDir: bareDbFailRoot
        },
        outputRoot: bareDbFailRoot,
        dependencies: { fixture: bareDbFailFixture }
      })).rejects.toThrow();

      // Database remains open because close was swallowed by fixture wrapper
      expect(bareDbFailFixture.db.open).toBe(true);
      // No output file written
      expect(fs.existsSync(path.join(bareDbFailRoot, 'worker-output.json'))).toBe(false);
    } finally {
      bareDbFailFixture.db.close = origBareDbClose;
      bareDbFailFixture.close();
      expect(bareDbFailFixture.db.open).toBe(false);
    }

    // 6. Coupled fixture db.close exception swallowed by fixture.close fails closed to rejection, db remains open, no output written
    const coupledDbFailRoot = path.join(lifecycleTestRoot, 'coupled-db-fail');
    fs.mkdirSync(coupledDbFailRoot, { recursive: true, mode: 0o700 });
    const coupledDbFailFixture = createCoupledCostFixture({ scratchRoot: coupledDbFailRoot, scale: 16 });
    const origCoupledDbClose = coupledDbFailFixture.db.close;
    coupledDbFailFixture.db.close = function () {
      throw new Error('REVIEW_COUPLED_DB_CLOSE_FAILED');
    };

    try {
      await expect(runPilotCostWorker({
        config: {
          kind: WORKER_KIND_PILOT_COST,
          variant: 'coupled',
          scale: 16,
          processCondition: 'fresh',
          scratchDir: coupledDbFailRoot
        },
        outputRoot: coupledDbFailRoot,
        dependencies: { fixture: coupledDbFailFixture }
      })).rejects.toThrow();

      expect(coupledDbFailFixture.db.open).toBe(true);
      expect(fs.existsSync(path.join(coupledDbFailRoot, 'worker-output.json'))).toBe(false);
    } finally {
      coupledDbFailFixture.db.close = origCoupledDbClose;
      coupledDbFailFixture.close();
      expect(coupledDbFailFixture.db.open).toBe(false);
    }

    // 7. Callable missing close negative
    const missingCloseRoot = path.join(lifecycleTestRoot, 'missing-close');
    fs.mkdirSync(missingCloseRoot, { recursive: true, mode: 0o700 });
    const missingCloseFixture = createBareCostFixture({ scratchRoot: missingCloseRoot, scale: 16 });
    const origMissingClose = missingCloseFixture.close;
    missingCloseFixture.close = null; // missing close method

    try {
      await expect(runPilotCostWorker({
        config: {
          kind: WORKER_KIND_PILOT_COST,
          variant: 'bare',
          scale: 16,
          processCondition: 'fresh',
          scratchDir: missingCloseRoot
        },
        outputRoot: missingCloseRoot,
        dependencies: { fixture: missingCloseFixture }
      })).rejects.toThrow(/close/i);

      expect(fs.existsSync(path.join(missingCloseRoot, 'worker-output.json'))).toBe(false);
    } finally {
      missingCloseFixture.close = origMissingClose;
      missingCloseFixture.close();
      expect(missingCloseFixture.db.open).toBe(false);
    }

    // 8. Positive close callback verifies output file does NOT yet exist before delegating real close
    const positiveRoot = path.join(lifecycleTestRoot, 'positive-close');
    fs.mkdirSync(positiveRoot, { recursive: true, mode: 0o700 });
    const positiveFixture = createBareCostFixture({ scratchRoot: positiveRoot, scale: 16 });
    const origPositiveClose = positiveFixture.close;
    let checkedOutputAbsenceDuringClose = false;

    positiveFixture.close = function () {
      expect(fs.existsSync(path.join(positiveRoot, 'worker-output.json'))).toBe(false);
      checkedOutputAbsenceDuringClose = true;
      return origPositiveClose.call(this);
    };

    try {
      const posResult = await runPilotCostWorker({
        config: {
          kind: WORKER_KIND_PILOT_COST,
          variant: 'bare',
          scale: 16,
          processCondition: 'fresh',
          scratchDir: positiveRoot
        },
        outputRoot: positiveRoot,
        dependencies: { fixture: positiveFixture }
      });

      expect(checkedOutputAbsenceDuringClose).toBe(true);
      expect(fs.existsSync(path.join(positiveRoot, 'worker-output.json'))).toBe(true);
      expect(positiveFixture.db.open).toBe(false);
      expect(posResult.status).toBe('COMPLETE');
      expect(posResult.lifecycle.fixtureClosed).toBe(true);
      expect(posResult.lifecycle.qualifying).toBe(true);
    } finally {
      if (positiveFixture.db.open) positiveFixture.close();
    }
  });

  test.each([null, undefined, false, 0, ''])('close throwing %p cannot publish successful output', async thrown => {
    const root = fs.mkdtempSync(path.join(tmpRoot, 'falsey-close-'));
    fs.chmodSync(root, 0o700);
    const fixture = createBareCostFixture({ scratchRoot: root, scale: 16 });
    const close = fixture.close;
    fixture.close = () => { throw thrown; };
    try {
      await expect(runPilotCostWorker({
        config: { kind: WORKER_KIND_PILOT_COST, variant: 'bare', scale: 16,
          processCondition: 'fresh', window: 'idle', scratchDir: root },
        outputRoot: root, dependencies: { fixture }
      })).rejects.toBe(thrown);
      expect(fs.existsSync(path.join(root, 'worker-output.json'))).toBe(false);
    } finally {
      fixture.close = close;
      fixture.close();
      expect(fixture.db.open).toBe(false);
    }
  });
});
