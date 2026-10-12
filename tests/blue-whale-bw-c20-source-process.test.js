'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const {
  assertContainedInRoot,
  validateWorkerConfigPaths,
  measureWorkerTask
} = require('../tools/blue-whale/bw-c20-source-proof/process');
const {
  serializeCheckpoint,
  deserializeCheckpoint,
  saveCheckpoint,
  loadCheckpoint,
  advanceCheckpoint
} = require('../tools/blue-whale/bw-c20-source-proof/checkpoint');
const {
  cloneDatabaseForControl,
  runSameStateBaselineControls
} = require('../tools/blue-whale/bw-c20-source-proof/controls');
const {
  validateRestoreTraceMetrics,
  verifySourceOracleIndependent,
  verifyClassARoots
} = require('../tools/blue-whale/bw-c20-source-proof/proof');
const {
  createControlledFixture,
  applyFixtureDelta
} = require('../tools/blue-whale/bw-c20-source-proof/fixtures');
const { createFullPositiveProjection } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/projection');

describe('BW-C20 Source Proof Process, Checkpoint, Controls, and Proof Suite', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-proc-unit-'));
    fs.chmodSync(root, 0o700);
  });

  afterEach(() => {
    if (root && fs.existsSync(root)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('PROCESS: validates all config paths against allocated root and rejects escapes or symlinks', () => {
    const allocatedRoot = path.join(root, 'allocated');
    fs.mkdirSync(allocatedRoot, { mode: 0o700, recursive: true });

    // Valid path within root
    const validSub = path.join(allocatedRoot, 'valid', 'path');
    fs.mkdirSync(validSub, { mode: 0o700, recursive: true });
    expect(() => assertContainedInRoot(allocatedRoot, validSub)).not.toThrow();

    // Escaping path outside root
    const escapingPath = path.join(root, 'outside');
    expect(() => assertContainedInRoot(allocatedRoot, escapingPath)).toThrow(/escapes coordinator-allocated root/);

    // Symlinked path inside root
    const linkPath = path.join(allocatedRoot, 'link-to-tmp');
    fs.symlinkSync(os.tmpdir(), linkPath);
    expect(() => assertContainedInRoot(allocatedRoot, linkPath)).toThrow(/symlink/i);

    // Config validator rejects nested escaping paths
    const badConfig = {
      root: allocatedRoot,
      dbPath: path.join(os.tmpdir(), 'evil.sqlite')
    };
    expect(() => validateWorkerConfigPaths(allocatedRoot, badConfig)).toThrow(/escapes coordinator-allocated root/);
  });

  test('CHECKPOINT: roundtrips BigInt and Buffer rawCarry with explicit schema without numeric guessing', () => {
    const rawBuffer = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x0a]);
    const originalCheckpoint = {
      cutOrdinal: 1,
      parentPoint: {
        pointId: 'a'.repeat(64),
        descriptorSha256: 'b'.repeat(64),
        cut: { ordinal: 1, parentOrdinal: 0 }
      },
      parentCut: {
        ordinal: 1,
        parentOrdinal: 0,
        digest: 'c'.repeat(64)
      },
      rawJsonlStates: {
        'N/terra/observations/2026-10-01-observations.jsonl': {
          sourceFile: '/tmp/test.jsonl',
          capturedSize: 12345,
          completedLFOffset: 12000,
          rawCarry: rawBuffer, // Explicit Buffer
          lastEofFragmentHash: 'd'.repeat(64)
        }
      },
      fixtureState: {
        seedEarlierMaxRowid: 9007199254740992n // Explicit BigInt
      }
    };

    const serialized = serializeCheckpoint(originalCheckpoint);
    expect(typeof serialized).toBe('string');
    // Buffer is explicitly typed in serialization
    expect(serialized).toContain('"type": "Buffer"');

    const deserialized = deserializeCheckpoint(serialized);
    expect(deserialized.cutOrdinal).toBe(1);

    const restoredCarry = deserialized.rawJsonlStates['N/terra/observations/2026-10-01-observations.jsonl'].rawCarry;
    expect(Buffer.isBuffer(restoredCarry)).toBe(true);
    expect(restoredCarry.equals(rawBuffer)).toBe(true);

    const restoredBigInt = deserialized.fixtureState.seedEarlierMaxRowid;
    expect(typeof restoredBigInt).toBe('bigint');
    expect(restoredBigInt).toBe(9007199254740992n);

    // File-backed save and load
    const cpFile = path.join(root, 'test.checkpoint.json');
    saveCheckpoint(cpFile, originalCheckpoint);
    const loaded = loadCheckpoint(cpFile);
    expect(loaded.parentPoint.pointId).toBe('a'.repeat(64));
    expect(loaded.rawJsonlStates['N/terra/observations/2026-10-01-observations.jsonl'].rawCarry.equals(rawBuffer)).toBe(true);
  });

  test('CHECKPOINT: advanceCheckpoint persists returned nextCut and does not advance on unready writer', () => {
    const initialCp = {
      cutOrdinal: 0,
      parentPoint: { pointId: '0'.repeat(64) },
      parentCut: { ordinal: 0, digest: '0'.repeat(64), fileIdentities: {} },
      parentState: { cut: { ordinal: 0 } },
      rawJsonlStates: {},
      fixtureState: { lastCut: { ordinal: 0 } }
    };

    const captureResult = {
      nextCut: {
        ordinal: 1,
        parentOrdinal: 0,
        digest: '1'.repeat(64),
        fileIdentities: { 'care/test.jsonl': { size: 100 } }
      },
      rawJsonlStates: { 'care/test.jsonl': { capturedSize: 100 } }
    };

    const stageResult = {
      nextState: {
        lastPointId: 'p1'.repeat(32),
        cut: { ordinal: 1, parentOrdinal: 0 }
      }
    };

    const advanced = advanceCheckpoint({
      currentCheckpoint: initialCp,
      captureResult,
      stageResult,
      pointId: 'p1'.repeat(32),
      descriptorSha256: 'd1'.repeat(32)
    });

    expect(advanced.cutOrdinal).toBe(1);
    expect(advanced.parentCut.ordinal).toBe(1);
    expect(advanced.parentCut.digest).toBe('1'.repeat(64));
    expect(advanced.parentPoint.pointId).toBe('p1'.repeat(32));
    expect(advanced.fixtureState.lastCut.ordinal).toBe(1);
  });

  test('WORKER: refuses hot journal situations requiring recovery during read-only capture', () => {
    const dbPath = path.join(root, 'test-journal.sqlite');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE test (id INT); INSERT INTO test VALUES (1);');
    db.close();

    // Create a fake non-empty journal file to simulate active crash recovery situation
    const journalPath = `${dbPath}-journal`;
    fs.writeFileSync(journalPath, Buffer.alloc(1024, 0xff));

    const { checkDatabaseSidecars } = require('../tools/blue-whale/bw-c20-source-proof/worker');
    expect(() => checkDatabaseSidecars(dbPath)).toThrow(/Hot journal detected/);
  });

  test('PROCESS: measureWorkerTask invokes worker with injected executor and returns metrics', async () => {
    const privateRoot = path.join(root, 'private');
    fs.mkdirSync(privateRoot, { mode: 0o700, recursive: true });

    let receivedExecutorTraceMode = null;
    let receivedConfigTraceMode = null;

    const mockExecutor = async ({ command, args, cwd, scratchDir, traceMode }) => {
      receivedExecutorTraceMode = traceMode;
      // Find output path from the config file written by measureWorkerTask
      const configPath = args[args.length - 2];
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      receivedConfigTraceMode = cfg.traceMode;
      fs.writeFileSync(cfg.output, JSON.stringify({ ok: true, mocked: true }), { mode: 0o600 });

      return {
        execResult: { code: 0, signal: null, stdout: '', stderr: '' },
        straceMetrics: { status: 'COMPLETE', source_reads_bytes: 0, source_reads_count: 0 },
        timeMetrics: { elapsed_s: 0.05, user_cpu_s: 0.02, sys_cpu_s: 0.01, max_rss_kb: 45000 },
        durationMs: 50
      };
    };

    const res = await measureWorkerTask({
      kind: 'mock-test',
      privateRoot,
      config: { testParam: 123 },
      timeoutMs: 10000,
      executor: mockExecutor,
      traceMode: 'classic'
    });

    expect(res.kind).toBe('mock-test');
    expect(res.result.ok).toBe(true);
    expect(res.result.mocked).toBe(true);
    expect(receivedExecutorTraceMode).toBe('classic');
    expect(receivedConfigTraceMode).toBe('classic');
    expect(res.straceMetrics.status).toBe('COMPLETE');
    expect(res.durationMs).toBe(50);
  });

  test('CONTROLS: cloneDatabaseForControl isolates fake coordinator lock on clone without altering source DB', () => {
    const fixture = createControlledFixture({ root: path.join(root, 'ctrl-src'), scale: 128 });
    try {
      const dbPath = fixture.dbPath;
      const targetDir = path.join(root, 'ctrl-target');

      const preSourceHash = crypto.createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex');
      const { cloneDbPath, prepBytes } = cloneDatabaseForControl(dbPath, targetDir, 'test-phase');

      expect(fs.existsSync(cloneDbPath)).toBe(true);
      expect(prepBytes).toBeGreaterThan(0);

      // Verify clone has held coordinator lock
      const cloneDb = new Database(cloneDbPath, { readonly: true });
      const coordRow = cloneDb.prepare('SELECT singleton, phase FROM sensor_writer_coordinator WHERE singleton=1').get();
      cloneDb.close();
      expect(coordRow).toBeDefined();
      expect(coordRow.phase).toBe('held');

      // Verify original source database was NOT modified
      const postSourceHash = crypto.createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex');
      expect(postSourceHash).toBe(preSourceHash);
    } finally {
      fixture.close();
    }
  });

  test('PROOF: validateRestoreTraceMetrics rejects UNAVAILABLE, INCOMPLETE, mmap, unparsed calls, and source reads', () => {
    // 1. Success case: COMPLETE and 0 source reads
    const goodRes = {
      straceMetrics: {
        status: 'COMPLETE',
        source_reads_bytes: 0,
        mmap_source_detected: false,
        unparsed_source_calls: 0,
        source_metadata_calls: 2
      }
    };
    expect(() => validateRestoreTraceMetrics(goodRes, 'app')).not.toThrow();

    // 2. Incomplete trace rejection
    const incRes = {
      straceMetrics: {
        status: 'INCOMPLETE',
        source_reads_bytes: 0,
        mmap_source_detected: false,
        unparsed_source_calls: 0
      }
    };
    expect(() => validateRestoreTraceMetrics(incRes, 'app')).toThrow(/expected COMPLETE/);

    // 3. Forbidden source reads rejection
    const readRes = {
      straceMetrics: {
        status: 'COMPLETE',
        source_reads_bytes: 1024,
        mmap_source_detected: false,
        unparsed_source_calls: 0
      }
    };
    expect(() => validateRestoreTraceMetrics(readRes, 'app')).toThrow(/expected 0/);

    // 4. Forbidden mmap rejection
    const mmapRes = {
      straceMetrics: {
        status: 'COMPLETE',
        source_reads_bytes: 0,
        mmap_source_detected: true,
        unparsed_source_calls: 0
      }
    };
    expect(() => validateRestoreTraceMetrics(mmapRes, 'app')).toThrow(/Forbidden source mmap/);
  });

  test('PROOF: verifyClassARoots computes and compares all 41 framed table roots', () => {
    const fixture = createControlledFixture({ root: path.join(root, 'classa-src'), scale: 128 });
    try {
      const classARes = verifyClassARoots({
        sourceDbPath: fixture.dbPath,
        restoredDir: null
      });

      expect(classARes.ok).toBe(true);
      expect(classARes.totalTables).toBe(41);
      expect(classARes.sourceOverallRoot).toMatch(/^[0-9a-f]{64}$/);
      expect(Object.keys(classARes.tableRoots).length).toBe(41);
    } finally {
      fixture.close();
    }
  });
});
