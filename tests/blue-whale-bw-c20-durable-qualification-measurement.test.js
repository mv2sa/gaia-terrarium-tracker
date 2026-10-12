'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAccounting } = require('../tools/blue-whale/bw-c20-durable-admission/accounting');
const {
  QualificationMeter,
  emitPhaseMarker,
  parseMarkerFromLine,
  partitionStraceByMarkers,
  attributePhaseStraceSlice,
  assertFreshCalibration,
  calibrateStraceProbe
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-meter');
const {
  runWorkerSession,
  runChildWorkerInstrumented
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-worker');
const {
  DERIVED_CONTRACTS,
  evaluateDerivedContracts,
  runQualificationScaleWorkload
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-costs');
const {
  runQualificationProcess
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-instrumented');

// Trusted Node probe executed through the real instrumented runner. It reports
// allowlisted metadata only (never an environment dump) so the child's tmpdir,
// containment, cwd, executable, and ambient-variable absence can be asserted.
function buildScratchEnvironmentProbe(selectedRoot, sentinelPath) {
  const source = `
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const selectedRoot = process.argv[1];
const expectedExecutable = process.argv[2];
fs.writeFileSync(${JSON.stringify(sentinelPath)}, 'executed', { mode: 0o600 });
const probeFile = path.join(os.tmpdir(), 'bw-c20-scratch-probe-' + process.pid + '.dat');
fs.writeFileSync(probeFile, 'bw-c20-scratch-probe', { mode: 0o600 });
const relative = path.relative(selectedRoot, probeFile);
const contained = relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
process.stdout.write(JSON.stringify({
  tmpdirMatchesSelected: os.tmpdir() === selectedRoot,
  probeFileContained: contained,
  cwdUnchanged: process.cwd() === selectedRoot,
  executableUnchanged: process.execPath === expectedExecutable,
  nodeOptionsAbsent: process.env.NODE_OPTIONS === undefined,
  nodePathAbsent: process.env.NODE_PATH === undefined,
  ldPreloadAbsent: process.env.LD_PRELOAD === undefined
}) + '\\n');
`;
  return { command: process.execPath, args: ['-e', source, selectedRoot, process.execPath] };
}

describe('BW-C20 Qualification Affordance: Phase and Cost Measurement', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-qual-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  describe('1. Strace Probe Calibration and Real Tiny Source Reads', () => {
    test('Records fresh strace probe calibration requiring exact 42 bytes', async () => {
      const probeDir = path.join(tmpRoot, 'probe');
      fs.mkdirSync(probeDir, { recursive: true, mode: 0o700 });

      const calib = await calibrateStraceProbe(probeDir, { traceMode: 'classic' });
      if (calib.ok && calib.status === 'COMPLETE') {
        expect(calib.measuredReads).toBe(42);
        expect(calib.traceMode).toBe('classic');
        expect(calib.representativeness).toContain('CONTROLLED_CLASSIC_IO');
        expect(() => assertFreshCalibration(calib)).not.toThrow();
      } else {
        // If strace binary is missing in some test environment, assertFreshCalibration fails closed
        expect(() => assertFreshCalibration(calib)).toThrow(/42-byte calibration is mandatory/);
      }
    });

    test('assertFreshCalibration fails closed on missing, incomplete, or non-42 calibration', () => {
      expect(() => assertFreshCalibration(null)).toThrow(/no calibration result/i);
      expect(() => assertFreshCalibration({ ok: false, status: 'INCOMPLETE', measuredReads: 0 })).toThrow(/42-byte calibration is mandatory/i);
      expect(() => assertFreshCalibration({ ok: true, status: 'COMPLETE', measuredReads: 41 })).toThrow(/got 41/i);
      expect(() => assertFreshCalibration({ ok: true, status: 'COMPLETE', measuredReads: 100 })).toThrow(/got 100/i);
    });
  });

  describe('2. Sequential Non-Overlapping Phase Metering', () => {
    test('Measures sequential phases with honest CPU and cumulative maxRSS', async () => {
      const accounting = createAccounting();
      const markerDir = path.join(tmpRoot, 'markers');
      const meter = new QualificationMeter({ accounting, markerDir });

      // Phase 1: writer-native
      meter.startPhase('writer-native', { category: 'writer-native' });
      // Simulate small work
      const buf = Buffer.alloc(1024, 0x11);
      const targetFile = path.join(tmpRoot, 'native.bin');
      fs.writeFileSync(targetFile, buf, { mode: 0o600 });
      const p1 = meter.endPhase('writer-native', { logicalBytes: buf.length });

      expect(p1.phase).toBe('writer-native');
      expect(p1.logical.bytes).toBe(1024);
      expect(p1.syscall.sourceReadsBytes).toBe('NOT_MEASURED');
      expect(p1.syscall.attribution).toContain('NOT_MEASURED');
      expect(p1.memory.cumulativeMaxRssKb).not.toBeNull();

      // Phase 2: added-witnessing
      meter.startPhase('added-witnessing', { category: 'added-witnessing' });
      const p2 = meter.endPhase('added-witnessing', { logicalBytes: 128 });
      expect(p2.phase).toBe('added-witnessing');
      expect(p2.logical.bytes).toBe(128);

      // Verify accounting received phases
      const snap = accounting.snapshot();
      expect(snap.phases['writer-native']).toBeDefined();
      expect(snap.phases['added-witnessing']).toBeDefined();
      expect(snap.phaseOrder).toEqual(['writer-native', 'added-witnessing']);
    });

    test('Fails closed on overlapping phase starts', () => {
      const meter = new QualificationMeter();
      meter.startPhase('writer-native');
      expect(() => {
        meter.startPhase('added-witnessing');
      }).toThrow(/OVERLAPPING_PHASE_FORBIDDEN/);
      meter.endPhase('writer-native');
    });

    test('Fails closed on mismatched or missing phase end', () => {
      const meter = new QualificationMeter();
      meter.startPhase('writer-native');
      expect(() => {
        meter.endPhase('staging-io');
      }).toThrow(/PHASE_SEQUENCE_ERROR/);
      meter.endPhase('writer-native');

      expect(() => {
        meter.endPhase('writer-native');
      }).toThrow(/No active phase to end/);
    });
  });

  describe('3. On-Disk Markers and Strace Trace Slice Partitioning', () => {
    test('emitPhaseMarker writes marker file and parseMarkerFromLine parses it', () => {
      const markerDir = path.join(tmpRoot, 'markers');
      const startMarker = emitPhaseMarker(markerDir, 'staging-io', 'start');
      const endMarker = emitPhaseMarker(markerDir, 'staging-io', 'end');

      expect(fs.existsSync(startMarker)).toBe(true);
      expect(fs.existsSync(endMarker)).toBe(true);

      const parsedStart = parseMarkerFromLine(`1234 openat(AT_FDCWD, "${startMarker}", O_RDONLY) = 3`);
      expect(parsedStart).toMatchObject({ phaseName: 'staging-io', eventType: 'start' });

      const parsedEnd = parseMarkerFromLine(`[pid 999] openat(AT_FDCWD, "${endMarker}", O_RDONLY) = 3`);
      expect(parsedEnd).toMatchObject({ phaseName: 'staging-io', eventType: 'end' });
    });

    test('partitionStraceByMarkers partitions trace into sequential phase slices', () => {
      const sampleTrace = [
        '100 openat(AT_FDCWD, "/usr/lib/libc.so", O_RDONLY) = 3',
        '100 read(3, "elf", 8) = 8',
        '100 openat(AT_FDCWD, "/tmp/.marker-phase-writer-native-start", O_RDONLY) = 4',
        '100 write(5</tmp/db.sqlite>, "INSERT", 6) = 6',
        '100 openat(AT_FDCWD, "/tmp/.marker-phase-writer-native-end", O_RDONLY) = 4',
        '100 openat(AT_FDCWD, "/tmp/transition.txt", O_RDONLY) = 6',
        '100 openat(AT_FDCWD, "/tmp/.marker-phase-staging-io-start", O_RDONLY) = 4',
        '100 write(7</tmp/staging/tx.jsonl>, "tx-data", 7) = 7',
        '100 openat(AT_FDCWD, "/tmp/.marker-phase-staging-io-end", O_RDONLY) = 4'
      ].join('\n');

      const partition = partitionStraceByMarkers(sampleTrace);
      expect(partition.status).toBe('COMPLETE');
      expect(partition.phasesSeen).toEqual(['writer-native', 'staging-io']);
      expect(partition.slices['writer-native']).toContain('write(5</tmp/db.sqlite>');
      expect(partition.slices['staging-io']).toContain('write(7</tmp/staging/tx.jsonl>');
      expect(partition.interPhaseSlice).toContain('transition.txt');
    });

    test('partitionStraceByMarkers fails closed on overlapping or unclosed phase markers', () => {
      const badTrace = [
        '100 openat(AT_FDCWD, "/tmp/.marker-phase-writer-native-start", O_RDONLY) = 4',
        '100 write(5, "x", 1) = 1',
        '100 openat(AT_FDCWD, "/tmp/.marker-phase-staging-io-start", O_RDONLY) = 4', // overlapping start!
        '100 write(7, "y", 1) = 1',
        '100 openat(AT_FDCWD, "/tmp/.marker-phase-staging-io-end", O_RDONLY) = 4'
      ].join('\n');

      const partition = partitionStraceByMarkers(badTrace);
      expect(partition.status).toBe('INCOMPLETE');
      expect(partition.overlappingDetected).toBe(true);
    });
  });

  describe('4. Boundary Distinction: Source, Witness, and Staging IO', () => {
    test('attributePhaseStraceSlice attributes source reads, witness reads, and staging writes', () => {
      const sourceDir = path.join(tmpRoot, 'source');
      const witnessDir = path.join(tmpRoot, 'witness');
      const stagingDir = path.join(tmpRoot, 'staging');

      const sliceLines = [
        `100 pread64(3<${sourceDir}/data.db>, "db-content", 100, 0) = 100`,
        `100 read(4<${witnessDir}/journal.log>, "journal-entry", 50) = 50`,
        `100 write(5<${stagingDir}/manifest.json>, "manifest-content", 200) = 200`,
        '100 read(6</etc/other.conf>, "other", 30) = 30'
      ].join('\n');

      const attr = attributePhaseStraceSlice(sliceLines, {
        sourceBoundaries: [sourceDir],
        witnessBoundaries: [witnessDir],
        stagingBoundaries: [stagingDir]
      });

      expect(attr.status).toBe('COMPLETE');
      expect(attr.sourceReadsBytes).toBe(100);
      expect(attr.witnessReadsBytes).toBe(50);
      expect(attr.stagingWritesBytes).toBe(200);
      expect(attr.otherReadsBytes).toBe(30);
    });

    test('attributePhaseStraceSlice fails closed on source mmap, successful io_uring, and unparsed source fds', () => {
      const sourceDir = path.join(tmpRoot, 'source');

      // 1. Mmap on source -> INCOMPLETE + null bytes
      const mmapTrace = `100 mmap(NULL, 4096, PROT_READ, MAP_SHARED, 3<${sourceDir}/source.db>, 0) = 0x7f00\n`;
      const mmapAttr = attributePhaseStraceSlice(mmapTrace, { sourceBoundaries: [sourceDir] });
      expect(mmapAttr.status).toBe('INCOMPLETE');
      expect(mmapAttr.mmapSourceDetected).toBe(true);
      expect(mmapAttr.sourceReadsBytes).toBeNull();

      // 2. Successful io_uring -> INCOMPLETE + null bytes
      const ioUringTrace = '100 io_uring_setup(32, 0x7ffd) = 4\n';
      const ioUringAttr = attributePhaseStraceSlice(ioUringTrace, { sourceBoundaries: [sourceDir] });
      expect(ioUringAttr.status).toBe('INCOMPLETE');
      expect(ioUringAttr.ioUringDetected).toBe(true);
      expect(ioUringAttr.sourceReadsBytes).toBeNull();

      // 3. Failed io_uring (ENOSYS in classic injection) does NOT fail closed
      const failedIoUring = '100 io_uring_setup(32, 0x7ffd) = -1 ENOSYS (Function not implemented)\n';
      const failedIoUringAttr = attributePhaseStraceSlice(failedIoUring, { sourceBoundaries: [sourceDir] });
      expect(failedIoUringAttr.ioUringDetected).toBe(false);
      expect(failedIoUringAttr.ioUringFailedAttempts).toBe(1);

      // 4. Unknown source fd on pread -> INCOMPLETE + null bytes
      const unknownFdTrace = '100 pread64(19, "data", 40, 0) = 40\n';
      const unknownFdAttr = attributePhaseStraceSlice(unknownFdTrace, { sourceBoundaries: [sourceDir] });
      expect(unknownFdAttr.status).toBe('INCOMPLETE');
      expect(unknownFdAttr.sourceReadsBytes).toBeNull();
    });
  });

  describe('5. Generic Worker Session and Task Seam', () => {
    test('runWorkerSession executes sequential phase actions and writes output JSON', async () => {
      const workerScratch = path.join(tmpRoot, 'worker-scratch');
      fs.mkdirSync(workerScratch, { recursive: true, mode: 0o700 });

      const targetFile = path.join(workerScratch, 'out.bin');
      const config = {
        kind: 'test-worker-task',
        scratchDir: workerScratch,
        phases: [
          { name: 'writer-native', category: 'writer-native', action: 'file-write', params: { targetPath: targetFile, size: 64 } },
          { name: 'added-witnessing', category: 'added-witnessing', action: 'hash', params: { size: 32 } },
          { name: 'staging-io', category: 'staging-io', action: 'file-append', params: { targetPath: targetFile, size: 16 } }
        ]
      };

      const result = await runWorkerSession(config, workerScratch);
      expect(result.status).toBe('COMPLETE');
      expect(result.phases.length).toBe(3);
      expect(result.phases[0].phase).toBe('writer-native');
      expect(result.phases[0].logical.bytes).toBe(64);
      expect(result.phases[1].phase).toBe('added-witnessing');
      expect(result.phases[1].logical.bytes).toBe(32);
      expect(result.phases[2].phase).toBe('staging-io');
      expect(result.phases[2].logical.bytes).toBe(16);

      const outputFile = path.join(workerScratch, 'worker-output.json');
      expect(fs.existsSync(outputFile)).toBe(true);
      const persisted = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
      expect(persisted.kind).toBe('test-worker-task');
    });

    test('runChildWorkerInstrumented executes child process and extracts markers and output', async () => {
      const childScratch = path.join(tmpRoot, 'child-scratch');
      fs.mkdirSync(childScratch, { recursive: true, mode: 0o700 });

      const testTarget = path.join(childScratch, 'child-target.bin');
      const config = {
        kind: 'instrumented-child-task',
        phases: [
          { name: 'writer-native', category: 'writer-native', action: 'file-write', params: { targetPath: testTarget, size: 128 } },
          { name: 'staging-io', category: 'staging-io', action: 'file-append', params: { targetPath: testTarget, size: 64 } }
        ]
      };

      const result = await runChildWorkerInstrumented({
        config,
        scratchRoot: childScratch,
        sourceBoundaries: [childScratch],
        stagingBoundaries: [childScratch],
        traceMode: 'classic'
      });

      expect(result.success).toBe(true);
      expect(result.execResult.code).toBe(0);
      expect(result.workerOutput).toBeDefined();
      expect(result.workerOutput.phases.length).toBe(2);

      // Markers on disk were created
      const markerDir = path.join(childScratch, 'markers');
      expect(fs.readdirSync(markerDir).some(f => f.includes('writer-native-start'))).toBe(true);
      expect(fs.readdirSync(markerDir).some(f => f.includes('writer-native-end'))).toBe(true);

      // Child time metrics separate from parent
      expect(result.childGnuTime).toBeDefined();
      expect(result.representativeness).toContain('CONTROLLED_CLASSIC_IO');
      expect(result.defaultRuntime).toBe('NOT_MEASURED');
    });
  });

  describe('6. Real No-Change Scenario Reaches Real Candidate Capture', () => {
    test('No-change cut executes real coordinator capture with 0 delta payload bytes', async () => {
      const workloadScratch = path.join(tmpRoot, 'workload-scratch');
      fs.mkdirSync(workloadScratch, { recursive: true, mode: 0o700 });

      const accounting = createAccounting();
      const workload = await runQualificationScaleWorkload({
        scale: 16, // Fast test scale
        cuts: 2,
        scratchRoot: workloadScratch,
        traceMode: 'classic',
        condition: 'reused-process',
        runNoChange: true,
        concurrentPublishers: true,
        accounting
      });

      expect(workload.cuts).toBe(2);
      expect(workload.cutRestorations.length).toBe(2); // Cut 1 and Cut 2 restorations
      expect(workload.noChangeResult).toBeDefined();
      expect(workload.noChangeResult.cutOrdinal).toBe(2);

      // PROVE: No-change cut reached REAL capture
      expect(workload.noChangeResult.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(workload.noChangeResult.capturedPayloadBytes).toBe(0); // 0 payload bytes captured!

      // PROVE: Historical payload reads in routine capture are NOT claimed 0 without audited instrumentation
      const costDisclosures = accounting.discloseCostSummary();
      expect(costDisclosures.routineCapturePayloadAudit.historicalPayloadReadsInRoutine).toBe('NOT_MEASURED');
      expect(costDisclosures.routineCapturePayloadAudit.namedCappedAuthorities).toEqual([
        'registry',
        'enclosure_baseline',
        'preferences_1mib',
        'profile',
        'config_256kib'
      ]);
      expect(costDisclosures.routineCapturePayloadAudit.growingHistories).toEqual([
        'sensor_events',
        'care',
        'observations',
        'continuity',
        'media'
      ]);

      // PROVE: Growing metadata is disclosed
      expect(costDisclosures.growingMetadataBytes).toBeGreaterThan(0);
      expect(costDisclosures.growingMetadataBreakdown.manifests).toBeGreaterThan(0);
      expect(costDisclosures.growingMetadataBreakdown.seals).toBeGreaterThan(0);

      // PROVE: Cumulative maxRSS non-decreasing in reused process
      expect(workload.reusedProcessRssProgression.length).toBe(3);
      for (let i = 1; i < workload.reusedProcessRssProgression.length; i++) {
        expect(workload.reusedProcessRssProgression[i]).toBeGreaterThanOrEqual(workload.reusedProcessRssProgression[i - 1]);
      }
    });
  });

  describe('7. Derived Contract Thresholds Evaluation', () => {
    test('evaluateDerivedContracts passes derived invariants on executed workload', async () => {
      const contractScratch = path.join(tmpRoot, 'contracts-scratch');
      fs.mkdirSync(contractScratch, { recursive: true, mode: 0o700 });

      const accounting = createAccounting();
      const workload = await runQualificationScaleWorkload({
        scale: 16,
        cuts: 2,
        scratchRoot: contractScratch,
        traceMode: 'classic',
        condition: 'reused-process',
        runNoChange: true,
        accounting
      });

      const evaluation = evaluateDerivedContracts({
        calibration: workload.calibration,
        scaleResults: [workload],
        accounting
      });

      expect(evaluation.passed).toBe(true);
      expect(evaluation.allMeasuredPassed).toBe(true);

      const evalByName = Object.fromEntries(evaluation.evaluations.map(e => [e.contract, e]));
      expect(evalByName[DERIVED_CONTRACTS.CALIBRATION_PROBE_EXACT_42.name].status).toBe('PASS');
      expect(evalByName[DERIVED_CONTRACTS.ROUTINE_ZERO_HISTORICAL_PAYLOAD_READS.name].status).toBe('NOT_MEASURED');
      expect(evalByName[DERIVED_CONTRACTS.HONEST_SYSCALL_SEPARATION.name].status).toBe('PASS');
      expect(evalByName[DERIVED_CONTRACTS.METADATA_AND_WRITER_COSTS_DISCLOSED.name].status).toBe('PASS');
      expect(evalByName[DERIVED_CONTRACTS.CONTROLLED_CLASSIC_ENOSYS_LABELING.name].status).toBe('PASS');
      expect(evalByName[DERIVED_CONTRACTS.SOURCE_SYSCALL_NOT_PROMISED_EQUAL_DELTA.name].status).toBe('PASS');
      expect(evalByName[DERIVED_CONTRACTS.CONCURRENT_PUBLISHER_CONTENTION.name].status).toBe('NOT_MEASURED');
    });

    test('Contract correction: does not promise source syscall reads equal delta bytes and counts growing witness reads', async () => {
      const contractScratch = path.join(tmpRoot, 'contract-correction');
      fs.mkdirSync(contractScratch, { recursive: true, mode: 0o700 });

      const accounting = createAccounting();
      const workload = await runQualificationScaleWorkload({
        scale: 16,
        cuts: 2,
        scratchRoot: contractScratch,
        traceMode: 'classic',
        condition: 'reused-process',
        runNoChange: true,
        accounting
      });

      const snap = accounting.snapshot();
      const costDisclosures = snap.costDisclosures;

      // 1. Proves we DO NOT promise source syscall reads equal delta bytes
      expect(costDisclosures.sourceSyscallVersusDeltaContract.promisedSyscallEqualsDelta).toBe(false);
      expect(costDisclosures.sourceSyscallVersusDeltaContract.policy).toBe('DO_NOT_PROMISE_SOURCE_SYSCALL_READS_EQUAL_DELTA_BYTES');
      expect(snap.routineCaptureSyscallReadBytes).toBeNull();
      expect(snap.physicalSourceIo).toBe('NOT_MEASURED');

      // Inventory serialization is metadata work, not an observed persistent witness read.
      expect(snap.witnessReadBytes).toBe(0);
      expect(costDisclosures.witnessWorkSeparation.witnessVersusSourceSeparated).toBe(true);

      // 3. Proves metadata calls and shards are disclosed
      expect(snap.accountedMetadataBytesIncludingSeed).toBeGreaterThan(0);

      // 4. Proves derived contract evaluations include these invariants
      const evaluation = evaluateDerivedContracts({
        calibration: workload.calibration,
        scaleResults: [workload],
        accounting
      });
      const contractNames = evaluation.evaluations.map(e => e.contract);
      expect(contractNames).toContain(DERIVED_CONTRACTS.SOURCE_SYSCALL_NOT_PROMISED_EQUAL_DELTA.name);
      expect(contractNames).toContain(DERIVED_CONTRACTS.GROWING_WITNESS_READS_COUNTED_HONESTLY.name);
      expect(evaluation.passed).toBe(true);
    });
  });

  describe('8. Regression: No Dummy Native IDs, Honest Counters, and Real Instrumented Pipeline', () => {
    test('Ensures published records in real pipeline do not contain fabricated dummy IDs', async () => {
      const regressionScratch = path.join(tmpRoot, 'regression-scratch');
      fs.mkdirSync(regressionScratch, { recursive: true, mode: 0o700 });

      const accounting = createAccounting();
      const workload = await runQualificationScaleWorkload({
        scale: 16,
        cuts: 2,
        scratchRoot: regressionScratch,
        traceMode: 'classic',
        simulated: true,
        condition: 'reused-process',
        runNoChange: true,
        accounting
      });

      // Assert published / candidate records use genuine coordinator outputs, not fabricated dummy IDs
      for (const cr of workload.cutRestorations || []) {
        expect(cr.publicationId).toMatch(/^pub-[0-9a-f]{64}$/);
        expect(cr.publicationSha256).toMatch(/^[0-9a-f]{64}$/);
      }

      // Assert no invented counter budgets in accounting
      const snap = accounting.snapshot();
      expect(snap.routineCaptureSyscallReadBytes).toBeNull();
      expect(snap.physicalSourceIo).toBe('NOT_MEASURED');
      expect(snap.costDisclosures.routineCapturePayloadAudit.historicalPayloadReadsInRoutine).toBe('NOT_MEASURED');
    });

    test('Real instrumented worker pipeline reports COMPLETE or precise fail-closed flags', async () => {
      const pipeScratch = path.join(tmpRoot, 'pipeline-scratch');
      fs.mkdirSync(pipeScratch, { recursive: true, mode: 0o700 });

      // Run child worker executing actual scale cuts
      const workerRes = await runChildWorkerInstrumented({
        config: {
          kind: 'execute-scale-cuts',
          runnerOptions: {
            scale: 16,
            cuts: 1,
            simulated: true,
            traceMode: 'classic',
            noChange: false
          }
        },
        scratchRoot: pipeScratch,
        traceMode: 'classic',
        timeoutMs: 120000
      });

      expect(workerRes.success).toBe(true);
      expect(workerRes.execResult.code).toBe(0);
      expect(workerRes.workerOutput.status).toBe('COMPLETE');

      expect(['COMPLETE', 'INCOMPLETE']).toContain(workerRes.tracePartition.status);
      expect(workerRes.workerOutput.phases.length).toBeGreaterThan(0);
      if (workerRes.measurementStatus === 'COMPLETE') {
        expect(workerRes.normalizedTraceStatus).toBe('COMPLETE');
        expect(workerRes.tracePartition.status).toBe('COMPLETE');
        expect(workerRes.rootNodeOverall.status).toBe('COMPLETE');
        for (const phase of workerRes.workerOutput.phases) expect(phase.syscall.status).toBe('COMPLETE');
      } else {
        expect(workerRes.rootNodeOverall.status).toBe('INCOMPLETE');
        expect(workerRes.rootNodeOverall.sourceReadsBytes).toBeNull();
      }
    }, 130000); // The child already has a 120-second execution bound plus owned cleanup.
  });

  describe('9. Instrumented Scratch Root Propagation and Pre-Execution Rejection', () => {
    test('Instrumented trusted Node probe receives only the validated scratch TMPDIR and stays contained', async () => {
      const probeScratch = path.join(tmpRoot, 'probe-scratch');
      fs.mkdirSync(probeScratch, { mode: 0o700 });
      const sentinel = path.join(tmpRoot, 'probe-sentinel.txt');
      const { command, args } = buildScratchEnvironmentProbe(probeScratch, sentinel);

      const result = await runQualificationProcess({
        command,
        args,
        cwd: probeScratch,
        scratchDir: probeScratch,
        timeoutMs: 30000,
        traceMode: 'classic'
      });

      expect(result.execResult.code).toBe(0);
      const probe = JSON.parse(result.execResult.stdout.trim().split('\n').pop());
      // Allowlisted metadata only: no ambient environment is echoed back.
      expect(probe).toEqual({
        tmpdirMatchesSelected: true,
        probeFileContained: true,
        cwdUnchanged: true,
        executableUnchanged: true,
        nodeOptionsAbsent: true,
        nodePathAbsent: true,
        ldPreloadAbsent: true
      });

      const probeFiles = fs.readdirSync(probeScratch).filter(f => f.startsWith('bw-c20-scratch-probe-'));
      expect(probeFiles.length).toBe(1);
      expect(fs.existsSync(sentinel)).toBe(true);
    });

    test('Invalid selected scratch roots are rejected before any instrumented execution', async () => {
      const validScratch = path.join(tmpRoot, 'valid-scratch');
      fs.mkdirSync(validScratch, { mode: 0o700 });
      const sentinel = path.join(tmpRoot, 'must-not-run.txt');

      const filePath = path.join(tmpRoot, 'not-a-directory.txt');
      fs.writeFileSync(filePath, 'x', { mode: 0o600 });

      const symlinkPath = path.join(tmpRoot, 'symlink-scratch');
      fs.symlinkSync(validScratch, symlinkPath);

      const nonPrivateScratch = path.join(tmpRoot, 'non-private-scratch');
      fs.mkdirSync(nonPrivateScratch, { mode: 0o700 });
      fs.chmodSync(nonPrivateScratch, 0o755);

      const readOnlyScratch = path.join(tmpRoot, 'read-only-scratch');
      fs.mkdirSync(readOnlyScratch, { mode: 0o700 });
      fs.chmodSync(readOnlyScratch, 0o500);

      const rejections = [
        { selected: '', pattern: /non-empty string/ },
        { selected: 'relative-scratch', pattern: /must be an absolute path/ },
        { selected: filePath, pattern: /must be a regular directory/ },
        { selected: symlinkPath, pattern: /symlink or alias forbidden/ },
        { selected: nonPrivateScratch, pattern: /permissions must be 0700/ },
        { selected: readOnlyScratch, pattern: /permissions must be 0700/ }
      ];

      for (const { selected, pattern } of rejections) {
        const { command, args } = buildScratchEnvironmentProbe(selected, sentinel);
        await expect(runQualificationProcess({
          command,
          args,
          cwd: validScratch,
          scratchDir: selected,
          timeoutMs: 5000,
          traceMode: 'classic'
        })).rejects.toThrow(pattern);
      }

      // Rejected before spawn: the probe's sentinel must never appear.
      expect(fs.existsSync(sentinel)).toBe(false);
      fs.chmodSync(readOnlyScratch, 0o700);
    });
  });
});
