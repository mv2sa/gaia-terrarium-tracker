'use strict';

const { isDemoTerrariumId } = require('./demo-mode');

const CAMERA_DELIMITER = /[\s_.-]/;
const FRAME_FILENAME = /^(.+?)(\d{14})\.(jpe?g)$/i;
const CAMERA_PREFIX_REQUIRED = 'CAMERA_PREFIX_REQUIRED';
const CAMERA_FRAME_OWNERSHIP_REQUIRED = 'CAMERA_FRAME_OWNERSHIP_REQUIRED';

function terrariumHasCameraCapability(terrarium = {}) {
  if (terrarium.role === 'reference' || isDemoTerrariumId(terrarium.id)) return false;
  return terrarium.has_camera !== false || !!String(terrarium.camera_prefix || '').trim();
}

function cameraOwnersFromRegistry(registry) {
  if (!registry || !Array.isArray(registry.terrariums)) return [];
  return registry.terrariums
    .filter(item => item && typeof item.id === 'string' && item.id.trim() &&
      !isDemoTerrariumId(item.id) && terrariumHasCameraCapability(item))
    .map(item => ({
      id: item.id,
      cameraPrefix: typeof item.camera_prefix === 'string' && item.camera_prefix.trim()
        ? item.camera_prefix.trim()
        : null
    }));
}

function cameraOwnershipConfiguration(cameraOwners) {
  const owners = Array.isArray(cameraOwners) ? cameraOwners : [];
  const missingPrefixOwnerIds = owners
    .filter(owner => !String(owner?.cameraPrefix || '').trim())
    .map(owner => owner.id);
  const ownersByNormalizedPrefix = new Map();
  for (const owner of owners) {
    const normalizedPrefix = String(owner?.cameraPrefix || '').trim().toLowerCase();
    if (!normalizedPrefix) continue;
    const matchingOwners = ownersByNormalizedPrefix.get(normalizedPrefix) || [];
    matchingOwners.push(owner.id);
    ownersByNormalizedPrefix.set(normalizedPrefix, matchingOwners);
  }
  const duplicatePrefixes = [...ownersByNormalizedPrefix.entries()]
    .filter(([, ownerIds]) => ownerIds.length > 1)
    .map(([cameraPrefix, ownerIds]) => ({ cameraPrefix, ownerIds }));
  const ambiguousOwnerIds = [...new Set([
    ...missingPrefixOwnerIds,
    ...duplicatePrefixes.flatMap(item => item.ownerIds)
  ])];
  if (owners.length === 0) {
    return { status: 'no_camera_owners', cameraOwnerCount: 0, missingPrefixOwnerIds: [] };
  }
  if (owners.length === 1 && missingPrefixOwnerIds.length === 1) {
    return {
      status: 'legacy_single_camera',
      cameraOwnerCount: 1,
      missingPrefixOwnerIds
    };
  }
  if (owners.length > 1 && ambiguousOwnerIds.length > 0) {
    return {
      status: 'configuration_error',
      code: CAMERA_PREFIX_REQUIRED,
      cameraOwnerCount: owners.length,
      missingPrefixOwnerIds,
      ambiguousOwnerIds,
      ...(duplicatePrefixes.length ? { duplicatePrefixes } : {})
    };
  }
  return {
    status: 'configured',
    cameraOwnerCount: owners.length,
    missingPrefixOwnerIds: []
  };
}

function cameraConfigurationError(configuration) {
  const error = new Error('Camera frames are unavailable until every camera-capable terrarium has a non-empty, case-insensitively unique camera_prefix.');
  error.code = CAMERA_PREFIX_REQUIRED;
  error.status = 409;
  error.cameraStatus = configuration;
  return error;
}

function cameraConfigurationErrorResult(error, { status } = {}) {
  if (!error || error.code !== CAMERA_PREFIX_REQUIRED) return null;
  return {
    status: status || error.status || 409,
    body: {
      error: error.message,
      code: error.code,
      camera_status: error.cameraStatus
    }
  };
}

function cameraConfigurationValidation(previousItems, nextItems) {
  const previous = cameraOwnershipConfiguration(cameraOwnersFromRegistry({
    terrariums: previousItems
  }));
  const next = cameraOwnershipConfiguration(cameraOwnersFromRegistry({
    terrariums: nextItems
  }));
  function conflictIdentities(configuration) {
    if (configuration.status !== 'configuration_error') return new Set();
    const identities = [];
    if (configuration.missingPrefixOwnerIds.length) {
      identities.push(JSON.stringify([
        'missing_prefix',
        [...configuration.missingPrefixOwnerIds].sort()
      ]));
    }
    for (const duplicate of configuration.duplicatePrefixes || []) {
      identities.push(JSON.stringify([
        'duplicate_prefix',
        duplicate.cameraPrefix,
        [...duplicate.ownerIds].sort()
      ]));
    }
    return new Set(identities);
  }
  const previousConflicts = conflictIdentities(previous);
  const newlyAmbiguous = [...conflictIdentities(next)]
    .some(identity => !previousConflicts.has(identity));
  if (!newlyAmbiguous) return null;
  return cameraConfigurationErrorResult(cameraConfigurationError(next));
}

function cameraFrameOwnershipErrorResult(classification) {
  const status = classification?.status || 'invalid_camera_scope';
  const invalid = [
    'invalid_filename',
    'invalid_timestamp',
    'date_mismatch',
    'invalid_camera_scope'
  ].includes(status);
  return {
    status: invalid ? 400 : 409,
    body: {
      error: invalid
        ? 'The requested file is not a valid camera frame.'
        : 'The requested camera frame is not owned by the selected terrarium.',
      code: CAMERA_FRAME_OWNERSHIP_REQUIRED,
      camera_status: {
        status,
        ...(classification?.code ? { code: classification.code } : {})
      }
    }
  };
}

function cameraFrameOwnershipValidation(filename, cameraOwners, terrariumId, options) {
  if (typeof terrariumId !== 'string' || !terrariumId) {
    return cameraFrameOwnershipErrorResult({ status: 'invalid_camera_scope' });
  }
  const classification = classifyCameraFrame(filename, cameraOwners, options);
  if (classification.status === 'owned' && classification.ownerId === terrariumId) return null;
  return cameraFrameOwnershipErrorResult(classification.status === 'owned'
    ? { status: 'other_camera' }
    : classification);
}

function validTimestamp(timestamp) {
  const year = Number(timestamp.slice(0, 4));
  const month = Number(timestamp.slice(4, 6));
  const day = Number(timestamp.slice(6, 8));
  const hour = Number(timestamp.slice(8, 10));
  const minute = Number(timestamp.slice(10, 12));
  const second = Number(timestamp.slice(12, 14));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 &&
    day >= 1 && day <= monthDays[month - 1] &&
    hour <= 23 && minute <= 59 && second <= 59;
}

function parseCameraFrameFilename(filename) {
  const match = String(filename).match(FRAME_FILENAME);
  if (!match || /^uploaded(?:[\s_.-]|$)/i.test(match[1])) return null;
  return {
    cameraBasename: match[1],
    timestamp: match[2],
    extension: match[3].toLowerCase(),
    validTimestamp: validTimestamp(match[2])
  };
}

function cameraPrefixMatchesBasename(cameraBasename, cameraPrefix) {
  const basename = String(cameraBasename).toLowerCase();
  const prefix = String(cameraPrefix).trim().toLowerCase();
  if (!prefix || !basename.startsWith(prefix)) return false;
  return basename.length === prefix.length || CAMERA_DELIMITER.test(basename[prefix.length]);
}

function classifyCameraFrame(filename, cameraOwners, { expectedDate } = {}) {
  const parsed = parseCameraFrameFilename(filename);
  if (!parsed) return { status: 'invalid_filename' };
  if (!parsed.validTimestamp) {
    return { status: 'invalid_timestamp', timestamp: parsed.timestamp };
  }
  const dateToken = expectedDate == null ? null : String(expectedDate).replace(/-/g, '');
  if (dateToken && parsed.timestamp.slice(0, 8) !== dateToken) {
    return { status: 'date_mismatch', timestamp: parsed.timestamp };
  }
  const matches = (Array.isArray(cameraOwners) ? cameraOwners : []).filter(owner =>
    owner && owner.cameraPrefix &&
    cameraPrefixMatchesBasename(parsed.cameraBasename, owner.cameraPrefix));

  if (matches.length > 0) {
    const longestPrefixLength = Math.max(...matches.map(owner => String(owner.cameraPrefix).trim().length));
    const strongest = matches.filter(owner =>
      String(owner.cameraPrefix).trim().length === longestPrefixLength);
    if (strongest.length !== 1) {
      const configuration = cameraOwnershipConfiguration(cameraOwners);
      return {
        status: 'ambiguous_configuration',
        code: configuration.code,
        ownerIds: strongest.map(owner => owner.id)
      };
    }
    return {
      status: 'owned',
      ownerId: strongest[0].id,
      cameraPrefix: strongest[0].cameraPrefix,
      timestamp: parsed.timestamp
    };
  }

  const configuration = cameraOwnershipConfiguration(cameraOwners);
  if (configuration.status === 'legacy_single_camera') {
    return {
      status: 'owned',
      ownerId: configuration.missingPrefixOwnerIds[0],
      cameraPrefix: null,
      legacyFallback: true,
      timestamp: parsed.timestamp
    };
  }
  if (configuration.status === 'configuration_error' &&
      configuration.missingPrefixOwnerIds.length > 0) {
    return {
      status: 'ambiguous_configuration',
      code: configuration.code,
      ownerIds: configuration.missingPrefixOwnerIds
    };
  }
  return { status: 'unowned' };
}

function resolveCameraOwner(cameraOwners, { terrariumId, cameraPrefix } = {}) {
  const owners = Array.isArray(cameraOwners) ? cameraOwners : [];
  const matches = terrariumId
    ? owners.filter(owner => owner.id === terrariumId)
    : owners.filter(owner =>
      owner.cameraPrefix &&
      String(owner.cameraPrefix).toLowerCase() === String(cameraPrefix || '').trim().toLowerCase());
  if (!terrariumId && !String(cameraPrefix || '').trim() &&
      cameraOwnershipConfiguration(owners).status === 'legacy_single_camera') {
    return owners[0];
  }
  return matches.length === 1 ? matches[0] : null;
}

function selectOwnedCameraFrames(filenames, {
  cameraOwners,
  terrariumId,
  cameraPrefix,
  expectedDate
}) {
  const owner = resolveCameraOwner(cameraOwners, { terrariumId, cameraPrefix });
  const configuration = cameraOwnershipConfiguration(cameraOwners);
  const affectedOwnerIds = configuration.ambiguousOwnerIds || [];
  const normalizedRequestedPrefix = String(cameraPrefix || '').trim().toLowerCase();
  const scopeHasConfigurationError = configuration.status === 'configuration_error' && (
    (!terrariumId && !normalizedRequestedPrefix) ||
    affectedOwnerIds.includes(terrariumId) ||
    (normalizedRequestedPrefix && cameraOwners.some(candidate =>
      affectedOwnerIds.includes(candidate.id) &&
      String(candidate.cameraPrefix || '').trim().toLowerCase() === normalizedRequestedPrefix))
  );
  if (!owner) {
    return {
      selected: [],
      rejected: (Array.isArray(filenames) ? filenames : []).map(filename => ({
        filename,
        classification: scopeHasConfigurationError
          ? {
              status: 'ambiguous_configuration',
              code: configuration.code,
              ownerIds: affectedOwnerIds
            }
          : { status: 'invalid_camera_scope' }
      })),
      ...(scopeHasConfigurationError
        ? { configurationError: configuration }
        : {})
    };
  }
  if (scopeHasConfigurationError) {
    return {
      selected: [],
      rejected: (Array.isArray(filenames) ? filenames : []).map(filename => ({
        filename,
        classification: {
          status: 'ambiguous_configuration',
          code: configuration.code,
          ownerIds: affectedOwnerIds
        }
      })),
      configurationError: configuration
    };
  }

  const selected = [];
  const rejected = [];
  for (const filename of filenames) {
    const classification = classifyCameraFrame(filename, cameraOwners, { expectedDate });
    if (classification.status === 'owned' && classification.ownerId === owner.id &&
        (!owner.cameraPrefix ||
          classification.cameraPrefix.toLowerCase() === owner.cameraPrefix.toLowerCase())) {
      selected.push(filename);
    } else {
      rejected.push({
        filename,
        classification: classification.status === 'owned'
          ? { status: 'other_camera', ownerId: classification.ownerId }
          : classification
      });
    }
  }
  return { selected, rejected };
}

module.exports = {
  CAMERA_PREFIX_REQUIRED,
  CAMERA_FRAME_OWNERSHIP_REQUIRED,
  terrariumHasCameraCapability,
  cameraOwnersFromRegistry,
  cameraOwnershipConfiguration,
  cameraConfigurationError,
  cameraConfigurationErrorResult,
  cameraConfigurationValidation,
  cameraFrameOwnershipErrorResult,
  cameraFrameOwnershipValidation,
  parseCameraFrameFilename,
  cameraPrefixMatchesBasename,
  classifyCameraFrame,
  resolveCameraOwner,
  selectOwnedCameraFrames
};
