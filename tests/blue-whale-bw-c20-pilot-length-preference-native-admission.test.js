'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');
const { createCarePreferenceHistoryStore } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-preference-history');
const { scopeKey } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-preference-records');
const { openAuthorityDatabase } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-store');
const { parsePilotPublicationsLogStrict } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-journal');
const { canonicalJson } = require('../tools/blue-whale/bw-c20-durable-admission/db-projection');
const { setNativePreferenceIoTestFault } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-native-io');
const { createV9PreferenceFixture, preferenceRequest } = require('./helpers/bw-c20-preference-custody-fixtures');
const { careBody } = require('./helpers/bw-c20-care-fixtures');

describe('BW-C20 genuine native length-preference admission', () => {
  let scratch;
  let fixture;

  beforeEach(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-pref-native-'));
    fs.chmodSync(scratch, 0o700);
    fixture = await createV9PreferenceFixture({ scratchRoot: path.join(scratch, 'fixture') });
  });
  afterEach(() => {
    setNativePreferenceIoTestFault({ point: null });
    if (fixture?.dbFixture?.db?.inTransaction) fixture.dbFixture.db.exec('ROLLBACK');
    fixture?.cleanup();
  });

  function readAuthority(dbWork) {
    const { db } = openAuthorityDatabase(fixture.authorityRoot);
    try { return dbWork(db); } finally { db.close(); }
  }

  function readRawAuthority(dbWork) {
    const db = new Database(path.join(fixture.authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
    try { return dbWork(db); } finally { db.close(); }
  }

  function rows() {
    return readAuthority(db => ({
      current: JSON.parse(db.prepare('SELECT value FROM authority_meta WHERE key=?').get(
        `care-preference-current-v1:${scopeKey({ authorityId: fixture.authority.authorityId, terrariumId: fixture.terrariumId })}`
      ).value),
      pending: db.prepare('SELECT value FROM authority_meta WHERE key=?').get('care-custody-pending-v1')
    }));
  }

  test('native setter writes the actual successor, exact replay is TOOLS_NOOP, and a new same-unit ID replaces again', async () => {
    const initial = fs.readFileSync(fixture.preferencePath);
    const genesis = JSON.parse(readAuthority(db => db.prepare(
      'SELECT allocation_record_json FROM authority_enrollments WHERE terrarium_id=?'
    ).get(fixture.terrariumId).allocation_record_json)).preferenceGenesis;
    const genStat = fs.lstatSync(fixture.preferencePath, { bigint: true });
    const initialBaselineAcquisitions = fixture.fileFixture.costs.careCustody.lockEvents.baselineAcquisitions;
    const genesisRecordDigest = rows().current.recordDigest;
    const first = await fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 101, 'cm'));
    expect(first).toMatchObject({ status: 'NATIVE_COMMITTED', replayed: false, preferred_unit: 'cm',
      context_epoch: genesis.nativeContextEpoch });
    expect(fixture.fileFixture.costs.careCustody.lockEvents.baselineAcquisitions - initialBaselineAcquisitions).toBe(1);
    const firstBytes = fs.readFileSync(fixture.preferencePath);
    expect(JSON.parse(firstBytes.toString('utf8')).residents[fixture.residentActive].unit).toBe('cm');
    expect(firstBytes.includes(Buffer.from('operation_id'))).toBe(false);
    expect(fs.readFileSync(genesis.allocation.retainedPath)).toEqual(initial);
    expect(fs.lstatSync(genesis.allocation.retainedPath).nlink).toBe(1);
    expect(fs.lstatSync(fixture.preferencePath).nlink).toBe(2);
    const afterFirst = rows();
    expect(afterFirst.current.preferenceVersion).toBe('2');
    expect(afterFirst.current.publication).toMatchObject({ sequence: '1' });
    expect(afterFirst.pending).toBeUndefined();
    const currentRecord = JSON.parse(readAuthority(db => db.prepare(
      'SELECT value FROM authority_meta WHERE key=?'
    ).get(`care-preference-version-v1:${afterFirst.current.scopeKey}:2`).value));
    expect(currentRecord.payload).toMatchObject({
      preferenceVersion: '2', predecessorRecordDigest: genesisRecordDigest,
      nativeContextEpoch: genesis.nativeContextEpoch,
      request: preferenceRequest(fixture, 101, 'cm'), requestDigest: expect.any(String)
    });
    const snapshot = fixture.fileFixture.costs.careCustody.preference.nativeIO;
    const initialSetterCalls = fixture.fileFixture.costs.careCustody.preference.setterCalls;
    expect(initialSetterCalls).toBe(1);
    expect(snapshot).toMatchObject({ writeFileCalls: 1, tempFsyncCount: 1, parentFsyncCount: 1, renameCalls: 1 });
    const publicationLog = path.join(fixture.fileFixture.journalRoot, 'publications', 'publications.jsonl');
    const parsed = parsePilotPublicationsLogStrict(publicationLog);
    expect(parsed.publicationsMap.get('1')).toMatchObject({ kind: 'care_preference_replace', path: `${fixture.terrariumId}/care/resident-length-preferences.json` });
    const historicalCheckpoint = path.join(fixture.authorityRoot, 'care-preference-checkpoints', afterFirst.current.scopeKey, '2.json');
    const historicalCheckpointBytes = fs.readFileSync(historicalCheckpoint);

    const replay = await fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 101, 'cm'));
    expect(replay).toMatchObject({ status: 'TOOLS_NOOP', replayed: true, preferred_unit: 'cm', preferenceVersion: '2' });
    expect(fs.readFileSync(fixture.preferencePath)).toEqual(firstBytes);
    expect(rows().current).toEqual(afterFirst.current);
    expect(fixture.fileFixture.costs.careCustody.preference.nativeIO).toEqual(snapshot);
    expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(initialSetterCalls);
    expect(fixture.fileFixture.costs.careCustody.preference.nativeScopeSourceReads).toMatchObject({
      count: 2, bytes: expect.any(Number)
    });
    expect(parsePilotPublicationsLogStrict(publicationLog).lastSequence).toBe('1');

    const beforeSecondBaseline = fixture.fileFixture.costs.careCustody.lockEvents.baselineAcquisitions;
    const second = await fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 102, 'cm'));
    expect(second).toMatchObject({ status: 'NATIVE_COMMITTED', replayed: false, preferenceVersion: '3' });
    expect(fixture.fileFixture.costs.careCustody.lockEvents.baselineAcquisitions - beforeSecondBaseline).toBe(1);
    expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(initialSetterCalls + 1);
    const final = rows();
    expect(final.current.preferenceVersion).toBe('3');
    expect(final.current.recordDigest).not.toBe(afterFirst.current.recordDigest);
    expect(final.current.publication.sequence).toBe('2');
    const history = createCarePreferenceHistoryStore({ root: path.join(fixture.authorityRoot, 'care-preference-history') });
    const chain = history.verifyChain({ scopeKey: final.current.scopeKey, expectedTipVersion: '3', expectedTipDigest: final.current.manifestDigest });
    expect(chain.versions.map(version => version.version)).toEqual(['1', '2', '3']);
    expect(chain.versions[0].bytes).toEqual(initial);
    expect(chain.versions[1].bytes).toEqual(firstBytes);
    expect(chain.versions[2].bytes).toEqual(fs.readFileSync(fixture.preferencePath));
    expect(fs.readFileSync(historicalCheckpoint)).toEqual(historicalCheckpointBytes);
    expect(require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .assertAuthenticatedAllocationFile({ authority: fixture.authority,
        enrollmentOrState: fixture.enrollment, filePath: fixture.preferencePath }))
      .toMatchObject({ authenticated: true, role: 'care_preference_current', version: '3' });
    expect(fs.lstatSync(fixture.preferencePath).ino).not.toBe(genStat.ino);
  });

  test('preference IDs conflict with native append IDs and verified length seed IDs before setter effects', async () => {
    const seedRequest = preferenceRequest(fixture, 501, 'cm');
    await expect(fixture.fileFixture.cohort.replaceLengthPreference({
      ...seedRequest, operationId: '00000000-0000-4000-8000-00000000c002'
    })).rejects.toMatchObject({ reason: 'CARE_OPERATION_ID_CONFLICT' });
    expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(0);

    await fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 502, 'cm'));
    await expect(fixture.fileFixture.cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId,
      residentId: fixture.residentActive, recordId: null,
      body: careBody({ operationId: '123e4567-e89b-42d3-a456-000000000502',
        contextEpoch: fixture.fileContext.registry.contexts[fixture.terrariumId] })
    })).rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_OPERATION_ID_CONFLICT' });
    expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(1);
    expect(readAuthority(db => db.prepare('SELECT value FROM authority_meta WHERE key=?')
      .get('care-custody-pending-v1'))).toBeUndefined();
  });

  test('a request epoch different from the live native and signed genesis epoch refuses before reservation', async () => {
    const original = fs.readFileSync(fixture.preferencePath);
    const request = preferenceRequest(fixture, 503, 'cm');
    const stale = { ...request, body: { ...request.body, context_epoch: 'f'.repeat(64) } };
    await expect(fixture.fileFixture.cohort.replaceLengthPreference(stale)).rejects.toMatchObject({
      code: 'LENGTH_EPOCH_CONFLICT', reason: 'NATIVE_CONTEXT_EPOCH_MISMATCH'
    });
    expect(fs.readFileSync(fixture.preferencePath)).toEqual(original);
    expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(0);
    expect(readAuthority(db => db.prepare('SELECT value FROM authority_meta WHERE key=?')
      .get('care-custody-pending-v1'))).toBeUndefined();
  });

  test('SQL opened after native parent sync blocks every following durable effect and leaves exact pending bytes', async () => {
    let injected = false;
    setNativePreferenceIoTestFault({
      point: 'after_parent_sync',
      onCrash: () => { fixture.dbFixture.db.exec('BEGIN IMMEDIATE'); injected = true; }
    });
    await expect(fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 601, 'cm')))
      .rejects.toMatchObject({ code: 'SOURCE_TRANSACTION_ACTIVE' });
    expect(injected).toBe(true);
    expect(fixture.dbFixture.db.inTransaction).toBe(true);
    const pending = readAuthority(db => JSON.parse(db.prepare('SELECT value FROM authority_meta WHERE key=?')
      .get('care-custody-pending-v1').value));
    expect(pending).toMatchObject({ phase: 'RENAMED', operationId: preferenceRequest(fixture, 601, 'cm').operationId,
      prepared: { byteLength: expect.any(Number), objectHash: expect.any(String), bytesBase64: expect.any(String) } });
    const prepared = Buffer.from(pending.prepared.bytesBase64, 'base64');
    expect(prepared.length).toBe(pending.prepared.byteLength);
    expect(require('crypto').createHash('sha256').update(prepared).digest('hex')).toBe(pending.prepared.objectHash);
    expect(fs.readFileSync(fixture.preferencePath)).toEqual(prepared);
    expect(readAuthority(db => db.prepare('SELECT value FROM authority_meta WHERE key=?')
      .get(`care-preference-current-v1:${scopeKey({ authorityId: fixture.authority.authorityId, terrariumId: fixture.terrariumId })}`)
      .value)).toContain('"preferenceVersion":"1"');
    expect(readAuthority(db => db.prepare('SELECT value FROM authority_meta WHERE key=?')
      .get(`care-preference-version-v1:${scopeKey({ authorityId: fixture.authority.authorityId, terrariumId: fixture.terrariumId })}:2`))).toBeUndefined();
    expect(parsePilotPublicationsLogStrict(path.join(fixture.fileFixture.journalRoot, 'publications', 'publications.jsonl')).lastSequence)
      .toBe('0');
  }, 15000);

  test('a real authority-meta CURRENT CAS race keeps signed successor/publication residue and the shared pending blocker', async () => {
    const currentKey = `care-preference-current-v1:${scopeKey({
      authorityId: fixture.authority.authorityId, terrariumId: fixture.terrariumId
    })}`;
    let raced = false;
    setNativePreferenceIoTestFault({
      point: 'after_parent_sync',
      onCrash: () => {
        const { db } = openAuthorityDatabase(fixture.authorityRoot);
        try {
          const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(currentKey);
          const current = JSON.parse(row.value);
          current.recordDigest = 'f'.repeat(64);
          const result = db.prepare('UPDATE authority_meta SET value=? WHERE key=? AND value=?')
            .run(canonicalJson(current), currentKey, row.value);
          if (Number(result.changes) !== 1) throw new Error('Test CURRENT race did not update the exact metadata row');
          raced = true;
        } finally { db.close(); }
      }
    });
    const original = fs.readFileSync(fixture.preferencePath);
    await expect(fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 602, 'cm')))
      .rejects.toMatchObject({ reason: 'CURRENT_CAS' });
    expect(raced).toBe(true);
    expect(fs.readFileSync(fixture.preferencePath)).not.toEqual(original);
    expect(readAuthority(db => JSON.parse(db.prepare('SELECT value FROM authority_meta WHERE key=?')
      .get(currentKey).value).preferenceVersion)).toBe('1');
    const pending = readAuthority(db => JSON.parse(db.prepare('SELECT value FROM authority_meta WHERE key=?')
      .get('care-custody-pending-v1').value));
    expect(pending).toMatchObject({ phase: 'PUBLISHED', operationId: preferenceRequest(fixture, 602, 'cm').operationId,
      publication: { sequence: '1', digest: expect.any(String), checkpointSha256: expect.any(String) } });
    expect(readAuthority(db => db.prepare('SELECT value FROM authority_meta WHERE key=?')
      .get(`care-preference-version-v1:${pending.scopeKey}:2`))).toBeDefined();
    expect(parsePilotPublicationsLogStrict(path.join(fixture.fileFixture.journalRoot, 'publications', 'publications.jsonl')).lastSequence)
      .toBe('1');
    expect(() => require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .assertAuthenticatedAllocationFile({ authority: fixture.authority,
        enrollmentOrState: fixture.enrollment, filePath: fixture.preferencePath }))
      .toThrow(expect.objectContaining({ code: 'CARE_AUTHORITY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' }));
  });

  test('an exact-owned intent cleanup failure never clears the pending blocker', async () => {
    const operation = preferenceRequest(fixture, 603, 'cm');
    const intentPath = path.join(fixture.fileFixture.journalRoot, 'intents', `${operation.operationId}.json`);
    const originalUnlink = fs.unlinkSync.bind(fs);
    const unlinkError = Object.assign(new Error('injected preference intent cleanup failure'), { code: 'EIO' });
    const spy = jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      if (path.resolve(String(target)) === path.resolve(intentPath)) throw unlinkError;
      return originalUnlink(target);
    });
    try {
      await expect(fixture.fileFixture.cohort.replaceLengthPreference(operation))
        .rejects.toMatchObject({ code: 'EIO', message: unlinkError.message });
      const current = rows().current;
      expect(current.preferenceVersion).toBe('2');
      expect(JSON.parse(rows().pending.value)).toMatchObject({
        phase: 'CURRENT_COMMITTED', operationId: operation.operationId
      });
      expect(fs.readFileSync(intentPath, 'utf8')).toContain(operation.operationId);
      expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(1);
      expect(() => require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
        .assertAuthenticatedAllocationFile({ authority: fixture.authority,
          enrollmentOrState: fixture.enrollment, filePath: fixture.preferencePath }))
        .toThrow(expect.objectContaining({ code: 'CARE_AUTHORITY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' }));
    } finally { spy.mockRestore(); }
  });

  test('a real reservation constraint failure releases the owner cap without deleting or leaving pending', async () => {
    const pendingKey = 'care-custody-pending-v1';
    const { db } = openAuthorityDatabase(fixture.authorityRoot);
    try {
      db.exec(`CREATE TRIGGER reject_preference_reservation BEFORE INSERT ON authority_meta
        WHEN NEW.key='${pendingKey}' BEGIN SELECT RAISE(ABORT, 'injected reservation constraint'); END;`);
    } finally { db.close(); }
    const original = fs.readFileSync(fixture.preferencePath);
    const baselineAcquisitions = fixture.fileFixture.costs.careCustody.lockEvents.baselineAcquisitions;
    await expect(fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 604, 'cm')))
      .rejects.toMatchObject({ code: 'SQLITE_CONSTRAINT_TRIGGER', message: 'injected reservation constraint' });
    expect(readRawAuthority(db => db.prepare('SELECT value FROM authority_meta WHERE key=?').get(pendingKey))).toBeUndefined();
    expect(fs.readFileSync(fixture.preferencePath)).toEqual(original);
    expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(0);
    expect(fixture.fileFixture.costs.careCustody.lockEvents.baselineAcquisitions).toBe(baselineAcquisitions);
    expect(fs.readdirSync(path.join(fixture.fileFixture.journalRoot, 'intents'))).toEqual([]);

    const raw = new Database(path.join(fixture.authorityRoot, 'authority.db'));
    try { raw.exec('DROP TRIGGER reject_preference_reservation'); } finally { raw.close(); }
    await expect(fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 605, 'cm')))
      .resolves.toMatchObject({ status: 'NATIVE_COMMITTED', preferenceVersion: '2' });
  }, 15000);

  test('pending reservation readback mismatch preserves durable pending and releases its private owner cap', async () => {
    const pendingKey = 'care-custody-pending-v1';
    const { db } = openAuthorityDatabase(fixture.authorityRoot);
    try {
      db.exec(`CREATE TRIGGER corrupt_preference_reservation AFTER INSERT ON authority_meta
        WHEN NEW.key='${pendingKey}' BEGIN UPDATE authority_meta SET value='{}' WHERE key=NEW.key; END;`);
    } finally { db.close(); }
    const original = fs.readFileSync(fixture.preferencePath);
    const currentKey = `care-preference-current-v1:${scopeKey({
      authorityId: fixture.authority.authorityId, terrariumId: fixture.terrariumId
    })}`;
    const current = readRawAuthority(db => JSON.parse(db.prepare('SELECT value FROM authority_meta WHERE key=?').get(currentKey).value));
    const publicationsPath = path.join(fixture.fileFixture.journalRoot, 'publications', 'publications.jsonl');
    const publications = fs.readFileSync(publicationsPath);
    await expect(fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 606, 'cm')))
      .rejects.toMatchObject({ code: 'CARE_PREFERENCE_RECORD_REFUSED', reason: 'PENDING_RESERVATION_READBACK' });
    expect(readRawAuthority(db => db.prepare('SELECT value FROM authority_meta WHERE key=?').get(pendingKey).value)).toBe('{}');
    expect(fs.readFileSync(fixture.preferencePath)).toEqual(original);
    expect(readRawAuthority(db => JSON.parse(db.prepare('SELECT value FROM authority_meta WHERE key=?').get(currentKey).value)))
      .toEqual(current);
    expect(fs.readFileSync(publicationsPath)).toEqual(publications);
    expect(fs.readdirSync(path.join(fixture.fileFixture.journalRoot, 'intents'))).toEqual([]);
    expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(0);
    expect(() => require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .assertAuthenticatedAllocationFile({ authority: fixture.authority,
        enrollmentOrState: fixture.enrollment, filePath: fixture.preferencePath }))
      .toThrow(expect.objectContaining({ code: 'CARE_AUTHORITY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' }));
  }, 15000);

  test('one baseline cadence remains held at successor anchor and intent settlement boundaries', async () => {
    const lockPath = path.join(fixture.fileFixture.roots.N, fixture.terrariumId,
      'enclosure_baseline.json.mutation-lock');
    const currentScope = scopeKey({ authorityId: fixture.authority.authorityId, terrariumId: fixture.terrariumId });
    const anchorPath = path.join(fixture.authorityRoot, 'allocations', 'length-preference', currentScope, '2.allocation');
    const intentPath = path.join(fixture.fileFixture.journalRoot, 'intents',
      `${preferenceRequest(fixture, 607, 'cm').operationId}.json`);
    const originalLink = fs.linkSync.bind(fs);
    const originalUnlink = fs.unlinkSync.bind(fs);
    let anchorLockAttempt = null;
    let intentLockAttempt = null;
    const requestLock = label => withFileMutationLock(lockPath, () => label, { fsImpl: fs })
      .then(() => 'ACQUIRED', error => error.code);
    const linkSpy = jest.spyOn(fs, 'linkSync').mockImplementation((source, target) => {
      if (path.resolve(String(target)) === path.resolve(anchorPath)) anchorLockAttempt ||= requestLock('anchor');
      return originalLink(source, target);
    });
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      if (path.resolve(String(target)) === path.resolve(intentPath)) intentLockAttempt ||= requestLock('intent');
      return originalUnlink(target);
    });
    try {
      await expect(fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 607, 'cm')))
        .resolves.toMatchObject({ status: 'NATIVE_COMMITTED', preferenceVersion: '2' });
      expect(await anchorLockAttempt).toBe('FILE_LOCK_BUSY');
      expect(await intentLockAttempt).toBe('FILE_LOCK_BUSY');
    } finally { linkSpy.mockRestore(); unlinkSpy.mockRestore(); }
  });
});
