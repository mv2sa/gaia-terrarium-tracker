'use strict';

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { createZipStream } = require('../archive-helper');
const {
  combineExportFailures,
  ensureExportScratchDir,
  removeScratchDir,
  stageFileToScratch,
  writeZipEntriesToFile
} = require('../backup-export-jobs');
const { projectResidentHistory, deriveResidentIndex } = require('../resident-history-projection');
const {
  buildProtectedResidentManifest,
  protectedManifestBytes,
  sha256,
  validateProtectedResidentManifest
} = require('../protected-resident-manifest');
const { makeProfile } = require('../resident-profile-schema');

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
}

async function stageBuffer(buffer, scratchPath) {
  return stageFileToScratch({ source: Readable.from([buffer]), scratchPath });
}

async function createProtectedResidentArchive(options) {
  const {
    profileService,
    mediaService,
    terrariumId,
    residentId,
    mediaIds,
    tmpPath,
    destPath,
    scratchDir,
    generatedAt,
    onProgress = () => {},
    stageFile = stageFileToScratch,
    removeScratch = removeScratchDir
  } = options;
  const generatedDate = new Date(generatedAt);
  if (!Number.isFinite(generatedDate.getTime()) || generatedDate.toISOString() !== generatedAt) {
    throw Object.assign(new Error('Protected export timestamp is invalid.'), { code: 'PROTECTED_GENERATED_AT_INVALID' });
  }
  ensureExportScratchDir(scratchDir);
  let primaryError = null;
  let result;
  try {
    const frozen = await profileService.withArchivedProfile({ terrariumId, residentId }, async ({ authority, profile, tPaths }) => {
      // Check under the same lock that freezes the exported profile and media.
      // An explicit null covers only the absence of a saved profile.
      if ((profile?.revision ?? null) !== options.expectedRevision) {
        throw Object.assign(new Error('The saved profile changed.'), { code: 'PROFILE_REVISION_CONFLICT' });
      }
      const resident = authority.residents.find(item => item.id === residentId && item.active === false);
      /* istanbul ignore if -- withArchivedProfile already proves this under the same baseline lock. */
      if (!resident) throw Object.assign(new Error('Resident must be archived.'), { code: 'PROFILE_RESIDENT_NOT_ARCHIVED' });
      const frozenProfile = profile || makeProfile({ terrariumId, residentId });
      const history = projectResidentHistory(authority, residentId, terrariumId);
      const stagedMedia = [];
      const omissions = [];
      onProgress({ phase: 'scanning', filesProcessed: 0, filesTotal: mediaIds.length + 3, bytesProcessed: 0, bytesTotal: 0 });
      for (const mediaId of mediaIds) {
        const opened = mediaService.resolveFrozen({ terrariumId, residentId, mediaId, resident, tPaths });
        if (!opened) {
          omissions.push({ media_id: mediaId });
          continue;
        }
        const scratchPath = path.join(scratchDir, `media-${opened.slot}.jpg`);
        let stageError = null;
        let closeError = null;
        try {
          const staged = await stageFile({
            source: fs.createReadStream(null, { fd: opened.descriptor, autoClose: false, start: 0 }),
            scratchPath
          });
          stagedMedia.push({
            media_id: mediaId,
            slot: opened.slot,
            scratchPath,
            size: staged.size,
            sha256: staged.sha256
          });
        } catch (error) {
          stageError = error;
        } finally {
          try { opened.close(); } catch (error) { closeError = error; }
        }
        if (stageError || closeError) throw combineExportFailures(stageError || closeError, stageError ? closeError : null);
      }

      const historyBytes = jsonBytes(history);
      const profileBytes = jsonBytes(frozenProfile);
      const indexBytes = Buffer.from(deriveResidentIndex(history, frozenProfile, stagedMedia), 'utf8');
      const small = [
        { path: 'protected/resident-history.json', category: 'resident_history', bytes: historyBytes, scratch: 'resident-history.json' },
        { path: 'protected/resident-profile.json', category: 'resident_profile', bytes: profileBytes, scratch: 'resident-profile.json' },
        { path: 'protected/chronology.md', category: 'derived_index', bytes: indexBytes, scratch: 'chronology.md' }
      ];
      for (const entry of small) {
        entry.scratchPath = path.join(scratchDir, entry.scratch);
        const staged = await (stageFile === stageFileToScratch
          ? stageBuffer(entry.bytes, entry.scratchPath)
          : stageFile({ source: Readable.from([entry.bytes]), scratchPath: entry.scratchPath }));
        entry.size = staged.size;
        entry.sha256 = staged.sha256;
      }
      const files = [
        ...small.map(entry => ({ path: entry.path, category: entry.category, size: entry.size, sha256: entry.sha256 })),
        ...stagedMedia.map(entry => ({
          path: `protected/media/${entry.slot}.jpg`,
          category: 'resident_media',
          size: entry.size,
          sha256: entry.sha256,
          media_id: entry.media_id
        }))
      ];
      const manifest = buildProtectedResidentManifest({
        generatedAt,
        terrariumId,
        residentId,
        sourceContextEpoch: authority.context_epoch,
        omissions,
        files
      });
      const manifestBytes = protectedManifestBytes(manifest);
      const entries = [
        { name: 'backup-manifest.json', buffer: manifestBytes, date: generatedDate },
        ...small.map(entry => ({ name: entry.path, filePath: entry.scratchPath, date: generatedDate })),
        ...stagedMedia.map(entry => ({ name: `protected/media/${entry.slot}.jpg`, filePath: entry.scratchPath, date: generatedDate }))
      ];
      const closure = validateProtectedResidentManifest(manifest, entries.map(entry => entry.name));
      /* istanbul ignore if -- builder and entry list share the same frozen source; validation remains a publication guard. */
      if (!closure.valid) throw Object.assign(new Error(closure.error), { code: closure.error });
      return { entries, files, manifest, manifestBytes, omissions: manifest.omissions, subject: manifest.subject };
    });
    onProgress({
        phase: 'archiving',
        filesProcessed: frozen.files.length,
        filesTotal: frozen.files.length,
        bytesProcessed: frozen.files.reduce((sum, file) => sum + file.size, 0),
        bytesTotal: frozen.files.reduce((sum, file) => sum + file.size, 0),
        currentItem: 'backup-manifest.json'
      });
    const archive = await writeZipEntriesToFile({ createZipStream, entries: frozen.entries, tmpPath, destPath });
    result = {
        path: destPath,
        size: archive.size,
        sha256: archive.sha256,
        manifest: frozen.manifest,
        manifest_sha256: sha256(frozen.manifestBytes),
        subject: frozen.subject,
        omissions: frozen.omissions
      };
  } catch (error) {
    primaryError = error;
  }
  let cleanupError = null;
  try {
    removeScratch(scratchDir);
  } catch (error) {
    cleanupError = error;
  }
  if (primaryError || cleanupError) {
    const combined = primaryError && cleanupError
      ? combineExportFailures(primaryError, cleanupError)
      : (primaryError || cleanupError);
    /* istanbul ignore next -- only reached when cleanup independently fails alongside a primary export failure. */
    if (cleanupError) combined.backupExportOwnedScratchDir = scratchDir;
    throw combined;
  }
  return result;
}

function createProtectedResidentExportService() {
  return { createArchive: createProtectedResidentArchive };
}

module.exports = { createProtectedResidentExportService };
