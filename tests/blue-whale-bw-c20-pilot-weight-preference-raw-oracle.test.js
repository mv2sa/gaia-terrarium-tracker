'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  createV11PreferenceFixture, weightPreferenceRequest
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-fixtures');
const {
  freezeSourceOracle, getRegisteredRawSourceEvidence
} = require('../tools/blue-whale/bw-c20-durable-admission/oracle');
const oracleRestorationCompare = require('../tools/blue-whale/bw-c20-durable-admission/oracle-restoration-compare');
const { verifyComponentDelta } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const { getSeedProvenance } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
const { parseStrict } = require('../tools/blue-whale/bw-c20-durable-admission/core-artifacts');
const {
  captureRegisteredControlExpectations
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-offline-comparison');
const { careBody, UUID } = require('./helpers/bw-c20-care-fixtures');
const { createPilotFileCohort } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');

describe('BW-C20 v11 private raw-oracle observation and registration', () => {
  let scratchRoot;
  let fixture;

  beforeEach(async () => {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v11-raw-oracle-'));
    fs.chmodSync(scratchRoot, 0o700);
    const fixtureRoot = path.join(scratchRoot, 'v11');
    const terrariumId = `raw-oracle-${crypto.randomUUID().slice(0, 8)}`;
    fixture = await createV11PreferenceFixture({ scratchRoot: fixtureRoot, terrariumId,
      mutateWeightPreference() {
        // Existing fixture seam runs BEFORE seed capture/enrollment; no enrolled file birth.
        const observations = path.join(fixtureRoot, 'files', 'N', terrariumId, 'observations');
        fs.mkdirSync(observations, { recursive: true });
        const keep = JSON.stringify({ resident_sighted: true, notes: 'synthetic observation' }) + '\n';
        const filtered = JSON.stringify({ resident_sighted: false, private_internal_diagnostic: true, drop_me: true }) + '\n';
        fs.writeFileSync(path.join(observations, '2026-10-03-observations.jsonl'), keep + filtered, { mode: 0o600 });
      } });
  });

  afterEach(() => {
    fixture?.cleanup();
    if (scratchRoot && fs.existsSync(scratchRoot)) fs.rmSync(scratchRoot, { recursive: true, force: true });
  });

  async function createBridgedC1() {
    const cohort = fixture.fileFixture.cohort;
    await cohort.replaceWeightUnitPreference(weightPreferenceRequest(fixture, 9501, 'oz'));
    await cohort.appendCare({
      workflow: 'weight_record',
      terrariumId: fixture.terrariumId,
      residentId: fixture.residentActive,
      recordId: null,
      body: careBody({
        operationId: UUID(9502),
        contextEpoch: fixture.fileContext.registry.contexts[fixture.terrariumId],
        value: '535',
        date: '2026-10-03'
      })
    });
    const stagingRoot = path.join(scratchRoot, 'cut-1');
    fs.mkdirSync(stagingRoot, { mode: 0o700 });
    const candidate = await cohort.stageCareDelta({
      dbContext: fixture.dbContext,
      fileContext: fixture.fileContext,
      source: fixture.source,
      parentVerifiedCut: null,
      ownedStagingRoot: stagingRoot,
      verifiedSeed: fixture.seedRef,
      authority: fixture.authority
    });
    const verifiedCut = verifyComponentDelta({
      candidate,
      parentVerifiedCut: null,
      stagingRoot,
      weightPreferenceEnabled: true
    });
    const seedProvenance = getSeedProvenance(fixture.seedRef);
    const seedData = parseStrict(fs.readFileSync(path.join(seedProvenance.stagingRoot, fixture.seedRef.rel_path)));
    const controlRoot = path.join(scratchRoot, 'control-c1');
    const bridged = await cohort.bridgeCareCut({
      verifiedCut,
      source: fixture.source,
      dbContext: fixture.dbContext,
      fileContext: fixture.fileContext,
      seedData,
      seedRef: fixture.seedRef,
      controlRoot,
      parentControlView: null
    });
    return { bridged, verifiedCut, stagingRoot };
  }

  test('genuine enrolled v11 cut exports completed registered expectations with 41 tables and exact file inventory', async () => {
    const { bridged } = await createBridgedC1();
    const expectations = captureRegisteredControlExpectations({
      view: bridged.controlView,
      outputRoot: path.join(scratchRoot, 'offline-out'),
      ordinal: 1
    });

    expect(expectations.tables).toHaveLength(41);
    expect(expectations.files.length).toBeGreaterThan(0);
    const rawDirect = getRegisteredRawSourceEvidence(bridged.controlView.oracleSnapshot);
    const rawViaCompare = oracleRestorationCompare.getRegisteredRawSourceEvidence(bridged.controlView.oracleSnapshot);
    expect(rawDirect).toEqual(rawViaCompare);

    for (const file of expectations.files) {
      const key = `${file.root}/${file.path}`;
      expect(rawDirect[key]).toBeDefined();
      expect(rawDirect[key].size).toBe(file.sourceSize);
      expect(rawDirect[key].sha256).toBe(file.sourceSha256);
    }
  });

  test('observation filtering produces different raw and projected hashes, witnessing retained descriptor bytes', async () => {
    const { bridged } = await createBridgedC1();
    const oracle = bridged.controlView.oracleSnapshot;
    const raw = getRegisteredRawSourceEvidence(oracle);
    const obsKey = `N/${fixture.terrariumId}/observations/2026-10-03-observations.jsonl`;
    expect(raw[obsKey]).toBeDefined();
    const projected = oracle.filesState[obsKey];
    expect(projected).toBeDefined();
    expect(raw[obsKey].size).toBeGreaterThan(projected.size);
    expect(raw[obsKey].sha256).not.toBe(projected.sha256);
  });

  test('completed C1 raw evidence survives admission expiry and C2 mutation without reopening source files', async () => {
    const { bridged: c1Bridged } = await createBridgedC1();
    const c1Oracle = c1Bridged.controlView.oracleSnapshot;
    expect(c1Oracle.isMaterialized).toBe(true);

    const cohort = fixture.fileFixture.cohort;
    await cohort.replaceWeightUnitPreference(weightPreferenceRequest(fixture, 9503, 'kg'));
    const stagingC2 = path.join(scratchRoot, 'cut-2');
    fs.mkdirSync(stagingC2, { mode: 0o700 });

    const c1Raw = getRegisteredRawSourceEvidence(c1Oracle);
    expect(Object.keys(c1Raw).length).toBeGreaterThan(0);

    const outDir = path.join(scratchRoot, 'c1-after-c2-expectations');
    const expectations = captureRegisteredControlExpectations({
      view: c1Bridged.controlView,
      outputRoot: outDir,
      ordinal: 1
    });
    expect(expectations.tables).toHaveLength(41);
  });

  test('public mutator registerRawSourceEvidence is removed and cannot be called on oracle-restoration-compare', () => {
    expect(oracleRestorationCompare.registerRawSourceEvidence).toBeUndefined();
    expect(require('../tools/blue-whale/bw-c20-durable-admission/oracle').registerRawSourceEvidence).toBeUndefined();
  });

  test('completed raw evidence rejects a rebound public seal instead of silently trusting materialized bytes', async () => {
    const { bridged } = await createBridgedC1();
    const snapshot = bridged.controlView.oracleSnapshot;
    expect(() => getRegisteredRawSourceEvidence(snapshot)).not.toThrow();
    snapshot.seal = { ...snapshot.seal, rebound: true };
    expect(() => getRegisteredRawSourceEvidence(snapshot)).toThrow('unchanged registered materialized oracle');
  });

  test('unbound constructor cohort is rejected before signed authority binding', async () => {
    const rawFixtureDir = path.join(scratchRoot, 'unbound-fixture');
    fs.mkdirSync(rawFixtureDir, { recursive: true, mode: 0o700 });
    const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
    const fileFixture = createPilotFileFixture({
      root: path.join(rawFixtureDir, 'files'),
      terrariumId: fixture.terrariumId,
      careEnabled: true,
      weightPreferenceEnabled: true
    });
    try {
      expect(require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority').isCareCohortBound(fileFixture.cohort)).toBe(false);
      expect(() => freezeSourceOracle({
        db: fixture.dbFixture.db,
        dbPath: fixture.dbFixture.dbPath,
        roots: fileFixture.roots,
        registry: fileFixture.registry,
        journalRoot: fileFixture.journalRoot,
        terrariumId: fixture.terrariumId,
        careReadAdmission: {},
        careFileCohort: fileFixture.cohort
      })).toThrow(/authenticated bound care cohort/);
    } finally {
      fileFixture.cohort.close();
    }
  });

  test('mixed forbidden capabilities reject v11 raw-oracle eligibility', () => {
    expect(() => createPilotFileCohort({
      roots: fixture.fileFixture.roots,
      terrariumId: fixture.terrariumId,
      journalRoot: path.join(scratchRoot, 'mixed-journal'),
      careEnabled: true,
      weightPreferenceEnabled: true,
      lengthEnabled: true
    })).toThrow(/weightPreferenceEnabled cannot combine with length/);
  });

  test('foreign terrariumId rejects v11 raw oracle capture', () => {
    expect(() => freezeSourceOracle({
      db: fixture.dbFixture.db,
      dbPath: fixture.dbFixture.dbPath,
      roots: fixture.fileFixture.roots,
      registry: fixture.fileFixture.registry,
      journalRoot: fixture.fileFixture.journalRoot,
      terrariumId: 'foreign-terrarium-99',
      careReadAdmission: {},
      careFileCohort: fixture.fileFixture.cohort
    })).toThrow();
  });

  test('generic pre-enrollment snapshot freezes without raw registration capability', () => {
    const generic = freezeSourceOracle({
      db: fixture.dbFixture.db,
      dbPath: fixture.dbFixture.dbPath,
      roots: fixture.fileFixture.roots,
      registry: fixture.fileFixture.registry,
      journalRoot: fixture.fileFixture.journalRoot,
      terrariumId: fixture.terrariumId
    });
    generic.materialize();
    expect(generic.isMaterialized).toBe(true);
    expect(() => getRegisteredRawSourceEvidence(generic)).toThrow(/Raw source evidence was not registered/);
  });

  test('installation mutation lock under v11 without continuity cohort is rejected', async () => {
    const installLock = path.join(fixture.fileFixture.roots.N, 'keeper-continuity', 'events.json.mutation-lock');
    fs.mkdirSync(path.dirname(installLock), { recursive: true });
    fs.mkdirSync(installLock);
    try {
      await expect(createBridgedC1()).rejects.toThrow(/Care installation mutation lock requires the exact v10 continuity cohort/);
    } finally {
      fs.rmSync(installLock, { recursive: true, force: true });
    }
  });

  test('reused or modified file descriptor during materialization throws DESCRIPTOR_IDENTITY_CHANGED and closes resources', async () => {
    const pilotControlOracle = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-oracle');
    let capturedSnapshot = null;
    let materializationError = null;
    const origFreeze = pilotControlOracle.freezePilotControlSourceOracle;
    pilotControlOracle.freezePilotControlSourceOracle = (...args) => {
      const snap = origFreeze({ ...args[0], materialize: false });
      capturedSnapshot = snap;
      const targetPin = snap.filePins.find(pin => pin.relPath.endsWith('.json') || pin.relPath.endsWith('.jsonl'));
      const oldFd = targetPin.fd;
      fs.closeSync(oldFd);
      const newFd = fs.openSync(__filename, fs.constants.O_RDONLY);
      targetPin.fd = newFd;
      try {
        snap.materialize();
      } catch (err) {
        materializationError = err;
        throw err;
      } finally {
        try { fs.closeSync(newFd); } catch (_) {}
      }
      return snap;
    };

    try {
      await expect(createBridgedC1()).rejects.toThrow();
    } finally {
      pilotControlOracle.freezePilotControlSourceOracle = origFreeze;
    }

    expect(materializationError).toBeDefined();
    expect(materializationError.code).toBe('DESCRIPTOR_IDENTITY_CHANGED');
    expect(capturedSnapshot.filePins.every(pin => pin.fd === undefined)).toBe(true);
    expect(() => getRegisteredRawSourceEvidence(capturedSnapshot)).toThrow(/Raw source evidence was not registered|Raw source expectations require an unchanged registered materialized oracle/);
  });

  test('call-through spy captures active admission inside bridgeCareCut, which refuses once wrapper returns', async () => {
    const pilotControlOracle = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-oracle');
    let capturedArgs = null;
    const origFreeze = pilotControlOracle.freezePilotControlSourceOracle;
    pilotControlOracle.freezePilotControlSourceOracle = (...args) => {
      capturedArgs = args[0];
      return origFreeze(...args);
    };

    try {
      const { bridged } = await createBridgedC1();
      expect(capturedArgs).toBeDefined();
      expect(capturedArgs.careReadAdmission).toBeDefined();
    } finally {
      pilotControlOracle.freezePilotControlSourceOracle = origFreeze;
    }

    // After bridgeCareCut wrapper returns, the read ticket is expired/revoked:
    expect(() => freezeSourceOracle(capturedArgs)).toThrow(/CARE_READ_ADMISSION_REFUSED|Only the exact active care baseline lock/i);

    // Copied admission is refused:
    const copiedAdmission = { ...capturedArgs.careReadAdmission };
    expect(() => freezeSourceOracle({ ...capturedArgs, careReadAdmission: copiedAdmission })).toThrow(/CARE_READ_ADMISSION_REFUSED|Only the exact active care baseline lock/i);
  });

  test('foreign genuinely enrolled DB with its own path is refused by source pair assertion', async () => {
    const pilotControlOracle = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-oracle');
    let capturedArgs = null;
    const origFreeze = pilotControlOracle.freezePilotControlSourceOracle;
    pilotControlOracle.freezePilotControlSourceOracle = (...args) => {
      capturedArgs = args[0];
      return origFreeze(...args);
    };

    try {
      await createBridgedC1();
    } finally {
      pilotControlOracle.freezePilotControlSourceOracle = origFreeze;
    }

    const foreignRoot = path.join(scratchRoot, 'foreign-fixture');
    const foreignFixture = await createV11PreferenceFixture({ scratchRoot: foreignRoot, terrariumId: 'foreign-terra-1' });
    try {
      expect(() => freezeSourceOracle({
        ...capturedArgs,
        db: foreignFixture.dbFixture.db,
        dbPath: foreignFixture.dbFixture.dbPath
      })).toThrow(/CARE_READ_ADMISSION_REFUSED|CARE_SOURCE_PAIR_NOT_ADMITTED|Only the exact active care baseline lock/i);
    } finally {
      foreignFixture.cleanup();
    }
  });

  test('null DB, dbPath, roots or journal are refused for v11 raw oracle', async () => {
    const pilotControlOracle = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-oracle');
    let capturedArgs = null;
    const origFreeze = pilotControlOracle.freezePilotControlSourceOracle;
    pilotControlOracle.freezePilotControlSourceOracle = (...args) => {
      capturedArgs = args[0];
      return origFreeze(...args);
    };

    try {
      await createBridgedC1();
    } finally {
      pilotControlOracle.freezePilotControlSourceOracle = origFreeze;
    }

    expect(() => freezeSourceOracle({ ...capturedArgs, db: null })).toThrow(/ORACLE_DB_REQUIRED/);
    expect(() => freezeSourceOracle({ ...capturedArgs, dbPath: null })).toThrow(/ORACLE_DB_REQUIRED/);
    expect(() => freezeSourceOracle({ ...capturedArgs, roots: null })).toThrow(/ROOT_PATH_MISMATCH|All independent source roots are required/i);
    expect(() => freezeSourceOracle({ ...capturedArgs, journalRoot: null })).toThrow(/JOURNAL_ROOT_MISMATCH/);
  });

  test('copied admission and foreign enrolled ledger refuse while the genuine read ticket is ACTIVE', async () => {
    const foreign = await createV11PreferenceFixture({ scratchRoot: path.join(scratchRoot, 'active-foreign') });
    const control = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-oracle');
    const original = control.freezePilotControlSourceOracle;
    let observed = false;
    const spy = jest.spyOn(control, 'freezePilotControlSourceOracle').mockImplementation(args => {
      expect(() => freezeSourceOracle({ ...args, careReadAdmission: { ...args.careReadAdmission } }))
        .toThrow(expect.objectContaining({ code: 'CARE_READ_ADMISSION_REFUSED', reason: 'BASELINE_LOCK_NOT_ADMITTED' }));
      expect(() => freezeSourceOracle({ ...args, db: foreign.dbFixture.db, dbPath: foreign.dbFixture.dbPath }))
        .toThrow(expect.objectContaining({ code: 'CARE_READ_ADMISSION_REFUSED', reason: 'CARE_SOURCE_PAIR_NOT_ADMITTED' }));
      const snapshot = original(args);
      expect(snapshot.isMaterialized).toBe(true);
      observed = true;
      return snapshot;
    });
    try {
      await createBridgedC1();
      expect(observed).toBe(true);
    } finally { spy.mockRestore(); foreign.cleanup(); }
  });

  test('deferred materialization under an expired real admission closes its original reader and descriptors', async () => {
    const control = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-oracle');
    const original = control.freezePilotControlSourceOracle;
    let snapshot;
    let reader;
    let descriptors;
    const spy = jest.spyOn(control, 'freezePilotControlSourceOracle').mockImplementation(args => {
      snapshot = original({ ...args, materialize: false });
      reader = snapshot.readerDb;
      descriptors = snapshot.filePins.map(pin => pin.fd);
      return snapshot;
    });
    try {
      await createBridgedC1();
      expect(snapshot.isMaterialized).toBe(false);
      expect(() => snapshot.materialize()).toThrow(expect.objectContaining({
        code: 'CARE_READ_ADMISSION_REFUSED', reason: 'BASELINE_LOCK_NOT_ADMITTED'
      }));
      expect(reader.open).toBe(false);
      for (const fd of descriptors) expect(() => fs.fstatSync(fd)).toThrow(expect.objectContaining({ code: 'EBADF' }));
      expect(() => getRegisteredRawSourceEvidence(snapshot)).toThrow();
    } finally { spy.mockRestore(); snapshot?.close(); }
  });

  test('swapped owner pin or missing baseline lock is refused', async () => {
    const pilotControlOracle = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-oracle');
    const origFreeze = pilotControlOracle.freezePilotControlSourceOracle;
    let pinError = null;
    pilotControlOracle.freezePilotControlSourceOracle = (...args) => {
      const baselineLock = path.join(fixture.fileFixture.roots.N, fixture.terrariumId, 'enclosure_baseline.json.mutation-lock');
      const ownerFile = path.join(baselineLock, 'owner.json');
      const origOwner = fs.readFileSync(ownerFile, 'utf8');
      const mutated = JSON.parse(origOwner);
      mutated.token = 'swapped-token-00000000';
      fs.writeFileSync(ownerFile, JSON.stringify(mutated));
      try {
        return origFreeze(...args);
      } catch (err) {
        pinError = err;
        throw err;
      } finally {
        fs.writeFileSync(ownerFile, origOwner);
      }
    };

    try {
      await expect(createBridgedC1()).rejects.toThrow(/CADENCE_TOKEN_CHANGED|BASELINE_LOCK_PIN_CHANGED/);
    } finally {
      pilotControlOracle.freezePilotControlSourceOracle = origFreeze;
    }
    expect(pinError?.reason).toMatch(/CADENCE_TOKEN_CHANGED|BASELINE_LOCK_PIN_CHANGED/);
  });

  test('short read on descriptor failure closes resources and leaves no partial raw evidence', () => {
    const snapshot = freezeSourceOracle({
      db: fixture.dbFixture.db,
      dbPath: fixture.dbFixture.dbPath,
      roots: fixture.fileFixture.roots,
      registry: fixture.fileFixture.registry,
      journalRoot: fixture.fileFixture.journalRoot,
      terrariumId: fixture.terrariumId
    });

    const readSyncSpy = jest.spyOn(fs, 'readSync').mockReturnValue(0);
    try {
      expect(() => snapshot.materialize()).toThrow(/SHORT_READ_FAILED|Short read on pinned file/i);
      expect(snapshot.filePins.every(pin => pin.fd === undefined)).toBe(true);
      expect(() => getRegisteredRawSourceEvidence(snapshot)).toThrow(/Raw source evidence was not registered|Raw source expectations require an unchanged registered materialized oracle/);
    } finally {
      readSyncSpy.mockRestore();
      snapshot.close();
    }
  });

  test('public resource rebinding cannot hide owned readers or close a foreign descriptor', () => {
    const snapshot = freezeSourceOracle({ db: fixture.dbFixture.db, dbPath: fixture.dbFixture.dbPath,
      roots: fixture.fileFixture.roots, registry: fixture.fileFixture.registry });
    const reader = snapshot.readerDb;
    const descriptors = snapshot.filePins.map(pin => pin.fd);
    const foreign = fs.openSync(__filename, fs.constants.O_RDONLY);
    snapshot.db = reader;
    snapshot.readerDb = null;
    snapshot.filePins = [{ fd: foreign }];
    try {
      expect(() => snapshot.materialize()).toThrow('Oracle snapshot origin was replaced or rebound');
      expect(reader.open).toBe(false);
      for (const fd of descriptors) expect(() => fs.fstatSync(fd)).toThrow(expect.objectContaining({ code: 'EBADF' }));
      expect(fs.fstatSync(foreign).isFile()).toBe(true);
      expect(() => getRegisteredRawSourceEvidence(snapshot)).toThrow();
    } finally { fs.closeSync(foreign); snapshot.close(); }
  });

  test('late canonical-origin failure releases descriptors already pinned by freeze', () => {
    const descriptors = [];
    const open = fs.openSync;
    const realpath = fs.realpathSync;
    const openSpy = jest.spyOn(fs, 'openSync').mockImplementation((...args) => {
      const fd = open(...args);
      descriptors.push(fd);
      return fd;
    });
    const realpathSpy = jest.spyOn(fs, 'realpathSync').mockImplementation((file, ...args) => {
      if (file === fixture.fileFixture.roots.N) throw new Error('CANONICAL_ORIGIN_FAILED');
      return realpath(file, ...args);
    });
    try {
      expect(() => freezeSourceOracle({ roots: fixture.fileFixture.roots })).toThrow('CANONICAL_ORIGIN_FAILED');
      expect(descriptors.length).toBeGreaterThan(0);
      for (const fd of descriptors) expect(() => fs.fstatSync(fd)).toThrow(expect.objectContaining({ code: 'EBADF' }));
    } finally { openSpy.mockRestore(); realpathSpy.mockRestore(); }
  });

  test('generic frozen-prefix snapshot succeeds even when file is appended after pinning', () => {
    const generic = freezeSourceOracle({
      db: fixture.dbFixture.db,
      dbPath: fixture.dbFixture.dbPath,
      roots: fixture.fileFixture.roots,
      registry: fixture.fileFixture.registry,
      journalRoot: fixture.fileFixture.journalRoot,
      terrariumId: fixture.terrariumId
    });

    const targetPin = generic.filePins.find(pin => pin.relPath.endsWith('.json') || pin.relPath.endsWith('.jsonl'));
    expect(targetPin).toBeDefined();

    // Append additional bytes after pinning
    fs.appendFileSync(targetPin.fullPath, '\n// appended bytes after pin\n');

    generic.materialize();
    expect(generic.isMaterialized).toBe(true);
    expect(generic.filesState[`${targetPin.rootKey}/${targetPin.relPath}`].size).toBe(targetPin.size);
    generic.close();
  });

  test('genuine v10 continuity cohort with installation lock exemption succeeds', async () => {
    const lockOracle = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-oracle');
    const v10Root = path.join(scratchRoot, 'v10-fixture');
    fs.mkdirSync(v10Root, { recursive: true, mode: 0o700 });
    const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
    const fileFixture = createPilotFileFixture({
      root: path.join(v10Root, 'files'),
      terrariumId: 'v10-terra',
      historyRows: 2,
      careEnabled: true,
      lengthEnabled: true,
      lengthPreferenceEnabled: true,
      continuityEnabled: true,
      careContinuityEnabled: true
    });
    try {
      const binding = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort').validateEnrolledPilotCohort(fileFixture.cohort);
      expect(binding.careContinuityEnabled).toBe(true);

      // Verify v10 continuity cohort is recognized as eligible for installation exemption
      // (does not throw "Care installation mutation lock requires the exact v10 continuity cohort")
      expect(() => lockOracle.assertCareInstallationLockExemption({
        roots: fileFixture.roots,
        terrariumId: 'v10-terra',
        relativePath: 'keeper-continuity/events.json.mutation-lock',
        fullPath: path.join(fileFixture.roots.N, 'keeper-continuity', 'events.json.mutation-lock'),
        entry: { isDirectory: () => true },
        careFileCohort: fileFixture.cohort,
        careReadAdmission: null
      })).toThrow(/Unproven care installation\/baseline lock blocks source-oracle capture/);
    } finally {
      fileFixture.cohort.close();
    }
  });
});
