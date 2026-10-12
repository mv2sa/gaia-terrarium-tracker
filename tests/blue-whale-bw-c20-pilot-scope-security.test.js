'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPilotDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { mintPilotDbContext, mintPilotFileContext, extractTerrariumId } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const { captureTrustedSeed } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
const { stageComponentDelta } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-stage');

describe('Research contexts and seeds bind the actual scope', () => {
  let root, database, files;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-scope-security-'));
    database = createPilotDbFixture({ scratchRoot: path.join(root, 'db'), terrariumId: 'forest-1', scale: 4 });
    files = createPilotFileFixture({ root: path.join(root, 'files'), terrariumId: 'forest-1', historyRows: 2 });
  });
  afterEach(() => { database.close(); files.cleanup(); fs.rmSync(root, { recursive: true }); });

  function contexts() {
    return {
      dbContext: mintPilotDbContext({ ledger: database.ledger, dbPath: database.dbPath, epoch: database.epoch, registry: database.registry }),
      fileContext: mintPilotFileContext({ cohort: files.cohort, roots: files.roots, registry: files.registry,
        journalRoot: files.journalRoot, incarnations: files.incarnations })
    };
  }

  test('caller registry cannot relabel an enrolled cohort or database', () => {
    expect(() => mintPilotFileContext({ cohort: files.cohort, roots: files.roots, registry: { terrariumId: 'other' },
      journalRoot: files.journalRoot, incarnations: files.incarnations })).toThrow('scope');
    expect(() => mintPilotDbContext({ ledger: database.ledger, dbPath: database.dbPath, epoch: database.epoch,
      registry: { terrariumId: 'other' } })).toThrow('scope');
    expect(() => extractTerrariumId({ terrariums: [{ id: 'forest-1' }, { id: 'other' }] })).toThrow();
  });

  test('old seed cannot be reused after the database is recreated at the identical path', () => {
    const oldContexts = contexts();
    const seedRoot = path.join(root, 'old-seed');
    fs.mkdirSync(seedRoot, { mode: 0o700 });
    const oldEpoch = database.epoch;
    const { seedRef } = captureTrustedSeed({ db: database.db, ...oldContexts,
      source: { dbLedger: database.ledger, fileCohort: files.cohort }, stagingRoot: seedRoot });
    database.close();
    fs.rmSync(path.join(root, 'db'), { recursive: true });
    database = createPilotDbFixture({ scratchRoot: path.join(root, 'db'), terrariumId: 'forest-1', scale: 4 });
    expect(database.epoch).not.toBe(oldEpoch);
    const newContexts = contexts();
    expect(() => stageComponentDelta({ ...newContexts, source: { dbLedger: database.ledger, fileCohort: files.cohort },
      verifiedSeed: seedRef, ownedStagingRoot: path.join(root, 'new-cut') })).toThrow(/scope|pairing/);
  });
});
