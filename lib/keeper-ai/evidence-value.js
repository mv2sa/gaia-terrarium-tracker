'use strict';

const { redactText } = require('./redaction');

const NOTE_KEYS = /(?:^|_)(?:notes?|comments?|instructions?|care_sheet|descriptions?|observations?|summary)(?:$|_)/;
const PRIVATE_KEYS = /(?:^|_)(?:passwords?|secrets?|tokens?|api_keys?|auth|author|actor|user|authorization|cookies?|session_ids?|user_ids?|actor_ids?|author_ids?|account_ids?|created_by|photos?|images?|frames?|thumbnails?|files?|filenames?|paths?|directories|urls?|uris?|endpoints?|hostnames?|ip_addresses?)(?:$|_)/;
const keyName = key => key.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase();

function evidenceError(code) {
  return Object.assign(new Error(code), { code, status: 413 });
}

// Copy, scrub and bound before freezing. Never freeze or retain a source reference.
function copyEvidenceValue(value, { includeNotes = false, maxBytes = 100000, arrayLimit = 50, onOmit = () => {} } = {}) {
  let used = 0;
  const ancestors = new WeakSet();
  function spend(bytes) {
    used += bytes;
    if (used > maxBytes) throw evidenceError('PROJECTION_TOO_LARGE');
  }
  function copy(input, depth, route) {
    if (depth > 24) throw evidenceError('PROJECTION_TOO_DEEP');
    if (input === null || input === undefined) { spend(4); return null; }
    if (typeof input === 'string') {
      if (input.length > maxBytes) throw evidenceError('PROJECTION_TOO_LARGE');
      const clean = redactText(input);
      spend(Buffer.byteLength(JSON.stringify(clean)));
      return clean;
    }
    if (typeof input === 'number') {
      if (!Number.isFinite(input)) throw evidenceError('PROJECTION_INVALID_VALUE');
      spend(String(input).length);
      return input;
    }
    if (typeof input === 'boolean') { spend(5); return input; }
    if (typeof input !== 'object' || ancestors.has(input)) throw evidenceError('PROJECTION_INVALID_VALUE');
    ancestors.add(input);
    try {
      spend(2);
      if (Array.isArray(input)) {
        if (input.length > arrayLimit) {
          let from = null, to = null;
          for (let i = arrayLimit; i < input.length; i++) {
            const item = input[i];
            const date = typeof item === 'string' ? item : item?.date || item?.timestamp || item?.start_at;
            if (typeof date !== 'string') continue;
            if (from === null || date < from) from = date;
            if (to === null || date > to) to = date;
          }
          onOmit({ path: route, count: input.length - arrayLimit, from, to });
        }
        return Object.freeze(input.slice(0, arrayLimit).map((item, index) => copy(item, depth + 1, `${route}[${index}]`)));
      }
      const output = {};
      const keys = Object.keys(input);
      if (keys.length > 256) throw evidenceError('PROJECTION_TOO_LARGE');
      for (const key of keys) {
        const normalized = keyName(key);
        if (PRIVATE_KEYS.test(normalized) || ['__proto__', 'constructor', 'prototype'].includes(normalized)) continue;
        const note = NOTE_KEYS.test(normalized) && !['notes_included', 'note_count', 'notes_count'].includes(normalized);
        if (note && !includeNotes) {
          onOmit({ path: route ? `${route}.${key}` : key, count: 1, from: null, to: null, reason: 'freeform_excluded' });
          continue;
        }
        const cleanKey = redactText(key);
        spend(Buffer.byteLength(JSON.stringify(cleanKey)) + 2);
        const copied = copy(input[key], depth + 1, route ? `${route}.${cleanKey}` : cleanKey);
        output[cleanKey] = note ? Object.freeze({ untrusted: true, text: copied }) : copied;
      }
      return Object.freeze(output);
    } finally {
      ancestors.delete(input);
    }
  }
  const copied = copy(value, 0, '');
  if (Buffer.byteLength(JSON.stringify(copied)) > maxBytes) throw evidenceError('PROJECTION_TOO_LARGE');
  return copied;
}

module.exports = { copyEvidenceValue, PRIVATE_KEYS, NOTE_KEYS, keyName };
