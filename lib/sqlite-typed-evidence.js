'use strict';

const crypto = require('crypto');

function updateFramedHash(hash, marker, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(bytes.length));
  hash.update(marker);
  hash.update(length);
  hash.update(bytes);
}

function typedSqliteValue(value) {
  if (value === null || value === undefined) return ['N', Buffer.alloc(0)];
  if (typeof value === 'bigint') return ['I', value.toString()];
  if (typeof value === 'number') { const bytes = Buffer.alloc(8); bytes.writeDoubleBE(value); return ['R', bytes]; }
  if (typeof value === 'string') return ['T', value];
  if (Buffer.isBuffer(value)) return ['B', value];
  throw new TypeError('Unsupported SQLite value in typed evidence.');
}

function updateTypedRow(hash, row) {
  for (const key of Object.keys(row).sort()) {
    const [marker, bytes] = typedSqliteValue(row[key]);
    updateFramedHash(hash, 'K', key);
    updateFramedHash(hash, marker, bytes);
  }
  hash.update('\n');
}

function rowsEvidence(rows) {
  const hash = crypto.createHash('sha256');
  let count = 0;
  for (const row of rows) { count += 1; updateTypedRow(hash, row); }
  return { count, root: hash.digest('hex') };
}

module.exports = { rowsEvidence, typedSqliteValue, updateFramedHash, updateTypedRow };
