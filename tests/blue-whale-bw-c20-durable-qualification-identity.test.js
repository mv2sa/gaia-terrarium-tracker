'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  validateWorkerDirectorySecurity,
  fingerprintSmallPrivateFile,
  computeArtifactIdentity,
  matchCachedAnalysis,
  BASE_COMMIT_REGEX
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-evidence-identity');
const {
  recoverWorkerEvidence
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-evidence-recovery');

describe('BW-C20 Qualification Evidence Identity and Cache Invariants', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-id-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  function createMockWorkerDir(name = 'worker-trial-0', overrides = {}) {
    const wDir = path.join(tmpRoot, name);
    fs.mkdirSync(wDir, { mode: 0o700 });

    const nonce = 'abcdef123456';
    const workerOutput = {
      kind: 'execute-scale-cuts',
      status: 'COMPLETE',
      scale: 128,
      durationMs: 100,
      scaleResult: { publishedCount: 3 },
      fixtureDetails: {
        roots: { N: path.join(tmpRoot, 'N'), T: path.join(tmpRoot, 'T'), R: path.join(tmpRoot, 'R') },
        journalRoot: path.join(tmpRoot, 'journal'),
        stagingRoot: path.join(tmpRoot, 'staging'),
        sealRoot: path.join(tmpRoot, 'seals'),
        publicationRoot: path.join(tmpRoot, 'pubs'),
        dbPath: path.join(tmpRoot, 'auth.db')
      },
      phases: [{ occurrenceIndex: 0, phase: 'capture' }],
      ...overrides.workerOutput
    };

    fs.writeFileSync(path.join(wDir, 'worker-output.json'), JSON.stringify(workerOutput, null, 2) + '\n', { mode: 0o600 });
    fs.writeFileSync(path.join(wDir, `time-${nonce}.log`), '1.0,0.5,0.2,50000\n', { mode: 0o600 });
    fs.writeFileSync(path.join(wDir, `trace-${nonce}.log`), [
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-capture-start.marker", O_RDONLY) = 4',
      `1 read(5<${path.join(tmpRoot, 'N', 'file')}>, "data", 42) = 42`,
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-capture-end.marker", O_RDONLY) = 4'
    ].join('\n') + '\n', { mode: 0o600 });

    return { wDir, nonce };
  }

  test('validateWorkerDirectorySecurity enforces canonical 0700 paths and rejects symlinks', () => {
    const { wDir } = createMockWorkerDir('valid-worker');
    expect(validateWorkerDirectorySecurity(wDir)).toBe(path.resolve(wDir));

    // Reject non-0700 permissions
    fs.chmodSync(wDir, 0o755);
    expect(() => validateWorkerDirectorySecurity(wDir)).toThrow(/permissions must be 0700/);
    fs.chmodSync(wDir, 0o700);

    // Reject symlinked directory
    const symlinkDir = path.join(tmpRoot, 'symlink-worker');
    fs.symlinkSync(wDir, symlinkDir);
    expect(() => validateWorkerDirectorySecurity(symlinkDir)).toThrow(/symlink or alias forbidden/);
  });

  test('fingerprintSmallPrivateFile enforces regular 0600 mode and size limits', () => {
    const regularFile = path.join(tmpRoot, 'regular.json');
    fs.writeFileSync(regularFile, '{"hello":"world"}\n', { mode: 0o600 });

    const fp = fingerprintSmallPrivateFile(regularFile, 1024);
    expect(fp.sha256).toBeDefined();
    expect(fp.size).toBeGreaterThan(0);

    // Reject non-0600
    fs.chmodSync(regularFile, 0o644);
    expect(() => fingerprintSmallPrivateFile(regularFile, 1024)).toThrow(/permissions must be 0600/);
    fs.chmodSync(regularFile, 0o600);

    // Reject size exceeded
    expect(() => fingerprintSmallPrivateFile(regularFile, 5)).toThrow(/exceeds maximum/);
  });

  test('computeArtifactIdentity validates exact matching nonces and COMPLETE status', async () => {
    const { wDir, nonce } = createMockWorkerDir('nonce-test');

    const id = await computeArtifactIdentity(wDir);
    expect(id.workerName).toBe('nonce-test');
    expect(id.traceFileName).toBe(`trace-${nonce}.log`);
    expect(id.timeFileName).toBe(`time-${nonce}.log`);
    expect(id.workerOutput.sha256).toBeDefined();

    // Mismatched nonce fails
    fs.renameSync(path.join(wDir, `time-${nonce}.log`), path.join(wDir, 'time-999999999999.log'));
    await expect(computeArtifactIdentity(wDir)).rejects.toThrow(/Nonce mismatch/);
  });

  test('Cache lifecycle: exact unchanged artifacts hit cache and preserve UUID', async () => {
    const { wDir } = createMockWorkerDir('cache-hit-worker');
    const mDigest = 'a'.repeat(64);
    const aDigest = 'b'.repeat(64);
    const bCommit = 'c'.repeat(40);

    // First recovery: must analyze and write analysis-UUID.json
    const rec1 = await recoverWorkerEvidence({
      workerDir: wDir,
      measurementHarnessDigest: mDigest,
      analysisHarnessDigest: aDigest,
      baseCommit: bCommit
    });

    expect(rec1.status).toBe('RECOVERED');
    expect(rec1.reused).toBe(false);
    expect(fs.existsSync(rec1.analysisPath)).toBe(true);

    // Second recovery on exact unchanged artifacts: must reuse cached analysis and preserve path/UUID
    const rec2 = await recoverWorkerEvidence({
      workerDir: wDir,
      measurementHarnessDigest: mDigest,
      analysisHarnessDigest: aDigest,
      baseCommit: bCommit
    });

    expect(rec2.status).toBe('RECOVERED');
    expect(rec2.reused).toBe(true);
    expect(rec2.analysisPath).toBe(rec1.analysisPath);
    expect(rec2.analysisRecord.artifactIdentity.workerOutput.sha256).toBe(rec1.analysisRecord.artifactIdentity.workerOutput.sha256);
  });

  test('Cache invalidation on worker-output mutation triggers re-analysis', async () => {
    const { wDir } = createMockWorkerDir('mutate-output-worker');
    const mDigest = '1'.repeat(64);
    const aDigest = '2'.repeat(64);
    const bCommit = '3'.repeat(40);

    const rec1 = await recoverWorkerEvidence({
      workerDir: wDir,
      measurementHarnessDigest: mDigest,
      analysisHarnessDigest: aDigest,
      baseCommit: bCommit
    });
    expect(rec1.reused).toBe(false);

    // Mutate worker-output.json (change publishedCount)
    const outData = JSON.parse(fs.readFileSync(path.join(wDir, 'worker-output.json'), 'utf8'));
    outData.scaleResult.publishedCount = 6;
    fs.writeFileSync(path.join(wDir, 'worker-output.json'), JSON.stringify(outData, null, 2) + '\n', { mode: 0o600 });

    // Cache must be invalidated because workerOutput sha256 changed
    const rec2 = await recoverWorkerEvidence({
      workerDir: wDir,
      measurementHarnessDigest: mDigest,
      analysisHarnessDigest: aDigest,
      baseCommit: bCommit
    });

    expect(rec2.reused).toBe(false);
    expect(rec2.analysisPath).not.toBe(rec1.analysisPath);
    expect(rec2.analysisRecord.workerOutputSummary.publishedRecordCount).toBe(6);
  });

  test('Cache invalidation on time log or trace log mutation triggers re-analysis', async () => {
    const { wDir, nonce } = createMockWorkerDir('mutate-logs-worker');
    const mDigest = '4'.repeat(64);
    const aDigest = '5'.repeat(64);
    const bCommit = '6'.repeat(40);

    const rec1 = await recoverWorkerEvidence({
      workerDir: wDir,
      measurementHarnessDigest: mDigest,
      analysisHarnessDigest: aDigest,
      baseCommit: bCommit
    });
    expect(rec1.reused).toBe(false);

    // Mutate time log
    fs.writeFileSync(path.join(wDir, `time-${nonce}.log`), '2.5,1.0,0.4,60000\n', { mode: 0o600 });

    const rec2 = await recoverWorkerEvidence({
      workerDir: wDir,
      measurementHarnessDigest: mDigest,
      analysisHarnessDigest: aDigest,
      baseCommit: bCommit
    });

    expect(rec2.reused).toBe(false);
    expect(rec2.analysisPath).not.toBe(rec1.analysisPath);

    // Mutate trace log
    fs.appendFileSync(path.join(wDir, `trace-${nonce}.log`), '1 read(5</source/extra>, "z", 10) = 10\n');

    const rec3 = await recoverWorkerEvidence({
      workerDir: wDir,
      measurementHarnessDigest: mDigest,
      analysisHarnessDigest: aDigest,
      baseCommit: bCommit
    });

    expect(rec3.reused).toBe(false);
    expect(rec3.analysisPath).not.toBe(rec2.analysisPath);
  });

  test('Cross-worker cache copy rejected: foreign analysis is not reused', async () => {
    const { wDir: dirA } = createMockWorkerDir('worker-A');
    const { wDir: dirB } = createMockWorkerDir('worker-B');
    const mDigest = '7'.repeat(64);
    const aDigest = '8'.repeat(64);
    const bCommit = '9'.repeat(40);

    const recA = await recoverWorkerEvidence({
      workerDir: dirA,
      measurementHarnessDigest: mDigest,
      analysisHarnessDigest: aDigest,
      baseCommit: bCommit
    });

    // Maliciously copy worker A's analysis file into worker B's directory
    const stolenAnalysisPath = path.join(dirB, path.basename(recA.analysisPath));
    fs.copyFileSync(recA.analysisPath, stolenAnalysisPath);

    // Worker B must reject the foreign cached analysis and perform its own analysis
    const recB = await recoverWorkerEvidence({
      workerDir: dirB,
      measurementHarnessDigest: mDigest,
      analysisHarnessDigest: aDigest,
      baseCommit: bCommit
    });

    expect(recB.reused).toBe(false);
    expect(recB.analysisPath).not.toBe(stolenAnalysisPath);
    expect(recB.analysisRecord.artifactIdentity.workerName).toBe('worker-B');
    expect(recB.analysisRecord.artifactIdentity.workerDir).toBe(path.resolve(dirB));
  });

  test('Base commit regex strictly validates 40-hex or 64-hex strings', () => {
    expect(BASE_COMMIT_REGEX.test('e4fbd6b0200713a60c280c878427312d3d04d0fe')).toBe(true); // 40-char
    expect(BASE_COMMIT_REGEX.test('a'.repeat(64))).toBe(true); // 64-char
    expect(BASE_COMMIT_REGEX.test('a'.repeat(39))).toBe(false);
    expect(BASE_COMMIT_REGEX.test('a'.repeat(41))).toBe(false);
    expect(BASE_COMMIT_REGEX.test('a'.repeat(63))).toBe(false);
    expect(BASE_COMMIT_REGEX.test('a'.repeat(65))).toBe(false);
    expect(BASE_COMMIT_REGEX.test('G'.repeat(40))).toBe(false);
  });

  test('An append between fingerprinting and analysis cannot publish a mismatched record', async () => {
    const { wDir, nonce } = createMockWorkerDir('append-during-analysis');
    const { analyzeTraceFile } = require('../tools/blue-whale/bw-c20-durable-admission/qualification-trace-stream');
    const result = await recoverWorkerEvidence({
      workerDir: wDir, measurementHarnessDigest: 'a'.repeat(64),
      analysisHarnessDigest: 'b'.repeat(64), baseCommit: 'c'.repeat(40),
      dependencies: { analyzeTraceFile: async options => {
        fs.appendFileSync(path.join(wDir, `trace-${nonce}.log`), '1 read(5</source/late>, "x", 1) = 1\n');
        return analyzeTraceFile(options);
      } }
    });
    expect(result.status).toBe('PARTIAL');
    expect(result.error).toMatch(/changed between fingerprinting and analysis/);
    expect(fs.readdirSync(wDir).filter(name => name.startsWith('analysis-'))).toEqual([]);
  });

  test('actual 0644 time log with 0600 worker output inside canonical 0700 root is accepted', async () => {
    const { wDir, nonce } = createMockWorkerDir('actual-0644-worker');
    const timePath = path.join(wDir, `time-${nonce}.log`);
    const tracePath = path.join(wDir, `trace-${nonce}.log`);
    fs.chmodSync(timePath, 0o644);
    fs.chmodSync(tracePath, 0o644);

    const id = await computeArtifactIdentity(wDir);
    expect(id.workerName).toBe('actual-0644-worker');
    expect(id.observedMode).toBe('0644');
    expect(id.timingLogProtection).toBe('PRIVATE_WORKER_DIRECTORY_0700');
    expect(id.timeLog.mode).toBe(0o644);
    expect(id.timeLog.observedMode).toBe('0644');
    expect(id.timeLog.timingLogProtection).toBe('PRIVATE_WORKER_DIRECTORY_0700');
    expect(id.workerOutput.mode).toBe(0o600);
    expect(id.workerOutput.observedMode).toBe('0600');

    const rec = await recoverWorkerEvidence({
      workerDir: wDir,
      measurementHarnessDigest: 'a'.repeat(64),
      analysisHarnessDigest: 'b'.repeat(64),
      baseCommit: 'c'.repeat(40)
    });
    expect(rec.status).toBe('RECOVERED');
    expect(rec.analysisRecord.artifactIdentity.timeLog.mode).toBe(0o644);
    expect(rec.analysisRecord.artifactIdentity.timeLog.observedMode).toBe('0644');
    expect(rec.analysisRecord.artifactIdentity.timeLog.timingLogProtection).toBe('PRIVATE_WORKER_DIRECTORY_0700');
  });

  test('public parent with 0755 permissions fails identity validation and timing helper', async () => {
    const { wDir, nonce } = createMockWorkerDir('public-parent-worker');
    const timePath = path.join(wDir, `time-${nonce}.log`);
    fs.chmodSync(timePath, 0o644);

    fs.chmodSync(wDir, 0o755);
    await expect(computeArtifactIdentity(wDir)).rejects.toThrow(/permissions must be 0700/);
    expect(() => fingerprintSmallPrivateFile(timePath, 1024, { allowPrivateTimingLog0644: true })).toThrow(/permissions must be 0700/);
  });

  test('loose modes 0664, 0660, 0666, 0620 for time log are strictly rejected', async () => {
    const { wDir, nonce } = createMockWorkerDir('loose-modes-worker');
    const timePath = path.join(wDir, `time-${nonce}.log`);

    for (const badMode of [0o664, 0o660, 0o666, 0o620]) {
      fs.chmodSync(timePath, badMode);
      await expect(computeArtifactIdentity(wDir)).rejects.toThrow(/File permissions must be 0600 or 0644/);
      expect(() => fingerprintSmallPrivateFile(timePath, 1024, { allowPrivateTimingLog0644: true })).toThrow(/File permissions must be 0600 or 0644/);
    }
  });

  test('default fingerprintSmallPrivateFile helper on arbitrary regular 0644 file still rejects', () => {
    const arbFile = path.join(tmpRoot, 'arbitrary.txt');
    fs.writeFileSync(arbFile, 'content\n', { mode: 0o644 });
    expect(() => fingerprintSmallPrivateFile(arbFile, 1024)).toThrow(/permissions must be 0600/);
    expect(() => fingerprintSmallPrivateFile(arbFile, 1024, {})).toThrow(/permissions must be 0600/);
  });

  test('symlinked time log fails identity computation and fingerprint helper', async () => {
    const { wDir, nonce } = createMockWorkerDir('symlink-time-worker');
    const timePath = path.join(wDir, `time-${nonce}.log`);
    const realTimePath = path.join(tmpRoot, 'real-time.log');
    fs.renameSync(timePath, realTimePath);
    fs.chmodSync(realTimePath, 0o644);
    fs.symlinkSync(realTimePath, timePath);

    await expect(computeArtifactIdentity(wDir)).rejects.toThrow();
    expect(() => fingerprintSmallPrivateFile(timePath, 1024, { allowPrivateTimingLog0644: true })).toThrow();
  });

  test('Cache invalidation on time log mode change triggers re-analysis', async () => {
    const { wDir, nonce } = createMockWorkerDir('mutate-mode-worker');
    const timePath = path.join(wDir, `time-${nonce}.log`);
    fs.chmodSync(timePath, 0o644);

    const mDigest = 'd'.repeat(64);
    const aDigest = 'e'.repeat(64);
    const bCommit = 'f'.repeat(40);

    const rec1 = await recoverWorkerEvidence({
      workerDir: wDir,
      measurementHarnessDigest: mDigest,
      analysisHarnessDigest: aDigest,
      baseCommit: bCommit
    });
    expect(rec1.status).toBe('RECOVERED');
    expect(rec1.reused).toBe(false);
    expect(rec1.analysisRecord.artifactIdentity.timeLog.mode).toBe(0o644);

    // Chmod time log to 0600 (without changing content)
    fs.chmodSync(timePath, 0o600);

    const rec2 = await recoverWorkerEvidence({
      workerDir: wDir,
      measurementHarnessDigest: mDigest,
      analysisHarnessDigest: aDigest,
      baseCommit: bCommit
    });
    expect(rec2.status).toBe('RECOVERED');
    expect(rec2.reused).toBe(false);
    expect(rec2.analysisPath).not.toBe(rec1.analysisPath);
    expect(rec2.analysisRecord.artifactIdentity.timeLog.mode).toBe(0o600);
  });
});
