'use strict';

const crypto = require('crypto');

const PAYLOAD_VERSION = 'sensor-event-payload-v1';
const KEYS = [
  'version', 'event_type', 'producer_id', 'generation_id', 'sequence', 'terrarium_id', 'label',
  'config_revision_id', 'calibration_revision_id', 'observed_at_utc', 'original_timestamp',
  'source_timezone', 'raw_value', 'raw_unit', 'calibrated_value', 'calibrated_unit',
  'heater_state', 'heater_reason', 'gap_range_end', 'gap_reason'
];
const COMBINING_RANGES = [[0x0300, 0x036F], [0x1AB0, 0x1AFF], [0x1DC0, 0x1DFF], [0x20D0, 0x20FF], [0xFE00, 0xFE0F], [0xFE20, 0xFE2F], [0xE0100, 0xE01EF]];

function isFrozenCombiningCodePoint(codePoint) {
  return COMBINING_RANGES.some(([start, end]) => codePoint >= start && codePoint <= end);
}

// V1 canonical bytes are UTF-8 JSON with the exact KEYS order, exact string code points, explicit
// nulls for every absent optional key, integers as base-10 JSON numbers, and finite non-integers
// serialized by ECMAScript Number#toString (JSON.stringify's finite-number representation).
// NaN/infinities, objects, arrays, undefined, and negative zero are rejected.
function scalar(value) {
  if (value === null) return null;
  if (typeof value === 'string') {
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code >= 0xD800 && code <= 0xDBFF && index + 1 < value.length && value.charCodeAt(index + 1) >= 0xDC00 && value.charCodeAt(index + 1) <= 0xDFFF) {
        const low = value.charCodeAt(index + 1);
        const codePoint = 0x10000 + ((code - 0xD800) << 10) + low - 0xDC00;
        if (isFrozenCombiningCodePoint(codePoint)) throw Object.assign(new Error('Canonical payload contains an unsupported value.'), { code: 'SENSOR_EVENT_CANONICAL_INVALID' });
        index += 1;
      } else if (code >= 0xD800 && code <= 0xDFFF || isFrozenCombiningCodePoint(code)) throw Object.assign(new Error('Canonical payload contains an unsupported value.'), { code: 'SENSOR_EVENT_CANONICAL_INVALID' });
    }
    return value;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value;
  throw Object.assign(new Error('Canonical payload contains an unsupported value.'), { code: 'SENSOR_EVENT_CANONICAL_INVALID' });
}

function canonicalizeSensorPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw Object.assign(new Error('Canonical payload must be an object.'), { code: 'SENSOR_EVENT_CANONICAL_INVALID' });
  }
  const canonical = {};
  for (const key of KEYS) {
    const value = key === 'version' ? PAYLOAD_VERSION : (Object.hasOwn(payload, key) ? payload[key] : null);
    canonical[key] = scalar(value);
  }
  return JSON.stringify(canonical);
}

function hashSensorPayload(payload, cryptoImpl = crypto) {
  return cryptoImpl.createHash('sha256').update(canonicalizeSensorPayload(payload), 'utf8').digest('hex');
}

module.exports = { PAYLOAD_VERSION, canonicalizeSensorPayload, hashSensorPayload };
module.exports.COMBINING_RANGES = COMBINING_RANGES;
