'use strict';

const crypto = require('crypto');
const { canonicalBytes } = require('./sensor-logical-series-canonical');

const CONTRACT_VERSION = 'sensor-logical-authority-export-coordinator-v1';
const EXPORT_OWNER = 'v10-logical-authority-export';
const EXPORT_TYPE = 'import';
const EXPORT_SCOPE = 'all';
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function exportCanonicalError(message, code = 'SENSOR_LOGICAL_EXPORT_INVALID', status = 400) {
  return Object.assign(new Error(message), { code, status, statusCode: status, retryable: false });
}

function normalizeUuid(value, name = 'operation_id') {
  if (typeof value !== 'string' || !UUID4.test(value)) {
    throw exportCanonicalError(`${name} must be lowercase UUID v4.`);
  }
  return value;
}

function canonicalExportRecoveryMetadata(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw exportCanonicalError('Export recovery metadata must be a JSON object.');
  }
  const actualKeys = Object.keys(input);
  const expectedKeys = ['contract_version', 'operation_id', 'job_id'];
  if (actualKeys.length !== expectedKeys.length || expectedKeys.some(k => !Object.hasOwn(input, k))) {
    throw exportCanonicalError('Export recovery metadata has unexpected keys.');
  }
  if (input.contract_version !== CONTRACT_VERSION) {
    throw exportCanonicalError(`contract_version must be ${CONTRACT_VERSION}.`);
  }
  const operationId = normalizeUuid(input.operation_id, 'operation_id');
  const jobId = normalizeUuid(input.job_id, 'job_id');
  const value = {
    contract_version: CONTRACT_VERSION,
    operation_id: operationId,
    job_id: jobId
  };
  const raw = canonicalBytes(value);
  const text = raw.toString('utf8');
  const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
  return { value, bytes: raw, text, sha256 };
}

function parseCanonicalExportRecoveryMetadata(raw) {
  if (raw === null || raw === undefined) {
    throw exportCanonicalError('Export recovery metadata is required.');
  }
  let text;
  if (Buffer.isBuffer(raw)) {
    text = raw.toString('utf8');
  } else if (typeof raw === 'string') {
    text = raw;
  } else {
    throw exportCanonicalError('Export recovery metadata must be a string or Buffer.');
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    throw exportCanonicalError('Export recovery metadata is not valid JSON.');
  }

  const canonical = canonicalExportRecoveryMetadata(parsed);
  if (canonical.text !== text) {
    throw exportCanonicalError('Export recovery metadata is not canonical JSON.');
  }
  return canonical;
}

module.exports = {
  CONTRACT_VERSION,
  EXPORT_OWNER,
  EXPORT_TYPE,
  EXPORT_SCOPE,
  normalizeUuid,
  canonicalExportRecoveryMetadata,
  parseCanonicalExportRecoveryMetadata
};
