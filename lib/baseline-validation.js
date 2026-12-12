'use strict';

const { normalizeResearchProvenance, provenanceForCurrentSheet } = require('./care-profile-provenance');
const { validateAndNormalizeHardwareCards } = require('./hardware-cards');
const { validateBaskingProbes } = require('./basking-probes');

function createBaselineValidation(deps) {
  const {
    isPlainObject,
    mergeBaselineInventory,
    normalizeBaselineEnclosure,
    normalizeBaselineResidents,
    normalizeCareProfile,
    sanitizeEnvironmentTargets,
    stableValue
  } = deps;

  function writeError(code, message) {
    return Object.assign(new Error(message), { status: 400, code });
  }

  function validateSubmittedCareProfiles(submitted) {
    if (!Object.prototype.hasOwnProperty.call(submitted, 'care_profiles')) return;
    if (!Array.isArray(submitted.care_profiles)) {
      throw writeError('BASELINE_CARE_PROFILES_INVALID', 'Care profiles must be submitted as a list of profile records.');
    }
    const ids = new Set();
    for (const profile of submitted.care_profiles) {
      if (!isPlainObject(profile)) {
        throw writeError('BASELINE_CARE_PROFILES_INVALID', 'Care profiles must contain only profile records.');
      }
      if (typeof profile.id === 'string') {
        if (ids.has(profile.id)) throw writeError('BASELINE_CARE_PROFILES_INVALID', 'Care profile IDs must be unique.');
        ids.add(profile.id);
      }
      if (Object.prototype.hasOwnProperty.call(profile, 'research_provenance') && profile.research_provenance !== null &&
          !normalizeResearchProvenance(profile.research_provenance, { sheet: profile.care_sheet, species: profile.species })) {
        throw writeError('BASELINE_CARE_PROVENANCE_INVALID', 'Care research attribution is invalid.');
      }
    }
  }

  function mergeBaselineRecords(previous, submitted) {
    if (!Array.isArray(submitted)) return submitted;
    const priorById = new Map((Array.isArray(previous) ? previous : [])
      .filter(record => isPlainObject(record) && typeof record.id === 'string').map(record => [record.id, record]));
    return submitted.map(record => ({ ...(priorById.get(record?.id) || {}), ...record }));
  }

  function mergeCareProfileRecords(previous, submitted) {
    const merged = mergeBaselineRecords(previous, submitted);
    const submittedIds = new Set(submitted.filter(isPlainObject).map(profile => profile.id).filter(id => typeof id === 'string'));
    const retained = (Array.isArray(previous) ? previous : []).filter(profile =>
      !isPlainObject(profile) || typeof profile.id !== 'string' || !submittedIds.has(profile.id));
    return [...merged, ...retained];
  }

  function retainBaselineRecordExtensions(normalized, sourceRecords) {
    if (!Array.isArray(normalized) || !Array.isArray(sourceRecords)) return normalized;
    const sourceById = new Map(sourceRecords.filter(record => isPlainObject(record) && typeof record.id === 'string')
      .map(record => [record.id, record]));
    return normalized.map(record => {
      const source = sourceById.get(record?.id) || {};
      const merged = { ...source, ...record };
      if (Object.prototype.hasOwnProperty.call(source, 'research_provenance')) {
        const safe = normalizeResearchProvenance(source.research_provenance, { sheet: record.care_sheet, species: record.species });
        if (safe) merged.research_provenance = provenanceForCurrentSheet(safe, record.care_sheet, record.species);
        else delete merged.research_provenance;
      }
      return merged;
    });
  }

  function retainEnvironmentTargetExtensions(normalized, source) {
    if (!isPlainObject(source)) return normalized;
    const retained = { ...source, ...normalized };
    for (const [key, value] of Object.entries(normalized || {})) {
      if (isPlainObject(value) && isPlainObject(source[key])) retained[key] = { ...source[key], ...value };
    }
    return retained;
  }

  function retainBaselineExtensions(normalized, source) {
    if (Object.hasOwn(source, 'baskingProbes')) normalized.baskingProbes = source.baskingProbes;
    normalized.residents = retainBaselineRecordExtensions(normalized.residents, source.residents);
    normalized.care_profiles = retainBaselineRecordExtensions(normalized.care_profiles, source.care_profiles);
    normalized.environment_targets = retainEnvironmentTargetExtensions(normalized.environment_targets, source.environment_targets);
    const primary = (normalized.residents || []).find(resident => resident.id === normalized.primary_resident_id);
    if (primary && normalized.resident) normalized.resident = { ...primary, ...(source.resident || {}), ...normalized.resident };
    return normalized;
  }

  // Only for sources without explicit profiles: do not expose or persist a blank profile
  // invented by legacy normalization. Explicit saved/submitted records never enter here.
  function omitSyntheticBlankProfiles(candidate, source) {
    const syntheticBlankIds = new Set((candidate.care_profiles || [])
      .filter(profile => !residentIdentityText(profile.species) && !residentIdentityText(profile.common_name)).map(profile => profile.id));
    if (!syntheticBlankIds.size) return candidate;
    candidate.care_profiles = candidate.care_profiles.filter(profile => !syntheticBlankIds.has(profile.id));
    candidate.residents = (candidate.residents || []).map(resident => {
      if (!syntheticBlankIds.has(resident.care_profile_id)) return resident;
      const previousResident = (Array.isArray(source.residents) ? source.residents : [source.resident])
        .find(item => item?.id === resident.id);
      if (previousResident && Object.prototype.hasOwnProperty.call(previousResident, 'care_profile_id')) {
        return { ...resident, care_profile_id: previousResident.care_profile_id };
      }
      const restored = { ...resident };
      delete restored.care_profile_id;
      return restored;
    });
    const primary = candidate.residents.find(resident => resident.id === candidate.primary_resident_id);
    if (primary && candidate.resident) candidate.resident = { ...candidate.resident, care_profile_id: primary.care_profile_id };
    return candidate;
  }

  function legacyCurrentForValidation(current, canonicalizeSchedules) {
    const savedProfiles = Array.isArray(current?.care_profiles) ? current.care_profiles : [];
    if (!savedProfiles.length) return current;
    const normalized = normalizeBaselineResidents(typeof canonicalizeSchedules === 'function' ? canonicalizeSchedules(current) : current);
    const effectiveProfiles = savedProfiles.map((profile, index) => {
      const effective = normalized.care_profiles?.find(item => typeof profile?.id === 'string' && item.id === profile.id) ||
        normalized.care_profiles?.[index];
      return effective ? { ...profile, ...effective, id: profile?.id || effective.id } : profile;
    });
    return { ...current, care_profiles: effectiveProfiles };
  }

  function residentIdentityText(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function normalizedCareProfileForCompare(profile, index) {
    if (typeof normalizeCareProfile !== 'function') return profile;
    const normalized = normalizeCareProfile(profile, index, new Set());
    return { ...profile, ...normalized };
  }

  function careProfileContent(profile, index) {
    const comparable = { ...normalizedCareProfileForCompare(profile, index) };
    delete comparable.id;
    return comparable;
  }

  function baselineResidentRows(baseline) {
    if (Array.isArray(baseline?.residents)) return baseline.residents;
    return baseline?.resident && typeof baseline.resident === 'object' ? [baseline.resident] : [];
  }

  function validateBaselineMutation(current, candidate) {
    const currentProfiles = Array.isArray(current?.care_profiles) ? current.care_profiles : [];
    const candidateProfiles = Array.isArray(candidate?.care_profiles) ? candidate.care_profiles : [];
    const currentProfilesById = new Map(currentProfiles.filter(profile => profile && typeof profile.id === 'string').map(profile => [profile.id, profile]));
    for (let index = 0; index < candidateProfiles.length; index += 1) {
      const profile = candidateProfiles[index];
      if (!profile || typeof profile !== 'object' || Array.isArray(profile)) continue;
      if (residentIdentityText(profile.species) || residentIdentityText(profile.common_name)) continue;
      const saved = typeof profile.id === 'string' ? currentProfilesById.get(profile.id) : null;
      if (!saved || residentIdentityText(saved.species) || residentIdentityText(saved.common_name) ||
          stableValue(careProfileContent(saved, currentProfiles.indexOf(saved))) !== stableValue(careProfileContent(profile, index))) {
        throw writeError('BASELINE_CARE_PROFILE_IDENTITY_REQUIRED', 'A care profile needs a species or common name before it can be saved.');
      }
    }

    const currentResidents = baselineResidentRows(current);
    const candidateResidents = baselineResidentRows(candidate);
    const currentResidentsById = new Map(currentResidents.filter(resident => resident && typeof resident.id === 'string').map(resident => [resident.id, resident]));
    for (const resident of candidateResidents) {
      if (!resident || typeof resident !== 'object' || Array.isArray(resident) || resident.active === false || residentIdentityText(resident.species)) continue;
      const saved = typeof resident.id === 'string' ? currentResidentsById.get(resident.id) : null;
      const identityChanged = !saved || saved.active === false ||
        residentIdentityText(saved.name) !== residentIdentityText(resident.name) ||
        residentIdentityText(saved.species) !== residentIdentityText(resident.species);
      if (identityChanged) {
        throw writeError('BASELINE_RESIDENT_SPECIES_REQUIRED', 'An active resident needs a species when its identity changes.');
      }
    }
  }

  function prepareLegacyBaselineMutation(current, submitted, canonicalizeSchedules, options = {}) {
    validateSubmittedCareProfiles(submitted);
    const currentSnapshot = isPlainObject(current) ? JSON.parse(JSON.stringify(current)) : {};
    const submittedSnapshot = JSON.parse(JSON.stringify(submitted));
    if (Object.prototype.hasOwnProperty.call(submitted, 'baskingProbes')) {
      submittedSnapshot.baskingProbes = validateBaskingProbes(submitted.baskingProbes, options.terrariumId);
    }
    const working = { ...JSON.parse(JSON.stringify(currentSnapshot)), ...submittedSnapshot };
    const inventoryMerged = mergeBaselineInventory(currentSnapshot, submittedSnapshot);
    for (const key of ['soil', 'plants', 'cleanup_crew']) {
      if (Object.prototype.hasOwnProperty.call(submittedSnapshot, key)) working[key] = inventoryMerged[key];
    }
    if (Object.prototype.hasOwnProperty.call(submittedSnapshot, 'residents')) {
      working.residents = mergeBaselineRecords(currentSnapshot.residents, submittedSnapshot.residents);
    } else if (Object.prototype.hasOwnProperty.call(submittedSnapshot, 'resident')) {
      delete working.residents;
      if (!Object.prototype.hasOwnProperty.call(submittedSnapshot, 'primary_resident_id')) delete working.primary_resident_id;
      if (isPlainObject(submittedSnapshot.resident) && currentSnapshot.resident?.id === submittedSnapshot.resident.id) {
        working.resident = { ...currentSnapshot.resident, ...submittedSnapshot.resident };
      }
    }
    if (Object.prototype.hasOwnProperty.call(submittedSnapshot, 'care_profiles')) {
      working.care_profiles = mergeCareProfileRecords(currentSnapshot.care_profiles, submittedSnapshot.care_profiles);
    }
    if (Object.prototype.hasOwnProperty.call(submittedSnapshot, 'enclosure') && typeof normalizeBaselineEnclosure === 'function') {
      working.enclosure = normalizeBaselineEnclosure(submittedSnapshot.enclosure);
    }
    if (Object.prototype.hasOwnProperty.call(submittedSnapshot, 'environment_targets') && typeof sanitizeEnvironmentTargets === 'function') {
      const submittedTargets = isPlainObject(submittedSnapshot.environment_targets) ? submittedSnapshot.environment_targets : {};
      const targetSource = { ...(isPlainObject(currentSnapshot.environment_targets) ? currentSnapshot.environment_targets : {}), ...submittedTargets };
      working.environment_targets = retainEnvironmentTargetExtensions(sanitizeEnvironmentTargets(submittedTargets), targetSource);
    }
    if (Object.prototype.hasOwnProperty.call(submittedSnapshot, 'hardware')) {
      working.hardware = validateAndNormalizeHardwareCards(submittedSnapshot.hardware);
    }

    if (!Object.prototype.hasOwnProperty.call(submittedSnapshot, 'care_profiles') &&
        Object.prototype.hasOwnProperty.call(submittedSnapshot, 'care_sheet') && Array.isArray(working.care_profiles)) {
      const primaryId = submittedSnapshot.primary_resident_id || submittedSnapshot.resident?.id || working.primary_resident_id || working.resident?.id;
      const primary = (working.residents || []).find(resident => resident?.id === primaryId) || working.resident;
      const profile = working.care_profiles.find(item => item?.id === primary?.care_profile_id) ||
        working.care_profiles.find(item => item?.species && item.species === primary?.species);
      if (profile) {
        profile.care_sheet = typeof submittedSnapshot.care_sheet === 'string' ? submittedSnapshot.care_sheet : '';
        if (profile.source === 'missing' && profile.care_sheet.trim()) profile.source = 'keeper';
      }
    }

    const canonicalInput = typeof canonicalizeSchedules === 'function' ? canonicalizeSchedules(working) : working;
    const candidate = retainBaselineExtensions(normalizeBaselineResidents(canonicalInput, { enforceActiveLimit: true }), working);
    for (const incoming of submittedSnapshot.care_profiles || []) {
      if (incoming && Object.prototype.hasOwnProperty.call(incoming, 'research_provenance') && incoming.research_provenance === null) {
        const target = candidate.care_profiles.find(profile => profile.id === incoming.id);
        if (target) delete target.research_provenance;
      }
    }
    if (!(Array.isArray(currentSnapshot.care_profiles) && currentSnapshot.care_profiles.length > 0) &&
        (!Object.prototype.hasOwnProperty.call(submittedSnapshot, 'care_profiles') || submittedSnapshot.care_profiles.length === 0)) {
      omitSyntheticBlankProfiles(candidate, working);
    }
    const intentionallyResidentless = Array.isArray(working.residents) && working.residents.length === 0 &&
      working.primary_resident_id === null && (!Object.prototype.hasOwnProperty.call(working, 'resident') || working.resident === null);
    if (intentionallyResidentless) {
      candidate.residents = [];
      candidate.resident = null;
      candidate.primary_resident_id = null;
      candidate.care_profiles = Array.isArray(working.care_profiles) ? working.care_profiles : [];
    }
    validateBaselineMutation(legacyCurrentForValidation(currentSnapshot, canonicalizeSchedules), candidate);
    return candidate;
  }

  function normalizeBaselineForWire(data, canonicalizeSchedules) {
    const source = JSON.parse(JSON.stringify(data));
    const canonicalInput = typeof canonicalizeSchedules === 'function' ? canonicalizeSchedules(source) : source;
    const residentless = Array.isArray(source?.residents) && source.residents.length === 0 && source.primary_resident_id === null && source.resident === null;
    const normalized = retainBaselineExtensions(normalizeBaselineResidents(canonicalInput), source);
    if (residentless) {
      normalized.residents = [];
      normalized.resident = null;
      normalized.primary_resident_id = null;
      if (Array.isArray(source.care_profiles)) normalized.care_profiles = source.care_profiles;
    }
    if (!Array.isArray(source.care_profiles) || !source.care_profiles.length) omitSyntheticBlankProfiles(normalized, source);
    return normalized;
  }

  return {
    validateSubmittedCareProfiles,
    prepareLegacyBaselineMutation,
    normalizeBaselineForWire,
    retainEnvironmentTargetExtensions,
    validateBaselineMutation
  };
}

module.exports = { createBaselineValidation };
