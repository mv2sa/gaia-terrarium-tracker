'use strict';

const CASE_IDS = Object.freeze(['capture-A', 'capture-B', 'reconstruct-A-after-B', 'reconstruct-B',
  'missing-app', 'missing-media', 'cross-a-app-b-media', 'cross-b-app-a-media', 'point-tag-drift',
  'manifest-binding-drift', 'plausible-content-corruption', 'plausible-content-omission',
  'failed-capture-readback', 'failed-reconstruction', 'reconstruct-A-after-faults']);
const REFUSALS = Object.freeze({
  'missing-app': ['C20_FB_MISSING_APP_REFUSED', 'native-app-snapshot-inspection'],
  'missing-media': ['C20_FB_MISSING_MEDIA_REFUSED', 'native-media-snapshot-inspection'],
  'cross-a-app-b-media': ['C20_FB_CROSSPAIR_REFUSED', 'paired-snapshot-tag-verification'],
  'cross-b-app-a-media': ['C20_FB_CROSSPAIR_REFUSED', 'paired-snapshot-tag-verification'],
  'point-tag-drift': ['C20_FB_TAG_DRIFT_REFUSED', 'native-app-tag-verification'],
  'manifest-binding-drift': ['C20_FB_MANIFEST_DRIFT_REFUSED', 'app-manifest-descriptor-binding'],
  'plausible-content-corruption': ['C20_FB_CONTENT_CORRUPTION_REFUSED', 'extracted-payload-content-verification'],
  'plausible-content-omission': ['C20_FB_CONTENT_OMISSION_REFUSED', 'extracted-tree-closure']
});
const RESTORATIONS = Object.freeze(['reconstruct-A-after-B', 'reconstruct-B', 'reconstruct-A-after-faults']);

function isHash(value) { return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value); }

function validPointSummary(value) {
  return value && isHash(value.pointIdSha256) && isHash(value.appNativeIdSha256) &&
    isHash(value.mediaNativeIdSha256) && isHash(value.manifestSha256) &&
    typeof value.sourceCutoff === 'string' && value.compatibilityStrategy === 'B';
}

function validByteSummary(value) {
  return value && Number.isSafeInteger(value.files) && value.files > 0 &&
    Number.isSafeInteger(value.bytes) && value.bytes >= 0;
}

function validRestoration(item) {
  return item?.outcome === 'complete-independent-readback' && item.completedJobReadBack === true &&
    item.pointDescriptorBound === true && validByteSummary(item.ordinaryFiles) &&
    validByteSummary(item.profileFiles) && validByteSummary(item.mediaFiles) &&
    Number.isSafeInteger(item.authority?.tableCount) && item.authority.tableCount > 0 &&
    Number.isSafeInteger(item.authority?.rowCount) && item.authority.rowCount > 0 &&
    Number.isSafeInteger(item.logicalNotes?.documents) && item.logicalNotes.documents > 0 &&
    item.logicalNotes.authorityFieldsMatched === true &&
    item.continuity?.authorityDocumentValid === true && item.continuity.stableReaderMatched === true &&
    Number.isSafeInteger(item.continuity.events) && item.continuity.events > 0 && item.exclusionsVerified === true;
}

function validCapture(item, point) {
  return item?.outcome === 'complete-pair-published' && validPointSummary(item.point) &&
    JSON.stringify(item.point) === JSON.stringify(point) && isHash(item.independentExpectationSha256);
}

function validRefusal(item, caseId) {
  const [refusalCode, boundary] = REFUSALS[caseId];
  return item?.outcome === 'refused-as-required' && item.refusalCode === refusalCode &&
    item.boundary === boundary && item.boundaryReached === true;
}

function validateScenarioEvidence(value) {
  if (!value || value.status !== 'complete' || value.caseCount !== CASE_IDS.length ||
      !Array.isArray(value.cases) || value.cases.length !== CASE_IDS.length ||
      value.cases.some((item, index) => item?.caseId !== CASE_IDS[index])) return false;
  const byId = Object.fromEntries(value.cases.map(item => [item.caseId, item]));
  const descriptors = value.pointDescriptors, expectations = value.independentExpectations;
  if (!descriptors || !validPointSummary(descriptors.A) || !validPointSummary(descriptors.B) ||
      descriptors.A.pointIdSha256 === descriptors.B.pointIdSha256 ||
      descriptors.A.appNativeIdSha256 === descriptors.B.appNativeIdSha256 ||
      descriptors.A.mediaNativeIdSha256 === descriptors.B.mediaNativeIdSha256 ||
      descriptors.A.manifestSha256 === descriptors.B.manifestSha256 ||
      !expectations || !isHash(expectations.A) || !isHash(expectations.B) || expectations.A === expectations.B ||
      !validCapture(byId['capture-A'], descriptors.A) || !validCapture(byId['capture-B'], descriptors.B)) return false;
  if (!RESTORATIONS.every(caseId => validRestoration(byId[caseId]))) return false;
  if (!Object.keys(REFUSALS).every(caseId => validRefusal(byId[caseId], caseId))) return false;
  const readback = byId['failed-capture-readback'];
  const reconstruction = byId['failed-reconstruction'];
  if (readback?.outcome !== 'incomplete-no-point' || readback.refusalCode !== 'C20_FB_READBACK_FAILURE_REFUSED' ||
      readback.boundary !== 'native-capture-readback' || readback.boundaryReached !== true ||
      readback.noCompletePointReturned !== true || readback.originalPointRetained !== true ||
      reconstruction?.outcome !== 'incomplete-no-completed-job' ||
      reconstruction.refusalCode !== 'C20_FB_RECONSTRUCTION_FAILURE_REFUSED' ||
      reconstruction.boundary !== 'native-restore-extraction' || reconstruction.boundaryReached !== true ||
      reconstruction.noCompletedJob !== true) return false;
  const temporal = value.temporalSeparation, guard = value.sourceAccessGuard;
  return temporal?.sourceChangedOnlyBetweenCuts === true && temporal.ordinaryMediaAndAuthorityChanged === true &&
    temporal.originalADescriptorImmutableAfterB === true && temporal.AReconstructedAfterFaults === true &&
    value.sourceAndSentinelProtected === true && guard?.guardedOperations === 16 && guard.sourceAccessAttempts === 0;
}

module.exports = Object.freeze({ CASE_IDS, REFUSALS, RESTORATIONS, isHash, validPointSummary,
  validRestoration, validCapture, validRefusal, validateScenarioEvidence });
