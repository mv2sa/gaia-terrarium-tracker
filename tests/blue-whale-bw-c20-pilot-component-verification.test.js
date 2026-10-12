'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  createPilotFileFixture
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const {
  createPilotDbFixture,
  BASE_ROWID
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const {
  mintPilotDbContext,
  mintPilotFileContext
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const {
  stageComponentDelta: stageComponentDeltaImplementation
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-stage');
const {
  verifyComponentDelta,
  loadVerifiedComponentBase,
  isVerifiedCut
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const {
  computeCutSha256,
  computeFramedCutSha256
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-cut');
const {
  canonicalJson
} = require('../tools/blue-whale/bw-c20-durable-admission/db-projection');
const {
  captureTrustedSeed,
  validateTrustedSeedDescriptor,
  isTrustedSeed
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
const { INCLUDED_TABLES } = require('../lib/sensor-authority-dla/source-spec');

function rehashCandidateWithFragment(candidate, role, fragPath, tamperedData) {
  const tamperedBytes = Buffer.from(canonicalJson(tamperedData) + '\n', 'utf8');
  fs.writeFileSync(fragPath, tamperedBytes);
  const tamperedSha = crypto.createHash('sha256').update(tamperedBytes).digest('hex');
  const isAuth = role === 'authority_fragment';
  const targetSection = isAuth ? 'authority' : 'files';
  const fragRef = { ...candidate[targetSection].fragment, size: tamperedBytes.length, sha256: tamperedSha };
  const tamperedNewObjects = candidate.new_objects.map(o => o.role === role ? { ...o, size: tamperedBytes.length, sha256: tamperedSha } : o);
  const tamperedNoSha = {
    ...candidate,
    [targetSection]: {
      ...candidate[targetSection],
      fragment: fragRef
    },
    new_objects: tamperedNewObjects
  };
  delete tamperedNoSha.sha256;
  return { ...tamperedNoSha, sha256: computeCutSha256(tamperedNoSha) };
}

function makeSampleBaseCutRecord(descSha, descSize) {
  return {
    format: 'bw-c20-component-cut-candidate',
    version: 1,
    algorithm: 'framed-sha256-lineage-candidate-v1',
    ordinal: '0',
    scope_sha256: '1'.repeat(64),
    basis_sha256: '2'.repeat(64),
    seed: { rel_path: 'seed.json', size: 100, sha256: '3'.repeat(64), role: 'seed_descriptor' },
    parent: null,
    authority: { after: { sequence: '0', digest: '0'.repeat(64) }, through: { sequence: '0', digest: '0'.repeat(64) }, fragment: null },
    files: { after: { sequence: '0', digest: '0'.repeat(64) }, through: { sequence: '0', digest: '0'.repeat(64) }, fragment: null },
    new_objects: [{ rel_path: 'desc.json', size: descSize, sha256: descSha, role: 'descriptor' }],
    validation_scope: { commitment_meaning: 'lineage-only', ancestor_payload_scrub: 'not-performed', predecessor_checks: 'legacy-control' }
  };
}

function buildStagedBaseFixture(metaDir, receiptSha = null) {
  const descPath = path.join(metaDir, 'desc.json');
  const descBuf = Buffer.from('{"format":"bw-c20-component-descriptor"}\n', 'utf8');
  fs.writeFileSync(descPath, descBuf, { mode: 0o600 });
  const descSha = crypto.createHash('sha256').update(descBuf).digest('hex');

  const baseCutRecordNoSha = makeSampleBaseCutRecord(descSha, descBuf.length);
  const baseCutSha = computeCutSha256(baseCutRecordNoSha);
  const effectiveReceiptSha = receiptSha || 'a'.repeat(64);
  const baseRecord = {
    ...baseCutRecordNoSha,
    sha256: baseCutSha,
    descriptor: { rel_path: 'desc.json', size: descBuf.length, sha256: descSha, role: 'descriptor' },
    verification_receipt_sha256: effectiveReceiptSha
  };
  fs.writeFileSync(path.join(metaDir, 'base-cut.json'), canonicalJson(baseRecord), { mode: 0o600 });
  return { baseCutSha, receiptSha: effectiveReceiptSha };
}

function rehashCandidate(candidate, overrides = {}) {
  const { sha256: _, ...base } = candidate;
  const noSha = { ...base, ...overrides };
  return { ...noSha, sha256: computeCutSha256(noSha) };
}

describe('BW-C20 Pilot Component Delta Staging and Lineage Verification', () => {
  let tmpDir;
  let dbFixture;
  let fileFixture;
  let dbContext;
  let fileContext;
  let stagingDir;
  let initialSeed;

  function stageComponentDelta(options) {
    return stageComponentDeltaImplementation({ verifiedSeed: options.dbContext === dbContext ? initialSeed : null, ...options });
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pilot-verify-test-'));
    fs.chmodSync(tmpDir, 0o700);

    dbFixture = createPilotDbFixture({
      scratchRoot: path.join(tmpDir, 'db'),
      scale: 8,
      terrariumId: 'forest-1'
    });

    fileFixture = createPilotFileFixture({
      root: path.join(tmpDir, 'files'),
      terrariumId: 'forest-1',
      historyRows: 5
    });

    dbContext = mintPilotDbContext({
      ledger: dbFixture.ledger,
      dbPath: dbFixture.dbPath,
      epoch: dbFixture.epoch,
      registry: dbFixture.registry
    });

    fileContext = mintPilotFileContext({
      cohort: fileFixture.cohort,
      roots: fileFixture.roots,
      registry: fileFixture.registry,
      journalRoot: fileFixture.journalRoot,
      incarnations: fileFixture.incarnations
    });

    stagingDir = path.join(tmpDir, 'staging');
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    const seedRoot = path.join(tmpDir, 'captured-seed');
    fs.mkdirSync(seedRoot, { mode: 0o700 });
    initialSeed = captureTrustedSeed({ db: dbFixture.db, dbContext, fileContext,
      source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort }, stagingRoot: seedRoot }).seedRef;
  });

  afterEach(() => {
    if (dbFixture) dbFixture.close();
    if (fileFixture) fileFixture.cleanup();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('1. Active, Idle Cuts & Multi-Cut Lineage with Real FILE EOF Patch', () => {
    test('executes two active changed cuts and one idle cut with genuine FILE EOF patch', async () => {
      // CUT 1: DB activity (delta 1) + FILE observation append with real EOF patch
      dbFixture.applyDelta(1);
      const obsRes = await fileFixture.cohort.appendObservation({
        transactionId: 'tx-obs-1',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T12:00:00.000Z',
          resident_sighted: true,
          resident_notes: 'Active delta observation entry'
        }
      });
      expect(obsRes.status).toBe('COMMITTED');

      const stagingCut1 = path.join(stagingDir, 'cut1');
      const candidate1 = stageComponentDelta({
        dbContext,
        fileContext,
        source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort },
        parentVerifiedCut: null,
        ownedStagingRoot: stagingCut1
      });

      expect(candidate1.ordinal).toBe('1');
      expect(candidate1.authority.fragment).toBeDefined();
      expect(candidate1.files.fragment).toBeDefined();
      expect(candidate1.seed).toBeDefined();
      // Cut 1 contains seed descriptor, descriptor, authority fragment, file fragment
      expect(candidate1.new_objects.length).toBe(4);

      const verified1 = verifyComponentDelta({
        candidate: candidate1,
        parentVerifiedCut: null,
        stagingRoot: stagingCut1
      });
      expect(isVerifiedCut(verified1)).toBe(true);
      expect(verified1.ordinal).toBe('1');
      expect(verified1.sha256).toBe(candidate1.sha256);

      // CUT 2: DB activity (delta 2) + FILE profile deletion; inherits SAME seed from Cut 1
      dbFixture.applyDelta(2);
      const profFile = path.join(fileFixture.roots.R, 'forest-1', `${fileFixture.residentArchived}.json`);
      const initialProfDoc = JSON.parse(fs.readFileSync(profFile, 'utf8'));
      const profRes = await fileFixture.cohort.deleteProfile({
        transactionId: 'tx-prof-del-1',
        terrariumId: 'forest-1',
        residentId: fileFixture.residentArchived,
        contextEpoch: fileFixture.registry.contexts['forest-1'],
        expectedRevision: initialProfDoc.revision
      });
      expect(profRes.status).toBe('COMMITTED');

      const stagingCut2 = path.join(stagingDir, 'cut2');
      const candidate2 = stageComponentDelta({
        dbContext,
        fileContext,
        source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort },
        parentVerifiedCut: verified1,
        ownedStagingRoot: stagingCut2
      });

      expect(candidate2.ordinal).toBe('2');
      expect(candidate2.parent.cut_sha256).toBe(verified1.sha256);
      expect(candidate2.parent.descriptor).toEqual(verified1.descriptor);
      expect(candidate2.seed.sha256).toBe(verified1.seed.sha256);
      // Cut 2 does NOT re-stage seed descriptor (inherited!)
      expect(candidate2.new_objects.some(o => o.role === 'seed_descriptor')).toBe(false);

      const verified2 = verifyComponentDelta({
        candidate: candidate2,
        parentVerifiedCut: verified1,
        stagingRoot: stagingCut2
      });
      expect(isVerifiedCut(verified2)).toBe(true);
      expect(verified2.ordinal).toBe('2');

      // CUT 3: Idle cut (no mutations applied, same cursors)
      const stagingCut3 = path.join(stagingDir, 'cut3');
      const candidate3 = stageComponentDelta({
        dbContext,
        fileContext,
        source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort },
        parentVerifiedCut: verified2,
        ownedStagingRoot: stagingCut3
      });

      expect(candidate3.ordinal).toBe('3');
      expect(candidate3.authority.fragment).toBeNull();
      expect(candidate3.files.fragment).toBeNull();
      // Idle cut new_objects contains ONLY descriptor
      expect(candidate3.new_objects.length).toBe(1);
      expect(candidate3.new_objects[0].role).toBe('descriptor');

      const verified3 = verifyComponentDelta({
        candidate: candidate3,
        parentVerifiedCut: verified2,
        stagingRoot: stagingCut3
      });
      expect(isVerifiedCut(verified3)).toBe(true);
      expect(verified3.ordinal).toBe('3');

      // Earlier cut preservation: Cut 1 remains verifiable
      const recheckedCut1 = verifyComponentDelta({
        candidate: candidate1,
        parentVerifiedCut: null,
        stagingRoot: stagingCut1
      });
      expect(recheckedCut1.sha256).toBe(verified1.sha256);
    });

    test('declares routine lineage-only validation scope and reports unread ancestor bitrot limitation', async () => {
      dbFixture.applyDelta(1);
      const stagingCut1 = path.join(stagingDir, 'c1');
      const c1 = stageComponentDelta({
        dbContext,
        fileContext,
        source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort },
        parentVerifiedCut: null,
        ownedStagingRoot: stagingCut1
      });
      const v1 = verifyComponentDelta({ candidate: c1, stagingRoot: stagingCut1 });

      expect(v1.validationScope).toEqual({
        commitment_meaning: 'lineage-only',
        ancestor_payload_scrub: 'not-performed',
        predecessor_checks: 'legacy-control'
      });

      // Bitrot ancestor Cut 1 file on disk after verification
      const authFragObj = c1.new_objects.find(o => o.role === 'authority_fragment');
      fs.writeFileSync(path.join(stagingCut1, authFragObj.rel_path), 'bitrotted-bytes\n');

      // Successor Cut 2 does NOT re-read ancestor payloads routine
      dbFixture.applyDelta(2);
      const stagingCut2 = path.join(stagingDir, 'c2');
      const c2 = stageComponentDelta({
        dbContext,
        fileContext,
        source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort },
        parentVerifiedCut: v1,
        ownedStagingRoot: stagingCut2
      });

      // Routine Cut 2 verification succeeds because ancestor payload scrub is not-performed
      const v2 = verifyComponentDelta({ candidate: c2, parentVerifiedCut: v1, stagingRoot: stagingCut2 });
      expect(v2.ordinal).toBe('2');
    });
  });

  describe('2. Trusted Seed Capability (41 Tables, Int64 Rowids, Arbitrary Terrarium)', () => {
    test('public validation never grants captured source provenance to a caller reference', () => {
      const seedRoot = path.join(stagingDir, 'pure-validation');
      fs.mkdirSync(seedRoot, { mode: 0o700 });
      const { seedRef, seedData } = captureTrustedSeed({ db: dbFixture.db, dbContext, fileContext,
        source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort }, stagingRoot: seedRoot });
      const callerRef = { ...seedRef };
      expect(validateTrustedSeedDescriptor(seedData, callerRef)).toBe(true);
      expect(isTrustedSeed(callerRef)).toBe(false);
      expect(isTrustedSeed(seedRef)).toBe(true);
      const profile = seedData.projections.find(file => file.category === 'profile');
      expect(JSON.parse(Buffer.from(profile.bytes, 'base64').toString('utf8')).resident_id).toBe(fileFixture.residentArchived);
      expect(seedData.projections.some(file => file.category === 'observations' && file.projection.from === '0')).toBe(true);
    });

    test('capturing current committed rows as a zero-tip seed fails without leaving a read transaction', () => {
      dbFixture.applyDelta(1);
      expect(() => captureTrustedSeed({ db: dbFixture.db, dbContext, fileContext,
        source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort },
        stagingRoot: path.join(stagingDir, 'late-seed') })).toThrow(/precede database writers/);
      expect(dbFixture.db.inTransaction).toBe(false);
    });

    test('captures trusted seed covering all 41 positive typed table objects and int64 rowids', () => {
      const seedStaging = path.join(stagingDir, 'seed-test');
      fs.mkdirSync(seedStaging, { recursive: true, mode: 0o700 });

      const { seedRef, seedData } = captureTrustedSeed({
        db: dbFixture.db,
        dbContext,
        fileContext,
        stagingRoot: seedStaging
        , source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort }
      });

      expect(isTrustedSeed(seedRef)).toBe(true);
      expect(seedData.tableCount).toBe(41);
      expect(seedData.tables.length).toBe(41);

      // Verify all 41 INCLUDED_TABLES are present
      const names = seedData.tables.map(t => t.name).sort();
      expect(names).toEqual([...INCLUDED_TABLES].sort());

      // Verify typed int64 rowids in sensor_events
      const eventsTable = seedData.tables.find(t => t.name === 'sensor_events');
      expect(eventsTable).toBeDefined();
      expect(eventsTable.rowCount).toBeGreaterThan(0);
      for (const row of eventsTable.rows) {
        // rowid is col 0
        const rowidCell = row[0];
        expect(rowidCell[0]).toBe('I');
        expect(typeof rowidCell[1]).toBe('string');
        const bi = BigInt(rowidCell[1]);
        expect(bi).toBeGreaterThanOrEqual(BASE_ROWID);
      }
    });

    test('rejects seed descriptor if any of the 41 tables is missing or duplicate', () => {
      const seedStaging = path.join(stagingDir, 'seed-missing-test');
      fs.mkdirSync(seedStaging, { recursive: true, mode: 0o700 });

      const { seedData } = captureTrustedSeed({
        db: dbFixture.db,
        dbContext,
        fileContext,
        stagingRoot: seedStaging
        , source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort }
      });

      // Missing table (pop one)
      const missingTables = seedData.tables.slice(0, 40);
      expect(() => {
        validateTrustedSeedDescriptor({ ...seedData, tables: missingTables });
      }).toThrow(/Seed must contain exactly 41 table objects/);

      // Duplicate table
      const duplicateTables = [...seedData.tables.slice(0, 40), seedData.tables[0]];
      expect(() => {
        validateTrustedSeedDescriptor({ ...seedData, tables: duplicateTables });
      }).toThrow(/Duplicate table in seed descriptor/);
    });

    test('supports arbitrary registered terrarium without forest-1 fallback', () => {
      const customDbFixture = createPilotDbFixture({
        scratchRoot: path.join(tmpDir, 'db-desert'),
        scale: 8,
        terrariumId: 'desert-custom-99'
      });
      const customFileFixture = createPilotFileFixture({
        root: path.join(tmpDir, 'files-desert'),
        terrariumId: 'desert-custom-99',
        historyRows: 3
      });

      try {
        const customDbContext = mintPilotDbContext({
          ledger: customDbFixture.ledger,
          dbPath: customDbFixture.dbPath,
          epoch: customDbFixture.epoch,
          registry: customDbFixture.registry
        });
        const customFileContext = mintPilotFileContext({
          cohort: customFileFixture.cohort,
          roots: customFileFixture.roots,
          registry: customFileFixture.registry,
          journalRoot: customFileFixture.journalRoot,
          incarnations: customFileFixture.incarnations
        });

        const stagingDesert = path.join(stagingDir, 'staging-desert');
        const candidate = stageComponentDelta({
          dbContext: customDbContext,
          fileContext: customFileContext,
          source: { dbLedger: customDbFixture.ledger, fileCohort: customFileFixture.cohort },
          parentVerifiedCut: null,
          ownedStagingRoot: stagingDesert
        });

        expect(candidate.ordinal).toBe('1');
        const verified = verifyComponentDelta({ candidate, stagingRoot: stagingDesert });
        expect(isVerifiedCut(verified)).toBe(true);
      } finally {
        customDbFixture.close();
        customFileFixture.cleanup();
      }
    });
  });

  describe('3. Content Readback & Semantic Rejection (Unknown Refs, Historical Tables, Broken Chains)', () => {
    function stageSampleCut(dirName) {
      dbFixture.applyDelta(1);
      const targetDir = path.join(stagingDir, dirName);
      const candidate = stageComponentDelta({
        dbContext,
        fileContext,
        source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort },
        parentVerifiedCut: null,
        ownedStagingRoot: targetDir
      });
      return { candidate, targetDir };
    }

    test('rejects candidate if authority fragment contains unknown table even after coherent cut SHA rehash', () => {
      const { candidate, targetDir: stagingCut } = stageSampleCut('rehash-unknown-table');

      const fragObj = candidate.new_objects.find(o => o.role === 'authority_fragment');
      const fragPath = path.join(stagingCut, fragObj.rel_path);
      const fragData = JSON.parse(fs.readFileSync(fragPath, 'utf8'));
      fragData.transactions[0].changes.push({
        table: 'unknown_alien_table',
        key: { id: '1' },
        cells: null
      });

      const tamperedCandidate = rehashCandidateWithFragment(candidate, 'authority_fragment', fragPath, fragData);
      expect(() => {
        verifyComponentDelta({ candidate: tamperedCandidate, stagingRoot: stagingCut });
      }).toThrow(/Invalid table in transaction changes: unknown_alien_table/);
    });

    test('rejects candidate if authority fragment mutates historical migration table', () => {
      const { candidate, targetDir: stagingCut } = stageSampleCut('rehash-hist-table');

      const fragObj = candidate.new_objects.find(o => o.role === 'authority_fragment');
      const fragPath = path.join(stagingCut, fragObj.rel_path);
      const fragData = JSON.parse(fs.readFileSync(fragPath, 'utf8'));
      fragData.transactions[0].changes.push({
        table: 'sensor_migration_v01',
        key: { migration_id: '1' },
        cells: null
      });

      const tamperedCandidate = rehashCandidateWithFragment(candidate, 'authority_fragment', fragPath, fragData);
      expect(() => {
        verifyComponentDelta({ candidate: tamperedCandidate, stagingRoot: stagingCut });
      }).toThrow(/Forbidden historical migration table delta mutation/);
    });

    test('rejects candidate if authority fragment contains malformed int64 PK even after coherent cut SHA rehash', () => {
      const { candidate, targetDir: stagingCut } = stageSampleCut('rehash-bad-int64');

      const fragObj = candidate.new_objects.find(o => o.role === 'authority_fragment');
      const fragPath = path.join(stagingCut, fragObj.rel_path);
      const fragData = JSON.parse(fs.readFileSync(fragPath, 'utf8'));
      fragData.transactions[0].changes.push({
        table: 'sensor_events',
        key: { rowid: '-0' },
        cells: null
      });

      const tamperedCandidate = rehashCandidateWithFragment(candidate, 'authority_fragment', fragPath, fragData);
      expect(() => {
        verifyComponentDelta({ candidate: tamperedCandidate, stagingRoot: stagingCut });
      }).toThrow(/Invalid int64 PK string/);
    });

    test('rejects candidate if authority transaction chain digest is broken', () => {
      const { candidate, targetDir: stagingCut } = stageSampleCut('broken-chain-test');

      const fragObj = candidate.new_objects.find(o => o.role === 'authority_fragment');
      const fragPath = path.join(stagingCut, fragObj.rel_path);
      const fragData = JSON.parse(fs.readFileSync(fragPath, 'utf8'));
      fragData.transactions[0].parentDigest = 'f'.repeat(64);

      const tamperedCandidate = rehashCandidateWithFragment(candidate, 'authority_fragment', fragPath, fragData);
      expect(() => {
        verifyComponentDelta({ candidate: tamperedCandidate, stagingRoot: stagingCut });
      }).toThrow(/(?:Transaction digest mismatch|Authority transaction chain broken)/);
    });

    test('rejects candidate if file fragment contains invalid EOF patch even after coherent cut SHA rehash', async () => {
      dbFixture.applyDelta(1);
      await fileFixture.cohort.appendObservation({
        transactionId: 'tx-obs-eof-tamper',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T13:00:00.000Z', resident_sighted: true, resident_notes: 'Tamper EOF' }
      });
      const stagingCut = path.join(stagingDir, 'rehash-eof-tamper');
      const candidate = stageComponentDelta({
        dbContext,
        fileContext,
        source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort },
        parentVerifiedCut: null,
        ownedStagingRoot: stagingCut
      });

      const fragObj = candidate.new_objects.find(o => o.role === 'file_fragment');
      const fragPath = path.join(stagingCut, fragObj.rel_path);
      const fragData = JSON.parse(fs.readFileSync(fragPath, 'utf8'));
      fragData.publications[0].projectedOperation.eofHash = 'f'.repeat(64);

      const tamperedCandidate = rehashCandidateWithFragment(candidate, 'file_fragment', fragPath, fragData);
      expect(() => {
        verifyComponentDelta({ candidate: tamperedCandidate, stagingRoot: stagingCut });
      }).toThrow(/(?:Projected EOF operation or retained bytes mismatch|Publication digest mismatch)/);
    });
  });

  describe('4. Parent Linkage, Basis Stability & Tampered Provenance Rejections', () => {
    function stageParentAndSuccessor(subdir1, subdir2) {
      dbFixture.applyDelta(1);
      const root1 = path.join(stagingDir, subdir1);
      const c1 = stageComponentDelta({
        dbContext,
        fileContext,
        source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort },
        parentVerifiedCut: null,
        ownedStagingRoot: root1
      });
      const v1 = verifyComponentDelta({ candidate: c1, stagingRoot: root1 });

      dbFixture.applyDelta(2);
      const root2 = path.join(stagingDir, subdir2);
      const c2 = stageComponentDelta({
        dbContext,
        fileContext,
        source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort },
        parentVerifiedCut: v1,
        ownedStagingRoot: root2
      });
      return { c1, v1, c2, root2 };
    }

    test('rejects candidate if parent descriptor or verification receipt does not match', () => {
      const { v1, c2, root2 } = stageParentAndSuccessor('parent-test-1', 'parent-test-2');

      const tampered1 = rehashCandidate(c2, {
        parent: { ...c2.parent, verification_receipt_sha256: 'e'.repeat(64) }
      });
      expect(() => {
        verifyComponentDelta({ candidate: tampered1, parentVerifiedCut: v1, stagingRoot: root2 });
      }).toThrow(/Candidate parent verification receipt mismatch/);

      const tampered2 = rehashCandidate(c2, {
        parent: { ...c2.parent, descriptor: { ...c2.parent.descriptor, sha256: 'd'.repeat(64) } }
      });
      expect(() => {
        verifyComponentDelta({ candidate: tampered2, parentVerifiedCut: v1, stagingRoot: root2 });
      }).toThrow(/Candidate parent descriptor mismatch/);
    });

    test('rejects candidate if authority.after does not match parent authority.through', () => {
      const { v1, c2, root2 } = stageParentAndSuccessor('cursor-test-1', 'cursor-test-2');

      const tampered = rehashCandidate(c2, {
        authority: { ...c2.authority, after: { ...c2.authority.after, sequence: '99' } }
      });
      expect(() => {
        verifyComponentDelta({ candidate: tampered, parentVerifiedCut: v1, stagingRoot: root2 });
      }).toThrow(/Candidate authority\.after does not match parent authority\.through/);
    });
  });

  describe('5. Verification Immutability & Staging Directory Security', () => {
    function stageStandardCut(dir = stagingDir) {
      dbFixture.applyDelta(1);
      return stageComponentDelta({
        dbContext,
        fileContext,
        source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort },
        parentVerifiedCut: null,
        ownedStagingRoot: dir
      });
    }

    test('mutating candidate object after verification does not mutate verified token or provenance', () => {
      const candidate = stageStandardCut(stagingDir);

      // Clone candidate into a mutable object to simulate caller modifying their object after verification
      const mutableCandidate = JSON.parse(JSON.stringify(candidate));
      expect(() => verifyComponentDelta({ candidate: mutableCandidate, stagingRoot: stagingDir })).toThrow('source capture provenance');
      const verified = verifyComponentDelta({ candidate, stagingRoot: stagingDir });

      // Attempt mutating verifiedCut directly
      expect(() => {
        verified.ordinal = '999';
      }).toThrow(TypeError);

      // Mutate mutable candidate object
      mutableCandidate.new_objects[0].size = 999999;
      mutableCandidate.authority.through.sequence = '999';

      expect(verified.ordinal).toBe('1');
      expect(verified.new_objects).toBeUndefined(); // candidate wire not exposed on verified Cut token
      expect(verified.authority.through.sequence).not.toBe('999');
    });

    test('rejects fake cached readback callbacks or foreign fsImpl', () => {
      const candidate = stageStandardCut(stagingDir);

      expect(() => {
        verifyComponentDelta({
          candidate,
          stagingRoot: stagingDir,
          independentNewObjectReadback: () => Buffer.from('fake-buffer')
        });
      }).toThrow(/Qualifying new object readback requires registered reader on real fs/);

      expect(() => {
        verifyComponentDelta({
          candidate,
          stagingRoot: stagingDir,
          fsImpl: { readFileSync: () => Buffer.from('fake') }
        });
      }).toThrow(/Qualifying new object readback requires registered reader on real fs/);
    });

    test('rejects staging if staging directory contains unmanifested extra file', () => {
      const candidate = stageStandardCut(stagingDir);

      // Drop foreign file into staging
      fs.writeFileSync(path.join(stagingDir, 'unmanifested-alien.txt'), 'alien\n', { mode: 0o600 });

      expect(() => {
        verifyComponentDelta({ candidate, stagingRoot: stagingDir });
      }).toThrow(/Unmanifested staged object found on disk/);
    });

    test('rejects repeat staging cut into existing non-empty path', () => {
      stageStandardCut(stagingDir);

      // Repeat cut into exact same staging directory must fail closed
      expect(() => {
        stageComponentDelta({
          dbContext,
          fileContext,
          source: { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort },
          parentVerifiedCut: null,
          ownedStagingRoot: stagingDir
        });
      }).toThrow(/(?:Repeat cut into existing path rejected|already exists)/);
    });

    test('framing vector: length-framed SHA256 contract differs from old textual prefix', () => {
      const sample = { format: 'test', ordinal: '1' };
      const framedSha = computeCutSha256(sample);
      const textualPrefixPayload = `framed-sha256-lineage-candidate-v1\n${canonicalJson(sample)}`;
      const textualSha = crypto.createHash('sha256').update(textualPrefixPayload, 'utf8').digest('hex');

      expect(framedSha).not.toBe(textualSha);
      expect(framedSha).toMatch(/^[0-9a-f]{64}$/);
    });

    test('rejects staging when fake ledger or fake cohort is passed before cursor spy', () => {
      const cursorSpy = jest.fn();
      const fakeLedger = {
        get db() { return dbFixture.db; },
        cursor: cursorSpy
      };

      expect(() => {
        stageComponentDelta({
          dbContext,
          fileContext,
          source: { dbLedger: fakeLedger, fileCohort: fileFixture.cohort },
          parentVerifiedCut: null,
          ownedStagingRoot: path.join(stagingDir, 'fake-ledger-dir')
        });
      }).toThrow(/Database ledger instance does not match minted context binding/);
      expect(cursorSpy).not.toHaveBeenCalled();
    });
  });

  function buildStagedBaseFixture(metaDir, receiptSha) {
    const descPath = path.join(metaDir, 'desc.json');
    const descBuf = Buffer.from('{"format":"bw-c20-component-descriptor"}\n', 'utf8');
    fs.writeFileSync(descPath, descBuf, { mode: 0o600 });
    const descSha = crypto.createHash('sha256').update(descBuf).digest('hex');

    const baseCutRecordNoSha = makeSampleBaseCutRecord(descSha, descBuf.length);
    const baseCutSha = computeCutSha256(baseCutRecordNoSha);
    const baseRecord = {
      ...baseCutRecordNoSha,
      sha256: baseCutSha,
      descriptor: { rel_path: 'desc.json', size: descBuf.length, sha256: descSha, role: 'descriptor' },
      verification_receipt_sha256: receiptSha
    };
    fs.writeFileSync(path.join(metaDir, 'base-cut.json'), canonicalJson(baseRecord), { mode: 0o600 });
    return { baseCutSha, descSha, receiptSha };
  }

  describe('6. Verified Component Base Bootstrapping', () => {
    test('empty metadata object {} fails closed explicitly', () => {
      expect(() => {
        loadVerifiedComponentBase({});
      }).toThrow(/Mandatory trusted frozen run context is required/);
    });

    test('base metadata file containing empty record {} fails closed', () => {
      const metaDir = path.join(tmpDir, 'empty-base-meta');
      fs.mkdirSync(metaDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(metaDir, 'base-cut.json'), '{}', { mode: 0o600 });

      expect(() => {
        loadVerifiedComponentBase({
          metadataRoot: metaDir,
          frozenRunContext: { test: true }
        });
      }).toThrow(/(?:Base cut cache record is empty|missing mandatory cut lineage fields)/);
    });

    test('base metadata with valid SHA but missing receipt proof on disk fails closed with UNQUALIFIED_BASE_LOADER', () => {
      const metaDir = path.join(tmpDir, 'unqualified-base-meta');
      fs.mkdirSync(metaDir, { recursive: true, mode: 0o700 });
      buildStagedBaseFixture(metaDir, 'a'.repeat(64));

      // No receipt.json proof on disk -> fails closed with UNQUALIFIED_BASE_LOADER
      expect(() => {
        loadVerifiedComponentBase({
          metadataRoot: metaDir,
          frozenRunContext: { scope: '1'.repeat(64), basis: '2'.repeat(64) }
        });
      }).toThrow(/Base receipt metadata proof is missing on disk; base loader disabled/);
    });

    test('self-labelled genuine receipt JSON cannot mint a verified base capability', () => {
      const metaDir = path.join(tmpDir, 'positive-base-meta');
      fs.mkdirSync(metaDir, { recursive: true, mode: 0o700 });

      const receiptBuf = Buffer.from('{"receiptProof":"genuine"}\n', 'utf8');
      fs.writeFileSync(path.join(metaDir, 'receipt.json'), receiptBuf, { mode: 0o600 });
      const receiptSha = crypto.createHash('sha256').update(receiptBuf).digest('hex');

      const { baseCutSha } = buildStagedBaseFixture(metaDir, receiptSha);

      expect(() => loadVerifiedComponentBase({
        metadataRoot: metaDir,
        expectedSeedCommitment: '3'.repeat(64),
        frozenRunContext: { scope: '1'.repeat(64), basis: '2'.repeat(64) }
      })).toThrow('prior verified capability');
    });
  });
});
