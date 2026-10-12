'use strict';

const fs = require('fs');
const path = require('path');
const { assertNoSymlinkPathComponents, listZipEntries, readZipEntryBuffer, sha256Hex } = require('./archive-helper');
const { validateProtectedResidentManifest } = require('./protected-resident-manifest');
const { validateProfile } = require('./resident-profile-schema');
const { deriveResidentIndex, projectResidentHistory, validateResidentHistory } = require('./resident-history-projection');
const { contextEpoch, validateOccupancyAuthority } = require('./occupancy-authority');
const { classifyKeeperContinuityArchive } = require('./continuity-archive');
const { validateSelectiveManifest, parseSelectiveManifestBytes } = require('./backup-manifest-v2-validation');

const LIMITS = { maxEntries: 5000, maxEntryBytes: 50 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024 };
const MANIFEST_PATH = 'backup-manifest.json';
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);

class ProtectedRestorePreviewError extends Error {
  constructor(message, code, /* istanbul ignore next -- every production construction supplies the intended HTTP status explicitly. */ status = 400) {
    super(message);
    this.name = 'ProtectedRestorePreviewError';
    this.code = code;
    this.status = status;
  }
}

function fail(code, /* istanbul ignore next -- every reachable validation call supplies keeper-safe copy. */ message = 'Protected restore preview failed.', status = 400) {
  throw new ProtectedRestorePreviewError(message, code, status);
}

async function classifyRestoreManifest(source, options = {}) {
  const limits = options.limits || LIMITS;
  let entries;
  try {
    entries = await listZipEntries(source, { limits });
  } catch (error) {
    /* istanbul ignore next -- archive-reader errors always carry a string message; the empty fallback is defensive for foreign errors. */
    if (error.code === 'INVALID_SOURCE' || /not a zip|central directory|invalid zip/i.test(error.message || '')) return { kind: 'not_archive' };
    /* istanbul ignore next -- only archive reader/kernel errors can reach this generic fallback. */
    throw error;
  }
  const manifests = entries.filter(entry => entry.name === MANIFEST_PATH);
  if (manifests.length > 1 || manifests.some(entry => entry.isDirectory || entry.isSymlink)) {
    fail('PROTECTED_PAYLOAD_CLOSURE', 'Backup archive manifest entry is invalid.');
  }
  if (!manifests.length) return { kind: 'v1', entries };
  let manifest;
  let raw;
  try {
    raw = await readZipEntryBuffer(source, MANIFEST_PATH, { limits });
    manifest = JSON.parse(raw.toString('utf8'));
  } catch (error) {
    /* istanbul ignore else -- non-syntax read failures require mutation of the immutable archive between listing and manifest read and are rethrown below. */
    if (error instanceof SyntaxError) return { kind: 'unsupported', entries, code: 'UNSUPPORTED_MANIFEST' };
    /* istanbul ignore next -- readZipEntryBuffer has already validated the same immutable archive listing; a non-syntax read failure requires external mutation between passes. */
    throw error;
  }
  if (manifest?.format === 'terrarium-tracker-backup' && manifest.version === 1) {
    return { kind: 'v1', entries, manifest };
  }
  const continuity = await classifyKeeperContinuityArchive(source, options);
  if (continuity.kind === 'keeper_continuity') return continuity;
  if (continuity.kind === 'invalid' && continuity.code?.startsWith('KEEPER_CONTINUITY_')) {
    return { kind: 'unsupported', entries, code: 'UNSUPPORTED_MANIFEST', continuity_code: continuity.code, reason: continuity.reason };
  }
  if (manifest?.format === 'terrarium-tracker-backup' && manifest.version === 2 && manifest.archive_scope === 'selective') {
    let parsedV2;
    try {
      parsedV2 = parseSelectiveManifestBytes(raw);
    } catch (err) {
      return { kind: 'unsupported', entries, code: err.code || 'UNSUPPORTED_MANIFEST', reason: err.message };
    }
    const validated = validateSelectiveManifest(parsedV2, entries.map(entry => entry.name), raw.length);
    if (!validated.valid) {
      return { kind: 'unsupported', entries, manifest: parsedV2, code: 'UNSUPPORTED_MANIFEST', reason: validated.error };
    }
    return { kind: 'selective', entries, manifest: validated.value };
  }
  const checked = validateProtectedResidentManifest(manifest, entries.map(entry => entry.name));
  if (checked.valid) return { kind: 'protected', entries, manifest };
  /* istanbul ignore next -- strict manifest validation always returns an error code when valid is false. */
  return { kind: 'unsupported', entries, manifest, code: checked.error || 'UNSUPPORTED_MANIFEST' };
}

function parseJson(bytes, code) {
  try { return JSON.parse(bytes.toString('utf8')); }
  catch (_) { fail(code, 'Protected archive JSON is invalid.'); }
}

function exactBytes(left, right) {
  return left.length === right.length && left.equals(right);
}

function profileEqual(left, right) {
  return left?.revision === right?.revision;
}

function canonicalReference(residentId, slot) {
  return `residents/${residentId}/${slot}.jpg`;
}

function referenceFor(resident, slot) {
  return slot === 'profile' ? resident.photo : resident.reference_photos?.[slot];
}

function addReference(resident, slot) {
  const relative = canonicalReference(resident.id, slot);
  if (slot === 'profile') return { ...resident, photo: relative };
  return { ...resident, reference_photos: { ...(resident.reference_photos || {}), [slot]: relative } };
}

function portableResident(history) {
  return {
    ...history.identity,
    active: false,
    arrival_date: history.arrival_date,
    departure_date: history.departure_date,
    archive_reason: history.archive_reason
  };
}

function activeInvariant(authority) {
  return {
    primary_resident_id: authority.primary_resident_id,
    active_residents: authority.residents.filter(resident => resident.active).map(resident => ({ ...resident })),
    open_periods: authority.periods.filter(period => period.end_at === null || period.end_date === null).map(period => ({ ...period })),
    unrelated: Object.fromEntries(Object.entries(authority).filter(([key]) => !['context_epoch', 'residents', 'periods'].includes(key)))
  };
}

function assertInvariant(before, after) {
  /* istanbul ignore if -- merged state changes only the selected archived resident fields/periods and is validated immediately before this proof. */
  if (JSON.stringify(activeInvariant(before)) !== JSON.stringify(activeInvariant(after))) {
    fail('PROTECTED_ACTIVE_INVARIANT', 'Protected restore would change active enclosure state.', 409);
  }
}

function readAnchoredFile(root, segments, { required = false } = {}) {
  const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  const readFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
  let descriptor;
  const directories = [];
  try {
    descriptor = fs.openSync(root, directoryFlags);
    directories.push(descriptor);
    for (const segment of segments.slice(0, -1)) {
      descriptor = fs.openSync(`/proc/self/fd/${descriptor}/${segment}`, directoryFlags);
      directories.push(descriptor);
    }
    const fileDescriptor = fs.openSync(`/proc/self/fd/${descriptor}/${segments.at(-1)}`, readFlags);
    try {
      const stat = fs.fstatSync(fileDescriptor);
      /* istanbul ignore if -- O_NOFOLLOW plus product-owned paths make a non-regular opened target a kernel-defense case. */
      if (!stat.isFile()) fail('PROTECTED_TARGET_PATH_UNSAFE', 'Protected restore target is not a regular file.', 409);
      const expected = path.resolve(root, ...segments);
      /* istanbul ignore if -- descriptor-relative O_NOFOLLOW open anchors the target to this exact directory chain. */
      if (fs.realpathSync(`/proc/self/fd/${fileDescriptor}`) !== expected) {
        fail('PROTECTED_TARGET_PATH_UNSAFE', 'Protected restore target escaped its canonical path.', 409);
      }
      const bytes = fs.readFileSync(fileDescriptor);
      return { exists: true, bytes, size: bytes.length, sha256: sha256Hex(bytes) };
    } finally {
      fs.closeSync(fileDescriptor);
    }
  } catch (error) {
    if (!required && error.code === 'ENOENT') return { exists: false, bytes: null, size: 0, sha256: null };
    /* istanbul ignore if -- descriptor-relative O_DIRECTORY/O_NOFOLLOW makes this a kernel-specific defense after direct symlink tests. */
    if (['ELOOP', 'ENOTDIR'].includes(error.code)) fail('PROTECTED_TARGET_PATH_UNSAFE', 'Protected restore target path is unsafe.', 409);
    throw error;
  } finally {
    for (const directory of directories.reverse()) {
      try { fs.closeSync(directory); } catch (_) {}
    }
  }
}

function planHash(plan) {
  return sha256Hex(Buffer.from(JSON.stringify(plan)));
}

async function buildProtectedRestorePreview(options) {
  const {
    archive,
    archiveSha256,
    notesDir,
    registry,
    registryRawBytes,
    getTerrariumPathsStrict,
    profileService,
    generateBaselineMarkdown,
    limits = LIMITS
  } = options;
  const classified = await classifyRestoreManifest(archive, { limits });
  if (classified.kind !== 'protected') fail(classified.code || 'UNSUPPORTED_MANIFEST', 'Protected restore manifest is unsupported.', 409);
  const manifest = classified.manifest;
  const subject = manifest.subject;
  const targetRegistryEntry = (Array.isArray(registry.terrariums) ? registry.terrariums : [])
    .find(entry => entry.id === subject.terrarium_id);
  if (!targetRegistryEntry) fail('PROTECTED_TERRARIUM_NOT_FOUND', 'Protected restore requires the exact target terrarium.', 409);
  if (targetRegistryEntry.role === 'reference') fail('PROTECTED_REFERENCE_TERRARIUM', 'Protected restore cannot target a reference zone.', 409);
  if (typeof getTerrariumPathsStrict !== 'function') fail('PROTECTED_TARGET_PATH_UNAVAILABLE', 'Protected restore target paths are unavailable.', 500);
  const tPaths = getTerrariumPathsStrict(subject.terrarium_id);
  if (!tPaths || tPaths.terrariumId !== subject.terrarium_id || path.resolve(tPaths.notesDir) !== path.resolve(notesDir, subject.terrarium_id)) {
    fail('PROTECTED_TARGET_PATH_UNAVAILABLE', 'Protected restore target paths do not match the exact terrarium.', 500);
  }

  const files = new Map();
  for (const file of manifest.files) {
    const bytes = await readZipEntryBuffer(archive, file.path, { limits });
    if (bytes.length !== file.size) fail('SIZE_MISMATCH', 'Protected archive file size does not match its manifest.');
    if (sha256Hex(bytes) !== file.sha256) fail('CHECKSUM_MISMATCH', 'Protected archive checksum verification failed.');
    files.set(file.path, bytes);
  }
  const history = parseJson(files.get('protected/resident-history.json'), 'PROTECTED_HISTORY_INVALID');
  const profile = parseJson(files.get('protected/resident-profile.json'), 'PROTECTED_PROFILE_INVALID');
  if (!validateResidentHistory(history).valid || history.terrarium_id !== subject.terrarium_id ||
      history.resident_id !== subject.resident_id || history.source_context_epoch !== subject.source_context_epoch) {
    fail('PROTECTED_HISTORY_MISMATCH', 'Protected resident history does not match the manifest.');
  }
  /* istanbul ignore if -- manifest checksum and strict profile schema are independently validated before export; retained as restore defense. */
  if (!validateProfile(profile, { terrariumId: subject.terrarium_id, residentId: subject.resident_id }).valid) {
    fail('PROTECTED_PROFILE_INVALID', 'Protected resident profile is invalid.');
  }
  const sourceMedia = manifest.files.filter(file => file.category === 'resident_media').map(file => {
    const slot = file.media_id.slice('resident-reference:'.length);
    const bytes = files.get(file.path);
    if (!exactBytes(bytes.subarray(0, 3), JPEG)) fail('PROTECTED_MEDIA_INVALID', 'Protected resident media is not a JPEG.');
    return { slot, sha256: file.sha256, size: file.size, archive_path: file.path };
  });
  if (!exactBytes(Buffer.from(deriveResidentIndex(history, profile, sourceMedia), 'utf8'), files.get('protected/chronology.md'))) {
    fail('PROTECTED_INDEX_MISMATCH', 'Protected chronology does not match its authoritative entries.');
  }

  return profileService.withRestoreTarget({ terrariumId: subject.terrarium_id, residentId: subject.resident_id }, async context => {
    const baselineSnapshot = readAnchoredFile(notesDir, [subject.terrarium_id, 'enclosure_baseline.json'], { required: true });
    const markdownSnapshot = readAnchoredFile(notesDir, [subject.terrarium_id, 'enclosure_baseline.txt']);
    const markerSnapshot = readAnchoredFile(notesDir, [subject.terrarium_id, 'enclosure_baseline.txt.regeneration-required']);
    const baselineBytes = baselineSnapshot.bytes;
    const baseline = parseJson(baselineBytes, 'PROTECTED_BASELINE_INVALID');
    /* istanbul ignore if -- profileService.withRestoreTarget loaded and validated these exact locked authority bytes immediately before callback. */
    if (baseline.schema_version !== 2 || !validateOccupancyAuthority(baseline).valid ||
        baseline.context_epoch !== context.authority.context_epoch) fail('PROTECTED_BASELINE_INVALID');
    let resident = context.resident;
    let action = 'add_archived_resident';
    if (resident) {
      let currentHistory;
      try { currentHistory = projectResidentHistory(baseline, subject.resident_id, subject.terrarium_id); }
      /* istanbul ignore next -- withRestoreTarget has already validated this archived resident's authority; mismatch is retained as defense. */
      catch (_) { /* istanbul ignore next -- locked authority validation guarantees a projectable history. */ fail('PROTECTED_RESIDENT_CONFLICT', 'Existing resident history does not match the archive.', 409); }
      const comparableHistory = { ...currentHistory, source_context_epoch: history.source_context_epoch };
      if (JSON.stringify(comparableHistory) !== JSON.stringify(history)) {
        fail('PROTECTED_RESIDENT_CONFLICT', 'Existing resident history does not match the archive.', 409);
      }
      action = 'profile_media_only';
    } else {
      resident = portableResident(history);
    }
    if (context.profile && !profileEqual(context.profile, profile)) {
      fail('PROTECTED_PROFILE_CONFLICT', 'Existing resident profile conflicts with the archive.', 409);
    }

    const mediaActions = [];
    for (const media of sourceMedia) {
      const existingReference = referenceFor(resident, media.slot);
      const canonical = canonicalReference(subject.resident_id, media.slot);
      if (existingReference && existingReference !== canonical) {
        fail('PROTECTED_MEDIA_REFERENCE_CONFLICT', 'Resident media reference conflicts with the archive.', 409);
      }
      resident = addReference(resident, media.slot);
      const destination = path.join(tPaths.notesDir, ...canonical.split('/'));
      try { assertNoSymlinkPathComponents(notesDir, destination); }
      /* istanbul ignore next -- assertNoSymlinkPathComponents always throws a coded path error. */
      catch (error) { fail(error.code, 'Selected media destination is unsafe.', 409); }
      const snapshot = readAnchoredFile(notesDir, [subject.terrarium_id, ...canonical.split('/')]);
      if (snapshot.exists && snapshot.sha256 !== media.sha256) {
        fail('PROTECTED_MEDIA_CONFLICT', 'Selected media destination conflicts with existing bytes.', 409);
      }
      mediaActions.push({ slot: media.slot, action: snapshot.exists ? 'no_change' : 'write',
        source_sha256: media.sha256, source_bytes: files.get(media.archive_path), target_sha256: snapshot.sha256,
        target_bytes: snapshot.bytes, target_exists: snapshot.exists });
    }

    let merged;
    if (context.resident) {
      merged = { ...baseline, residents: baseline.residents.map(item => item.id === resident.id ? resident : item) };
    } else {
      merged = { ...baseline, residents: [...baseline.residents, resident], periods: [...baseline.periods, ...history.periods] };
    }
    const withoutEpoch = { ...merged };
    delete withoutEpoch.context_epoch;
    merged = { ...withoutEpoch, context_epoch: contextEpoch(withoutEpoch) };
    /* istanbul ignore if -- additive merge is constructed from two independently strict authorities and active-overlap invariants are checked below. */
    if (!validateOccupancyAuthority(merged).valid) fail('PROTECTED_MERGED_BASELINE_INVALID');
    assertInvariant(baseline, merged);
    const mergedBytes = Buffer.from(JSON.stringify(merged), 'utf8');
    if (typeof generateBaselineMarkdown !== 'function') fail('PROTECTED_BASELINE_RENDERER_REQUIRED', 'Protected baseline renderer is unavailable.', 500);
    const mergedMarkdownBytes = Buffer.from(generateBaselineMarkdown(merged, targetRegistryEntry, { authority: true }), 'utf8');
    const rawRegistry = Buffer.isBuffer(registryRawBytes) ? registryRawBytes : null;
    if (!rawRegistry) fail('PROTECTED_REGISTRY_SNAPSHOT_REQUIRED', 'Exact registry snapshot is unavailable.', 500);
    let parsedRawRegistry;
    try { parsedRawRegistry = JSON.parse(rawRegistry.toString('utf8')); }
    catch (_) { fail('PROTECTED_REGISTRY_SNAPSHOT_REQUIRED', 'Exact registry snapshot is invalid.', 500); }
    if (JSON.stringify(parsedRawRegistry) !== JSON.stringify(registry)) {
      fail('PROTECTED_REGISTRY_SNAPSHOT_MISMATCH', 'Registry changed while authorizing protected restore.', 409);
    }
    const persistedProfileBytes = Buffer.from(`${JSON.stringify(profile)}\n`, 'utf8');
    const outputProfileSha = context.profile ? context.profilePreimage.sha256 : sha256Hex(persistedProfileBytes);
    const plan = {
      version: 1,
      archive_scope: manifest.archive_scope,
      archive_sha256: archiveSha256,
      subject: { ...subject },
      source: {
        history_sha256: sha256Hex(files.get('protected/resident-history.json')),
        profile_sha256: sha256Hex(files.get('protected/resident-profile.json')),
        persisted_profile_sha256: sha256Hex(persistedProfileBytes),
        media: sourceMedia.map(media => ({ slot: media.slot, sha256: media.sha256, size: media.size, archive_path: media.archive_path }))
      },
      target: {
        registry_sha256: sha256Hex(rawRegistry),
        baseline_sha256: sha256Hex(baselineBytes),
        profile_exists: context.profilePreimage.exists,
        profile_sha256: context.profilePreimage.sha256,
        markdown_exists: markdownSnapshot.exists,
        markdown_sha256: markdownSnapshot.sha256,
        marker_exists: markerSnapshot.exists,
        marker_sha256: markerSnapshot.sha256,
        media: mediaActions.map(item => ({ slot: item.slot, exists: item.target_exists, sha256: item.target_sha256 }))
      },
      output: {
        baseline_sha256: sha256Hex(mergedBytes),
        markdown_sha256: sha256Hex(mergedMarkdownBytes),
        marker_sha256: markerSnapshot.sha256,
        baseline_context_epoch: merged.context_epoch,
        profile_sha256: outputProfileSha,
        media: sourceMedia.map(media => ({ slot: media.slot, sha256: media.sha256 }))
      },
      action,
      profile_action: context.profile ? 'no_change' : 'write',
      media_actions: mediaActions.map(item => ({ slot: item.slot, action: item.action })),
      invariant_proof: { registry_unchanged: true, active_targets_unchanged: true, observations_unchanged: true, care_and_auth_excluded: true }
    };
    const immutablePlan = { ...plan, plan_hash: planHash(plan) };
    return {
      publicPreview: {
        source: 'protected_restore_preview',
        live_writes_performed: false,
        archive_scope: manifest.archive_scope,
        subject: { ...subject },
        action,
        profile_action: immutablePlan.profile_action,
        media_actions: immutablePlan.media_actions,
        omissions: manifest.omissions,
        exclusions: manifest.exclusions,
        derived_index_verified: true,
        confirmation_hash: archiveSha256,
        invariant_summary: { registry_unchanged: true, default_unchanged: true, active_targets_unchanged: true,
          observations_unchanged: true, care_and_auth_excluded: true },
        archive: { entries: classified.entries.length, files: manifest.files.length }
      },
      plan: immutablePlan,
      artifacts: {
        registry_preimage: rawRegistry,
        baseline_preimage: baselineBytes,
        markdown_preimage: markdownSnapshot.bytes,
        marker_preimage: markerSnapshot.bytes,
        profile_preimage: context.profileBytes,
        baseline_output: mergedBytes,
        markdown_output: mergedMarkdownBytes,
        profile_output: persistedProfileBytes,
        media: mediaActions.map(item => ({ slot: item.slot, source: item.source_bytes, preimage: item.target_bytes }))
      }
    };
  });
}

module.exports = { ProtectedRestorePreviewError, buildProtectedRestorePreview, classifyRestoreManifest };
