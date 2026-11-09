'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  analyzeTraceFile,
  caseRoles,
  unionRoles,
  MAX_LINE_LENGTH
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-trace-stream');
const {
  recoverWorkerEvidence,
  recoverEvidence
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-evidence-recovery');
const { attributeTrace } = require('../tools/blue-whale/bw-c20-durable-admission/qualification-trace');
const { splitReusedResult } = require('../tools/blue-whale/bw-c20-durable-admission/qualification-analysis-result');

describe('BW-C20 Streaming Trace Analysis and Evidence Recovery', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-stream-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('1. Stream vs in-memory oracle on known 7/11 reads, markers and sync calls', async () => {
    const traceLines = [
      '1 openat(AT_FDCWD, "/usr/lib/libc.so", O_RDONLY) = 3',
      '1 read(3</usr/lib/libc.so>, "startup", 100) = 100',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-capture-start.marker", O_RDONLY) = 4',
      '1 read(5</source/data>, "x", 7) = 7',
      '1 fsync(5</source/data>) = 0',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-capture-end.marker", O_RDONLY) = 4',
      '1 openat(AT_FDCWD, "/tmp/inter-phase.tmp", O_RDONLY) = 6',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-1-capture-start.marker", O_RDONLY) = 4',
      '1 read(5</source/data>, "y", 11) = 11',
      '1 fdatasync(5</source/data>) = 0',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-1-capture-end.marker", O_RDONLY) = 4',
      '1 read(3</usr/lib/libc.so>, "shutdown", 50) = 50'
    ];

    const traceFile = path.join(tmpRoot, 'oracle-comparison.trace');
    fs.writeFileSync(traceFile, traceLines.join('\n') + '\n');

    const roles = {
      sourceBoundaries: ['/source'],
      witnessBoundaries: [],
      stagingBoundaries: [],
      sharedAuthorityDbBoundaries: [],
      metadataBoundaries: [],
      coordinationShm: []
    };

    const phases = [
      { occurrenceIndex: 0, phase: 'capture' },
      { occurrenceIndex: 1, phase: 'capture' }
    ];

    const streamResult = await analyzeTraceFile({ traceFile, roles, phases });

    expect(streamResult.measurementStatus).toBe('COMPLETE');
    expect(streamResult.normalizedTraceStatus).toBe('COMPLETE');
    expect(streamResult.partitionStatus).toBe('COMPLETE');
    expect(streamResult.counterIntegrity).toBe(true);

    // Verify per-marker occurrences match expected 7 and 11 byte reads
    const p0 = streamResult.phaseAttributions['0:capture'];
    const p1 = streamResult.phaseAttributions['1:capture'];
    expect(p0.sourceReadsBytes).toBe(7);
    expect(p0.sourceReadsCount).toBe(1);
    expect(p0.syncCalls).toBe(1);

    expect(p1.sourceReadsBytes).toBe(11);
    expect(p1.sourceReadsCount).toBe(1);
    expect(p1.syncCalls).toBe(1);

    // Verify rootNodeOverall has exact aggregate sums without duplication
    const root = streamResult.rootNodeOverall;
    expect(root.sourceReadsBytes).toBe(18);
    expect(root.sourceReadsCount).toBe(2);
    expect(root.syncCalls).toBe(2);

    // Compare with in-memory oracle attributeTrace on full text
    const inMemoryRoot = attributeTrace(traceLines.join('\n'), roles);
    expect(root.sourceReadsBytes).toBe(inMemoryRoot.sourceReadsBytes);
    expect(root.sourceReadsCount).toBe(inMemoryRoot.sourceReadsCount);
    expect(root.syncCalls).toBe(inMemoryRoot.syncCalls);
  });

  test('2. Reused group multi-trial isolation: peer payload is not counted in trial local windows', async () => {
    const traceLines = [
      '1 openat(AT_FDCWD, "/usr/lib/libc.so", O_RDONLY) = 3',
      '1 read(3</usr/lib/libc.so>, "startup", 100) = 100',
      // Trial 8 marker window
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-capture-start.marker", O_RDONLY) = 4',
      '1 pread64(5</source/trial-8/data>, "x", 20, 0) = 20',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-capture-end.marker", O_RDONLY) = 4',
      // Inter-trial shared activity
      '1 fsync(6</shared/db>) = 0',
      // Trial 9 marker window
      '1 openat(AT_FDCWD, "/control/.marker-bnd-1-capture-start.marker", O_RDONLY) = 4',
      '1 pread64(7</source/trial-9/data>, "y", 30, 0) = 30',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-1-capture-end.marker", O_RDONLY) = 4'
    ];

    const traceFile = path.join(tmpRoot, 'multi-trial-group.trace');
    fs.writeFileSync(traceFile, traceLines.join('\n') + '\n');

    const caseRolesMap = {
      'trial-8': {
        sourceBoundaries: ['/source/trial-8'],
        witnessBoundaries: [],
        stagingBoundaries: [],
        sharedAuthorityDbBoundaries: ['/shared/db'],
        metadataBoundaries: [],
        coordinationShm: []
      },
      'trial-9': {
        sourceBoundaries: ['/source/trial-9'],
        witnessBoundaries: [],
        stagingBoundaries: [],
        sharedAuthorityDbBoundaries: ['/shared/db'],
        metadataBoundaries: [],
        coordinationShm: []
      }
    };

    const phases = [
      { occurrenceIndex: 0, phase: 'capture', metadata: { trialId: 'trial-8' } },
      { occurrenceIndex: 1, phase: 'capture', metadata: { trialId: 'trial-9' } }
    ];

    const streamResult = await analyzeTraceFile({
      traceFile,
      phases,
      caseRolesMap,
      groupId: 'reused-2048-fixed-change'
    });

    expect(streamResult.measurementStatus).toBe('COMPLETE');
    expect(streamResult.trialSummaries).toBeDefined();

    const t8 = streamResult.trialSummaries['trial-8'];
    const t9 = streamResult.trialSummaries['trial-9'];

    expect(t8).toBeDefined();
    expect(t9).toBeDefined();

    // Trial 8 only measures trial 8's marker window reads (20 bytes), NOT peer trial 9's (30 bytes)
    expect(t8.rootNodeOverall.sourceReadsBytes).toBe(20);
    expect(t9.rootNodeOverall.sourceReadsBytes).toBe(30);
    expect(t8.rootNodeOverall.syncCalls).toBe(0);
    expect(t9.rootNodeOverall.syncCalls).toBe(0);
    expect(streamResult.sharedGroupEvidence.unassignedIo.syncCalls).toBe(1);
    expect(t8.phaseAttributions.unassigned).toBeUndefined();

    // Group envelope scope is labeled non-additive
    expect(t8.processEnvelopeScope).toContain('reused-2048-fixed-change');
    expect(t8.processEnvelopeScope).toContain('not additive');
  });

  test('3. Resumed cross-marker join: normalizes across lines and handles cross-phase bounds', async () => {
    // Syscall starts in marker 0, resumes outside marker 0
    const traceLines = [
      '10 openat(AT_FDCWD, "/control/.marker-bnd-0-capture-start.marker", O_RDONLY) = 4',
      '10 pread64(5</source/data>,  <unfinished ...>',
      '10 openat(AT_FDCWD, "/control/.marker-bnd-0-capture-end.marker", O_RDONLY) = 4',
      '10 <... pread64 resumed>"payload", 7, 0) = 7'
    ];

    const traceFile = path.join(tmpRoot, 'resumed-cross.trace');
    fs.writeFileSync(traceFile, traceLines.join('\n') + '\n');

    const roles = { sourceBoundaries: ['/source'] };
    const phases = [{ occurrenceIndex: 0, phase: 'capture' }];

    const result = await analyzeTraceFile({ traceFile, roles, phases });

    // Ambiguous cross-marker resume is attributed to start marker but flags normalizedTraceStatus INCOMPLETE
    expect(result.normalizedTraceStatus).toBe('INCOMPLETE');
    expect(result.phaseAttributions['0:capture'].sourceReadsBytes).toBeNull();
  });

  test('4. Negatives: oversize line, overlapping markers, mmap source, and io_uring detected', async () => {
    // 4a. Oversize line rejected
    const longLine = '1 read(5</source/data>, "' + 'a'.repeat(MAX_LINE_LENGTH + 10) + '") = 10\n';
    const oversizeFile = path.join(tmpRoot, 'oversize.trace');
    fs.writeFileSync(oversizeFile, longLine);
    const oversizeRes = await analyzeTraceFile({ traceFile: oversizeFile, roles: { sourceBoundaries: ['/source'] } });
    expect(oversizeRes.counterIntegrity).toBe(false);
    expect(oversizeRes.measurementStatus).toBe('INCOMPLETE');

    // 4b. Overlapping markers
    const overlapLines = [
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-phaseA-start.marker", O_RDONLY) = 4',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-1-phaseB-start.marker", O_RDONLY) = 4',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-phaseA-end.marker", O_RDONLY) = 4'
    ];
    const overlapFile = path.join(tmpRoot, 'overlap.trace');
    fs.writeFileSync(overlapFile, overlapLines.join('\n') + '\n');
    const overlapRes = await analyzeTraceFile({ traceFile: overlapFile, roles: {} });
    expect(overlapRes.partitionStatus).toBe('INCOMPLETE');

    // 4c. mmap on source file
    const mmapLines = [
      '1 mmap(NULL, 4096, PROT_READ, MAP_PRIVATE, 5</source/data>, 0) = 0x7fff'
    ];
    const mmapFile = path.join(tmpRoot, 'mmap.trace');
    fs.writeFileSync(mmapFile, mmapLines.join('\n') + '\n');
    const mmapRes = await analyzeTraceFile({ traceFile: mmapFile, roles: { sourceBoundaries: ['/source'] } });
    expect(mmapRes.rootNodeOverall.mmapSourceDetected).toBe(true);
    expect(mmapRes.rootNodeOverall.status).toBe('INCOMPLETE');
    expect(mmapRes.rootNodeOverall.sourceReadsBytes).toBeNull();

    // 4d. Auxiliary roles null consistency
    const unassignedRoles = {
      sourceBoundaries: ['/source']
      // witness, staging, sharedAuthorityDb are empty
    };
    const simpleLine = '1 read(5</source/data>, "x", 4) = 4\n';
    const simpleFile = path.join(tmpRoot, 'simple.trace');
    fs.writeFileSync(simpleFile, simpleLine);
    const simpleRes = await analyzeTraceFile({ traceFile: simpleFile, roles: unassignedRoles });
    expect(simpleRes.rootNodeOverall.buckets.witness.readBytes).toBeNull();
    expect(simpleRes.rootNodeOverall.buckets.staging.readBytes).toBeNull();
    expect(simpleRes.rootNodeOverall.buckets.sharedAuthorityDb.readBytes).toBeNull();
    expect(simpleRes.rootNodeOverall.buckets.source.readBytes).toBeNull();
    expect(simpleRes.measurementStatus).toBe('INCOMPLETE');

    // With proper markers, observed 4 is verified
    const markerLines = [
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-phase-start.marker", O_RDONLY) = 4',
      '1 read(5</source/data>, "x", 4) = 4',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-phase-end.marker", O_RDONLY) = 4'
    ];
    const markerFile = path.join(tmpRoot, 'marker-simple.trace');
    fs.writeFileSync(markerFile, markerLines.join('\n') + '\n');
    const markerRes = await analyzeTraceFile({
      traceFile: markerFile,
      roles: unassignedRoles,
      phases: [{ occurrenceIndex: 0, phase: 'phase' }]
    });
    expect(markerRes.measurementStatus).toBe('COMPLETE');
    expect(markerRes.rootNodeOverall.buckets.source.readBytes).toBe(4);
    expect(markerRes.phaseAttributions['0:phase'].sourceReadsBytes).toBe(4);
  });

  test('5. Large file streaming chunk performance without OOM or V8 string limit errors', async () => {
    // Generate 15,000 lines of strace output across multiple markers
    const largeFile = path.join(tmpRoot, 'large-streaming.trace');
    const writeStream = fs.createWriteStream(largeFile);

    writeStream.write('1 openat(AT_FDCWD, "/control/.marker-bnd-0-scale-start.marker", O_RDONLY) = 4\n');
    for (let i = 0; i < 15000; i++) {
      writeStream.write('1 pread64(5</source/db>, "data", 4096, 0) = 4096\n');
    }
    writeStream.write('1 openat(AT_FDCWD, "/control/.marker-bnd-0-scale-end.marker", O_RDONLY) = 4\n');

    await new Promise(r => writeStream.end(r));

    const roles = { sourceBoundaries: ['/source'] };
    const phases = [{ occurrenceIndex: 0, phase: 'scale' }];

    const startMemory = process.memoryUsage().heapUsed;
    const res = await analyzeTraceFile({ traceFile: largeFile, roles, phases });
    const endMemory = process.memoryUsage().heapUsed;

    expect(res.measurementStatus).toBe('COMPLETE');
    expect(res.phaseAttributions['0:scale'].sourceReadsBytes).toBe(15000 * 4096);
    expect(res.phaseAttributions['0:scale'].sourceReadsCount).toBe(15000);
    expect(res.rootNodeOverall.sourceReadsBytes).toBe(15000 * 4096);

    // Heap growth is tightly bounded
    const heapDiffMb = (endMemory - startMemory) / (1024 * 1024);
    expect(heapDiffMb).toBeLessThan(50);
  });

  test('6. Evidence recovery helper: parses worker directory and writes analysis.json with mode 0600', async () => {
    const workerDir = path.join(tmpRoot, 'fresh-trial-test');
    fs.mkdirSync(workerDir, { mode: 0o700 });

    const workerOutput = {
      status: 'COMPLETE',
      kind: 'execute-scale-cuts',
      scale: 128,
      fixtureDetails: {
        roots: { N: path.join(tmpRoot, 'N'), T: path.join(tmpRoot, 'T'), R: path.join(tmpRoot, 'R') },
        journalRoot: path.join(tmpRoot, 'journal'),
        stagingRoot: path.join(tmpRoot, 'staging'),
        sealRoot: path.join(tmpRoot, 'seals'),
        publicationRoot: path.join(tmpRoot, 'pubs'),
        dbPath: path.join(tmpRoot, 'authority.db')
      },
      phases: [{ occurrenceIndex: 0, phase: 'capture' }]
    };
    fs.writeFileSync(path.join(workerDir, 'worker-output.json'), JSON.stringify(workerOutput, null, 2), { mode: 0o600 });

    const traceFile = path.join(workerDir, 'trace-123456789abc.log');
    fs.writeFileSync(traceFile, [
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-capture-start.marker", O_RDONLY) = 4',
      `1 read(5<${path.join(tmpRoot, 'N', 'file')}>, "data", 42) = 42`,
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-capture-end.marker", O_RDONLY) = 4'
    ].join('\n') + '\n', { mode: 0o600 });

    const timeFile = path.join(workerDir, 'time-123456789abc.log');
    fs.writeFileSync(timeFile, '1.23,0.45,0.12,45000\n', { mode: 0o600 });

    const recovered = await recoverWorkerEvidence({
      workerDir,
      measurementHarnessDigest: 'a'.repeat(64),
      analysisHarnessDigest: 'b'.repeat(64),
      baseCommit: 'c'.repeat(40)
    });

    expect(recovered.status).toBe('RECOVERED');
    expect(fs.existsSync(recovered.analysisPath)).toBe(true);
    expect(fs.statSync(recovered.analysisPath).mode & 0o777).toBe(0o600);

    const analysisJson = JSON.parse(fs.readFileSync(recovered.analysisPath, 'utf8'));
    expect(analysisJson.nature).toBe('bw-c20-durable-qualification-recovered-analysis');
    expect(analysisJson.reconstructedFromRetainedEvidence).toBe(true);
    expect(analysisJson.measurementHarnessDigest).toBe('a'.repeat(64));
    expect(analysisJson.analysisHarnessDigest).toBe('b'.repeat(64));
    expect(analysisJson.baseCommit).toBe('c'.repeat(40));
    expect(analysisJson.traceAnalysis.measurementStatus).toBe('COMPLETE');
    expect(analysisJson.traceAnalysis.phaseAttributions['0:capture'].sourceReadsBytes).toBe(42);
    expect(analysisJson.workerOutputSummary.publishedRecordCount).toBeNull();

    workerOutput.scaleResult = { publishedCount: 3 };
    fs.writeFileSync(path.join(workerDir, 'worker-output.json'), JSON.stringify(workerOutput), { mode: 0o600 });
    const newer = await recoverWorkerEvidence({ workerDir, measurementHarnessDigest: 'a'.repeat(64),
      analysisHarnessDigest: 'd'.repeat(64), baseCommit: 'c'.repeat(40) });
    expect(newer.analysisRecord.analysisHarnessDigest).toBe('d'.repeat(64));
    expect(newer.analysisRecord.workerOutputSummary.publishedRecordCount).toBe(3);
    expect(newer.analysisPath).not.toBe(recovered.analysisPath);

    workerOutput.cases = [{ trialId: 'a', fixtureDetails: workerOutput.fixtureDetails, scaleResult: { publishedCount: 3 } },
      { trialId: 'b', fixtureDetails: workerOutput.fixtureDetails, scaleResult: { publishedCount: 3 } }];
    delete workerOutput.scaleResult;
    fs.writeFileSync(path.join(workerDir, 'worker-output.json'), JSON.stringify(workerOutput), { mode: 0o600 });
    const otherBase = await recoverWorkerEvidence({ workerDir, measurementHarnessDigest: 'a'.repeat(64),
      analysisHarnessDigest: 'd'.repeat(64), baseCommit: 'e'.repeat(40) });
    expect(otherBase.analysisRecord.baseCommit).toBe('e'.repeat(40));
    expect(otherBase.analysisRecord.workerOutputSummary.publishedRecordCount).toBe(6);
  });

  test('Planner group IDs resolve to the same canonical exported shared evidence', () => {
    const batch = { sharedGroupEvidence: { groupId: 'reused-128-fixed-change', scope: 'shared' },
      trialSummaries: { 'trial-0': { rootNodeOverall: {}, phaseAttributions: {}, ioScope: 'trial windows' } },
      workerOutput: { phases: [], cases: [{ trialId: 'trial-0', workload: 'fixed-change', repeat: 1,
        fixtureDetails: {}, scaleResult: { scale: 128, metrics: {} } }], meterSnapshot: {} } };
    const [trial] = splitReusedResult(batch, 'group-128-fixed-change');
    expect(trial.result.groupId).toBe('group-128-fixed-change');
    expect(trial.result.sharedGroupEvidence.groupId).toBe(trial.result.groupId);
  });

  test('7. Top-level recoverEvidence validates digest and generates recovered-evidence-index.json', async () => {
    const evidenceRoot = path.join(tmpRoot, 'evidence-root');
    const matrixDir = path.join(evidenceRoot, 'matrix');
    fs.mkdirSync(matrixDir, { recursive: true, mode: 0o700 });

    const runContext = {
      startedAt: new Date().toISOString(),
      baseCommit: 'd'.repeat(40),
      harnessDigest: 'e'.repeat(64),
      configuration: { scales: [128, 512, 2048] },
      status: 'STARTED'
    };
    fs.writeFileSync(path.join(evidenceRoot, 'run-context.json'), JSON.stringify(runContext, null, 2), { mode: 0o600 });

    // Digest mismatch rejects
    await expect(recoverEvidence({
      evidenceRoot,
      expectedMeasurementDigest: 'f'.repeat(64)
    })).rejects.toThrow(/Measurement harness digest mismatch/);

    // Matching digest proceeds and creates index
    const index = await recoverEvidence({
      evidenceRoot,
      expectedMeasurementDigest: 'e'.repeat(64),
      analysisHarnessDigest: 'a'.repeat(64)
    });

    expect(index.nature).toBe('bw-c20-durable-qualification-recovered-evidence-index');
    expect(index.measurementHarnessDigest).toBe('e'.repeat(64));
    expect(index.analysisHarnessDigest).toBe('a'.repeat(64));
    expect(fs.existsSync(path.join(evidenceRoot, 'recovered-evidence-index.json'))).toBe(true);
    expect(fs.statSync(path.join(evidenceRoot, 'recovered-evidence-index.json')).mode & 0o777).toBe(0o600);
  });

  test('8. Proven defect regression: repeated completed marker pair for "0:write" fails closed to INCOMPLETE', async () => {
    const traceLines = [
      '1 openat(AT_FDCWD, "/source/boot.dat", O_RDONLY) = 3',
      // Pair 1: 0:write
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-write-start.marker", O_RDONLY) = 4',
      '1 read(5</source/data>, "seven__", 7) = 7',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-write-end.marker", O_RDONLY) = 4',
      // Intermediate activity
      '1 openat(AT_FDCWD, "/tmp/intermediate", O_RDONLY) = 6',
      // Pair 2 (duplicate): 0:write repeated
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-write-start.marker", O_RDONLY) = 4',
      '1 read(5</source/data>, "eleven_byte", 11) = 11',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-write-end.marker", O_RDONLY) = 4'
    ];

    const traceFile = path.join(tmpRoot, 'duplicate-marker-pair.trace');
    fs.writeFileSync(traceFile, traceLines.join('\n') + '\n');

    const roles = { sourceBoundaries: ['/source'] };
    const phases = [{ occurrenceIndex: 0, phase: 'write' }];

    const result = await analyzeTraceFile({ traceFile, roles, phases });

    expect(result.partitionStatus).toBe('INCOMPLETE');
    expect(result.measurementStatus).toBe('INCOMPLETE');
    expect(result.rootNodeOverall.sourceReadsBytes).toBeNull();
    expect(result.phaseAttributions['0:write'].sourceReadsBytes).toBeNull();
  });

  test('9. Rejection of duplicate expected occurrence keys in phases configuration', async () => {
    const traceLines = [
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-write-start.marker", O_RDONLY) = 4',
      '1 read(5</source/data>, "data", 4) = 4',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-write-end.marker", O_RDONLY) = 4'
    ];

    const traceFile = path.join(tmpRoot, 'duplicate-expected.trace');
    fs.writeFileSync(traceFile, traceLines.join('\n') + '\n');

    const roles = { sourceBoundaries: ['/source'] };
    // Duplicate occurrence key in phases configuration
    const phases = [
      { occurrenceIndex: 0, phase: 'write' },
      { occurrenceIndex: 0, phase: 'write' }
    ];

    const result = await analyzeTraceFile({ traceFile, roles, phases });

    expect(result.partitionStatus).toBe('INCOMPLETE');
    expect(result.measurementStatus).toBe('INCOMPLETE');
    expect(result.rootNodeOverall.sourceReadsBytes).toBeNull();
  });

  test('9b. Rejection of malformed declared phases (missing phase, null, or invalid index)', async () => {
    const traceLines = [
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-write-start.marker", O_RDONLY) = 4',
      '1 read(5</source/data>, "seven__", 7) = 7',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-write-end.marker", O_RDONLY) = 4'
    ];

    const traceFile = path.join(tmpRoot, 'malformed-declared.trace');
    fs.writeFileSync(traceFile, traceLines.join('\n') + '\n');

    const roles = { sourceBoundaries: ['/source'] };

    // Case 1: missing phase on second descriptor - exact review counterexample
    const missingPhaseResult = await analyzeTraceFile({
      traceFile,
      roles,
      phases: [{ occurrenceIndex: 0, phase: 'write' }, { occurrenceIndex: 1 }]
    });
    expect(missingPhaseResult.partitionStatus).toBe('INCOMPLETE');
    expect(missingPhaseResult.measurementStatus).toBe('INCOMPLETE');
    expect(missingPhaseResult.rootNodeOverall.sourceReadsBytes).toBeNull();
    expect(missingPhaseResult.phaseAttributions['0:write'].sourceReadsBytes).toBeNull();

    // Case 2: null entry in phases array
    const nullEntryResult = await analyzeTraceFile({
      traceFile,
      roles,
      phases: [{ occurrenceIndex: 0, phase: 'write' }, null]
    });
    expect(nullEntryResult.partitionStatus).toBe('INCOMPLETE');
    expect(nullEntryResult.measurementStatus).toBe('INCOMPLETE');

    // Case 3: invalid occurrence index (negative)
    const negIndexResult = await analyzeTraceFile({
      traceFile,
      roles,
      phases: [{ occurrenceIndex: -1, phase: 'write' }]
    });
    expect(negIndexResult.partitionStatus).toBe('INCOMPLETE');
    expect(negIndexResult.measurementStatus).toBe('INCOMPLETE');

    // Case 4: non-integer occurrence index
    const nonIntResult = await analyzeTraceFile({
      traceFile,
      roles,
      phases: [{ occurrenceIndex: 'zero', phase: 'write' }]
    });
    expect(nonIntResult.partitionStatus).toBe('INCOMPLETE');
    expect(nonIntResult.measurementStatus).toBe('INCOMPLETE');

    // Case 5: empty phase name
    const emptyPhaseResult = await analyzeTraceFile({
      traceFile,
      roles,
      phases: [{ occurrenceIndex: 0, phase: '' }]
    });
    expect(emptyPhaseResult.partitionStatus).toBe('INCOMPLETE');
    expect(emptyPhaseResult.measurementStatus).toBe('INCOMPLETE');

    // Case 6: non-string phase name
    const numPhaseResult = await analyzeTraceFile({
      traceFile,
      roles,
      phases: [{ occurrenceIndex: 0, phase: 123 }]
    });
    expect(numPhaseResult.partitionStatus).toBe('INCOMPLETE');
    expect(numPhaseResult.measurementStatus).toBe('INCOMPLETE');
  });

  test('10. Unexpected start/end markers in trace fail closed to INCOMPLETE', async () => {
    const traceLines = [
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-write-start.marker", O_RDONLY) = 4',
      '1 read(5</source/data>, "data", 4) = 4',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-write-end.marker", O_RDONLY) = 4',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-99-unexpected-start.marker", O_RDONLY) = 4',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-99-unexpected-end.marker", O_RDONLY) = 4'
    ];

    const traceFile = path.join(tmpRoot, 'unexpected-marker.trace');
    fs.writeFileSync(traceFile, traceLines.join('\n') + '\n');

    const roles = { sourceBoundaries: ['/source'] };
    const phases = [{ occurrenceIndex: 0, phase: 'write' }];

    const result = await analyzeTraceFile({ traceFile, roles, phases });

    expect(result.partitionStatus).toBe('INCOMPLETE');
    expect(result.measurementStatus).toBe('INCOMPLETE');
    expect(result.rootNodeOverall.sourceReadsBytes).toBeNull();
  });

  test('11. Orphan or mismatched end markers fail closed to INCOMPLETE', async () => {
    // Orphan end marker (no prior start)
    const orphanLines = [
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-write-end.marker", O_RDONLY) = 4'
    ];
    const orphanFile = path.join(tmpRoot, 'orphan-end.trace');
    fs.writeFileSync(orphanFile, orphanLines.join('\n') + '\n');

    const roles = { sourceBoundaries: ['/source'] };
    const orphanRes = await analyzeTraceFile({ traceFile: orphanFile, roles, phases: [{ occurrenceIndex: 0, phase: 'write' }] });
    expect(orphanRes.partitionStatus).toBe('INCOMPLETE');
    expect(orphanRes.measurementStatus).toBe('INCOMPLETE');

    // Mismatched end marker
    const mismatchLines = [
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-write-start.marker", O_RDONLY) = 4',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-1-write-end.marker", O_RDONLY) = 4'
    ];
    const mismatchFile = path.join(tmpRoot, 'mismatch-end.trace');
    fs.writeFileSync(mismatchFile, mismatchLines.join('\n') + '\n');

    const mismatchRes = await analyzeTraceFile({
      traceFile: mismatchFile,
      roles,
      phases: [{ occurrenceIndex: 0, phase: 'write' }, { occurrenceIndex: 1, phase: 'write' }]
    });
    expect(mismatchRes.partitionStatus).toBe('INCOMPLETE');
    expect(mismatchRes.measurementStatus).toBe('INCOMPLETE');
  });

  test('12. Positive case: valid distinct occurrences with identical phase name and unassigned intervals', async () => {
    const traceLines = [
      '1 openat(AT_FDCWD, "/source/startup", O_RDONLY) = 3',
      '1 read(3</source/startup>, "start", 5) = 5',
      // Phase 0:write
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-write-start.marker", O_RDONLY) = 4',
      '1 read(5</source/data>, "seven__", 7) = 7',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-write-end.marker", O_RDONLY) = 4',
      // Inter-phase unassigned
      '1 openat(AT_FDCWD, "/source/inter", O_RDONLY) = 3',
      '1 read(3</source/inter>, "mid", 3) = 3',
      // Phase 1:write (same phase name 'write', distinct occurrenceIndex 1)
      '1 openat(AT_FDCWD, "/control/.marker-bnd-1-write-start.marker", O_RDONLY) = 4',
      '1 read(5</source/data>, "eleven_byte", 11) = 11',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-1-write-end.marker", O_RDONLY) = 4',
      // Shutdown unassigned
      '1 openat(AT_FDCWD, "/source/shutdown", O_RDONLY) = 3',
      '1 read(3</source/shutdown>, "bye", 3) = 3'
    ];

    const traceFile = path.join(tmpRoot, 'valid-distinct.trace');
    fs.writeFileSync(traceFile, traceLines.join('\n') + '\n');

    const roles = { sourceBoundaries: ['/source'] };
    const phases = [
      { occurrenceIndex: 0, phase: 'write' },
      { occurrenceIndex: 1, phase: 'write' }
    ];

    const result = await analyzeTraceFile({ traceFile, roles, phases });

    expect(result.partitionStatus).toBe('COMPLETE');
    expect(result.measurementStatus).toBe('COMPLETE');
    expect(result.phaseAttributions['0:write'].sourceReadsBytes).toBe(7);
    expect(result.phaseAttributions['1:write'].sourceReadsBytes).toBe(11);
    expect(result.phaseAttributions.unassigned.sourceReadsBytes).toBe(11); // 5 + 3 + 3
    expect(result.rootNodeOverall.sourceReadsBytes).toBe(29); // 7 + 11 + 11
  });

  async function analyzeSyntheticTrace(name, traceLines, phases) {
    const traceFile = path.join(tmpRoot, name);
    fs.writeFileSync(traceFile, `${traceLines.join('\n')}\n`);
    return analyzeTraceFile({ traceFile, roles: { sourceBoundaries: ['/source'] }, phases });
  }

  function markerOpenLines(occurrenceIndex, phase, eventType, {
    prefix = '17 ', split = false, flags = 'O_RDONLY', result = null
  } = {}) {
    const markerPath = `/control/.marker-bnd-${occurrenceIndex}-${phase}-${eventType}.marker`;
    const openCall = `${prefix}openat(AT_FDCWD, "${markerPath}", ${flags}`;
    const returnValue = result || `=4<${markerPath}>`;
    const duration = ' <0.000123>';
    if (split) return [`${openCall} <unfinished ...>`, `${prefix}<... openat resumed>) ${returnValue}${duration}`];
    return [`${openCall}) ${returnValue}${duration}`];
  }

  function threePhaseMarkerTrace({ splitStart = false, splitEnd = false, prefix = '17 ' } = {}) {
    return [
      ...markerOpenLines(0, 'capture', 'start', { prefix, split: splitStart }),
      `${prefix}pread64(5</source/data>, "payload", 7, 0) = 7 <0.000123>`,
      ...markerOpenLines(0, 'capture', 'end', { prefix, split: splitEnd }),
      ...markerOpenLines(1, 'nested', 'start', { prefix }),
      `${prefix}fsync(5</source/data>) = 0 <0.000123>`,
      ...markerOpenLines(1, 'nested', 'end', { prefix }),
      ...markerOpenLines(2, 'capture', 'start', { prefix }),
      `${prefix}pread64(5</source/data>, "payload", 11, 0) = 11 <0.000123>`,
      ...markerOpenLines(2, 'capture', 'end', { prefix })
    ];
  }

  function expectThreePhaseReads(result) {
    const root = result.rootNodeOverall;
    const phases = result.phaseAttributions;
    expect(result.measurementStatus).toBe('COMPLETE');
    expect(result.normalizedTraceStatus).toBe('COMPLETE');
    expect(result.partitionStatus).toBe('COMPLETE');
    expect(root.status).toBe('COMPLETE');
    expect(root.sourceReadsBytes).toBe(18);
    expect(root.sourceReadsCount).toBe(2);
    expect(phases['0:capture'].sourceReadsBytes).toBe(7);
    expect(phases['0:capture'].sourceReadsCount).toBe(1);
    expect(phases['1:nested'].sourceReadsBytes).toBe(0);
    expect(phases['1:nested'].sourceReadsCount).toBe(0);
    expect(phases['2:capture'].sourceReadsBytes).toBe(11);
    expect(phases['2:capture'].sourceReadsCount).toBe(1);
    return [result.measurementStatus, result.normalizedTraceStatus, result.partitionStatus,
      root.status, root.sourceReadsBytes, root.sourceReadsCount,
      ...['0:capture', '1:nested', '2:capture'].flatMap(key => [
        phases[key].sourceReadsBytes, phases[key].sourceReadsCount
      ])];
  }

  test('13. Split marker opens preserve known three-phase payload attribution', async () => {
    const phases = [
      { occurrenceIndex: 0, phase: 'capture' }, { occurrenceIndex: 1, phase: 'nested' },
      { occurrenceIndex: 2, phase: 'capture' }
    ];
    const control = await analyzeSyntheticTrace('resumed-marker-plain.trace', threePhaseMarkerTrace(), phases);
    const controlReads = expectThreePhaseReads(control);
    for (const [name, options] of [
      ['split-start', { splitStart: true }],
      ['split-end', { splitEnd: true, prefix: '[pid 17] ' }],
      ['split-both', { splitStart: true, splitEnd: true, prefix: '' }]
    ]) {
      const result = await analyzeSyntheticTrace(`resumed-marker-${name}.trace`,
        threePhaseMarkerTrace(options), phases);
      expect(expectThreePhaseReads(result)).toEqual(controlReads);
    }
  });

  test('14. Orphan, mismatched PID/syscall resumes and unfinished tails fail closed', async () => {
    const phases = [{ occurrenceIndex: 0, phase: 'capture' }];
    const start = markerOpenLines(0, 'capture', 'start');
    const end = markerOpenLines(0, 'capture', 'end');
    const unfinishedRead = '17 pread64(5</source/data>, <unfinished ...>';
    const resumedRead = '17 <... pread64 resumed>"payload", 7, 0) = 7 <0.000123>';
    const cases = {
      'orphan-resume': [resumedRead],
      'wrong-syscall': [unfinishedRead, '17 <... read resumed>"payload", 7) = 7 <0.000123>'],
      'wrong-pid': [unfinishedRead, '[pid 18] <... pread64 resumed>"payload", 7, 0) = 7 <0.000123>'],
      'unfinished-tail': [unfinishedRead]
    };
    for (const [name, middle] of Object.entries(cases)) {
      const traceLines = [...start, ...middle, ...end];
      const result = await analyzeSyntheticTrace(`resume-${name}.trace`, traceLines, phases);
      expect(result.normalizedTraceStatus).toBe('INCOMPLETE');
      expect(result.partitionStatus).toBe('COMPLETE');
      expect(result.measurementStatus).toBe('INCOMPLETE');
      expect(result.rootNodeOverall.sourceReadsBytes).toBeNull();
      expect(result.phaseAttributions['0:capture'].sourceReadsBytes).toBeNull();
    }
  });

  test('15. Failed, unknown, and write-only/create marker opens are not boundaries', async () => {
    const phases = [{ occurrenceIndex: 0, phase: 'capture' }];
    const payload = '17 pread64(5</source/data>, "payload", 7, 0) = 7 <0.000123>';
    const invalidOpens = [
      ['failed-start', 'start', { result: '= -1 ENOENT (No such file or directory)' }, undefined],
      ['unknown-start', 'start', { result: '= ?' }, undefined],
      ['create-start', 'start', { flags: 'O_WRONLY|O_CREAT, 0600' }, undefined],
      ['failed-end', 'end', { result: '= -1 ENOENT (No such file or directory)' }, null],
      ['unknown-end', 'end', { result: '= ?' }, null],
      ['create-end', 'end', { flags: 'O_WRONLY|O_CREAT, 0600' }, null]
    ];
    for (const [name, eventType, options, expectedPhaseBytes] of invalidOpens) {
      const invalid = markerOpenLines(0, 'capture', eventType, { ...options, split: true });
      const valid = markerOpenLines(0, 'capture', eventType === 'start' ? 'end' : 'start');
      const traceLines = eventType === 'start'
        ? [...invalid, payload, ...valid]
        : [...valid, payload, ...invalid];
      const result = await analyzeSyntheticTrace(`invalid-marker-${name}.trace`, traceLines, phases);

      expect(result.normalizedTraceStatus).toBe('COMPLETE');
      expect(result.partitionStatus).toBe('INCOMPLETE');
      expect(result.measurementStatus).toBe('INCOMPLETE');
      expect(result.rootNodeOverall.sourceReadsBytes).toBeNull();
      const expectedPhase = expectedPhaseBytes === undefined
        ? undefined : expect.objectContaining({ sourceReadsBytes: expectedPhaseBytes });
      expect(result.phaseAttributions['0:capture']).toEqual(expectedPhase);
    }
  });

  test('16. Cross-phase resumes stay ambiguous and attributed to the observed start phase', async () => {
    const traceLines = [
      ...markerOpenLines(0, 'capture', 'start'),
      '18 pread64(5</source/data>, <unfinished ...>',
      ...markerOpenLines(0, 'capture', 'end'),
      ...markerOpenLines(1, 'nested', 'start'),
      '17 pread64(5</source/data>, "eleven_byte", 11, 0) = 11 <0.000123>',
      ...markerOpenLines(1, 'nested', 'end'),
      '18 <... pread64 resumed>"payload", 7, 0) = 7 <0.000123>'
    ];
    const result = await analyzeSyntheticTrace('cross-phase-resume.trace', traceLines, [
      { occurrenceIndex: 0, phase: 'capture' },
      { occurrenceIndex: 1, phase: 'nested' }
    ]);

    expect(result.partitionStatus).toBe('COMPLETE');
    expect(result.normalizedTraceStatus).toBe('INCOMPLETE');
    expect(result.measurementStatus).toBe('INCOMPLETE');
    expect(result.rootNodeOverall.sourceReadsBytes).toBeNull();
    expect(result.rootNodeOverall.sourceReadsCount).toBe(2);
    expect(result.phaseAttributions['0:capture'].sourceReadsBytes).toBeNull();
    expect(result.phaseAttributions['0:capture'].sourceReadsCount).toBe(1);
    expect(result.phaseAttributions['1:nested'].sourceReadsBytes).toBeNull();
    expect(result.phaseAttributions['1:nested'].sourceReadsCount).toBe(1);
  });
});
