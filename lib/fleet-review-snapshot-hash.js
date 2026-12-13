'use strict';

const nodeCrypto = require('crypto');

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

function computeFleetSnapshotHash(snapshot, crypto = nodeCrypto) {
  const fields = ['contract_version', 'calibration_version', 'timezone', 'degraded', 'window', 'buzz',
    'restored_mode', 'counts', 'items', 'reviewed_items', 'enclosures'];
  const data = Object.fromEntries(fields.map(key => [key, snapshot[key] ?? null]));
  const hashCrypto = crypto && typeof crypto.createHash === 'function' ? crypto : nodeCrypto;
  return hashCrypto.createHash('sha256').update(JSON.stringify(canonical(data))).digest('hex');
}

module.exports = { computeFleetSnapshotHash };
