'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { makeFixture } = require('./helpers/release-reservation-v2-fixture');
const { seedV2Evidence, sourcePin, localReview } = require('./helpers/release-reservation-v2-native-seeds');
const { checkReleaseReservationV2Operation } = require('../scripts/delivery/release-reservation-v2-operation');
const { ADMIN_CLASSES, adminProfileCommandTokens, adminSnapshotMode } = require('../scripts/local-ci/admin-profile');
const { adminSelection, validateAdminSelection } = require('../scripts/delivery/source-acceptance');
const { validateAdminCandidate } = require('../scripts/delivery/admin-acceptance');
const { createReleaseReservationV2Store } = require('../scripts/delivery/release-reservation-v2-store');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { makeEvidenceBoundCapture } = require('./helpers/release-reservation-v2-admission');

function environment(fixture, evidence, { operationKind = 'push', branchState = 'same', pullOverride = {} } = {}) {
  const calls = [];
  const generatedPin = sourcePin(fixture, evidence);
  const pin = operationKind === 'merge' ? generatedPin : (({ number, ...value }) => value)(generatedPin);
  const commandCalls = [];
  const commandImpl = {
    git: async args => {
      commandCalls.push(args);
      if (args[0] !== 'ls-remote' || args[2] !== 'origin') throw new Error('test permits only read-only ls-remote');
      if (branchState === 'absent') return '';
      if (branchState === 'other') return `${'f'.repeat(40)}\t${args[3]}`;
      return `${pin.head}\t${args[3]}`;
    }
  };
  const remote = async request => {
    calls.push(request);
    if (request.method !== 'GET') throw new Error('test permits GET only');
    if (request.endpoint === 'repos/owner/repo/git/ref/heads/master') return { object: { sha: fixture.sourceCommit } };
    if (operationKind === 'merge' && request.endpoint === `repos/owner/repo/pulls/${pin.number}`) {
      return {
        state: 'open', draft: false,
        head: { sha: pin.head, ref: pin.branch, repo: { full_name: pin.repo } },
        base: { ref: pin.base, sha: pin.baseOid, repo: { full_name: pin.repo } },
        user: { login: 'author-user' },
        ...pullOverride
      };
    }
    throw new Error('unexpected remote read');
  };
  const review = operationKind === 'merge' ? localReview(fixture, evidence, pin) : null;
  const options = {
    cwd: fixture.cwd,
    evidenceId: evidence.evidenceId,
    operationKind,
    pin,
    fsImpl: fs,
    gitImpl: fixture.gitImpl,
    captureCandidateImpl: fixture.captureCandidateImpl,
    readRemote: remote,
    commandImpl,
    checkAvailabilityImpl: fixture.availability,
    ...(review ? { localReview: review.review, operatorAcknowledgment: review.acknowledgment } : {})
  };
  return { options, calls, commandCalls, pin, review };
}

function caught(promise) {
  return promise.then(() => null, error => error);
}

describe('inactive release-reservation-v2 read-only operation observation', () => {
  let fixture;
  let seeded;
  beforeEach(() => {
    fixture = makeFixture();
    fixture.commitReservation();
    seeded = seedV2Evidence(fixture);
  });
  afterEach(() => { if (fixture) fs.rmSync(fixture.root, { recursive: true, force: true }); });

  test.each(['push', 'pr'])('%s observations remain explicitly inactive and never create source effects', async operationKind => {
    const setup = environment(fixture, seeded.evidence, {
      operationKind, branchState: operationKind === 'push' ? 'absent' : 'same'
    });
    const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
    const before = journal.status();
    const result = await checkReleaseReservationV2Operation(setup.options);
    expect(result).toMatchObject({
      kind: 'release-reservation-v2-operation-observation',
      acceptanceClass: 'release-reservation-v2',
      operationKind,
      sourceAuthorizationUnavailable: true,
      authorizationAvailable: false,
      authority: false,
      admissionEnabled: false,
      fullRun: false,
      receiptPublished: false,
      remoteObservation: { baseOid: fixture.sourceCommit,
        branchOid: operationKind === 'push' ? null : seeded.evidence.head }
    });
    expect(result).not.toHaveProperty('authorizationToken');
    expect(setup.calls.every(request => request.method === 'GET')).toBe(true);
    expect(setup.commandCalls.every(args => args[0] === 'ls-remote')).toBe(true);
    expect(journal.status()).toEqual(before);
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence())
      .toEqual([seeded.evidence.evidenceId]);
  });

  test('operation observer threads its exact in-flight native identity through verifier and lineage fences', async () => {
    const setup = environment(fixture, seeded.evidence, { branchState: 'absent' });
    const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
    const handle = journal.begin('push', setup.pin, null, 'pending-v2-self', {
      ...require('./helpers/release-reservation-v2-native-seeds').operationAccepted(seeded.evidence)
    });
    setup.options.inFlight = { operationId: handle.operationId, evidenceId: seeded.evidence.evidenceId };
    await expect(checkReleaseReservationV2Operation(setup.options)).resolves.toMatchObject({
      authorizationAvailable: false, admissionEnabled: false
    });
    handle.close();
  });

  test('merge observations verify the actual exact-head/run-bound local review but issue no token or journal intent', async () => {
    const setup = environment(fixture, seeded.evidence, { operationKind: 'merge' });
    const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
    const before = journal.status();
    const result = await checkReleaseReservationV2Operation(setup.options);
    expect(result).toMatchObject({
      operationKind: 'merge',
      sourceAuthorizationUnavailable: true,
      authorizationAvailable: false,
      remoteObservation: {
        baseOid: fixture.sourceCommit,
        branchOid: setup.pin.head,
        pullRequestNumber: setup.pin.number,
        reviewObserved: true
      }
    });
    expect(setup.calls).toEqual([
      { method: 'GET', endpoint: 'repos/owner/repo/git/ref/heads/master' },
      { method: 'GET', endpoint: `repos/owner/repo/pulls/${setup.pin.number}` }
    ]);
    expect(journal.status()).toEqual(before);
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence())
      .toEqual([seeded.evidence.evidenceId]);
  });

  test('a fresh validation run for the same tree invalidates the older local review artifact', async () => {
    const oldSetup = environment(fixture, seeded.evidence, { operationKind: 'merge' });
    const newRun = seedV2Evidence(fixture);
    expect(newRun.evidence.tree).toBe(seeded.evidence.tree);
    expect(newRun.evidence.head).toBe(seeded.evidence.head);
    expect(newRun.evidence.validationRunId).not.toBe(seeded.evidence.validationRunId);
    const setup = environment(fixture, newRun.evidence, { operationKind: 'merge' });
    setup.options.localReview = oldSetup.review.review;
    setup.options.operatorAcknowledgment = oldSetup.review.acknowledgment;
    const error = await caught(checkReleaseReservationV2Operation(setup.options));
    expect(error.category).toBe('operation-observation-unavailable');
    expect(setup.calls.map(request => request.endpoint)).toEqual([
      'repos/owner/repo/git/ref/heads/master',
      `repos/owner/repo/pulls/${setup.pin.number}`
    ]);
  });

  test('a new commit with the same tree cannot reuse old-head evidence', async () => {
    const newHead = fixture.git(['commit-tree', seeded.evidence.tree, '-p', fixture.sourceCommit,
      '-m', 'new commit identity with same reservation tree']);
    fixture.git(['checkout', '-B', 'admin-reservation', newHead]);
    const setup = environment(fixture, seeded.evidence, { operationKind: 'push' });
    const error = await caught(checkReleaseReservationV2Operation(setup.options));
    expect(error.category).toBe('candidate-mismatch');
    expect(setup.calls).toEqual([]);
  });

  test('expired evidence refuses before remote reads even when the candidate tree is unchanged', async () => {
    const setup = environment(fixture, seeded.evidence, { operationKind: 'push' });
    setup.options.now = () => seeded.evidence.times.expiresAt + 1;
    const error = await caught(checkReleaseReservationV2Operation(setup.options));
    expect(error.category).toBe('evidence-expired');
    expect(setup.calls).toEqual([]);
  });

  test('the final local clock fence cannot move behind the most recent availability observation', async () => {
    const setup = environment(fixture, seeded.evidence, { operationKind: 'push', branchState: 'absent' });
    const fresh = Date.now() + 100;
    let reads = 0;
    setup.options.now = () => (++reads === 7 ? fresh - 1 : fresh);
    const error = await caught(checkReleaseReservationV2Operation(setup.options));
    expect(error.category).toBe('evidence-expired');
    expect(reads).toBe(7);
  });

  test.each(['base', 'branch', 'review', 'availability'])('refuses stale or collided %s observation without source mutation', async reason => {
    const setup = environment(fixture, seeded.evidence, {
      operationKind: reason === 'review' ? 'merge' : 'push',
      branchState: reason === 'branch' ? 'other' : 'same'
    });
    if (reason === 'base') {
      setup.options.readRemote = async request => {
        setup.calls.push(request);
        return { object: { sha: 'f'.repeat(40) } };
      };
    }
    if (reason === 'review') {
      const descriptor = setup.options.localReview;
      const artifact = JSON.parse(fs.readFileSync(descriptor.artifactPath, 'utf8'));
      artifact.runId = crypto.randomUUID();
      fs.writeFileSync(descriptor.artifactPath, JSON.stringify(artifact), { mode: 0o600 });
    }
    if (reason === 'availability') {
      setup.options.checkAvailabilityImpl = input => {
        const value = fixture.availability(input);
        value.gitTagExists = true;
        return value;
      };
    }
    const error = await caught(checkReleaseReservationV2Operation(setup.options));
    expect(error).toBeInstanceOf(Error);
    expect(['operation-observation-unavailable', 'availability-unavailable']).toContain(error.category);
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence())
      .toEqual([seeded.evidence.evidenceId]);
  });

  test('v2 admission is typed while existing v1 classes and profile modes remain unavailable to v2', async () => {
    expect(ADMIN_CLASSES).not.toContain('release-reservation-v2');
    expect(() => adminProfileCommandTokens('release-reservation-v2')).toThrow('Unknown administrative acceptance class');
    expect(() => adminSnapshotMode('release-reservation-v2')).toThrow('Unknown administrative acceptance class');
    const selection = adminSelection({ policy: 'release-reservation-v2', receiptId: seeded.evidence.evidenceId });
    expect(selection).toEqual({ kind: 'release-reservation-v2', acceptanceClass: 'release-reservation-v2',
      evidenceId: seeded.evidence.evidenceId });
    expect(validateAdminSelection(selection)).toEqual(selection);
    expect(() => fixture.store.readEvidence(seeded.evidence.evidenceId)).toThrow();
    await expect(validateAdminCandidate({ cwd: fixture.cwd, anchorId: fixture.anchor.anchorId,
      acceptanceClass: 'release-reservation-v2' })).rejects.toThrow('Unknown administrative acceptance class.');
    expect(fixture.store.listEvidence()).toEqual([]);
  });

  test('makeEvidenceBoundCapture recaptures real Git bytes and policy digests and fails closed on drift', () => {
    const { sourceIdentity, digest } = require('../scripts/local-ci/candidate-inputs');
    const source = sourceIdentity(fixture.cwd);
    const policyEntries = source.entries.filter(entry =>
      /^(?:scripts\/|\.husky\/|\.github\/|package(?:-lock)?\.json$)|(?:config|rc)(?:\.|$)/.test(entry.path));
    const policyDigest = digest(JSON.stringify(policyEntries));
    const bound = {
      ...seeded.evidence,
      componentDigests: { ...seeded.evidence.componentDigests, sourceDigest: source.sourceDigest, policyDigest }
    };
    bound.fingerprint = digest(JSON.stringify({
      ...source,
      comparisonBase: bound.comparisonBase,
      policyDigest,
      dependencyDigest: bound.componentDigests.dependencyDigest,
      toolchainDigest: bound.componentDigests.toolchainDigest,
      environmentDigest: bound.componentDigests.environmentDigest
    }));
    const capture = makeEvidenceBoundCapture(fixture.cwd, bound);
    expect(capture()).toMatchObject({
      head: bound.head,
      candidateTree: bound.tree,
      comparisonBase: bound.comparisonBase,
      sourceDigest: source.sourceDigest,
      policyDigest,
      fingerprint: bound.fingerprint
    });
    expect(() => makeEvidenceBoundCapture(fixture.cwd, null)).toThrow(/incomplete/);
    fs.appendFileSync(`${fixture.cwd}/release-ledger.jsonl`, '\n');
    expect(() => capture()).toThrow();
  });
});
