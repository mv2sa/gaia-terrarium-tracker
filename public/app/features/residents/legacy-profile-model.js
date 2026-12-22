// Evergreen EV-02 Phase 3: pure, DOM-free helpers for the archived-resident legacy profile editor,
// its keeper-selected identity-reference media, and the protected export/restore disclosure copy.
// Kept separate from legacy-profile.js (DOM orchestration) so the shape/validation/formatting
// rules are directly unit-testable and reusable by the Backup & Restore protected-restore module.
import { mediaSlotLabel } from '../data-protection.js';

export const LEGACY_PROFILE_LIMITS = Object.freeze({ storyMaxBytes: 12000, highlightTextMaxBytes: 2000, maxHighlights: 100 });

// Mirrors lib/resident-profile-schema.js RESIDENT_REFERENCE_SLOTS -- the only four identity
// slots the media catalogue can ever return.
export const LEGACY_PROFILE_MEDIA_SLOTS = Object.freeze(['profile', 'head', 'body', 'side']);

export function legacyProfileMediaSlotLabel(slot) {
  return mediaSlotLabel(slot);
}

function utf8ByteLength(value) {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(String(value || '')).length;
  return String(value || '').length;
}

// Lowercase UUID v4 matching the server's exact schema (lib/resident-profile-schema.js UUID_V4).
// No weak Math.random fallback -- mirrors model.js:generateLifecycleOperationId. A browser
// without a secure random source fails closed instead of minting a colliding/guessable id.
export function generateHighlightId() {
  if (typeof crypto === 'undefined' || typeof crypto.randomUUID !== 'function') {
    throw Object.assign(
      new Error('This browser cannot generate a secure highlight id, so nothing was added. Try an updated browser.'),
      { code: 'LEGACY_PROFILE_NO_SECURE_RANDOM' }
    );
  }
  return crypto.randomUUID();
}

export function emptyLegacyProfileDraft() {
  return { story: '', highlights: [] };
}

// A profile is optional: `GET .../profile` returns `{ profile: null }` for an archived resident
// that never had one. Both "never saved" and "server returned null" collapse to the same empty
// draft rather than a special-cased view state.
export function normalizeLegacyProfileForClient(profile) {
  if (!profile || typeof profile !== 'object') return emptyLegacyProfileDraft();
  return {
    story: typeof profile.story === 'string' ? profile.story : '',
    highlights: Array.isArray(profile.highlights)
      ? profile.highlights.map(item => ({
          id: typeof item?.id === 'string' && item.id ? item.id : generateHighlightId(),
          date: typeof item?.date === 'string' && item.date ? item.date : null,
          text: typeof item?.text === 'string' ? item.text : ''
        }))
      : []
  };
}

export function legacyProfileDraftsEqual(left, right) {
  const a = left || emptyLegacyProfileDraft();
  const b = right || emptyLegacyProfileDraft();
  return a.story === b.story && JSON.stringify(a.highlights) === JSON.stringify(b.highlights);
}

// Exact PUT body: `context_epoch` + `expected_revision` (`null` for an absent profile) +
// `story` + `highlights`. Never sends anything else -- the route rejects unknown keys.
export function buildLegacyProfilePutBody({ contextEpoch, expectedRevision, story, highlights }) {
  return {
    context_epoch: contextEpoch,
    expected_revision: expectedRevision ?? null,
    story: String(story || ''),
    highlights: (Array.isArray(highlights) ? highlights : []).map(item => ({
      id: item.id,
      date: item.date || null,
      text: String(item.text || '').trim()
    }))
  };
}

export function lifecycleDateDisplay(value) {
  return typeof value === 'string' && value ? value : 'Not recorded';
}

// Client-side mirror of the server's bounded highlight-text rule (never invents stricter policy,
// only surfaces the same bound early so a keeper is not surprised by a 400 after typing).
export function highlightTextMessage(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 'Add highlight text before saving, or remove this highlight.';
  if (utf8ByteLength(trimmed) > LEGACY_PROFILE_LIMITS.highlightTextMaxBytes) return 'Shorten this highlight before saving.';
  return '';
}

export function storyMessage(story) {
  return utf8ByteLength(story) > LEGACY_PROFILE_LIMITS.storyMaxBytes ? 'Shorten the story before saving.' : '';
}

// Media catalogue rows always start unchecked (EV-02 contract: "saved profile content does not
// imply export consent"). The frozen media-catalogue response carries only two client-safe URLs
// per server-issued slot -- a `thumbnail_url` preview and the `original_url` the shared lightbox
// opens -- never a filesystem path. Only slots with a real original URL are ever selectable; a
// missing thumbnail is still rendered (as the explicit preview-unavailable state) because the
// original action remains valid. A slot missing from the catalogue response is not rendered at all.
export function normalizeMediaCatalogueForClient(media) {
  const items = Array.isArray(media) ? media : [];
  return items
    .filter(item => item && typeof item.media_id === 'string' && LEGACY_PROFILE_MEDIA_SLOTS.includes(item.slot) && typeof item.original_url === 'string' && item.original_url)
    .map(item => ({
      media_id: item.media_id,
      slot: item.slot,
      original_url: item.original_url,
      thumbnail_url: typeof item.thumbnail_url === 'string' ? item.thumbnail_url : '',
      checked: false
    }));
}

export function selectedMediaIds(mediaItems) {
  return (Array.isArray(mediaItems) ? mediaItems : []).filter(item => item.checked).map(item => item.media_id);
}

// Exact protected-export request body (routes/backup.js): terrarium/resident id, the explicit
// catalogue ids the keeper checked (zero to four), and the fixed acknowledgement flag -- this is
// only ever called after the disclosure dialog's own checkbox has been confirmed.
export function buildProtectedExportRequestBody({ terrariumId, residentId, mediaIds, revision }) {
  return {
    terrarium_id: terrariumId,
    resident_id: residentId,
    expected_revision: revision ?? null,
    media_ids: [...(Array.isArray(mediaIds) ? mediaIds : [])],
    sensitive_media_acknowledged: true
  };
}
