'use strict';

const {
  ERROR_CODES,
  createDlaError
} = require('./errors');

const MIN_INT64 = -9223372036854775808n;
const MAX_INT64 = 9223372036854775807n;

const DECIMAL_REGEX = /^-?(0|[1-9][0-9]*)$/;
const HEX16_REGEX = /^[0-9a-f]{16}$/;
const BASE64_REGEX = /^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)?$/;

function hasLoneSurrogates(str) {
  if (typeof str !== 'string') return false;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) return true;
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isCanonicalBase64(str) {
  if (typeof str !== 'string') return false;
  if (str === '') return true;
  if (!BASE64_REGEX.test(str)) return false;
  const buf = Buffer.from(str, 'base64');
  return buf.toString('base64') === str;
}

function encodeInteger(value) {
  let bi;
  if (typeof value === 'bigint') {
    bi = value;
  } else if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw createDlaError(
        ERROR_CODES.DLA_CODEC_INVALID_VALUE,
        `Expected integer value, got non-integer number: ${value}`
      );
    }
    if (Object.is(value, -0)) {
      throw createDlaError(
        ERROR_CODES.DLA_CODEC_NON_CANONICAL,
        'Negative zero is not a valid canonical integer.'
      );
    }
    if (value < Number.MIN_SAFE_INTEGER || value > Number.MAX_SAFE_INTEGER) {
      throw createDlaError(
        ERROR_CODES.DLA_CODEC_OUT_OF_BOUNDS,
        `Number integer exceeds safe range: ${value}`
      );
    }
    bi = BigInt(value);
  } else if (typeof value === 'string') {
    if (!DECIMAL_REGEX.test(value) || value === '-0') {
      throw createDlaError(
        ERROR_CODES.DLA_CODEC_NON_CANONICAL,
        `Invalid canonical decimal integer string: ${value}`
      );
    }
    bi = BigInt(value);
  } else {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_INVALID_TYPE,
      `Expected integer (bigint/number/string), got ${typeof value}`
    );
  }

  if (bi < MIN_INT64 || bi > MAX_INT64) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_OUT_OF_BOUNDS,
      `Integer value out of 64-bit signed bounds: ${bi.toString(10)}`
    );
  }

  return ['I', bi.toString(10)];
}

function encodeReal(value) {
  if (typeof value !== 'number') {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_INVALID_TYPE,
      `Expected number for REAL, got ${typeof value}`
    );
  }
  if (!Number.isFinite(value)) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_OUT_OF_BOUNDS,
      `REAL value must be finite, got ${value}`
    );
  }
  const buf = Buffer.alloc(8);
  buf.writeDoubleBE(value, 0);
  return ['R', buf.toString('hex').toLowerCase()];
}

function encodeText(value) {
  let buf;
  if (typeof value === 'string') {
    if (hasLoneSurrogates(value)) {
      throw createDlaError(
        ERROR_CODES.DLA_CODEC_INVALID_VALUE,
        'TEXT contains unpaired surrogates.'
      );
    }
    buf = Buffer.from(value, 'utf8');
  } else if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    buf = Buffer.from(value);
    try {
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
    } catch (_err) {
      throw createDlaError(
        ERROR_CODES.DLA_CODEC_INVALID_VALUE,
        'TEXT bytes are not valid UTF-8.'
      );
    }
  } else {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_INVALID_TYPE,
      `Expected string or UTF-8 buffer for TEXT, got ${typeof value}`
    );
  }

  return ['T', buf.toString('base64')];
}

function encodeBlob(value) {
  if (!Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_INVALID_TYPE,
      `Expected Buffer or Uint8Array for BLOB, got ${typeof value}`
    );
  }
  const buf = Buffer.from(value);
  return ['B', buf.toString('base64')];
}

function encodeCell(value, type) {
  if (value === undefined) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_INVALID_VALUE,
      'Undefined is not allowed; pass explicit null.'
    );
  }
  if (value === null) {
    return ['N'];
  }

  const normalizedType = String(type || '').toUpperCase();
  if (normalizedType === 'INTEGER') {
    return encodeInteger(value);
  }
  if (normalizedType === 'REAL') {
    return encodeReal(value);
  }
  if (normalizedType === 'TEXT') {
    return encodeText(value);
  }
  if (normalizedType === 'BLOB') {
    return encodeBlob(value);
  }

  throw createDlaError(
    ERROR_CODES.DLA_CODEC_INVALID_TYPE,
    `Unsupported column type: ${type}`
  );
}

function decodeIntegerCell(cell, expectedType) {
  if (expectedType && expectedType !== 'INTEGER') {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_WRONG_CELL,
      `Expected type ${expectedType} but cell is INTEGER ('I')`
    );
  }
  if (cell.length !== 2 || typeof cell[1] !== 'string') {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_WRONG_CELL,
      'Invalid INTEGER cell shape'
    );
  }
  const str = cell[1];
  if (!DECIMAL_REGEX.test(str) || str === '-0') {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_NON_CANONICAL,
      `Non-canonical decimal integer string: ${str}`
    );
  }
  const bi = BigInt(str);
  if (bi < MIN_INT64 || bi > MAX_INT64) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_OUT_OF_BOUNDS,
      `Integer out of 64-bit signed bounds: ${str}`
    );
  }
  return bi;
}

function decodeRealCell(cell, expectedType) {
  if (expectedType && expectedType !== 'REAL') {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_WRONG_CELL,
      `Expected type ${expectedType} but cell is REAL ('R')`
    );
  }
  if (cell.length !== 2 || typeof cell[1] !== 'string') {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_WRONG_CELL,
      'Invalid REAL cell shape'
    );
  }
  const hex = cell[1];
  if (!HEX16_REGEX.test(hex)) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_NON_CANONICAL,
      `Invalid REAL binary64 hex: ${hex}`
    );
  }
  const buf = Buffer.from(hex, 'hex');
  const dbl = buf.readDoubleBE(0);
  if (!Number.isFinite(dbl)) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_OUT_OF_BOUNDS,
      `Decoded REAL is not finite: ${dbl}`
    );
  }
  return dbl;
}

function decodeTextCell(cell, expectedType) {
  if (expectedType && expectedType !== 'TEXT') {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_WRONG_CELL,
      `Expected type ${expectedType} but cell is TEXT ('T')`
    );
  }
  if (cell.length !== 2 || typeof cell[1] !== 'string') {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_WRONG_CELL,
      'Invalid TEXT cell shape'
    );
  }
  const b64 = cell[1];
  if (!isCanonicalBase64(b64)) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_NON_CANONICAL,
      `Non-canonical base64 in TEXT cell: ${b64}`
    );
  }
  const buf = Buffer.from(b64, 'base64');
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch (_err) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_INVALID_VALUE,
      'Invalid UTF-8 bytes in TEXT cell'
    );
  }
}

function decodeBlobCell(cell, expectedType) {
  if (expectedType && expectedType !== 'BLOB') {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_WRONG_CELL,
      `Expected type ${expectedType} but cell is BLOB ('B')`
    );
  }
  if (cell.length !== 2 || typeof cell[1] !== 'string') {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_WRONG_CELL,
      'Invalid BLOB cell shape'
    );
  }
  const b64 = cell[1];
  if (!isCanonicalBase64(b64)) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_NON_CANONICAL,
      `Non-canonical base64 in BLOB cell: ${b64}`
    );
  }
  return Buffer.from(b64, 'base64');
}

function decodeCell(cell, expectedType = null) {
  if (!Array.isArray(cell) || cell.length < 1) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_WRONG_CELL,
      'Cell must be a non-empty array'
    );
  }

  const marker = cell[0];
  if (marker === 'N') {
    if (cell.length !== 1) {
      throw createDlaError(
        ERROR_CODES.DLA_CODEC_WRONG_CELL,
        'NULL cell must have length 1'
      );
    }
    return null;
  }

  const normExpected = expectedType ? String(expectedType).toUpperCase() : null;

  if (marker === 'I') {
    return decodeIntegerCell(cell, normExpected);
  }
  if (marker === 'R') {
    return decodeRealCell(cell, normExpected);
  }
  if (marker === 'T') {
    return decodeTextCell(cell, normExpected);
  }
  if (marker === 'B') {
    return decodeBlobCell(cell, normExpected);
  }

  throw createDlaError(
    ERROR_CODES.DLA_CODEC_WRONG_CELL,
    `Unknown cell marker: ${marker}`
  );
}

function encodeRow(row, columnDefs) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_INVALID_VALUE,
      'Row must be a non-array object.'
    );
  }
  if (!Array.isArray(columnDefs)) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_INVALID_VALUE,
      'Column definitions must be an array.'
    );
  }

  const expectedNames = new Set(columnDefs.map(c => c.name));
  for (const key of Object.keys(row)) {
    if (!expectedNames.has(key)) {
      throw createDlaError(
        ERROR_CODES.DLA_CODEC_INVALID_VALUE,
        `Row contains unknown property: ${key}`
      );
    }
  }

  const cells = [];
  for (const col of columnDefs) {
    if (!Object.hasOwn(row, col.name)) {
      throw createDlaError(
        ERROR_CODES.DLA_CODEC_INVALID_VALUE,
        `Row is missing required property: ${col.name}`
      );
    }
    const val = row[col.name];
    if (val === null && col.notnull) {
      throw createDlaError(
        ERROR_CODES.DLA_CODEC_INVALID_VALUE,
        `Column ${col.name} cannot be null`
      );
    }
    cells.push(encodeCell(val, col.type));
  }
  return cells;
}

function decodeRow(cells, columnDefs) {
  if (!Array.isArray(cells)) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_WRONG_CELL,
      'Encoded row must be an array of cells'
    );
  }
  if (!Array.isArray(columnDefs)) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_INVALID_VALUE,
      'Column definitions must be an array'
    );
  }
  if (cells.length !== columnDefs.length) {
    throw createDlaError(
      ERROR_CODES.DLA_CODEC_WRONG_CELL,
      `Cell count mismatch: expected ${columnDefs.length}, got ${cells.length}`
    );
  }

  const result = {};
  for (let i = 0; i < columnDefs.length; i += 1) {
    const col = columnDefs[i];
    const decoded = decodeCell(cells[i], col.type);
    if (decoded === null && col.notnull) {
      throw createDlaError(
        ERROR_CODES.DLA_CODEC_INVALID_VALUE,
        `Column ${col.name} cannot be null`
      );
    }
    result[col.name] = decoded;
  }
  return result;
}

module.exports = {
  MIN_INT64,
  MAX_INT64,
  hasLoneSurrogates,
  isCanonicalBase64,
  encodeCell,
  decodeCell,
  encodeRow,
  decodeRow
};
