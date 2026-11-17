'use strict';

const fs = require('fs');
const path = require('path');
const { makeFixture } = require('./helpers/release-reservation-v2-fixture');
const { seedV2Evidence } = require('./helpers/release-reservation-v2-native-seeds');
const { createReleaseReservationV2Store, REGISTRY_NAME } = require('../scripts/delivery/release-reservation-v2-store');

describe('inactive release-reservation-v2 private record store', () => {
  let fixture;
  let records;
  afterEach(() => { if (fixture) fs.rmSync(fixture.root, { recursive: true, force: true }); });

  beforeEach(() => {
    fixture = makeFixture();
    fixture.commitReservation();
    records = seedV2Evidence(fixture);
  });

  test('uses a distinct canonical 0700 namespace and 0600 single-link data/marker files', () => {
    const store = createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs });
    expect(store.registryDir).toBe(path.join(fixture.commonDir, REGISTRY_NAME));
    expect(store.registryDir).not.toBe(fixture.store.registryDir);
    expect(fs.statSync(store.registryDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(store.qualificationsDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(store.evidenceDir).mode & 0o777).toBe(0o700);
    for (const [directory, id] of [[store.qualificationsDir, records.qualification.qualificationId],
      [store.evidenceDir, records.evidence.evidenceId]]) {
      for (const extension of ['json', 'complete']) {
        const stat = fs.lstatSync(path.join(directory, `${id}.${extension}`));
        expect(stat.isFile()).toBe(true);
        expect(stat.nlink).toBe(1);
        expect(stat.uid).toBe(process.getuid());
        expect(stat.mode & 0o777).toBe(0o600);
      }
    }
    expect(store.listEvidence()).toEqual([records.evidence.evidenceId]);
  });

  test('accepts only identical complete idempotent records and preserves separate v1 storage', () => {
    const store = createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs });
    expect(store.writeQualification(records.qualification)).toEqual({
      id: records.qualification.qualificationId, existing: true
    });
    expect(store.writeEvidence(records.evidence)).toEqual({ id: records.evidence.evidenceId, existing: true });
    expect(fixture.store.registryDir).toContain('delivery-admin-v1');
    expect(store.registryDir).toContain('release-reservation-v2');
  });

  test('refuses incomplete records without deleting, repairing or pruning the orphan', () => {
    const store = createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs });
    const orphanId = 'a'.repeat(64);
    const orphan = path.join(store.evidenceDir, `${orphanId}.json`);
    fs.writeFileSync(orphan, '{}', { flag: 'wx', mode: 0o600 });
    let error;
    try { store.listEvidence(); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(fs.existsSync(orphan)).toBe(true);
    expect(fs.existsSync(path.join(store.evidenceDir, `${orphanId}.complete`))).toBe(false);
  });

  test('a foreign or interrupted publisher lock is blocking and never adopted', () => {
    const store = createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs });
    fs.mkdirSync(path.join(store.registryDir, 'publisher.lock'), { mode: 0o700 });
    fs.writeFileSync(path.join(store.registryDir, 'publisher.lock', 'owner.json'),
      JSON.stringify({ version: 2, token: 'foreign' }), { flag: 'wx', mode: 0o600 });
    let error;
    try { store.listEvidence(); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(fs.existsSync(path.join(store.registryDir, 'publisher.lock'))).toBe(true);
    expect(fs.existsSync(path.join(store.evidenceDir, `${records.evidence.evidenceId}.json`))).toBe(true);
  });

  test('refuses a completion marker mismatch without rewriting the existing evidence', () => {
    const store = createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs });
    const marker = path.join(store.evidenceDir, `${records.evidence.evidenceId}.complete`);
    fs.writeFileSync(marker, '{}', { mode: 0o600 });
    let error;
    try { store.readEvidence(records.evidence.evidenceId); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(() => store.hasEvidence(records.evidence.evidenceId)).toThrow();
    expect(fs.readFileSync(marker, 'utf8')).toBe('{}');
  });

  test('missing evidence is absent while unsafe registries remain errors', () => {
    const store = createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs });
    expect(store.hasEvidence('a'.repeat(64))).toBe(false);
    fs.writeFileSync(path.join(store.evidenceDir, 'unknown'), 'unsafe', { flag: 'wx', mode: 0o600 });
    expect(() => store.hasEvidence(records.evidence.evidenceId)).toThrow();
  });

  test('exact schemas reject authority or acceptance-class escape fields', () => {
    const forged = { ...records.evidence, publish: true };
    let error;
    try { records.store.validateEvidenceSchema(forged); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(error.category).toBe('evidence-unavailable');
  });
});
