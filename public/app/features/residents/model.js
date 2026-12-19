export const MAX_ACTIVE_RESIDENTS = 5;
// Evergreen EV-01B: the exact three explicit archive reasons the server accepts
// (`lib/resident-lifecycle.js` REASONS). "Other" is a keeper choice, never a fabricated default --
// a legacy v1 resident archived before EV-01B has no reason on file at all and must render as
// "Reason not recorded" (see `archiveReasonLabel`), not silently become "Other".
export const LIFECYCLE_ARCHIVE_REASONS = [
  { value: 'deceased', label: 'Deceased' },
  { value: 'rehomed', label: 'Rehomed' },
  { value: 'other', label: 'Other' }
];
const RESIDENT_PHOTO_SLOTS = [
  { key: 'profile', label: 'Profile' },
  { key: 'head', label: 'Head' },
  { key: 'body', label: 'Body' },
  { key: 'side', label: 'Side' }
];

export function slugifyResidentId(value, fallback = 'resident') {
  const source = String(value || fallback);
  const slug = source
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return /^[a-z0-9][a-z0-9-]{0,39}$/.test(slug) ? slug : fallback;
}

export function uniqueResidentId(base, used = new Set()) {
  const desired = slugifyResidentId(base, 'resident');
  let id = desired;
  let suffix = 2;
  while (used.has(id)) {
    const prefix = desired.slice(0, Math.max(1, 40 - String(suffix).length - 1)).replace(/-+$/g, '') || 'resident';
    id = `${prefix}-${suffix}`;
    suffix += 1;
  }
  used.add(id);
  return id;
}

export function residentReferenceScoreStatus(score) {
  const value = Number(score);
  if (!Number.isFinite(value)) return '';
  if (value >= 75) return 'green';
  if (value >= 50) return 'yellow';
  return 'red';
}

export function normalizeResidentReferenceScoreForClient(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const score = Number(raw.overall ?? raw.score ?? raw.total);
  if (!Number.isFinite(score)) return null;
  const overall = Math.min(100, Math.max(0, Math.round(score)));
  return {
    version: Number(raw.version) || 1,
    scored_at: String(raw.scored_at || ''),
    source: String(raw.source || 'llm'),
    overall,
    status: ['red', 'yellow', 'green'].includes(raw.status) ? raw.status : residentReferenceScoreStatus(overall),
    animal_visibility: Math.min(100, Math.max(0, Math.round(Number(raw.animal_visibility) || 0))),
    slot_fit: Math.min(100, Math.max(0, Math.round(Number(raw.slot_fit) || 0))),
    recognition_helpfulness: Math.min(100, Math.max(0, Math.round(Number(raw.recognition_helpfulness) || 0))),
    notes: String(raw.notes || '').trim(),
    ...(raw.recognition_namespace ? { recognition_namespace: String(raw.recognition_namespace).trim() } : {}),
    suggestions: Array.isArray(raw.suggestions) ? raw.suggestions.map(String).filter(Boolean).slice(0, 4) : [],
    // Preserve generation provenance so the shared provenance pill renders on initial roster load,
    // not only during the live scoring update. The hidden-form serializer strips these back out so
    // the saved baseline payload is unchanged (server remains the source of persisted provenance).
    ...(raw.generation_source ? { generation_source: raw.generation_source } : {}),
    ...(raw.oracle_provider && typeof raw.oracle_provider === 'object' ? { oracle_provider: raw.oracle_provider } : {}),
    ...(raw.safety_outcome ? { safety_outcome: raw.safety_outcome } : {}),
    ...(raw.cached === true ? { cached: true } : {})
  };
}

function normalizeResidentForClient(raw = {}, index = 0, used = new Set()) {
  const id = raw.id || uniqueResidentId(raw.name || raw.species || `resident-${index + 1}`, used);
  const referencePhotos = raw.reference_photos && typeof raw.reference_photos === 'object'
    ? Object.fromEntries(RESIDENT_PHOTO_SLOTS
        .map(slot => [slot.key, String(raw.reference_photos?.[slot.key] || '')])
        .filter(([, value]) => value))
    : {};
  const photo = String(raw.photo || '');
  const photosForQuality = { ...referencePhotos };
  if (photo) photosForQuality.profile = photo;
  const referencePhotoScores = raw.reference_photo_scores && typeof raw.reference_photo_scores === 'object'
    ? Object.fromEntries(RESIDENT_PHOTO_SLOTS
        .map(slot => [slot.key, normalizeResidentReferenceScoreForClient(raw.reference_photo_scores?.[slot.key])])
        .filter(([slot, score]) => photosForQuality[slot] && score))
    : {};
  return {
    id,
    name: String(raw.name || ''),
    species: String(raw.species || ''),
    gender: ['female', 'male', 'unknown_unsexed'].includes(String(raw.gender || '').toLowerCase()) ? String(raw.gender).toLowerCase() : 'unknown_unsexed',
    gender_confirmed: raw.gender_confirmed === true,
    origin: String(raw.origin || ''),
    dob: String(raw.dob || ''),
    dob_confirmed: raw.dob_confirmed === true,
    diet: Array.isArray(raw.diet) ? raw.diet.map(String) : [],
    identity_notes: String(raw.identity_notes || ''),
    false_positive_notes: String(raw.false_positive_notes || ''),
    photo,
    reference_photos: referencePhotos,
    reference_photo_quality: raw.reference_photo_quality && typeof raw.reference_photo_quality === 'object'
      ? Object.fromEntries(RESIDENT_PHOTO_SLOTS
          .map(slot => [slot.key, String(raw.reference_photo_quality?.[slot.key] || '')])
          .filter(([slot, value]) => photosForQuality[slot] && ['excellent', 'usable', 'needs_replacement'].includes(value)))
      : {},
    reference_photo_scores: referencePhotoScores,
    care_profile_id: String(raw.care_profile_id || ''),
    care_overrides: {
      diet: Array.isArray(raw.care_overrides?.diet) ? raw.care_overrides.diet.map(String) : [],
      health_notes: String(raw.care_overrides?.health_notes || ''),
      temperament_notes: String(raw.care_overrides?.temperament_notes || ''),
      handling_notes: String(raw.care_overrides?.handling_notes || '')
    },
    active: raw.active !== false,
    // Evergreen EV-01B latest-state lifecycle projections (`lib/occupancy-authority.js`
    // validates these agree with the resident's latest period). Display-only: there is no
    // per-resident form field for these, they never round-trip through
    // `collectResidentsForBaseline`, and lifecycle actions are the only way to change them.
    arrival_date: raw.arrival_date == null ? null : String(raw.arrival_date),
    departure_date: raw.departure_date == null ? null : String(raw.departure_date),
    archive_reason: LIFECYCLE_ARCHIVE_REASONS.some(r => r.value === raw.archive_reason) ? raw.archive_reason : null
  };
}

function normalizeCareProfileForClient(raw = {}, index = 0, used = new Set()) {
  const id = raw.id || uniqueResidentId(raw.species || raw.common_name || `care-profile-${index + 1}`, used);
  return {
    id,
    species: String(raw.species || ''),
    common_name: String(raw.common_name || ''),
    care_sheet: String(raw.care_sheet || ''),
    source: String(raw.source || 'keeper'),
    ...(Object.hasOwn(raw, 'research_provenance') ? { research_provenance: raw.research_provenance == null ? null : JSON.parse(JSON.stringify(raw.research_provenance)) } : {}),
    environment_targets: raw.environment_targets || {},
    notes: Array.isArray(raw.notes) ? raw.notes.map(String) : []
  };
}

// An imported roster can predate the collection. Even an archived resident's
// link reserves its ID until the keeper explicitly changes the assignment.
export function reservedCareProfileIds(data, drafts = []) {
  const used = new Set(drafts.map(profile => profile.id));
  if (Array.isArray(data?.care_profiles)) for (const profile of data.care_profiles) used.add(profile.id);
  if (Array.isArray(data?.residents)) for (const resident of data.residents) used.add(resident?.care_profile_id);
  if (data?.resident?.care_profile_id) used.add(data.resident.care_profile_id);
  return used;
}

export function normalizedCareProfilesForClient(data = {}) {
  const used = reservedCareProfileIds(data);
  const legacySpecies = data.resident?.species || '';
  const legacyCareSheet = data.care_sheet || '';
  const hasLegacyIdentity = typeof legacySpecies === 'string' && Boolean(legacySpecies.trim());
  const hasLegacyGuidance = typeof legacyCareSheet === 'string' && Boolean(legacyCareSheet.trim());
  const source = Array.isArray(data.care_profiles)
    ? data.care_profiles
    : (hasLegacyIdentity || hasLegacyGuidance
      ? [{ id: data.resident?.care_profile_id || uniqueResidentId('primary-care', used), species: legacySpecies,
          care_sheet: legacyCareSheet, source: data.care_sheet ? 'keeper' : 'missing' }]
      : []);
  return source.map((profile, index) => normalizeCareProfileForClient(profile, index, used));
}

// Evergreen EV-01A2: zero active residents is a real, legitimate roster state, never a
// placeholder to paper over. The canonical wire contract always sends `residents` as an array
// (possibly empty, with archived-only entries preserved) once a terrarium exists, so an explicit
// `residents: []` must resolve to a genuinely empty `active` roster here -- never a fabricated
// blank resident card. The legacy singular `data.resident` fallback stays for pre-array baseline
// input (compatibility only); when neither is present, the roster is empty rather than seeded
// with `{}`. `primaryId` is exactly `null` (not `undefined`) when there is no active resident, to
// match the canonical `primary_resident_id: null` output contract.
export function normalizedResidentRosterForClient(data = {}) {
  const source = Array.isArray(data.residents)
    ? data.residents
    : (data.resident ? [data.resident] : []);
  // Reserve the entire roster, including archived IDs, before generating any missing legacy IDs.
  // Stored IDs are opaque: repeated or trailing hyphens distinguish real records.
  const used = new Set(source.map(item => item?.id));
  const residents = source
    .filter(item => item && typeof item === 'object')
    .map((item, index) => normalizeResidentForClient(item, index, used));
  let active = residents.filter(r => r.active !== false).slice(0, MAX_ACTIVE_RESIDENTS);
  const primaryId = (data.primary_resident_id && active.some(r => r.id === data.primary_resident_id))
    ? data.primary_resident_id
    : (active[0]?.id || null);
  if (primaryId) {
    active = [...active].sort((a, b) => (a.id === primaryId ? -1 : b.id === primaryId ? 1 : 0));
  }
  // Evergreen EV-01B: archived residents are durable history, not a discard pile -- sort most
  // recently departed first (unknown/missing departure dates sort last) so the archived section
  // reads like a timeline rather than server/array order.
  const archived = residents
    .filter(r => r.active === false)
    .sort((a, b) => {
      if (a.departure_date && b.departure_date) return b.departure_date.localeCompare(a.departure_date);
      if (a.departure_date) return -1;
      if (b.departure_date) return 1;
      return 0;
    });
  return { residents, active, archived, primaryId };
}

// A legacy v1 resident archived before EV-01B has no `archive_reason` on file at all --
// `normalizeResidentForClient` already maps any value outside the exact three reasons to `null`,
// so this stays the single place that turns "no reason on file" into grounded copy instead of
// letting every archived-card caller invent its own wording (or silently show "undefined").
export function archiveReasonLabel(reason) {
  return LIFECYCLE_ARCHIVE_REASONS.find(r => r.value === reason)?.label || 'Reason not recorded';
}

// Evergreen EV-01B lifecycle actions (archive/reactivate/create/succession) require a real
// schema-v1/v2 occupancy authority underneath the baseline (`context_epoch` is only ever present
// on that authority document -- see `lib/services/baseline.js:authorityWire`). A baseline read
// through the legacy pre-Evergreen path, or while the unified cutover is off, has no
// `context_epoch` at all; the roster then keeps the frozen EV-01A2 topology-lock experience
// (still fully supported, still tested) instead of offering actions the server cannot accept.
const CONTEXT_EPOCH = /^[a-f0-9]{64}$/;
export function hasLifecycleAuthority(data = {}) {
  return typeof data?.context_epoch === 'string' && CONTEXT_EPOCH.test(data.context_epoch);
}

// Lowercase UUID v4 matching the server's exact `operation_id` contract
// (`lib/services/resident-lifecycle.js` UUID_V4: 8-4-4-4-12 hex, version nibble `4`, variant
// `8-b`). A durable operation identity must come from a cryptographically secure source: there is
// no Math.random (or any other weak) fallback. Prefers `crypto.randomUUID` when available, falling
// back to `crypto.getRandomValues` (e.g. insecure LAN HTTP origins where `randomUUID` is unavailable).
// When neither secure source exists, this fails closed with an actionable, typed error instead of minting a weak id.
export function generateLifecycleOperationId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0'));
    return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
  }
  throw Object.assign(
    new Error('This browser cannot generate a secure request id, so nothing was sent. Try an updated browser.'),
    { code: 'LIFECYCLE_NO_SECURE_RANDOM' }
  );
}

export function careProfileOptionLabel(profile = {}, index = 0) {
  const label = String(profile.common_name || profile.species || '').trim();
  if (label) return label;
  return index === 0 ? 'New care profile' : `Care profile ${index + 1}`;
}
