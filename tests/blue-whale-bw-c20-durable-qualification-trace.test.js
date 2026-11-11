'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { QualificationMeter, partitionStraceByMarkers, attributePhaseStraceSlice } = require('../tools/blue-whale/bw-c20-durable-admission/qualification-meter');
const { normalizeTraceResumes } = require('../tools/blue-whale/bw-c20-durable-admission/qualification-trace');
const { analyzeTraceFile } = require('../tools/blue-whale/bw-c20-durable-admission/qualification-trace-stream');
const { runChildWorkerInstrumented } = require('../tools/blue-whale/bw-c20-durable-admission/qualification-worker');
const { parseStraceOutput } = require('../tools/blue-whale/bw-c20-source-proof/meter');
const { runWithTraceFailureRetention } = require('./helpers/qualification-trace-failure');

describe('Qualification trace integrity', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-qual-trace-')); fs.chmodSync(root, 0o700); });
  afterEach(() => { fs.rmSync(root, { recursive: true }); });

  test('Dedicated read-open markers pair one occurrence and never duplicate its calls', () => {
    const trace = [
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-capture-start.marker", O_WRONLY|O_CREAT, 0600) = 4',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-capture-start.marker", O_RDONLY) = 4',
      '1 read(3</source/data>, "x", 7) = 7',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-0-capture-end.marker", O_RDONLY) = 4',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-1-capture-start.marker", O_RDONLY) = 4',
      '1 read(3</source/data>, "x", 11) = 11',
      '1 openat(AT_FDCWD, "/control/.marker-bnd-1-capture-end.marker", O_RDONLY) = 4'
    ].join('\n');
    const partition = partitionStraceByMarkers(trace);
    expect(partition.status).toBe('COMPLETE');
    expect(Object.keys(partition.slices)).toEqual(['0:capture', '1:capture']);
    expect(attributePhaseStraceSlice(partition.slices['0:capture'], { sourceBoundaries: ['/source'] }).sourceReadsBytes).toBe(7);
    expect(attributePhaseStraceSlice(partition.slices['1:capture'], { sourceBoundaries: ['/source'] }).sourceReadsBytes).toBe(11);
  });

  test('Missing or overlapping boundaries cannot produce complete zeroes; observed zero is legitimate', () => {
    const trace = '1 read(3</source/data>, "x", 7) = 7';
    expect(attributePhaseStraceSlice(trace).status).toBe('INCOMPLETE');
    expect(attributePhaseStraceSlice(trace).sourceReadsBytes).toBeNull();
    expect(attributePhaseStraceSlice(trace, { sourceBoundaries: ['/source'], witnessBoundaries: ['/source'] }).status).toBe('INCOMPLETE');
    expect(attributePhaseStraceSlice('', { sourceBoundaries: ['/source'] }).sourceReadsBytes).toBeNull();
    expect(attributePhaseStraceSlice('1 fstat(3</source/data>, {st_size=42}) = 0', { sourceBoundaries: ['/source'] }).sourceReadsBytes).toBe(0);
  });

  test('DB/WAL bytes count once; SHM mappings disclose coordination extent, not payload reads', () => {
    const trace = [
      '1 pread64(3</authority/data.db>, "x", 4096, 0) = 4096',
      '1 pread64(4</authority/data.db-wal>, "x", 32, 0) = 32',
      '1 mmap(NULL, 32768, PROT_READ|PROT_WRITE, MAP_SHARED, 5</authority/data.db-shm>, 0) = 0xff',
      '1 fsync(4</authority/data.db-wal>) = 0'
    ].join('\n');
    const roles = { sourceBoundaries: ['/source'], sharedAuthorityDbBoundaries: ['/authority/data.db', '/authority/data.db-wal'], coordinationShm: ['/authority/data.db-shm'] };
    const result = attributePhaseStraceSlice(trace, roles);
    expect(result.status).toBe('COMPLETE');
    expect(result.sourceReadsBytes).toBe(0);
    expect(result.sharedAuthorityDbReadsBytes).toBe(4128);
    expect(result.mappedCoordinationExtentBytes).toBe(32768);
    expect(result.syncCalls).toBe(1);
    expect(attributePhaseStraceSlice(trace + '\n1 mmap(NULL, 4096, PROT_READ, MAP_SHARED, 3</authority/data.db>, 0) = 0xff', roles).status).toBe('INCOMPLETE');
  });

  test('Resumed calls are normalized once before phase partitioning; unknown tails fail closed', () => {
    const normalized = normalizeTraceResumes('10 read(3</source/data>,  <unfinished ...>\n11 openat(AT_FDCWD, "/control/.marker-bnd-0-capture-start.marker", O_RDONLY) = 4\n10 <... read resumed>"x", 7) = 7');
    expect(normalized.status).toBe('COMPLETE');
    expect(normalized.text.match(/read\(3/g)).toHaveLength(1);
    expect(normalizeTraceResumes('10 <... read resumed>"x", 7) = 7').status).toBe('INCOMPLETE');
  });

  test('Hash observation restores the original function after success and exception', async () => {
    const original = crypto.Hash.prototype.update;
    const meter = new QualificationMeter();
    await meter.measurePhase('hash', () => crypto.createHash('sha256').update('abc').digest('hex'));
    expect(meter.getSnapshot().phases[0].logical.hashedBytes).toBe(3);
    expect(crypto.Hash.prototype.update).toBe(original);
    await expect(meter.measurePhase('hash-failure', () => { throw new Error('generated failure'); })).rejects.toThrow('generated failure');
    expect(crypto.Hash.prototype.update).toBe(original);
  });

  const tracedTest = fs.existsSync('/usr/bin/strace') && fs.existsSync('/usr/bin/time') ? test : test.skip;
  tracedTest('Root 7/11-byte reads coexist with independent nested 13-byte strace', async () => {
    const source = path.join(root, 'source');
    const staging = path.join(root, 'staging');
    fs.mkdirSync(source); fs.mkdirSync(staging);
    const probe = path.join(source, 'probe');
    fs.writeFileSync(probe, Buffer.alloc(42));
    const result = await runChildWorkerInstrumented({ scratchRoot: root,
      sourceBoundaries: [source], stagingBoundaries: [staging], config: { phases: [
        { name: 'capture', action: 'probe-read', params: { targetPath: probe, readLength: 7 } },
        { name: 'nested', action: 'nested-trace-probe', params: { sourcePath: probe } },
        { name: 'capture', action: 'probe-read', params: { targetPath: probe, readLength: 11 } }
      ] } });
    const roles = {
      sourceBoundaries: [source], witnessBoundaries: [], stagingBoundaries: [staging],
      sharedAuthorityDbBoundaries: [], metadataBoundaries: [], coordinationShm: []
    };
    let traceAnalysis = null;
    let analysisUnavailable = false;
    try {
      traceAnalysis = await analyzeTraceFile({ traceFile: result.traceFile, roles, phases: result.workerOutput?.phases });
    } catch (_) {
      analysisUnavailable = true;
    }

    await runWithTraceFailureRetention({
      fixtureRoot: root,
      result,
      analysis: traceAnalysis,
      analysisUnavailable,
      assertion: async () => {
        expect(result.workflowSuccess).toBe(true);
        expect(result.measurementStatus).toBe('COMPLETE');
        expect(result.phaseAttributions['0:capture'].sourceReadsBytes).toBe(7);
        expect(result.phaseAttributions['2:capture'].sourceReadsBytes).toBe(11);
        expect(parseStraceOutput(fs.readFileSync(path.join(root, 'nested-probe.trace'), 'utf8'), { sourceBoundary: source }).source_reads_bytes).toBe(13);
      }
    });
  });
});
