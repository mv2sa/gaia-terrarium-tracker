'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createMasterFixture } = require('../tools/blue-whale/bw-c20-durable-admission/fixtures');
const { createBarrier } = require('../tools/blue-whale/bw-c20-durable-admission/barrier');
const { getSourceProjectDescriptors, INCLUDED_TABLES, DROPPED_TABLES, readSourceRows } = require('../lib/sensor-authority-dla/source-spec');
const { encodeRow } = require('../lib/sensor-authority-dla/codec');
const { isBwrapAvailable, runChildReconstruction } = require('../tools/blue-whale/bw-c20-durable-admission/restore-child');
const {
  materializeLegacyControlView
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-adapter');
const {
  freezePilotControlSourceOracle,
  verifyPilotControlRestoration
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-oracle');
const {
  runPilotControlComparison,
  makeControlPublicationRecord
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-runner');

const TOOLS_DIR = process.env.BW_C20_TEST_ENGINE_DIR || '';
const hasEngineEnv = Boolean(TOOLS_DIR);

if (hasEngineEnv) {
  if (!fs.existsSync(path.join(TOOLS_DIR, 'restic'))) {
    throw new Error(`Prerequisite restic binary missing from ${TOOLS_DIR}`);
  }
  if (!fs.existsSync(path.join(TOOLS_DIR, 'borg'))) {
    throw new Error(`Prerequisite borg binary missing from ${TOOLS_DIR}`);
  }
  if (!isBwrapAvailable()) {
    throw new Error('Prerequisite bwrap is not available');
  }
}

const nativeEngineTest = hasEngineEnv ? test : test.skip;
jest.setTimeout(120000);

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

describe('BW-C20 Legacy Control Lane: Native Engine Qualification and Denial', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-pilot-native-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  nativeEngineTest('1. Genuine native comparison: C1, C2, and C1 AGAIN after C2 via Restic and Borg within bwrap', async () => {
    const fixtureRoot = path.join(tmpRoot, 'source');
    const fixture = createMasterFixture({ root: fixtureRoot, scale: 16 });
    const barrier = createBarrier({
      registeredWriters: [
        'sensor-authority',
        'native-care',
        'native-obs',
        'native-continuity',
        'native-profile',
        'enhanced-media',
        'enhanced-unclassified'
      ]
    });
    fixture.filePublisher.bindWriterLease((w, l) => (w === 'enhanced-seed' ? true : barrier.validateLease(l, w)));
    fixture.dbFixture.recorder.bindWriterLease((w, l) => barrier.validateLease(l, w));
    await fixture.seedAllFixtureEntities();

    const seedTables = extractSeedTables(fixture.dbFixture.db);
    const seedFiles = extractSeedFiles(fixture.filePublisher);

    const controlRoot = path.join(tmpRoot, 'control');
    const seedAuthCursor = fixture.dbFixture.recorder.cursor();
    const seedFileCursor = fixture.filePublisher.cursor();

    // Cut 1 Mutations (scale 16 cohort proof C1: includes int64/trigger effects, obs append, care weight, continuity)
    await fixture.applyFixtureMutations(16, 1, barrier);

    const c1TxRange = fixture.dbFixture.recorder.readRange({
      after: seedAuthCursor,
      through: fixture.dbFixture.recorder.cursor()
    });
    const c1PubRange = fixture.filePublisher.readRange({
      after: seedFileCursor,
      through: fixture.filePublisher.cursor()
    });

    const c1View = materializeLegacyControlView({
      seedTables,
      seedFiles,
      dbTransactions: c1TxRange,
      filePublications: c1PubRange,
      filePublisher: fixture.filePublisher,
      sourceAuthorityCursor: fixture.dbFixture.recorder.cursor(),
      sourceFileCursor: fixture.filePublisher.cursor(),
      controlRoot: path.join(controlRoot, 'cut-1'),
      componentCutBinding: { fixtureId: 'native-qualification-fixture', qualifying: true }
    });

    const c1Oracle = freezePilotControlSourceOracle({
      db: fixture.dbFixture.db,
      dbPath: fixture.dbFixture.dbPath,
      roots: fixture.roots,
      registry: fixture.registry,
      journalRoot: fixture.journalRoot,
      seal: c1View.seal
    });
    c1Oracle.materialize();
    c1View.oracleSnapshot = c1Oracle;
    c1View.cutOrdinal = 1;

    // Cut 2 Mutations (scale 16 cohort proof C2: int64/triggers, profile delete, obs EOF change, media addition)
    await fixture.applyFixtureMutations(16, 2, barrier);

    const c2TxRange = fixture.dbFixture.recorder.readRange({
      after: c1View.seal.authority,
      through: fixture.dbFixture.recorder.cursor()
    });
    const c2PubRange = fixture.filePublisher.readRange({
      after: seedFileCursor,
      through: fixture.filePublisher.cursor()
    });
    const c2PubDelta = c2PubRange.slice(c1PubRange.length);

    const c2View = materializeLegacyControlView({
      seedTables: null,
      seedFiles: [],
      dbTransactions: c2TxRange,
      filePublications: c2PubDelta,
      filePublisher: fixture.filePublisher,
      sourceAuthorityCursor: fixture.dbFixture.recorder.cursor(),
      sourceFileCursor: fixture.filePublisher.cursor(),
      controlRoot: path.join(controlRoot, 'cut-2'),
      componentCutBinding: { fixtureId: 'native-qualification-fixture', qualifying: true },
      previousControlView: c1View
    });

    const c2Oracle = freezePilotControlSourceOracle({
      db: fixture.dbFixture.db,
      dbPath: fixture.dbFixture.dbPath,
      roots: fixture.roots,
      registry: fixture.registry,
      journalRoot: fixture.journalRoot,
      seal: c2View.seal
    });
    c2Oracle.materialize();
    c2View.oracleSnapshot = c2Oracle;
    c2View.cutOrdinal = 2;

    const denyPaths = [
      fixture.dbFixture.dbPath,
      fixture.roots.N,
      fixture.roots.T,
      fixture.roots.R,
      fixture.journalRoot
    ];

    const result = await runPilotControlComparison({
      cuts: [c1View, c2View],
      toolsDir: TOOLS_DIR,
      outputRoot: path.join(tmpRoot, 'comparison-output'),
      denyPaths,
      parentBridge: {
        checkComponentCapability: () => true
      }
    });

    // Verify sanitized receipt properties
    expect(result.tablesChecked41).toBe(41);
    expect(result.typedBytesMatched).toBe(true);
    expect(result.legacyClassARootsMatched).toBe(true);
    expect(result.earlierCutVerifiedAfterLaterCut).toBe(true);
    expect(result.fullPointAdmission).toBe(false);
    expect(result.nativeBlocked).toBe(true);
    expect(result.registeredOriginIdentity.qualifying).toBe(false);
    expect(result.registeredOriginIdentity.componentProofVerified).toBe(false);
    expect(result.registeredOriginIdentity.admissionDisposition).toBe('NONQUALIFYING_COMPONENT');
    expect(result.registeredOriginIdentity.namespaceType).toBe('bwrap');
    expect(result.registeredOriginIdentity.simulated).toBe(false);

    expect(result.engine).toEqual(['restic', 'borg']);
    expect(result.exactIDs.restic.c1AppNativeId).toMatch(/^[0-9a-f]{64}$/);
    expect(result.exactIDs.restic.c2AppNativeId).toMatch(/^[0-9a-f]{64}$/);
    expect(result.exactIDs.borg.c1AppNativeId).toMatch(/^[0-9a-f]{64}$/);
    expect(result.exactIDs.borg.c2AppNativeId).toMatch(/^[0-9a-f]{64}$/);

    // Verify 6 dropped tables absence in reconstructed output
    const restoredC1Dir = path.join(tmpRoot, 'comparison-output', 'reconstructed', 'cut-1-restic');
    const restoredC2Dir = path.join(tmpRoot, 'comparison-output', 'reconstructed', 'cut-2-restic');
    const restoredC1AgainDir = path.join(tmpRoot, 'comparison-output', 'reconstructed', 'cut-1-again-restic');

    for (const dir of [restoredC1Dir, restoredC2Dir, restoredC1AgainDir]) {
      for (const dropped of DROPPED_TABLES) {
        expect(fs.existsSync(path.join(dir, 'sensor-authority', `${dropped}.jsonl`))).toBe(false);
      }
      for (const table of INCLUDED_TABLES) {
        expect(fs.existsSync(path.join(dir, 'sensor-authority', `${table}.jsonl`))).toBe(true);
      }
    }

    fixture.close();
  }, 120000);

  nativeEngineTest('2. Native Denial: missing required deny path fails closed', async () => {
    const fixtureRoot = path.join(tmpRoot, 'source-denial');
    const fixture = createMasterFixture({ root: fixtureRoot, scale: 8 });
    await fixture.seedAllFixtureEntities();

    const seedTables = extractSeedTables(fixture.dbFixture.db);
    const seedFiles = extractSeedFiles(fixture.filePublisher);

    const c1View = materializeLegacyControlView({
      seedTables,
      seedFiles,
      dbTransactions: [],
      filePublications: [],
      sourceAuthorityCursor: fixture.dbFixture.recorder.cursor(),
      sourceFileCursor: fixture.filePublisher.cursor(),
      controlRoot: path.join(tmpRoot, 'control-denial'),
      componentCutBinding: { fixtureId: 'native-denial-fixture', qualifying: true }
    });

    const c1Oracle = freezePilotControlSourceOracle({
      db: fixture.dbFixture.db,
      dbPath: fixture.dbFixture.dbPath,
      roots: fixture.roots,
      registry: fixture.registry,
      journalRoot: fixture.journalRoot,
      seal: c1View.seal
    });
    c1Oracle.materialize();
    c1View.oracleSnapshot = c1Oracle;
    c1View.cutOrdinal = 1;

    // Deny paths missing journalRoot
    const incompleteDenyPaths = [
      fixture.dbFixture.dbPath,
      fixture.roots.N,
      fixture.roots.T,
      fixture.roots.R
      // journalRoot intentionally omitted!
    ];

    await expect(runPilotControlComparison({
      cuts: [c1View, c1View],
      toolsDir: TOOLS_DIR,
      outputRoot: path.join(tmpRoot, 'denial-output'),
      denyPaths: incompleteDenyPaths,
      parentBridge: {
        checkComponentCapability: () => true
      }
    })).rejects.toThrow(/DENIAL_PATHS_INCOMPLETE/);

    fixture.close();
  }, 60000);

  nativeEngineTest('3. Native Pre-extraction: invalid archive ID rejected before extraction', async () => {
    const validPub = makeControlPublicationRecord({
      seal: {
        format: 'bw-c20-generated-seal',
        version: 1,
        seal_id: 'test-seal',
        parent_publication_sha256: '0'.repeat(64),
        cutoff_utc: new Date().toISOString(),
        fixture_id: 'fix',
        root_incarnations: { N: 'n', T: 't', R: 'r', A: 'a' },
        epoch_sha256: 'e'.repeat(64),
        authority: { sequence: '1', digest: '1'.repeat(64), incarnation: 'a', schemaDigest: 's', specDigest: 'sp' },
        files: { sequence: '1', digest: '2'.repeat(64), rootIncarnations: { N: 'n', T: 't', R: 'r' } },
        registry_version: 1,
        dependency_index_sha256: 'd'.repeat(64),
        missing_evidence: [],
        resolved_inventory: [],
        dependency_index: [],
        sha256: 'f'.repeat(64)
      },
      manifest: {
        format: 'bw-c20-capture-manifest',
        version: 1,
        seal_sha256: 'f'.repeat(64),
        parent_publication_sha256: '0'.repeat(64),
        authority: { sequence: '1', digest: '1'.repeat(64), incarnation: 'a', schemaDigest: 's', specDigest: 'sp' },
        files: { sequence: '1', digest: '2'.repeat(64), rootIncarnations: { N: 'n', T: 't', R: 'r' } },
        seed_tables: [],
        db_shards: [],
        file_shards: [],
        app_payloads: [],
        media_payloads: [],
        sha256: 'a'.repeat(64)
      },
      cutOrdinal: 1,
      engineReceipts: [{
        engine: 'restic',
        receipt_status: 'VERIFIED_NATIVE',
        app: { native_id: '1'.repeat(64), snapshot_tag: 'tag-1' },
        media: { native_id: '2'.repeat(64), snapshot_tag: 'tag-1' },
        readback_sha256: '3'.repeat(64)
      }]
    });

    const probe = path.join(tmpRoot, 'probe.txt');
    fs.writeFileSync(probe, 'probe');

    await expect(runChildReconstruction({
      publicationRecord: validPub,
      freshTarget: path.join(tmpRoot, 'target-corrupt-id'),
      denyPaths: [probe],
      engineDetails: {
        engineName: 'restic',
        appNativeId: 'invalid-non-hex-id',
        mediaNativeId: '2'.repeat(64)
      }
    })).rejects.toThrow(/Native archive IDs must be 64-hex strings/);
  });

  nativeEngineTest('4. Native Preflight: missing bwrap fails closed with BWRAP_UNAVAILABLE', async () => {
    let isolatedRunPilot;
    let spawnSyncMock;
    try {
      jest.isolateModules(() => {
        const actualChildProcess = jest.requireActual('child_process');
        spawnSyncMock = jest.fn((cmd, args, opts) => {
          if (cmd === 'bwrap') {
            return { status: 1, stdout: '', stderr: 'bwrap: not found' };
          }
          return actualChildProcess.spawnSync(cmd, args, opts);
        });
        jest.doMock('child_process', () => ({
          ...actualChildProcess,
          spawnSync: spawnSyncMock
        }));
        isolatedRunPilot = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-runner').runPilotControlComparison;
      });

      const probe = path.join(tmpRoot, 'probe-bwrap.txt');
      fs.writeFileSync(probe, 'probe');

      await expect(isolatedRunPilot({
        cuts: [{}, {}],
        toolsDir: TOOLS_DIR,
        outputRoot: path.join(tmpRoot, 'bwrap-fail-output'),
        denyPaths: [probe],
        simulated: false
      })).rejects.toMatchObject({
        name: 'IntegrationContractError',
        code: 'BWRAP_UNAVAILABLE'
      });

      expect(spawnSyncMock).toHaveBeenCalled();
    } finally {
      jest.dontMock('child_process');
    }
  });
});
