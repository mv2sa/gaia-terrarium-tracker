'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { makeFixture } = require('./helpers/release-reservation-v2-fixture');
const { seedV1Evidence, seedV2Evidence, sourceOperation,
  operationAccepted } = require('./helpers/release-reservation-v2-native-seeds');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { inspectReservationLineage, assertReservationLineageAvailable } = require('../scripts/delivery/release-reservation-v2-lineage');
const { createReleaseReservationV2Store } = require('../scripts/delivery/release-reservation-v2-store');

function caught(fn) {
  try { fn(); } catch (error) { return error; }
  return null;
}

describe('inactive release-reservation-v2 cross-version lineage', () => {
  let fixture;
  beforeEach(() => {
    fixture = makeFixture();
    fixture.commitReservation();
  });
  afterEach(() => { if (fixture) fs.rmSync(fixture.root, { recursive: true, force: true }); });

  test('a failed unmerged validation does not consume F, while a verified v1 squash does', () => {
    const evidence = seedV1Evidence(fixture);
    sourceOperation(fixture, evidence, fixture.candidate, { outcome: 'rejected' });
    expect(assertReservationLineageAvailable({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId }).exhausted).toBe(false);

    const verified = seedV1Evidence(fixture, { candidate: fixture.candidate });
    sourceOperation(fixture, verified, fixture.candidate);
    const error = caught(() => assertReservationLineageAvailable({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId }));
    expect(error).toBeInstanceOf(Error);
    expect(error.category).toBe('lineage-exhausted');
  });

  test('a reservation merge registered under an alternate anchor still exhausts the same canonical repository and F', () => {
    const alternate = fixture.registerAlternateRoot();
    const evidence = seedV1Evidence(fixture, { anchor: alternate });
    sourceOperation(fixture, evidence, fixture.candidate);
    const observation = inspectReservationLineage({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId });
    expect(observation.exhausted).toBe(true);
    expect(observation.reservationMerges).toHaveLength(1);
    expect(observation.reservationMerges[0].anchorId).toBe(alternate.anchorId);
  });

  test('a synthetic native v2 merge under an alternate anchor also exhausts the v1 F transition', () => {
    const alternate = fixture.registerAlternateRoot();
    const { evidence } = seedV2Evidence(fixture, { anchor: alternate });
    sourceOperation(fixture, evidence, fixture.candidate);
    const observation = inspectReservationLineage({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId });
    expect(observation.exhausted).toBe(true);
    expect(observation.reservationMerges).toHaveLength(1);
    expect(observation.reservationMerges[0]).toMatchObject({
      acceptanceClass: 'release-reservation-v2', anchorId: alternate.anchorId
    });
  });

  test('a verified terminal v1 closeout remains exhausted and is not reopened', () => {
    const evidence = seedV1Evidence(fixture, { acceptanceClass: 'project-closeout-v1' });
    sourceOperation(fixture, evidence, fixture.candidate);
    const observation = inspectReservationLineage({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId });
    expect(observation.exhausted).toBe(true);
    expect(observation.terminalCloseoutMerges).toHaveLength(1);
  });

  test.each(['pending', 'unknown'])('relevant %s source effects refuse instead of becoming available', state => {
    const evidence = seedV1Evidence(fixture);
    const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
    const pin = { repo: 'owner/repo', head: evidence.head, tree: evidence.tree,
      branch: 'pending-reservation', base: 'master', baseOid: fixture.sourceCommit };
    const handle = journal.begin('merge', pin, 49, `pending-${state}`, operationAccepted(evidence),
      { policy: 'local-independent-v1', artifactDigest: fixture.sha('pending review') });
    handle.intent();
    if (state === 'unknown') handle.finish('unknown');
    const error = caught(() => assertReservationLineageAvailable({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId }));
    expect(error).toBeInstanceOf(Error);
    expect(error.category).toBe('lineage-unavailable');
  });

  test('a relevant source operation without native evidence is not repaired or ignored', () => {
    const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
    const pin = { repo: 'owner/repo', head: fixture.candidate.head, tree: fixture.candidate.tree,
      branch: 'missing-evidence', base: 'master', baseOid: fixture.sourceCommit };
    const missing = journal.begin('merge', pin, 49, 'missing-reservation-registration', {
      runId: crypto.randomUUID(), fingerprint: fixture.sha('unregistered'), candidateTree: fixture.candidate.tree,
      comparisonBase: fixture.sourceCommit, policy: 'release-reservation-v2', receiptId: 'e'.repeat(64)
    }, { policy: 'local-independent-v1', artifactDigest: fixture.sha('missing review') });
    missing.intent();
    const missingError = caught(() => inspectReservationLineage({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId }));
    expect(missingError).toBeInstanceOf(Error);
    expect(missingError.category).toBe('lineage-unavailable');
    missing.finish('rejected');
    missing.close();
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
  });

  test('contradictory local squash objects refuse without rewriting the native verified operation', () => {
    const evidence = seedV1Evidence(fixture);
    const bad = sourceOperation(fixture, evidence, fixture.candidate, { wrongParent: true });
    const squashError = caught(() => inspectReservationLineage({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId }));
    expect(squashError).toBeInstanceOf(Error);
    expect(squashError.category).toBe('lineage-unavailable');
    expect(fixture.journal.read(bad.operationId).outcome).toBe('verified');
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
  });
});
