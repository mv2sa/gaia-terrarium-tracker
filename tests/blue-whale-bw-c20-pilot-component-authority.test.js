'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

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
  verifyComponentDelta,
  isVerifiedCut
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const {
  provisionFixtureAuthority,
  openPinnedFixtureAuthority,
  enrollComponentSources,
  commitComponentHandoff,
  readAuthenticatedComponentState,
  acquireComponentSession,
  assertCurrentComponentSession
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');

describe('BW-C20 Pilot Component Authority: Core Protocol, Key Pinning & Attestation CAS', () => {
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pilot-authority-test-'));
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

  describe('1. Authority Provisioning, Key Pinning & Cold Pinned Reopen', () => {
    test('exclusively provisions fixture authority with trusted pin and rejects re-provisioning', () => {
      const { authority, trustedPin } = provisionFixtureAuthority({ authorityRoot });
      expect(authority).toBeDefined();
      expect(authority.authorityId).toMatch(/^auth_[0-9a-f]{32}$/);
      expect(authority.keyId).toMatch(/^[0-9a-f]{64}$/);
      expect(authority.readHead()).toBeNull();

      expect(trustedPin).toBeDefined();
      expect(trustedPin.format).toBe('bw-c20-authority-pin-v1');
      expect(trustedPin.authorityId).toBe(authority.authorityId);
      expect(trustedPin.keyId).toBe(authority.keyId);
      expect(trustedPin.publicKeyPem).toContain('BEGIN PUBLIC KEY');
      expect(trustedPin.publicKeySha256).toMatch(/^[0-9a-f]{64}$/);

      // Re-provisioning into existing authorityRoot is forbidden (exclusive provisioning, not adoption)
      expect(() => {
        provisionFixtureAuthority({ authorityRoot });
      }).toThrow(expect.objectContaining({ code: 'AUTHORITY_ALREADY_EXISTS' }));

      authority.close();
    });

    test('reopens authority from cold restart using independent trusted pin', () => {
      const { authority: initialAuth, trustedPin } = provisionFixtureAuthority({ authorityRoot });
      const origId = initialAuth.authorityId;
      initialAuth.close();

      const reopenedAuth = openPinnedFixtureAuthority({ authorityRoot, trustedPin });
      expect(reopenedAuth.authorityId).toBe(origId);
      expect(reopenedAuth.keyId).toBe(trustedPin.keyId);
      reopenedAuth.close();
    });

    test('refuses cold reopen with mismatched or forged key pin', () => {
      const { authority, trustedPin } = provisionFixtureAuthority({ authorityRoot });
      authority.close();

      // Pin with different keyId
      const tamperedPinKeyId = { ...trustedPin, keyId: 'f'.repeat(64) };
      expect(() => {
        openPinnedFixtureAuthority({ authorityRoot, trustedPin: tamperedPinKeyId });
      }).toThrow(expect.objectContaining({ code: 'PIN_MISMATCH' }));

      // Pin with different public key SHA
      const tamperedPinSha = { ...trustedPin, publicKeySha256: '0'.repeat(64) };
      expect(() => {
        openPinnedFixtureAuthority({ authorityRoot, trustedPin: tamperedPinSha });
      }).toThrow(expect.objectContaining({ code: 'PIN_MISMATCH' }));

      // Missing or corrupt authority path fails closed (no adoption)
      expect(() => {
        openPinnedFixtureAuthority({ authorityRoot: path.join(tmpDir, 'nonexistent'), trustedPin });
      }).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    });
  });

  describe('2. Source Enrollment & Cross-Context Provenance Boundaries', () => {
    test('successfully enrolls genuine dbContext and fileContext with trusted seed', () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      expect(enrollment).toBeDefined();
      expect(enrollment.format).toBe('bw-c20-authority-enrollment');
      expect(enrollment.terrariumId).toBe('forest-1');
      expect(enrollment.epoch).toBe(dbContext.epoch);
      expect(enrollment.seedSha256).toBe(initialSeed.sha256);
      expect(enrollment.enrollmentSha256).toMatch(/^[0-9a-f]{64}$/);

      // Repeat enrollment for same terrarium is rejected
      expect(() => {
        enrollComponentSources({
          source,
          authority,
          dbContext,
          fileContext,
          seedRef: initialSeed
        });
      }).toThrow(expect.objectContaining({ code: 'TERRARIUM_ALREADY_ENROLLED' }));

      authority.close();
    });

    test('rejects enrollment with mismatched terrarium between DB and file contexts', () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });

      const otherFileFixture = createPilotFileFixture({
        root: path.join(tmpDir, 'other-files'),
        terrariumId: 'desert-2',
        historyRows: 2
      });
      const otherFileContext = mintPilotFileContext({
        cohort: otherFileFixture.cohort,
        roots: otherFileFixture.roots,
        registry: otherFileFixture.registry,
        journalRoot: otherFileFixture.journalRoot,
        incarnations: otherFileFixture.incarnations
      });

      expect(() => {
        enrollComponentSources({
          source,
          authority,
          dbContext,
          fileContext: otherFileContext,
          seedRef: initialSeed
        });
      }).toThrow(expect.objectContaining({ code: 'TERRARIUM_MISMATCH' }));

      otherFileFixture.cleanup();
      authority.close();
    });

    test('rejects enrollment with foreign or forged seed capability', () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });

      const forgedSeedRef = {
        rel_path: 'seed/seed-descriptor.json',
        size: 100,
        sha256: 'a'.repeat(64),
        role: 'seed_descriptor'
      };

      expect(() => {
        enrollComponentSources({
          source,
          authority,
          dbContext,
          fileContext,
          seedRef: forgedSeedRef
        });
      }).toThrow(expect.objectContaining({ code: 'INVALID_SEED_PROVENANCE' }));

      authority.close();
    });
  });

  describe('3. Handoff Commit, Authoritative Head CAS & Retained Closure', () => {
    test('commits verified cut handoff with transactional CAS head and durably retains closure', async () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      // Apply mutations and stage Cut 1
      dbFixture.applyDelta(1);
      const allocationScope = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-security')
        .admitAuthorityAllocationScope({ authority, enrollmentOrState: enrollment });
      const obsRes = await fileFixture.cohort.appendObservation({
        transactionId: 'tx-obs-auth-1',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-01T12:00:00.000Z',
          resident_sighted: true,
          resident_notes: 'Authority cut 1 observation'
        }
      });
      expect(obsRes.status).toBe('COMMITTED');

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
      expect(isVerifiedCut(verified1)).toBe(true);

      // Commit Cut 1 onto empty genesis head (expectedHead: null)
      const head1 = commitComponentHandoff({
        authority,
        enrollment,
        verifiedCut: verified1,
        source,
        stagingRoot: stagingCut1,
        expectedHead: null
      });
      allocationScope.release();

      expect(head1).toBeDefined();
      expect(head1.format).toBe('bw-c20-authority-head');
      expect(head1.ordinal).toBe('1');
      expect(head1.cutSha256).toBe(verified1.sha256);
      expect(head1.headSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(head1.signature).toMatch(/^[0-9a-f]{128}$/);

      // Current head in authority matches committed head
      const readHead1 = authority.readHead();
      expect(readHead1.headSha256).toBe(head1.headSha256);
      expect(readHead1.cutSha256).toBe(verified1.sha256);
      expect(readHead1.ordinal).toBe('1');

      // Verify retained closure on disk
      const retainedCandidatePath = path.join(
        authorityRoot,
        'retained',
        'candidates',
        `cut-1-${verified1.sha256}.json`
      );
      expect(fs.existsSync(retainedCandidatePath)).toBe(true);

      // Re-committing Cut 1 with expectedHead: null fails CAS
      expect(() => {
        commitComponentHandoff({
          authority,
          enrollment,
          verifiedCut: verified1,
          source,
          stagingRoot: stagingCut1,
          expectedHead: null
        });
      }).toThrow(expect.objectContaining({ code: 'CAS_HEAD_CONFLICT' }));

      // Commit successor Cut 2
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

      // Passing wrong expectedHead fails CAS
      expect(() => {
        commitComponentHandoff({
          authority,
          enrollment,
          verifiedCut: verified2,
          source,
          stagingRoot: stagingCut2,
          expectedHead: '0'.repeat(64)
        });
      }).toThrow(expect.objectContaining({ code: 'CAS_HEAD_CONFLICT' }));

      // Passing correct head1 commits Cut 2
      const head2 = commitComponentHandoff({
        authority,
        enrollment,
        verifiedCut: verified2,
        source,
        stagingRoot: stagingCut2,
        expectedHead: head1
      });

      expect(head2.ordinal).toBe('2');
      expect(head2.cutSha256).toBe(verified2.sha256);
      expect(authority.readHead().ordinal).toBe('2');

      authority.close();
    });

    test('rejects handoff commit with forged verifiedCut or mismatched seed', async () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      const forgedCut = {
        format: 'bw-c20-component-cut-candidate',
        version: 1,
        ordinal: '1',
        sha256: 'a'.repeat(64),
        seed: { sha256: initialSeed.sha256 }
      };

      expect(() => {
        commitComponentHandoff({
          authority,
          enrollment,
          verifiedCut: forgedCut,
          source,
          stagingRoot: stagingDir,
          expectedHead: null
        });
      }).toThrow(expect.objectContaining({ code: 'INVALID_VERIFIED_CUT' }));

      authority.close();
    });
  });

  describe('4. Authenticated Component State & Tamper Detection', () => {
    test('reads authenticated component state and verifies cryptographic closure and objects', async () => {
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

      // Cold reopen of authority
      authority.close();
      const reopened = openPinnedFixtureAuthority({ authorityRoot, trustedPin });

      const state = readAuthenticatedComponentState({
        authority: reopened,
        expectedTerrariumId: 'forest-1'
      });

      expect(state).toBeDefined();
      expect(state.format).toBe('bw-c20-authenticated-state');
      expect(state.terrariumId).toBe('forest-1');
      expect(state.cutSha256).toBe(verified1.sha256);
      expect(state.ordinal).toBe('1');
      expect(fs.existsSync(state.retainedCandidatePath)).toBe(true);

      // Querying state for unenrolled terrarium fails closed
      expect(() => {
        readAuthenticatedComponentState({
          authority: reopened,
          expectedTerrariumId: 'unknown-terrarium'
        });
      }).toThrow(expect.objectContaining({ code: 'UNAUTHENTICATED_TERRARIUM' }));

      // Tampering with retained candidate file causes state read to fail
      fs.writeFileSync(state.retainedCandidatePath, '{"tampered":true}\n');
      expect(() => {
        readAuthenticatedComponentState({
          authority: reopened,
          expectedTerrariumId: 'forest-1'
        });
      }).toThrow(expect.objectContaining({ code: 'CORRUPT_RETAINED_CLOSURE' }));

      reopened.close();
    });
  });

  describe('5. Fenced Sessions & Concurrency Gating', () => {
    test('acquires fenced session, refuses concurrent live owner, and cleanly releases session', async () => {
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

      // Acquire first session
      const session1 = acquireComponentSession({ authority, state });
      expect(session1).toBeDefined();
      expect(session1.format).toBe('bw-c20-component-session');
      expect(session1.terrariumId).toBe('forest-1');

      // Assert session1 is active
      expect(assertCurrentComponentSession({ authority, session: session1, source })).toBe(true);

      // Positively competing live owner in same/live process is refused
      expect(() => {
        acquireComponentSession({ authority, state });
      }).toThrow(expect.objectContaining({ code: 'CONCURRENT_SESSION_ACTIVE' }));

      // Clean release of session1
      const { releaseComponentSession } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      expect(releaseComponentSession({ authority, session: session1 })).toBe(true);

      // After release, acquiring session2 succeeds
      const session2 = acquireComponentSession({ authority, state });
      expect(session2.sessionId).not.toBe(session1.sessionId);

      // Session2 is active
      expect(assertCurrentComponentSession({ authority, session: session2, source })).toBe(true);

      // Session1 is now stale and fails closed
      expect(() => {
        assertCurrentComponentSession({ authority, session: session1, source });
      }).toThrow(expect.objectContaining({ code: 'STALE_SESSION_FENCE' }));

      // Forged session capability fails
      expect(() => {
        assertCurrentComponentSession({
          authority,
          session: { ...session2, sessionId: 'forged' },
          source
        });
      }).toThrow(expect.objectContaining({ code: 'FORGED_SESSION_CAPABILITY' }));

      authority.close();
    });
  });

  describe('6. Public API Boundaries & Guarded Capabilities', () => {
    test('exposes only read-only methods and strictly rejects forged WeakMap caps', () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });

      // Authority object does NOT expose signJson or private keys
      expect(authority.signJson).toBeUndefined();
      expect(authority.signArbitrary).toBeUndefined();
      expect(authority.privateKey).toBeUndefined();
      expect(authority.db).toBeUndefined();

      // Forged enrollment cap cannot be validated
      const forgedEnrollment = {
        format: 'bw-c20-authority-enrollment',
        version: 1,
        authorityId: authority.authorityId,
        terrariumId: 'forest-1'
      };
      const { validateSourceAllocations } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      expect(() => {
        validateSourceAllocations({ authority, enrollmentOrState: forgedEnrollment });
      }).toThrow(expect.objectContaining({ code: 'FORGED_CAPABILITY' }));

      // Closing authority makes operations throw AUTHORITY_CLOSED
      authority.close();
      expect(() => {
        authority.readHead();
      }).toThrow(expect.objectContaining({ code: 'AUTHORITY_CLOSED' }));
    });

    test('strictly enforces no public WeakMap registration setters or arbitrary signing across all exports', () => {
      const authMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      const cryptoMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-crypto');
      const capsMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-caps');
      const storeMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-store');
      const proofMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-proof');
      const allocMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-source-allocation');

      const allOwnedExports = [authMod, cryptoMod, capsMod, storeMod, proofMod, allocMod];

      for (const mod of allOwnedExports) {
        for (const [key, val] of Object.entries(mod)) {
          // No public registration setters allowed
          expect(key).not.toMatch(/^register[A-Z]/);
          expect(key).not.toMatch(/^set[A-Z]/);
          // No unconstrained arbitrary signing functions allowed
          expect(key).not.toBe('sign');
          expect(key).not.toBe('signJson');
          expect(key).not.toBe('signArbitrary');
          expect(key).not.toBe('signArbitraryJson');
        }
      }
    });

    test('extracts sanitized deep-frozen proof for dependent bootstrap integration', async () => {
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

      const { readAuthenticatedProof } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      const proof = readAuthenticatedProof({
        authority,
        expectedTerrariumId: 'forest-1'
      });

      expect(proof).toBeDefined();
      expect(proof.authorityId).toBe(authority.authorityId);
      expect(proof.terrariumId).toBe('forest-1');
      expect(proof.signedEnrollment).toBeDefined();
      expect(proof.signedEnrollment.payload.terrariumId).toBe('forest-1');
      expect(Array.isArray(proof.candidateChain)).toBe(true);
      expect(proof.candidateChain.length).toBe(1);
      expect(proof.candidateChain[0].sha256).toBe(verified1.sha256);
      expect(Array.isArray(proof.retainedObjects)).toBe(true);
      expect(proof.retainedObjects.length).toBeGreaterThan(0);
      expect(proof.allocationBinding).toBeDefined();
      expect(proof.allocationBinding.dbPath).toBe(dbContext.dbPath);

      // Verify sanitized proof does NOT expose internal handles
      expect(proof.db).toBeUndefined();
      expect(proof.privateKey).toBeUndefined();
      expect(proof.trustedPin.privateKey).toBeUndefined();
      expect(Object.isFrozen(proof)).toBe(true);

      authority.close();
    });
  });
});
