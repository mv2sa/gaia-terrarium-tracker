'use strict';

const fs = require('fs');
const path = require('path');
const { makeFixture } = require('./helpers/release-reservation-v2-fixture');
const { validateReleaseReservationV2 } = require('../scripts/delivery/release-reservation-v2-core');
const { createReleaseReservationV2Store } = require('../scripts/delivery/release-reservation-v2-store');
const { checkReleaseAvailability } = require('../scripts/delivery/admin-acceptance-private');
const { PROFILE_TOKENS } = require('../scripts/delivery/release-reservation-v2-dependencies');
const { sourceIdentity } = require('../scripts/local-ci/candidate-inputs');
const {
  admitReservationThroughSource,
  makeEvidenceBoundCapture,
  noCollisionAvailabilityExec
} = require('./helpers/release-reservation-v2-admission');

describe('inactive release-reservation-v2 fresh validation', () => {
  let fixture;
  afterEach(() => { if (fixture) fs.rmSync(fixture.root, { recursive: true, force: true }); });

  test('native controlled snapshot runs the actual fixed eight-command reservation profile without v1/full receipt writes', async () => {
    fixture = makeFixture({ fullTree: true, nativeRuntime: true });
    fixture.commitReservation();
    const fullReceiptPath = path.join(fixture.gitDir, 'ex02-full-gate', 'current.json');
    const result = await validateReleaseReservationV2(fixture.baseOptions({
      captureCandidateImpl: fixture.captureCandidateImpl,
      snapshotImpl: undefined,
      runSnapshotProcessImpl: undefined,
      checkAvailabilityImpl: checkReleaseAvailability,
      availabilityExecImpl: noCollisionAvailabilityExec,
      scratchParent: path.resolve(__dirname, '../..')
    }));
    const evidence = createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs })
      .readEvidence(result.evidenceId);
    expect(evidence.commands).toHaveLength(8);
    expect(evidence.commands).toEqual(PROFILE_TOKENS);
    expect(JSON.parse(evidence.commands.at(-1)).id).toBe('admin-release-tests');
    expect(evidence.outcomes.every(outcome => outcome.status === 'pass')).toBe(true);
    expect(evidence.executionProfile).toMatchObject({
      acceptanceClass: 'release-reservation-v1', mode: 'admin-release-reservation-v1'
    });
    expect(evidence.componentDigests.policyDigest).toBe(fixture.anchor.rootReceipt.policyDigest);
    expect(evidence.componentDigests.dependencyDigest).toBe(fixture.anchor.rootReceipt.dependencyDigest);
    expect(evidence.componentDigests.toolchainDigest).not.toBe(fixture.anchor.rootReceipt.toolchainDigest);
    expect(evidence.componentDigests.environmentDigest).not.toBe(fixture.anchor.rootReceipt.environmentDigest);
    const currentSource = sourceIdentity(fixture.cwd);
    expect(evidence.componentDigests.sourceDigest).toBe(currentSource.sourceDigest);
    expect(evidence.componentDigests.toolchainDigest).toBe(fixture.currentComponents.toolchainDigest);
    expect(evidence.componentDigests.environmentDigest).toBe(fixture.currentComponents.environmentDigest);
    expect(fixture.store.listEvidence()).toEqual([]);
    expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate', 'current.json'))).toBe(false);
    expect(result).toMatchObject({ fullRun: false, receiptPublished: false, authority: false, admissionEnabled: false });
    // validateReleaseReservationV2 above exercises freshly re-resolved controlled toolset
    // identities across all validation and publication fences. For the source/hook composition
    // below, this disclosed fixture seam recaptures real Git bytes and policy digests while
    // pinning toolset digests to that just-issued evidence; verifier, operation checks and hook
    // remain production code.
    const captureCandidateImpl = makeEvidenceBoundCapture(fixture.cwd, evidence);
    require('./helpers/native-push-receipt').seedPushReceipt(fixture.cwd, captureCandidateImpl());
    const composition = await admitReservationThroughSource({
      fixture,
      evidence,
      rootReceiptBefore: fs.readFileSync(fullReceiptPath),
      captureCandidateImpl
    });
    expect(composition.inspected.acceptance).toMatchObject({
      policy: 'release-reservation-v2', receiptId: evidence.evidenceId, candidateTree: evidence.tree
    });
    expect(composition.pushed).toMatchObject({ ok: true, pushed: true, mutated: true });
    expect(composition.witness).toMatchObject({
      version: 4, evidenceId: evidence.evidenceId, head: evidence.head, tree: evidence.tree
    });
    expect(composition.pr).toMatchObject({ ok: true, number: 42, created: true });
    expect(composition.merged).toMatchObject({
      ok: true, merged: true, releaseHandoffBlocked: false
    });
    expect(composition.state).toMatchObject({ pushCalls: 1, prCalls: 1, mergeCalls: 1 });
    expect(composition.state.imageAvailabilityQueries).toHaveLength(6);
    expect(new Set(composition.state.imageAvailabilityQueries).size).toBe(2);
    expect(composition.pushRecord).toMatchObject({ kind: 'push', outcome: 'verified' });
    expect(composition.mergeRecord).toMatchObject({ kind: 'merge', outcome: 'verified' });
  // Includes the fixed profile plus three real source operations, hook execution and
  // repeated full toolset observations. This bounds the integration harness only;
  // evidence expiry, production operation budgets and latency assertions are unchanged.
  }, 1800000);
});
