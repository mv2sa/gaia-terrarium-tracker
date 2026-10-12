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
  captureTrustedSeed,
  getSeedProvenance
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
const {
  provisionFixtureAuthority,
  enrollComponentSources,
  commitComponentHandoff
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const {
  admitAuthorityAllocationScope
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-security');
const {
  stageComponentDelta
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-stage');
const {
  verifyComponentDelta
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const {
  bootstrapColdComponent
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap');
const {
  validateCalendarUtcDate,
  prepareObservationAppendContext
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-observation-birth');
const {
  captureBirthSeed,
  enrollBirthSources,
  stageBirthDelta,
  commitBirthHandoff,
  bootstrapBirthComponent,
  collectObservationPaths
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-birth');
const {
  withObservationLock
} = require('../lib/observation-lock');
const {
  createEnrolledAllocationFixture
} = require('./helpers/bw-daily-allocation-fixtures');

describe('BW-C20:F Observation-File Allocation Boundaries & Invariant Contracts', () => {
  let tmpDir;
  let authorityRoot;
  let dbFixture;
  let fileFixture;
  let dbContext;
  let fileContext;
  let stagingDir;
  let source;
  let authority;
  let trustedPin;
  let enrollment;
  let allocScopeHandle;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-obs-bound-test-'));
    fs.chmodSync(tmpDir, 0o700);
    authorityRoot = path.join(tmpDir, 'authority');
    stagingDir = path.join(tmpDir, 'staging');
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  });

  afterEach(() => {
    if (allocScopeHandle) {
      try { allocScopeHandle.release(); } catch (_) {}
      allocScopeHandle = null;
    }
    if (dbFixture) {
      try { dbFixture.close(); } catch (_) {}
      dbFixture = null;
    }
    if (fileFixture) {
      try { fileFixture.cleanup(); } catch (_) {}
      fileFixture = null;
    }
    if (authority) {
      try { authority.close(); } catch (_) {}
      authority = null;
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  async function setupStandardFixture({ birthEnabled = true, historyRows = 5, truncateOct1 = false } = {}) {
    const fix = await createEnrolledAllocationFixture({
      tmpDir,
      birthEnabled,
      historyRows,
      truncateOct1
    });
    dbFixture = fix.dbFixture;
    fileFixture = fix.fileFixture;
    dbContext = fix.dbContext;
    fileContext = fix.fileContext;
    source = fix.source;
    authority = fix.authority;
    trustedPin = fix.trustedPin;
    enrollment = fix.enrollment;
    allocScopeHandle = fix.allocScopeHandle;
    return { seedRef: fix.seedRef };
  }

  describe('1. ACTUAL initial empty Oct 1 file: truncation before seed, genuine allocation, cold reconstruction', () => {
    test('truncating generated fixture observation file before seed capture captures zero seed, ordinary append from 0 lacks birth flag, and handoff reconstructs without seed duplication', async () => {
      const { seedRef } = await setupStandardFixture({ birthEnabled: true, historyRows: 5, truncateOct1: true });

      const oct1Path = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-01-observations.jsonl');
      expect(fs.statSync(oct1Path).size).toBe(0);

      const seedProv = getSeedProvenance(seedRef);
      const oct1SeedProj = seedProv.projections.find(p => p.path === 'forest-1/observations/2026-10-01-observations.jsonl');
      expect(oct1SeedProj).toBeDefined();
      expect(oct1SeedProj.size).toBe(0);
      expect(oct1SeedProj.bytes).toBe('');
      expect(oct1SeedProj.projection.from).toBe('0');
      expect(oct1SeedProj.projection.to).toBe('0');

      const appendRes = await fileFixture.cohort.appendObservation({
        transactionId: 'tx-oct1-from-zero',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-01T12:00:00.000Z',
          resident_sighted: true,
          resident_notes: 'Appended from offset 0'
        }
      });
      expect(appendRes.status).toBe('COMMITTED');

      const pubs = fileFixture.cohort.readRange({
        after: { sequence: '0', digest: '0'.repeat(64), rootIncarnations: fileFixture.incarnations },
        through: fileFixture.cohort.cursor()
      });
      const latestPub = pubs[pubs.length - 1];
      expect(latestPub.birth).toBeUndefined();
      expect(latestPub.birthCommitment).toBeUndefined();

      const cut1Staging = path.join(stagingDir, 'cut-1');
      const candidate1 = await stageBirthDelta({
        dbContext,
        fileContext,
        source,
        parentVerifiedCut: null,
        ownedStagingRoot: cut1Staging,
        verifiedSeed: seedRef,
        authority
      });
      expect(candidate1.files.fragment).not.toBeNull();

      const verifiedCut1 = verifyComponentDelta({
        candidate: candidate1,
        parentVerifiedCut: null,
        stagingRoot: cut1Staging
      });
      const head1 = await commitBirthHandoff({
        authority,
        enrollment,
        verifiedCut: verifiedCut1,
        source,
        stagingRoot: cut1Staging,
        expectedHead: null
      });
      expect(head1.ordinal).toBe('1');

      fileFixture.cohort.close();
      dbFixture.close();
      allocScopeHandle.release();
      allocScopeHandle = null;

      const cold = await bootstrapBirthComponent({
        authorityRoot,
        trustedPin,
        expectedTerrariumId: 'forest-1'
      });
      expect(cold.base.sha256).toBe(verifiedCut1.sha256);
      cold.close();
    });

    test('collectObservationPaths collects enrolled observation paths for genuine cadence', async () => {
      await setupStandardFixture({ birthEnabled: true, historyRows: 5, truncateOct1: true });
      const paths = collectObservationPaths(authority, enrollment);
      expect(paths).toContain('forest-1/observations/2026-10-01-observations.jsonl');
    });
  });

  describe('2. default UNBOUND cohort birthEnabled=false first NEW Oct 2 append commits native behavior', () => {
    test('unbound unauthenticated cohort with birthEnabled=false appends new Oct 2 file, commits native behavior and advances cursor without minting trust', async () => {
      fileFixture = createPilotFileFixture({
        root: path.join(tmpDir, 'files-unbound'),
        terrariumId: 'forest-1',
        historyRows: 5,
        birthEnabled: false
      });

      const oct2Path = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');
      expect(fs.existsSync(oct2Path)).toBe(false);
      const cursorBefore = fileFixture.cohort.cursor();

      const res = await fileFixture.cohort.appendObservation({
        transactionId: 'tx-unbound-oct2-native',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T10:00:00.000Z',
          resident_sighted: true,
          resident_notes: 'Unbound native append'
        }
      });

      expect(res.status).toBe('COMMITTED');
      expect(fs.existsSync(oct2Path)).toBe(true);

      const cursorAfter = fileFixture.cohort.cursor();
      expect(cursorAfter.sequence).not.toBe(cursorBefore.sequence);

      const pubs = fileFixture.cohort.readRange({
        after: cursorBefore,
        through: cursorAfter
      });
      expect(pubs.length).toBeGreaterThan(0);
      const pubRecord = pubs[pubs.length - 1];
      expect(pubRecord.birth).toBeUndefined();
      expect(pubRecord.birthCommitment).toBeUndefined();
    });
  });

  describe('3. Invalid timestamp hours/min/seconds and bad explicit terrarium ID refusal before IO', () => {
    test('accepts valid late date and leap day', () => {
      expect(validateCalendarUtcDate('2026-12-31T23:59:59.999Z')).toBe('2026-12-31');
      expect(validateCalendarUtcDate('2028-02-29T12:00:00.000Z')).toBe('2028-02-29');
    });

    test('refuses invalid hours/minutes/seconds e.g. 2026-10-02T99:99:99Z before source file, pending, or prepare', async () => {
      await setupStandardFixture({ birthEnabled: true });
      const oct2Path = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');

      await expect(fileFixture.cohort.appendObservation({
        transactionId: 'tx-bad-time-hours',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T99:99:99Z',
          resident_sighted: true
        }
      })).rejects.toThrow(TypeError);

      expect(fs.existsSync(oct2Path)).toBe(false);

      const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      const pending = auth.getPendingBirth(authority);
      expect(pending).toBeNull();
    });

    test('refuses bad explicit terrarium ID differing from registered cohort before IO with no default fallback', async () => {
      await setupStandardFixture({ birthEnabled: true });

      await expect(fileFixture.cohort.appendObservation({
        transactionId: 'tx-bad-tid-unregistered',
        terrariumId: 'unknown-terrarium-999',
        record: {
          timestamp: '2026-10-02T10:00:00.000Z',
          resident_sighted: true
        }
      })).rejects.toThrow(/rejected before resolving paths; zero default fallback disallowed/);
    });
  });

  describe('4. Nested mutable fields record captured before async and deep-frozen snapshot', () => {
    test('observation append preserves unrelated nested fields and caller mutations after call do not affect written record', async () => {
      await setupStandardFixture({ birthEnabled: true });

      const mutableRecord = {
        timestamp: '2026-10-02T10:00:00.000Z',
        resident_sighted: true,
        resident_notes: 'Original note',
        extra: {
          nested_id: 42,
          metadata: { tag: 'initial-tag' }
        }
      };

      const appendPromise = fileFixture.cohort.appendObservation({
        transactionId: 'tx-nested-mutate-after-call',
        terrariumId: 'forest-1',
        record: mutableRecord
      });

      mutableRecord.resident_notes = 'Tampered note';
      mutableRecord.extra.metadata.tag = 'tampered-tag';
      mutableRecord.extra.nested_id = 9999;

      const result = await appendPromise;
      expect(result.status).toBe('COMMITTED');

      const oct2Path = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');
      const written = JSON.parse(fs.readFileSync(oct2Path, 'utf8').trim());
      expect(written.resident_notes).toBe('Original note');
      expect(written.extra).toEqual({
        nested_id: 42,
        metadata: { tag: 'initial-tag' }
      });
    });

    test('request preparation enforces deep-frozen snapshot on nested record objects', async () => {
      await setupStandardFixture({ birthEnabled: true });

      const nestedRecord = {
        timestamp: '2026-10-02T10:00:00.000Z',
        resident_sighted: true,
        extra: {
          tag: 'deep-frozen-check',
          inner: { val: 1 }
        }
      };

      const prep = prepareObservationAppendContext({
        cohort: fileFixture.cohort,
        tid: 'forest-1',
        record: nestedRecord,
        transactionId: 'tx-deep-freeze-check',
        registry: fileFixture.registry,
        authenticatedSession: true,
        roots: fileFixture.roots
      });

      expect(Object.isFrozen(prep.callCtx.record)).toBe(true);
      expect(Object.isFrozen(prep.callCtx.record.extra)).toBe(true);
      expect(Object.isFrozen(prep.callCtx.record.extra.inner)).toBe(true);
    });
  });

  describe('5. Fault boundaries: actual creation, link, and flush failure residue', () => {
    test('create fault leaves empty 0-byte file residue with pending in authority and without anchor link', async () => {
      let armedFault = null;
      const fix = await createEnrolledAllocationFixture({
        tmpDir,
        subName: 'create-bound',
        birthEnabled: true,
        historyRows: 5,
        fault: (point) => {
          if (armedFault && armedFault === point) throw new Error(`INJECTED_FAULT_${point}`);
        }
      });
      armedFault = 'create';
      const oct2Path = path.join(fix.fileFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');

      await expect(fix.fileFixture.cohort.appendObservation({
        transactionId: 'tx-oct2-fault-create',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true }
      })).rejects.toThrow(/INJECTED_FAULT_create/);

      expect(fs.existsSync(oct2Path)).toBe(true);
      expect(fs.statSync(oct2Path).size).toBe(0);

      const pathHash = crypto.createHash('sha256').update('forest-1/observations/2026-10-02-observations.jsonl').digest('hex');
      const allocLink = path.join(fix.authorityRoot, 'allocations', `forest-1-obs-${pathHash}.allocation`);
      expect(fs.existsSync(allocLink)).toBe(false);

      const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      const pending = auth.getPendingBirth(fix.authority);
      expect(pending).not.toBeNull();
      expect(pending.operationId).toBe('tx-oct2-fault-create');
      fix.cleanup();
    });

    test('link fault preserves nlink=2 allocation pair and pending in authority before native append', async () => {
      let armedFault = null;
      const fix = await createEnrolledAllocationFixture({
        tmpDir,
        subName: 'link-bound',
        birthEnabled: true,
        historyRows: 5,
        fault: (point) => {
          if (armedFault && armedFault === point) throw new Error(`INJECTED_FAULT_${point}`);
        }
      });
      armedFault = 'link';
      const oct2Path = path.join(fix.fileFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');

      await expect(fix.fileFixture.cohort.appendObservation({
        transactionId: 'tx-oct2-fault-link',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true }
      })).rejects.toThrow(/INJECTED_FAULT_link/);

      expect(fs.existsSync(oct2Path)).toBe(true);
      expect(fs.statSync(oct2Path).size).toBe(0);
      expect(fs.lstatSync(oct2Path).nlink).toBe(2);

      const pathHash = crypto.createHash('sha256').update('forest-1/observations/2026-10-02-observations.jsonl').digest('hex');
      const allocLink = path.join(fix.authorityRoot, 'allocations', `forest-1-obs-${pathHash}.allocation`);
      expect(fs.existsSync(allocLink)).toBe(true);
      expect(fs.lstatSync(allocLink).ino).toBe(fs.lstatSync(oct2Path).ino);

      const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      const pending = auth.getPendingBirth(fix.authority);
      expect(pending).not.toBeNull();
      expect(pending.operationId).toBe('tx-oct2-fault-link');
      fix.cleanup();
    });

    test('before-native injected failure leaves protected pending and 0-byte allocated residue in authority and disk', async () => {
      let armedFault = null;
      const fix = await createEnrolledAllocationFixture({
        tmpDir,
        subName: 'bn',
        birthEnabled: true,
        historyRows: 5,
        fault: (point) => {
          if (armedFault && armedFault === point) {
            throw new Error(`INJECTED_FAULT_${point}`);
          }
        }
      });
      fileFixture = fix.fileFixture;
      authority = fix.authority;
      allocScopeHandle = fix.allocScopeHandle;

      const cursorBefore = fileFixture.cohort.cursor();
      armedFault = 'before-native';

      await expect(fileFixture.cohort.appendObservation({
        transactionId: 'tx-oct2-fault-before-native',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T10:00:00.000Z',
          resident_sighted: true
        }
      })).rejects.toThrow(/INJECTED_FAULT_before-native/);

      expect(fileFixture.cohort.cursor()).toEqual(cursorBefore);

      const oct2Path = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');
      // Created empty 0-byte file during executeBirthPreparation before fn was called
      expect(fs.existsSync(oct2Path)).toBe(true);
      expect(fs.statSync(oct2Path).size).toBe(0);

      const intentFile = path.join(fileFixture.journalRoot, 'intents', 'tx-oct2-fault-before-native.json');
      expect(fs.existsSync(intentFile)).toBe(true);

      const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      const pending = auth.getPendingBirth(authority);
      expect(pending).not.toBeNull();
      expect(pending.operationId).toBe('tx-oct2-fault-before-native');

      await expect(fileFixture.cohort.appendObservation({
        transactionId: 'tx-oct2-retry-bn',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T10:05:00.000Z',
          resident_sighted: true
        }
      })).rejects.toThrow(expect.objectContaining({ code: 'UNENROLLED_ALLOCATION_FILE' }));

      fix.cleanup();
      allocScopeHandle = null;
      fileFixture = null;
      dbFixture = null;
      authority = null;
    });

    test('after-flush-before-committed injected failure preserves protected pending in authority, file residue on disk, prepared intent in journal, and blocks subsequent appends and bootstrap', async () => {
      let armedFault = null;
      const fix = await createEnrolledAllocationFixture({
        tmpDir,
        subName: 'flush',
        birthEnabled: true,
        historyRows: 5,
        fault: (point) => {
          if (armedFault && armedFault === point) {
            throw new Error(`INJECTED_FAULT_${point}`);
          }
        }
      });
      fileFixture = fix.fileFixture;
      authority = fix.authority;
      allocScopeHandle = fix.allocScopeHandle;

      const cursorBefore = fileFixture.cohort.cursor();

      armedFault = 'after-flush-before-committed';

      await expect(fileFixture.cohort.appendObservation({
        transactionId: 'tx-oct2-fault-append',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T10:00:00.000Z',
          resident_sighted: true,
          resident_notes: 'Fault test record'
        }
      })).rejects.toThrow(/INJECTED_FAULT_after-flush-before-committed/);

      expect(fileFixture.cohort.cursor()).toEqual(cursorBefore);

      const oct2Path = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');
      expect(fs.existsSync(oct2Path)).toBe(true);
      expect(fs.statSync(oct2Path).size).toBeGreaterThan(0);

      const intentFile = path.join(fileFixture.journalRoot, 'intents', 'tx-oct2-fault-append.json');
      expect(fs.existsSync(intentFile)).toBe(true);

      const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      const pending = auth.getPendingBirth(authority);
      expect(pending).not.toBeNull();
      expect(pending.operationId).toBe('tx-oct2-fault-append');
      expect(pending.absence).toBe(true);

      await expect(fileFixture.cohort.appendObservation({
        transactionId: 'tx-oct2-retry-append',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T10:05:00.000Z',
          resident_sighted: true
        }
      })).rejects.toThrow(expect.objectContaining({ code: 'UNENROLLED_ALLOCATION_FILE' }));

      expect(() => auth.validateBirthCustody(authority)).toThrow(
        /Protected observation birth operation is pending; positive capture remains blocked/
      );

      fix.cleanup();
      allocScopeHandle = null;
      fileFixture = null;
      dbFixture = null;
      authority = null;
    });
  });

  describe('6. Known-born file deletion/clone refusal, inventory authority, and raw API misuse', () => {
    test('deletion of born file before second append refuses rebirth while anchor hardlink remains', async () => {
      await setupStandardFixture({ birthEnabled: true });

      const firstRes = await fileFixture.cohort.appendObservation({
        transactionId: 'tx-oct2-birth-first',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T10:00:00.000Z',
          resident_sighted: true,
          resident_notes: 'First birth append'
        }
      });
      expect(firstRes.status).toBe('COMMITTED');

      const oct2Path = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');
      expect(fs.existsSync(oct2Path)).toBe(true);

      const pathHash = crypto.createHash('sha256').update('forest-1/observations/2026-10-02-observations.jsonl').digest('hex');
      const allocLink = path.join(authorityRoot, 'allocations', `forest-1-obs-${pathHash}.allocation`);
      expect(fs.existsSync(allocLink)).toBe(true);

      fs.unlinkSync(oct2Path);
      expect(fs.existsSync(oct2Path)).toBe(false);
      expect(fs.existsSync(allocLink)).toBe(true);

      await expect(fileFixture.cohort.appendObservation({
        transactionId: 'tx-oct2-rebirth-attempt',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T10:01:00.000Z',
          resident_sighted: true,
          resident_notes: 'Attempted rebirth'
        }
      })).rejects.toThrow(expect.objectContaining({ code: 'BLOCKED_STATE' }));
    });

    test('cloning or replacing born file with different inode before second append refuses', async () => {
      await setupStandardFixture({ birthEnabled: true });

      await fileFixture.cohort.appendObservation({
        transactionId: 'tx-oct2-birth-first-clone',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T10:00:00.000Z',
          resident_sighted: true
        }
      });

      const oct2Path = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');
      fs.unlinkSync(oct2Path);
      fs.writeFileSync(oct2Path, '{"timestamp":"2026-10-02T10:00:00.000Z","resident_sighted":true}\n', { mode: 0o600 });

      await expect(fileFixture.cohort.appendObservation({
        transactionId: 'tx-oct2-clone-second',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T10:05:00.000Z',
          resident_sighted: true
        }
      })).rejects.toThrow();
    });

    test('direct public raw begin/create/complete/finish APIs and birthBridge should not be exported on public authority module', () => {
      const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      expect(auth.beginNativeObservationBirth).toBeUndefined();
      expect(auth.createNativeBornEmptyFile).toBeUndefined();
      expect(auth.completeNativeObservationBirth).toBeUndefined();
      expect(auth.finishNativeObservationBirth).toBeUndefined();
      expect(auth.birthBridge).toBeUndefined();
    });
  });

  describe('7. Lock contention: holding real withObservationLock prevents bypassing via empty paths', () => {
    let lockSeedRef;

    // Fresh genuine fixture per test, set up in its own hook phase so the
    // fixture build and the lock-contention body each get their own 5s budget.
    beforeEach(async () => {
      ({ seedRef: lockSeedRef } = await setupStandardFixture({ birthEnabled: true }));
    });

    test('holding real withObservationLock on enrolled observation file blocks append with OBSERVATION_LOCK_BUSY under bounded timeout', async () => {
      const obsDir = path.join(fileFixture.roots.N, 'forest-1', 'observations');
      const fileName = '2026-10-01-observations.jsonl';

      await withObservationLock(obsDir, fileName, async () => {
        await expect(fileFixture.cohort.appendObservation({
          transactionId: 'tx-lock-contention-direct',
          terrariumId: 'forest-1',
          record: {
            timestamp: '2026-10-01T15:00:00.000Z',
            resident_sighted: true
          },
          lockOptions: { timeoutMs: 100, retryBaseMs: 10, retryMaxMs: 20 }
        })).rejects.toThrow(expect.objectContaining({ code: 'OBSERVATION_LOCK_BUSY' }));
      });
    });

    test('holding real withObservationLock prevents birth-enabled stage wrapper from bypassing lock via empty trusted paths', async () => {
      const obsDir = path.join(fileFixture.roots.N, 'forest-1', 'observations');
      const fileName = '2026-10-01-observations.jsonl';

      await withObservationLock(obsDir, fileName, async () => {
        const cut1Staging = path.join(stagingDir, 'cut-1-contention');

        await expect(stageBirthDelta({
          dbContext,
          fileContext,
          source,
          parentVerifiedCut: null,
          ownedStagingRoot: cut1Staging,
          verifiedSeed: lockSeedRef,
          authority
        })).rejects.toThrow(expect.objectContaining({ code: 'OBSERVATION_LOCK_BUSY' }));
      });
    });
  });
});
