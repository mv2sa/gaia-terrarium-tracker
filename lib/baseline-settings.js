'use strict';

const { contextEpoch, validateOccupancyAuthority } = require('./occupancy-authority');
const { isLegacyBaseline } = require('./legacy-baseline-classifier');
const { normalizeProfileResearch } = require('./care-profile-provenance');
const { RESIDENT_ID_PATTERN, RESIDENT_PHOTO_SLOTS } = require('./resident-baseline-constants');
const { residentDietArray } = require('./baseline-residents');

const record = value => !!value && typeof value === 'object' && !Array.isArray(value);

function primaryResident(data) {
  const rows = Array.isArray(data.residents) ? data.residents : [];
  if (data.schema_version !== undefined) return rows.find(row => row.id === data.primary_resident_id);
  if (!rows.length) return data.resident;
  // Match normalizeResidentRoster: the legacy singleton can select a roster row,
  // but must never replace its edited fields with the old alias projection.
  const requested = typeof data.primary_resident_id === 'string' ? data.primary_resident_id : data.resident?.id;
  const active = rows.filter(row => row?.active !== false);
  return active.find(row => row?.id === requested) || active[0] || rows[0];
}

// An older client may edit just the primary alias. Resolve it against the saved
// roster, never against a new ID supplied alongside the edit.
function primaryAliasEdit(current, submitted) {
  const primary = primaryResident(current);
  const alias = submitted.resident;
  if (!primary?.id) return;
  if (!record(alias) || (Object.hasOwn(alias, 'id') && alias.id !== primary.id) ||
      (Object.hasOwn(submitted, 'primary_resident_id') && submitted.primary_resident_id !== primary.id)) {
    throw Object.assign(new Error('The primary resident changed.'), { code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'primary_resident' });
  }
  return { ...alias, id: primary.id };
}

function ambiguousGuidance() {
  throw Object.assign(new Error('Cannot identify the owner of the saved care sheet.'), {
    code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'care_sheet_owner'
  });
}

const speciesKey = row => String(row?.species || '').trim().toLowerCase();

function matchingSpeciesProfiles(profiles, resident) {
  const species = speciesKey(resident);
  return species ? profiles.filter(profile => speciesKey(profile) === species) : [];
}

// A canonical import may contain a lone alias. Its first card has an ID chosen
// by the editor, not necessarily the slug used by the legacy display normalizer.
// Resolve against the saved species before handling a simultaneous reassignment.
function firstProfileOwner(current, previous, primary, next, submitted) {
  if (current.schema_version === undefined || Array.isArray(current.care_profiles) ||
      !previous || previous.care_profile_id != null || !submitted.care_profiles?.length) return previous;
  const species = speciesKey(previous);
  const hasAlias = typeof current.care_sheet === 'string' && current.care_sheet.trim();
  const matches = matchingSpeciesProfiles(submitted.care_profiles, previous);
  if (matches.length > 1) ambiguousGuidance();
  const [card] = matches;
  if (!card) {
    if (primary.care_profile_id == null && (hasAlias || Object.hasOwn(submitted, 'care_sheet'))) ambiguousGuidance();
    return previous;
  }
  // Older clients send just the card. None is explicit and cannot be inferred.
  if (primary.care_profile_id == null && primary.id === previous.id && speciesKey(primary) === species) {
    primary.care_profile_id = card.id;
  }
  if (!Object.hasOwn(card, 'care_sheet') && hasAlias) {
    const owner = next.care_profiles.find(row => row.id === card.id);
    owner.care_sheet = current.care_sheet;
    if (!owner.source || owner.source === 'missing') owner.source = 'keeper';
  }
  return { ...previous, care_profile_id: card.id };
}

function guidanceOwner(current, previous, normalizeResidents) {
  const profiles = current.care_profiles || [];
  if (previous.care_profile_id != null) {
    const matches = profiles.filter(profile => profile.id === previous.care_profile_id);
    if (!previous.care_profile_id || matches.length > 1) ambiguousGuidance();
    if (matches.length === 1) return matches[0];
    // A pre-profile import can carry a historical link before any row exists.
    // Do not redirect a dangling explicit link onto a different stored profile.
    if (profiles.length) ambiguousGuidance();
    if (current.schema_version !== undefined && previous.species) return { id: previous.care_profile_id, species: previous.species };
  }
  // Resolve from the old roster only. The normalizer's first-match rule is suitable
  // for display, but not for transferring the only copy of guidance to a profile.
  const species = speciesKey(previous);
  const matches = matchingSpeciesProfiles(profiles, previous);
  if (!species || matches.length > 1) ambiguousGuidance();
  const effective = primaryResident(normalizeResidents(current));
  const id = effective?.care_profile_id;
  if (!id || (matches.length && matches[0].id !== id)) ambiguousGuidance();
  return matches[0] || { id, species: previous.species };
}

function divergentGuidance(profileSheet, alias) {
  return typeof alias === 'string' && alias.trim() !== '' && String(profileSheet || '').trim() !== '' && profileSheet !== alias;
}

// Some archived-primary handoffs retained the outgoing care_sheet on the
// enclosure. Only re-derive it when the transition identifies the two owners
// and the exact old bytes are still present in the archived resident's profile.
function reconcileArchivedSheet(data) {
  if (data.schema_version !== 2 || typeof data.care_sheet !== 'string' || !data.care_sheet.trim() || !Array.isArray(data.care_profiles)) return data;
  const primary = primaryResident(data);
  if (!primary?.active) return data;
  const opened = data.periods.find(period => period.primary && period.resident_id === primary.id && period.end_at === null);
  if (!opened?.start_at) return data;
  const closed = data.periods.filter(period => period.primary && period.archive_reason && period.end_at === opened.start_at);
  if (closed.length !== 1) return data;
  const prior = data.residents.find(row => row.id === closed[0].resident_id && row.active === false);
  if (!prior?.care_profile_id || prior.care_profile_id === primary.care_profile_id) return data;
  const former = data.care_profiles.filter(row => row?.id === prior.care_profile_id);
  if (former.length !== 1 || former[0].care_sheet !== data.care_sheet) return data;
  if (!primary.care_profile_id) return { ...data, care_sheet: '' };
  const current = data.care_profiles.filter(row => row?.id === primary.care_profile_id);
  if (current.length !== 1) return data;
  return { ...data, care_sheet: current[0].care_sheet || '' };
}

function requireMatchingGuidance(profileSheet, alias) {
  if (divergentGuidance(profileSheet, alias)) {
    throw Object.assign(new Error('The saved care sheets differ.'), {
      code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'care_sheet_divergence'
    });
  }
}

function implicitProfileConflict() {
  throw Object.assign(new Error('A profile change would switch the assigned guidance.'), {
    code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'care_profile_reassignment'
  });
}

// Both storage formats can have a primary sheet without a saved link. Check
// the actual edit before first-card inference can manufacture an assignment.
function checkPrimarySpecies(previous, primary, sheet) {
  if (!previous || previous.id !== primary.id || previous.care_profile_id != null || primary.care_profile_id != null) return;
  if (typeof sheet === 'string' && sheet.trim() && speciesKey(primary) !== speciesKey(previous)) implicitProfileConflict();
}

// A full form can echo the original blank row alongside the effective sheet.
// A sparse profile edit has no alias and can deliberately clear that same row.
function editsProfileSheet(current, submitted, edit, prior) {
  if (!edit || !Object.hasOwn(edit, 'care_sheet')) return false;
  // A newly materialized card cannot be an echo of a persisted blank row.
  if (!prior || !Object.hasOwn(submitted, 'care_sheet')) return true;
  // legacyProfileEdits already removed fields unchanged from the displayed
  // card. When the alias changes too, comparing the remaining clear with the
  // blank storage row would undo the keeper's edit. An echo of the original
  // alias and blank row still needs the raw comparison, as do canonical reads.
  if (current.schema_version === undefined && submitted.care_sheet !== current.care_sheet) return true;
  if (!String(edit.care_sheet ?? '').trim() && !String(prior.care_sheet ?? '').trim()) return false;
  return edit.care_sheet !== prior.care_sheet;
}

function preserveAliasGuidance(current, next, submitted, previous, normalizeResidents) {
  const sheet = current.care_sheet;
  if (!previous || typeof sheet !== 'string' || !sheet.trim()) return;
  const owner = guidanceOwner(current, previous, normalizeResidents);
  if (owner.care_sheet === sheet) return;
  requireMatchingGuidance(owner.care_sheet, sheet);
  const profiles = [...(next.care_profiles || [])];
  const index = profiles.findIndex(profile => profile.id === owner.id);
  const target = index < 0 ? owner : profiles[index];
  const edit = submitted.care_profiles?.find(profile => profile.id === owner.id);
  const stored = current.care_profiles?.find(profile => profile.id === owner.id);
  if (index >= 0 && !stored && speciesKey(target) !== speciesKey(owner)) ambiguousGuidance();
  // Keep raw metadata and deliberate concurrent edits (including an explicit clear).
  const retained = { ...target };
  const keepAlias = !editsProfileSheet(current, submitted, edit, stored);
  if (keepAlias) retained.care_sheet = sheet;
  if ((keepAlias || !edit?.source) && (!target.source || target.source === 'missing')) retained.source = 'keeper';
  if (index < 0) profiles.push(retained);
  else profiles[index] = retained;
  next.care_profiles = profiles;
}

function syncEditedProfileSheet(current, next, submitted, link) {
  if (!link) return false;
  const edit = submitted.care_profiles?.find(profile => profile.id === link);
  const old = current.care_profiles?.find(profile => profile.id === link);
  const aliasChanged = Object.hasOwn(submitted, 'care_sheet') && submitted.care_sheet !== current.care_sheet;
  const profileChanged = editsProfileSheet(current, submitted, edit, old);
  if (!aliasChanged && !profileChanged) return false;
  requireMatchingGuidance(old?.care_sheet, current.care_sheet);
  const matches = (next.care_profiles || []).filter(profile => profile.id === link);
  if (!matches.length && !next.care_profiles?.length) return false; // Historical alias without a profile collection.
  if (matches.length !== 1) ambiguousGuidance();
  const profile = matches[0];
  if (aliasChanged) {
    const sheet = submitted.care_sheet ?? '';
    if (typeof sheet !== 'string') ambiguousGuidance();
    if (profileChanged && edit.care_sheet !== sheet) {
      throw Object.assign(new Error('The submitted care sheets differ.'), {
        code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'care_sheet_divergence'
      });
    }
    // Use the same merge as an explicit profile edit so changing the text also
    // detaches stale research citations and preserves unrelated profile metadata.
    const patch = { id: link, care_sheet: sheet };
    if (profile.source === 'missing' && sheet.trim() && sheet !== profile.care_sheet) patch.source = 'keeper';
    next.care_profiles = mergeProfileEdits(next.care_profiles, [patch]);
  }
  next.care_sheet = next.care_profiles.find(row => row.id === link).care_sheet || '';
  return true;
}

// Only a legacy import with its own species and sheet may establish a shared
// profile before a collection exists. Never use the previous keeper's alias.
function importedProfile(current, next, submitted, primary) {
  if (current.schema_version !== undefined || next.care_profiles?.length || current.care_sheet ||
      !primary?.care_profile_id || typeof submitted.care_sheet !== 'string' || !submitted.care_sheet.trim()) return null;
  const row = Array.isArray(submitted.residents) ? submitted.residents.find(item => item.id === primary.id) : submitted.resident;
  if (!speciesKey(row) || row.care_profile_id !== primary.care_profile_id || !RESIDENT_ID_PATTERN.test(row.care_profile_id)) return null;
  return { id: row.care_profile_id, species: row.species, care_sheet: submitted.care_sheet, source: 'keeper' };
}

// A missing card is not a free ID. Only the legacy editor projects a separate
// placeholder for each historical link. Editing that placeholder is safe only
// for its original species and cannot also make it the new primary's card.
function checkHistoricalProfileClaims(current, next, primary) {
  if (!next.care_profiles?.length) return;
  const primaryLink = primaryResident(current)?.care_profile_id;
  const stored = new Set((current.care_profiles || []).map(profile => profile.id));
  const cards = new Map(next.care_profiles.map(profile => [profile.id, profile]));
  for (const row of current.residents || []) {
    const id = row.care_profile_id;
    if (!id || id === primaryLink || stored.has(id) || !cards.has(id)) continue;
    if (current.schema_version !== undefined || primary?.care_profile_id === id || speciesKey(row) !== speciesKey(cards.get(id))) ambiguousGuidance();
  }
}

function resolveProfileAssignments(current, next, submitted, primary) {
  if (!submitted.residents && !submitted.resident) return;
  const rows = data => Array.isArray(data.residents) ? data.residents : [data.resident].filter(Boolean);
  const prior = new Map(rows(current).map(row => [row.id, row.care_profile_id]));
  const counts = new Map();
  for (const profile of next.care_profiles || []) counts.set(profile?.id, (counts.get(profile?.id) || 0) + 1);
  const seed = importedProfile(current, next, submitted, primary);
  for (const row of rows(next)) {
    const link = row.care_profile_id;
    if (link === '' || link === prior.get(row.id)) continue;
    if (typeof link === 'string' && link.trim()) {
      if (counts.get(link) === 1) continue;
      if (seed && !prior.get(row.id) && link === seed.id && speciesKey(row) === speciesKey(seed)) {
        next.care_profiles = [seed];
        continue;
      }
    }
    throw Object.assign(new Error('The selected care profile is unavailable.'), {
      code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'care_profile_assignment'
    });
  }
}

function syncReassignedSheet(current, next, submitted, normalizeResidents) {
  if (!submitted) return false;
  const primary = primaryResident(next);
  // Check the merged roster before legacy display normalization or alias
  // preservation can manufacture a row for a nonexistent destination.
  resolveProfileAssignments(current, next, submitted, primary);
  checkHistoricalProfileClaims(current, next, primary);
  if (!primary) return false;
  const saved = primaryResident(current);
  checkPrimarySpecies(saved, primary, current.care_sheet);
  const previous = firstProfileOwner(current, saved, primary, next, submitted);
  const link = primary.care_profile_id;
  if (typeof link !== 'string') {
    if (!previous) return false;
    if (primary.id === previous.id && typeof previous.care_profile_id !== 'string') {
      const aliasChanged = Object.hasOwn(submitted, 'care_sheet') && submitted.care_sheet !== current.care_sheet;
      if (!next.care_profiles?.length ||
          (!aliasChanged && !submitted.care_profiles?.some(row => Object.hasOwn(row, 'care_sheet')))) return false;
      // No matching first card: don't infer ownership from a coincidental slug.
      if (current.schema_version !== undefined && !Array.isArray(current.care_profiles)) return false;
      const owner = guidanceOwner(current, previous, normalizeResidents);
      return syncEditedProfileSheet(current, next, submitted, owner.id);
    }
    // The old alias belongs to the former primary. Resolve the incoming species
    // only after retaining it, and never use that alias to seed another profile.
    preserveAliasGuidance(current, next, submitted, previous, normalizeResidents);
    const destination = guidanceOwner({ ...next, care_sheet: '' }, primary, normalizeResidents);
    next.care_sheet = destination.care_sheet || '';
    return true;
  }
  if (primary.id === previous?.id && link === previous?.care_profile_id) {
    return syncEditedProfileSheet(current, next, submitted, link);
  }
  preserveAliasGuidance(current, next, submitted, previous, normalizeResidents);
  const profile = link && next.care_profiles?.find(item => item.id === link);
  next.care_sheet = profile?.care_sheet || '';
  return true;
}

function checkBaselineRevision(current, expected) {
  if (expected !== undefined && expected !== contextEpoch(current)) {
    throw Object.assign(new Error('Settings changed since this form was loaded.'), { code: 'BASELINE_EPOCH_CONFLICT' });
  }
}

// Project only matching primary details. The roster decides identity, activity,
// media and profile assignments. An explicit empty value is a keeper edit.
function withPrimaryDetails(data) {
  const alias = data.resident;
  if (!alias?.id || alias.active === false || !Array.isArray(data.residents)) return data;
  const id = data.primary_resident_id === undefined ? alias.id : data.primary_resident_id;
  if (id !== alias.id) return data;
  const index = data.residents.findIndex(row => row?.id === id && row.active !== false);
  if (index < 0) return data;
  const primary = { ...data.residents[index] };
  if (!Object.hasOwn(primary, 'origin') && typeof alias.origin === 'string') primary.origin = alias.origin;
  if (!Object.hasOwn(primary, 'diet') && Object.hasOwn(alias, 'diet')) primary.diet = residentDietArray(alias.diet);
  if (record(alias.care_overrides) && (!Object.hasOwn(primary, 'care_overrides') || record(primary.care_overrides))) {
    const fallback = {};
    for (const key of ['health_notes', 'handling_notes', 'temperament_notes']) {
      if (typeof alias.care_overrides[key] === 'string') fallback[key] = alias.care_overrides[key];
    }
    if (Object.hasOwn(alias.care_overrides, 'diet')) fallback.diet = residentDietArray(alias.care_overrides.diet);
    primary.care_overrides = { ...fallback, ...primary.care_overrides };
  }
  const residents = [...data.residents];
  residents[index] = primary;
  return { ...data, residents };
}

// Unlike the migration classifier, the Settings wire also supports an explicitly empty roster.
function validLegacySettings(value) {
  if (!record(value)) return false;
  // Demo and recovered installations can have a canonical file behind the flat API.
  if (Object.hasOwn(value, 'schema_version')) return validateOccupancyAuthority(value).valid;
  if (Object.hasOwn(value, 'care_profiles') && (!Array.isArray(value.care_profiles) || !value.care_profiles.every(record))) return false;
  if (value.schedules !== undefined && !record(value.schedules)) return false;
  // Some pre-roster installations have only schedule collections, or a named singleton
  // without an ID. Do not extend this compatibility to arbitrary objects or bad rosters.
  if (!Object.hasOwn(value, 'resident') && !Object.hasOwn(value, 'residents') && record(value.schedules) &&
      ['main_lights', 'mist_king', 'fogger'].some(key => Array.isArray(value.schedules[key]))) {
    return isLegacyBaseline({ ...value, residents: [] });
  }
  if (!Object.hasOwn(value, 'residents') && record(value.resident) && !Object.hasOwn(value.resident, 'id') &&
      [value.resident.name, value.resident.species].some(text => typeof text === 'string' && text.trim())) {
    return isLegacyBaseline({ ...value, resident: { ...value.resident, id: 'legacy' } });
  }
  if (value.resident === null && value.primary_resident_id === null && Array.isArray(value.residents) && !value.residents.length) {
    const { resident, ...withoutAlias } = value;
    return isLegacyBaseline(withoutAlias);
  }
  if (value.resident?.id && Array.isArray(value.residents)) {
    const projected = withPrimaryDetails(value);
    return isLegacyBaseline(value.primary_resident_id === undefined ? { ...projected, primary_resident_id: value.resident.id } : projected);
  }
  return isLegacyBaseline(value);
}

function assertReadableLegacyUpdate(authority) {
  if (Object.hasOwn(authority, 'schema_version') || !validLegacySettings(authority)) {
    throw Object.assign(new Error('Settings would become unreadable.'), { code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'invalid_baseline' });
  }
}

function readBaselineText(fs, file) {
  const bytes = fs.readFileSync(file);
  if (typeof bytes === 'string') return bytes;
  if (bytes == null) return bytes;
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function readLegacySettings(fs, file, { creation = false } = {}) {
  try {
    const current = JSON.parse(readBaselineText(fs, file));
    if (validLegacySettings(current)) return current;
  } catch (error) {
    if (creation && error.code === 'ENOENT') return null;
  }
  throw Object.assign(new Error('Saved baseline is unavailable.'), {
    code: 'RESIDENT_CONTEXT_UNAVAILABLE', reason: 'authority_unavailable'
  });
}

// The read normalizers populate defaults for a complete UI. Project just the keys submitted
// by the keeper back onto the saved document; arrays are replacements, not index patches.
function mergeFields(previous, fields) {
  if (!record(previous) || !record(fields)) return fields;
  return { ...previous, ...Object.fromEntries(Object.entries(fields).map(([key, value]) =>
    [key, record(value) && record(previous[key]) ? { ...previous[key], ...value } : value])) };
}

// A read projection supplies every known override, even when the keeper sent
// just one. Only submitted keys can replace stored values or clear a field.
function mergeCareOverrides(previous, patch, normalized = patch) {
  if (!record(patch)) throw Object.assign(new Error('Care overrides must be an object.'), {
    status: 400, code: 'BASELINE_CARE_OVERRIDES_INVALID'
  });
  const values = Object.entries(patch).map(([key, value]) =>
    [key, Object.hasOwn(normalized, key) ? normalized[key] : value]);
  return mergeFields(previous, Object.fromEntries(values));
}

// The profile slot has two historical spellings. Match the photo projection
// used for recognition, including a profile supplied only in reference_photos.
function residentPhotoAt(row, slot) {
  if (slot === 'profile' && typeof row.photo === 'string' && row.photo.trim()) return row.photo.trim();
  const photo = row.reference_photos?.[slot];
  return typeof photo === 'string' ? photo.trim() : '';
}

// Settings can edit a score, but only the previous server record can establish
// attribution. A resident's recognition namespace can predate a photo.
function submittedPhotoScores(previous, row) {
  const fields = ['generation_source', 'oracle_provider', 'safety_outcome'];
  return Object.fromEntries(Object.entries(row.reference_photo_scores || {}).map(([slot, score]) => {
    const clean = record(score) ? { ...score } : {};
    for (const key of [...fields, 'recognition_namespace', 'cached', 'demo']) delete clean[key];
    const prior = previous?.reference_photo_scores?.[slot];
    const photo = residentPhotoAt(row, slot);
    if (prior && photo === residentPhotoAt(previous, slot)) {
      if (prior.recognition_namespace) clean.recognition_namespace = prior.recognition_namespace;
      if (photo) {
        for (const key of fields) if (Object.hasOwn(prior, key)) clean[key] = prior[key];
      }
    }
    return [slot, clean];
  }));
}

// A few imported authorities retain a second, partial copy of the primary.
// Mirror only slots that changed; alias-only extensions belong to that copy.
function updatePhotoAlias(alias, row, changed) {
  const result = { ...alias };
  if (changed.has('profile') && Object.hasOwn(alias, 'photo')) result.photo = row.photo ?? '';
  if (record(alias.reference_photos)) {
    result.reference_photos = { ...alias.reference_photos };
    for (const slot of changed) {
      if (row.reference_photos?.[slot]) result.reference_photos[slot] = row.reference_photos[slot];
      else delete result.reference_photos[slot];
    }
  }
  return result;
}

// A fixed path can be reused. Invalidate on both removal and attachment so
// previously orphaned assessments cannot return. Keep other slots verbatim.
function reconcilePhotoAssessments(previous, next, alias) {
  const changed = new Set();
  for (const slot of RESIDENT_PHOTO_SLOTS) {
    if (residentPhotoAt(previous, slot) !== residentPhotoAt(next, slot)) changed.add(slot);
  }
  if (!changed.size) return alias || next;
  const result = alias ? updatePhotoAlias(alias, next, changed) : { ...next };
  for (const key of ['reference_photo_quality', 'reference_photo_scores']) {
    if (!record(result[key])) continue;
    result[key] = Object.fromEntries(Object.entries(result[key]).filter(([slot]) => !changed.has(slot)));
  }
  return result;
}

// The legacy normalizer projects stored cards in order, then appends inferred
// cards. A generated replacement for a stored ID is neither a new card nor an
// identifier that can authorize changing the original.
function projectedProfileIds(stored = [], displayed = []) {
  const ids = new Set();
  stored.forEach((profile, index) => {
    if (profile.id !== displayed[index]?.id) {
      ids.add(profile.id);
      ids.add(displayed[index]?.id);
    }
  });
  return ids;
}

// Versioned editors send changed fields, keyed by profile ID. Absence never deletes or
// reorders a saved profile; deletion is a separate guarded operation.
function mergeProfileEdits(previous = [], edits, sanitizeTargets) {
  const validId = profile => typeof profile?.id === 'string' && profile.id.trim();
  if (!Array.isArray(previous) || !previous.every(validId) || !edits.every(validId) ||
      new Set(previous.map(profile => profile.id)).size !== previous.length) {
    throw Object.assign(new Error('Care profile identity is ambiguous.'), { code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'profile_identity' });
  }
  const profiles = new Map(previous.map(profile => [profile.id, profile]));
  for (const edit of edits) {
    const prior = profiles.get(edit.id);
    const merged = { ...prior, ...edit };
    if (Object.hasOwn(edit, 'environment_targets')) {
      const targets = edit.environment_targets === null ? sanitizeTargets({}) : edit.environment_targets;
      merged.environment_targets = mergeFields(prior?.environment_targets, targets);
    }
    const researchChanged = ['species', 'care_sheet', 'research_provenance'].some(key => Object.hasOwn(edit, key));
    profiles.set(edit.id, researchChanged ? normalizeProfileResearch(merged) : merged);
  }
  return [...profiles.values()];
}

function targetUpdate(saved, input, sanitize) {
  if (input === null || (record(input) && !Object.keys(input).length)) return mergeFields(saved, sanitize({}));
  const normalized = sanitize(input, { strict: true });
  const patch = Object.fromEntries(Object.keys(input).map(key => [key,
    Object.hasOwn(normalized, key) ? normalized[key] : input[key]]));
  // A legacy-only humidity edit applies to both periods. An edit to just one period must
  // preserve the other, even when its only prior representation was the legacy alias.
  const day = Object.hasOwn(input, 'humidity_day');
  const night = Object.hasOwn(input, 'humidity_night');
  if (Object.hasOwn(input, 'humidity') && !day && !night) {
    patch.humidity_day = normalized.humidity_day;
    patch.humidity_night = normalized.humidity_night;
  } else if (day || night) {
    // Split an old single band before replacing the alias. Keep even a lone
    // historical endpoint, but never copy the alias's metadata to a period.
    const inherited = { min_pct: saved?.humidity?.min_pct ?? null, max_pct: saved?.humidity?.max_pct ?? null };
    const period = key => Object.hasOwn(input, key) ? input[key] : saved?.[key] || inherited;
    // Only complete numeric pairs qualify for the derived compatibility band.
    // Omitted stored periods stay untouched, including their own extensions.
    const ranges = sanitize({ humidity_day: period('humidity_day'), humidity_night: period('humidity_night') });
    if (day || !saved?.humidity_day) patch.humidity_day = day ? ranges.humidity_day : inherited;
    if (night || !saved?.humidity_night) patch.humidity_night = night ? ranges.humidity_night : inherited;
    patch.humidity = ranges.humidity;
  }
  // Normalize the endpoints, not the whole submitted record. Add metadata
  // only to its own range, after deriving all compatibility pairs.
  for (const key of Object.keys(input)) {
    if (record(input[key]) && record(patch[key])) patch[key] = { ...input[key], ...patch[key] };
  }
  return mergeFields(saved, patch);
}

function mergeSettingsFields(current, submitted, { normalizeBaselineEnclosure, sanitizeEnvironmentTargets }) {
  const changes = {};
  if (Object.hasOwn(submitted, 'enclosure') && normalizeBaselineEnclosure) {
    const fields = submitted.enclosure;
    const normalized = normalizeBaselineEnclosure(fields);
    const patch = record(fields) && Object.keys(fields).length
      ? Object.fromEntries(Object.keys(fields).map(key => [key, normalized[key]])) : normalized;
    changes.enclosure = mergeFields(current.enclosure, patch);
  }
  if (submitted.environment_targets !== undefined && sanitizeEnvironmentTargets) {
    changes.environment_targets = targetUpdate(current.environment_targets, submitted.environment_targets, sanitizeEnvironmentTargets);
  }
  if (Object.hasOwn(submitted, 'schedules')) {
    if (!record(submitted.schedules)) throw Object.assign(new Error('Schedules must be an object.'), {
      code: 'BASELINE_SCHEDULES_INVALID', status: 400
    });
    changes.schedules = mergeFields(current.schedules, submitted.schedules);
  }
  return changes;
}

module.exports = { checkBaselineRevision, readBaselineText, readLegacySettings, assertReadableLegacyUpdate, mergeSettingsFields,
  mergeProfileEdits, syncReassignedSheet, implicitProfileConflict, primaryAliasEdit, divergentGuidance, mergeCareOverrides, reconcileArchivedSheet,
  submittedPhotoScores, reconcilePhotoAssessments, withPrimaryDetails, projectedProfileIds, matchingSpeciesProfiles };
