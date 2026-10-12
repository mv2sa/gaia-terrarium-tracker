'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const RUN_CLI_PATH = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/run.js');
const {
  runQualificationEntry,
  computeHarnessDigest,
  computeLegacyHarnessDigest,
  captureSourceProvenance,
  computeBaseCommit,
  validateQualificationOptions
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-entry');

describe('BW-C20 Qualification CLI and Entry Interface', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-qual-cli-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('CLI: --qualification default is dry-run, outputs verified plan and mutates no filesystem', () => {
    const res = spawnSync(process.execPath, [RUN_CLI_PATH, '--qualification'], { encoding: 'utf8' });
    expect(res.status).toBe(0);

    const parsed = JSON.parse(res.stdout);
    expect(parsed.mode).toBe('dry-run');
    expect(parsed.qualification).toBe(true);
    expect(parsed.status).toBe('QUALIFICATION_PLAN_VERIFIED');
    expect(parsed.configuration.scales).toEqual([128, 512, 2048]);
    expect(parsed.configuration.engines).toEqual(['restic', 'borg']);
    expect(parsed.configuration.cuts).toBe(2);
    expect(parsed.configuration.repeats).toBe(2);
    expect(parsed.configuration.simulated).toBe(false);
  });

  test('CLI: --qualification rejects --simulated (implicit simulation is forbidden)', () => {
    const res = spawnSync(process.execPath, [RUN_CLI_PATH, '--qualification', '--simulated'], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--qualification cannot be combined with --simulated');
  });

  test('CLI: --qualification rejects reduced scales', () => {
    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--qualification',
      '--scales', '128,512'
    ], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('reduced scales rejected');
  });

  test('CLI: --qualification rejects reduced cuts', () => {
    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--qualification',
      '--cuts', '1'
    ], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('reduced cuts count rejected');
  });

  test('CLI: --qualification rejects reduced engines', () => {
    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--qualification',
      '--engines', 'restic'
    ], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('reduced engine scope rejected');
  });

  test('CLI: --qualification --execute requires --scratch-root', () => {
    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--qualification',
      '--execute'
    ], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--scratch-root <fresh-owned-private-root> is required');
  });

  test('CLI: --qualification --execute requires valid --tools-dir', () => {
    const scratch = path.join(tmpRoot, 'fresh-qual-scratch');
    const isolatedCwd = path.join(tmpRoot, 'isolated-cwd');
    fs.mkdirSync(isolatedCwd, { mode: 0o700 });

    const resNoTools = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--qualification',
      '--execute',
      '--scratch-root', scratch
    ], { encoding: 'utf8', cwd: isolatedCwd });
    expect(resNoTools.status).toBe(1);
    expect(resNoTools.stderr).toContain('--tools-dir <path> is required');

    const resBadTools = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--qualification',
      '--execute',
      '--scratch-root', scratch,
      '--tools-dir', path.join(tmpRoot, 'non-existent-tools')
    ], { encoding: 'utf8', cwd: isolatedCwd });
    expect(resBadTools.status).toBe(1);
    expect(resBadTools.stderr).toContain('--tools-dir does not exist');
  });

  test('CLI: --qualification rejects existing scratch-root (exclusive allocation required)', () => {
    const existingScratch = path.join(tmpRoot, 'existing-scratch');
    fs.mkdirSync(existingScratch, { mode: 0o700 });
    const isolatedCwd = path.join(tmpRoot, 'isolated-cwd-2');
    fs.mkdirSync(isolatedCwd, { mode: 0o700 });

    const res = spawnSync(process.execPath, [
      RUN_CLI_PATH,
      '--qualification',
      '--execute',
      '--scratch-root', existingScratch,
      '--tools-dir', tmpRoot
    ], { encoding: 'utf8', cwd: isolatedCwd });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Scratch root already exists');
  });

  test('Unit seam: computeHarnessDigest and computeBaseCommit produce valid digests', () => {
    const wideDigest = computeHarnessDigest();
    expect(typeof wideDigest).toBe('string');
    expect(/^[0-9a-f]{64}$/.test(wideDigest)).toBe(true);

    const legacyDigest = computeLegacyHarnessDigest();
    expect(typeof legacyDigest).toBe('string');
    expect(/^[0-9a-f]{64}$/.test(legacyDigest)).toBe(true);

    // computeHarnessDigest with harnessDir parameter preserves legacy top-level digest
    const harnessDir = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission');
    const legacyViaParam = computeHarnessDigest(harnessDir);
    expect(legacyViaParam).toBe(legacyDigest);

    const commit = computeBaseCommit();
    expect(typeof commit).toBe('string');
    expect(/^[0-9a-f]{40,64}$/.test(commit)).toBe(true);
  });

  test('Unit seam: validateQualificationOptions enforces strict boundaries', () => {
    expect(() => validateQualificationOptions({
      simulated: true,
      scales: [128, 512, 2048],
      cuts: 2,
      engines: ['restic', 'borg']
    })).toThrow(/--simulated/);

    expect(() => validateQualificationOptions({
      simulated: false,
      scales: [128, 512],
      cuts: 2,
      engines: ['restic', 'borg']
    })).toThrow(/reduced scales/);

    expect(() => validateQualificationOptions({
      simulated: false,
      scales: [128, 512, 2048],
      cuts: 1,
      engines: ['restic', 'borg']
    })).toThrow(/reduced cuts/);

    expect(() => validateQualificationOptions({
      simulated: false,
      scales: [128, 512, 2048],
      cuts: 2,
      engines: ['restic']
    })).toThrow(/reduced engine/);
  });

  test('Unit seam: runQualificationEntry executes injected workflow and writes mode 0600 evidence', async () => {
    const freshScratch = path.join(tmpRoot, 'injected-scratch');
    const dummyToolsDir = path.join(tmpRoot, 'dummy-tools');
    fs.mkdirSync(dummyToolsDir, { mode: 0o700 });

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
              publishedRecords: [{ publication_id: 'pub-1', sha256: 'a'.repeat(64) }]
            },
            phases: [{ name: 'phase-1', durationMs: 10 }]
          }
        }
      }
    ];

    let loggedOutput = null;

    const res = await runQualificationEntry({
      execute: true,
      qualification: true,
      scratchRoot: freshScratch,
      toolsDir: dummyToolsDir,
      scales: [128, 512, 2048],
      cuts: 2,
      engines: ['restic', 'borg'],
      traceMode: 'classic',
      simulated: false
    }, {
      validateScratchRootPath: p => p,
      verifyBinary: () => true,
      isBwrapAvailable: () => true,
      runNativeQualificationEvidence: async () => ({ publicSummary: mockPublicSummary }),
      runQualificationMatrix: async () => ({ qualifyingResearchScope: true, trials: mockTrials, parentEnvelope: { elapsedMs: 100 } }),
      computeBaseCommit: () => 'c'.repeat(40),
      computeHarnessDigest: () => 'd'.repeat(64),
      logger: msg => { loggedOutput = msg; }
    });

    expect(res.success).toBe(true);
    expect(fs.statSync(freshScratch).mode & 0o777).toBe(0o700);

    // Verify source-manifest.json
    expect(fs.existsSync(res.sourceManifestPath)).toBe(true);
    expect(fs.statSync(res.sourceManifestPath).mode & 0o777).toBe(0o600);
    const sourceManifest = JSON.parse(fs.readFileSync(res.sourceManifestPath, 'utf8'));
    expect(sourceManifest.format).toBe('bw-c20-source-manifest');
    expect(sourceManifest.injected).toBe(true);
    expect(sourceManifest.algorithm).toBe('sha256-root-relative-v2+scope');
    expect(sourceManifest.sourceDigest).toBe('d'.repeat(64));

    // Verify run-context.json
    expect(fs.existsSync(res.runContextPath)).toBe(true);
    const runContext = JSON.parse(fs.readFileSync(res.runContextPath, 'utf8'));
    expect(runContext.sourceDigest).toBe('d'.repeat(64));
    expect(runContext.sourceProvenance).toBeDefined();
    expect(runContext.sourceProvenance.algorithm).toBe('sha256-root-relative-v2+scope');
    expect(runContext.sourceProvenance.sourceDigest).toBe('d'.repeat(64));

    // Verify raw-result.json
    expect(fs.existsSync(res.rawResultPath)).toBe(true);
    expect(fs.statSync(res.rawResultPath).mode & 0o777).toBe(0o600);
    const rawData = JSON.parse(fs.readFileSync(res.rawResultPath, 'utf8'));
    expect(rawData.nature).toBe('bw-c20-durable-qualification-raw-result');
    expect(rawData.baseCommit).toBe('c'.repeat(40));
    expect(rawData.harnessDigest).toBe('d'.repeat(64));
    expect(rawData.sourceDigest).toBe('d'.repeat(64));
    expect(rawData.sourceProvenance).toBeDefined();

    // Verify curated-receipt.json
    expect(fs.existsSync(res.curatedReceiptPath)).toBe(true);
    expect(fs.statSync(res.curatedReceiptPath).mode & 0o777).toBe(0o600);
    const curatedData = JSON.parse(fs.readFileSync(res.curatedReceiptPath, 'utf8'));
    expect(curatedData.format).toBe('bw-c20-writer-boundary-cost-qualification-receipt');
    expect(curatedData.metadata.baseCommit).toBe('c'.repeat(40));
    expect(curatedData.metadata.harnessDigest).toBe('d'.repeat(64));
    expect(curatedData.metadata.sourceDigest).toBe('d'.repeat(64));
    expect(curatedData.metadata.sourceProvenance).toBeDefined();
    expect(curatedData.metadata.rawResultDigest).toBeDefined();
    expect(curatedData.metadata.startedAt).toBeDefined();
    expect(curatedData.metadata.completedAt).toBeDefined();

    // Verify run-complete.json
    expect(fs.existsSync(res.completePath)).toBe(true);
    expect(fs.statSync(res.completePath).mode & 0o777).toBe(0o600);
    const completeData = JSON.parse(fs.readFileSync(res.completePath, 'utf8'));
    expect(completeData.sourceDigest).toBe('d'.repeat(64));
    expect(completeData.sourceProvenance).toBeDefined();
    expect(completeData.status).toBe('COMPLETED');

    // Verify stdout was sanitized JSON
    expect(loggedOutput).toBeDefined();
    const stdoutParsed = JSON.parse(loggedOutput);
    expect(stdoutParsed.format).toBe('bw-c20-writer-boundary-cost-qualification-receipt');
    expect(stdoutParsed.disclosures.physicalSource).toBe('NOT_MEASURED');
    expect(stdoutParsed.disclosures.defaultRuntime).toBe('NOT_MEASURED');
    expect(stdoutParsed.disclosures.ownerFRecommendation).toBe('HELD');
  });

  test('Unit seam: runQualificationEntry rejects qualification if source provenance changes during capture', async () => {
    const freshScratch = path.join(tmpRoot, 'tampered-scratch');
    const dummyToolsDir = path.join(tmpRoot, 'dummy-tools-tampered');
    fs.mkdirSync(dummyToolsDir, { mode: 0o700 });

    let callCount = 0;
    const dynamicCaptureSource = () => {
      callCount += 1;
      // First call (pre-execution) returns digest 1, second call (post-execution) returns digest 2
      const digest = callCount === 1 ? '1'.repeat(64) : '2'.repeat(64);
      return {
        algorithm: 'sha256-root-relative-v2+scope',
        scope: ['lib'],
        sourceDigest: digest,
        fileCount: 1,
        manifest: {
          format: 'bw-c20-source-manifest',
          version: 1,
          algorithm: 'sha256-root-relative-v2+scope',
          scope: ['lib'],
          sourceDigest: digest,
          fileCount: 1,
          totalBytes: 10,
          files: [{ path: 'lib/test.js', size: 10, mode: '0644', sha256: 'a'.repeat(64) }]
        }
      };
    };

    await expect(runQualificationEntry({
      execute: true,
      qualification: true,
      scratchRoot: freshScratch,
      toolsDir: dummyToolsDir,
      scales: [128, 512, 2048],
      cuts: 2,
      engines: ['restic', 'borg'],
      traceMode: 'classic',
      simulated: false
    }, {
      validateScratchRootPath: p => p,
      verifyBinary: () => true,
      isBwrapAvailable: () => true,
      runNativeQualificationEvidence: async () => ({ publicSummary: { nature: 'bounded-native-qualification-evidence' } }),
      runQualificationMatrix: async () => ({ qualifyingResearchScope: true, trials: [], parentEnvelope: { elapsedMs: 10 } }),
      computeBaseCommit: () => 'c'.repeat(40),
      computeHarnessDigest: () => 'd'.repeat(64),
      captureSourceProvenance: dynamicCaptureSource
    })).rejects.toThrow('Qualification source changed during evidence capture; no qualifying receipt');

    // Verify failure record written
    const failurePath = path.join(freshScratch, 'run-failure.json');
    expect(fs.existsSync(failurePath)).toBe(true);
    expect(fs.statSync(failurePath).mode & 0o777).toBe(0o600);
    const failureData = JSON.parse(fs.readFileSync(failurePath, 'utf8'));
    expect(failureData.status).toBe('FAILED');
    expect(failureData.sourceDigest).toBe('1'.repeat(64));

    // Verify curated-receipt was NOT written
    expect(fs.existsSync(path.join(freshScratch, 'curated-receipt.json'))).toBe(false);
    expect(fs.existsSync(path.join(freshScratch, 'run-complete.json'))).toBe(false);
  });

  test('Unit seam: computeBaseCommit defaults to canonical repo root and ignores unrelated process.cwd() scratch git', () => {
    const scratchGitDir = path.join(tmpRoot, 'unrelated-scratch-git');
    fs.mkdirSync(scratchGitDir, { mode: 0o700 });

    spawnSync('git', ['init'], { cwd: scratchGitDir });
    spawnSync('git', ['config', 'user.email', 'scratch@example.com'], { cwd: scratchGitDir });
    spawnSync('git', ['config', 'user.name', 'Scratch Tester'], { cwd: scratchGitDir });
    fs.writeFileSync(path.join(scratchGitDir, 'dummy.txt'), 'scratch content\n');
    spawnSync('git', ['add', '.'], { cwd: scratchGitDir });
    spawnSync('git', ['commit', '-m', 'unrelated scratch commit'], { cwd: scratchGitDir });

    const scratchRes = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: scratchGitDir, encoding: 'utf8' });
    const scratchCommit = scratchRes.stdout.trim().toLowerCase();

    const origCwd = process.cwd();
    try {
      process.chdir(scratchGitDir);
      // Default computeBaseCommit without arguments must resolve canonical repo root, NOT scratchGitDir
      const canonicalCommit = computeBaseCommit();
      expect(canonicalCommit).not.toBe(scratchCommit);
      expect(/^[0-9a-f]{40,64}$/.test(canonicalCommit)).toBe(true);

      // Explicit scratchGitDir returns scratchCommit
      const explicitScratchCommit = computeBaseCommit(scratchGitDir);
      expect(explicitScratchCommit).toBe(scratchCommit);
    } finally {
      process.chdir(origCwd);
    }
  });
});
