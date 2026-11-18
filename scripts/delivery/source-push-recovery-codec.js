'use strict';

const crypto = require('crypto');
const { canonicalJsonString } = require('./admin-store');

function assertCanonicalValue(value, ancestors = new Set(), depth = 0) {
  if (depth > 64) throw new Error('Invalid recovery encoding.');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return;
  if (!value || typeof value !== 'object' || ancestors.has(value) ||
      (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)) {
    throw new Error('Invalid recovery encoding.');
  }
  ancestors.add(value);
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    assertCanonicalValue(child, ancestors, depth + 1);
  }
  ancestors.delete(value);
}

function canonicalBytes(value) {
  assertCanonicalValue(value);
  return Buffer.from(canonicalJsonString(value), 'utf8');
}

function domainHash(domain, value) {
  if (typeof domain !== 'string' || domain.length > 128 ||
      !/^source-push-recovery-(?:[a-z-]+-v1|(?:plan|intent)-v2)$/.test(domain)) throw new Error('Invalid recovery hash domain.');
  return crypto.createHash('sha256').update(`${domain}\0`, 'utf8').update(canonicalBytes(value)).digest('hex');
}

module.exports = { canonicalBytes, domainHash };
