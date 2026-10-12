'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  planQualificationMatrix,
  validateMatrixOptions
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-matrix');
const {
  runQualificationEntry,
  computeHarnessDigest,
  computeBaseCommit
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-entry');

describe('BW-C20 Qualification Matrix and Provenance Plan', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-matrix-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('planQualificationMatrix constructs exactly 6 reused groups of 2 repeats and 12 fresh cases', () => {
    const plan = planQualificationMatrix({
      scales: [128, 512, 2048],
      engines: ['restic', 'borg'],
      repeats: 2,
      toolsDir: '/tools',
      simulated: false,
      traceMode: 'classic'
    });

    expect(plan.totalFreshCases).toBe(12);
    expect(plan.totalReusedGroups).toBe(6);
    expect(plan.totalTrials).toBe(24);
    expect(plan.specs).toHaveLength(12);
    expect(plan.groups).toHaveLength(6);

    const expectedCombinations = [
      { scale: 128, workload: 'fixed-change' },
      { scale: 128, workload: 'idle' },
      { scale: 512, workload: 'fixed-change' },
      { scale: 512, workload: 'idle' },
      { scale: 2048, workload: 'fixed-change' },
      { scale: 2048, workload: 'idle' }
    ];

    for (const comb of expectedCombinations) {
      const match = plan.groups.find(g => g.scale === comb.scale && g.workload === comb.workload);
      expect(match).toBeDefined();
      expect(match.cases).toHaveLength(2);
      expect(match.cases.map(c => c.repeat).sort()).toEqual([1, 2]);
      expect(match.groupId).toBe(`group-${comb.scale}-${comb.workload}`);
    }
  });

  test('validateMatrixOptions strictly validates research qualification matrix scope', () => {
    // Valid standard qualification configuration
    expect(validateMatrixOptions({
      scales: [128, 512, 2048],
      engines: ['restic', 'borg'],
      repeats: 2,
      simulated: false
    })).toBe(true);

    // Reduced scales scope returns false (not qualifying)
    expect(validateMatrixOptions({
      scales: [128, 512],
      engines: ['restic', 'borg'],
      repeats: 2,
      simulated: false
    })).toBe(false);

    // Single repeat returns false
    expect(validateMatrixOptions({
      scales: [128, 512, 2048],
      engines: ['restic', 'borg'],
      repeats: 1,
      simulated: false
    })).toBe(false);

    // Simulated returns false
    expect(validateMatrixOptions({
      scales: [128, 512, 2048],
      engines: ['restic', 'borg'],
      repeats: 2,
      simulated: true
    })).toBe(false);

    // Unsupported scale throws
    expect(() => validateMatrixOptions({
      scales: [64],
      engines: ['restic', 'borg'],
      repeats: 2,
      simulated: false
    })).toThrow(/Unsupported unique generated history scales/);
  });

  test('runQualificationEntry creates immutable run-context.json before work and run-complete.json on success', async () => {
    const scratch = path.join(tmpRoot, 'entry-context-scratch');
    const dummyTools = path.join(tmpRoot, 'dummy-tools');
    fs.mkdirSync(dummyTools, { mode: 0o700 });

    let runContextExistedDuringEvidence = false;
    let runContextStatusDuringEvidence = null;

    const mockPublicSummary = {
      nature: 'bounded-native-qualification-evidence',
      scalesEvaluated: [128, 512, 2048],
      scaleEvidence: [{ scale: 128, status: 'COMPLETE' }],
      disposition: { rootA: 'BLOCKED', positiveAdmittedCut: 'UNMET/HELD', negativeBlockedCut: 'ENFORCED' },
      supportedModelMatrix: { total: 41, active: 41, blocked: 0, dropped: 0 }
    };

    const mockTrials = [
      {
        scale: 128,
        condition: 'fresh-process',
        workload: 'fixed-change',
        repeat: 1,
        trialId: 'trial-0',
        result: {
          workflowSuccess: true,
          measurementStatus: 'COMPLETE',
          rootNodeOverall: { status: 'COMPLETE' },
          childGnuTime: { userSeconds: 0.1, kernelSeconds: 0.05, maxRssKb: 10000, exitStatus: 0 },
          workerOutput: {
            scaleResult: {
              metrics: { calibrationDetails: { timingConsistent: true } },
              publishedRecords: [{ publication_id: 'pub-1', sha256: '1'.repeat(64) }]
            },
            phases: [{ name: 'phase-1', durationMs: 10 }]
          }
        }
      }
    ];

    const res = await runQualificationEntry({
      execute: true,
      qualification: true,
      scratchRoot: scratch,
      toolsDir: dummyTools,
      scales: [128, 512, 2048],
      cuts: 2,
      engines: ['restic', 'borg'],
      traceMode: 'classic',
      simulated: false
    }, {
      validateScratchRootPath: p => p,
      verifyBinary: () => true,
      isBwrapAvailable: () => true,
      computeBaseCommit: () => 'e'.repeat(40),
      computeHarnessDigest: () => 'f'.repeat(64),
      runNativeQualificationEvidence: async () => {
        const ctxPath = path.join(scratch, 'run-context.json');
        if (fs.existsSync(ctxPath)) {
          runContextExistedDuringEvidence = true;
          const parsed = JSON.parse(fs.readFileSync(ctxPath, 'utf8'));
          runContextStatusDuringEvidence = parsed.status;
        }
        return { publicSummary: mockPublicSummary };
      },
      runQualificationMatrix: async () => ({
        qualifyingResearchScope: true,
        trials: mockTrials,
        parentEnvelope: { elapsedMs: 100 }
      }),
      logger: () => {}
    });

    expect(res.success).toBe(true);
    expect(runContextExistedDuringEvidence).toBe(true);
    expect(runContextStatusDuringEvidence).toBe('STARTED');

    // run-context.json remains immutable with status STARTED
    const ctx = JSON.parse(fs.readFileSync(res.runContextPath, 'utf8'));
    expect(ctx.status).toBe('STARTED');
    expect(ctx.baseCommit).toBe('e'.repeat(40));
    expect(ctx.harnessDigest).toBe('f'.repeat(64));
    expect(fs.statSync(res.runContextPath).mode & 0o777).toBe(0o600);

    // run-complete.json written with status COMPLETED
    expect(fs.existsSync(res.completePath)).toBe(true);
    expect(fs.statSync(res.completePath).mode & 0o777).toBe(0o600);
    const completeData = JSON.parse(fs.readFileSync(res.completePath, 'utf8'));
    expect(completeData.status).toBe('COMPLETED');
    expect(completeData.baseCommit).toBe('e'.repeat(40));
    expect(completeData.harnessDigest).toBe('f'.repeat(64));
    expect(completeData.rawResultDigest).toBeDefined();

    // raw-result.json and curated-receipt.json written mode 0600
    expect(fs.statSync(res.rawResultPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(res.curatedReceiptPath).mode & 0o777).toBe(0o600);
  });

  test('runQualificationEntry preserves run-context.json and writes run-failure.json on workflow error', async () => {
    const scratch = path.join(tmpRoot, 'entry-failure-scratch');
    const dummyTools = path.join(tmpRoot, 'dummy-tools-fail');
    fs.mkdirSync(dummyTools, { mode: 0o700 });

    await expect(runQualificationEntry({
      execute: true,
      qualification: true,
      scratchRoot: scratch,
      toolsDir: dummyTools,
      scales: [128, 512, 2048],
      cuts: 2,
      engines: ['restic', 'borg'],
      traceMode: 'classic',
      simulated: false
    }, {
      validateScratchRootPath: p => p,
      verifyBinary: () => true,
      isBwrapAvailable: () => true,
      computeBaseCommit: () => 'e'.repeat(40),
      computeHarnessDigest: () => 'f'.repeat(64),
      runNativeQualificationEvidence: async () => {
        const err = new Error('simulated native execution error');
        err.code = 'SIMULATED_FAIL';
        throw err;
      },
      logger: () => {}
    })).rejects.toThrow('simulated native execution error');

    // run-context.json preserved
    const ctxPath = path.join(scratch, 'run-context.json');
    expect(fs.existsSync(ctxPath)).toBe(true);
    const ctx = JSON.parse(fs.readFileSync(ctxPath, 'utf8'));
    expect(ctx.status).toBe('STARTED');

    // run-failure.json written mode 0600
    const failPath = path.join(scratch, 'run-failure.json');
    expect(fs.existsSync(failPath)).toBe(true);
    expect(fs.statSync(failPath).mode & 0o777).toBe(0o600);
    const failData = JSON.parse(fs.readFileSync(failPath, 'utf8'));
    expect(failData.status).toBe('FAILED');
    expect(failData.error.code).toBe('SIMULATED_FAIL');
    expect(failData.error.message).toContain('simulated native execution error');
  });

  test('runQualificationEntry rejects if git commit or harness digest changes during execution', async () => {
    const scratch = path.join(tmpRoot, 'entry-tamper-scratch');
    const dummyTools = path.join(tmpRoot, 'dummy-tools-tamper');
    fs.mkdirSync(dummyTools, { mode: 0o700 });

    let callCount = 0;
    await expect(runQualificationEntry({
      execute: true,
      qualification: true,
      scratchRoot: scratch,
      toolsDir: dummyTools,
      scales: [128, 512, 2048],
      cuts: 2,
      engines: ['restic', 'borg'],
      traceMode: 'classic',
      simulated: false
    }, {
      validateScratchRootPath: p => p,
      verifyBinary: () => true,
      isBwrapAvailable: () => true,
      computeBaseCommit: () => {
        callCount++;
        return callCount === 1 ? '1'.repeat(40) : '2'.repeat(40); // Commit changes!
      },
      computeHarnessDigest: () => 'f'.repeat(64),
      runNativeQualificationEvidence: async () => ({ publicSummary: { scalesEvaluated: [128] } }),
      runQualificationMatrix: async () => ({ qualifyingResearchScope: true, trials: [], parentEnvelope: {} }),
      logger: () => {}
    })).rejects.toThrow(/Qualification source changed during evidence capture/);
  });
});
