'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createV11PreferenceFixture, weightPreferenceRequest } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-fixtures');
const { openAuthorityDatabase } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-store');
const { assertWeightPreparedDelta } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-preference-execution');
const { runNativeWeightPreference } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-weight-preference');
const { createCareScope } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-care');
const { createWeightPreferenceFsAdapter } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-fs-adapter');
const { createLengthPreferenceNativeIo } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-native-io');

describe('BW-C20 weight preference integrity refusals and semantic postimage guard', () => {
  let scratchRoot;
  let fixture;

  beforeEach(async () => {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v11-weight-integrity-'));
    fs.chmodSync(scratchRoot, 0o700);
    fixture = await createV11PreferenceFixture({ scratchRoot: path.join(scratchRoot, 'fixture') });
  });

  afterEach(() => {
    if (fixture?.dbFixture?.db?.inTransaction) fixture.dbFixture.db.exec('ROLLBACK');
    fixture?.cleanup();
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  });

  async function rejected(work) {
    try { await work(); } catch (error) { return error; }
    throw new Error('Expected refusal');
  }

  function allocation() {
    const { db } = openAuthorityDatabase(fixture.authorityRoot);
    try {
      return JSON.parse(db.prepare('SELECT allocation_record_json FROM authority_enrollments WHERE terrarium_id=?')
        .get(fixture.terrariumId).allocation_record_json);
    } finally { db.close(); }
  }

  function fileTreeSnapshot(root) {
    const result = new Map();
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const target = path.join(dir, entry.name);
        const relative = path.relative(root, target);
        const stat = fs.lstatSync(target);
        if (stat.isSymbolicLink()) {
          result.set(relative, `symlink:${fs.readlinkSync(target)}`);
        } else if (stat.isDirectory()) {
          result.set(`${relative}/`, 'directory');
          walk(target);
        } else if (stat.isFile()) {
          result.set(relative, fs.readFileSync(target));
        }
      }
    };
    walk(root);
    return result;
  }

  test('prepared document permits only the selected resident unit delta', () => {
    const request = {
      workflow: 'weight_unit_preference', operationId: '123e4567-e89b-42d3-a456-000000000901',
      terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      body: { context_epoch: fixture.fileContext.registry.contexts[fixture.terrariumId], unit: 'kg' }
    };
    const before = {
      version: 1,
      future_field: { preserve: true },
      residents: {
        [fixture.residentActive]: { unit: 'g', target: { lower: '100', unit: 'g', upper: '250' }, note: 'keep' },
        [fixture.residentArchived]: { unit: 'oz', target: { lower: '1', unit: 'oz', upper: '2' } }
      }
    };
    const validAfter = {
      ...before,
      residents: {
        ...before.residents,
        [fixture.residentActive]: { ...before.residents[fixture.residentActive], unit: 'kg' }
      }
    };
    expect(() => assertWeightPreparedDelta(Buffer.from(JSON.stringify(before)), Buffer.from(JSON.stringify(validAfter)), request)).not.toThrow();

    const otherResidentChanged = {
      ...validAfter,
      residents: {
        ...validAfter.residents,
        [fixture.residentArchived]: { ...validAfter.residents[fixture.residentArchived], unit: 'lb' }
      }
    };
    expect(() => assertWeightPreparedDelta(
      Buffer.from(JSON.stringify(before)), Buffer.from(JSON.stringify(otherResidentChanged)), request
    )).toThrow(expect.objectContaining({ reason: 'WEIGHT_PREPARED_DELTA' }));

    const targetChanged = {
      ...validAfter,
      residents: {
        ...validAfter.residents,
        [fixture.residentActive]: { ...validAfter.residents[fixture.residentActive], target: { lower: '150', unit: 'g', upper: '250' } }
      }
    };
    expect(() => assertWeightPreparedDelta(
      Buffer.from(JSON.stringify(before)), Buffer.from(JSON.stringify(targetChanged)), request
    )).toThrow(expect.objectContaining({ reason: 'WEIGHT_PREPARED_DELTA' }));
  });

  test.each([
    ['invalid unit', request => ({ ...request, body: { ...request.body, unit: 'mm' } })],
    ['non-canonical UUID', request => ({ ...request, operationId: '123e4567-e89b-12d3-a456-426614174001' })],
    ['wrong workflow', request => ({ ...request, workflow: 'length_preference' })],
    ['wrong epoch', request => ({ ...request, body: { ...request.body, context_epoch: 'f'.repeat(64) } })],
    ['extra body operation field', request => ({ ...request, body: { ...request.body, operation_id: request.operationId } })]
  ])('refuses %s with no source/retained mutation or setter call', async (_label, mutate) => {
    const before = fs.readFileSync(fixture.weightPreferencePath);
    const retainedPath = allocation().weightPreferenceGenesis.allocation.retainedPath;
    const retained = fs.readFileSync(retainedPath);
    const setters = fixture.fileFixture.costs.careCustody.preference.setterCalls;
    const req = mutate(weightPreferenceRequest(fixture, 910, 'kg'));
    const error = await rejected(() => fixture.fileFixture.cohort.replaceWeightUnitPreference(req));
    expect(error).toBeDefined();
    expect(fs.readFileSync(fixture.weightPreferencePath)).toEqual(before);
    expect(fs.readFileSync(retainedPath)).toEqual(retained);
    expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(setters);
  });

  test('missing enrolled preference source refuses instead of creating a born file', async () => {
    const enrolledBytes = fs.readFileSync(fixture.weightPreferencePath);
    const retainedPath = allocation().weightPreferenceGenesis.allocation.retainedPath;
    const retainedBytes = fs.readFileSync(retainedPath);
    fs.unlinkSync(fixture.weightPreferencePath);
    const error = await rejected(() => fixture.fileFixture.cohort.replaceWeightUnitPreference(weightPreferenceRequest(fixture, 920, 'kg')));
    expect(error).toBeDefined();
    expect(fs.existsSync(fixture.weightPreferencePath)).toBe(false);
    expect(fs.readFileSync(retainedPath)).toEqual(retainedBytes);
    expect(enrolledBytes.length).toBeGreaterThan(0);
  });

  test('SQL transaction and forged baseline lock refuse before source effects', async () => {
    const sourceBytes = fs.readFileSync(fixture.weightPreferencePath);
    const authorityBytes = fs.readFileSync(path.join(fixture.authorityRoot, 'authority.db'));
    fixture.dbFixture.db.exec('BEGIN IMMEDIATE');
    const sourceTxError = await rejected(() => fixture.fileFixture.cohort.replaceWeightUnitPreference(weightPreferenceRequest(fixture, 930, 'oz')));
    expect(sourceTxError.code).toBeDefined();
    fixture.dbFixture.db.exec('ROLLBACK');
    expect(fs.readFileSync(fixture.weightPreferencePath)).toEqual(sourceBytes);

    const nativeIo = createLengthPreferenceNativeIo({ sourcePath: fixture.weightPreferencePath, operation: 'weight_unit_preference' });
    const adapter = createWeightPreferenceFsAdapter({
      sourcePath: fixture.weightPreferencePath,
      retainedPath: allocation().weightPreferenceGenesis.allocation.retainedPath,
      expectedDev: String(fs.lstatSync(fixture.weightPreferencePath, { bigint: true }).dev),
      expectedIno: String(fs.lstatSync(fixture.weightPreferencePath, { bigint: true }).ino),
      assertBoundary() {}, onIntent() {}, onTempCreated() {}, onPrepared() {}, onTempSynced() {},
      onRenamed() {}, onParentSynced() {}, onOwnedCleanup() {}, fsImpl: nativeIo.fs
    });
    const scope = createCareScope({ roots: fixture.fileContext.roots, terrariumId: fixture.terrariumId, errorPrefix: 'WEIGHT' });
    await expect(runNativeWeightPreference({
      scope, adapter, nativeIo, lockPath: path.join(path.dirname(fixture.authorityRoot), 'foreign.mutation-lock'),
      assertPin() {}, request: weightPreferenceRequest(fixture, 931, 'oz')
    })).rejects.toThrow(/foreign baseline lock/);
    expect(fs.readFileSync(fixture.weightPreferencePath)).toEqual(sourceBytes);
    expect(fs.readFileSync(path.join(fixture.authorityRoot, 'authority.db'))).toEqual(authorityBytes);
  });

  test('foreign temp residue remains intact and subsequent pending refusal does not alter the observed tree', async () => {
    const sourceBytes = fs.readFileSync(fixture.weightPreferencePath);
    const parent = path.dirname(fixture.weightPreferencePath);
    const foreignBytes = Buffer.from('foreign-unowned-temp');
    const originalOpen = fs.openSync;
    let foreignTemp = null;
    let injected = false;
    jest.spyOn(fs, 'openSync').mockImplementation(function(target, flags, ...args) {
      const exclusiveTemp = typeof target === 'string' && target.startsWith('/proc/self/fd/') &&
        typeof flags === 'number' && (flags & fs.constants.O_CREAT) !== 0 && (flags & fs.constants.O_EXCL) !== 0;
      if (exclusiveTemp && !injected) {
        injected = true;
        const leaf = target.slice(target.lastIndexOf('/') + 1);
        foreignTemp = path.join(parent, leaf);
        const fd = originalOpen.call(fs, target, flags, ...args);
        try { fs.writeSync(fd, foreignBytes); } finally { fs.closeSync(fd); }
      }
      return originalOpen.call(fs, target, flags, ...args);
    });

    const firstError = await rejected(() => fixture.fileFixture.cohort.replaceWeightUnitPreference(weightPreferenceRequest(fixture, 940, 'kg')));
    jest.restoreAllMocks();
    expect(firstError).toBeDefined();
    expect(injected).toBe(true);
    expect(fs.readFileSync(foreignTemp)).toEqual(foreignBytes);
    expect(fs.readFileSync(fixture.weightPreferencePath)).toEqual(sourceBytes);
    const afterFirst = fileTreeSnapshot(path.dirname(fixture.authorityRoot));

    const secondError = await rejected(() => fixture.fileFixture.cohort.replaceWeightUnitPreference(weightPreferenceRequest(fixture, 941, 'oz')));
    expect(secondError.reason).toBe('PENDING_UNCERTAIN_APPEND');
    const afterSecond = fileTreeSnapshot(path.dirname(fixture.authorityRoot));
    expect([...afterSecond.keys()]).toEqual([...afterFirst.keys()]);
    for (const [key, bytes] of afterFirst) {
      const actual = afterSecond.get(key);
      if (Buffer.isBuffer(bytes)) expect(actual.equals(bytes)).toBe(true);
      else expect(actual).toBe(bytes);
    }
    expect(path.dirname(foreignTemp)).toBe(parent);
  });

  test('recovery refuses v11 weight preference pending/intent as uncertain and never auto-clears it', async () => {
    // The exact foreign-temp test above creates an uncertain intent. This scenario verifies
    // cold preflight refuses an existing v11 intent and leaves it for explicit future policy.
    const sourceBytes = fs.readFileSync(fixture.weightPreferencePath);
    const intentDir = path.join(fixture.fileContext.journalRoot, 'intents');
    const intent = {
      transactionId: '123e4567-e89b-42d3-a456-000000000950',
      kind: 'care_weight_unit_preference_replace', workflow: 'weight_unit_preference',
      state: 'PREPARED', root: 'N',
      path: `${fixture.terrariumId}/care/resident-weight-preferences.json`,
      requestDigest: 'a'.repeat(64), expectedCurrent: null, scopeKey: 'untrusted', toVersion: '2'
    };
    const intentPath = path.join(intentDir, `${intent.transactionId}.json`);
    fs.writeFileSync(intentPath, `${JSON.stringify(intent)}\n`, { mode: 0o600, flag: 'wx' });
    const intentBytes = fs.readFileSync(intentPath);
    const error = await rejected(() => fixture.fileFixture.cohort.replaceWeightUnitPreference(weightPreferenceRequest(fixture, 951, 'lb')));
    expect(error.code).toBeDefined();
    expect(fs.readFileSync(intentPath)).toEqual(intentBytes);
    expect(fs.readFileSync(fixture.weightPreferencePath)).toEqual(sourceBytes);
  });
});
