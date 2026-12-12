'use strict';

const fs = require('fs');
const { waitForChildClose } = require('./helpers/delivery-waits');
const path = require('path');
const crypto = require('crypto');
const { makeFixture } = require('./helpers/release-reservation-v2-fixture');
const { passingProfile, operationAccepted } = require('./helpers/release-reservation-v2-native-seeds');
const { validateReleaseReservationV2, verifyReleaseReservationV2 } = require('../scripts/delivery/release-reservation-v2-core');
const { createReleaseReservationV2Store } = require('../scripts/delivery/release-reservation-v2-store');
const { bootId } = require('../scripts/local-ci/gate-receipt');
const { PRODUCTION_ROOTS, PROFILE_TOKENS } = require('../scripts/delivery/release-reservation-v2-dependencies');
const { validateAdminDelta, RELEASE_RESERVATION_CLASS } = require('../scripts/delivery/admin-change-policy');
const { checkReleaseAvailability } = require('../scripts/delivery/admin-acceptance-private');
const { loadProjects, run: runProjectDocsChecker } = require('../scripts/check-project-docs');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { admitReservationThroughSource } = require('./helpers/release-reservation-v2-admission');

function caught(promise) {
  return promise.then(() => null, error => error);
}

function syntheticProfileAdapter(fixture) {
  return async request => {
    fixture.state.runnerCalls++;
    fixture.state.modes.push(request.mode);
    return passingProfile(request);
  };
}

function recalculateCandidate(candidate, fixture, key, value) {
  const result = { ...candidate, [key]: value };
  const fields = Object.fromEntries(['head', 'candidateTree', 'comparisonBase', 'sourceDigest',
    'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest']
    .map(name => [name, result[name]]));
  result.fingerprint = fixture.sha(JSON.stringify(fields));
  return result;
}

function noCollisionAvailabilityExec(command, args) {
  if (command === 'git') return { status: 0, stdout: '', stderr: '' };
  if (command === 'docker') {
    const imageRef = args.at(-1);
    return { status: 1, stdout: '', stderr: `ERROR: ${imageRef}: not found` };
  }
  throw new Error('Unexpected release-availability executable.');
}

describe('inactive release-reservation-v2 fresh validation', () => {
  let fixture;
  afterEach(() => { if (fixture) fs.rmSync(fixture.root, { recursive: true, force: true }); });

  test('synthetic orchestration seam records the separate v1 adapter and inactive v2 evidence', async () => {
    fixture = makeFixture({ historicalAgeMs: 2 * 24 * 60 * 60 * 1000 });
    fixture.commitReservation();
    const result = await validateReleaseReservationV2(fixture.baseOptions({ runSnapshotProcessImpl: syntheticProfileAdapter(fixture) }));
    expect(result).toMatchObject({
      acceptanceClass: 'release-reservation-v2',
      fullRun: false,
      receiptPublished: false,
      authority: false,
      admissionEnabled: false
    });
    expect(result.validationRunId).toMatch(/^[a-f0-9-]{36}$/);
    expect(fixture.state.modes).toEqual(['admin-release-reservation-v1']);
    expect(fixture.state.runnerCalls).toBe(1);
    expect(fixture.state.remoteCalls).toHaveLength(3);
    expect(fixture.state.availabilityCalls).toBe(2);
    const store = createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs });
    const evidence = store.readEvidence(result.evidenceId);
    expect(evidence).toMatchObject({
      acceptanceClass: 'release-reservation-v2',
      sourceCommit: fixture.sourceCommit,
      comparisonBase: fixture.sourceCommit,
      executionProfile: { acceptanceClass: 'release-reservation-v1', mode: 'admin-release-reservation-v1' },
      fullRun: false,
      receiptPublished: false,
      authority: false,
      admissionEnabled: false
    });
    expect(evidence.componentDigests.toolchainDigest).not.toBe(fixture.anchor.rootReceipt.toolchainDigest);
    expect(evidence.componentDigests.environmentDigest).not.toBe(fixture.anchor.rootReceipt.environmentDigest);
    expect(evidence.componentDigests.policyDigest).toBe(fixture.anchor.rootReceipt.policyDigest);
    expect(evidence.componentDigests.dependencyDigest).toBe(fixture.anchor.rootReceipt.dependencyDigest);
    expect(evidence.componentDigests.toolchainDigest).toBe(fixture.captureCandidateImpl().toolchainDigest);
    expect(evidence.componentDigests.environmentDigest).toBe(fixture.captureCandidateImpl().environmentDigest);
    expect(evidence.times.expiresAt).toBe(evidence.times.startedAt + 3600000);
    expect(evidence.times.startedAt).toBeGreaterThan(fixture.anchor.rootReceipt.startedAt);
    expect(fixture.store.listEvidence()).toEqual([]);
    const evidenceBytes = fs.readFileSync(path.join(store.evidenceDir, `${result.evidenceId}.json`));
    const verification = verifyReleaseReservationV2({
      cwd: fixture.cwd,
      evidenceId: result.evidenceId,
      candidate: fixture.captureCandidateImpl(),
      captureCandidateImpl: fixture.captureCandidateImpl,
      bootIdImpl: bootId
    });
    expect(verification.valid).toBe(true);
    expect(verification.evidence.evidenceId).toBe(result.evidenceId);
    expect(verification.verifiedCandidate.head).toBe(evidence.head);
    expect(verification.verifiedCandidate.candidateTree).toBe(evidence.tree);
    expect(fs.readFileSync(path.join(store.evidenceDir, `${result.evidenceId}.json`))).toEqual(evidenceBytes);
    const journal = createSourceJournal({ cwd: fixture.cwd, commonDir: fixture.commonDir });
    const pin = { repo: 'owner/repo', head: evidence.head, tree: evidence.tree,
      branch: 'core-inflight', base: 'master', baseOid: evidence.sourceCommit };
    const handle = journal.begin('push', pin, null, 'core-inflight', operationAccepted(evidence));
    expect(verifyReleaseReservationV2({
      cwd: fixture.cwd, evidenceId: result.evidenceId, candidate: fixture.captureCandidateImpl(),
      captureCandidateImpl: fixture.captureCandidateImpl, bootIdImpl: bootId,
      inFlight: { operationId: handle.operationId, evidenceId: result.evidenceId }
    }).valid).toBe(true);
    const pendingError = await caught(Promise.resolve().then(() => verifyReleaseReservationV2({
      cwd: fixture.cwd, evidenceId: result.evidenceId, candidate: fixture.captureCandidateImpl(),
      captureCandidateImpl: fixture.captureCandidateImpl, bootIdImpl: bootId
    })));
    expect(pendingError).toMatchObject({ category: 'lineage-unavailable' });
    handle.close();
  }, 30000);

  test('preserves the original application root when its receipt is expired and the current boot differs', async () => {
    fixture = makeFixture({ historicalAgeMs: 3 * 24 * 60 * 60 * 1000 });
    fixture.commitReservation();
    const currentBoot = bootId();
    expect(currentBoot).not.toBe(fixture.rootBoot);
    const result = await validateReleaseReservationV2(fixture.baseOptions({
      bootIdImpl: () => currentBoot,
      runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    }));
    const evidence = createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs })
      .readEvidence(result.evidenceId);
    expect(evidence.boot).toBe(currentBoot);
    expect(evidence.sourceCommit).toBe(fixture.sourceCommit);
  }, 30000);

  test('a reboot after fresh execution refuses instead of issuing evidence under a later boot', async () => {
    fixture = makeFixture({ historicalAgeMs: 2 * 24 * 60 * 60 * 1000 });
    fixture.commitReservation();
    const firstBoot = bootId();
    let calls = 0;
    const error = await caught(validateReleaseReservationV2(fixture.baseOptions({
      bootIdImpl: () => (++calls === 1 ? firstBoot : crypto.randomUUID()),
      runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    })));
    expect(error.category).toBe('evidence-unavailable');
    expect(fixture.state.runnerCalls).toBe(1);
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
  }, 30000);

  test.each(['policyDigest', 'dependencyDigest'])('synthetic capture seam refuses current %s drift from the historical application contract', async key => {
    fixture = makeFixture();
    fixture.commitReservation();
    const capture = fixture.captureCandidateImpl;
    const error = await caught(validateReleaseReservationV2(fixture.baseOptions({
      captureCandidateImpl: () => recalculateCandidate(capture(), fixture, key, fixture.sha(`changed-${key}`)),
      runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    })));
    expect(error.category).toBe('candidate-mismatch');
    expect(fixture.state.runnerCalls).toBe(0);
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
  }, 30000);

  test('refuses current toolchain drift across the fresh validation and refuses an unavailable read-only toolset', async () => {
    fixture = makeFixture();
    fixture.commitReservation();
    const capture = fixture.captureCandidateImpl;
    let calls = 0;
    const drift = await caught(validateReleaseReservationV2(fixture.baseOptions({
      captureCandidateImpl: () => {
        const candidate = capture();
        calls++;
        return calls === 2
          ? recalculateCandidate(candidate, fixture, 'toolchainDigest', fixture.sha('changed-current-toolchain'))
          : candidate;
      },
      runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    })));
    expect(drift.category).toBe('candidate-mismatch');
    expect(drift.differingFields).toEqual(['fingerprint', 'toolchainDigest']);
    expect(drift.message).toContain('fingerprint, toolchainDigest');
    expect(calls).toBe(2);
    expect(fixture.state.runnerCalls).toBe(1);
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);

    const refused = await caught(validateReleaseReservationV2(fixture.baseOptions({
      captureCandidateImpl: undefined,
      runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    })));
    expect(refused.category).toBe('candidate-unavailable');
    expect(fixture.state.runnerCalls).toBe(1);
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
  }, 30000);

  test('evidence issue fence identifies candidate drift without issuing evidence', async () => {
    fixture = makeFixture();
    fixture.commitReservation();
    const capture = fixture.captureCandidateImpl;
    let calls = 0;
    const error = await caught(validateReleaseReservationV2(fixture.baseOptions({
      captureCandidateImpl: () => {
        const candidate = capture();
        return ++calls === 3
          ? recalculateCandidate(candidate, fixture, 'environmentDigest', fixture.sha('fence-drift'))
          : candidate;
      },
      runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    })));
    expect(error).toMatchObject({ category: 'candidate-mismatch', differingFields: ['fingerprint', 'environmentDigest'] });
    expect(error.message).toContain('fingerprint, environmentDigest');
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
  }, 30000);

  test.each(['repeated capture', 'evidence'])('verification identifies %s disagreement without leaking candidate values', async kind => {
    fixture = makeFixture();
    fixture.commitReservation();
    const result = await validateReleaseReservationV2(fixture.baseOptions({
      runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    }));
    const original = fixture.captureCandidateImpl();
    const changedDigest = fixture.sha('private-changed-toolchain');
    const changed = recalculateCandidate(original, fixture, 'toolchainDigest', changedDigest);
    const candidate = kind === 'repeated capture' ? original : changed;
    const error = await caught(Promise.resolve().then(() => verifyReleaseReservationV2({
      cwd: fixture.cwd, evidenceId: result.evidenceId, candidate,
      captureCandidateImpl: () => changed, bootIdImpl: bootId
    })));
    const fields = ['fingerprint', 'toolchainDigest'];
    expect(error).toMatchObject({ code: 'RELEASE_RESERVATION_V2_REFUSED', category: 'candidate-mismatch', differingFields: fields });
    expect(error[kind === 'repeated capture' ? 'repeatedCaptureDiff' : 'evidenceDiff']).toEqual(fields);
    expect(error.message).toContain('fingerprint');
    expect(error.message).toContain('toolchainDigest');
    expect(error.message).not.toContain(fixture.cwd);
    for (const value of [original.fingerprint, original.toolchainDigest, changed.fingerprint, changedDigest]) {
      expect(error.message).not.toContain(value);
    }
  }, 30000);

  test('two fresh validations preserve the same candidate chain and immutable first evidence', async () => {
    fixture = makeFixture();
    fixture.commitReservation();
    expect(fixture.baseOptions()).not.toHaveProperty('gitImpl');
    let time = Date.now();
    const now = () => time++;
    const first = await validateReleaseReservationV2(fixture.baseOptions({
      now, runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    }));
    const store = createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs });
    const firstEvidence = store.readEvidence(first.evidenceId);
    const firstEvidenceBytes = fs.readFileSync(path.join(store.evidenceDir, `${first.evidenceId}.json`));
    expect(firstEvidence.tree).toBe(fixture.candidate.tree);
    expect(firstEvidence.head).toBe(fixture.candidate.head);
    const second = await validateReleaseReservationV2(fixture.baseOptions({
      now, runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    }));
    expect(second.evidenceId).not.toBe(first.evidenceId);
    expect(second.validationRunId).not.toBe(first.validationRunId);
    const secondEvidence = store.readEvidence(second.evidenceId);
    expect(secondEvidence.tree).toBe(firstEvidence.tree);
    expect(secondEvidence.head).toBe(firstEvidence.head);
    expect(secondEvidence.comparisonBase).toBe(firstEvidence.comparisonBase);
    expect(secondEvidence.times.startedAt).toBeGreaterThan(firstEvidence.times.startedAt);
    expect(store.readEvidence(first.evidenceId)).toEqual(firstEvidence);
    expect(fs.readFileSync(path.join(store.evidenceDir, `${first.evidenceId}.json`))).toEqual(firstEvidenceBytes);
    expect(fixture.state.runnerCalls).toBe(2);
  }, 30000);

  test('rejects mixed append changes before running the profile or issuing evidence', async () => {
    fixture = makeFixture();
    fixture.commitReservation();
    fixture.git(['reset', '--soft', fixture.sourceCommit]);
    fs.writeFileSync(path.join(fixture.cwd, 'extra-release-change.txt'), 'not part of the one-line reservation\n');
    fixture.git(['add', 'extra-release-change.txt']);
    fixture.git(['commit', '-m', 'mix an unauthorized change']);
    const error = await caught(validateReleaseReservationV2(fixture.baseOptions({
      runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    })));
    expect(error.category).toBe('candidate-mismatch');
    expect(fixture.state.runnerCalls).toBe(0);
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
  }, 30000);

  test('reports checker-qualification-unavailable until the new current implementation is genuinely in merged provenance', async () => {
    fixture = makeFixture({ omitProductionLeaf: PRODUCTION_ROOTS[0] });
    fixture.commitReservation();
    const error = await caught(validateReleaseReservationV2(fixture.baseOptions({
      runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    })));
    expect(error.category).toBe('checker-qualification-unavailable');
    expect(fixture.state.runnerCalls).toBe(0);
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
  }, 30000);

  test.each(['mode', 'prefix'])('rejects a release ledger %s rewrite and preserves the native v2 namespace', async variant => {
    fixture = makeFixture();
    fixture.commitReservation();
    if (variant === 'mode') {
      fs.chmodSync(path.join(fixture.cwd, 'release-ledger.jsonl'), 0o755);
    } else {
      const file = path.join(fixture.cwd, 'release-ledger.jsonl');
      const bytes = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, `${bytes.replace('1.0.0', '1.0.2')}`);
    }
    fixture.git(['add', 'release-ledger.jsonl']);
    fixture.git(['commit', '-m', `rewrite release ledger ${variant}`]);
    const error = await caught(validateReleaseReservationV2(fixture.baseOptions({
      runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    })));
    expect(error.category).toBe('candidate-mismatch');
    expect(fixture.state.runnerCalls).toBe(0);
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
  }, 30000);

  test('the unchanged v1 classifier rejects a candidate tree object-type substitution', async () => {
    const readTree = tree => tree === 'base' ? [{ path: 'release-ledger.jsonl', mode: '100644',
      type: 'blob', oid: 'a'.repeat(40) }] : [{ path: 'release-ledger.jsonl', mode: '100644',
      type: 'commit', oid: 'b'.repeat(40) }];
    await expect(validateAdminDelta({ acceptanceClass: RELEASE_RESERVATION_CLASS,
      baseTree: 'base', candidateTree: 'candidate', anchorRevision: 'f'.repeat(40),
      readTree, readBlob: () => Buffer.from('') })).rejects.toThrow("Unsupported tree object type 'commit'");
  });

  test.each(['git-tag', 'image-a', 'image-b'])('rechecks %s availability after execution and issues no evidence on a late collision', async collision => {
    fixture = makeFixture();
    fixture.commitReservation();
    let checks = 0;
    const checkAvailabilityImpl = input => {
      checks++;
      const value = fixture.availability(input);
      if (checks === 2) {
        if (collision === 'git-tag') value.gitTagExists = true;
        else value.imageResults[collision === 'image-a' ? 0 : 1].exists = true;
      }
      return value;
    };
    const error = await caught(validateReleaseReservationV2(fixture.baseOptions({
      checkAvailabilityImpl,
      runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    })));
    expect(error.category).toBe('availability-unavailable');
    expect(checks).toBe(2);
    expect(fixture.state.runnerCalls).toBe(1);
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
  }, 30000);

  test('cancellation after child settlement issues no evidence', async () => {
    fixture = makeFixture();
    fixture.commitReservation();
    const controller = new AbortController();
    const cancelled = await caught(validateReleaseReservationV2(fixture.baseOptions({
      signal: controller.signal,
      runSnapshotProcessImpl: async request => {
        const report = await syntheticProfileAdapter(fixture)(request);
        controller.abort();
        return report;
      }
    })));
    expect(cancelled.category).toBe('cancelled');
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
  }, 30000);

  test('uncertain owned cleanup remains blocking and issues no evidence', async () => {
    fixture = makeFixture();
    fixture.commitReservation();
    const uncertain = await caught(validateReleaseReservationV2(fixture.baseOptions({
      snapshotImpl: async () => {
        const directory = path.join(fixture.root, `uncertain-${crypto.randomUUID()}`);
        const checkout = path.join(directory, 'checkout');
        fs.mkdirSync(checkout, { recursive: true, mode: 0o700 });
        return { cwd: checkout, verify: () => true, cleanup: () => { throw new Error('test cleanup unknown'); } };
      },
      runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    })));
    expect(uncertain.category).toBe('cleanup-unknown');
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
  }, 30000);

  test('a registered live snapshot consumer that is not released prevents evidence issuance', async () => {
    fixture = makeFixture();
    fixture.commitReservation();
    const { spawn } = require('child_process');
    const error = await caught(validateReleaseReservationV2(fixture.baseOptions({
      runSnapshotProcessImpl: async request => {
        const report = await passingProfile(request);
        const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
          detached: true, stdio: ['pipe', 'ignore', 'ignore']
        });
        request.registerConsumer({ pid: child.pid });
        const closed = waitForChildClose(child);
        child.kill('SIGKILL');
        await closed;
        return report;
      }
    })));
    expect(error.category).toBe('cleanup-unknown');
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
  }, 30000);

  test('native controlled snapshot runs the actual fixed eight-command reservation profile without v1/full receipt writes', async () => {
    fixture = makeFixture({ fullTree: true, nativeRuntime: true });
    fixture.commitReservation();
    const fullReceiptPath = path.join(fixture.gitDir, 'ex02-full-gate', 'current.json');
    const fullReceiptBefore = fs.existsSync(fullReceiptPath) ? fs.readFileSync(fullReceiptPath) : null;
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
    const current = fixture.captureCandidateImpl();
    expect(evidence.componentDigests.sourceDigest).toBe(current.sourceDigest);
    expect(evidence.componentDigests.toolchainDigest).toBe(current.toolchainDigest);
    expect(evidence.componentDigests.environmentDigest).toBe(current.environmentDigest);
    expect(fixture.store.listEvidence()).toEqual([]);
    expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate', 'current.json'))).toBe(false);
    expect(result).toMatchObject({ fullRun: false, receiptPublished: false, authority: false, admissionEnabled: false });
    const composition = await admitReservationThroughSource({
      fixture, evidence, rootReceiptBefore: fullReceiptBefore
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

  test('native snapshot refuses a real fixed project-docs checker failure and publishes neither v2 nor v1 evidence', async () => {
    const corruptProjectTracker = ({ cwd }) => {
      const directory = path.join(cwd, 'docs/projects');
      const tracker = fs.readdirSync(directory).find(name => /^project-[a-z0-9-]+\.md$/.test(name));
      if (!tracker) throw new Error('Pinned full-tree fixture lacks a project tracker.');
      fs.writeFileSync(path.join(directory, tracker), 'invalid project metadata\n', { mode: 0o644 });
    };
    fixture = makeFixture({ fullTree: true, nativeRuntime: true, baseMutation: corruptProjectTracker });
    fixture.commitReservation();
    const projectDir = path.join(fixture.cwd, 'docs/projects');
    expect(() => runProjectDocsChecker({
      loadProjectsImpl: () => loadProjects({ projectDir, readFileSync: fs.readFileSync }),
      readFileSync: file => path.basename(file) === 'README.md'
        ? fs.readFileSync(path.join(projectDir, 'README.md'), 'utf8')
        : fs.readFileSync(file, 'utf8'),
      logger: { log() {}, error() {} }
    })).toThrow('missing project metadata frontmatter');
    const error = await caught(validateReleaseReservationV2(fixture.baseOptions({
      captureCandidateImpl: fixture.captureCandidateImpl,
      snapshotImpl: undefined,
      runSnapshotProcessImpl: undefined,
      checkAvailabilityImpl: checkReleaseAvailability,
      availabilityExecImpl: noCollisionAvailabilityExec,
      scratchParent: path.resolve(__dirname, '../..')
    })));
    expect(error.category).toBe('profile-failed');
    expect(createReleaseReservationV2Store({ commonDir: fixture.commonDir, fsImpl: fs }).listEvidence()).toEqual([]);
    expect(fixture.store.listEvidence()).toEqual([]);
    expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate', 'current.json'))).toBe(false);
    expect(fs.existsSync(path.join(fixture.gitDir, 'ex02-full-gate', 'lock'))).toBe(false);
  }, 300000);

  test('rejects caller-supplied root or evidence proof JSON before consuming the gate lock', async () => {
    fixture = makeFixture();
    fixture.commitReservation();
    const error = await caught(validateReleaseReservationV2(fixture.baseOptions({
      root: { sourceCommit: 'f'.repeat(40) },
      runSnapshotProcessImpl: syntheticProfileAdapter(fixture)
    })));
    expect(error.category).toBe('invalid-input');
    expect(fixture.state.runnerCalls).toBe(0);
  }, 30000);
});
