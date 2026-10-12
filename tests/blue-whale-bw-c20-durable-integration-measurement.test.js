'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMasterFixture } = require('../tools/blue-whale/bw-c20-durable-admission/fixtures');
const { createAccounting } = require('../tools/blue-whale/bw-c20-durable-admission/accounting');
const {
  freezeSourceOracle,
  verifyRestorationAgainstOracle,
  computeTableRootFromRestoredRows,
  SECRET_CANARY
} = require('../tools/blue-whale/bw-c20-durable-admission/oracle');
const { calibrateStraceProbe } = require('../tools/blue-whale/bw-c20-source-proof/meter');
const { independentTableRoot } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/baselines');
const { INCLUDED_TABLES, DROPPED_TABLES } = require('../lib/sensor-authority-dla/source-spec');
const { DESCRIPTORS } = require('../lib/sensor-authority-dla/archive-contract');

describe('BW-C20 Durable Admission: Measurement and Oracle Verification', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-measurement-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('Accounting: records fresh strace probe calibration and does not use fake constant', async () => {
    const accounting = createAccounting();
    const probeDir = path.join(tmpRoot, 'probe');
    fs.mkdirSync(probeDir, { recursive: true, mode: 0o700 });

    const calib = await calibrateStraceProbe(probeDir, { traceMode: 'classic' });
    accounting.recordCalibration(calib);

    const snap = accounting.snapshot();
    if (calib.ok && calib.status === 'COMPLETE') {
      expect(snap.calibrationBytes).toBe(42);
      expect(snap.calibrationDetails.status).toBe('COMPLETE');
    } else {
      expect(snap.calibrationBytes).toBeNull();
    }

    // Physical and default Node I/O must honestly report NOT_MEASURED
    expect(snap.physicalSourceIo).toBe('NOT_MEASURED');
    expect(snap.defaultNodeIo).toBe('NOT_MEASURED');

    // Failed or unavailable calibration records null calibrationBytes
    const failedAccounting = createAccounting();
    failedAccounting.recordCalibration({ ok: false, status: 'INCOMPLETE', measuredReads: 0 });
    expect(failedAccounting.snapshot().calibrationBytes).toBeNull();
  });

  test('Short seal: freezeSourceOracle pins DB transaction and file metadata without full reads under barrier', async () => {
    const fixtureRoot = path.join(tmpRoot, 'fixture');
    const fixture = createMasterFixture({ root: fixtureRoot, scale: 16 });

    await fixture.seedAllFixtureEntities();

    // Call freezeSourceOracle (as called under barrier)
    const snap = freezeSourceOracle({
      db: fixture.dbFixture.db,
      dbPath: fixture.dbFixture.dbPath,
      roots: fixture.roots,
      registry: fixture.registry
    });

    // Pinning must NOT perform full historical reading under barrier
    expect(snap.isMaterialized).toBe(false);
    expect(Object.keys(snap.dbState).length).toBe(0);
    expect(snap.filePins.length).toBeGreaterThan(0);

    // Materialize outside barrier
    const accounting = createAccounting();
    snap.materialize(accounting);

    expect(snap.isMaterialized).toBe(true);
    expect(Object.keys(snap.dbState).length).toBe(INCLUDED_TABLES.length);
    expect(snap.summary.totalDbRows).toBeGreaterThan(0);
    expect(accounting.snapshot().accountedLogicalReadBytesIncludingFullOracle).toBeGreaterThan(0);
    expect(accounting.snapshot().routineCaptureSyscallReadBytes).toBeNull();
    expect(accounting.snapshot().wholeWorkflowAccounting).toMatch(/INCOMPLETE/);

    fixture.close();
  });

  test('Class A legacy framed roots: validates source vs restored roots across all 41 tables', async () => {
    const fixtureRoot = path.join(tmpRoot, 'fixture');
    const fixture = createMasterFixture({ root: fixtureRoot, scale: 16 });

    await fixture.seedAllFixtureEntities();

    const snap = freezeSourceOracle({
      db: fixture.dbFixture.db,
      dbPath: fixture.dbFixture.dbPath,
      roots: fixture.roots,
      registry: fixture.registry
    });
    snap.materialize();

    // Verify all 41 tables have source Class A roots computed
    expect(Object.keys(snap.sourceTableRoots).length).toBe(41);
    for (const tbl of INCLUDED_TABLES) {
      expect(snap.sourceTableRoots[tbl]).toBeDefined();
      expect(/^[0-9a-f]{64}$/.test(snap.sourceTableRoots[tbl])).toBe(true);
    }

    // Create a mock restored directory structure matching snap
    const restoredTarget = path.join(tmpRoot, 'mock-restored');
    const authDir = path.join(restoredTarget, 'sensor-authority');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });

    for (const tbl of INCLUDED_TABLES) {
      const tableData = snap.dbState[tbl].bytes;
      fs.writeFileSync(path.join(authDir, `${tbl}.jsonl`), tableData, { mode: 0o600 });
    }

    // Materialize roots
    for (const [fileKey, fileInfo] of Object.entries(snap.filesState)) {
      const targetPath = path.join(restoredTarget, 'roots', fileInfo.root, fileInfo.relPath);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(targetPath, fileInfo.bytes, { mode: 0o600 });
      if (fileInfo.root === 'T') {
        const sec = fileInfo.mtimeMs / 1000;
        fs.utimesSync(targetPath, sec, sec);
      }
    }

    const verification = verifyRestorationAgainstOracle({
      oracleSnapshot: snap,
      restoredTarget
    });

    expect(verification.matched).toBe(true);
    expect(verification.tablesChecked).toBe(41);
    expect(verification.classA).toBe(true);

    // Negative: tamper with one cell in a table file -> Class A root mismatch must fail closed
    const tamperedTable = 'sensor_events';
    const tamperedPath = path.join(authDir, `${tamperedTable}.jsonl`);
    const content = fs.readFileSync(tamperedPath, 'utf8');
    const lines = content.trim().split('\n').map(l => JSON.parse(l));
    if (lines.length > 0) {
      lines[0][lines[0].length - 1] = ['T', 'tampered-cell-value'];
      fs.writeFileSync(tamperedPath, lines.map(l => JSON.stringify(l)).join('\n') + '\n');

      expect(() => {
        verifyRestorationAgainstOracle({
          oracleSnapshot: snap,
          restoredTarget
        });
      }).toThrow(/hash mismatch|Class A framed root mismatch/i);
    }

    fixture.close();
  });

  test('Strict inventory: unexpected restored files and canary leakage fail closed', async () => {
    const fixtureRoot = path.join(tmpRoot, 'fixture');
    const fixture = createMasterFixture({ root: fixtureRoot, scale: 8 });

    await fixture.seedAllFixtureEntities();

    const snap = freezeSourceOracle({
      db: fixture.dbFixture.db,
      dbPath: fixture.dbFixture.dbPath,
      roots: fixture.roots,
      registry: fixture.registry
    });
    snap.materialize();

    const restoredTarget = path.join(tmpRoot, 'mock-restored');
    const authDir = path.join(restoredTarget, 'sensor-authority');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });

    for (const tbl of INCLUDED_TABLES) {
      fs.writeFileSync(path.join(authDir, `${tbl}.jsonl`), snap.dbState[tbl].bytes, { mode: 0o600 });
    }

    for (const [fileKey, fileInfo] of Object.entries(snap.filesState)) {
      const targetPath = path.join(restoredTarget, 'roots', fileInfo.root, fileInfo.relPath);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(targetPath, fileInfo.bytes, { mode: 0o600 });
      if (fileInfo.root === 'T') {
        const sec = fileInfo.mtimeMs / 1000;
        fs.utimesSync(targetPath, sec, sec);
      }
    }

    // 1. Leak of dropped table fails with SECURITY_VIOLATION
    const droppedTbl = DROPPED_TABLES[0];
    const leakedDropped = path.join(authDir, `${droppedTbl}.jsonl`);
    fs.writeFileSync(leakedDropped, '{"leaked":true}\n');

    expect(() => {
      verifyRestorationAgainstOracle({
        oracleSnapshot: snap,
        restoredTarget
      });
    }).toThrow(/leaked into restored output|Dropped table/);
    fs.unlinkSync(leakedDropped);

    // 2. Unexpected file fails with UNEXPECTED_RESTORED_FILE
    const unexpectedFile = path.join(restoredTarget, 'roots', 'N', 'unexpected-injected.txt');
    fs.writeFileSync(unexpectedFile, 'UNEXPECTED');

    expect(() => {
      verifyRestorationAgainstOracle({
        oracleSnapshot: snap,
        restoredTarget
      });
    }).toThrow(/unexpected file not in oracle inventory|UNEXPECTED/i);
    fs.unlinkSync(unexpectedFile);

    // 3. Secret canary leakage fails with SECURITY_VIOLATION
    const canaryFile = path.join(restoredTarget, 'roots', 'N', 'leaked-canary.txt');
    fs.writeFileSync(canaryFile, `PAYLOAD ${SECRET_CANARY}`);

    expect(() => {
      verifyRestorationAgainstOracle({
        oracleSnapshot: snap,
        restoredTarget
      });
    }).toThrow(/Secret canary leaked/i);
    fs.unlinkSync(canaryFile);

    fixture.close();
  });
});
