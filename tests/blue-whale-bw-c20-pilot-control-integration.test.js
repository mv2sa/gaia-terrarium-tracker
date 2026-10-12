'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createStrictCoreFixture } = require('./helpers/bw-c20-durable-integration-core-fixture');
const { getSourceProjectDescriptors, INCLUDED_TABLES, DROPPED_TABLES, readSourceRows } = require('../lib/sensor-authority-dla/source-spec');
const { encodeRow } = require('../lib/sensor-authority-dla/codec');
const { reconstructFromArtifacts } = require('../tools/blue-whale/bw-c20-durable-admission/reconstruct');
const { readArtifactSet } = require('../tools/blue-whale/bw-c20-durable-admission/core-artifacts');
const {
  materializeLegacyControlView,
  deriveDeltaFilePublication
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-adapter');
const {
  freezePilotControlSourceOracle,
  verifyPilotControlRestoration
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-oracle');
const {
  makeControlPublicationRecord,
  runPilotControlComparison
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-runner');
const { assertReconstructionOriginMatches } = require('../tools/blue-whale/bw-c20-durable-admission/restoration-origin');
const { sha256Hex, canonicalJson } = require('../tools/blue-whale/bw-c20-durable-admission/contracts');

function extractSeedTables(db) {
  const desc = getSourceProjectDescriptors();
  const seedTables = {};
  for (const t of INCLUDED_TABLES) {
    seedTables[t] = [...readSourceRows(db, desc[t])].map(r => encodeRow(r, desc[t].projectedColumns));
  }
  return seedTables;
}

function extractSeedFiles(publisher) {
  const catalog = publisher.catalog();
  const seedFiles = [];
  for (const pub of catalog) {
    const bytes = publisher.retainedPayload(pub, 0);
    const eofBytes = pub.payloads.length > 1 ? publisher.retainedPayload(pub, 1) : null;
    seedFiles.push({
      root: pub.root,
      path: pub.path,
      bytes,
      eofBytes,
      category: pub.category,
      rawSize: pub.range ? pub.range.to : null,
      completedLfOffset: pub.range ? pub.range.completedLfOffset : null,
      continuity_encoding: pub.continuity_encoding || { indent: null, newline: false },
      mtimeMs: pub.media?.mtimeMs || (pub.basis?.mtimeMs ?? 0),
      ownerTerrarium: pub.media?.ownerTerrarium || pub.basis?.terrariumId || null
    });
  }
  return seedFiles;
}

// Build genuine C1/C2/C3 verified component cuts (real staged deltas) and the
// source-bound control views bridged from them. Shared by the immutable-origin
// regressions so the fixture lifecycle is exercised once per test, not inlined.
async function buildGenuineControlCuts(tmpRoot, label) {
  const { runComponentCutsLifecycle } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-runner');
  const { createCoupledCostFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-fixtures');
  const { mintPilotDbContext, mintPilotFileContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
  const { captureTrustedSeed } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
  const { bridgeSeedToControl } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-bridge');

  const workScratch = path.join(tmpRoot, `${label}-work`);
  fs.mkdirSync(workScratch, { mode: 0o700 });
  const fixture = createCoupledCostFixture({ scratchRoot: path.join(tmpRoot, `${label}-fixture`), scale: 8, terrariumId: 'forest-1' });
  const epoch = fixture.db.prepare("SELECT value FROM _bw_meta WHERE key='epoch'").get()?.value;
  const dbContext = mintPilotDbContext({ ledger: fixture.ledger, dbPath: fixture.dbPath, epoch, registry: fixture.cohort.registry });
  const fileContext = mintPilotFileContext({
    cohort: fixture.cohort, roots: fixture.roots, registry: fixture.cohort.registry,
    journalRoot: fixture.journalRoot, incarnations: fixture.cohort.cursor().rootIncarnations
  });
  const { seedRef, seedData } = captureTrustedSeed({
    db: fixture.db, dbContext, fileContext,
    source: { dbLedger: fixture.ledger, fileCohort: fixture.cohort },
    stagingRoot: path.join(workScratch, 'seed')
  });
  const { seedTables, seedFiles } = bridgeSeedToControl({ seedData, seedRef });
  const cuts = await runComponentCutsLifecycle({
    fixture, dbContext, fileContext, seedRef,
    componentStaging: path.join(workScratch, 'staging'),
    controlRoot: path.join(workScratch, 'control'),
    seedTables, seedFiles, terrariumId: 'forest-1'
  });
  return { fixture, cuts, workScratch };
}

describe('BW-C20 Legacy Control Lane: Integration and Unit Verification', () => {
  let tmpRoot;
  let fixture;

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-pilot-ctrl-test-'));
    fs.chmodSync(tmpRoot, 0o700);

    fixture = await createStrictCoreFixture({
      root: path.join(tmpRoot, 'source'),
      scale: 8
    });
  });

  afterEach(() => {
    if (fixture) {
      fixture.close();
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
  test('1. Materialize view and strict reconstruction: all 41 tables and files restored without source access', () => {
    const seedTables = extractSeedTables(fixture.database.db);
    const seedFiles = extractSeedFiles(fixture.files.publisher);
    const controlRoot = path.join(tmpRoot, 'control-1');

    const view = materializeLegacyControlView({
      seedTables,
      seedFiles,
      dbTransactions: [],
      filePublications: [],
      sourceAuthorityCursor: fixture.database.recorder.cursor(),
      sourceFileCursor: fixture.files.publisher.cursor(),
      controlRoot,
      componentCutBinding: { fixtureId: 'test-fixture-1', qualifying: false }
    });

    expect(view.seal).toBeDefined();
    expect(view.manifest).toBeDefined();
    expect(view.manifest.seed_tables.length).toBe(41);
    expect(view.qualifying).toBe(false);

    const pubRecord = makeControlPublicationRecord({
      seal: view.seal,
      manifest: view.manifest,
      cutOrdinal: 1,
      parentPublication: null,
      engineReceipts: [{
        engine: 'restic',
        app: { native_id: '1'.repeat(64), snapshot_tag: 'tag' },
        media: { native_id: '2'.repeat(64), snapshot_tag: 'tag' },
        readback_sha256: '3'.repeat(64)
      }]
    });

    const targetDir = path.join(tmpRoot, 'recon-target-1');
    const recon = reconstructFromArtifacts({
      publicationRecord: pubRecord,
      restoredAppArtifacts: view.appViewDir,
      restoredMediaArtifacts: view.mediaViewDir,
      freshTarget: targetDir
    });

    expect(recon.tablesReconstructed).toBe(41);
    expect(recon.filesReconstructed).toBeGreaterThan(0);

    // Verify all 41 tables exist in target
    for (const table of INCLUDED_TABLES) {
      const p = path.join(targetDir, 'sensor-authority', `${table}.jsonl`);
      expect(fs.existsSync(p)).toBe(true);
    }

    // Verify all 6 dropped tables are strictly absent
    for (const dropped of DROPPED_TABLES) {
      const p = path.join(targetDir, 'sensor-authority', `${dropped}.jsonl`);
      expect(fs.existsSync(p)).toBe(false);
    }
  });
  test('2. Independent oracle verification: matches 41 tables, Class A legacy roots, and files', () => {
    const journalDir = path.join(tmpRoot, 'source', 'journal');
    fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });

    const seedTables = extractSeedTables(fixture.database.db);
    const seedFiles = extractSeedFiles(fixture.files.publisher);
    const controlRoot = path.join(tmpRoot, 'control-2');

    const view = materializeLegacyControlView({
      seedTables,
      seedFiles,
      dbTransactions: [],
      filePublications: [],
      sourceAuthorityCursor: fixture.database.recorder.cursor(),
      sourceFileCursor: fixture.files.publisher.cursor(),
      controlRoot,
      componentCutBinding: { fixtureId: 'test-fixture-2', qualifying: false }
    });

    const oracleSnapshot = freezePilotControlSourceOracle({
      db: fixture.database.db,
      dbPath: fixture.database.dbPath,
      roots: fixture.files.roots,
      registry: fixture.files.registry,
      journalRoot: journalDir,
      seal: view.seal
    });
    oracleSnapshot.materialize();

    const pubRecord = makeControlPublicationRecord({
      seal: view.seal,
      manifest: view.manifest,
      cutOrdinal: 1,
      parentPublication: null,
      engineReceipts: [{
        engine: 'restic',
        app: { native_id: '1'.repeat(64), snapshot_tag: 'tag' },
        media: { native_id: '2'.repeat(64), snapshot_tag: 'tag' },
        readback_sha256: '3'.repeat(64)
      }]
    });

    const targetDir = path.join(tmpRoot, 'recon-target-2');
    reconstructFromArtifacts({
      publicationRecord: pubRecord,
      restoredAppArtifacts: view.appViewDir,
      restoredMediaArtifacts: view.mediaViewDir,
      freshTarget: targetDir
    });

    const verif = verifyPilotControlRestoration({
      oracleSnapshot,
      restoredTarget: targetDir,
      engine: 'restic',
      capture: view
    });

    expect(verif.matched).toBe(true);
    expect(verif.tablesChecked).toBe(41);
    expect(verif.classA).toBe(true);
    expect(verif.classB).toBe(true);
  });
  test('3. Negative: corrupt41typedseed rejects torn or corrupt seed tables', () => {
    const seedTables = extractSeedTables(fixture.database.db);
    const seedFiles = extractSeedFiles(fixture.files.publisher);

    // Corrupt one table by making it a torn buffer without trailing LF
    seedTables.sensor_producers = Buffer.from('{"invalid":true');

    expect(() => materializeLegacyControlView({
      seedTables,
      seedFiles,
      dbTransactions: [],
      filePublications: [],
      sourceAuthorityCursor: fixture.database.recorder.cursor(),
      sourceFileCursor: fixture.files.publisher.cursor(),
      controlRoot: path.join(tmpRoot, 'control-torn'),
      componentCutBinding: { fixtureId: 'test-torn', qualifying: false }
    })).toThrow(/TORN_SEED_TABLE|Torn typed seed table/i);
  });
  test('4. Negative: droppedleak fails closed when dropped table is in seedTables', () => {
    const seedTables = extractSeedTables(fixture.database.db);
    const seedFiles = extractSeedFiles(fixture.files.publisher);

    // Inject dropped table into seed
    seedTables[DROPPED_TABLES[0]] = Buffer.from('{"drop":true}\n');

    expect(() => materializeLegacyControlView({
      seedTables,
      seedFiles,
      dbTransactions: [],
      filePublications: [],
      sourceAuthorityCursor: fixture.database.recorder.cursor(),
      sourceFileCursor: fixture.files.publisher.cursor(),
      controlRoot: path.join(tmpRoot, 'control-leak'),
      componentCutBinding: { fixtureId: 'test-leak', qualifying: false }
    })).toThrow(/SECURITY_VIOLATION/);
  });
  test('5. Negative: missingpredecessor rejects delete without existing file in state', () => {
    const fileState = new Map();
    const payloadMaps = new Map();

    const deletePubBody = {
      root: 'R',
      path: 'terra/unknown-resident.json',
      kind: 'delete'
    };
    const deletePub = { ...deletePubBody, digest: sha256Hex(canonicalJson(deletePubBody)) };

    expect(() => deriveDeltaFilePublication(deletePub, fileState, payloadMaps)).toThrow(/MISSING_DELETE_PREDECESSOR/);
  });
  test('6. Negative: EOF mismatch rejects append when supersedesEof differs from predecessor', () => {
    const fileState = new Map();
    const payloadMaps = new Map();

    fileState.set('N:terra/observations/2026-10-01-observations.jsonl', {
      root: 'N',
      path: 'terra/observations/2026-10-01-observations.jsonl',
      version: '1',
      completeBytes: Buffer.from('line1\n'),
      eofHash: sha256Hex('prior-eof'),
      rawSize: '10',
      bytes: Buffer.from('line1\nprior-eof'),
      media: null
    });

    const badAppendBody = {
      root: 'N',
      path: 'terra/observations/2026-10-01-observations.jsonl',
      kind: 'append',
      sourceRange: {
        from: '10',
        to: '20',
        completedLfOffset: '20',
        supersedesEof: sha256Hex('wrong-eof')
      },
      projectedOperation: {
        completeBytes: Buffer.from('line2\n').toString('base64')
      }
    };
    const badAppendPub = { ...badAppendBody, digest: sha256Hex(canonicalJson(badAppendBody)) };

    expect(() => deriveDeltaFilePublication(badAppendPub, fileState, payloadMaps)).toThrow(/EOF_MISMATCH/);
  });
  test('7. Negative: extraobjects fails closed when unmanifested file exists in app directory', () => {
    const seedTables = extractSeedTables(fixture.database.db);
    const seedFiles = extractSeedFiles(fixture.files.publisher);
    const controlRoot = path.join(tmpRoot, 'control-extra');

    const view = materializeLegacyControlView({
      seedTables,
      seedFiles,
      dbTransactions: [],
      filePublications: [],
      sourceAuthorityCursor: fixture.database.recorder.cursor(),
      sourceFileCursor: fixture.files.publisher.cursor(),
      controlRoot,
      componentCutBinding: { fixtureId: 'test-extra', qualifying: false }
    });

    // Write an extra unauthorized file into appViewDir
    const extraFile = path.join(view.appViewDir, 'unauthorized-extra.txt');
    fs.writeFileSync(extraFile, 'rogue data', { mode: 0o600 });

    const pubRecord = makeControlPublicationRecord({
      seal: view.seal,
      manifest: view.manifest,
      cutOrdinal: 1,
      parentPublication: null,
      engineReceipts: [{
        engine: 'restic',
        app: { native_id: '1'.repeat(64), snapshot_tag: 'tag' },
        media: { native_id: '2'.repeat(64), snapshot_tag: 'tag' },
        readback_sha256: '3'.repeat(64)
      }]
    });

    expect(() => readArtifactSet({
      publicationRecord: pubRecord,
      restoredAppArtifacts: view.appViewDir,
      restoredMediaArtifacts: view.mediaViewDir
    })).toThrow(/Unexpected, unsafe or unmanifested restored artifact/);
  });
  test('8. Negative: sourcebinding mismatch rejects authority cursor not matching actual _bw_meta', () => {
    const journalDir = path.join(tmpRoot, 'source', 'journal');
    fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });

    const seedTables = extractSeedTables(fixture.database.db);
    const seedFiles = extractSeedFiles(fixture.files.publisher);
    const controlRoot = path.join(tmpRoot, 'control-binding');

    const view = materializeLegacyControlView({
      seedTables,
      seedFiles,
      dbTransactions: [],
      filePublications: [],
      sourceAuthorityCursor: fixture.database.recorder.cursor(),
      sourceFileCursor: fixture.files.publisher.cursor(),
      controlRoot,
      componentCutBinding: { fixtureId: 'test-binding', qualifying: false }
    });

    // Mismatched authority cursor
    const tamperedSeal = {
      ...view.seal,
      authority: {
        ...view.seal.authority,
        sequence: '999999'
      }
    };

    expect(() => freezePilotControlSourceOracle({
      db: fixture.database.db,
      dbPath: fixture.database.dbPath,
      roots: fixture.files.roots,
      registry: fixture.files.registry,
      journalRoot: journalDir,
      seal: tamperedSeal
    })).toThrow(/SEAL_CURSOR_MISMATCH|does not match sealed authority cursor/i);
  });
  test('9. Negative: forgedorigin denied blocks self-shaped or forged child reconstruction results', () => {
    const fakeChild = Object.freeze({
      tablesReconstructed: 41,
      filesReconstructed: 10,
      verificationDigest: sha256Hex('fake'),
      namespaceType: 'bwrap'
    });

    expect(() => assertReconstructionOriginMatches({
      childReconstruction: fakeChild,
      engine: 'restic',
      restoredTarget: tmpRoot,
      seal: { sha256: sha256Hex('seal') },
      capture: { manifest: { sha256: sha256Hex('desc') } }
    })).toThrow(/no registered qualifying bwrap origin/);
  });
  test('10. Simulated / Unit mock comparison produces non-qualifying receipt (no fabricated PASS)', async () => {
    const journalDir = path.join(tmpRoot, 'source', 'journal');
    fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });

    const seedTables = extractSeedTables(fixture.database.db);
    const seedFiles = extractSeedFiles(fixture.files.publisher);
    const controlRoot = path.join(tmpRoot, 'control-sim');

    const c1View = materializeLegacyControlView({
      seedTables,
      seedFiles,
      dbTransactions: [],
      filePublications: [],
      sourceAuthorityCursor: fixture.database.recorder.cursor(),
      sourceFileCursor: fixture.files.publisher.cursor(),
      controlRoot: path.join(controlRoot, 'c1'),
      componentCutBinding: { fixtureId: 'test-sim', qualifying: false }
    });

    const c1Oracle = freezePilotControlSourceOracle({
      db: fixture.database.db,
      dbPath: fixture.database.dbPath,
      roots: fixture.files.roots,
      registry: fixture.files.registry,
      journalRoot: journalDir,
      seal: c1View.seal
    });
    c1Oracle.materialize();
    c1View.oracleSnapshot = c1Oracle;

    // Cut 2
    const c2View = materializeLegacyControlView({
      seedTables: null,
      seedFiles: [],
      dbTransactions: [],
      filePublications: [],
      sourceAuthorityCursor: fixture.database.recorder.cursor(),
      sourceFileCursor: fixture.files.publisher.cursor(),
      controlRoot: path.join(controlRoot, 'c2'),
      componentCutBinding: { fixtureId: 'test-sim', qualifying: false },
      previousControlView: c1View
    });

    const c2Oracle = freezePilotControlSourceOracle({
      db: fixture.database.db,
      dbPath: fixture.database.dbPath,
      roots: fixture.files.roots,
      registry: fixture.files.registry,
      journalRoot: journalDir,
      seal: c2View.seal
    });
    c2Oracle.materialize();
    c2View.oracleSnapshot = c2Oracle;

    const denyPaths = [fixture.database.dbPath, fixture.files.roots.N, fixture.files.roots.T, fixture.files.roots.R, journalDir];

    const result = await runPilotControlComparison({
      cuts: [c1View, c2View],
      outputRoot: path.join(tmpRoot, 'sim-comparison'),
      denyPaths,
      simulated: true,
      parentBridge: null
    });

    expect(result.registeredOriginIdentity.qualifying).toBe(false);
    expect(result.registeredOriginIdentity.simulated).toBe(true);
    expect(result.tablesChecked41).toBe(41);
    expect(result.typedBytesMatched).toBe(true);
    expect(result.earlierCutVerifiedAfterLaterCut).toBe(true);
  });
  test('11. Negative: absent observation predecessor requires source range from 0', () => {
    const fileState = new Map();
    const payloadMaps = new Map();

    const badBody = {
      root: 'N',
      path: 'terra/observations/2026-10-01-observations.jsonl',
      kind: 'append',
      sourceRange: { from: '5', to: '10', completedLfOffset: '10', supersedesEof: null },
      projectedOperation: { completeBytes: Buffer.from('line\n').toString('base64') }
    };
    const badPub = { ...badBody, digest: sha256Hex(canonicalJson(badBody)) };

    expect(() => deriveDeltaFilePublication(badPub, fileState, payloadMaps))
      .toThrow(/RANGE_PREDECESSOR_MISMATCH|Absent observation predecessor/);
  });
  test('12. Meter: underlying endPhase failure propagates and records no successful phase', () => {
    const { createPilotControlMeter } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-meter');
    const underlyingMeter = {
      startPhase: () => {},
      endPhase: () => { throw new Error('underlying boom'); }
    };
    const meter = createPilotControlMeter({ underlyingMeter });

    meter.startPhase('transport-readback');
    expect(() => meter.endPhase('transport-readback')).toThrow(/underlying boom/);
    expect(meter.getRecords()).toEqual([]);
    // Active phase is cleared so no overlapping phase is left behind.
    expect(() => meter.startPhase('legacy-oracle-compare')).not.toThrow();
  });
  test('13. Meter: overlapping active phases are refused', () => {
    const { createPilotControlMeter } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-meter');
    const meter = createPilotControlMeter();
    meter.startPhase('transport-readback');
    expect(() => meter.startPhase('source-oracle-materialization')).toThrow(/OVERLAPPING_PHASE_FORBIDDEN/);
    meter.endPhase('transport-readback');
  });
  test('14. Oracle: freeze wrapper pins only and does not eagerly materialize by default', () => {
    const journalDir = path.join(tmpRoot, 'source', 'journal');
    fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });

    const seedTables = extractSeedTables(fixture.database.db);
    const seedFiles = extractSeedFiles(fixture.files.publisher);
    const controlRoot = path.join(tmpRoot, 'control-freeze');

    const view = materializeLegacyControlView({
      seedTables,
      seedFiles,
      dbTransactions: [],
      filePublications: [],
      sourceAuthorityCursor: fixture.database.recorder.cursor(),
      sourceFileCursor: fixture.files.publisher.cursor(),
      controlRoot,
      componentCutBinding: { fixtureId: 'test-freeze', qualifying: false }
    });

    const oracleSnapshot = freezePilotControlSourceOracle({
      db: fixture.database.db,
      dbPath: fixture.database.dbPath,
      roots: fixture.files.roots,
      registry: fixture.files.registry,
      journalRoot: journalDir,
      seal: view.seal
    });
    expect(oracleSnapshot.isMaterialized).toBe(false);
    oracleSnapshot.materialize();
    expect(oracleSnapshot.isMaterialized).toBe(true);
  });
  test('15. Security: rebased control copy rejects a symlinked source artifact', () => {
    const { copyPreviousArtifactsIfRebased } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-view-files');
    const previousRoot = path.join(tmpRoot, 'prev-control');
    const previousApp = path.join(previousRoot, 'staging', 'app');
    const previousMedia = path.join(previousRoot, 'staging', 'media');
    fs.mkdirSync(previousApp, { recursive: true, mode: 0o700 });
    fs.mkdirSync(previousMedia, { recursive: true, mode: 0o700 });
    const realFile = path.join(tmpRoot, 'real-payload.txt');
    fs.writeFileSync(realFile, 'x', { mode: 0o600 });
    fs.symlinkSync(realFile, path.join(previousApp, 'link.txt'));

    const nextRoot = path.join(tmpRoot, 'next-control');
    expect(() => copyPreviousArtifactsIfRebased(
      { stagingRoot: previousRoot, appViewDir: previousApp, mediaViewDir: previousMedia },
      path.join(nextRoot, 'staging'),
      path.join(nextRoot, 'staging', 'app'),
      path.join(nextRoot, 'staging', 'media')
    )).toThrow(/Symlink forbidden in control artifact source/);
  });
  test('16. Media sentinel: neutral marker is manifest-only, never source-T inventory', () => {
    const seedTables = extractSeedTables(fixture.database.db);
    // Simulate an enrolled cohort with NO media source artifacts: the T root carries
    // no durable objects, so the control view must declare exactly one neutral,
    // manifest-only metadata marker instead of fabricating a source-T object.
    const seedFilesNoT = extractSeedFiles(fixture.files.publisher).filter(f => f.root !== 'T');
    const view = materializeLegacyControlView({
      seedTables,
      seedFiles: seedFilesNoT,
      dbTransactions: [],
      filePublications: [],
      sourceAuthorityCursor: fixture.database.recorder.cursor(),
      sourceFileCursor: fixture.files.publisher.cursor(),
      controlRoot: path.join(tmpRoot, 'control-sentinel'),
      componentCutBinding: { fixtureId: 'test-sentinel', qualifying: false }
    });

    expect(view.manifest.media_payloads.length).toBe(1);
    const marker = view.manifest.media_payloads[0];
    expect(marker.role).toBe('empty-namespace-metadata');
    // The marker is never a resolved inventory entity, file publication, or source-T row.
    expect(view.seal.resolved_inventory.some(e => e.root === 'T')).toBe(false);
    expect(view.seal.resolved_inventory.some(e => e.entity === marker.path)).toBe(false);
    expect(view.fileState.has(`T:${marker.path}`)).toBe(false);
  });
  test('17. Negative: missing empty-media sentinel fails strict artifact inventory', () => {
    const seedTables = extractSeedTables(fixture.database.db);
    const seedFilesNoT = extractSeedFiles(fixture.files.publisher).filter(f => f.root !== 'T');
    const view = materializeLegacyControlView({
      seedTables,
      seedFiles: seedFilesNoT,
      dbTransactions: [],
      filePublications: [],
      sourceAuthorityCursor: fixture.database.recorder.cursor(),
      sourceFileCursor: fixture.files.publisher.cursor(),
      controlRoot: path.join(tmpRoot, 'control-missing-sentinel'),
      componentCutBinding: { fixtureId: 'test-missing-sentinel', qualifying: false }
    });

    const marker = view.manifest.media_payloads[0];
    expect(marker.role).toBe('empty-namespace-metadata');
    fs.unlinkSync(path.join(view.mediaViewDir, marker.path));

    const pubRecord = makeControlPublicationRecord({
      seal: view.seal,
      manifest: view.manifest,
      cutOrdinal: 1,
      parentPublication: null,
      engineReceipts: [{
        engine: 'restic',
        app: { native_id: '1'.repeat(64), snapshot_tag: 'tag' },
        media: { native_id: '2'.repeat(64), snapshot_tag: 'tag' },
        readback_sha256: '3'.repeat(64)
      }]
    });

    expect(() => readArtifactSet({
      publicationRecord: pubRecord,
      restoredAppArtifacts: view.appViewDir,
      restoredMediaArtifacts: view.mediaViewDir
    })).toThrow();
  });
  test('18. Source T invariant: control view never fabricates or mutates source T', () => {
    const sourceT = fixture.files.roots.T;
    const before = fs.existsSync(sourceT) ? fs.readdirSync(sourceT).sort() : [];
    const seedTables = extractSeedTables(fixture.database.db);
    const seedFiles = extractSeedFiles(fixture.files.publisher);
    const view = materializeLegacyControlView({
      seedTables,
      seedFiles,
      dbTransactions: [],
      filePublications: [],
      sourceAuthorityCursor: fixture.database.recorder.cursor(),
      sourceFileCursor: fixture.files.publisher.cursor(),
      controlRoot: path.join(tmpRoot, 'control-source-t'),
      componentCutBinding: { fixtureId: 'test-source-t', qualifying: false }
    });
    // Building the control view must never add to, convert, or delete source T bytes.
    expect(view.manifest.media_payloads.length).toBeGreaterThan(0);
    const after = fs.existsSync(sourceT) ? fs.readdirSync(sourceT).sort() : [];
    expect(after).toEqual(before);
  });
  test('19. Genuine same-object cap replacement and in-place metadata mutation are refused', async () => {
    const { inspectComponentCapabilities, runPilotControlComparison } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-runner');
    const { fixture, cuts, workScratch } = await buildGenuineControlCuts(tmpRoot, 'genuine');
    try {

      // Baseline: the unmutated genuine pair revalidates as source-bound.
      const baseline = inspectComponentCapabilities({ cut1: cuts.c1View, cut2: cuts.c2View, simulated: true });
      expect(baseline.componentCapsGenuine).toBe(true);
      expect(baseline.componentProofVerified).toBe(true);
      expect(baseline.sourceBoundVerified).toBe(true);
      expect(baseline.proofReason).toBe('GENUINE_SOURCE_BOUND_C1_C2');

      const denyPaths = [fixture.dbPath, fixture.roots.N, fixture.roots.T, fixture.roots.R, fixture.journalRoot];

      // A) same-object C2 binding replaced with the C1 cap; refused before effects.
      const c2Binding = cuts.c2View.componentCutBinding;
      cuts.c2View.componentCutBinding = { ...c2Binding, verifiedCut: cuts.verifiedCut1, componentCutSha256: cuts.verifiedCut1.sha256 };
      expect(() => inspectComponentCapabilities({ cut1: cuts.c1View, cut2: cuts.c2View, simulated: true }))
        .toThrow(/CONTROL_VIEW_ORIGIN_TAMPERED/);
      await expect(runPilotControlComparison({
        cuts: [cuts.c1View, cuts.c2View], outputRoot: path.join(workScratch, 'refuse-a'), denyPaths, simulated: true
      })).rejects.toThrow(/CONTROL_VIEW_ORIGIN_TAMPERED/);
      cuts.c2View.componentCutBinding = c2Binding;

      // B) caller-replacement cap on C1 (attach the C3 cap).
      const c1Binding = cuts.c1View.componentCutBinding;
      cuts.c1View.componentCutBinding = { ...c1Binding, verifiedCut: cuts.verifiedCut3, componentCutSha256: cuts.verifiedCut3.sha256 };
      expect(() => inspectComponentCapabilities({ cut1: cuts.c1View, cut2: cuts.c2View, simulated: true }))
        .toThrow(/CONTROL_VIEW_ORIGIN_TAMPERED/);
      cuts.c1View.componentCutBinding = c1Binding;

      // C) in-place seal metadata mutation on the same object.
      const sealBackup = { ...cuts.c1View.seal };
      cuts.c1View.seal.cutoff_utc = '2099-01-01T00:00:00.000Z';
      expect(() => inspectComponentCapabilities({ cut1: cuts.c1View, cut2: cuts.c2View, simulated: true }))
        .toThrow(/CONTROL_VIEW_ORIGIN_TAMPERED/);
      Object.assign(cuts.c1View.seal, sealBackup);

      // D) in-place manifest metadata mutation on the same object.
      const seedTablesBackup = cuts.c1View.manifest.seed_tables;
      cuts.c1View.manifest.seed_tables = [...seedTablesBackup, { table: 'tampered', path: 'x', sha256: '0'.repeat(64), size: 0 }];
      expect(() => inspectComponentCapabilities({ cut1: cuts.c1View, cut2: cuts.c2View, simulated: true }))
        .toThrow(/CONTROL_VIEW_ORIGIN_TAMPERED/);
      cuts.c1View.manifest.seed_tables = seedTablesBackup;

      // E) in-place original source file cursor mutation on the same object.
      const fileCursorBackup = cuts.c1View.sourceFileCursor;
      cuts.c1View.sourceFileCursor = { ...fileCursorBackup, sequence: '999999' };
      expect(() => inspectComponentCapabilities({ cut1: cuts.c1View, cut2: cuts.c2View, simulated: true }))
        .toThrow(/CONTROL_VIEW_ORIGIN_TAMPERED/);
      cuts.c1View.sourceFileCursor = fileCursorBackup;

      // Restored views revalidate cleanly again.
      expect(inspectComponentCapabilities({ cut1: cuts.c1View, cut2: cuts.c2View, simulated: true }).sourceBoundVerified).toBe(true);
    } finally {
      fixture.close();
    }
  });
  test('20. Immutable origin: cursor/seed/epoch/registry mutation, copies, direct claims and oracle rebinding are refused', async () => {
    const { inspectComponentCapabilities, runPilotControlComparison } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-runner');
    const { fixture, cuts, workScratch } = await buildGenuineControlCuts(tmpRoot, 'origin');
    try {
      const check = (c1, c2) => inspectComponentCapabilities({ cut1: c1, cut2: c2, simulated: true });
      const pair = () => check(cuts.c1View, cuts.c2View);
      const denyPaths = [fixture.dbPath, fixture.roots.N, fixture.roots.T, fixture.roots.R, fixture.journalRoot];
      expect(pair().sourceBoundVerified).toBe(true);

      // F) in-place source DB cursor mutation on the same object.
      const dbBackup = cuts.c1View.sourceDbCursor;
      cuts.c1View.sourceDbCursor = { ...dbBackup, sequence: '424242' };
      expect(pair).toThrow(/CONTROL_VIEW_ORIGIN_TAMPERED/);
      cuts.c1View.sourceDbCursor = dbBackup;

      // Seed, epoch and registry binding mutation (same cap identity).
      const c1Binding = cuts.c1View.componentCutBinding;
      cuts.c1View.componentCutBinding = { ...c1Binding, seedRef: { ...c1Binding.seedRef, sha256: 'f'.repeat(64) } };
      expect(pair).toThrow(/CONTROL_VIEW_ORIGIN_TAMPERED/);
      cuts.c1View.componentCutBinding = { ...c1Binding, epochSha256: 'f'.repeat(64) };
      expect(pair).toThrow(/CONTROL_VIEW_ORIGIN_TAMPERED/);
      cuts.c1View.componentCutBinding = { ...c1Binding, registryVersion: 4242 };
      expect(pair).toThrow(/CONTROL_VIEW_ORIGIN_TAMPERED/);
      cuts.c1View.componentCutBinding = c1Binding;

      // Copied view and altered claim on a diagnostic view are refused.
      const copied = { ...cuts.c1View };
      expect(() => check(copied, cuts.c2View)).toThrow(/INVALID_CLAIMED_COMPONENT_BINDING/);
      const diagnostic = { componentCutBinding: { fixtureId: 'diag', qualifying: false } };
      const diagnosticClaim = { ...diagnostic, componentCutBinding: { ...c1Binding, qualifying: false } };
      expect(() => check(diagnosticClaim, cuts.c2View)).toThrow(/INVALID_CLAIMED_COMPONENT_BINDING/);
      await expect(runPilotControlComparison({
        cuts: [diagnosticClaim, cuts.c2View], outputRoot: path.join(workScratch, 'refuse-j'), denyPaths, simulated: true
      })).rejects.toThrow(/INVALID_CLAIMED_COMPONENT_BINDING/);

      // Capability-free legacy diagnostics stay accepted, unqualified.
      const free = check(diagnostic, diagnostic);
      expect(free.componentCapsGenuine).toBe(false);
      expect(free.proofReason).toBe('CAPABILITY_FREE_LEGACY_DIAGNOSTIC');

      // Direct/borrowed view: genuine cap but no bridge-private bound-view proof.
      const borrowed = { seal: cuts.c1View.seal, manifest: cuts.c1View.manifest, componentCutBinding: cuts.c1View.componentCutBinding,
        verifiedCut: cuts.verifiedCut1, dbCursor: cuts.c1View.dbCursor, sourceFileCursor: cuts.c1View.sourceFileCursor,
        sourceDbCursor: cuts.c1View.sourceDbCursor, controlFileCursor: cuts.c1View.controlFileCursor, oracleSnapshot: cuts.c1View.oracleSnapshot };
      expect(() => check(borrowed, cuts.c2View)).toThrow(/INVALID_CLAIMED_COMPONENT_BINDING/);

      // Oracle must exist, be registered, and match the bridge enrolled source.
      const oracleBackup = cuts.c1View.oracleSnapshot;
      cuts.c1View.oracleSnapshot = null;
      expect(pair).toThrow(/ORACLE_BINDING_MISSING/);
      await expect(runPilotControlComparison({
        cuts: [cuts.c1View, cuts.c2View], outputRoot: path.join(workScratch, 'refuse-m'), denyPaths, simulated: true
      })).rejects.toThrow(/ORACLE_BINDING_MISSING/);
      cuts.c1View.oracleSnapshot = { snapshotId: 'oracle-replaced', dbPath: '/nope', roots: {}, journalRoot: null };
      expect(pair).toThrow(/ORACLE_BINDING_MISSING/);
      cuts.c1View.oracleSnapshot = freezePilotControlSourceOracle({
        db: fixture.db, dbPath: fixture.dbPath, roots: fixture.roots,
        registry: fixture.cohort.registry, journalRoot: path.join(tmpRoot, 'alt-journal'), seal: cuts.c2View.seal
      });
      expect(pair).toThrow(/ORACLE_SOURCE_MISMATCH/);
      cuts.c1View.oracleSnapshot = oracleBackup;
      expect(pair().sourceBoundVerified).toBe(true);
    } finally {
      fixture.close();
    }
  });
  test('legacycontinuity: legacy events-array seed emits canonical authority bytes and rejects invalid arrays', () => {
    const { convertSeedFileToLegacy } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-wire');
    const { ZERO_DIGEST } = require('../tools/blue-whale/bw-c20-durable-admission/contracts');
    const { AUTHORITY_FORMAT, AUTHORITY_VERSION } = require('../lib/keeper-continuity-schema');
    const ev = (n, ts) => ({ event_id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, timestamp: ts,
      transition: 'owner_promoted', actor_label: 'fixture_owner', subject_label: `keeper_${n}` });
    const events = [ev(1, '2026-10-01T09:00:00.000Z'), ev(2, '2026-10-01T09:01:00.000Z')];
    const seed = (bytes, enc = { indent: null, newline: false }) => ({ root: 'N', path: 'keeper-continuity/events.json',
      category: 'continuity', bytes, continuity_encoding: enc });
    const doc = (enc, list = events) => Buffer.from(JSON.stringify(
      { format: AUTHORITY_FORMAT, version: AUTHORITY_VERSION, events: list }, null, enc.indent) + (enc.newline ? '\n' : ''));
    const state = new Map();
    const { legacyRow, payloadBuffers } = convertSeedFileToLegacy(
      seed(Buffer.from(JSON.stringify(events))), 'seed', '1', ZERO_DIGEST, state);
    expect(state.get('N:keeper-continuity/events.json').bytes.equals(doc({ indent: null, newline: false }))).toBe(true);
    expect(legacyRow.category).toBe('continuity');
    expect(payloadBuffers[0].bytes.equals(Buffer.from(JSON.stringify(events)))).toBe(true);
    const pretty = new Map();
    convertSeedFileToLegacy(seed(Buffer.from(JSON.stringify(events)), { indent: 2, newline: true }), 'seed', '1', ZERO_DIGEST, pretty);
    expect(pretty.get('N:keeper-continuity/events.json').bytes.equals(doc({ indent: 2, newline: true }))).toBe(true);
    const bad = bytes => () => convertSeedFileToLegacy(seed(bytes), 'seed', '1', ZERO_DIGEST, new Map());
    expect(bad(Buffer.from(JSON.stringify([{ event_id: 'nope' }])))).toThrow(/Keeper continuity/);
    expect(bad(Buffer.from(JSON.stringify([events[0], events[0]])))).toThrow(/Duplicate/);
    expect(bad(Buffer.from(JSON.stringify([events[1], events[0]])))).toThrow(/canonical order/);
    const noEncoding = { root: 'N', path: 'keeper-continuity/events.json', category: 'continuity', bytes: Buffer.from('[]') };
    expect(() => convertSeedFileToLegacy(noEncoding, 'seed', '1', ZERO_DIGEST, new Map())).toThrow(/declared encoding/);
  });
});
