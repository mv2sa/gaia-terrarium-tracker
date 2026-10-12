'use strict';

const { validateOccupancyAuthority, contextEpoch } = require('../occupancy-authority');
const { withFileMutationLock } = require('../fs-mutation-lock');

function createResidentsService(deps) {
  const { fs, path, crypto, residentIdPattern, residentPhotoSlots, pathInsideDir, isLikelyJpeg,
    normalizeBaselineResidents, writeBaselineFiles, lifecycleRepairFence = async () => true,
    withBaselineMutationLock = withFileMutationLock } = deps;

  function withAuthorityMutation(tPaths, mutate, options) {
    if (deps.evergreenCutover?.nullable_wire_contract !== true) {
      lifecycleRepairFence(tPaths);
      return mutate(options);
    }
    if (options.lockHeld === true) return (async () => {
      await lifecycleRepairFence(tPaths);
      return mutate({ ...options, lockHeld: true });
    })();
    return withBaselineMutationLock(`${tPaths.baselineJsonFile}.mutation-lock`, async () => {
      await lifecycleRepairFence(tPaths);
      return mutate({ ...options, lockHeld: true });
    });
  }

  function authorityPhotoMutation(tPaths, mutate, options) {
    const raw = fs.readFileSync(tPaths.baselineJsonFile, 'utf8');
    const authority = JSON.parse(raw);
    if (!validateOccupancyAuthority(authority).valid) throw Object.assign(new Error('authority_unavailable'), { code: 'RESIDENT_CONTEXT_UNAVAILABLE' });
    const next = JSON.parse(JSON.stringify(authority));
    mutate(next);
    delete next.context_epoch;
    next.context_epoch = contextEpoch(next);
    writeBaselineFiles(tPaths, next, { expectedJson: raw, lockHeld: options.lockHeld === true, authority: true });
    return true;
  }

  function normalizeResidentPhotoSlot(value) {
    const slot = String(value || 'profile').trim().toLowerCase();
    return residentPhotoSlots.has(slot) ? slot : 'profile';
  }

  function requestedResidentPhotoSlot(req) {
    const supplied = req.query.slot ?? req.body?.slot;
    if (supplied === undefined || supplied === null || supplied === '') return 'profile';
    const slot = String(supplied).trim().toLowerCase();
    return residentPhotoSlots.has(slot) ? slot : null;
  }

  function safeResidentReferencePhotoPath(photoPath, notesDir) {
    try {
      if (!pathInsideDir(photoPath, notesDir)) return null;
      const stat = fs.lstatSync(photoPath);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      const realPhotoPath = fs.realpathSync(photoPath);
      const realNotesDir = fs.realpathSync(notesDir);
      if (!pathInsideDir(realPhotoPath, realNotesDir)) return null;
      if (!isLikelyJpeg(realPhotoPath)) return null;
      return realPhotoPath;
    } catch (_) { return null; }
  }

  function ensureSafeResidentPhotoDir(tPaths, residentId) {
    const notesDir = tPaths.notesDir;
    const residentsDir = path.join(notesDir, 'residents');
    const targetDir = path.join(residentsDir, residentId);
    if (!pathInsideDir(targetDir, notesDir)) return null;
    const realNotesDir = fs.realpathSync(notesDir);
    const ensureDir = dir => {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir);
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
      const realDir = fs.realpathSync(dir);
      return pathInsideDir(realDir, realNotesDir) ? realDir : null;
    };
    const realResidentsDir = ensureDir(residentsDir);
    if (!realResidentsDir) return null;
    const realTargetDir = ensureDir(targetDir);
    if (!realTargetDir) return null;
    return { targetDir, realTargetDir, realNotesDir };
  }

  function existingSafeResidentPhotoDir(tPaths, residentId) {
    const notesDir = tPaths.notesDir;
    const residentsDir = path.join(notesDir, 'residents');
    const targetDir = path.join(residentsDir, residentId);
    try {
      if (!pathInsideDir(targetDir, notesDir)) return null;
      if (!fs.existsSync(targetDir)) return { targetDir, exists: false };
      const realNotesDir = fs.realpathSync(notesDir);
      for (const dir of [residentsDir, targetDir]) {
        const stat = fs.lstatSync(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
        if (!pathInsideDir(fs.realpathSync(dir), realNotesDir)) return null;
      }
      return { targetDir, exists: true };
    } catch (_) { return null; }
  }

  function clearBaselineResidentPhotoReferenceUnderMutation(tPaths, residentId, slot, options) {
    if (!fs.existsSync(tPaths.baselineJsonFile)) return false;
    const baselineJson = fs.readFileSync(tPaths.baselineJsonFile, 'utf8');
    const baseline = normalizeBaselineResidents(JSON.parse(baselineJson));
    let changed = false;
    const relativePhoto = residentPhotoRelativePath(residentId, slot);
    const residents = Array.isArray(baseline.residents) ? baseline.residents.map(resident => {
      if (!resident || resident.id !== residentId) return resident;
      const referencePhotos = { ...(resident.reference_photos || {}) };
      const referencePhotoQuality = { ...(resident.reference_photo_quality || {}) };
      const referencePhotoScores = { ...(resident.reference_photo_scores || {}) };
      let next = resident;
      if (slot === 'profile' && resident.photo === relativePhoto) { changed = true; next = { ...next, photo: '' }; }
      if (referencePhotos[slot] === relativePhoto) {
        changed = true; delete referencePhotos[slot]; next = { ...next, reference_photos: referencePhotos };
      }
      if (referencePhotoQuality[slot]) {
        changed = true; delete referencePhotoQuality[slot]; next = { ...next, reference_photo_quality: referencePhotoQuality };
      }
      if (referencePhotoScores[slot]) {
        changed = true; delete referencePhotoScores[slot]; next = { ...next, reference_photo_scores: referencePhotoScores };
      }
      return next;
    }) : [];
    if (!changed) return false;
    if (deps.evergreenCutover?.nullable_wire_contract === true) return authorityPhotoMutation(tPaths, next => {
      const resident = next.residents.find(item => item.id === residentId);
      if (slot === 'profile' && resident.photo === relativePhoto) resident.photo = '';
      delete resident.reference_photos?.[slot];
      delete resident.reference_photo_quality?.[slot];
      delete resident.reference_photo_scores?.[slot];
    }, options);
    const primary = baseline.resident?.id === residentId
      ? residents.find(resident => resident.id === residentId) : baseline.resident;
    writeBaselineFiles(tPaths, normalizeBaselineResidents({ ...baseline, residents, resident: primary }), {
      expectedJson: baselineJson, lockHeld: options.lockHeld === true
    });
    return true;
  }

  function clearBaselineResidentPhotoQualityUnderMutation(tPaths, residentId, slot, options) {
    if (!fs.existsSync(tPaths.baselineJsonFile)) return false;
    const baselineJson = fs.readFileSync(tPaths.baselineJsonFile, 'utf8');
    const baseline = normalizeBaselineResidents(JSON.parse(baselineJson));
    let changed = false;
    const residents = Array.isArray(baseline.residents) ? baseline.residents.map(resident => {
      if (!resident || resident.id !== residentId) return resident;
      const referencePhotoQuality = { ...(resident.reference_photo_quality || {}) };
      const referencePhotoScores = { ...(resident.reference_photo_scores || {}) };
      let next = resident;
      if (referencePhotoQuality[slot]) {
        changed = true; delete referencePhotoQuality[slot]; next = { ...next, reference_photo_quality: referencePhotoQuality };
      }
      if (referencePhotoScores[slot]) {
        changed = true; delete referencePhotoScores[slot]; next = { ...next, reference_photo_scores: referencePhotoScores };
      }
      return next;
    }) : [];
    if (!changed) return false;
    if (deps.evergreenCutover?.nullable_wire_contract === true) return authorityPhotoMutation(tPaths, next => {
      const resident = next.residents.find(item => item.id === residentId);
      delete resident.reference_photo_quality?.[slot];
      delete resident.reference_photo_scores?.[slot];
    }, options);
    const primary = baseline.resident?.id === residentId
      ? residents.find(resident => resident.id === residentId) : baseline.resident;
    writeBaselineFiles(tPaths, normalizeBaselineResidents({ ...baseline, residents, resident: primary }), {
      expectedJson: baselineJson, lockHeld: options.lockHeld === true
    });
    return true;
  }

  function clearBaselineResidentPhotoReference(tPaths, residentId, slot, options = {}) {
    return withAuthorityMutation(tPaths, held => clearBaselineResidentPhotoReferenceUnderMutation(tPaths, residentId, slot, held), options);
  }
  function clearBaselineResidentPhotoQuality(tPaths, residentId, slot, options = {}) {
    return withAuthorityMutation(tPaths, held => clearBaselineResidentPhotoQualityUnderMutation(tPaths, residentId, slot, held), options);
  }
  function residentPhotoFingerprint(photoPath) {
    const stat = fs.statSync(photoPath);
    const hash = crypto.createHash('sha256').update(fs.readFileSync(photoPath)).digest('hex');
    return `${stat.size}:${Math.trunc(stat.mtimeMs)}:${hash}`;
  }
  function safeResidentId(value) {
    const id = String(value || '');
    return residentIdPattern.test(id) ? id : null;
  }
  function residentPhotoRelativePath(residentId, slot = 'profile') {
    return `residents/${residentId}/${normalizeResidentPhotoSlot(slot)}.jpg`;
  }
  return { normalizeResidentPhotoSlot, requestedResidentPhotoSlot, safeResidentReferencePhotoPath,
    ensureSafeResidentPhotoDir, existingSafeResidentPhotoDir, clearBaselineResidentPhotoReference,
    clearBaselineResidentPhotoQuality, residentPhotoFingerprint, safeResidentId, residentPhotoRelativePath };
}

module.exports = { createResidentsService };
