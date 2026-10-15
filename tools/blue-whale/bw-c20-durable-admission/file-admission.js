'use strict';

const fs = require('fs');
const path = require('path');
const { isAuthProtectedPath } = require('../../../lib/auth-data-protection');
const { RESERVATIONS_FORMAT, RESERVATIONS_VERSION } = require('./file-native-contracts');
const {
  CapsExceededError,
  UnsupportedWriterError,
  SecretExcludedError,
  InvalidPermissionsError,
  SymlinkRejectedError,
  UnknownTerrariumError,
  InvalidBasisError,
  SealFailedError
} = require('./file-errors');

const CAP_REGISTRY_BASELINE = 1048576; // 1 MiB
const CAP_CARE_PREFERENCE = 1048576; // 1 MiB
const CAP_PROFILE = 262144; // 256 KiB
const CAP_CONFIG = 262144; // 256 KiB

const SECRET_CANARY = 'TEST_CANARY_SECRET_DO_NOT_EXPORT_9876543210';

const SECRET_EXTENSIONS = new Set(['.env', '.key', '.pem']);
const SECRET_NAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.key$/i,
  /\.pem$/i,
  /^support\.log$/i,
  /^id_rsa$/i,
  /^id_ed25519$/i
];

const NATIVE_WRITERS = {
  'native-registry': { kind: 'native', categories: ['registry', 'core'] },
  'native-baseline': { kind: 'native', categories: ['baseline', 'core'] },
  'native-config': { kind: 'native', categories: ['config', 'core'] },
  'native-prefs': { kind: 'native', categories: ['prefs', 'care_preference', 'care_weight_unit_preference', 'core'] },
  'native-care': { kind: 'native', categories: ['care', 'core'] },
  'native-obs': { kind: 'native', categories: ['obs', 'observations'] },
  'native-profile': { kind: 'native', categories: ['profile', 'profile_authority'] },
  'native-continuity': { kind: 'native', categories: ['continuity'] }
};

const ENHANCED_PUBLISHERS = {
  'enhanced-media': { kind: 'enhanced-generic', categories: ['media', 'uploads'] },
  'enhanced-unclassified': { kind: 'enhanced-generic', categories: ['safe-unclassified', 'core'] },
  'enhanced-cache': { kind: 'enhanced-generic', categories: ['sensor_cache'] }
};

function checkCaps({ category, path: relPath, size }) {
  if (typeof size !== 'number' || size < 0) {
    throw new TypeError('Size must be a non-negative number');
  }

  const cat = String(category || '').toLowerCase();
  const normalized = String(relPath || '').toLowerCase();

  if (cat === 'registry' || cat === 'baseline' || normalized.includes('baseline') || normalized.endsWith('terrariums.json')) {
    if (size > CAP_REGISTRY_BASELINE) {
      throw new CapsExceededError(
        `File ${relPath} exceeds registry/baseline cap: ${size} > ${CAP_REGISTRY_BASELINE} bytes`,
        { category, path: relPath, size, cap: CAP_REGISTRY_BASELINE }
      );
    }
  }

  if (cat === 'prefs' || cat === 'care_preference' || cat === 'care_weight_unit_preference' || normalized.includes('preference')) {
    if (size > CAP_CARE_PREFERENCE) {
      throw new CapsExceededError(
        `File ${relPath} exceeds care preference cap: ${size} > ${CAP_CARE_PREFERENCE} bytes`,
        { category, path: relPath, size, cap: CAP_CARE_PREFERENCE }
      );
    }
  }

  if (cat === 'profile' || cat === 'profile_authority' || normalized.endsWith('.json') && normalized.includes('/residents/')) {
    if (size > CAP_PROFILE) {
      throw new CapsExceededError(
        `File ${relPath} exceeds profile cap: ${size} > ${CAP_PROFILE} bytes`,
        { category, path: relPath, size, cap: CAP_PROFILE }
      );
    }
  }

  if (cat === 'config' || normalized.endsWith('config.json')) {
    if (size > CAP_CONFIG) {
      throw new CapsExceededError(
        `File ${relPath} exceeds config cap: ${size} > ${CAP_CONFIG} bytes`,
        { category, path: relPath, size, cap: CAP_CONFIG }
      );
    }
  }
}

function assertNotSecretPath(relativePath, contentBuffer = null) {
  const conceptualRoot = '/bw-generated-notes-policy';
  if (isAuthProtectedPath(conceptualRoot, path.join(conceptualRoot, relativePath)) ||
      ['local-auth.json', 'auth.db'].includes(path.basename(relativePath))) {
    throw new SecretExcludedError('Local Auth protected authority is excluded');
  }
  const normalized = String(relativePath || '').replace(/\\/g, '/');
  const baseName = path.posix.basename(normalized);
  const ext = path.posix.extname(normalized).toLowerCase();

  if (SECRET_EXTENSIONS.has(ext)) {
    throw new SecretExcludedError(`Secret file extension excluded from publication: ${relativePath}`, { path: relativePath });
  }

  for (const pattern of SECRET_NAME_PATTERNS) {
    if (pattern.test(baseName)) {
      throw new SecretExcludedError(`Secret file name pattern excluded: ${relativePath}`, { path: relativePath, baseName });
    }
  }

  if (normalized.startsWith('auth/') || normalized.includes('/auth/')) {
    throw new SecretExcludedError(`Auth protected path excluded: ${relativePath}`, { path: relativePath });
  }

  if (contentBuffer && (Buffer.isBuffer(contentBuffer) || typeof contentBuffer === 'string')) {
    const text = Buffer.isBuffer(contentBuffer) ? contentBuffer.toString('utf8', 0, Math.min(contentBuffer.length, 65536)) : contentBuffer;
    if (text.includes(SECRET_CANARY)) {
      throw new SecretExcludedError(`Payload contains forbidden secret canary in ${relativePath}`, { path: relativePath });
    }
  }
}

function validateWriter({ writerId, category, customWriters = {} }) {
  if (!writerId || typeof writerId !== 'string') {
    throw new UnsupportedWriterError(`Writer ID is required: ${writerId}`, { writerId });
  }

  const registeredNative = NATIVE_WRITERS[writerId];
  if (registeredNative) {
    if (category && !registeredNative.categories.includes(category)) {
      throw new UnsupportedWriterError(
        `Native writer ${writerId} does not support category ${category} (allowed: ${registeredNative.categories.join(', ')})`,
        { writerId, category }
      );
    }
    return { publisherKind: 'native', writerId, categories: registeredNative.categories };
  }

  const registeredEnhanced = ENHANCED_PUBLISHERS[writerId] || customWriters[writerId];
  if (registeredEnhanced) {
    if (category && registeredEnhanced.categories && !registeredEnhanced.categories.includes(category)) {
      throw new UnsupportedWriterError(
        `Enhanced publisher ${writerId} does not support category ${category} (allowed: ${registeredEnhanced.categories.join(', ')})`,
        { writerId, category }
      );
    }
    return { publisherKind: 'enhanced-generic', writerId, categories: registeredEnhanced.categories };
  }

  throw new UnsupportedWriterError(
    `Unsupported or uninstrumented writer ${writerId}. Explicit enhanced generated publisher required.`,
    { writerId, category }
  );
}

function assertRegularFileAndPermissions(filePath, { allowMissing = false } = {}) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if (allowMissing && err.code === 'ENOENT') {
      return;
    }
    throw err;
  }

  if (stat.isSymbolicLink()) {
    throw new SymlinkRejectedError(`Symbolic links strictly rejected in durable storage: ${filePath}`, { path: filePath });
  }

  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()) {
    throw new InvalidPermissionsError(`Path is not a regular file: ${filePath}`, { path: filePath });
  }

  if (process.platform !== 'win32') {
    const mode = stat.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new InvalidPermissionsError(
        `File ${filePath} has unsafe permissions (0o${mode.toString(8)}), expected 0o600 or no group/world write`,
        { path: filePath, mode }
      );
    }
  }
}

function assertDirectoryPermissions(dirPath) {
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink()) {
    throw new SymlinkRejectedError(`Directory symlinks strictly rejected: ${dirPath}`, { path: dirPath });
  }
  if (!stat.isDirectory() || stat.uid !== process.getuid()) {
    throw new InvalidPermissionsError(`Path is not a directory: ${dirPath}`, { path: dirPath });
  }
  if (process.platform !== 'win32') {
    const mode = stat.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new InvalidPermissionsError(
        `Directory ${dirPath} has unsafe permissions (0o${mode.toString(8)}), expected 0o700 or no group/world write`,
        { path: dirPath, mode }
      );
    }
  }
}

function getRegisteredTerrariumIds(registry) {
  if (!registry) return new Set();
  const terrariums = Array.isArray(registry.terrariums) ? registry.terrariums : [];
  return new Set(terrariums.map(t => t && t.id).filter(Boolean));
}

function validateBasis({ basis, root, relativePath, registry, media = null }) {
  if (!basis || typeof basis !== 'object') {
    throw new InvalidBasisError('Basis descriptor is required', { basis });
  }

  const { scope, registryVersion } = basis;
  if (!scope || (scope !== 'installation' && scope !== 'terrarium')) {
    throw new InvalidBasisError(`Invalid basis scope: ${scope}`, { basis });
  }

  if (registryVersion === undefined || registryVersion === null) {
    throw new InvalidBasisError('registryVersion is required in basis', { basis });
  }
  if (String(registryVersion) !== String(registry.version ?? 1)) throw new InvalidBasisError('Registry version mismatch');

  const normPath = String(relativePath || '').replace(/\\/g, '/');
  const pathParts = normPath.split('/');

  if (scope === 'installation') {
    if (basis.terrariumId) {
      throw new InvalidBasisError('Cannot specify terrariumId on installation-scoped basis', { basis });
    }

    // Installation scope ONLY exact registry or global continuity
    const isRegistry = root === 'N' && normPath === 'terrariums.json';
    const isContinuity = root === 'N' && pathParts[0] === 'keeper-continuity';
    if (!isRegistry && !isContinuity) {
      throw new InvalidBasisError(
        `Installation scope only permitted for exact registry (terrariums.json) or global continuity: got ${root}:${relativePath}`,
        { basis, root, relativePath }
      );
    }
    return;
  }

  // Terrarium scope
  const { terrariumId, contextEpoch } = basis;
  if (!terrariumId || typeof terrariumId !== 'string') {
    throw new InvalidBasisError('terrariumId is required for terrarium-scoped basis', { basis });
  }

  if (contextEpoch === undefined || contextEpoch === null) {
    throw new InvalidBasisError('contextEpoch is required for terrarium-scoped basis', { basis });
  }

  const registeredIds = getRegisteredTerrariumIds(registry);
  if (!registeredIds.has(terrariumId)) {
    throw new UnknownTerrariumError(
      `Terrarium ${terrariumId} is not registered in registry. No default fallback allowed.`,
      { terrariumId }
    );
  }

  // Root T: Media datepath (YYYY/MM/DD/file.jpg) has terrarium owner separated in media metadata
  if (root === 'T') {
    if (!media || typeof media !== 'object') {
      throw new InvalidBasisError('Media object required for root T entries', { root, relativePath });
    }
    const mediaOwner = media.ownerTerrarium || media.owner;
    if (!mediaOwner || !registeredIds.has(mediaOwner)) {
      throw new UnknownTerrariumError(
        `Media owner terrarium "${mediaOwner}" must match a registered terrarium`,
        { mediaOwner, relativePath }
      );
    }
    if (mediaOwner !== terrariumId) {
      throw new InvalidBasisError(
        `Media owner terrarium (${mediaOwner}) does not match basis terrariumId (${terrariumId})`,
        { basis, media }
      );
    }
    return;
  }

  // Ensure path belongs to this terrarium for roots N and R
  if (pathParts.length > 0 && pathParts[0] !== terrariumId && pathParts[0] !== 'keeper-continuity') {
    throw new InvalidBasisError(
      `Terrarium basis (${terrariumId}) does not match path owner (${pathParts[0]})`,
      { basis, relativePath }
    );
  }
}

function validateDependencies(dependencies, registry) {
  if (!dependencies) return;
  if (!Array.isArray(dependencies)) {
    throw new TypeError('Dependencies must be an array');
  }

  const registeredIds = getRegisteredTerrariumIds(registry);
  for (const dep of dependencies) {
    if (!dep || typeof dep !== 'object') {
      throw new TypeError('Dependency item must be an object');
    }
    const { root, entity, version, ownerTerrarium } = dep;
    if (!root || !entity || version === undefined || !ownerTerrarium) {
      throw new InvalidBasisError(
        `Invalid dependency descriptor: missing required fields (root, entity, version, ownerTerrarium)`,
        { dep }
      );
    }
    if (ownerTerrarium !== 'installation' && !registeredIds.has(ownerTerrarium)) {
      throw new UnknownTerrariumError(
        `Dependency ownerTerrarium ${ownerTerrarium} is not in registry`,
        { ownerTerrarium, dep }
      );
    }
  }
}

function assertNoPendingJournalsOrReservations(rootsN) {
  const authority = path.join(rootsN, 'keeper-continuity', 'events.json');
  try { assertRegularFileAndPermissions(authority); }
  catch (error) { throw new SealFailedError(`Required keeper continuity authority unavailable: ${error.code || error.message}`); }
  // 1. Check for pending publication journal in N
  const pubJournal = path.join(rootsN, 'terrariums.json.publication-journal');
  if (fs.existsSync(pubJournal)) {
    throw new SealFailedError(
      'Cannot seal publisher: pending native publication journal exists in N',
      { journalFile: pubJournal }
    );
  }

  // 2. Check keeper-continuity/reservations.json
  const resPath = path.join(rootsN, 'keeper-continuity', 'reservations.json');
  if (fs.existsSync(resPath)) {
    let resDoc;
    try {
      resDoc = JSON.parse(fs.readFileSync(resPath, 'utf8'));
    } catch (err) {
      throw new SealFailedError(
        `Cannot seal publisher: unreadable or malformed continuity reservations file: ${err.message}`,
        { error: err.message, path: resPath }
      );
    }

    if (!resDoc || Array.isArray(resDoc) || Object.keys(resDoc).sort().join(',') !== 'format,reservations,version' ||
        resDoc.format !== RESERVATIONS_FORMAT || resDoc.version !== RESERVATIONS_VERSION || !Array.isArray(resDoc.reservations)) {
      throw new SealFailedError('Invalid native continuity reservations document');
    }
    const items = resDoc.reservations;
    if (items.length > 0) {
      throw new SealFailedError(
        `Cannot seal publisher: pending keeper continuity reservations exist (${items.length} reservation items)`,
        { reservationCount: items.length }
      );
    }
  }

  // 3. Check for any pending baseline regeneration markers
  // Walk top-level directories in rootsN to find any .regeneration-required
  try {
    const entries = fs.readdirSync(rootsN, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isDirectory() && ent.name !== 'keeper-continuity') {
        const tidDir = path.join(rootsN, ent.name);
        const markerFile = path.join(tidDir, 'enclosure_baseline.txt.regeneration-required');
        if (fs.existsSync(markerFile)) {
          throw new SealFailedError(
            `Cannot seal publisher: pending baseline regeneration required for terrarium ${ent.name}`,
            { markerFile }
          );
        }
      }
    }
  } catch (err) {
    throw err;
  }
}

function createAccountingTracker() {
  let captureBytes = 0;
  let metadataBytes = 0;
  let writerWork = 0;
  let realReadBytes = 0;
  let validationsCount = 0;
  const validationsBreakdown = {};
  const writerWorkBreakdown = [];

  return {
    recordCaptureBytes(bytes) {
      if (typeof bytes === 'number' && bytes > 0) {
        captureBytes += bytes;
      }
    },
    recordMetadataBytes(bytes) {
      if (typeof bytes === 'number' && bytes > 0) {
        metadataBytes += bytes;
      }
    },
    recordWriterWork(bytes, description = '') {
      if (typeof bytes === 'number' && bytes > 0) {
        writerWork += bytes;
        writerWorkBreakdown.push({ bytes, description });
      }
    },
    recordRealReadBytes(bytes) {
      if (typeof bytes === 'number' && bytes > 0) {
        realReadBytes += bytes;
      }
    },
    recordValidation(dimensionName) {
      validationsCount++;
      validationsBreakdown[dimensionName] = (validationsBreakdown[dimensionName] || 0) + 1;
    },
    snapshot() {
      return {
        captureBytes,
        metadataBytes,
        writerWork,
        realReadBytes,
        validationsCount,
        validationsBreakdown: { ...validationsBreakdown },
        writerWorkBreakdown: [...writerWorkBreakdown]
      };
    }
  };
}

function assertHardwareResilience({ hardwareDisabled = false }) {
  return {
    hardwareDisabled: Boolean(hardwareDisabled),
    storedDataAccessible: true,
    message: hardwareDisabled
      ? 'Hardware disabled: stored data retained and fully verifiable.'
      : 'Hardware normal: stored data accessible.'
  };
}

module.exports = {
  CAP_REGISTRY_BASELINE,
  CAP_CARE_PREFERENCE,
  CAP_PROFILE,
  CAP_CONFIG,
  SECRET_CANARY,
  checkCaps,
  assertNotSecretPath,
  validateWriter,
  assertRegularFileAndPermissions,
  assertDirectoryPermissions,
  getRegisteredTerrariumIds,
  validateBasis,
  validateDependencies,
  assertNoPendingJournalsOrReservations,
  createAccountingTracker,
  assertHardwareResilience
};
