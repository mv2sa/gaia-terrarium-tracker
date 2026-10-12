'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createPilotFileFixture
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const {
  createPilotDbFixture
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const {
  mintPilotDbContext,
  mintPilotFileContext
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const {
  captureTrustedSeed
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
const {
  stageComponentDelta
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-stage');
const {
  verifyComponentDelta
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const {
  provisionFixtureAuthority,
  openPinnedFixtureAuthority,
  enrollComponentSources,
  commitComponentHandoff,
  readAuthenticatedComponentState,
  validateSourceAllocations,
  acquireComponentSession,
  assertCurrentComponentSession
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');

describe('BW-C20 Pilot Component Authority: Boundaries, Replay Rejection & Crash Safety', () => {
  let tmpDir;
  let authorityRoot;
  let dbFixture;
  let fileFixture;
  let dbContext;
  let fileContext;
  let stagingDir;
  let initialSeed;
  let source;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pilot-bounds-test-'));
    fs.chmodSync(tmpDir, 0o700);

    authorityRoot = path.join(tmpDir, 'authority');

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

    source = {
      dbLedger: dbFixture.ledger,
      fileCohort: fileFixture.cohort
    };

    stagingDir = path.join(tmpDir, 'staging');
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

    const seedRoot = path.join(tmpDir, 'captured-seed');
    fs.mkdirSync(seedRoot, { mode: 0o700 });
    initialSeed = captureTrustedSeed({
      db: dbFixture.db,
      dbContext,
      fileContext,
      source,
      stagingRoot: seedRoot
    }).seedRef;
  });

  afterEach(() => {
    if (dbFixture) dbFixture.close();
    if (fileFixture) fileFixture.cleanup();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('1. Crash Publication Boundaries & Fail-Closed Retention', () => {
    test('fails closed without committing head when stagingRoot has missing or corrupt object', async () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      dbFixture.applyDelta(1);
      const stagingCut1 = path.join(stagingDir, 'cut1');
      const candidate1 = stageComponentDelta({
        dbContext,
        fileContext,
        source,
        parentVerifiedCut: null,
        ownedStagingRoot: stagingCut1,
        verifiedSeed: initialSeed
      });

      const verified1 = verifyComponentDelta({
        candidate: candidate1,
        parentVerifiedCut: null,
        stagingRoot: stagingCut1
      });

      // Find an object in staging and remove it to simulate crash/corruption before handoff
      const objToRemove = verified1.descriptor;
      const fullObjPath = path.join(stagingCut1, objToRemove.rel_path);
      fs.unlinkSync(fullObjPath);

      // Attempting commitComponentHandoff must throw and head must remain null
      expect(() => {
        commitComponentHandoff({
          authority,
          enrollment,
          verifiedCut: verified1,
          source,
          stagingRoot: stagingCut1,
          expectedHead: null
        });
      }).toThrow();

      expect(authority.readHead()).toBeNull();

      authority.close();
    });
  });

  describe('2. Source & Seed Mismatch Rejection', () => {
    test('rejects handoff commit when source instance does not match enrolled contexts', async () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      dbFixture.applyDelta(1);
      const stagingCut1 = path.join(stagingDir, 'cut1');
      const candidate1 = stageComponentDelta({
        dbContext,
        fileContext,
        source,
        parentVerifiedCut: null,
        ownedStagingRoot: stagingCut1,
        verifiedSeed: initialSeed
      });
      const verified1 = verifyComponentDelta({
        candidate: candidate1,
        parentVerifiedCut: null,
        stagingRoot: stagingCut1
      });

      // Create a foreign dbFixture
      const foreignDbFixture = createPilotDbFixture({
        scratchRoot: path.join(tmpDir, 'foreign-db'),
        scale: 4,
        terrariumId: 'forest-1'
      });
      const foreignSource = {
        dbLedger: foreignDbFixture.ledger,
        fileCohort: fileFixture.cohort
      };

      expect(() => {
        commitComponentHandoff({
          authority,
          enrollment,
          verifiedCut: verified1,
          source: foreignSource,
          stagingRoot: stagingCut1,
          expectedHead: null
        });
      }).toThrow(expect.objectContaining({ reason: 'INSTANCE_MISMATCH' }));

      foreignDbFixture.close();
      authority.close();
    });
  });

  describe('3. Replay Protection & CAS Head Fencing', () => {
    test('rejects replay of prior signed head or stale expectedHead pointer', async () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      // Commit Cut 1
      dbFixture.applyDelta(1);
      const stagingCut1 = path.join(stagingDir, 'cut1');
      const candidate1 = stageComponentDelta({
        dbContext,
        fileContext,
        source,
        parentVerifiedCut: null,
        ownedStagingRoot: stagingCut1,
        verifiedSeed: initialSeed
      });
      const verified1 = verifyComponentDelta({
        candidate: candidate1,
        parentVerifiedCut: null,
        stagingRoot: stagingCut1
      });
      const head1 = commitComponentHandoff({
        authority,
        enrollment,
        verifiedCut: verified1,
        source,
        stagingRoot: stagingCut1,
        expectedHead: null
      });

      // Commit Cut 2
      dbFixture.applyDelta(2);
      const stagingCut2 = path.join(stagingDir, 'cut2');
      const candidate2 = stageComponentDelta({
        dbContext,
        fileContext,
        source,
        parentVerifiedCut: verified1,
        ownedStagingRoot: stagingCut2,
        verifiedSeed: initialSeed
      });
      const verified2 = verifyComponentDelta({
        candidate: candidate2,
        parentVerifiedCut: verified1,
        stagingRoot: stagingCut2
      });
      const head2 = commitComponentHandoff({
        authority,
        enrollment,
        verifiedCut: verified2,
        source,
        stagingRoot: stagingCut2,
        expectedHead: head1
      });

      expect(authority.readHead().ordinal).toBe('2');

      // Attempt to replay Cut 1 onto current head (head 2) fails due to ordinal gap / replay
      expect(() => {
        commitComponentHandoff({
          authority,
          enrollment,
          verifiedCut: verified1,
          source,
          stagingRoot: stagingCut1,
          expectedHead: head2
        });
      }).toThrow(expect.objectContaining({ code: 'ORDINAL_SEQUENCE_GAP' }));

      // Attempt to commit Cut 2 again onto head 1 (which is now stale) fails
      expect(() => {
        commitComponentHandoff({
          authority,
          enrollment,
          verifiedCut: verified2,
          source,
          stagingRoot: stagingCut2,
          expectedHead: head1
        });
      }).toThrow(expect.objectContaining({ code: 'CAS_HEAD_CONFLICT' }));

      authority.close();
    });
  });

  describe('4. Session Assertion Source Scope Verification', () => {
    test('rejects session assertion when source dbPath or journalRoot mismatches enrolled source', async () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      dbFixture.applyDelta(1);
      const stagingCut1 = path.join(stagingDir, 'cut1');
      const candidate1 = stageComponentDelta({
        dbContext,
        fileContext,
        source,
        parentVerifiedCut: null,
        ownedStagingRoot: stagingCut1,
        verifiedSeed: initialSeed
      });
      const verified1 = verifyComponentDelta({
        candidate: candidate1,
        parentVerifiedCut: null,
        stagingRoot: stagingCut1
      });
      commitComponentHandoff({
        authority,
        enrollment,
        verifiedCut: verified1,
        source,
        stagingRoot: stagingCut1,
        expectedHead: null
      });

      const state = readAuthenticatedComponentState({
        authority,
        expectedTerrariumId: 'forest-1'
      });

      const session = acquireComponentSession({ authority, state });

      // Session assertion with valid matching source passes
      expect(assertCurrentComponentSession({ authority, session, source })).toBe(true);

      // A path-shaped fake ledger is rejected before its claimed path can confer authority.
      const mismatchedSource = {
        dbLedger: { dbPath: '/tmp/other-db.sqlite' },
        fileCohort: source.fileCohort
      };
      expect(() => {
        assertCurrentComponentSession({ authority, session, source: mismatchedSource });
      }).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'FORGED_SOURCE_CONTEXT' }));

      expect(() => assertCurrentComponentSession({ authority, session,
        source: { ...source, dbPath: '/tmp/other-db.sqlite' } }))
        .toThrow(expect.objectContaining({ code: 'SOURCE_MISMATCH' }));

      authority.close();
    });

    test('rebinds cold-restart enrollment through guarded rebindComponentEnrollment API', async () => {
      const { authority, trustedPin } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      dbFixture.applyDelta(1);
      const stagingCut1 = path.join(stagingDir, 'cut1');
      const candidate1 = stageComponentDelta({
        dbContext,
        fileContext,
        source,
        parentVerifiedCut: null,
        ownedStagingRoot: stagingCut1,
        verifiedSeed: initialSeed
      });
      const verified1 = verifyComponentDelta({
        candidate: candidate1,
        parentVerifiedCut: null,
        stagingRoot: stagingCut1
      });
      commitComponentHandoff({
        authority,
        enrollment,
        verifiedCut: verified1,
        source,
        stagingRoot: stagingCut1,
        expectedHead: null
      });

      // Cold reopen
      authority.close();
      const reopenedAuth = openPinnedFixtureAuthority({ authorityRoot, trustedPin });

      const state = readAuthenticatedComponentState({
        authority: reopenedAuth,
        expectedTerrariumId: 'forest-1'
      });
      const session = acquireComponentSession({ authority: reopenedAuth, state });

      const { rebindComponentEnrollment } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');

      const reboundEnrollment = rebindComponentEnrollment({
        authority: reopenedAuth,
        state,
        session,
        dbContext,
        fileContext,
        seedRef: initialSeed,
        source
      });

      expect(reboundEnrollment).toBeDefined();
      expect(reboundEnrollment.format).toBe('bw-c20-authority-enrollment');
      expect(reboundEnrollment.terrariumId).toBe('forest-1');
      expect(reboundEnrollment.seedSha256).toBe(initialSeed.sha256);

      // Rebinding with wrong seed throws SEED_COMMITMENT_MISMATCH
      expect(() => {
        rebindComponentEnrollment({
          authority: reopenedAuth,
          state,
          session,
          dbContext,
          fileContext,
          seedRef: { sha256: '9'.repeat(64) },
          source
        });
      }).toThrow(expect.objectContaining({ code: 'SEED_COMMITMENT_MISMATCH' }));

      reopenedAuth.close();
    });

    test('enforces explicit expectedHead and exact ordinal successor without skips or rollbacks', async () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      dbFixture.applyDelta(1);
      const stagingCut1 = path.join(stagingDir, 'cut1');
      const candidate1 = stageComponentDelta({
        dbContext,
        fileContext,
        source,
        parentVerifiedCut: null,
        ownedStagingRoot: stagingCut1,
        verifiedSeed: initialSeed
      });
      const verified1 = verifyComponentDelta({
        candidate: candidate1,
        parentVerifiedCut: null,
        stagingRoot: stagingCut1
      });

      // Omitting expectedHead (undefined) must fail closed
      expect(() => {
        commitComponentHandoff({
          authority,
          enrollment,
          verifiedCut: verified1,
          source,
          stagingRoot: stagingCut1,
          expectedHead: undefined
        });
      }).toThrow(expect.objectContaining({ code: 'CAS_HEAD_CONFLICT' }));

      // Commit cut 1 with explicit expectedHead: null
      const head1 = commitComponentHandoff({
        authority,
        enrollment,
        verifiedCut: verified1,
        source,
        stagingRoot: stagingCut1,
        expectedHead: null
      });

      dbFixture.applyDelta(2);
      const stagingCut2 = path.join(stagingDir, 'cut2');
      const candidate2 = stageComponentDelta({
        dbContext,
        fileContext,
        source,
        parentVerifiedCut: verified1,
        ownedStagingRoot: stagingCut2,
        verifiedSeed: initialSeed
      });
      const verified2 = verifyComponentDelta({
        candidate: candidate2,
        parentVerifiedCut: verified1,
        stagingRoot: stagingCut2
      });

      // Ordinal gap rejection: attempting to commit verified1 (ordinal 1) again onto head 1 (expected next ordinal 2) fails
      expect(() => {
        commitComponentHandoff({
          authority,
          enrollment,
          verifiedCut: verified1,
          source,
          stagingRoot: stagingCut1,
          expectedHead: head1
        });
      }).toThrow(expect.objectContaining({ code: 'ORDINAL_SEQUENCE_GAP' }));

      authority.close();
    });

    test('recovers a dead owner fence only from genuine authenticated state', () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      dbFixture.applyDelta(1);
      const stagingRoot = path.join(stagingDir, 'dead-owner-cut');
      const candidate = stageComponentDelta({ dbContext, fileContext, source,
        ownedStagingRoot: stagingRoot, verifiedSeed: initialSeed });
      const verifiedCut = verifyComponentDelta({ candidate, stagingRoot });
      commitComponentHandoff({ authority, enrollment, verifiedCut, source, stagingRoot, expectedHead: null });

      // Directly insert dead fence row into authority.db with non-existent PID 9999999
      const dbPath = path.join(authorityRoot, 'authority.db');
      const Database = require('better-sqlite3');
      const db = new Database(dbPath);

      const { currentProcessIdentity } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process');
      const owner = currentProcessIdentity();
      db.prepare(`
        INSERT INTO authority_fences (id, fence_token, active_session_id, terrarium_id, pid, owner_boot_id, owner_start_ticks, issued_at_ms)
        VALUES (1, 'dead-fence', 'ses_dead', 'forest-1', 9999999, ?, '1', 1000)
      `).run(owner.bootId);
      db.close();

      const stateCap = readAuthenticatedComponentState({ authority, expectedTerrariumId: 'forest-1' });

      // Because PID 9999999 is dead (ESRCH), acquireComponentSession succeeds
      const newSession = acquireComponentSession({ authority, state: stateCap });
      expect(newSession).toBeDefined();
      expect(newSession.sessionId).not.toBe('ses_dead');

      authority.close();
    });

    test('independent registry factories cannot mint capabilities recognized by the issuer', () => {
      const { createAuthorityCapabilityRegistry } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-caps');
      const foreign = createAuthorityCapabilityRegistry();
      const forgedAuthority = foreign.createAuthorityInstance({ authorityId: 'forged' }, { isClosed: false });
      expect(() => readAuthenticatedComponentState({ authority: forgedAuthority,
        expectedTerrariumId: 'forest-1' })).toThrow(expect.objectContaining({ code: 'FORGED_AUTHORITY_CAPABILITY' }));
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const forgedState = foreign.createAuthenticatedStateCap({ authorityId: authority.authorityId,
        terrariumId: 'forest-1' }, { allocationRecord: {} });
      expect(() => acquireComponentSession({ authority, state: forgedState }))
        .toThrow(expect.objectContaining({ code: 'FORGED_STATE_CAPABILITY' }));
      expect(() => validateSourceAllocations({ authority, enrollmentOrState: forgedState }))
        .toThrow(expect.objectContaining({ code: 'FORGED_CAPABILITY' }));
      authority.close();
    });
  });
});
