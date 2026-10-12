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
  provisionFixtureAuthority,
  assertAuthenticatedAllocationFile
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const {
  admitAuthorityAllocationScope
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-security');
const {
  verifyComponentDelta
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const {
  captureBirthSeed,
  enrollBirthSources,
  stageBirthDelta,
  commitBirthHandoff,
  bootstrapBirthComponent
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-birth');
const {
  computeSourceContractBindings,
  assertSourceContractBindings
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const {
  validateCalendarUtcDate
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-observation-birth');
const {
  withObservationLocksCadence
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-observation-cadence');
const {
  createEnrolledAllocationFixture
} = require('./helpers/bw-daily-allocation-fixtures');

describe('BW-C20:F Daily Observation-File Birth Slice', () => {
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-obs-alloc-test-'));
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
      historyRows: 5,
      birthEnabled: true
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
  });

  afterEach(() => {
    if (allocScopeHandle) {
      try { allocScopeHandle.release(); } catch (_) {}
      allocScopeHandle = null;
    }
    if (dbFixture) dbFixture.close();
    if (fileFixture) fileFixture.cleanup();
    if (authority) authority.close();
    if (tmpDir && fs.existsSync(tmpDir)) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  async function setupEnrolledAuthority() {
    const prov = provisionFixtureAuthority({ authorityRoot });
    authority = prov.authority;
    trustedPin = prov.trustedPin;

    const seedRoot = path.join(tmpDir, 'seed-c1');
    const { seedRef } = await captureBirthSeed({
      authority,
      enrollment: null,
      db: dbFixture.db,
      dbContext,
      fileContext,
      source,
      stagingRoot: seedRoot
    });

    enrollment = await enrollBirthSources({
      authority,
      dbContext,
      fileContext,
      seedRef,
      source
    });

    allocScopeHandle = admitAuthorityAllocationScope({ authority, enrollmentOrState: enrollment });

    return { seedRef };
  }

  describe('1. Explicit v3 Contract Derivation & Cohort Policy', () => {
    test('computes contract version 3 with observation_birth when birthEnabled is true', () => {
      const v3 = computeSourceContractBindings({ birthEnabled: true, continuityEnabled: false });
      expect(v3.contractVersion).toBe(3);
      expect(v3.writerEnvelope).toBe('native-research-component-birth-v3');
      expect(v3.enabledCohorts).toContain('observation_birth');
      expect(v3.birthContractDigest).toBeDefined();

      const v3WithCont = computeSourceContractBindings({ birthEnabled: true, continuityEnabled: true });
      expect(v3WithCont.contractVersion).toBe(3);
      expect(v3WithCont.writerEnvelope).toBe('native-research-component-continuity-birth-v3');
      expect(v3WithCont.enabledCohorts).toContain('observation_birth');
      expect(v3WithCont.enabledCohorts).toContain('continuity_merge');

      const v1 = computeSourceContractBindings({ birthEnabled: false, continuityEnabled: false });
      expect(v1.contractVersion).toBe(1);
      expect(v1.enabledCohorts).not.toContain('observation_birth');
    });

    test('assertSourceContractBindings validates v3 enrollment against expected bindings', () => {
      const v3Expected = computeSourceContractBindings({ birthEnabled: true, continuityEnabled: false });
      const mockEnrollment = {
        enabledCohorts: [...v3Expected.enabledCohorts],
        contractVersion: 3,
        writerEnvelope: v3Expected.writerEnvelope,
        projectionContractDigest: v3Expected.projectionContractDigest,
        ledgerContractDigest: v3Expected.ledgerContractDigest,
        writersContractDigest: v3Expected.writersContractDigest,
        birthContractDigest: v3Expected.birthContractDigest
      };
      expect(() => assertSourceContractBindings(mockEnrollment)).not.toThrow();

      const badDigest = { ...mockEnrollment, birthContractDigest: '0'.repeat(64) };
      expect(() => assertSourceContractBindings(badDigest)).toThrow(
        expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' })
      );
    });
  });

  describe('2. Date Validation & Request Freezing', () => {
    test('accepts valid UTC calendar dates including late dates', () => {
      expect(validateCalendarUtcDate('2026-10-02T10:00:00.000Z')).toBe('2026-10-02');
      expect(validateCalendarUtcDate('2026-12-31T23:59:59.999Z')).toBe('2026-12-31');
      expect(validateCalendarUtcDate('2028-02-29T12:00:00.000Z')).toBe('2028-02-29'); // Leap year
    });

    test('refuses invalid calendar dates with TypeError before any side-effects', () => {
      expect(() => validateCalendarUtcDate('2026-02-30T10:00:00.000Z')).toThrow(TypeError);
      expect(() => validateCalendarUtcDate('2026-13-01T10:00:00.000Z')).toThrow(TypeError);
      expect(() => validateCalendarUtcDate('2026-04-31T10:00:00.000Z')).toThrow(TypeError);
      expect(() => validateCalendarUtcDate('not-a-date')).toThrow(TypeError);
    });

    test('refuses invalid UTC time components (hour 24, min 60, sec 60) with TypeError', () => {
      expect(() => validateCalendarUtcDate('2026-10-02T24:00:00.000Z')).toThrow(TypeError);
      expect(() => validateCalendarUtcDate('2026-10-02T12:60:00.000Z')).toThrow(TypeError);
      expect(() => validateCalendarUtcDate('2026-10-02T12:00:60.000Z')).toThrow(TypeError);
    });

    test('freezes record so caller mutations after call have no effect on written record', async () => {
      await setupEnrolledAuthority();
      const mutableRecord = {
        timestamp: '2026-10-02T10:00:00.000Z',
        resident_sighted: true,
        resident_notes: 'Original note'
      };

      const appendPromise = fileFixture.cohort.appendObservation({
        transactionId: 'tx-freeze-1',
        terrariumId: 'forest-1',
        record: mutableRecord
      });
      mutableRecord.resident_notes = 'Tampered note';
      const result = await appendPromise;
      expect(result.status).toBe('COMMITTED');

      const bornFile = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');
      const lines = fs.readFileSync(bornFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(lines[0].resident_notes).toBe('Original note');
    });
  });

  describe('3. Unknown Present vs Known Missing vs Unknown Positive ENOENT', () => {
    test('refuses unknown present file (including empty 0-byte file) on authenticated session', async () => {
      await setupEnrolledAuthority();
      const unknownPath = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');
      fs.writeFileSync(unknownPath, '', { mode: 0o600 }); // empty 0-byte file created outside authority

      await expect(fileFixture.cohort.appendObservation({
        transactionId: 'tx-unknown-present-1',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true }
      })).rejects.toThrow(expect.objectContaining({ code: 'UNENROLLED_ALLOCATION_FILE' }));
    });

    test('refuses missing allocated file from rebirth', async () => {
      await setupEnrolledAuthority();
      // Enrolled 2026-10-01-observations.jsonl exists. Delete it.
      const oct1Path = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-01-observations.jsonl');
      fs.unlinkSync(oct1Path);

      await expect(fileFixture.cohort.appendObservation({
        transactionId: 'tx-rebirth-refused-1',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-01T10:00:00.000Z', resident_sighted: true }
      })).rejects.toThrow(expect.objectContaining({ code: 'BLOCKED_STATE' }));
    });

    test('unknown positive ENOENT file is successfully born with exact nlink=2', async () => {
      await setupEnrolledAuthority();
      const oct2Path = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');
      expect(fs.existsSync(oct2Path)).toBe(false);

      const res = await fileFixture.cohort.appendObservation({
        transactionId: 'tx-birth-oct2-1',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T10:00:00.000Z',
          resident_sighted: true,
          resident_notes: 'Oct 2 birth record'
        }
      });
      expect(res.status).toBe('COMMITTED');
      expect(fs.existsSync(oct2Path)).toBe(true);

      const statSource = fs.lstatSync(oct2Path, { bigint: true });
      expect(statSource.nlink).toBe(2n);
      expect((statSource.mode & 0o777n)).toBe(0o600n);

      const pathHash = crypto.createHash('sha256').update('forest-1/observations/2026-10-02-observations.jsonl').digest('hex');
      const allocLink = path.join(authorityRoot, 'allocations', `forest-1-obs-${pathHash}.allocation`);
      expect(fs.existsSync(allocLink)).toBe(true);
      const statLink = fs.lstatSync(allocLink, { bigint: true });
      expect(statLink.ino).toBe(statSource.ino);
      expect(statLink.dev).toBe(statSource.dev);
      expect(statLink.nlink).toBe(2n);
    });
  });

  describe('4. Replay & Conflict Semantics', () => {
    test('exact same ID birth replay returns committed result without second append or cursor advance', async () => {
      await setupEnrolledAuthority();
      const record = {
        timestamp: '2026-10-02T10:00:00.000Z',
        resident_sighted: true,
        resident_notes: 'Replay test'
      };

      const first = await fileFixture.cohort.appendObservation({
        transactionId: 'tx-replay-1',
        terrariumId: 'forest-1',
        record
      });
      expect(first.status).toBe('COMMITTED');
      expect(first.replayed).toBe(false);

      const cursorBefore = fileFixture.cohort.cursor();
      const oct2Path = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');
      const sizeBefore = fs.statSync(oct2Path).size;

      const second = await fileFixture.cohort.appendObservation({
        transactionId: 'tx-replay-1',
        terrariumId: 'forest-1',
        record
      });
      expect(second.status).toBe('COMMITTED');
      expect(second.replayed).toBe(true);
      expect(second.sequence).toBe(first.sequence);
      expect(second.digest).toBe(first.digest);

      expect(fileFixture.cohort.cursor()).toEqual(cursorBefore);
      expect(fs.statSync(oct2Path).size).toBe(sizeBefore);
    });

    test('same ID with different request conflict is rejected', async () => {
      await setupEnrolledAuthority();
      await fileFixture.cohort.appendObservation({
        transactionId: 'tx-conflict-1',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true }
      });

      await expect(fileFixture.cohort.appendObservation({
        transactionId: 'tx-conflict-1',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: false }
      })).rejects.toThrow(expect.objectContaining({ code: 'BLOCKED_STATE' }));
    });

    test('same ID on different day (cross-day conflict) refuses with no pending and no new file', async () => {
      await setupEnrolledAuthority();
      await fileFixture.cohort.appendObservation({
        transactionId: 'tx-crossday-1',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true }
      });

      const oct3Path = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-03-observations.jsonl');
      expect(fs.existsSync(oct3Path)).toBe(false);

      await expect(fileFixture.cohort.appendObservation({
        transactionId: 'tx-crossday-1',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-03T10:00:00.000Z', resident_sighted: true }
      })).rejects.toThrow(expect.objectContaining({ code: 'BLOCKED_STATE' }));

      // Verify NO Oct 3 file created and NO pending record in authority_meta
      expect(fs.existsSync(oct3Path)).toBe(false);
      const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      expect(auth.getPendingBirth(authority)).toBeNull();
    });

    test('same ID across different writer kinds is rejected', async () => {
      await setupEnrolledAuthority();
      const profPath = path.join(fileFixture.roots.R, 'forest-1', 'resident-forest-1-archived.json');
      const currentDoc = JSON.parse(fs.readFileSync(profPath, 'utf8'));
      await fileFixture.cohort.putProfile({
        transactionId: 'tx-crosswriter-1',
        terrariumId: 'forest-1',
        residentId: 'resident-forest-1-archived',
        contextEpoch: fileFixture.cohort.contextEvidence.contextEpoch,
        expectedRevision: currentDoc.revision,
        profile: { story: 'cross writer test', highlights: [] }
      });

      await expect(fileFixture.cohort.appendObservation({
        transactionId: 'tx-crosswriter-1',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true }
      })).rejects.toThrow(expect.objectContaining({ code: 'BLOCKED_STATE' }));
    });
  });

  describe('5. Multiple Appends Preserve Inode', () => {
    test('later append to born file retains same inode and updates size', async () => {
      await setupEnrolledAuthority();
      const oct2Path = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');

      await fileFixture.cohort.appendObservation({
        transactionId: 'tx-multi-1',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true }
      });
      const ino1 = fs.statSync(oct2Path).ino;

      await fileFixture.cohort.appendObservation({
        transactionId: 'tx-multi-2',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:05:00.000Z', resident_sighted: true }
      });
      const ino2 = fs.statSync(oct2Path).ino;
      expect(ino2).toBe(ino1);

      const lines = fs.readFileSync(oct2Path, 'utf8').trim().split('\n');
      expect(lines.length).toBe(2);
    });
  });

  describe('6. Enrolled Present Empty File vs Birth', () => {
    test('enrolled present-empty file is ordinary append without creation flag', async () => {
      await setupEnrolledAuthority();
      // Oct 1 file was enrolled. It has size > 0.
      // Append to Oct 1 file:
      const res = await fileFixture.cohort.appendObservation({
        transactionId: 'tx-oct1-append',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-01T15:00:00.000Z', resident_sighted: true }
      });
      expect(res.status).toBe('COMMITTED');

      // Publications log check: pubRecord should NOT have birth: true
      const pubs = fileFixture.cohort.readRange({
        after: { sequence: '0', digest: '0'.repeat(64), rootIncarnations: fileFixture.incarnations },
        through: fileFixture.cohort.cursor()
      });
      const latest = pubs[pubs.length - 1];
      expect(latest.birth).toBeUndefined();
    });
  });

  describe('7. Fault Residue Preserved & Pending Clear Verification', () => {
    test('pending clear requires exact correspondence of publication, checkpoint, and intent removal', async () => {
      await setupEnrolledAuthority();
      const result = await fileFixture.cohort.appendObservation({
        transactionId: 'tx-birth-corr-1',
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true }
      });
      expect(result.status).toBe('COMMITTED');

      // Verify pending was cleared from authority_meta
      const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      const pending = auth.getPendingBirth(authority);
      expect(pending).toBeNull();

      // Verify completed inventory is present
      const inv = auth.validateBirthCustody(authority);
      expect(inv.births.length).toBe(1);
      expect(inv.births[0].relPath).toBe('forest-1/observations/2026-10-02-observations.jsonl');
    });

    async function setupFaultFixture(subName, getArmedFault) {
      const fix = await createEnrolledAllocationFixture({
        tmpDir,
        subName,
        fault: (point) => {
          const armed = getArmedFault();
          if (armed && armed === point) throw new Error(`INJECTED_FAULT_${point}`);
        }
      });
      return { ff: fix.fileFixture, prov: fix.prov, scope: fix.allocScopeHandle, authRoot: fix.authorityRoot, enr: fix.enrollment };
    }

    test('after-pending-before-create fault leaves protected pending with absent file and blocks bootstrap', async () => {
      let armedFault = null;
      const { ff, prov, scope } = await setupFaultFixture('fault-1', () => armedFault);
      armedFault = 'after-pending-before-create';
      const oct2Path = path.join(ff.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');

      await expect(ff.cohort.appendObservation({
        transactionId: 'tx-fault-pending', terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true }
      })).rejects.toThrow(/INJECTED_FAULT_after-pending-before-create/);

      expect(fs.existsSync(oct2Path)).toBe(false);
      const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      const pending = auth.getPendingBirth(prov.authority);
      expect(pending).not.toBeNull();
      expect(pending.operationId).toBe('tx-fault-pending');
      expect(pending.absence).toBe(true);

      expect(() => auth.validateBirthCustody(prov.authority))
        .toThrow(expect.objectContaining({ code: 'PROTECTED_BIRTH_PENDING' }));
      scope.release();
      ff.cleanup();
      prov.authority.close();
    });

    test('after-create-before-link fault preserves 0-byte file residue, pending in authority, and blocks bootstrap', async () => {
      let armedFault = null;
      const { ff, prov, scope, authRoot } = await setupFaultFixture('fault-2', () => armedFault);
      armedFault = 'after-create-before-link';
      const oct2Path = path.join(ff.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');

      await expect(ff.cohort.appendObservation({
        transactionId: 'tx-fault-link', terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true }
      })).rejects.toThrow(/INJECTED_FAULT_after-create-before-link/);

      expect(fs.existsSync(oct2Path)).toBe(true);
      expect(fs.statSync(oct2Path).size).toBe(0);

      const pathHash = crypto.createHash('sha256').update('forest-1/observations/2026-10-02-observations.jsonl').digest('hex');
      const allocLink = path.join(authRoot, 'allocations', `forest-1-obs-${pathHash}.allocation`);
      expect(fs.existsSync(allocLink)).toBe(false);

      const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      const pending = auth.getPendingBirth(prov.authority);
      expect(pending).not.toBeNull();
      expect(pending.operationId).toBe('tx-fault-link');

      expect(() => auth.validateBirthCustody(prov.authority))
        .toThrow(expect.objectContaining({ code: 'PROTECTED_BIRTH_PENDING' }));
      scope.release();
      ff.cleanup();
      prov.authority.close();
    });

    test('after-link-before-append fault preserves nlink=2 allocation pair and blocks bootstrap', async () => {
      let armedFault = null;
      const { ff, prov, scope, authRoot } = await setupFaultFixture('fault-3', () => armedFault);
      armedFault = 'after-link-before-append';
      const oct2Path = path.join(ff.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');

      await expect(ff.cohort.appendObservation({
        transactionId: 'tx-fault-append', terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true }
      })).rejects.toThrow(/INJECTED_FAULT_after-link-before-append/);

      expect(fs.existsSync(oct2Path)).toBe(true);
      expect(fs.statSync(oct2Path).size).toBe(0);
      expect(fs.lstatSync(oct2Path).nlink).toBe(2);

      const pathHash = crypto.createHash('sha256').update('forest-1/observations/2026-10-02-observations.jsonl').digest('hex');
      const allocLink = path.join(authRoot, 'allocations', `forest-1-obs-${pathHash}.allocation`);
      expect(fs.existsSync(allocLink)).toBe(true);
      expect(fs.lstatSync(allocLink).ino).toBe(fs.lstatSync(oct2Path).ino);

      const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      const pending = auth.getPendingBirth(prov.authority);
      expect(pending).not.toBeNull();
      expect(pending.operationId).toBe('tx-fault-append');
      expect(pending.linkPath).toBe(allocLink);

      expect(() => auth.validateBirthCustody(prov.authority))
        .toThrow(expect.objectContaining({ code: 'PROTECTED_BIRTH_PENDING' }));
      scope.release();
      ff.cleanup();
      prov.authority.close();
    });

    test('pending birth refuses before staging or capturing any artifacts to disk', async () => {
      let armedFault = null;
      const { ff, prov, scope } = await setupFaultFixture('fault-stage-refusal', () => armedFault);
      armedFault = 'after-pending-before-create';
      await expect(ff.cohort.appendObservation({
        transactionId: 'tx-stage-pending', terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true }
      })).rejects.toThrow(/INJECTED_FAULT_after-pending-before-create/);

      const uncreatedStaging = path.join(tmpDir, 'stage-refused-pending-artifacts');
      await expect(stageBirthDelta({
        dbContext, fileContext, source, parentVerifiedCut: null, ownedStagingRoot: uncreatedStaging, authority: prov.authority
      })).rejects.toThrow(expect.objectContaining({ code: 'PROTECTED_BIRTH_PENDING' }));
      expect(fs.existsSync(uncreatedStaging)).toBe(false);

      const uncreatedSeed = path.join(tmpDir, 'seed-refused-pending-artifacts');
      await expect(captureBirthSeed({
        db: dbFixture.db, dbContext, fileContext, source, stagingRoot: uncreatedSeed, authority: prov.authority
      })).rejects.toThrow(expect.objectContaining({ code: 'PROTECTED_BIRTH_PENDING' }));
      expect(fs.existsSync(uncreatedSeed)).toBe(false);

      scope.release();
      ff.cleanup();
      prov.authority.close();
    });

    test('v3 authority with missing birth inventory refuses and never empty-fallbacks', async () => {
      const fix = await createEnrolledAllocationFixture({ tmpDir, subName: 'inv-missing' });
      const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      const directDb = new (require('better-sqlite3'))(path.join(fix.authorityRoot, 'authority.db'));
      directDb.prepare("DELETE FROM authority_meta WHERE key='observation-birth-inventory-v1'").run();
      directDb.close();

      expect(() => auth.validateBirthCustody(fix.authority))
        .toThrow(/Protected observation birth inventory is missing in v3 authority/);
      expect(() => auth.assertAuthenticatedAllocationFile({ authority: fix.authority, enrollmentOrState: fix.enrollment,
        filePath: path.join(fix.fileFixture.roots.N, 'forest-1/observations/2026-10-02-observations.jsonl') }))
        .toThrow(/Protected observation birth inventory is missing in v3 authority/);
      expect(() => auth.getGuardedObservationPaths({ authority: fix.authority, enrollmentOrState: fix.enrollment }))
        .toThrow(/Protected observation birth inventory is missing in v3 authority/);
      fix.cleanup();
    });

    test.each(['pending', 'create', 'link', 'append', 'completed-beforepub', 'pub', 'checkpoint', 'pendingclear'])(
      'supports canonical fault window %s and preserves expected authority pending and inventory state', async (windowName) => {
        let armedFault = windowName;
        const { ff, prov, scope } = await setupFaultFixture(`fault-win-${windowName}`, () => armedFault);
        await expect(ff.cohort.appendObservation({
          transactionId: `tx-win-${windowName}`, terrariumId: 'forest-1',
          record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true }
        })).rejects.toThrow(new RegExp(`INJECTED_FAULT_${windowName}`));

        const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
        const pending = auth.getPendingBirth(prov.authority);
        if (windowName === 'pending') {
          expect(pending).toBeNull();
        } else {
          expect(pending).not.toBeNull();
          expect(pending.operationId).toBe(`tx-win-${windowName}`);
          expect(() => auth.validateBirthCustody(prov.authority))
            .toThrow(expect.objectContaining({ code: 'PROTECTED_BIRTH_PENDING' }));
        }

        scope.release();
        ff.cleanup();
        prov.authority.close();
      }
    );
  });

  describe('8. Cold Bootstrap & Handoff Integration', () => {
    test('C1 -> cold bootstrap (same process) -> Oct 2 birth -> C2 handoff -> idle C3', async () => {
      const { seedRef } = await setupEnrolledAuthority();

      // Stage and commit Cut 1
      const cut1Staging = path.join(stagingDir, 'cut-1');
      const candidate1 = await stageBirthDelta({
        dbContext, fileContext, source, parentVerifiedCut: null, ownedStagingRoot: cut1Staging, verifiedSeed: seedRef, authority
      });
      const verifiedCut1 = verifyComponentDelta({ candidate: candidate1, parentVerifiedCut: null, stagingRoot: cut1Staging });
      const head1 = await commitBirthHandoff({
        authority, enrollment, verifiedCut: verifiedCut1, source, stagingRoot: cut1Staging, expectedHead: null
      });

      // Cold bootstrap in fresh handles
      fileFixture.cohort.close();
      dbFixture.close();

      const cold = await bootstrapBirthComponent({
        authorityRoot, trustedPin, expectedTerrariumId: 'forest-1'
      });
      expect(cold.base.sha256).toBe(verifiedCut1.sha256);

      // Perform Oct 2 birth under cold session
      const oct2Res = await cold.source.fileCohort.appendObservation({
        transactionId: 'tx-cold-birth-oct2', terrariumId: 'forest-1',
        record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true, resident_notes: 'Cold birth append' }
      });
      expect(oct2Res.status).toBe('COMMITTED');

      // Stage and commit Cut 2
      const cut2Staging = path.join(stagingDir, 'cut-2');
      const candidate2 = await stageBirthDelta({
        dbContext: cold.dbContext, fileContext: cold.fileContext, source: cold.source,
        parentVerifiedCut: cold.base, ownedStagingRoot: cut2Staging, session: cold.session, authority: cold.authority
      });
      const verifiedCut2 = verifyComponentDelta({ candidate: candidate2, parentVerifiedCut: cold.base, stagingRoot: cut2Staging });
      const head2 = await commitBirthHandoff({
        authority: cold.authority, enrollment: cold.enrollment, verifiedCut: verifiedCut2,
        source: cold.source, stagingRoot: cut2Staging, expectedHead: cold.state.headSha256, session: cold.session
      });
      expect(head2.ordinal).toBe('2');

      // Cold bootstrap again from Cut 2
      cold.close();

      const cold2 = await bootstrapBirthComponent({
        authorityRoot, trustedPin, expectedTerrariumId: 'forest-1'
      });
      expect(cold2.base.sha256).toBe(verifiedCut2.sha256);

      // Stage Cut 3: must be idle
      const cut3Staging = path.join(stagingDir, 'cut-3');
      const candidate3 = await stageBirthDelta({
        dbContext: cold2.dbContext, fileContext: cold2.fileContext, source: cold2.source,
        parentVerifiedCut: cold2.base, ownedStagingRoot: cut3Staging, session: cold2.session, authority: cold2.authority
      });
      expect(candidate3.authority.fragment).toBeNull();
      expect(candidate3.files.fragment).toBeNull();

      cold2.close();
    });
  });

  describe('9. Public Op Forgery, Unbound Default & Busy Lock Collision', () => {
    test('rejects forged observation operation capability with FORGED_OBSERVATION_OPERATION_CAPABILITY', () => {
      const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
      expect(() => auth.executeObservationBirthPhase({ format: 'fake' }, 'BEFORE_BIRTH', {}))
        .toThrow(expect.objectContaining({ code: 'FORGED_OBSERVATION_OPERATION_CAPABILITY' }));
    });

    test('unbound default cohort appends to new day without claiming authority or creating PENDING', async () => {
      // Unbound cohort: no authority enrolled
      const unboundFixture = createPilotFileFixture({
        root: path.join(tmpDir, 'unbound-files'),
        terrariumId: 'forest-1',
        historyRows: 2,
        birthEnabled: false
      });
      try {
        const res = await unboundFixture.cohort.appendObservation({
          transactionId: 'tx-unbound-newday',
          terrariumId: 'forest-1',
          record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true, resident_notes: 'unbound' }
        });
        expect(res.status).toBe('COMMITTED');
        const oct2Path = path.join(unboundFixture.roots.N, 'forest-1', 'observations', '2026-10-02-observations.jsonl');
        expect(fs.existsSync(oct2Path)).toBe(true);
      } finally {
        unboundFixture.cleanup();
      }
    });

    test('enrolled present-empty file truncated to 0 before seed appends without creation flag', async () => {
      const prov = provisionFixtureAuthority({ authorityRoot });
      authority = prov.authority;
      trustedPin = prov.trustedPin;

      // Truncate fixture observation file to 0 bytes BEFORE seed capture & enrollment
      const obsFile = path.join(fileFixture.roots.N, 'forest-1', 'observations', '2026-10-01-observations.jsonl');
      fs.writeFileSync(obsFile, Buffer.alloc(0), { mode: 0o600 });

      const seedRoot = path.join(tmpDir, 'seed-c1-empty');
      const { seedRef } = await captureBirthSeed({
        authority, enrollment: null,
        db: dbFixture.db, dbContext, fileContext, source, stagingRoot: seedRoot
      });

      enrollment = await enrollBirthSources({
        authority, dbContext, fileContext, seedRef, source
      });
      allocScopeHandle = admitAuthorityAllocationScope({ authority, enrollmentOrState: enrollment });

      // Append to the enrolled 0-byte file:
      const res = await fileFixture.cohort.appendObservation({
        transactionId: 'tx-present-empty-append', terrariumId: 'forest-1',
        record: { timestamp: '2026-10-01T10:00:00.000Z', resident_sighted: true }
      });
      expect(res.status).toBe('COMMITTED');

      const pubs = fileFixture.cohort.readRange({
        after: { sequence: '0', digest: '0'.repeat(64), rootIncarnations: fileFixture.incarnations },
        through: fileFixture.cohort.cursor()
      });
      const latest = pubs[pubs.length - 1];
      expect(latest.birth).toBeUndefined();
      expect(latest.sourceRange.from).toBe('0');
    });

    test('native observation lock busy collision is rejected', async () => {
      await setupEnrolledAuthority();
      const { withObservationLock } = require('../lib/observation-lock');
      const obsDir = path.join(fileFixture.roots.N, 'forest-1', 'observations');
      const fileName = '2026-10-02-observations.jsonl';

      let releaseLock;
      const lockHeld = new Promise(r => { releaseLock = r; });
      let acquired = false;

      const holder = withObservationLock(obsDir, fileName, async () => {
        acquired = true;
        await lockHeld;
      });
      while (!acquired) await new Promise(r => setTimeout(r, 10));

      try {
        await expect(fileFixture.cohort.appendObservation({
          transactionId: 'tx-busy-1', terrariumId: 'forest-1',
          record: { timestamp: '2026-10-02T10:00:00.000Z', resident_sighted: true },
          lockOptions: { timeoutMs: 50, retryBaseMs: 5, retryMaxMs: 10 }
        })).rejects.toThrow(expect.objectContaining({ code: 'OBSERVATION_LOCK_BUSY' }));
      } finally {
        releaseLock();
        await holder;
      }
    });

    test('observation cadence rejects unknown lock debris inside .locks', async () => {
      await setupEnrolledAuthority();
      const { assertProvenActiveObservationLocks } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-observation-cadence');
      const locksDir = path.join(fileFixture.roots.N, 'forest-1', 'observations', '.locks');
      fs.mkdirSync(locksDir, { recursive: true, mode: 0o700 });

      const debrisFile = path.join(locksDir, 'unknown-debris.lock');
      fs.writeFileSync(debrisFile, 'debris', { mode: 0o600 });
      expect(() => assertProvenActiveObservationLocks(fileFixture.roots, 'forest-1', locksDir))
        .toThrow('Unknown observation lock debris in .locks');
      fs.unlinkSync(debrisFile);
    });
  });
});
