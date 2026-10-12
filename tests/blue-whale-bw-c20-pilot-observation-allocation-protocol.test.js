'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  createEnrolledAllocationFixture,
  createPostC1FaultFixture
} = require('./helpers/bw-daily-allocation-fixtures');
const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const {
  captureBirthSeed,
  stageBirthDelta,
  commitBirthHandoff,
  bootstrapBirthComponent
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-birth');
const {
  withObservationLocksCadence,
  assertObservationCadence
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-observation-cadence');
const {
  captureSealedFileState,
  assertInitialObservationLineage
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-files');
const {
  writePreparedIntent
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-journal');
const proofMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-proof');
const contractMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');

describe('BW-C20:F Observation Allocation Protocol Invariants & Lifecycle Boundaries', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-obs-proto-test-'));
    fs.chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  describe('1. Canonical Post-PENDING Fault Stages Protocol Table', () => {
    const postPendingStages = [
      { stage: 'after-pending-before-create', fileExists: false, fileSize: 0, hasLink: false, hasIntent: false, committedCheckpoint: false, cursorSeq: '0', completedInv: 0 },
      { stage: 'create', fileExists: true, fileSize: 0, hasLink: false, hasIntent: false, committedCheckpoint: false, cursorSeq: '0', completedInv: 0 },
      { stage: 'link', fileExists: true, fileSize: 0, hasLink: true, hasIntent: false, committedCheckpoint: false, cursorSeq: '0', completedInv: 0 },
      { stage: 'append', fileExists: true, fileSize: 'gt0', hasLink: true, hasIntent: true, committedCheckpoint: false, cursorSeq: '0', completedInv: 0 },
      { stage: 'completed-beforepub', fileExists: true, fileSize: 'gt0', hasLink: true, hasIntent: true, committedCheckpoint: false, cursorSeq: '0', completedInv: 1 },
      { stage: 'pub', fileExists: true, fileSize: 'gt0', hasLink: true, hasIntent: true, committedCheckpoint: false, cursorSeq: '1', completedInv: 1 },
      { stage: 'after-committed-before-checkpoint', fileExists: true, fileSize: 'gt0', hasLink: true, hasIntent: true, committedCheckpoint: false, cursorSeq: '1', completedInv: 1 },
      { stage: 'after-checkpoint-before-intent-removal', fileExists: true, fileSize: 'gt0', hasLink: true, hasIntent: true, committedCheckpoint: true, cursorSeq: '1', completedInv: 1 },
      { stage: 'checkpoint', fileExists: true, fileSize: 'gt0', hasLink: true, hasIntent: false, committedCheckpoint: true, cursorSeq: '1', completedInv: 1 },
      { stage: 'pendingclear', fileExists: true, fileSize: 'gt0', hasLink: true, hasIntent: false, committedCheckpoint: true, cursorSeq: '1', completedInv: 1 }
    ];

    test.each(postPendingStages)(
      'post-PENDING stage "$stage" retains authority PENDING, disk residue, and refuses staging/capture/handoff/coldboot without artifacts',
      async ({ stage, fileExists, fileSize, hasLink, hasIntent, committedCheckpoint, cursorSeq, completedInv }) => {
        let armedFault = stage;
        const post = await createPostC1FaultFixture({
          tmpDir,
          subName: `proto-stage-${stage}`,
          getArmedFault: () => armedFault
        });

        const oct2Rel = 'forest-1/observations/2026-10-02-observations.jsonl';
        const oct2Path = path.join(post.fix.fileFixture.roots.N, oct2Rel);
        const pathHash = crypto.createHash('sha256').update(oct2Rel).digest('hex');
        const allocLink = path.join(post.fix.authorityRoot, 'allocations', `forest-1-obs-${pathHash}.allocation`);
        const intentFile = path.join(post.fix.fileContext.journalRoot, 'intents', `tx-proto-${stage}.json`);
        const checkpointFile = path.join(post.fix.fileContext.journalRoot, 'state', `N_${Buffer.from(oct2Rel).toString('hex')}.json`);

        await expect(post.fix.fileFixture.cohort.appendObservation({
          transactionId: `tx-proto-${stage}`,
          terrariumId: 'forest-1',
          record: {
            timestamp: '2026-10-02T10:00:00.000Z',
            resident_sighted: true,
            resident_notes: `Protocol fault test for ${stage}`
          }
        })).rejects.toThrow(new RegExp(`INJECTED_FAULT_${stage}`));

        const pending = auth.getPendingBirth(post.fix.authority);
        expect(pending).not.toBeNull();
        expect(pending.operationId).toBe(`tx-proto-${stage}`);
        expect(pending.absence).toBe(true);

        expect(fs.existsSync(oct2Path)).toBe(fileExists);
        if (fileExists) {
          if (fileSize === 0) {
            expect(fs.statSync(oct2Path).size).toBe(0);
          } else {
            expect(fs.statSync(oct2Path).size).toBeGreaterThan(0);
          }
        }

        expect(fs.existsSync(allocLink)).toBe(hasLink);
        if (hasLink) {
          const statSource = fs.lstatSync(oct2Path);
          const statLink = fs.lstatSync(allocLink);
          expect(statLink.ino).toBe(statSource.ino);
          expect(statSource.nlink).toBe(2);
        }

        expect(fs.existsSync(intentFile)).toBe(hasIntent);

        const checkpointExists = fs.existsSync(checkpointFile);
        const checkpointSeq = checkpointExists ? JSON.parse(fs.readFileSync(checkpointFile, 'utf8')).publicationSequence : null;
        expect(checkpointSeq === '1').toBe(committedCheckpoint);

        expect(post.fix.fileFixture.cohort.cursor().sequence).toBe(cursorSeq);

        expect(() => auth.validateBirthCustody(post.fix.authority))
          .toThrow(expect.objectContaining({ code: 'PROTECTED_BIRTH_PENDING' }));

        const directDb = new (require('better-sqlite3'))(path.join(post.fix.authorityRoot, 'authority.db'));
        const invRow = directDb.prepare('SELECT value FROM authority_meta WHERE key=?').get('observation-birth-inventory-v1');
        const inv = JSON.parse(invRow.value);
        expect(inv.births.length).toBe(completedInv);
        directDb.close();

        // 1. Stage refusal:
        const uncreatedStaging = path.join(tmpDir, `staging-refused-${stage}`);
        await expect(stageBirthDelta({
          dbContext: post.fix.dbContext,
          fileContext: post.fix.fileContext,
          source: post.fix.source,
          parentVerifiedCut: post.verifiedCut1,
          ownedStagingRoot: uncreatedStaging,
          session: post.session1,
          authority: post.fix.authority
        })).rejects.toThrow(expect.objectContaining({ code: 'PROTECTED_BIRTH_PENDING' }));
        expect(fs.existsSync(uncreatedStaging)).toBe(false);

        // 2. Capture seed refusal:
        const uncreatedSeed = path.join(tmpDir, `seed-refused-${stage}`);
        await expect(captureBirthSeed({
          db: post.fix.dbFixture.db,
          dbContext: post.fix.dbContext,
          fileContext: post.fix.fileContext,
          source: post.fix.source,
          stagingRoot: uncreatedSeed,
          authority: post.fix.authority
        })).rejects.toThrow(expect.objectContaining({ code: 'PROTECTED_BIRTH_PENDING' }));
        expect(fs.existsSync(uncreatedSeed)).toBe(false);

        // 3. Commit handoff refusal:
        await expect(commitBirthHandoff({
          authority: post.fix.authority,
          enrollment: post.reboundEnrollment,
          verifiedCut: post.verifiedCut2,
          source: post.fix.source,
          stagingRoot: post.cut2PreStaging,
          expectedHead: post.state1.headSha256,
          session: post.session1
        })).rejects.toThrow(expect.objectContaining({ code: 'PROTECTED_BIRTH_PENDING' }));

        // 4. Cold bootstrap refusal:
        await expect(bootstrapBirthComponent({
          authorityRoot: post.fix.authorityRoot,
          trustedPin: post.fix.trustedPin,
          expectedTerrariumId: 'forest-1'
        })).rejects.toThrow(/Protected observation birth operation is pending; positive capture remains blocked/);

        // Confirm old head remains exact unchanged after ALL refusals:
        expect(post.fix.authority.readHead().headSha256).toBe(post.head1.headSha256);
        expect(post.fix.authority.readHead().ordinal).toBe('1');

        post.cleanup();
      }
    );

    test('after-pending-clear represents a fully completed operation without residue pending and cold boot refuses unsealed inventory', async () => {
      let armedFault = 'after-pending-clear';
      const post = await createPostC1FaultFixture({
        tmpDir,
        subName: 'stage-after-pending-clear',
        getArmedFault: () => armedFault
      });

      await expect(post.fix.fileFixture.cohort.appendObservation({
        transactionId: 'tx-proto-after-pending-clear',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T10:00:00.000Z',
          resident_sighted: true
        }
      })).rejects.toThrow(/INJECTED_FAULT_after-pending-clear/);

      expect(auth.getPendingBirth(post.fix.authority)).toBeNull();
      const custody = auth.validateBirthCustody(post.fix.authority);
      expect(custody.births.length).toBe(1);

      // Cold bootstrap MUST refuse unsealed inventory (not PENDING):
      await expect(bootstrapBirthComponent({
        authorityRoot: post.fix.authorityRoot,
        trustedPin: post.fix.trustedPin,
        expectedTerrariumId: 'forest-1'
      })).rejects.toThrow(/Observation birth inventory differs from signed head/);

      post.cleanup();
    });
  });

  describe('2. Integrity of Pending Clearance: Matching Intent & verifyRawPrefix Proof', () => {
    test('surviving matching intent during pendingclear causes finishBirthCustody to refuse and retain PENDING', async () => {
      let fix = await createEnrolledAllocationFixture({
        tmpDir,
        subName: 'surviving-intent',
        birthEnabled: true,
        fault: (point) => {
          if (point === 'pendingclear') {
            const intentsDir = path.join(fix.fileContext.journalRoot, 'intents');
            writePreparedIntent(intentsDir, 'tx-surviving-matching-intent', {
              transactionId: 'tx-surviving-matching-intent',
              kind: 'observation_append',
              state: 'PREPARED'
            });
          }
        }
      });

      await expect(fix.fileFixture.cohort.appendObservation({
        transactionId: 'tx-surviving-matching-intent',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T10:00:00.000Z',
          resident_sighted: true
        }
      })).rejects.toThrow(/Source intent remains pending during birth completion/);

      const pending = auth.getPendingBirth(fix.authority);
      expect(pending).not.toBeNull();
      expect(pending.operationId).toBe('tx-surviving-matching-intent');
      fix.cleanup();
    });

    test('failure of verifyRawPrefix during birth finish causes finishBirthCustody to refuse and retain PENDING', async () => {
      const fix = await createEnrolledAllocationFixture({
        tmpDir,
        subName: 'rawprefix-fail',
        birthEnabled: true
      });

      const spy = jest.spyOn(proofMod, 'verifyRawPrefix').mockReturnValue(false);
      try {
        await expect(fix.fileFixture.cohort.appendObservation({
          transactionId: 'tx-bad-rawprefix-proof',
          terrariumId: 'forest-1',
          record: {
            timestamp: '2026-10-02T10:00:00.000Z',
            resident_sighted: true
          }
        })).rejects.toThrow(/Birth raw prefix or allocation proof failed before pending clearance/);

        const pending = auth.getPendingBirth(fix.authority);
        expect(pending).not.toBeNull();
        expect(pending.operationId).toBe('tx-bad-rawprefix-proof');
      } finally {
        spy.mockRestore();
        fix.cleanup();
      }
    });
  });

  describe('3. Observation Cadence Security & Lock Options Boundary', () => {
    test('cadence object, files array, and roots mapping are deep-frozen; mutation throws TypeError', async () => {
      const roots = {
        N: path.join(tmpDir, 'N'),
        T: path.join(tmpDir, 'T'),
        R: path.join(tmpDir, 'R')
      };
      for (const r of Object.values(roots)) fs.mkdirSync(r, { recursive: true, mode: 0o700 });
      const terrariumId = 'forest-1';
      fs.mkdirSync(path.join(roots.N, terrariumId, 'observations'), { recursive: true, mode: 0o700 });

      await withObservationLocksCadence({
        roots,
        terrariumId,
        observationRelPaths: [],
        fn: async (cadence) => {
          expect(Object.isFrozen(cadence)).toBe(true);
          expect(Object.isFrozen(cadence.files)).toBe(true);
          expect(Object.isFrozen(cadence.roots)).toBe(true);
          expect(() => { cadence.files.push('tampered.jsonl'); }).toThrow(TypeError);
          expect(() => { cadence.roots.N = '/tampered'; }).toThrow(TypeError);
        }
      });
    });

    test('unsupported lock options foreign overrides (e.g. lockDir or fsImpl) are rejected before callback or file I/O', async () => {
      const roots = {
        N: path.join(tmpDir, 'N-opts'),
        T: path.join(tmpDir, 'T-opts'),
        R: path.join(tmpDir, 'R-opts')
      };
      for (const r of Object.values(roots)) fs.mkdirSync(r, { recursive: true, mode: 0o700 });
      const terrariumId = 'forest-1';
      fs.mkdirSync(path.join(roots.N, terrariumId, 'observations'), { recursive: true, mode: 0o700 });

      let callbackExecuted = false;
      await expect(withObservationLocksCadence({
        roots,
        terrariumId,
        observationRelPaths: [],
        lockOptions: { lockDir: '/tmp/foreign-lockdir' },
        fn: async () => { callbackExecuted = true; }
      })).rejects.toThrow(/Unsupported native observation lock override/);
      expect(callbackExecuted).toBe(false);

      await expect(withObservationLocksCadence({
        roots,
        terrariumId,
        observationRelPaths: [],
        lockOptions: { fsImpl: {} },
        fn: async () => { callbackExecuted = true; }
      })).rejects.toThrow(/Unsupported native observation lock override/);
      expect(callbackExecuted).toBe(false);
    });

    test('assertObservationCadence rejects forged or mismatched cadence tokens', async () => {
      const roots = {
        N: path.join(tmpDir, 'N-forged'),
        T: path.join(tmpDir, 'T-forged'),
        R: path.join(tmpDir, 'R-forged')
      };
      for (const r of Object.values(roots)) fs.mkdirSync(r, { recursive: true, mode: 0o700 });
      const terrariumId = 'forest-1';

      expect(() => {
        assertObservationCadence(
          { kind: 'pilot-observation-cadence', roots, terrariumId, files: [] },
          { roots, terrariumId },
          []
        );
      }).toThrow(/Exact genuine observation-lock cadence is required before source capture/);

      await withObservationLocksCadence({
        roots,
        terrariumId,
        observationRelPaths: [],
        fn: async (cadence) => {
          expect(() => {
            assertObservationCadence(
              cadence,
              { roots, terrariumId },
              ['forest-1/observations/2026-10-01-observations.jsonl']
            );
          }).toThrow(/Exact genuine observation-lock cadence is required before source capture/);
        }
      });
    });

    test('snapshot caller files array mutated while awaiting cadence cannot alter acquired proof', async () => {
      const roots = {
        N: path.join(tmpDir, 'N-snap'),
        T: path.join(tmpDir, 'T-snap'),
        R: path.join(tmpDir, 'R-snap')
      };
      for (const r of Object.values(roots)) fs.mkdirSync(r, { recursive: true, mode: 0o700 });
      const terrariumId = 'forest-1';
      const obsDir = path.join(roots.N, terrariumId, 'observations');
      fs.mkdirSync(obsDir, { recursive: true, mode: 0o700 });
      const obsFile = 'forest-1/observations/2026-10-01-observations.jsonl';
      fs.writeFileSync(path.join(roots.N, obsFile), '', { mode: 0o600 });

      const callerArray = [obsFile];
      await withObservationLocksCadence({
        roots,
        terrariumId,
        observationRelPaths: callerArray,
        fn: async (cadence) => {
          callerArray.push('forest-1/observations/2026-10-02-observations.jsonl');
          expect(cadence.files).toEqual([obsFile]);
          expect(cadence.files.length).toBe(1);
        }
      });
    });
  });

  describe('4. Pure assertInitialObservationLineage Invariants with Genuine Born Sources', () => {
    test('positive lineage check passes with genuine born source file and authentic birth inventory', async () => {
      const fix = await createEnrolledAllocationFixture({
        tmpDir,
        subName: 'lineage-pos',
        birthEnabled: true,
        historyRows: 5
      });

      const initial = captureSealedFileState({
        fileCohort: fix.fileFixture.cohort,
        authority: fix.authority,
        enrollmentOrState: fix.enrollment
      });

      await fix.fileFixture.cohort.appendObservation({
        transactionId: 'tx-lineage-pos',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T10:00:00.000Z',
          resident_sighted: true,
          resident_notes: 'Positive lineage record'
        }
      });

      const current = captureSealedFileState({
        fileCohort: fix.fileFixture.cohort,
        authority: fix.authority,
        enrollmentOrState: fix.enrollment
      });

      const pubs = fix.fileFixture.cohort.readRange({
        after: { sequence: '0', digest: '0'.repeat(64), rootIncarnations: fix.fileFixture.incarnations },
        through: fix.fileFixture.cohort.cursor()
      });

      const birthInventory = auth.validateBirthCustody(fix.authority);

      expect(() => {
        assertInitialObservationLineage({
          fileCohort: fix.fileFixture.cohort,
          initial,
          current,
          publications: pubs,
          birthInventory
        });
      }).not.toThrow();

      // Negative checks:
      const oct2Rel = 'forest-1/observations/2026-10-02-observations.jsonl';

      // 1. Missing first publication
      const withoutBornPub = pubs.filter(p => p.path !== oct2Rel);
      expect(() => {
        assertInitialObservationLineage({
          fileCohort: fix.fileFixture.cohort,
          initial,
          current,
          publications: withoutBornPub,
          birthInventory
        });
      }).toThrow(/Born observation first publication is missing/);

      // 2. Mismatched sequence
      const badSeqPubs = pubs.map(p => p.path === oct2Rel ? { ...p, sequence: '9999' } : p);
      expect(() => {
        assertInitialObservationLineage({
          fileCohort: fix.fileFixture.cohort,
          initial,
          current,
          publications: badSeqPubs,
          birthInventory
        });
      }).toThrow(/Born observation history does not start at 0/);

      // 3. Mismatched digest
      const badDigestPubs = pubs.map(p => p.path === oct2Rel ? { ...p, digest: '0'.repeat(64) } : p);
      expect(() => {
        assertInitialObservationLineage({
          fileCohort: fix.fileFixture.cohort,
          initial,
          current,
          publications: badDigestPubs,
          birthInventory
        });
      }).toThrow(/Born observation history does not start at 0/);

      // 4. Mismatched transactionId
      const badTxPubs = pubs.map(p => p.path === oct2Rel ? { ...p, transactionId: 'bad-tx-id' } : p);
      expect(() => {
        assertInitialObservationLineage({
          fileCohort: fix.fileFixture.cohort,
          initial,
          current,
          publications: badTxPubs,
          birthInventory
        });
      }).toThrow(/Born observation history does not start at 0/);

      // 5. Mismatched commitment hash
      const badCommitPubs = pubs.map(p => p.path === oct2Rel ? { ...p, birthCommitment: { presence: true, commitmentHash: 'bad-hash' } } : p);
      expect(() => {
        assertInitialObservationLineage({
          fileCohort: fix.fileFixture.cohort,
          initial,
          current,
          publications: badCommitPubs,
          birthInventory
        });
      }).toThrow(/Born observation first publication lacks strict birth commitment/);

      // 6. Mismatched extent (from !== '0')
      const badExtentPubs = pubs.map(p => p.path === oct2Rel ? { ...p, sourceRange: { ...p.sourceRange, from: '10' } } : p);
      expect(() => {
        assertInitialObservationLineage({
          fileCohort: fix.fileFixture.cohort,
          initial,
          current,
          publications: badExtentPubs,
          birthInventory
        });
      }).toThrow(/Born observation history does not start at 0/);

      // 7. Missing from birth inventory
      expect(() => {
        assertInitialObservationLineage({
          fileCohort: fix.fileFixture.cohort,
          initial,
          current,
          publications: pubs,
          birthInventory: { format: 'bw-c20-observation-birth-inventory', version: 1, births: [] }
        });
      }).toThrow(/Unallocated observation files are outside this first component slice/);

      fix.cleanup();
    });
  });

  describe('5. Contract Closure Mismatch & BIRTH_FILES Protection', () => {
    test('BIRTH_FILES list is private and not exported on contract module', () => {
      expect(contractMod.BIRTH_FILES).toBeUndefined();
    });

    test('tampering with any birth-contract file alters birthContractDigest and fails assertSourceContractBindings', () => {
      const v3 = contractMod.computeSourceContractBindings({ birthEnabled: true });
      expect(v3.birthContractDigest).toBeDefined();

      const originalRead = fs.readFileSync;
      let tamperedDigest = null;

      try {
        fs.readFileSync = (file, ...args) => {
          if (typeof file === 'string' && file.endsWith('pilot-file-cohort.js')) {
            return Buffer.from('// TAMPERED TEST CONTENT FOR CONTRACT CLOSURE\n');
          }
          return originalRead(file, ...args);
        };
        const tampered = contractMod.computeSourceContractBindings({ birthEnabled: true });
        tamperedDigest = tampered.birthContractDigest;
      } finally {
        fs.readFileSync = originalRead;
      }

      expect(tamperedDigest).not.toBeNull();
      expect(tamperedDigest).not.toBe(v3.birthContractDigest);

      expect(() => {
        contractMod.assertSourceContractBindings({
          ...v3,
          birthContractDigest: tamperedDigest
        });
      }).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
    });
  });
});
