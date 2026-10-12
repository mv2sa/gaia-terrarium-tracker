'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const authorityApi = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { loadPublicKey, loadPrivateKey } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-crypto');
const { createPilotDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const { captureTrustedSeed } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
const { stageComponentDelta } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-stage');
const { verifyComponentDelta } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');

describe('Independent component authority trust boundaries', () => {
  let root, dbFixture, fileFixture, authority, pin, enrollment, source, dbContext, fileContext, seed;
  const tid = 'canopy-9';
  beforeEach(() => {
    authority = undefined;
    dbFixture = undefined;
    fileFixture = undefined;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-component-authority-security-'));
    fs.chmodSync(root, 0o700);
    dbFixture = createPilotDbFixture({ scratchRoot: path.join(root, 'db'), scale: 4, terrariumId: tid });
    fileFixture = createPilotFileFixture({ root: path.join(root, 'files'), historyRows: 3, terrariumId: tid });
    source = { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort };
    dbContext = mintPilotDbContext({ ledger: source.dbLedger, dbPath: dbFixture.dbPath,
      epoch: dbFixture.epoch, registry: dbFixture.registry });
    fileContext = mintPilotFileContext({ cohort: source.fileCohort, roots: fileFixture.roots,
      journalRoot: fileFixture.journalRoot, incarnations: fileFixture.incarnations, registry: fileFixture.registry });
    const seedRoot = path.join(root, 'seed');
    fs.mkdirSync(seedRoot, { mode: 0o700 });
    seed = captureTrustedSeed({ db: dbFixture.db, dbContext, fileContext, source, stagingRoot: seedRoot }).seedRef;
    const provisioned = authorityApi.provisionFixtureAuthority({ authorityRoot: path.join(root, 'authority') });
    authority = provisioned.authority;
    pin = provisioned.trustedPin;
  });

  afterEach(() => {
    authority?.close();
    dbFixture?.close();
    fileFixture?.cleanup();
    if (root) fs.rmSync(root, { recursive: true });
  });

  function enroll() {
    enrollment = authorityApi.enrollComponentSources({ authority, dbContext, fileContext, seedRef: seed, source });
    return enrollment;
  }

  function seal() {
    enroll();
    dbFixture.applyDelta(1);
    const stagingRoot = path.join(root, 'cut');
    const candidate = stageComponentDelta({ dbContext, fileContext, source,
      ownedStagingRoot: stagingRoot, verifiedSeed: seed });
    const verifiedCut = verifyComponentDelta({ candidate, stagingRoot });
    authorityApi.commitComponentHandoff({ authority, enrollment, source, verifiedCut, stagingRoot, expectedHead: null });
    return candidate;
  }

  test('enrollment cannot omit actual source instances', () => {
    expect(() => authorityApi.enrollComponentSources({ authority, dbContext, fileContext, seedRef: seed }))
      .toThrow(expect.objectContaining({ code: 'SOURCE_MISMATCH' }));
    expect(fs.statSync(dbFixture.dbPath).nlink).toBe(1);
  });

  test('allocation identities retain exact kernel integers rather than rounded numbers', () => {
    const { checkRegularPrivateFile, checkDirectoryIdentity } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-source-allocation');
    const file = checkRegularPrivateFile(dbFixture.dbPath);
    const directory = checkDirectoryIdentity(fileFixture.roots.N);
    expect(typeof file.ino).toBe('bigint');
    expect(typeof file.dev).toBe('bigint');
    expect(typeof directory.ino).toBe('bigint');
    expect(typeof directory.dev).toBe('bigint');
  });

  test('the actual ledger writer inventory is immutable, not a frozen mutable Set', () => {
    const { getEnrolledPilotLedger } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-ledger');
    const binding = getEnrolledPilotLedger(source.dbLedger);
    expect(Array.isArray(binding.writers)).toBe(true);
    expect(Object.isFrozen(binding.writers)).toBe(true);
    const original = [...binding.writers];
    expect(() => binding.writers.push('forged-writer')).toThrow();
    expect(binding.writers).toEqual(original);
  });

  test('an allocation capability cannot be borrowed by another genuine authority', () => {
    enroll();
    const other = authorityApi.provisionFixtureAuthority({ authorityRoot: path.join(root, 'other-authority') });
    try {
      expect(() => authorityApi.assertAuthenticatedAllocationFile({ authority: other.authority,
        enrollmentOrState: enrollment, filePath: dbFixture.dbPath }))
        .toThrow(expect.objectContaining({ code: 'AUTHORITY_MISMATCH' }));
    } finally { other.authority.close(); }
  });

  test('a second terrarium refuses before any source allocation links are created', () => {
    enroll();
    const otherTid = 'other-canopy';
    const db = createPilotDbFixture({ scratchRoot: path.join(root, 'other-db'), scale: 4, terrariumId: otherTid });
    const files = createPilotFileFixture({ root: path.join(root, 'other-files'), historyRows: 3, terrariumId: otherTid });
    try {
      const otherSource = { dbLedger: db.ledger, fileCohort: files.cohort };
      const dc = mintPilotDbContext({ ledger: db.ledger, dbPath: db.dbPath, epoch: db.epoch, registry: db.registry });
      const fc = mintPilotFileContext({ cohort: files.cohort, roots: files.roots, journalRoot: files.journalRoot,
        incarnations: files.incarnations, registry: files.registry });
      const stage = path.join(root, 'other-seed');
      fs.mkdirSync(stage, { mode: 0o700 });
      const ref = captureTrustedSeed({ db: db.db, dbContext: dc, fileContext: fc, source: otherSource, stagingRoot: stage }).seedRef;
      expect(() => authorityApi.enrollComponentSources({ authority, dbContext: dc, fileContext: fc,
        seedRef: ref, source: otherSource })).toThrow(expect.objectContaining({ code: 'AUTHORITY_ALREADY_ENROLLED' }));
      for (const file of [db.dbPath, path.join(files.journalRoot, 'binding.json'),
        ...Object.values(files.roots).map(directory => path.join(directory, '.bw-research-incarnation'))]) {
        expect(fs.statSync(file).nlink).toBe(1);
      }
      expect(mintPilotDbContext({ ledger: db.ledger, dbPath: db.dbPath, epoch: db.epoch, registry: db.registry })).toBeDefined();
    } finally { db.close(); files.cleanup(); }
  });

  test('independent pin also binds the canonical authority root', () => {
    expect(() => authorityApi.openPinnedFixtureAuthority({ authorityRoot: authority.authorityRoot,
      trustedPin: { ...pin, authorityRoot: path.join(root, 'relabelled') } }))
      .toThrow(expect.objectContaining({ code: 'PIN_MISMATCH' }));
  });

  test('unsupported key algorithms cannot substitute for Ed25519', () => {
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    expect(() => loadPublicKey(pair.publicKey.export({ type: 'spki', format: 'pem' })))
      .toThrow(expect.objectContaining({ code: 'INVALID_PUBLIC_KEY' }));
    expect(() => loadPrivateKey(pair.privateKey.export({ type: 'pkcs8', format: 'pem' })))
      .toThrow(expect.objectContaining({ code: 'INVALID_PRIVATE_KEY' }));
  });

  test('unsafe empty directories reject before private-key publication', () => {
    const unsafe = path.join(root, 'unsafe');
    fs.mkdirSync(unsafe, { mode: 0o700 });
    fs.chmodSync(unsafe, 0o775);
    expect(() => authorityApi.provisionFixtureAuthority({ authorityRoot: unsafe })).toThrow();
    expect(fs.readdirSync(unsafe)).toEqual([]);
  });

  test('valid signatures do not authorize relabelled stored enrollment rows', () => {
    seal();
    const store = new Database(path.join(authority.authorityRoot, 'authority.db'));
    try { store.prepare('UPDATE authority_enrollments SET db_path=?').run(path.join(root, 'borrowed.sqlite')); }
    finally { store.close(); }
    expect(() => authorityApi.readAuthenticatedComponentState({ authority, expectedTerrariumId: tid }))
      .toThrow(expect.objectContaining({ code: 'CORRUPT_RETAINED_CLOSURE' }));
  });

  test('retained candidate symlinks reject even with an unchanged valid target', () => {
    const candidate = seal();
    const retained = path.join(authority.authorityRoot, 'retained', 'candidates', `cut-1-${candidate.sha256}.json`);
    const bytes = fs.readFileSync(retained);
    const replacement = path.join(root, 'same-candidate.json');
    fs.writeFileSync(replacement, bytes, { mode: 0o600 });
    fs.unlinkSync(retained);
    fs.symlinkSync(replacement, retained);
    expect(() => authorityApi.readAuthenticatedComponentState({ authority, expectedTerrariumId: tid }))
      .toThrow(expect.objectContaining({ code: 'CORRUPT_RETAINED_CLOSURE' }));
  });

  test('a genuine captured cut cannot seal source changes committed after capture', () => {
    enroll();
    dbFixture.applyDelta(1);
    const stagingRoot = path.join(root, 'candidate-before-ahead-write');
    const candidate = stageComponentDelta({ dbContext, fileContext, source,
      ownedStagingRoot: stagingRoot, verifiedSeed: seed });
    const verifiedCut = verifyComponentDelta({ candidate, stagingRoot });
    dbFixture.applyDelta(2);
    const cursor = source.dbLedger.cursor();
    expect(() => authorityApi.commitComponentHandoff({ authority, enrollment, source, verifiedCut,
      stagingRoot, expectedHead: null })).toThrow(expect.objectContaining({ code: 'SOURCE_UNSEALED' }));
    expect(authority.readHead()).toBeNull();
    expect(source.dbLedger.cursor()).toEqual(cursor);
    expect(dbFixture.db.inTransaction).toBe(false);
    expect(fs.readdirSync(path.join(authority.authorityRoot, 'retained', 'candidates'))).toEqual([]);
  });

  test('mutable protected allocation labels cannot replace the signed enrollment commitment', () => {
    seal();
    const store = new Database(path.join(authority.authorityRoot, 'authority.db'));
    try {
      const row = store.prepare('SELECT allocation_record_json FROM authority_enrollments').get();
      const record = JSON.parse(row.allocation_record_json);
      record.db.sourceDbPath = path.join(root, 'relabelled.sqlite');
      store.prepare('UPDATE authority_enrollments SET allocation_record_json=?').run(JSON.stringify(record));
    } finally { store.close(); }
    expect(() => authorityApi.readAuthenticatedComponentState({ authority, expectedTerrariumId: tid }))
      .toThrow(expect.objectContaining({ code: 'CORRUPT_RETAINED_CLOSURE' }));
  });

  test('extra authority schema objects cannot be adopted on reopen', () => {
    const store = new Database(path.join(authority.authorityRoot, 'authority.db'));
    try { store.exec('CREATE TABLE unexpected_authority_state (value TEXT)'); } finally { store.close(); }
    authority.close();
    expect(() => authorityApi.openPinnedFixtureAuthority({ authorityRoot: pin.authorityRoot, trustedPin: pin }))
      .toThrow(expect.objectContaining({ code: 'INVALID_AUTHORITY_SCHEMA' }));
  });
});
