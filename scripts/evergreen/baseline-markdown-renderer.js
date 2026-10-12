'use strict';

const path = require('path');
const { createBaselineService } = require('../../lib/services/baseline');
const { createCareService } = require('../../lib/services/care');
const { createBaselineResidentHelpers } = require('../../lib/baseline-residents');
const { formatScheduleEntry } = require('../../lib/environment-events');
const {
  MAX_ACTIVE_RESIDENTS,
  RESIDENT_ID_PATTERN,
  RESIDENT_PHOTO_SLOTS,
  RESIDENT_PHOTO_QUALITY,
  CAMERA_LOCATION_VALUES,
  CAMERA_LOCATION_LABELS
} = require('../../lib/resident-baseline-constants');

function createBaselineMarkdownRenderer() {
  const care = createCareService();
  const serviceHolder = { current: null };
  const residents = createBaselineResidentHelpers({
    path, residentIdPattern: RESIDENT_ID_PATTERN,
    residentPhotoSlots: RESIDENT_PHOTO_SLOTS,
    residentPhotoQuality: RESIDENT_PHOTO_QUALITY,
    maxActiveResidents: MAX_ACTIVE_RESIDENTS,
    cameraLocationValues: CAMERA_LOCATION_VALUES,
    cameraLocationLabels: CAMERA_LOCATION_LABELS,
    sanitizeEnvironmentTargets: care.sanitizeEnvironmentTargets,
    emptyBaseline: () => serviceHolder.current.emptyBaseline(),
    normalizeBaselineCareProfiles: value => serviceHolder.current.normalizeBaselineCareProfiles(value),
    residentPhotoRelativePath: () => '', safeResidentReferencePhotoPath: () => null,
    normalizeResidentReferenceScores: value => value || {}
  });
  serviceHolder.current = createBaselineService({
    getTerrariumPaths: () => { throw new Error('Baseline renderer does not resolve terrarium paths.'); },
    defaultGeneralInstructions: '', normalizeBaselineResidents: residents.normalizeBaselineResidents,
    normalizeBaselineEnclosure: residents.normalizeBaselineEnclosure,
    normalizeCareProfile: residents.normalizeCareProfile,
    careProfileForSpecies: residents.careProfileForSpecies,
    slugifyResidentId: residents.slugifyResidentId,
    sanitizeEnvironmentTargets: care.sanitizeEnvironmentTargets,
    formatScheduleEntry, cameraLocationLabel: residents.cameraLocationLabel,
    persistBaseline: () => { throw new Error('Baseline renderer cannot persist data.'); }
  });
  return serviceHolder.current.generateBaselineMarkdown;
}

module.exports = { createBaselineMarkdownRenderer };
