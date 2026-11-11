'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { restoreJobPaths, readRestoreJobRecord } = require('../../lib/restore-jobs');
const { createRecoveryService, createGuardedRecoveryService, sourceRepos } = require('./blue-whale-c20-fb-recovery');

function safeError(code) { return Object.assign(new Error(code), { code }); }

function makeDestination(runRoot, name) {
  const destinationRoot = path.join(runRoot, `restore-${name}`);
  fs.mkdirSync(destinationRoot, { mode: 0o700 });
  return destinationRoot;
}

function validateRefusal(error, acceptedCodes, calls, boundary) {
  if (!error || !acceptedCodes.includes(error.code) || !boundary(calls)) throw safeError('C20_FB_EXPECTED_REFUSAL_MISSING');
}

async function previewRefusal({ fixture, engine, runRoot, caseId, point, fault, acceptedCodes, boundary,
  refusalCode, boundaryLabel, sourceDigest, sentinel, checkSource, guardLedger }) {
  const before = sourceDigest(fixture);
  const destinationRoot = makeDestination(runRoot, caseId);
  const calls = {};
  const { service, sourceAccessGuard } = createGuardedRecoveryService(fixture, engine, { fault, calls });
  let failure = null;
  try { await service.previewRestore({ point, destinationRoot, repos: sourceRepos(fixture, engine) }); }
  catch (error) { failure = error; }
  finally { sourceAccessGuard.close(guardLedger); }
  validateRefusal(failure, acceptedCodes, calls, boundary);
  checkSource(before, sentinel);
  return { caseId, outcome: 'refused-as-required', refusalCode, boundary: boundaryLabel, boundaryReached: true };
}

function replacePoint(point, change) {
  return Object.freeze({ ...point, ...change });
}

function missingId(point, member) {
  const current = point.nativeIds[member];
  const candidate = current.startsWith('0') ? 'f'.repeat(64) : '0'.repeat(64);
  if (candidate === point.nativeIds.app || candidate === point.nativeIds.media) throw safeError('C20_FB_EXPECTATION_INVALID');
  return candidate;
}

function noTagBoundary(calls) { return (calls.appInspects || 0) > 0 && (calls.mediaInspects || 0) > 0; }

function appManifestBoundary(calls) { return noTagBoundary(calls) && (calls.appManifestReads || 0) > 0; }

function extractedBoundary(calls) { return (calls.appRestores || 0) > 0 && (calls.mediaRestores || 0) > 0; }

function faultCases({ fixture, engine, runRoot, pointA, pointB, sourceDigest, sentinel, checkSource, guardLedger }) {
  const missingApp = replacePoint(pointA, { nativeIds: Object.freeze({ ...pointA.nativeIds,
    app: missingId(pointA, 'app') }) });
  const missingMedia = replacePoint(pointA, { nativeIds: Object.freeze({ ...pointA.nativeIds,
    media: missingId(pointA, 'media') }) });
  const crossAppA = replacePoint(pointA, { nativeIds: Object.freeze({ app: pointA.nativeIds.app, media: pointB.nativeIds.media }) });
  const crossAppB = replacePoint(pointB, { nativeIds: Object.freeze({ app: pointB.nativeIds.app, media: pointA.nativeIds.media }) });
  const tagDrift = replacePoint(pointA, { pointId: pointA.pointId === 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    ? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' : 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
  const manifestDrift = replacePoint(pointA, { manifestSha256: pointA.manifestSha256[0] === '0'
    ? `1${pointA.manifestSha256.slice(1)}` : `0${pointA.manifestSha256.slice(1)}` });
  return [
    () => previewRefusal({ fixture, engine, runRoot, caseId: 'missing-app', point: missingApp,
      acceptedCodes: ['ERR_RESTIC_EXIT_NONZERO', 'ERR_RESTIC_REPO_NOT_FOUND'],
      boundary: calls => (calls.appInspects || 0) > 0 && (calls.mediaInspects || 0) === 0,
      refusalCode: 'C20_FB_MISSING_APP_REFUSED', boundaryLabel: 'native-app-snapshot-inspection', sourceDigest, sentinel, checkSource, guardLedger }),
    () => previewRefusal({ fixture, engine, runRoot, caseId: 'missing-media', point: missingMedia,
      acceptedCodes: ['ERR_RESTIC_EXIT_NONZERO', 'ERR_RESTIC_REPO_NOT_FOUND'],
      boundary: calls => (calls.appInspects || 0) > 0 && (calls.mediaInspects || 0) > 0,
      refusalCode: 'C20_FB_MISSING_MEDIA_REFUSED', boundaryLabel: 'native-media-snapshot-inspection', sourceDigest, sentinel, checkSource, guardLedger }),
    () => previewRefusal({ fixture, engine, runRoot, caseId: 'cross-a-app-b-media', point: crossAppA,
      acceptedCodes: ['POINT_TAG_BINDING_MISMATCH'], boundary: noTagBoundary,
      refusalCode: 'C20_FB_CROSSPAIR_REFUSED', boundaryLabel: 'paired-snapshot-tag-verification', sourceDigest, sentinel, checkSource, guardLedger }),
    () => previewRefusal({ fixture, engine, runRoot, caseId: 'cross-b-app-a-media', point: crossAppB,
      acceptedCodes: ['POINT_TAG_BINDING_MISMATCH'], boundary: noTagBoundary,
      refusalCode: 'C20_FB_CROSSPAIR_REFUSED', boundaryLabel: 'paired-snapshot-tag-verification', sourceDigest, sentinel, checkSource, guardLedger }),
    () => previewRefusal({ fixture, engine, runRoot, caseId: 'point-tag-drift', point: tagDrift,
      acceptedCodes: ['POINT_TAG_BINDING_MISMATCH'], boundary: noTagBoundary,
      refusalCode: 'C20_FB_TAG_DRIFT_REFUSED', boundaryLabel: 'native-app-tag-verification', sourceDigest, sentinel, checkSource, guardLedger }),
    () => previewRefusal({ fixture, engine, runRoot, caseId: 'manifest-binding-drift', point: manifestDrift,
      acceptedCodes: ['CHECKSUM_MISMATCH'], boundary: appManifestBoundary,
      refusalCode: 'C20_FB_MANIFEST_DRIFT_REFUSED', boundaryLabel: 'app-manifest-descriptor-binding', sourceDigest, sentinel, checkSource, guardLedger }),
    () => previewRefusal({ fixture, engine, runRoot, caseId: 'plausible-content-corruption', point: pointA,
      acceptedCodes: ['CHECKSUM_MISMATCH', 'INVENTORY_INTEGRITY_FAILED'], boundary: extractedBoundary,
      fault: { kind: 'content-corruption' }, refusalCode: 'C20_FB_CONTENT_CORRUPTION_REFUSED',
      boundaryLabel: 'extracted-payload-content-verification', sourceDigest, sentinel, checkSource, guardLedger }),
    () => previewRefusal({ fixture, engine, runRoot, caseId: 'plausible-content-omission', point: pointA,
      acceptedCodes: ['INVENTORY_INTEGRITY_FAILED', 'MANIFEST_MISSING', 'RESTORE_TREE_CLOSURE_MISMATCH'], boundary: extractedBoundary,
      fault: { kind: 'content-omission' }, refusalCode: 'C20_FB_CONTENT_OMISSION_REFUSED',
      boundaryLabel: 'extracted-tree-closure', sourceDigest, sentinel, checkSource, guardLedger })
  ];
}

async function runPreviewFaultCases(options) {
  const pending = faultCases(options);
  const results = [];
  for (const run of pending) {
    const result = await run();
    results.push(result);
    options.onCase?.(result);
  }
  return results;
}

async function failCaptureReadback({ fixture, engine, repos, pointA, sourceDigest, sentinel, checkSource, execution }) {
  const before = sourceDigest(fixture);
  const calls = {};
  const { service } = createRecoveryService(fixture, engine,
    { fault: { kind: 'readback-failure', capture: true }, calls });
  execution.captureServiceCreated = true;
  execution.captureInvocations += 1;
  execution.coherentSourceCutAttempts += 1;
  let failure = null;
  try {
    await service.capture({ session: fixture.session, paths: fixture.roots, repos,
      onProgress: event => { if (event?.phase === 'source-cut-acquired') execution.coherentSourceCutAcquired = true;
        if (event?.phase === 'backup-app') execution.realStageInvocations += 1; } });
  }
  catch (error) { failure = error; }
  if (failure?.code !== 'C20_FB_INJECTED_READBACK_FAILURE' || (calls.appRestores || 0) < 1 ||
      (calls.mediaRestores || 0) !== 1) throw safeError('C20_FB_EXPECTED_REFUSAL_MISSING');
  checkSource(before, sentinel);
  return { caseId: 'failed-capture-readback', outcome: 'incomplete-no-point',
    refusalCode: 'C20_FB_READBACK_FAILURE_REFUSED', boundaryReached: true,
    boundary: 'native-capture-readback', noCompletePointReturned: true,
    originalPointRetained: pointA.pointId !== undefined };
}

function assertNoAppliedJob(jobRoot, jobId) {
  const recordPath = restoreJobPaths(jobRoot, jobId).recordPath;
  if (!fs.existsSync(recordPath)) return true;
  const job = readRestoreJobRecord(recordPath);
  if (job?.status === 'applied') throw safeError('C20_FB_RECONSTRUCTION_MISMATCH');
  return true;
}

async function failReconstruction({ fixture, engine, point, destinationRoot, jobRoot, jobId, repos,
  confirmationHash, sourceDigest, sentinel, checkSource, guardLedger }) {
  const before = sourceDigest(fixture);
  const calls = {};
  const { service, sourceAccessGuard } = createGuardedRecoveryService(fixture, engine,
    { fault: { kind: 'reconstruction-failure', capture: false }, calls });
  let failure = null;
  try {
    await service.applyRestore({ point, destinationRoot, confirmationHash, repos, jobRoot, jobId });
  } catch (error) { failure = error; }
  finally { sourceAccessGuard.close(guardLedger); }
  if (failure?.code !== 'C20_FB_INJECTED_RECONSTRUCTION_FAILURE' ||
      (calls.appRestores || 0) !== 1 || (calls.mediaRestores || 0) !== 1) throw safeError('C20_FB_EXPECTED_REFUSAL_MISSING');
  assertNoAppliedJob(jobRoot, jobId);
  checkSource(before, sentinel);
  return { caseId: 'failed-reconstruction', outcome: 'incomplete-no-completed-job',
    refusalCode: 'C20_FB_RECONSTRUCTION_FAILURE_REFUSED', boundary: 'native-restore-extraction', boundaryReached: true,
    noCompletedJob: true };
}

module.exports = Object.freeze({ makeDestination, previewRefusal, missingId, runPreviewFaultCases,
  failCaptureReadback, assertNoAppliedJob, failReconstruction });
