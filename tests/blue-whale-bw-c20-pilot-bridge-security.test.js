'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCoupledCostFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const { captureTrustedSeed } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
const { stageComponentDelta } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-stage');
const { verifyComponentDelta } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const { bridgeSeedToControl, bridgeCutDeltaToControl, normalizeDbCursor } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-bridge');

describe('Component/control bridge provenance and exact ranges', () => {
  let root, fixture, dbContext, fileContext, seed;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-bridge-security-'));
    fixture = createCoupledCostFixture({ scratchRoot: path.join(root, 'source'), scale: 4 });
    const epoch = fixture.ledger.cursor().epoch;
    dbContext = mintPilotDbContext({ ledger: fixture.ledger, dbPath: fixture.dbPath, epoch, registry: fixture.cohort.registry });
    fileContext = mintPilotFileContext({ cohort: fixture.cohort, roots: fixture.roots, registry: fixture.cohort.registry,
      journalRoot: fixture.journalRoot, incarnations: fixture.cohort.cursor().rootIncarnations });
  });
  afterEach(() => { fixture.close(); fs.rmSync(root, { recursive: true }); });

  function capture() {
    const seedRoot = path.join(root, 'seed');
    fs.mkdirSync(seedRoot, { mode: 0o700 });
    seed = captureTrustedSeed({ db: fixture.db, dbContext, fileContext,
      source: { dbLedger: fixture.ledger, fileCohort: fixture.cohort }, stagingRoot: seedRoot });
    return bridgeSeedToControl(seed);
  }

  function cut() {
    const stagingRoot = path.join(root, 'cut');
    const candidate = stageComponentDelta({ dbContext, fileContext,
      source: { dbLedger: fixture.ledger, fileCohort: fixture.cohort }, verifiedSeed: seed.seedRef, ownedStagingRoot: stagingRoot });
    return { candidate, verifiedCut: verifyComponentDelta({ candidate, stagingRoot }) };
  }

  test('mutable seed data cannot diverge from its captured digest and caller refs cannot replace its capability', () => {
    capture();
    const fake = { ...seed.seedRef };
    expect(() => bridgeSeedToControl({ ...seed, seedRef: fake })).toThrow('capability');
    seed.seedData.tables[0].rowCount += 1;
    expect(() => bridgeSeedToControl(seed)).toThrow('commitment');
  });

  test('initial EOF projection is preserved and bridging never writes source T', () => {
    const obs = path.join(fixture.roots.N, 'forest-1/observations/2026-10-01-observations.jsonl');
    fs.writeFileSync(obs, '{"resident_sighted":true,"resident_notes":"candidate"}\n{"resident_notes":"retained EOF"}');
    const beforeT = fs.readdirSync(fixture.roots.T);
    const bridged = capture();
    const projected = seed.seedData.projections.find(f => f.category === 'observations');
    const file = bridged.seedFiles.find(f => f.category === 'observations');
    expect(file.projection).toEqual(projected.projection);
    expect(file.bytes).toEqual(Buffer.from(projected.bytes, 'base64'));
    expect(file.eofBytes).toEqual(Buffer.from(projected.projection.eofBytes, 'base64'));
    expect(bridged.seedFiles.some(f => f.root === 'T')).toBe(false);
    expect(fs.readdirSync(fixture.roots.T)).toEqual(beforeT);
    expect(() => normalizeDbCursor({})).toThrow();
  });

  test('C1 capability cannot label C2 live state and rejects before range reads', async () => {
    const bridged = capture();
    await fixture.applyWorkload(1);
    const { candidate, verifiedCut } = cut();
    await fixture.applyWorkload(2);
    expect(() => bridgeCutDeltaToControl({ candidate, verifiedCut,
      source: { dbLedger: fixture.ledger, fileCohort: fixture.cohort },
      seedTables: bridged.seedTables, seedFiles: bridged.seedFiles, controlRoot: path.join(root, 'control') })).toThrow('cursor');
    expect(fs.existsSync(path.join(root, 'control'))).toBe(false);
  });

  test.each([
    ['category', 'profile'], ['incarnation', 'another-incarnation'], ['rawSize', '999'],
    ['completedLfOffset', '999'], ['supersedesEof', 'a'.repeat(64)],
    ['continuity_encoding', { indent: 4, newline: true }], ['mtimeMs', 99], ['ownerTerrarium', 'other']
  ])('metadata-only mutation of %s cannot change captured conversion inputs', (field, value) => {
    const bridged = capture();
    const { candidate, verifiedCut } = cut();
    bridged.seedFiles[0][field] = value;
    const controlRoot = path.join(root, 'metadata-mutated-control');
    expect(() => bridgeCutDeltaToControl({ candidate, verifiedCut,
      source: { dbLedger: fixture.ledger, fileCohort: fixture.cohort },
      seedTables: bridged.seedTables, seedFiles: bridged.seedFiles, controlRoot })).toThrow('immutable captured content');
    expect(fs.existsSync(controlRoot)).toBe(false);
  });

});
