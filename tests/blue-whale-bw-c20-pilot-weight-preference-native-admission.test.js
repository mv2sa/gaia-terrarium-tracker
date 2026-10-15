'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createV11PreferenceFixture, weightPreferenceRequest } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-fixtures');
const { openAuthorityDatabase } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-store');
const componentAuthority = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { sealV11Fixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-fixtures');

describe('BW-C20 genuine v11 native weight unit preference admission', () => {
  let scratchRoot;
  let fixture;

  beforeEach(async () => {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v11-weight-native-'));
    fs.chmodSync(scratchRoot, 0o700);
    fixture = await createV11PreferenceFixture({ scratchRoot: path.join(scratchRoot, 'fixture') });
  });

  afterEach(() => {
    if (fixture?.dbFixture?.db?.inTransaction) fixture.dbFixture.db.exec('ROLLBACK');
    fixture?.cleanup();
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  });

  function authorityRead(work) {
    const { db } = openAuthorityDatabase(fixture.authorityRoot);
    try { return work(db); } finally { db.close(); }
  }

  function preferenceCurrent() {
    const row = authorityRead(db => db.prepare('SELECT allocation_record_json FROM authority_enrollments WHERE terrarium_id=?')
      .get(fixture.terrariumId));
    const allocation = JSON.parse(row.allocation_record_json);
    const scopeKey = allocation.weightPreferenceGenesis.scopeKey;
    return authorityRead(db => JSON.parse(db.prepare('SELECT value FROM authority_meta WHERE key=?')
      .get(`care-weight-preference-current-v1:${scopeKey}`).value));
  }

  test('genuine service setter performs one atomic durable replacement with separate preference version', async () => {
    const initial = fs.readFileSync(fixture.weightPreferencePath);
    const allocation = authorityRead(db => JSON.parse(db.prepare('SELECT allocation_record_json FROM authority_enrollments WHERE terrarium_id=?')
      .get(fixture.terrariumId).allocation_record_json));
    const retainedInitial = fs.readFileSync(allocation.weightPreferenceGenesis.allocation.retainedPath);
    const before = fixture.fileFixture.costs.careCustody.preference.setterCalls;

    const result = await fixture.fileFixture.cohort.replaceWeightUnitPreference(weightPreferenceRequest(fixture, 101, 'kg'));
    expect(result).toMatchObject({
      status: 'NATIVE_COMMITTED', replayed: false, preferred_unit: 'kg', context_epoch: fixture.fileContext.registry.contexts[fixture.terrariumId],
      preferenceVersion: '2'
    });
    expect(fixture.fileFixture.costs.careCustody.preference.setterCalls - before).toBe(1);

    const current = preferenceCurrent();
    expect(current.preferenceVersion).toBe('2');
    expect(current.publication.sequence).toBeDefined();
    const postimage = fs.readFileSync(fixture.weightPreferencePath);
    expect(postimage.equals(initial)).toBe(false);
    expect(fs.readFileSync(fixture.weightPreferencePath)).toEqual(postimage);
    // The initial file is retained as the immutable genesis version.
    expect(fs.readFileSync(allocation.weightPreferenceGenesis.allocation.retainedPath)).toEqual(retainedInitial);
  });

  test('same-unit current UUID replay is read-only; a new UUID still invokes the setter once', async () => {
    const firstRequest = weightPreferenceRequest(fixture, 202, 'oz');
    const first = await fixture.fileFixture.cohort.replaceWeightUnitPreference(firstRequest);
    const committedBytes = fs.readFileSync(fixture.weightPreferencePath);
    const committedCurrent = preferenceCurrent();
    const afterFirst = fixture.fileFixture.costs.careCustody.preference.setterCalls;

    const replay = await fixture.fileFixture.cohort.replaceWeightUnitPreference(firstRequest);
    expect(replay).toMatchObject({ status: 'TOOLS_NOOP', replayed: true, preferred_unit: 'oz', preferenceVersion: '2' });
    expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(afterFirst);
    expect(fs.readFileSync(fixture.weightPreferencePath)).toEqual(committedBytes);
    expect(preferenceCurrent()).toEqual(committedCurrent);

    const newId = await fixture.fileFixture.cohort.replaceWeightUnitPreference(weightPreferenceRequest(fixture, 203, 'oz'));
    expect(newId).toMatchObject({ status: 'NATIVE_COMMITTED', replayed: false, preferenceVersion: '3' });
    expect(fixture.fileFixture.costs.careCustody.preference.setterCalls).toBe(afterFirst + 1);
  });

  test('cycles all four weight display units without rewriting weight ledger bytes', async () => {
    const ledgerBefore = fs.readFileSync(fixture.ledgerPath);
    const sequence = ['kg', 'oz', 'lb', 'g'];
    const results = [];
    for (let index = 0; index < sequence.length; index += 1) {
      results.push(await fixture.fileFixture.cohort.replaceWeightUnitPreference(
        weightPreferenceRequest(fixture, 300 + index, sequence[index])
      ));
    }
    expect(results.map(result => result.preferenceVersion)).toEqual(['2', '3', '4', '5']);
    expect(results.every(result => result.status === 'NATIVE_COMMITTED')).toBe(true);
    expect(fs.readFileSync(fixture.ledgerPath)).toEqual(ledgerBefore);
    expect(JSON.parse(fs.readFileSync(fixture.weightPreferencePath, 'utf8')).residents[fixture.residentActive].unit).toBe('g');
  });

  test('active and archived existing residents use the unchanged native API', async () => {
    const active = await fixture.fileFixture.cohort.replaceWeightUnitPreference(weightPreferenceRequest(fixture, 401, 'lb'));
    const archivedRequest = Object.freeze({
      workflow: 'weight_unit_preference',
      operationId: '123e4567-e89b-42d3-a456-000000000402',
      terrariumId: fixture.terrariumId,
      residentId: fixture.residentArchived,
      body: { context_epoch: fixture.fileContext.registry.contexts[fixture.terrariumId], unit: 'oz' }
    });
    const archived = await fixture.fileFixture.cohort.replaceWeightUnitPreference(archivedRequest);
    const doc = JSON.parse(fs.readFileSync(fixture.weightPreferencePath, 'utf8'));
    expect(active.status).toBe('NATIVE_COMMITTED');
    expect(archived.status).toBe('NATIVE_COMMITTED');
    expect(doc.residents[fixture.residentActive].unit).toBe('lb');
    expect(doc.residents[fixture.residentArchived].unit).toBe('oz');
  });

  test('v11 weight preference cold handoff reconstructs through the exact portable category and signed tip', async () => {
    await fixture.fileFixture.cohort.replaceWeightUnitPreference(weightPreferenceRequest(fixture, 450, 'oz'));
    const head = await sealV11Fixture(fixture, path.join(scratchRoot, 'staging'));
    expect(head.ordinal).toBe('1');
    fixture.fileFixture.cohort.close();

    const cold = await componentAuthority.bootstrapCareComponent({
      authorityRoot: fixture.authorityRoot,
      trustedPin: fixture.trustedPin,
      expectedTerrariumId: fixture.terrariumId
    });
    try {
      const proof = componentAuthority.readAuthenticatedProof({
        authority: cold.authority, expectedTerrariumId: fixture.terrariumId
      });
      expect(proof.signedEnrollment.payload.contractVersion).toBe(11);
      expect(proof.signedEnrollment.payload.weightPreferenceEnabled).toBe(true);
      expect(cold.fileContext.weightPreferenceEnabled).toBe(true);
      expect(fs.readFileSync(fixture.weightPreferencePath).toString('utf8'))
        .toContain(`"${fixture.residentActive}":{"unit":"oz"}`);
    } finally {
      cold.close();
    }
  });

  test('weight preference transaction UUID conflicts with the enrolled weight ledger writer', async () => {
    const sourceBytes = fs.readFileSync(fixture.weightPreferencePath);
    const ledgerBytes = fs.readFileSync(fixture.ledgerPath);
    const collision = Object.freeze({
      workflow: 'weight_unit_preference',
      operationId: '00000000-0000-4000-8000-00000000c001',
      terrariumId: fixture.terrariumId,
      residentId: fixture.residentActive,
      body: { context_epoch: fixture.fileContext.registry.contexts[fixture.terrariumId], unit: 'kg' }
    });
    await expect(fixture.fileFixture.cohort.replaceWeightUnitPreference(collision))
      .rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_OPERATION_ID_CONFLICT' });
    expect(fs.readFileSync(fixture.weightPreferencePath)).toEqual(sourceBytes);
    expect(fs.readFileSync(fixture.ledgerPath)).toEqual(ledgerBytes);
  });

  test('preference catalogue and source allocation remain v11 weight-only namespaced', () => {
    const allocation = authorityRead(db => JSON.parse(db.prepare('SELECT allocation_record_json FROM authority_enrollments WHERE terrarium_id=?')
      .get(fixture.terrariumId).allocation_record_json));
    expect(allocation.version).toBe(3);
    expect(allocation.weightPreferenceEnabled).toBe(true);
    expect(allocation.lengthEnabled).toBeUndefined();
    expect(allocation.lengthPreferenceEnabled).toBeUndefined();
    expect(allocation.weightPreferenceGenesis.path)
      .toBe(`${fixture.terrariumId}/care/resident-weight-preferences.json`);
  });
});
