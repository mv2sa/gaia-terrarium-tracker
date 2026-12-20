'use strict';

const { normalizeResearchProvenance, provenanceForCurrentSheet } = require('./care-profile-provenance');
const { validateAndNormalizeHardwareCards } = require('./hardware-cards');
const { validateBaskingProbes } = require('./basking-probes');
const { RESIDENT_ID_PATTERN } = require('./resident-baseline-constants');
const { mergeSettingsFields, mergeProfileEdits, syncReassignedSheet, implicitProfileConflict, primaryAliasEdit,
  mergeCareOverrides, reconcilePhotoAssessments, withPrimaryDetails, projectedProfileIds } = require('./baseline-settings');

function createBaselineValidation(deps) {
  const {
    isPlainObject,
    mergeBaselineInventory,
    normalizeBaselineResidents,
    normalizeCareProfile,
    arrayMultisetEqual,
    stableValue
  } = deps;

  function writeError(code, message) {
    return Object.assign(new Error(message), { status: 400, code });
  }

  // The enclosure's compatibility band can fall back to day or night. A
  // profile can instead contain an explicitly cleared band with its own
  // metadata. Read and validate that pair independently when present.
  function profileTargetValues(input, normalized) {
    if (!Object.hasOwn(input, 'humidity') || !deps.sanitizeEnvironmentTargets) return normalized;
    const { humidity } = deps.sanitizeEnvironmentTargets({ humidity: input.humidity });
    return { ...normalized, humidity };
  }

  function checkedProfileTargets(profile, index) {
    const input = profile.environment_targets;
    if (input == null || !deps.sanitizeEnvironmentTargets) return profile;
    let checked;
    try { checked = profileTargetValues(input, deps.sanitizeEnvironmentTargets(input, { strict: true })); }
    catch (error) {
      if (error.code === 'BASELINE_TARGET_INVALID') error.field = `care_profiles.${index}.${error.field}`;
      throw error;
    }
    // Keep the patch sparse. The sanitizer also returns display defaults and
    // humidity aliases, which must not replace omitted groups or extension data.
    const targets = { ...input };
    for (const [key, range] of Object.entries(input)) {
      if (!Object.hasOwn(checked, key) || !isPlainObject(checked[key])) continue;
      const cleared = range === null && key.startsWith('humidity');
      targets[key] = cleared ? { min_pct: null, max_pct: null } : { ...range, ...checked[key] };
    }
    return { ...profile, environment_targets: targets };
  }

  function validateSubmittedCareProfiles(submitted, legacyCurrent) {
    const profiles = Object.hasOwn(submitted, 'care_profiles') ? submitted.care_profiles : [];
    if (!Array.isArray(profiles)) {
      throw writeError('BASELINE_CARE_PROFILES_INVALID', 'Care profiles must be submitted as a list of profile records.');
    }
    const ids = new Set();
    for (const profile of profiles) {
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
    // Compare the actual legacy request before range normalization. A literal
    // null is a clear even when an incomplete stored pair displays as two nulls.
    const edits = legacyCurrent ? legacyProfileEdits(legacyCurrent, profiles, baselineResidentRows(submitted)) : profiles;
    return edits.length ? { ...submitted, care_profiles: edits.map(checkedProfileTargets) } : submitted;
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

  // Older forms sent every projected profile. Compare with the same saved projection,
  // not raw JSON: display defaults and rounded ranges are not edits. An alias-only
  // profile has no persisted row yet, so its first edit needs its inferred identity.
  function legacyProfileEdits(current, submitted, residentEdits = []) {
    const storedIds = new Set(current.care_profiles?.map(profile => profile.id));
    const priorLinks = new Map(baselineResidentRows(current).map(row => [row.id, row.care_profile_id]));
    const selected = new Set(residentEdits.filter(row => row.care_profile_id && row.care_profile_id !== priorLinks.get(row.id))
      .map(row => row.care_profile_id));
    if (!submitted.length && !selected.size) return [];
    const displayed = normalizeBaselineForWire({ ...current, schedules: undefined }).care_profiles || [];
    const projected = projectedProfileIds(current.care_profiles, displayed);
    if (submitted.some(profile => projected.has(profile.id))) {
      throw Object.assign(new Error('Care profile identity is ambiguous.'), { code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'profile_identity' });
    }
    if ([...selected].some(id => projected.has(id))) {
      throw Object.assign(new Error('The selected care profile is unavailable.'), { code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'care_profile_assignment' });
    }
    const byId = new Map(displayed.map(profile => [profile.id, profile]));
    // Legacy GET already projects cards into the collection. A roster-only
    // request can select one, but only from that same pre-edit projection.
    for (const profile of submitted) selected.delete(profile.id);
    const inferred = displayed.filter(profile => selected.has(profile.id) && !storedIds.has(profile.id));
    return [...submitted, ...inferred].map(profile => {
      const prior = byId.get(profile.id);
      if (!prior) return profile;
      const changed = Object.entries(profile).filter(([key, value]) => stableValue(value) !== stableValue(prior[key]));
      if (!storedIds.has(profile.id)) return { ...prior, ...profile };
      const edit = { id: profile.id, ...Object.fromEntries(changed) };
      if (isPlainObject(edit.environment_targets)) {
        edit.environment_targets = Object.fromEntries(Object.entries(edit.environment_targets)
          .filter(([group, value]) => stableValue(value) !== stableValue(prior.environment_targets?.[group])));
      }
      return edit;
    });
  }

  function restoreProfileFields(working, submitted, candidate) {
    const normalized = new Map(candidate.map(profile => [profile.id, profile]));
    const edits = new Map(submitted.map(profile => [profile.id, profile]));
    return working.map(profile => {
      const edit = edits.get(profile.id);
      if (!edit) return profile;
      const row = normalized.get(profile.id);
      if (!row) throw writeError('BASELINE_CARE_PROFILES_INVALID', 'Care profile identity changed during normalization.');
      const fields = Object.keys(edit).filter(key => Object.hasOwn(row, key));
      return { ...profile, ...Object.fromEntries(fields.map(key => [key, row[key]])) };
    });
  }

  // Display normalization fills missing groups and rounds temperatures. On both
  // sparse API and browser writes, only the edited groups own those conversions.
  function restoreProfileTargets(current, submitted, candidate, versioned) {
    if (!current.care_profiles?.length || !Array.isArray(candidate.care_profiles)) return;
    const saved = new Map(current.care_profiles.map(profile => [profile.id, profile]));
    const changes = versioned ? submitted : legacyProfileEdits(current, submitted);
    const edits = new Map(changes.map(profile => [profile.id, profile.environment_targets]));
    for (const profile of candidate.care_profiles) {
      const prior = saved.get(profile.id);
      if (!prior) continue;
      const edit = edits.get(profile.id);
      if (edit === undefined && Object.hasOwn(prior, 'environment_targets')) profile.environment_targets = prior.environment_targets;
      if (!isPlainObject(edit) || !isPlainObject(profile.environment_targets)) continue;
      const groups = Object.keys(edit).filter(group => Object.hasOwn(profile.environment_targets, group));
      // A versioned edit already contains the checked values. Re-reading the
      // display here can fill a cleared humidity alias from another period.
      const values = Object.fromEntries(groups.map(group => [group, versioned ? edit[group] : profile.environment_targets[group]]));
      profile.environment_targets = retainEnvironmentTargetExtensions(values, prior.environment_targets);
    }
  }

  function restoreRosterFields(raw, incoming, normalized) {
    if (!raw || !incoming) return normalized;
    const edits = Object.keys(incoming).filter(key => key !== 'active' || raw.active !== undefined || incoming.active === false);
    const values = Object.fromEntries(edits.map(key => [key, normalized[key]]));
    if (Object.hasOwn(incoming, 'care_overrides')) {
      values.care_overrides = mergeCareOverrides(raw.care_overrides, incoming.care_overrides, normalized.care_overrides);
    }
    return reconcilePhotoAssessments(raw, { ...raw, ...values });
  }

  // A full legacy form echoes defaults that were never present on the alias.
  // Sparse clients can deliberately clear a field; only trim a complete echo.
  function aliasEdits(current, edit) {
    if (!Object.hasOwn(edit, 'care_overrides') || !Object.hasOwn(edit, 'reference_photo_scores')) return edit;
    const displayed = normalizeBaselineForWire({ ...current, schedules: undefined }).residents.find(row => row.id === edit.id);
    if (!displayed || !Object.keys(displayed).every(key => Object.hasOwn(edit, key))) return edit;
    const changes = (before, after) => Object.fromEntries(Object.entries(after)
      .filter(([key, value]) => stableValue(before[key]) !== stableValue(value)));
    const patch = changes(displayed, edit);
    if (isPlainObject(patch.care_overrides)) patch.care_overrides = changes(displayed.care_overrides, edit.care_overrides);
    return patch;
  }

  function conflictingAlias() {
    throw Object.assign(new Error('The primary records disagree.'), {
      code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'primary_alias_conflict'
    });
  }

  // On a handoff there will no longer be two places for this resident's
  // fields. Keep non-conflicting details with the outgoing ID; never promote
  // a hidden profile link, photo or assessment into the roster by inference.
  function retainOutgoingAlias(row, alias) {
    const retained = { ...row };
    for (const [key, value] of Object.entries(alias)) {
      if (key === 'active' || stableValue(row[key]) === stableValue(value)) continue;
      if (['care_profile_id', 'photo', 'reference_photos', 'reference_photo_scores', 'reference_photo_quality'].includes(key)) conflictingAlias();
      if (!Object.hasOwn(row, key)) {
        Object.defineProperty(retained, key, { value, enumerable: true, writable: true, configurable: true });
      } else if (isPlainObject(value) && isPlainObject(row[key])) {
        for (const name of Object.keys(value)) {
          if (Object.hasOwn(row[key], name) && stableValue(row[key][name]) !== stableValue(value[name])) conflictingAlias();
        }
        retained[key] = { ...value, ...row[key] };
      } else conflictingAlias();
    }
    return retained;
  }

  function restoreLegacyRoster(current, submitted, candidate, projectedIds) {
    const prior = new Map(baselineResidentRows(current).map(row => [row.id, row]));
    const edits = new Map(submitted.residents.map(row => [row.id, row]));
    candidate.residents = candidate.residents.map((row, index) => {
      const sourceId = submitted.residents[index]?.id;
      if (projectedIds.has(sourceId)) {
        // Normalization keeps input order. If reordering or a new row would
        // change this projection, the next read could target another animal.
        if (projectedIds.get(sourceId) !== row.id || candidate.primary_resident_id === row.id) residentIdConflict();
        return prior.get(sourceId);
      }
      const raw = prior.get(row.id);
      const edit = edits.get(row.id);
      const primary = row.id === candidate.primary_resident_id;
      // Do not materialize an echoed default on the roster either: it would
      // shadow the original alias on every subsequent read and regeneration.
      const fields = current.resident?.id === row.id && edit ? aliasEdits(current, edit) : edit;
      const restored = restoreRosterFields(raw, fields, row);
      if (current.resident?.id === row.id && raw && edit) {
        const alias = restoreRosterFields(current.resident, fields, row);
        const updated = reconcilePhotoAssessments(raw, restored, alias);
        if (!primary) return retainOutgoingAlias(restored, updated);
        candidate.resident = updated;
      } else if (primary) candidate.resident = { ...restored };
      return restored;
    });
  }

  function retainBaselineRecordExtensions(normalized, sourceRecords, profiles = false) {
    if (!Array.isArray(normalized) || !Array.isArray(sourceRecords)) return normalized;
    // Roster normalization is a one-to-one projection in input order. Joining
    // by a display slug here would also copy another resident's extensions.
    const rows = sourceRecords.filter(isPlainObject);
    const sourceById = profiles && new Map(rows.filter(record => typeof record.id === 'string').map(record => [record.id, record]));
    return normalized.map((record, index) => {
      const source = (profiles ? sourceById.get(record?.id) : rows[index]) || {};
      const merged = { ...source, ...record };
      if (!profiles && isPlainObject(source.care_overrides)) {
        merged.care_overrides = { ...source.care_overrides, ...record.care_overrides };
      }
      if (profiles) {
        // The display normalizer trims legacy strings, but indentation and
        // trailing spaces can be meaningful Markdown in stored guidance.
        if (typeof source.care_sheet === 'string' && source.care_sheet.trim() && !source.research_provenance) {
          merged.care_sheet = source.care_sheet;
        }
        if (Object.hasOwn(source, 'notes')) merged.notes = source.notes;
        if (isPlainObject(source.environment_targets)) {
          const targets = profileTargetValues(source.environment_targets, record.environment_targets);
          merged.environment_targets = retainEnvironmentTargetExtensions(targets, source.environment_targets);
        }
      }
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

  function ambiguousSchedule() {
    throw Object.assign(new Error('Schedule row identity is ambiguous.'), {
      code: 'BASELINE_SCHEDULE_AMBIGUOUS'
    });
  }

  // Lighting rows can be sorted or paired. Run the same projection on just their
  // timings with unique slug-safe IDs, so even identical normalized IDs (lamp--a,
  // lamp-a) resolve to the exact source. Scratch IDs never reach the wire or disk.
  function lightingOrigins(saved, key, canonicalize) {
    const origins = new Map();
    const tagged = saved.map((row, index) => {
      const id = `source-${index}`;
      origins.set(id, row);
      return { ...row, id };
    });
    return projectLighting(tagged, key, canonicalize).map(row => origins.get(row.id));
  }

  function retainScheduleRows(rows, saved, key, canonicalize) {
    const lighting = key === 'main_lights' || key === 'uvb_lights';
    const origins = lighting && canonicalize && saved.length ? lightingOrigins(saved, key, canonicalize) : saved;
    if (origins.length !== rows.length) ambiguousSchedule();
    const seen = new Set();
    rows.forEach((row, index) => {
      const raw = origins[index];
      if (!isPlainObject(raw)) ambiguousSchedule();
      const retained = { ...raw, ...row };
      if (typeof raw.id === 'string' && raw.id.trim()) retained.id = raw.id;
      // Charts infer intensity from percentage labels. Settings must still
      // return the explicit text to confirm a save or a later recovery read.
      if (lighting && typeof raw.label === 'string' && raw.label.trim()) retained.label = raw.label.trim();
      if (lighting && retained.id && seen.has(retained.id)) ambiguousSchedule();
      seen.add(retained.id);
      if (row.timing_mode === 'duration' && Number(raw.duration_minutes) > 0) retained.duration_minutes = raw.duration_minutes;
      rows[index] = retained;
    });
    return origins;
  }

  function retainScheduleFields(canonical, source, canonicalize) {
    if (!canonical || !source) return;
    for (const key of ['main_lights', 'uvb_lights', 'ventilation', 'fogger', 'mist_king']) {
      const rows = canonical[key]?.timer || canonical[key];
      const saved = source[key]?.timer || source[key];
      if (!Array.isArray(rows) || !Array.isArray(saved)) continue;
      retainScheduleRows(rows, saved, key, canonicalize);
    }
  }

  function lightingConflict() {
    throw Object.assign(new Error('Cannot preserve legacy lighting transitions.'), {
      code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'legacy_lighting_transitions'
    });
  }

  function projectLighting(rows, key, canonicalize) {
    const input = { schedules: { [key]: key === 'main_lights' ? rows : { timer: rows } } };
    const group = canonicalize(input).schedules[key];
    return group.timer || group;
  }

  // A displayed span can represent several source transitions. Preserve the entire
  // raw sequence (including hidden OFF/intensity steps); only independently timed
  // rows may be changed. Never infer which OFF goes with a particular ON.
  function mergeLightingTransitions(saved, incoming, key, canonicalize) {
    // A legacy API caller may return every raw transition in a different order, without
    // IDs. No edits are needed in that case; retain even the original tie ordering.
    if (arrayMultisetEqual(saved, incoming)) return saved;
    const displayed = projectLighting(saved, key, canonicalize);
    if (displayed.length === saved.length) return incoming;
    const origins = retainScheduleRows(displayed, saved, key, canonicalize);
    if (!Array.isArray(incoming) || incoming.some(row => !row?.id)) lightingConflict();
    const rawIds = saved.map(row => row.id).filter(Boolean);
    const reserved = new Set(rawIds);
    if (reserved.size !== rawIds.length) lightingConflict();
    const pending = new Map(incoming.map(row => [row.id, row]));
    if (pending.size !== incoming.length) lightingConflict();
    const independent = row => Boolean(projectLighting([row], key, canonicalize)[0]?.end_time);
    const changes = new Map();
    displayed.forEach((before, index) => {
      const edit = pending.get(before.id);
      pending.delete(before.id);
      if (stableValue(before) === stableValue(edit)) return;
      const source = origins[index];
      if (!independent(source) || (edit && !independent(edit))) lightingConflict();
      if (!edit) { changes.set(source, []); return; }
      const changed = Object.entries(edit).filter(([name, value]) => stableValue(before[name]) !== stableValue(value));
      const row = { ...source, id: before.id, ...Object.fromEntries(changed) };
      // The displayed end can equal the explicitly chosen clock time even when
      // the underlying source only stored a duration. Preserve the new mode on disk.
      const fixedEnd = before.timing_mode === 'duration' && edit.timing_mode === 'wall_clock_end';
      if (fixedEnd || edit.start_time !== before.start_time || edit.end_time !== before.end_time) {
        for (const name of ['time', 'duration', 'duration_minutes', 'end_time']) {
          if (!Object.hasOwn(edit, name)) delete row[name];
        }
        row.start_time = edit.start_time;
        if (edit.end_time) row.end_time = edit.end_time;
      }
      changes.set(source, [row]);
    });
    const result = saved.flatMap(row => changes.get(row) || [row]);
    for (const addition of pending.values()) {
      if (reserved.has(addition.id) || !independent(addition)) lightingConflict();
      result.push(addition);
    }
    return result;
  }

  function retainLightingTransitions(saved, submitted, working, canonicalize) {
    if (!saved || !canonicalize || submitted === undefined) return;
    for (const key of ['main_lights', 'uvb_lights']) {
      const rows = key === 'main_lights' ? saved[key] : saved[key]?.timer;
      if (!Array.isArray(rows) || !rows.length) continue;
      const incoming = key === 'main_lights' ? working?.[key] : working?.[key]?.timer;
      if (incoming === rows) continue;
      const merged = mergeLightingTransitions(rows, incoming, key, canonicalize);
      if (merged === incoming) continue;
      if (key === 'main_lights') working[key] = merged;
      else working[key] = { ...working[key], timer: merged };
    }
  }

  function retainBaselineExtensions(normalized, source) {
    if (Object.hasOwn(source, 'baskingProbes')) normalized.baskingProbes = source.baskingProbes;
    const rows = !Array.isArray(source.residents) && isPlainObject(source.resident)
      ? [{ ...source.resident, id: source.resident.id ?? normalized.primary_resident_id }] : source.residents;
    normalized.residents = retainBaselineRecordExtensions(normalized.residents, rows);
    normalized.care_profiles = retainBaselineRecordExtensions(normalized.care_profiles, source.care_profiles, true);
    normalized.environment_targets = retainEnvironmentTargetExtensions(normalized.environment_targets, source.environment_targets);
    const primary = (normalized.residents || []).find(resident => resident.id === normalized.primary_resident_id);
    if (primary && normalized.resident) {
      normalized.resident = { ...primary, ...(source.resident || {}), ...normalized.resident };
      if (primary.care_overrides) normalized.resident.care_overrides = primary.care_overrides;
    }
    const linked = normalized.care_profiles?.find(profile => profile.id === primary?.care_profile_id);
    if (linked && typeof source.care_sheet === 'string' && source.care_sheet.trim() &&
        linked.care_sheet === source.care_sheet.trim() &&
        !String(source.care_profiles?.find(profile => profile.id === linked.id)?.care_sheet || '').trim()) {
      linked.care_sheet = source.care_sheet;
    }
    if (linked?.care_sheet) normalized.care_sheet = linked.care_sheet;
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

  // Stored IDs (including historical links without a card) are stable. A
  // generated slug is not: two different species can produce the same slug,
  // and an explicit None on an earlier row can renumber the remaining card.
  const assignmentSpecies = row => residentIdentityText(row.species).toLowerCase();
  function assignmentKeys(data, pinned, introduced, guidedSpecies) {
    return new Map(baselineResidentRows(data).map(row => {
      const id = row.care_profile_id;
      if (pinned.has(id)) return [row.id, `profile:${id}`];
      const species = assignmentSpecies(row);
      // A new card is a continuation of a displayed fallback only when both
      // its ID and species agree. A coincidental slug cannot establish that.
      if (introduced.has(id)) return [row.id, `first:${id}:${species}`];
      return [row.id, id && guidedSpecies.has(species) ? `alias:${species}` : null];
    }));
  }

  // Either side of a species match can change. Check every resident, including
  // those who could gain or lose the primary's only copy of an inferred sheet.
  function checkInferredAssignments(before, after, submitted, current) {
    const chosen = new Set(baselineResidentRows(submitted)
      .filter(row => typeof row.care_profile_id === 'string').map(row => row.id));
    const pinned = new Set((current.care_profiles || []).map(profile => profile.id));
    for (const row of baselineResidentRows(current)) if (row.care_profile_id) pinned.add(row.care_profile_id);
    const introduced = new Set((submitted.care_profiles || []).map(profile => profile.id));
    // Compare the same set on both sides: writing or clearing text on an
    // otherwise unchanged shared card is not an assignment change.
    const guidedSpecies = new Set([...(before.care_profiles || []), ...(after.care_profiles || [])]
      .filter(profile => residentIdentityText(profile.care_sheet))
      .map(assignmentSpecies));
    const prior = assignmentKeys(before, pinned, introduced, guidedSpecies);
    for (const [id, assignment] of assignmentKeys(after, pinned, introduced, guidedSpecies)) {
      if (prior.has(id) && !chosen.has(id) && prior.get(id) !== assignment) implicitProfileConflict();
    }
  }

  function legacyCurrentForValidation(current, canonicalizeSchedules, candidate, submitted) {
    const savedProfiles = Array.isArray(current?.care_profiles) ? current.care_profiles : [];
    const checkGuidance = submitted && (current.care_sheet || candidate.care_sheet || submitted.care_profiles?.length);
    if (!savedProfiles.length && !checkGuidance) return current;
    const normalized = normalizeBaselineResidents(typeof canonicalizeSchedules === 'function' ? canonicalizeSchedules(current) : current);
    if (submitted) checkInferredAssignments(normalized, candidate, submitted, current);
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

  function residentIdConflict(reason = 'resident_identity') {
    throw Object.assign(new Error('The saved roster cannot be matched safely.'), { code: 'BASELINE_TOPOLOGY_CONFLICT', reason });
  }

  // A legacy ID can predate the current ID grammar. Its displayed slug is
  // meaningful only within this revision. Bind unchanged rows to the original
  // snapshot before merging; never persist a slug as a replacement identity.
  function bindProjectedRows(current, submitted, saved, positions) {
    const projectedIds = new Map();
    const displayed = normalizeBaselineForWire({ ...current, schedules: undefined });
    const ids = new Set(saved.map(row => row.id));
    const primaryIds = new Set([current.primary_resident_id, current.resident?.id, submitted.primary_resident_id, displayed.primary_resident_id]);
    saved.forEach((row, index) => {
      const shown = displayed.residents[index];
      if (shown?.id === row.id) {
        // Older forms returned every display default for archived residents.
        // An unchanged echo is just an ID, not a rewrite of their history.
        const position = positions.get(row.id);
        if (row.active === false && position !== undefined && stableValue(submitted.residents[position]) === stableValue(shown)) {
          submitted.residents[position] = { id: row.id };
        }
        return;
      }
      if (!shown || ids.has(shown.id) || primaryIds.has(row.id) || primaryIds.has(shown.id)) residentIdConflict();
      // Exactly one of the display ID and raw ID must be present.
      if (positions.has(shown.id) === positions.has(row.id)) residentIdConflict();
      const position = positions.get(shown.id) ?? positions.get(row.id);
      const edit = submitted.residents[position];
      const sparse = Object.keys(edit).every(key => key === 'id' || (key === 'active' && edit.active === shown.active));
      if (!sparse && stableValue(edit) !== stableValue(shown) && stableValue(edit) !== stableValue(row)) residentIdConflict();
      submitted.residents[position] = { id: row.id };
      projectedIds.set(row.id, shown.id);
    });
    return projectedIds;
  }

  function bindSavedRoster(current, submitted) {
    const saved = baselineResidentRows(current);
    const valid = id => typeof id === 'string' && RESIDENT_ID_PATTERN.test(id);
    const projected = saved.some(row => !valid(row.id));
    if (!submitted.residents) {
      if (submitted.resident && projected) residentIdConflict();
      return;
    }
    const positions = new Map(submitted.residents.map((row, index) => [row.id, index]));
    if (positions.size !== submitted.residents.length) residentIdConflict();
    const archivedEcho = submitted.residents.some(row => row.active === false && Object.hasOwn(row, 'reference_photo_scores'));
    const projectedIds = projected || archivedEcho ? bindProjectedRows(current, submitted, saved, positions) : new Map();
    if (submitted.residents.some(row => !valid(row.id) && !projectedIds.has(row.id))) residentIdConflict();
    // Settings can add residents, but omission must never delete their history.
    if (saved.some(row => !positions.has(row.id) && !projectedIds.has(row.id))) residentIdConflict('invalid_baseline');
    return projectedIds;
  }

  function bindLegacyIdentity(current, submitted) {
    const roster = Object.hasOwn(submitted, 'residents');
    if (roster && (!Array.isArray(submitted.residents) || !submitted.residents.every(isPlainObject))) {
      throw writeError('BASELINE_RESIDENTS_INVALID', 'Residents must be submitted as a list of records.');
    }
    // Bind an ID-less singleton to the ID shown by the original read, before
    // applying a rename. Keep the raw record, not the editor's filled defaults.
    if ((roster || Object.hasOwn(submitted, 'resident')) && !Array.isArray(current.residents) &&
        isPlainObject(current.resident) && !Object.hasOwn(current.resident, 'id')) {
      const id = normalizeBaselineResidents(current).resident?.id;
      if (!id || (roster && submitted.residents.filter(row => row.id === id).length !== 1)) {
        throw Object.assign(new Error('The original resident is missing.'), { code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'primary_resident' });
      }
      current.resident.id = id;
    }
    if (roster) return;
    const primaryId = current.primary_resident_id === undefined ? current.resident?.id : current.primary_resident_id;
    if (Object.hasOwn(submitted, 'primary_resident_id') && submitted.primary_resident_id !== primaryId) {
      throw Object.assign(new Error('A primary change requires the roster.'), { code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'primary_resident' });
    }
    if (!Object.hasOwn(submitted, 'resident')) return;
    const edit = primaryAliasEdit(current, submitted);
    if (!edit) return;
    submitted.resident = edit;
    if (current.residents?.length) submitted.residents = current.residents.map(({ id }) => id === edit.id ? edit : { id });
  }

  function prepareLegacyBaselineMutation(current, submitted, canonicalizeSchedules, options = {}) {
    if (!isPlainObject(current)) throw Object.assign(new Error('Missing baseline'), { code: 'RESIDENT_CONTEXT_UNAVAILABLE' });
    const currentSnapshot = JSON.parse(JSON.stringify(current));
    const input = JSON.parse(JSON.stringify(submitted));
    if (options.versioned) bindLegacyIdentity(currentSnapshot, input);
    const projectedIds = options.versioned && bindSavedRoster(currentSnapshot, input);
    const submittedSnapshot = validateSubmittedCareProfiles(input, options.versioned ? currentSnapshot : null);
    if (Object.prototype.hasOwnProperty.call(submitted, 'baskingProbes')) {
      submittedSnapshot.baskingProbes = validateBaskingProbes(submitted.baskingProbes, options.terrariumId);
    }
    const working = { ...JSON.parse(JSON.stringify(currentSnapshot)), ...submittedSnapshot };
    const inventoryMerged = mergeBaselineInventory(currentSnapshot, submittedSnapshot);
    for (const key of ['soil', 'plants', 'cleanup_crew']) {
      if (Object.prototype.hasOwnProperty.call(submittedSnapshot, key)) working[key] = inventoryMerged[key];
    }
    if (Object.prototype.hasOwnProperty.call(submittedSnapshot, 'residents')) {
      const roster = options.versioned ? baselineResidentRows(currentSnapshot) : currentSnapshot.residents;
      working.residents = mergeBaselineRecords(roster, submittedSnapshot.residents);
    } else if (Object.prototype.hasOwnProperty.call(submittedSnapshot, 'resident')) {
      delete working.residents;
      if (!Object.prototype.hasOwnProperty.call(submittedSnapshot, 'primary_resident_id')) delete working.primary_resident_id;
      if (isPlainObject(submittedSnapshot.resident) && currentSnapshot.resident?.id === submittedSnapshot.resident.id) {
        working.resident = { ...currentSnapshot.resident, ...submittedSnapshot.resident };
      }
    }
    if (Object.prototype.hasOwnProperty.call(submittedSnapshot, 'care_profiles')) {
      working.care_profiles = options.versioned
        ? mergeProfileEdits(currentSnapshot.care_profiles, submittedSnapshot.care_profiles, deps.sanitizeEnvironmentTargets)
        : mergeCareProfileRecords(currentSnapshot.care_profiles, submittedSnapshot.care_profiles);
    }
    Object.assign(working, mergeSettingsFields(currentSnapshot, submittedSnapshot, deps));
    retainLightingTransitions(currentSnapshot.schedules, submittedSnapshot.schedules, working.schedules, canonicalizeSchedules);
    if (Object.prototype.hasOwnProperty.call(submittedSnapshot, 'hardware')) {
      working.hardware = validateAndNormalizeHardwareCards(submittedSnapshot.hardware);
    }

    // A sparse Settings edit that omits the entire roster and care surface cannot
    // change identity. Validating a display projection here would instead invent a
    // resident and reject pre-roster schedules as a new active resident with no species.
    const identityKeys = ['resident', 'residents', 'primary_resident_id', 'care_sheet', 'care_profiles'];
    if (options.versioned && !identityKeys.some(key => Object.hasOwn(submittedSnapshot, key))) return working;

    const reassigned = syncReassignedSheet(currentSnapshot, working, submittedSnapshot, normalizeBaselineResidents);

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
    const original = legacyCurrentForValidation(currentSnapshot, canonicalizeSchedules, candidate, options.versioned && submittedSnapshot);
    validateBaselineMutation(original, candidate);
    restoreProfileTargets(currentSnapshot, submittedSnapshot.care_profiles || [], candidate, options.versioned);
    for (const key of ['enclosure', 'environment_targets', 'schedules']) {
      if (Object.hasOwn(working, key)) candidate[key] = working[key];
      else delete candidate[key];
    }
    if (!options.versioned) return candidate;
    // Legacy normalization can infer a roster, care sheets and profiles for display. A
    // versioned edit must not materialize those projections in unrelated saved sections.
    const keys = new Set(Object.keys(submittedSnapshot));
    const primaryLink = candidate.resident?.care_profile_id;
    if (keys.has('residents')) {
      restoreLegacyRoster(currentSnapshot, submittedSnapshot, candidate, projectedIds);
      keys.add('resident');
    } else if (keys.has('resident') && currentSnapshot.resident?.id && candidate.resident?.id === currentSnapshot.resident.id) {
      candidate.resident = restoreRosterFields(currentSnapshot.resident, submittedSnapshot.resident, candidate.resident);
    }
    if (reassigned) keys.add('care_sheet');
    if (keys.has('care_sheet') && Array.isArray(working.care_profiles)) keys.add('care_profiles');
    if (keys.has('care_profiles') && Array.isArray(working.care_profiles)) {
      // Validate the full semantic draft above, but apply normalization only to explicit
      // edits. Inferred profiles and display defaults are not a persistence authority.
      candidate.care_profiles = restoreProfileFields(working.care_profiles, submittedSnapshot.care_profiles || [], candidate.care_profiles);
      if (reassigned && primaryLink) {
        const retained = candidate.care_profiles.find(profile => profile.id === primaryLink);
        if (retained) candidate.care_sheet = retained.care_sheet || '';
      }
    }
    return { ...currentSnapshot, ...Object.fromEntries([...keys].map(key => [key, candidate[key]])) };
  }

  function normalizeBaselineForWire(data, canonicalizeSchedules) {
    const source = JSON.parse(JSON.stringify(data));
    const canonicalInput = typeof canonicalizeSchedules === 'function' ? canonicalizeSchedules(source) : source;
    const residentless = Array.isArray(source?.residents) && source.residents.length === 0 && source.primary_resident_id === null && source.resident === null;
    const normalized = retainBaselineExtensions(normalizeBaselineResidents(withPrimaryDetails(canonicalInput)), source);
    retainScheduleFields(normalized.schedules, source.schedules, canonicalizeSchedules);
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
