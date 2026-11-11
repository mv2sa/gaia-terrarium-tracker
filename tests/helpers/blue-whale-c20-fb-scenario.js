'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { readCompletedRestoreJob } = require('../../lib/backup-recovery/completed-job');
const { readMarker } = require('../../lib/app-data-format-marker-core');
const Database = require('better-sqlite3');
const { sha256 } = require('./blue-whale-c20-fa-policy');
const {
  createFbFixture, freezeExpected, applyControlledFixtureMutation, createControlledMutationPlan,
  serializeMutationPlan, assertMutationMatchesPlan, decodeMutationPlan, createForeignSentinel,
  OBSERVATION_RELATIVE, expectationSha256, sourceDigest, assertSentinel, assertExactFiles, expectedOutputFiles, readDlaRows,
  assertAuthorityRows, assertNoExcludedPayload, verifyContinuityAuthority, verifyLogicalNoteDocuments
} = require('./blue-whale-c20-fb-fixture');
const { createRecoveryService, createGuardedRecoveryService, sourceRepos } = require('./blue-whale-c20-fb-recovery');
const { makeDestination, runPreviewFaultCases, failCaptureReadback, assertNoAppliedJob,
  failReconstruction } = require('./blue-whale-c20-fb-faults');
const WORKER_PATH = require.resolve('./blue-whale-c20-fb-worker');

const WRITER_SETTLE_MS = 5000;
const WRITER_CLOSE_MS = 2000;
let activeFixture = null;
let partialEvidence = null;

function safeError(code) { return Object.assign(new Error(code), { code }); }

function verifySourceUnchanged(fixture, before, sentinel) {
  if (sourceDigest(fixture) !== before) throw safeError('C20_FB_SOURCE_CHANGED');
  assertSentinel(sentinel);
  return true;
}

async function waitWriterClose(child, timeoutMs) {
  try { return await once(child, 'close', { signal: AbortSignal.timeout(timeoutMs) }); }
  catch (_) { return null; }
}

async function runControlledMutation(fixture, execution, plan) {
  const serializedPlan = serializeMutationPlan(plan);
  if (Buffer.byteLength(serializedPlan, 'utf8') > 3000) throw safeError('C20_FB_MUTATION_INVALID');
  let child;
  try {
    child = fixture.session.launchWriter('server', [WORKER_PATH, '--mutate-fixture',
      fixture.roots.N, fixture.dbPath, fixture.roots.T, serializedPlan], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.resume(); child.stderr.resume();
  } catch (_) { throw safeError('C20_FB_MUTATION_INVALID'); }
  execution.namedWriterLaunches += 1;
  let closed = await waitWriterClose(child, WRITER_SETTLE_MS);
  if (!closed) {
    try { child.kill('SIGTERM'); } catch (_) {}
    closed = await waitWriterClose(child, WRITER_CLOSE_MS);
  }
  if (!closed) {
    try { child.kill('SIGKILL'); } catch (_) {}
    closed = await waitWriterClose(child, WRITER_CLOSE_MS);
  }
  if (!closed || closed[0] !== 0 || closed[1] !== null) {
    throw safeError('C20_FB_MUTATION_INVALID');
  }
  execution.namedWriterSettlements += 1;
}

function pointJson(point) {
  if (!point || !Object.isFrozen(point) || !Object.isFrozen(point.nativeIds) ||
      !/^[0-9a-f]{64}$/.test(point.nativeIds.app) || !/^[0-9a-f]{64}$/.test(point.nativeIds.media)) {
    throw safeError('C20_FB_CAPTURE_PAIR_INVALID');
  }
  return JSON.stringify(point);
}

function retainedPoint(point, before) {
  if (JSON.stringify(point) !== before) throw safeError('C20_FB_CAPTURE_PAIR_INVALID');
  return true;
}

async function capturePoint(fixture, engine, sentinel, caseId, execution) {
  const before = sourceDigest(fixture);
  const { service } = createRecoveryService(fixture, engine);
  if (execution) {
    execution.captureServiceCreated = true;
    execution.captureInvocations += 1;
    execution.coherentSourceCutAttempts += 1;
  }
  let point;
  try {
    point = await service.capture({ session: fixture.session, paths: fixture.roots, repos: sourceRepos(fixture, engine),
      onProgress: event => { if (event?.phase === 'source-cut-acquired' && execution) execution.coherentSourceCutAcquired = true;
        if (event?.phase === 'backup-app' && execution) execution.realStageInvocations += 1; } });
  }
  catch (_) { throw safeError('C20_FB_CAPTURE_FAILED'); }
  if (execution) execution.captureReturns += 1;
  const serialized = pointJson(point);
  verifySourceUnchanged(fixture, before, sentinel);
  return { caseId, point, serialized, summary: pointSummary(point) };
}

function pointSummary(point) {
  return Object.freeze({ pointIdSha256: sha256(Buffer.from(point.pointId)),
    appNativeIdSha256: sha256(Buffer.from(point.nativeIds.app)),
    mediaNativeIdSha256: sha256(Buffer.from(point.nativeIds.media)),
    manifestSha256: point.manifestSha256, sourceCutoff: point.sourceCutoff,
    compatibilityStrategy: point.compatibility.strategy });
}

function createRestoreRoots(runRoot, name) {
  const destinationRoot = makeDestination(runRoot, name);
  return { destinationRoot, jobRoot: path.join(runRoot, `restore-job-store-${name}`) };
}

async function previewPoint(fixture, engine, point, destinationRoot, sentinel, guardLedger) {
  const before = sourceDigest(fixture);
  const { service, sourceAccessGuard } = createGuardedRecoveryService(fixture, engine);
  let preview;
  try { preview = await service.previewRestore({ point, destinationRoot, repos: sourceRepos(fixture, engine) }); }
  catch (error) {
    if (error?.code === 'C20_FB_SOURCE_ACCESS_BLOCKED') throw safeError('C20_FB_SOURCE_ACCESS_BLOCKED');
    throw safeError('C20_FB_RECONSTRUCTION_FAILED');
  }
  finally { sourceAccessGuard.close(guardLedger); }
  if (!preview || preview.status !== 'preview_ready' || typeof preview.confirmationHash !== 'string' ||
      preview.confirmationHash.length < 1 || preview.pointId !== point.pointId) throw safeError('C20_FB_RECONSTRUCTION_FAILED');
  verifySourceUnchanged(fixture, before, sentinel);
  return preview;
}

async function verifyRestoredOutput(result, point, expected) {
  const completed = readCompletedRestoreJob({ jobPath: result.jobPath, configuredPaths: result.paths, fs, Database });
  if (completed.status !== 'applied' || result.job.status !== 'applied' ||
      JSON.stringify(completed.manualRecovery.point) !== JSON.stringify(point) ||
      JSON.stringify(result.job.manualRecovery.point) !== JSON.stringify(point)) throw safeError('C20_FB_RECONSTRUCTION_MISMATCH');
  const outputs = expectedOutputFiles(expected);
  const ordinaryFiles = assertExactFiles(result.paths.notesDir, outputs.notes, outputs.separateNotesPaths);
  const logicalNotes = verifyLogicalNoteDocuments(result.paths.notesDir, outputs.logicalDocuments);
  const profileFiles = assertExactFiles(result.paths.profileDir, outputs.profiles);
  const mediaFiles = assertExactFiles(result.paths.timelapseDir, outputs.media);
  const continuity = await verifyContinuityAuthority(result.paths.notesDir, expected.continuity.events);
  const authority = assertAuthorityRows(readDlaRows(result.paths.historyDbPath), expected.authorityRows);
  const marker = readMarker({ stateDir: result.paths.installationStateDir, fsImpl: fs });
  if (marker.restore_point_binding !== completed.sha256 || fs.readdirSync(result.paths.authorityDir).length !== 0) {
    throw safeError('C20_FB_RECONSTRUCTION_MISMATCH');
  }
  assertNoExcludedPayload(result.paths, expected);
  return { completedJobReadBack: true, pointDescriptorBound: true, ordinaryFiles,
    logicalNotes, profileFiles, mediaFiles, authority, continuity, exclusionsVerified: true };
}

async function applyPoint(fixture, engine, point, pointJsonBefore, expected, runRoot, sentinel, label, guardLedger) {
  const roots = createRestoreRoots(runRoot, label);
  const preview = await previewPoint(fixture, engine, point, roots.destinationRoot, sentinel, guardLedger);
  const before = sourceDigest(fixture);
  const { service, sourceAccessGuard } = createGuardedRecoveryService(fixture, engine);
  let result;
  try {
    result = await service.applyRestore({ point, destinationRoot: roots.destinationRoot,
      confirmationHash: preview.confirmationHash, repos: sourceRepos(fixture, engine), jobRoot: roots.jobRoot });
  } catch (error) {
    if (error?.code === 'C20_FB_SOURCE_ACCESS_BLOCKED') throw safeError('C20_FB_SOURCE_ACCESS_BLOCKED');
    throw safeError('C20_FB_RECONSTRUCTION_FAILED');
  }
  finally { sourceAccessGuard.close(guardLedger); }
  verifySourceUnchanged(fixture, before, sentinel);
  retainedPoint(point, pointJsonBefore);
  const output = await verifyRestoredOutput(result, point, expected);
  return { caseId: `reconstruct-${label}`, outcome: 'complete-independent-readback', ...output };
}

function runMutationCli(args) {
  if (args.length !== 4 || args.slice(0, 3).some(value => typeof value !== 'string' || !path.isAbsolute(value)) ||
      typeof args[3] !== 'string' || Buffer.byteLength(args[3], 'utf8') > 3000) return 1;
  try {
    const plan = decodeMutationPlan(args[3]);
    applyControlledFixtureMutation({ notesRoot: args[0], authorityDbPath: args[1], timelapseRoot: args[2], plan });
    return 0;
  }
  catch (_) { return 1; }
}

async function runScenario(runRoot, engine, execution) {
  let fixture;
  try { fixture = createFbFixture(runRoot); }
  catch (_) { throw safeError('C20_FB_EXPECTATION_INVALID'); }
  activeFixture = fixture;
  execution.fixturesCreated += 1;
  partialEvidence = { status: 'running', caseCount: 0, cases: [], pointDescriptors: {},
    independentExpectations: {}, temporalSeparation: { sourceChangedOnlyBetweenCuts: false,
      ordinaryMediaAndAuthorityChanged: false, originalADescriptorImmutableAfterB: false,
      AReconstructedAfterFaults: false }, sourceAndSentinelProtected: false,
    sourceAccessGuard: { guardedOperations: 0, sourceAccessAttempts: 0 } };
  const guardLedger = partialEvidence.sourceAccessGuard;
  const sentinel = createForeignSentinel(fixture);
  const expectedA = freezeExpected(fixture);
  const expectedASha256 = expectationSha256(expectedA);
  partialEvidence.independentExpectations.A = expectedASha256;
  const sourceBeforeA = sourceDigest(fixture);
  const capturedA = await capturePoint(fixture, engine, sentinel, 'capture-A', execution);
  partialEvidence.pointDescriptors.A = capturedA.summary;
  if (sourceBeforeA !== sourceDigest(fixture)) throw safeError('C20_FB_SOURCE_CHANGED');
  const expectedASha256AfterCapture = expectationSha256(expectedA);
  if (expectedASha256AfterCapture !== expectedASha256) throw safeError('C20_FB_EXPECTATION_INVALID');

  const mutationPlan = createControlledMutationPlan(fixture, expectedA);
  const expectedB = mutationPlan.expectedB;
  const expectedBSha256 = mutationPlan.expectedBSha256;
  partialEvidence.independentExpectations.B = expectedBSha256;
  await runControlledMutation(fixture, execution, mutationPlan);
  assertMutationMatchesPlan(fixture, mutationPlan);
  assertSentinel(sentinel);
  const sourceBeforeB = sourceDigest(fixture);
  assertTemporalSeparation(sourceBeforeA, sourceBeforeB, expectedA, expectedB);
  partialEvidence.temporalSeparation.sourceChangedOnlyBetweenCuts = true;
  partialEvidence.temporalSeparation.ordinaryMediaAndAuthorityChanged = true;
  const capturedB = await capturePoint(fixture, engine, sentinel, 'capture-B', execution);
  partialEvidence.pointDescriptors.B = capturedB.summary;
  if (sourceBeforeB !== sourceDigest(fixture)) throw safeError('C20_FB_SOURCE_CHANGED');
  retainedPoint(capturedA.point, capturedA.serialized);
  retainedPoint(capturedB.point, capturedB.serialized);

  const cases = partialEvidence.cases;
  cases.push({ caseId: 'capture-A', outcome: 'complete-pair-published', point: capturedA.summary,
    independentExpectationSha256: expectedASha256 });
  cases.push({ caseId: 'capture-B', outcome: 'complete-pair-published', point: capturedB.summary,
    independentExpectationSha256: expectedBSha256 });
  cases.push(await applyPoint(fixture, engine, capturedA.point, capturedA.serialized,
    expectedA, runRoot, sentinel, 'A-after-B', guardLedger));
  cases[cases.length - 1].caseId = 'reconstruct-A-after-B';
  cases.push(await applyPoint(fixture, engine, capturedB.point, capturedB.serialized,
    expectedB, runRoot, sentinel, 'B', guardLedger));

  await runPreviewFaultCases({ fixture, engine, runRoot, pointA: capturedA.point,
    pointB: capturedB.point, sourceDigest, sentinel,
    checkSource: (before, token) => verifySourceUnchanged(fixture, before, token),
    guardLedger,
    onCase: item => cases.push(item) });
  const readbackFailure = await failCaptureReadback({ fixture, engine, repos: sourceRepos(fixture, engine),
    pointA: capturedA.point, sourceDigest, sentinel, execution,
    checkSource: (before, token) => verifySourceUnchanged(fixture, before, token) });
  cases.push(readbackFailure);

  const failedRoots = createRestoreRoots(runRoot, 'failed-reconstruction');
  const failedPreview = await previewPoint(fixture, engine, capturedB.point, failedRoots.destinationRoot, sentinel, guardLedger);
  const failureJobId = 'fbc20fb0-0000-4000-8000-000000000001';
  const reconstructionFailure = await failReconstruction({ fixture, engine, point: capturedB.point,
    destinationRoot: failedRoots.destinationRoot, jobRoot: failedRoots.jobRoot, jobId: failureJobId,
    repos: sourceRepos(fixture, engine), confirmationHash: failedPreview.confirmationHash,
    guardLedger,
    sourceDigest, sentinel, checkSource: (before, token) => verifySourceUnchanged(fixture, before, token) });
  cases.push(reconstructionFailure);
  assertNoAppliedJob(failedRoots.jobRoot, failureJobId);
  cases.push(await applyPoint(fixture, engine, capturedA.point, capturedA.serialized,
    expectedA, runRoot, sentinel, 'A-after-faults', guardLedger));
  retainedPoint(capturedA.point, capturedA.serialized);
  retainedPoint(capturedB.point, capturedB.serialized);
  partialEvidence.status = 'complete';
  partialEvidence.caseCount = cases.length;
  partialEvidence.temporalSeparation.originalADescriptorImmutableAfterB = true;
  partialEvidence.temporalSeparation.AReconstructedAfterFaults = true;
  partialEvidence.sourceAndSentinelProtected = true;
  if (guardLedger.sourceAccessAttempts !== 0 || guardLedger.guardedOperations !== 16) {
    throw safeError('C20_FB_SOURCE_ACCESS_BLOCKED');
  }
  return { ...partialEvidence,
    pointDescriptors: { A: capturedA.summary, B: capturedB.summary },
    independentExpectations: { A: expectedASha256, B: expectedBSha256 },
    temporalSeparation: { sourceChangedOnlyBetweenCuts: true, ordinaryMediaAndAuthorityChanged: true,
      originalADescriptorImmutableAfterB: true, AReconstructedAfterFaults: true },
    sourceAndSentinelProtected: true, sourceAccessGuard: { ...guardLedger } };
}

function partialScenarioResult() {
  if (!partialEvidence) return null;
  return { ...partialEvidence, status: 'failed-or-incomplete', caseCount: partialEvidence.cases.length,
    cases: [...partialEvidence.cases] };
}

function assertTemporalSeparation(sourceBeforeA, sourceBeforeB, expectedA, expectedB) {
  const observationPath = `notes/${OBSERVATION_RELATIVE}`;
  if (sourceBeforeA === sourceBeforeB || expectedA.noteFiles.get(observationPath).equals(expectedB.noteFiles.get(observationPath)) ||
      expectedB.mediaFiles.size !== expectedA.mediaFiles.size + 1 ||
      expectedB.authorityRows.sensor_events.length !== expectedA.authorityRows.sensor_events.length + 1) {
    throw safeError('C20_FB_EXPECTATION_INVALID');
  }
  return true;
}

async function closeScenarioFixture(fixture = activeFixture) {
  if (!fixture) return true;
  try {
    const { closeFaFixture } = require('./blue-whale-c20-fa-fixture');
    const closed = closeFaFixture(fixture) === true;
    if (closed) activeFixture = null;
    return closed;
  } catch (_) { return false; }
}

module.exports = Object.freeze({ runScenario, runMutationCli, closeScenarioFixture,
  pointSummary, verifySourceUnchanged, partialScenarioResult });
