'use strict';

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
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

  test('only the exact current live v2 precheck/intent record may be skipped', () => {
    const evidence = seedV2Evidence(fixture).evidence;
    const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
    const pin = { repo: 'owner/repo', head: evidence.head, tree: evidence.tree,
      branch: 'pending-reservation', base: 'master', baseOid: fixture.sourceCommit };
    const handle = journal.begin('push', pin, null, 'pending-v2-self', operationAccepted(evidence));
    const inFlight = { operationId: handle.operationId, evidenceId: evidence.evidenceId };
    expect(assertReservationLineageAvailable({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId, inFlight }).exhausted).toBe(false);
    handle.intent();
    expect(assertReservationLineageAvailable({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId, inFlight }).exhausted).toBe(false);
    expect(() => assertReservationLineageAvailable({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId }))
      .toThrow();
    expect(() => assertReservationLineageAvailable({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId,
      inFlight: { ...inFlight, operationId: 'f'.repeat(32) } })).toThrow();
    handle.finish('rejected');
    handle.close();
    expect(caught(() => assertReservationLineageAvailable({
      cwd: fixture.cwd, anchorId: fixture.anchor.anchorId, inFlight
    }))).toBeInstanceOf(Error);
  });

  test.each(['wrong evidence id', 'unknown outcome', 'rejected outcome', 'wrong head', 'wrong class'])('%s never qualifies for self-skip', state => {
    const evidence = state === 'wrong class'
      ? seedV1Evidence(fixture, { acceptanceClass: 'release-reservation-v1' })
      : seedV2Evidence(fixture).evidence;
    const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
    const pin = { repo: 'owner/repo', head: state === 'wrong head' ? 'f'.repeat(40) : evidence.head, tree: evidence.tree,
      branch: `pending-${state.replaceAll(' ', '-')}`, base: 'master', baseOid: fixture.sourceCommit };
    const accepted = operationAccepted(evidence);
    if (state === 'wrong class') accepted.policy = 'release-reservation-v1';
    const handle = journal.begin('push', pin, null, `pending-${state.replaceAll(' ', '-')}`, accepted);
    handle.intent();
    if (state.endsWith('outcome')) handle.finish(state.startsWith('unknown') ? 'unknown' : 'rejected');
    const inFlight = { operationId: handle.operationId,
      evidenceId: state === 'wrong evidence id' ? 'f'.repeat(64) : evidence.evidenceId };
    expect(caught(() => assertReservationLineageAvailable({
      cwd: fixture.cwd, anchorId: fixture.anchor.anchorId, inFlight
    }))).toBeInstanceOf(Error);
    handle.close();
  });

  test('matching an unrelated native operation ID refuses rather than ignoring it', () => {
    const evidence = seedV2Evidence(fixture).evidence;
    const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
    const pin = { repo: 'someone/else', head: evidence.head, tree: evidence.tree,
      branch: 'unrelated', base: 'master', baseOid: fixture.sourceCommit };
    const handle = journal.begin('push', pin, null, 'unrelated-self', operationAccepted(evidence));
    expect(caught(() => assertReservationLineageAvailable({
      cwd: fixture.cwd, anchorId: fixture.anchor.anchorId,
      inFlight: { operationId: handle.operationId, evidenceId: evidence.evidenceId }
    }))).toBeInstanceOf(Error);
    handle.close();
  });
  test('a missing operation ID cannot enter the real in-flight lineage verifier', () => {
    for (const inFlight of [{ evidenceId: 'a'.repeat(64) },
      { operationId: undefined, evidenceId: 'a'.repeat(64) },
      { operationId: '', evidenceId: 'a'.repeat(64) }]) {
      expect(caught(() => assertReservationLineageAvailable({
        cwd: fixture.cwd, anchorId: fixture.anchor.anchorId, inFlight
      }))).toMatchObject({ category: 'invalid-input' });
    }
  });

  test.each(['unknown-owner', 'cleanup-started'])('a current self operation with %s remains blocking', state => {
    const evidence = seedV2Evidence(fixture).evidence;
    const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
    const handle = journal.begin('push', { repo: 'owner/repo', head: evidence.head, tree: evidence.tree,
      branch: 'uncertain-self', base: 'master', baseOid: fixture.sourceCommit },
    null, 'uncertain-self', operationAccepted(evidence));
    const inFlight = { operationId: handle.operationId, evidenceId: evidence.evidenceId };
    const before = journal.status().find(record => record.operationId === handle.operationId);
    expect(before).toMatchObject({ outcome: null, ownerLiveness: 'alive', coordinationState: 'current' });
    const cleanupFile = path.join(fixture.commonDir, 'delivery-source-v1', `${handle.operationId}.cleanup`);
    if (state === 'cleanup-started') fs.writeFileSync(cleanupFile, JSON.stringify({
      version: 1, operationId: handle.operationId, bindingDigest: before.bindingDigest, state: 'started'
    }), { flag: 'wx', mode: 0o600 });
    const fsImpl = state === 'unknown-owner' ? { ...fs, readFileSync(file, ...args) {
      if (file === `/proc/${before.owner.pid}/stat`) throw Object.assign(new Error('Owner visibility unavailable.'), { code: 'EACCES' });
      return fs.readFileSync(file, ...args);
    } } : fs;
    const error = caught(() => assertReservationLineageAvailable({
      cwd: fixture.cwd, anchorId: fixture.anchor.anchorId, inFlight, fsImpl
    }));
    expect(error).toMatchObject({ category: 'lineage-unavailable' });
    expect(journal.read(handle.operationId).outcome).toBeNull();
    if (state === 'cleanup-started') fs.unlinkSync(cleanupFile);
    handle.close();
  });

  test('the exact self exception does not suppress another unresolved native journal observation', () => {
    const evidence = seedV2Evidence(fixture).evidence;
    const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
    const handle = journal.begin('push', { repo: 'owner/repo', head: evidence.head, tree: evidence.tree,
      branch: 'current-self', base: 'master', baseOid: fixture.sourceCommit },
    null, 'current-self', operationAccepted(evidence));
    const nativeStatus = journal.status();
    const self = nativeStatus.find(record => record.operationId === handle.operationId);
    const originalFactory = createSourceJournal;
    let inspect;
    jest.isolateModules(() => {
      jest.doMock('../scripts/delivery/source-journal', () => ({ createSourceJournal: options => ({
        ...originalFactory(options),
        // Simulate an unresolved observation; never create or clear a second live scope lock.
        status: () => [...nativeStatus, { ...self, operationId: 'f'.repeat(32), outcome: 'unknown' }]
      }) }));
      inspect = require('../scripts/delivery/release-reservation-v2-lineage').assertReservationLineageAvailable;
    });
    try {
      expect(caught(() => inspect({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId,
        inFlight: { operationId: handle.operationId, evidenceId: evidence.evidenceId } })))
        .toMatchObject({ category: 'lineage-unavailable' });
      expect(journal.read(handle.operationId).outcome).toBeNull();
    } finally { jest.dontMock('../scripts/delivery/source-journal'); handle.close(); }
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
