// Compare two projections of the *same* form, never a projected value with a stored
// value. Defaults, inferred aliases and rounded display units are not keeper edits.
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const scheduleOrigins = new WeakMap();
const newScheduleIds = new WeakMap();

// Row identity belongs to the element, not the label, a generated ID, or its position
// after a sibling has been removed. Keep the exact timing representation for text edits.
export function rememberScheduleRow(tr, source) {
  if (Object.keys(source).length) scheduleOrigins.set(tr, { source, before: scheduleFields(tr) });
}

// Reserve saved (even just removed) IDs and previously collected drafts before
// allocating any new ones. Opaque row IDs don't depend on editable labels or
// times, and avoid reusing the predictable IDs of hidden lighting transitions.
export function scheduleRowsForDraft(tableId, schedules) {
  const elements = Array.from(document.querySelectorAll(`#${tableId} tbody tr`));
  if (tableId === 'table-ventilation') return elements.map(tr => ({ tr, id: tr.dataset.fanTimingId }));
  const prefix = tableId.slice('table-'.length);
  const group = schedules?.[prefix.replaceAll('-', '_')];
  const saved = group?.timer || group;
  const reserved = new Set(Array.isArray(saved) ? saved.map(row => row?.id) : []);
  const knownId = tr => scheduleOrigins.get(tr)?.source.id ?? newScheduleIds.get(tr);
  for (const tr of elements) reserved.add(knownId(tr));
  return elements.map(tr => {
    if (scheduleOrigins.has(tr) || newScheduleIds.has(tr)) return { tr, id: knownId(tr) };
    const token = Array.from(crypto.getRandomValues(new Uint32Array(3)), n => n.toString(36)).join('-');
    const base = `${prefix}-${token}`;
    let id = base;
    for (let suffix = 2; reserved.has(id); suffix++) id = `${base}-${suffix}`;
    reserved.add(id);
    newScheduleIds.set(tr, id);
    return { tr, id };
  });
}

function scheduleFields(tr) {
  const values = {};
  for (const [name, key] of [['label', 'label'], ['start', 'start_time'], ['end', 'end_time'], ['desc', 'desc'], ['max-intensity', 'max_intensity_pct']]) {
    const input = tr.querySelector(`.input-${name}`);
    if (input) values[key] = name === 'max-intensity' ? Number(input.value) : input.value.trim();
  }
  return values;
}

function scheduleEdits(table, rows) {
  const elements = document.querySelectorAll(`#table-${table} tbody tr`);
  return rows.map((row, index) => {
    const tr = elements[index];
    const origin = scheduleOrigins.get(tr);
    if (!origin) return row;
    const edits = changedFields(origin.before, scheduleFields(tr));
    const result = { ...origin.source, ...edits };
    if (tr.querySelector('.input-end')?.dataset.manualEnd || Object.hasOwn(edits, 'end_time') || Object.hasOwn(edits, 'start_time')) {
      delete result.time;
      result.start_time = row.start_time;
      // The draft distinguishes a derived end from an explicit edit. The merged
      // display fields alone cannot identify untagged elapsed intervals.
      if (row.timing_mode === 'duration') delete result.end_time;
      else {
        delete result.duration;
        delete result.duration_minutes;
        result.end_time = row.end_time;
        result.timing_mode = row.end_time ? 'wall_clock_end' : 'instant';
      }
    }
    return result;
  });
}

function changedFields(before, draft) {
  return Object.fromEntries(Object.entries(draft).filter(([key, value]) => !same(before?.[key], value)));
}

function changedResidents(saved, before, draft) {
  const originals = new Map(saved?.map(row => [row.id, row]));
  const rendered = new Map(before.map(row => [row.id, row]));
  return draft.map(row => {
    const source = originals.get(row.id);
    const initial = rendered.get(row.id);
    if (!source || !initial) return row;
    const edits = changedFields(initial, row);
    if (edits.care_overrides) {
      edits.care_overrides = changedFields(initial.care_overrides, edits.care_overrides);
    }
    return { id: row.id, active: row.active, ...edits };
  });
}

function changedProfiles(saved, before, draft) {
  const stored = new Set(saved?.map(profile => profile.id));
  const rendered = new Map(before.map(profile => [profile.id, profile]));
  const fields = ['species', 'common_name', 'source', 'care_sheet', 'research_provenance'];
  return draft.flatMap(profile => {
    const prior = rendered.get(profile.id);
    if (!prior) return [profile];
    const edits = fields.filter(key => Object.hasOwn(profile, key) && !same(prior[key], profile[key]));
    if (!edits.length) return [];
    if (!stored.has(profile.id)) return [profile];
    return [{ id: profile.id, ...Object.fromEntries(edits.map(key => [key, profile[key]])) }];
  });
}

// The first collection must include the displayed card when it is assigned,
// edited or kept alongside a new sibling. An assignment alone need not edit it.
function bindInferredProfile(patch, saved, before, draft) {
  if (Array.isArray(saved.care_profiles) || before.care_profiles?.length !== 1) return;
  const [original] = before.care_profiles;
  const id = original.id;
  if (!id || (!patch.care_profiles && !patch.residents?.some(row => row.care_profile_id === id))) return;
  const card = draft.care_profiles.find(row => row.id === id);
  if (!card) return;
  const unchanged = original.care_sheet === card.care_sheet && typeof saved.care_sheet === 'string';
  const owner = unchanged ? { ...card, care_sheet: saved.care_sheet } : card;
  patch.care_profiles = [owner, ...(patch.care_profiles || []).filter(row => row.id !== id)];

  // A new selection (including None) is already represented by changedResidents.
  const primary = saved.residents?.find(row => row.id === saved.primary_resident_id);
  if (!primary || primary.care_profile_id != null || before.resident?.care_profile_id !== id || card.species !== original.species ||
      draft.resident?.id !== primary.id || draft.resident.care_profile_id !== id ||
      draft.resident.species !== before.resident.species) return;
  patch.residents ??= changedResidents(saved.residents, before.residents, draft.residents);
  patch.residents.find(row => row.id === primary.id).care_profile_id = id;
}

export function baselinePatch({ saved, before }, draft, initialHardware) {
  const patch = changedFields(before, draft);
  if (Object.hasOwn(draft, 'hardware')) {
    // The legacy schedule tables are hidden while the card editor owns this surface.
    delete patch.schedules;
    if (same(draft.hardware, initialHardware)) delete patch.hardware;
  }
  for (const key of ['soil', 'plants', 'cleanup_crew', 'enclosure', 'schedules', 'environment_targets']) {
    if (record(patch[key])) patch[key] = changedFields(before[key], draft[key]);
  }
  if (patch.schedules) {
    for (const key of ['ventilation', 'uvb_lights']) {
      if (patch.schedules[key]) patch.schedules[key] = changedFields(before.schedules[key], draft.schedules[key]);
    }
    for (const [key, group] of Object.entries(patch.schedules)) {
      const table = key.replaceAll('_', '-');
      if (Array.isArray(group)) patch.schedules[key] = scheduleEdits(table, group);
      else if (group.timer) group.timer = scheduleEdits(table, group.timer);
    }
  }
  if (patch.environment_targets) {
    // Only the day/night fields are independently editable. The server maintains the alias.
    delete patch.environment_targets.humidity;
    if (Object.keys(patch.environment_targets).every(key => key === 'source')) delete patch.environment_targets;
    else patch.environment_targets.source = draft.environment_targets.source;
  }
  if (patch.residents) patch.residents = changedResidents(saved.residents, before.residents, draft.residents);
  if (patch.care_profiles) {
    patch.care_profiles = changedProfiles(saved.care_profiles, before.care_profiles, draft.care_profiles);
    if (!patch.care_profiles.length) delete patch.care_profiles;
  }
  bindInferredProfile(patch, saved, before, draft);
  // The primary alias is derived from the ordered roster. Never post a second, possibly
  // lossy projection that can overwrite the retained fields of that same resident.
  delete patch.resident;
  if (!patch.care_profiles && (patch.residents || Object.hasOwn(patch, 'primary_resident_id'))) delete patch.care_sheet;
  return patch;
}

export const revisionHeader = 'X-Baseline-Revision';
export const hasCollapsedLighting = response => response?.headers?.get?.('X-Baseline-Hardware-Import') === 'lighting-transitions';
export const unknownSave = 'Save status unknown. Check saved settings.';
export const conflictingSave = 'Saved settings changed. Review the latest settings before saving your edits.';

export function loadedRevision(response, data) {
  const header = response?.headers?.get?.(revisionHeader);
  const revision = header ?? data?.context_epoch;
  if (typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision) || (data?.context_epoch && revision !== data.context_epoch)) return null;
  return revision;
}

// A read after an interrupted POST may also contain concurrent changes. Only acknowledge
// the draft when the saved document actually contains every submitted change.
function containsEdit(value, edit, key) {
  if (Array.isArray(edit)) return Array.isArray(value) && value.length === edit.length && edit.every((row, index) => containsEdit(value[index], row));
  if (record(edit)) return record(value) && Object.keys(edit).every(name => containsEdit(value[name], edit[name], name));
  if ((key === 'min_c' || key === 'max_c') && typeof edit === 'number') return value === Math.round(edit * 100) / 100;
  return value === edit;
}

function profilesConfirmed(rows, edits, prior = []) {
  if (!Array.isArray(rows) || !rows.every(record)) return false;
  const byId = new Map(rows.map(row => [row.id, row]));
  if (byId.size !== rows.length || !prior.every(row => byId.has(row.id))) return false;
  return edits.every(edit => {
    const row = byId.get(edit.id);
    if (edit.research_provenance === null && row?.research_provenance === undefined) {
      return containsEdit({ ...row, research_provenance: null }, edit);
    }
    return containsEdit(row, edit);
  });
}

const scheduleLabels = { main_lights: 'Lights', uvb_lights: 'UVB', fogger: 'Fog', mist_king: 'Mist/Rain', ventilation: 'Fans/Ventilation' };

function legacyRowsConfirmed(rows, edits, group) {
  if (!Array.isArray(rows) || rows.length !== edits.length || !rows.every(record)) return false;
  const lighting = group === 'main_lights' || group === 'uvb_lights';
  const byId = lighting && new Map(rows.map(row => [row.id, row]));
  if (lighting && byId.size !== rows.length) return false;
  return edits.every((edit, index) => {
    const row = lighting ? byId.get(edit.id) : rows[index];
    if (lighting && !byId.delete(edit.id)) return false;
    // Only a blank label permits the legacy reader's deterministic fallback. Timing,
    // visibility, identity and any explicit label still have to match the submitted row.
    if (edit.label !== '') return containsEdit(row, edit);
    const label = edit.desc?.trim() || `${scheduleLabels[group]} ${edit.action || (lighting ? 'ON' : 'run')}`;
    return containsEdit(row, { ...edit, label });
  });
}

function legacySchedulesConfirmed(schedules, edits) {
  return record(schedules) && Object.entries(edits).every(([group, change]) => {
    const saved = schedules[group];
    if (Array.isArray(change)) return legacyRowsConfirmed(saved, change, group);
    const { timer, ...fields } = change;
    return containsEdit(saved, fields) && (!timer || legacyRowsConfirmed(saved.timer, timer, group));
  });
}

function confirmsPatch(data, patch, saved) {
  const { care_profiles: profiles, schedules, ...rest } = patch;
  if (profiles && !profilesConfirmed(data.care_profiles, profiles, saved.care_profiles)) return false;
  if (schedules && !(saved.context_epoch ? containsEdit(data.schedules, schedules) : legacySchedulesConfirmed(data.schedules, schedules))) return false;
  return containsEdit(data, rest);
}

export function savedSettings(response, body, { saved, enveloped = Boolean(saved.context_epoch) }, patch, reading = false) {
  if (!response.ok || !record(body) || (!reading && body.ok !== true)) return null;
  const data = enveloped ? body.data : reading ? body : body.baseline;
  if (!record(data) || !Array.isArray(data.residents) || !data.residents.every(record)) return null;
  if (data.resident !== null && !record(data.resident)) return null;
  if ((data.resident?.id ?? null) !== data.primary_resident_id) return null;
  if (data.resident && !data.residents.some(row => row.id === data.resident.id && row.active !== false)) return null;
  if (Object.hasOwn(data, 'bioactive') && typeof data.bioactive !== 'boolean') return null;
  const revision = loadedRevision(response, data);
  if (!revision || !confirmsPatch(data, patch, saved)) return null;
  if (enveloped) {
    if (body.context?.context_epoch !== revision || data.context_epoch !== revision) return null;
    if (body.outcome === 'active') {
      if (!data.resident?.id || body.context.resident_id !== data.resident.id) return null;
    } else if (body.outcome !== 'not_applicable' || data.resident !== null || data.primary_resident_id !== null) return null;
  } else if (body.outcome !== undefined || Boolean(data.context_epoch) !== Boolean(saved.context_epoch)) return null;
  return { data, revision, enveloped, collapsedLighting: hasCollapsedLighting(response) };
}

export function targetErrorField(path) {
  const [, group, endpoint] = String(path).split('.');
  const prefix = { temperature_day: 'temp-day', temperature_night: 'temp-night', temperature_basking: 'temp-basking',
    humidity_day: 'humidity', humidity_night: 'humidity-night', humidity: 'humidity' }[group];
  return prefix && document.getElementById(`target-${prefix}-${endpoint?.startsWith('max') ? 'max' : 'min'}`);
}
