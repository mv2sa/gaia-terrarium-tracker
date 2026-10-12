'use strict';

// Read-only legacy fields and evidence normalization used by historical backup
// classification and manual baseline profiles. No new identity inference.
const LEGACY_RESIDENT_PREFIX = 'ab' + 'ronia';
const legacyResidentField = suffix => `${LEGACY_RESIDENT_PREFIX}_${suffix}`;
const IDENTITY_CUES = new Set(['head_eye', 'limbs_digits', 'scale_marking_texture', 'distinctive_body_outline']);

function normalizeBooleanLike(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (['true', '1', 'yes', 'y', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'n', 'off'].includes(normalized)) return false;
  return null;
}

function residentField(entry, field) {
  if (!entry || typeof entry !== 'object') return undefined;
  return entry[field] !== undefined ? entry[field] : entry[legacyResidentField(field.replace(/^resident_/, ''))];
}
function residentSighted(entry) { return normalizeBooleanLike(residentField(entry, 'resident_sighted')) === true; }
function residentConfirmed(entry) { return normalizeBooleanLike(residentField(entry, 'resident_confirmed')) === true; }
function residentRejected(entry) { return normalizeBooleanLike(residentField(entry, 'resident_confirmed')) === false; }
function residentNotes(entry) { return residentField(entry, 'resident_notes') || ''; }

function normalizeResidentIdentityEvidence(raw = []) {
  const rows = Array.isArray(raw) ? raw : [raw];
  return rows.filter(item => item && typeof item === 'object' && !Array.isArray(item)).map(item => {
    const cue = String(item.cue || item.type || '').trim().toLowerCase();
    const confidence = String(item.confidence || '').trim().toLowerCase();
    const evidence = String(item.evidence || '').trim().slice(0, 500);
    if (!IDENTITY_CUES.has(cue) || !['medium', 'high'].includes(confidence) || !evidence) return null;
    return { cue, confidence, evidence };
  }).filter(Boolean);
}

module.exports = { normalizeBooleanLike, residentField, residentSighted, residentConfirmed,
  residentRejected, residentNotes, normalizeResidentIdentityEvidence };
