'use strict';

const zlib = require('zlib');

const ARTIFACT_MAGIC_PREFIX = 'KEEPER_REPORT_ARTIFACT_';
const CODEC_VERSION_V1 = 'V1\n';
const ARTIFACT_HEADER_V1 = Buffer.from(`${ARTIFACT_MAGIC_PREFIX}${CODEC_VERSION_V1}`, 'utf8');

const DEFAULT_ENCODED_LIMIT = 32 * 1024 * 1024; // 32 MiB
const DEFAULT_DECODED_LIMIT = 512 * 1024 * 1024; // 512 MiB (measured ~267MiB for 365d 4-probe fixture with headroom)

/**
 * Note on synchronous API and resource characteristics:
 * The store preserves synchronous publish() and read() APIs to match existing repository caller
 * contracts and test expectations. Compression and decompression run synchronously with bounded
 * execution limits (32MiB encoded cap, 512MiB decoded ceiling). Synchronous CPU processing
 * momentarily occupies the Node.js event loop during serialization, compression, decompression,
 * and JSON parsing of large report snapshots. Generation pipelines yield to the event loop before
 * initiating publication.
 */

function codecError(code, cause) {
  return Object.assign(new Error(code), { code, cause });
}

function isReportArtifact(buffer) {
  return Buffer.isBuffer(buffer) &&
    buffer.length >= ARTIFACT_MAGIC_PREFIX.length &&
    buffer.subarray(0, ARTIFACT_MAGIC_PREFIX.length).equals(Buffer.from(ARTIFACT_MAGIC_PREFIX, 'utf8'));
}

function assertPositiveSafeInteger(value, name, errorCode) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
    throw codecError(errorCode, new Error(`${name} must be a positive safe integer`));
  }
}

function encodeReportArtifact(record, options = {}) {
  assertPositiveSafeInteger(options.maxEncodedBytes, 'maxEncodedBytes', 'REPORT_SAVE_FAILED');
  assertPositiveSafeInteger(options.maxDecodedBytes, 'maxDecodedBytes', 'REPORT_SAVE_FAILED');

  let jsonText;
  try {
    jsonText = JSON.stringify(record);
    if (typeof jsonText !== 'string') {
      throw new Error('Serialization produced non-string output');
    }
  } catch (err) {
    throw codecError('REPORT_SAVE_FAILED', err);
  }

  const jsonBuffer = Buffer.from(jsonText, 'utf8');
  return encodeReportJsonBytes(jsonBuffer, options);
}

function encodeReportJsonBytes(jsonBuffer, options = {}) {
  assertPositiveSafeInteger(options.maxEncodedBytes, 'maxEncodedBytes', 'REPORT_SAVE_FAILED');
  assertPositiveSafeInteger(options.maxDecodedBytes, 'maxDecodedBytes', 'REPORT_SAVE_FAILED');
  const maxEncodedBytes = options.maxEncodedBytes ?? DEFAULT_ENCODED_LIMIT;
  const maxDecodedBytes = options.maxDecodedBytes ?? DEFAULT_DECODED_LIMIT;
  if (!Buffer.isBuffer(jsonBuffer)) throw codecError('REPORT_SAVE_FAILED', new Error('Complete JSON bytes are required.'));
  if (jsonBuffer.length > maxDecodedBytes) {
    throw codecError('REPORT_SAVE_TOO_LARGE', new Error('Report decoded size exceeds maximum decoded ceiling'));
  }

  let compressed;
  try {
    compressed = zlib.gzipSync(jsonBuffer);
  } catch (err) {
    throw codecError('REPORT_SAVE_FAILED', err);
  }

  const totalLength = ARTIFACT_HEADER_V1.length + compressed.length;
  if (totalLength > maxEncodedBytes) {
    throw codecError('REPORT_SAVE_TOO_LARGE', new Error('Report compressed artifact exceeds maximum encoded limit'));
  }

  return Buffer.concat([ARTIFACT_HEADER_V1, compressed], totalLength);
}

function decodeReportArtifact(buffer, options = {}) {
  if (!Buffer.isBuffer(buffer)) {
    throw codecError('REPORT_LATEST_CORRUPT', new Error('Input must be a Buffer'));
  }

  assertPositiveSafeInteger(options.maxEncodedBytes, 'maxEncodedBytes', 'REPORT_LATEST_CORRUPT');
  assertPositiveSafeInteger(options.maxDecodedBytes, 'maxDecodedBytes', 'REPORT_LATEST_CORRUPT');

  const maxEncodedBytes = options.maxEncodedBytes ?? DEFAULT_ENCODED_LIMIT;
  const maxDecodedBytes = options.maxDecodedBytes ?? DEFAULT_DECODED_LIMIT;

  if (buffer.length > maxEncodedBytes) {
    throw codecError('REPORT_LATEST_TOO_LARGE', new Error('Artifact exceeds encoded limit'));
  }

  if (isReportArtifact(buffer)) {
    if (buffer.length < ARTIFACT_HEADER_V1.length ||
        !buffer.subarray(0, ARTIFACT_HEADER_V1.length).equals(ARTIFACT_HEADER_V1)) {
      throw codecError('REPORT_LATEST_CORRUPT', new Error('Unsupported or truncated artifact header'));
    }

    const payload = buffer.subarray(ARTIFACT_HEADER_V1.length);
    let decompressed;
    try {
      decompressed = zlib.gunzipSync(payload, { maxOutputLength: maxDecodedBytes });
    } catch (err) {
      throw codecError('REPORT_LATEST_CORRUPT', err);
    }

    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(decompressed);
    } catch (err) {
      throw codecError('REPORT_LATEST_CORRUPT', err);
    }

    try {
      return JSON.parse(text);
    } catch (err) {
      throw codecError('REPORT_LATEST_CORRUPT', err);
    }
  }

  // Legacy plain JSON artifact fallback: enforces decoded limit, decodes UTF-8 fatally, parses JSON, never writes on read
  if (buffer.length > maxDecodedBytes) {
    throw codecError('REPORT_LATEST_CORRUPT', new Error('Legacy artifact exceeds decoded limit'));
  }

  let legacyText;
  try {
    legacyText = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch (err) {
    throw codecError('REPORT_LATEST_CORRUPT', err);
  }

  try {
    return JSON.parse(legacyText);
  } catch (err) {
    throw codecError('REPORT_LATEST_CORRUPT', err);
  }
}

module.exports = {
  encodeReportArtifact,
  encodeReportJsonBytes,
  decodeReportArtifact,
  isReportArtifact,
  ARTIFACT_HEADER_V1,
  DEFAULT_ENCODED_LIMIT,
  DEFAULT_DECODED_LIMIT
};
