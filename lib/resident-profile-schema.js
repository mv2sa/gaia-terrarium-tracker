'use strict';

const crypto = require('crypto');
const PROFILE_FORMAT = 'terrarium-tracker-resident-profile';
const PROFILE_VERSION = 1;
const TERRARIUM_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const RESIDENT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const RESIDENT_REFERENCE_SLOTS = Object.freeze(['profile', 'head', 'body', 'side']);
const DEFAULT_LIMITS = Object.freeze({ story: 12000, highlightText: 2000, highlights: 100 });
const PROFILE_KEYS = ['format', 'version', 'terrarium_id', 'resident_id', 'revision', 'story', 'highlights'];
const HIGHLIGHT_KEYS = ['id', 'date', 'text'];

function exactDate(value) {
  if (value === null) return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function hasExactKeys(value, keys) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function profileHash(profile) {
  const { revision: ignored, ...content } = profile || {};
  return crypto.createHash('sha256').update(canonical(content)).digest('hex');
}

function validateProfile(value, options = {}) {
  const { terrariumId, residentId, limits = DEFAULT_LIMITS } = options;
  const fail = error => ({ valid: false, error });
  if (!hasExactKeys(value, PROFILE_KEYS)) return fail('PROFILE_UNKNOWN_FIELD');
  if (value.format !== PROFILE_FORMAT || value.version !== PROFILE_VERSION) return fail('PROFILE_FORMAT_INVALID');
  if (!TERRARIUM_ID.test(value.terrarium_id) || !RESIDENT_ID.test(value.resident_id) ||
      !SHA256.test(value.revision) || typeof value.story !== 'string' ||
      Buffer.byteLength(value.story, 'utf8') > limits.story || !Array.isArray(value.highlights) ||
      value.highlights.length > limits.highlights) return fail('PROFILE_VALUE_INVALID');
  if (terrariumId !== undefined && value.terrarium_id !== terrariumId) return fail('PROFILE_TERRARIUM_MISMATCH');
  if (residentId !== undefined && value.resident_id !== residentId) return fail('PROFILE_RESIDENT_MISMATCH');
  const ids = new Set();
  for (const item of value.highlights) {
    if (!hasExactKeys(item, HIGHLIGHT_KEYS) || !UUID_V4.test(item.id) || ids.has(item.id) ||
        !exactDate(item.date) || typeof item.text !== 'string' ||
        !item.text.trim() || Buffer.byteLength(item.text, 'utf8') > limits.highlightText) {
      return fail('PROFILE_HIGHLIGHT_INVALID');
    }
    ids.add(item.id);
  }
  if (profileHash(value) !== value.revision) return fail('PROFILE_REVISION_INVALID');
  return { valid: true, value };
}

function makeProfile({ terrariumId, residentId, story = '', highlights = [] }, limits = DEFAULT_LIMITS) {
  const profile = {
    format: PROFILE_FORMAT,
    version: PROFILE_VERSION,
    terrarium_id: terrariumId,
    resident_id: residentId,
    revision: '',
    story,
    highlights
  };
  profile.revision = profileHash(profile);
  const checked = validateProfile(profile, { terrariumId, residentId, limits });
  if (!checked.valid) throw Object.assign(new Error(checked.error), { code: checked.error });
  return profile;
}

module.exports = {
  RESIDENT_REFERENCE_SLOTS,
  RESIDENT_ID,
  TERRARIUM_ID,
  canonical,
  exactDate,
  hasExactKeys,
  profileHash,
  validateProfile,
  makeProfile
};
