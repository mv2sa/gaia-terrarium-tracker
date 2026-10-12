'use strict';

const crypto = require('crypto');
const { canonical, hasExactKeys, RESIDENT_ID, RESIDENT_REFERENCE_SLOTS, TERRARIUM_ID } = require('./resident-profile-schema');

const FORMAT = 'terrarium-tracker-backup';
const VERSION = 2;
const SCOPE = 'protected_resident_profile';
const MANIFEST_PATH = 'backup-manifest.json';
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const EXCLUSIONS = Object.freeze(['auth', 'account-attribution', 'care-profiles', 'pending-candidates', 'observations', 'external-camera-frames']);
const REQUIRED = Object.freeze({
  resident_history: 'protected/resident-history.json',
  resident_profile: 'protected/resident-profile.json',
  derived_index: 'protected/chronology.md'
});
const TOP_KEYS = ['format', 'version', 'archive_scope', 'generated_at', 'subject', 'exclusions', 'omissions', 'files'];
const SUBJECT_KEYS = ['terrarium_id', 'resident_id', 'source_context_epoch'];
const OMISSION_KEYS = ['media_id', 'reason'];
const FILE_KEYS = ['path', 'category', 'size', 'sha256'];
const MEDIA_FILE_KEYS = [...FILE_KEYS, 'media_id'];
const MEDIA_ID = /^resident-reference:(profile|head|body|side)$/;
const SHA256 = /^[a-f0-9]{64}$/;

function failure(error) {
  return { valid: false, error };
}

function canonicalIso(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function mediaSlot(mediaId) {
  const match = MEDIA_ID.exec(mediaId);
  return match ? match[1] : null;
}

function normalizedFile(file) {
  return {
    path: file.path,
    category: file.category,
    size: file.size,
    sha256: file.sha256,
    ...(file.media_id ? { media_id: file.media_id } : {})
  };
}

function compareFiles(left, right) {
  const order = ['resident_history', 'resident_profile', 'derived_index', 'resident_media'];
  const categoryOrder = order.indexOf(left.category) - order.indexOf(right.category);
  if (categoryOrder) return categoryOrder;
  return left.path.localeCompare(right.path);
}

function buildProtectedResidentManifest({ generatedAt, terrariumId, residentId, sourceContextEpoch, omissions, files }) {
  const manifest = {
    format: FORMAT,
    version: VERSION,
    archive_scope: SCOPE,
    generated_at: generatedAt,
    subject: { terrarium_id: terrariumId, resident_id: residentId, source_context_epoch: sourceContextEpoch },
    exclusions: [...EXCLUSIONS],
    omissions: (omissions || []).map(item => ({ media_id: item.media_id, reason: 'selected-media-missing' }))
      .sort((left, right) => left.media_id.localeCompare(right.media_id)),
    files: (files || []).map(normalizedFile).sort(compareFiles)
  };
  const checked = validateProtectedResidentManifest(manifest);
  if (!checked.valid) throw Object.assign(new Error(checked.error), { code: checked.error });
  return manifest;
}

function validateProtectedResidentManifest(manifest, payloadNames) {
  if (!hasExactKeys(manifest, TOP_KEYS) || manifest.format !== FORMAT || manifest.version !== VERSION ||
      manifest.archive_scope !== SCOPE) return failure('PROTECTED_MANIFEST_INVALID');
  if (!canonicalIso(manifest.generated_at)) return failure('PROTECTED_GENERATED_AT_INVALID');
  if (!hasExactKeys(manifest.subject, SUBJECT_KEYS) || typeof manifest.subject.terrarium_id !== 'string' ||
      typeof manifest.subject.resident_id !== 'string' || typeof manifest.subject.source_context_epoch !== 'string' ||
      !TERRARIUM_ID.test(manifest.subject.terrarium_id) || !RESIDENT_ID.test(manifest.subject.resident_id) ||
      !SHA256.test(manifest.subject.source_context_epoch)) {
    return failure('PROTECTED_SUBJECT_INVALID');
  }
  if (!Array.isArray(manifest.exclusions) || manifest.exclusions.length !== EXCLUSIONS.length ||
      manifest.exclusions.some((value, index) => value !== EXCLUSIONS[index])) return failure('PROTECTED_EXCLUSIONS_INVALID');
  if (!Array.isArray(manifest.omissions) || manifest.omissions.length > RESIDENT_REFERENCE_SLOTS.length) {
    return failure('PROTECTED_OMISSION_INVALID');
  }
  const omissions = new Set();
  for (const omission of manifest.omissions) {
    if (!hasExactKeys(omission, OMISSION_KEYS) || omission.reason !== 'selected-media-missing' ||
        !mediaSlot(omission.media_id) || omissions.has(omission.media_id)) return failure('PROTECTED_OMISSION_INVALID');
    omissions.add(omission.media_id);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length > 7) {
    return failure('PROTECTED_FILES_INVALID');
  }
  const paths = new Set();
  const media = new Set();
  const required = new Set();
  for (const file of manifest.files) {
    const isMedia = file?.category === 'resident_media';
    if (!hasExactKeys(file, isMedia ? MEDIA_FILE_KEYS : FILE_KEYS) || typeof file.path !== 'string' ||
        !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE_BYTES ||
        typeof file.sha256 !== 'string' || !SHA256.test(file.sha256) || paths.has(file.path)) return failure('PROTECTED_FILE_INVALID');
    paths.add(file.path);
    if (isMedia) {
      const slot = mediaSlot(file.media_id);
      if (!slot || media.has(file.media_id) || omissions.has(file.media_id) ||
          file.path !== `protected/media/${slot}.jpg`) return failure('PROTECTED_MEDIA_INVALID');
      media.add(file.media_id);
    } else {
      if (REQUIRED[file.category] !== file.path || required.has(file.category)) return failure('PROTECTED_CATEGORY_INVALID');
      required.add(file.category);
    }
  }
  if (!Object.keys(REQUIRED).every(category => required.has(category))) return failure('PROTECTED_REQUIRED_FILE_MISSING');
  if (payloadNames !== undefined) {
    if (!Array.isArray(payloadNames)) return failure('PROTECTED_PAYLOAD_CLOSURE');
    const payloads = new Set();
    for (const name of payloadNames) {
      if (typeof name !== 'string' || !name || name.endsWith('/') || payloads.has(name)) return failure('PROTECTED_PAYLOAD_CLOSURE');
      payloads.add(name);
    }
    if (!payloads.has(MANIFEST_PATH) || payloads.size !== paths.size + 1 ||
        [...paths].some(name => !payloads.has(name)) || [...payloads].some(name => name !== MANIFEST_PATH && !paths.has(name))) {
      return failure('PROTECTED_PAYLOAD_CLOSURE');
    }
  }
  return { valid: true, value: manifest };
}

function protectedManifestBytes(manifest) {
  return Buffer.from(`${canonical(manifest)}\n`, 'utf8');
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

module.exports = {
  buildProtectedResidentManifest,
  protectedManifestBytes,
  sha256,
  validateProtectedResidentManifest
};
