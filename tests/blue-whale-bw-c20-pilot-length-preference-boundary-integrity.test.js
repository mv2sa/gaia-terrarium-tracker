'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { openAuthorityDatabase } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-store');
const { parsePilotPublicationsLogStrict } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-journal');
const { setNativePreferenceIoTestFault } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-native-io');
const { createV9PreferenceFixture, preferenceRequest } = require('./helpers/bw-c20-preference-custody-fixtures');
const { careBody } = require('./helpers/bw-c20-care-fixtures');

function immutableBytes(root, prefix = '') {
  if (!fs.existsSync(root)) return {};
  const records = {};
  for (const name of fs.readdirSync(root).sort()) {
    const file = path.join(root, name);
    const relative = prefix ? `${prefix}/${name}` : name;
    if (fs.lstatSync(file).isDirectory()) Object.assign(records, immutableBytes(file, relative));
    else records[relative] = fs.readFileSync(file);
  }
  return records;
}

describe('BW-C20 ongoing ordinary-source proof during preference replacement', () => {
  let scratch;
  let fixture;

  beforeEach(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-pref-boundary-'));
    fs.chmodSync(scratch, 0o700);
    fixture = await createV9PreferenceFixture({ scratchRoot: path.join(scratch, 'fixture'), historyRows: 1 });
  });

  afterEach(() => {
    setNativePreferenceIoTestFault({ point: null });
    jest.restoreAllMocks();
    fixture?.cleanup();
    if (scratch) fs.rmSync(scratch, { recursive: true });
  });

  function authorityFacts() {
    const { db } = openAuthorityDatabase(fixture.authorityRoot);
    try {
      const allocation = JSON.parse(db.prepare('SELECT allocation_record_json FROM authority_enrollments WHERE terrarium_id=?')
        .get(fixture.terrariumId).allocation_record_json);
      const scope = allocation.preferenceGenesis.scopeKey;
      const current = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(`care-preference-current-v1:${scope}`).value;
      const catalogue = db.prepare('SELECT key,value FROM authority_meta ORDER BY key').all()
        .filter(row => row.key.startsWith(`care-preference-version-v1:${scope}:`));
      const pendingRow = db.prepare('SELECT value FROM authority_meta WHERE key=?').get('care-custody-pending-v1');
      return { allocation, scope, current, catalogue, pending: pendingRow ? JSON.parse(pendingRow.value) : null };
    } finally { db.close(); }
  }

  function journalTip() {
    return parsePilotPublicationsLogStrict(path.join(fixture.fileFixture.journalRoot, 'publications', 'publications.jsonl')).lastSequence;
  }

  function assertStoppedBeforeSuccessor(before, originalPreference, originalHistory) {
    const after = authorityFacts();
    expect(after.current).toBe(before.current);
    expect(after.catalogue).toEqual(before.catalogue);
    expect(after.pending).toMatchObject({ phase: 'RENAMED', workflow: 'length_preference' });
    const prepared = Buffer.from(after.pending.prepared.bytesBase64, 'base64');
    expect(fs.readFileSync(fixture.preferencePath)).toEqual(prepared);
    expect(prepared).not.toEqual(originalPreference);
    expect(fs.lstatSync(fixture.preferencePath).nlink).toBe(1);
    expect(fs.readFileSync(before.allocation.preferenceGenesis.allocation.retainedPath)).toEqual(originalPreference);
    expect(journalTip()).toBe('0');
    expect(immutableBytes(path.join(fixture.authorityRoot, 'care-preference-history'))).toEqual(originalHistory.preference);
    expect(immutableBytes(path.join(fixture.authorityRoot, 'care-history'))).toEqual(originalHistory.append);
    expect(fs.existsSync(path.join(fixture.authorityRoot, 'allocations', 'length-preference', before.scope, '2.allocation'))).toBe(false);
  }

  test.each(['weight', 'length', 'observation', 'database', 'root-sentinel'])('a cloned %s source after native parent sync cannot settle preference custody', async family => {
    const before = authorityFacts();
    const originalPreference = fs.readFileSync(fixture.preferencePath);
    const originalHistory = {
      preference: immutableBytes(path.join(fixture.authorityRoot, 'care-preference-history')),
      append: immutableBytes(path.join(fixture.authorityRoot, 'care-history'))
    };
    const target = family === 'weight' ? fixture.ledgerPath
      : family === 'length' ? fixture.lengthLedgerPath
        : family === 'observation' ? before.allocation.observations[0].sourcePath
          : family === 'database' ? before.allocation.db.sourcePath : before.allocation.roots.N.sentinel.sourcePath;
    const original = fs.readFileSync(target);
    const originalIno = fs.lstatSync(target, { bigint: true }).ino;
    let injected = false;
    setNativePreferenceIoTestFault({
      point: 'after_parent_sync',
      onCrash() {
        const replacement = `${target}.boundary-replacement`;
        fs.writeFileSync(replacement, original, { flag: 'wx', mode: 0o600 });
        fs.renameSync(replacement, target);
        injected = true;
      }
    });
    await expect(fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 810, 'cm')))
      .rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'SOURCE_PAIR_UNSAFE' });
    expect(injected).toBe(true);
    expect(fs.lstatSync(target, { bigint: true }).ino).not.toBe(originalIno);
    expect(fs.readFileSync(target)).toEqual(original);
    assertStoppedBeforeSuccessor(before, originalPreference, originalHistory);
  });

  test('same-inode ordinary ledger byte corruption after the lifecycle cannot pass a metadata-only boundary', async () => {
    const before = authorityFacts();
    const originalPreference = fs.readFileSync(fixture.preferencePath);
    const originalHistory = {
      preference: immutableBytes(path.join(fixture.authorityRoot, 'care-preference-history')),
      append: immutableBytes(path.join(fixture.authorityRoot, 'care-history'))
    };
    const original = fs.readFileSync(fixture.ledgerPath);
    const inode = fs.lstatSync(fixture.ledgerPath, { bigint: true }).ino;
    let injected = false;
    setNativePreferenceIoTestFault({
      point: 'after_parent_sync',
      onCrash() {
        const corrupted = Buffer.from(original);
        corrupted[0] = corrupted[0] === 0x7b ? 0x5b : 0x7b;
        fs.writeFileSync(fixture.ledgerPath, corrupted);
        injected = true;
      }
    });
    await expect(fixture.fileFixture.cohort.replaceLengthPreference(preferenceRequest(fixture, 811, 'cm')))
      .rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'HISTORY_SOURCE_HASH_MISMATCH' });
    expect(injected).toBe(true);
    expect(fs.lstatSync(fixture.ledgerPath, { bigint: true }).ino).toBe(inode);
    expect(fs.readFileSync(fixture.ledgerPath)).toHaveLength(original.length);
    expect(fs.readFileSync(fixture.ledgerPath)).not.toEqual(original);
    assertStoppedBeforeSuccessor(before, originalPreference, originalHistory);
  });

  test('v9 care refuses a missing journal ID guard rather than skipping cross-family ownership', async () => {
    const cohortModule = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
    const consume = cohortModule.consumeCareJournal;
    const before = authorityFacts();
    const originalWeight = fs.readFileSync(fixture.ledgerPath);
    const originalPreference = fs.readFileSync(fixture.preferencePath);
    let observed = false;
    jest.spyOn(cohortModule, 'consumeCareJournal').mockImplementation(cohort => {
      const genuine = consume(cohort);
      expect(genuine).toBeTruthy();
      observed = true;
      return Object.freeze({ ...genuine, assertOperationIdAvailable: null });
    });
    await expect(fixture.fileFixture.cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId,
      residentId: fixture.residentActive, recordId: null,
      body: careBody({ operationId: preferenceRequest(fixture, 812).operationId,
        contextEpoch: fixture.fileContext.registry.contexts[fixture.terrariumId] })
    })).rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_JOURNAL_INTERFACE' });
    expect(observed).toBe(true);
    expect(fs.readFileSync(fixture.ledgerPath)).toEqual(originalWeight);
    expect(fs.readFileSync(fixture.preferencePath)).toEqual(originalPreference);
    const after = authorityFacts();
    expect(after.current).toBe(before.current);
    expect(after.catalogue).toEqual(before.catalogue);
    expect(after.pending).toBeNull();
    expect(journalTip()).toBe('0');
  });
});
