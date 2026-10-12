'use strict';

const crypto = require('crypto');
const { IntegrationContractError } = require('./contracts');

const LENGTH_APPEND_KIND = 'care_length_append';
const LENGTH_APPEND_OPERATION = 'append-eof-patch';
const LENGTH_APPEND_VERSION = 1;
const LENGTH_WORKFLOWS = Object.freeze(['length_record']);
const LENGTH_FILE_PATTERN = /^[a-zA-Z0-9_-]+\/care\/resident-lengths\.jsonl$/;
const LENGTH_OPERATION_FIELDS = Object.freeze([
  'kind', 'supersedesEof', 'completeBytes', 'eofBytes', 'eofHash'
]);
const LENGTH_RANGE_FIELDS = Object.freeze(['from', 'to', 'completedLfOffset', 'supersedesEof']);
const SHA256 = /^[0-9a-f]{64}$/;
const OFFSET = /^(0|[1-9]\d*)$/;
const isSha256 = value => typeof value === 'string' && SHA256.test(value);

function isLengthFilePath(value) {
  return typeof value === 'string' && LENGTH_FILE_PATTERN.test(value);
}

function validateLengthAppendIdentity(nativePub, key, normalized, prior) {
  if (!nativePub || nativePub.path !== normalized || nativePub.relativePath !== normalized ||
      !isLengthFilePath(normalized) || key !== `N:${normalized}` ||
      (prior !== null && prior !== undefined && (prior.root !== 'N' || prior.path !== normalized))) {
    invalid('LENGTH_APPEND_IDENTITY', 'Length append publication, normalized path, file key, and predecessor must name the same exact ledger');
  }
  return true;
}

function canonicalBase64(value, field) {
  if (typeof value !== 'string' ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new IntegrationContractError('LENGTH_APPEND_BASE64', `Length append ${field} is not canonical base64`);
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) {
    throw new IntegrationContractError('LENGTH_APPEND_BASE64', `Length append ${field} is not canonical base64`);
  }
  return bytes;
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function invalid(code, message) {
  throw new IntegrationContractError(code, message);
}

function validateLengthAppendPublication(pub) {
  if (!pub || typeof pub !== 'object' || Array.isArray(pub)) {
    invalid('LENGTH_APPEND_PUBLICATION', 'Length append publication object is required');
  }
  if (pub.version !== LENGTH_APPEND_VERSION || pub.kind !== LENGTH_APPEND_KIND || pub.root !== 'N' ||
      !isLengthFilePath(pub.path) || pub.path !== pub.relativePath || pub.tombstone !== false || pub.postimage !== null ||
      Object.prototype.hasOwnProperty.call(pub, 'seed') || Object.prototype.hasOwnProperty.call(pub, 'creation') ||
      Object.prototype.hasOwnProperty.call(pub, 'birth') || Object.prototype.hasOwnProperty.call(pub, 'birthCommitment')) {
    invalid('LENGTH_APPEND_SCOPE', 'Length append publication has an invalid version, scope, or replacement field');
  }

  if (typeof pub.sequence !== 'string' || !OFFSET.test(pub.sequence) || pub.sequence === '0' ||
      typeof pub.transactionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(pub.transactionId) ||
      !isSha256(pub.requestDigest) || !isSha256(pub.parentDigest) ||
      !isSha256(pub.digest) || !isSha256(pub.hash) ||
      typeof pub.sourceIncarnation !== 'string' || !pub.sourceIncarnation) {
    invalid('LENGTH_APPEND_ENVELOPE', 'Length append publication common envelope is invalid');
  }

  const range = pub.sourceRange;
  if (!range || typeof range !== 'object' || Array.isArray(range) ||
      Object.keys(range).length !== LENGTH_RANGE_FIELDS.length ||
      LENGTH_RANGE_FIELDS.some(field => !Object.prototype.hasOwnProperty.call(range, field)) ||
      !['from', 'to', 'completedLfOffset'].every(field => typeof range[field] === 'string' && OFFSET.test(range[field])) ||
      !Number.isSafeInteger(Number(range.from)) || !Number.isSafeInteger(Number(range.to)) ||
      !Number.isSafeInteger(Number(range.completedLfOffset)) || BigInt(range.from) >= BigInt(range.to) ||
      BigInt(range.completedLfOffset) > BigInt(range.to) ||
      (range.supersedesEof !== null && !isSha256(range.supersedesEof))) {
    invalid('LENGTH_APPEND_RANGE', 'Length append source range is invalid or not an exact safe offset');
  }

  const op = pub.projectedOperation;
  if (!op || typeof op !== 'object' || Array.isArray(op) ||
      Object.keys(op).length !== LENGTH_OPERATION_FIELDS.length ||
      LENGTH_OPERATION_FIELDS.some(field => !Object.prototype.hasOwnProperty.call(op, field)) ||
      op.kind !== LENGTH_APPEND_OPERATION ||
      (op.supersedesEof !== null && !isSha256(op.supersedesEof)) ||
      (op.eofHash !== null && !isSha256(op.eofHash)) ||
      op.supersedesEof !== range.supersedesEof) {
    invalid('LENGTH_APPEND_OPERATION', 'Length append projected operation has an invalid kind or field set');
  }

  const complete = canonicalBase64(op.completeBytes, 'completeBytes');
  const eof = canonicalBase64(op.eofBytes, 'eofBytes');
  const projected = canonicalBase64(pub.projectedBytes, 'projectedBytes');
  if ((complete.length && complete[complete.length - 1] !== 10) || eof.includes(10) ||
      (eof.length ? op.eofHash !== sha256(eof) : op.eofHash !== null) ||
      !Buffer.concat([complete, eof]).equals(projected) || pub.hash !== sha256(projected)) {
    invalid('LENGTH_APPEND_BYTES', 'Length append projection, LF/EOF identity, range, or hash is inconsistent');
  }
  return true;
}

module.exports = {
  LENGTH_APPEND_KIND,
  LENGTH_APPEND_OPERATION,
  LENGTH_APPEND_VERSION,
  LENGTH_WORKFLOWS,
  LENGTH_FILE_PATTERN,
  LENGTH_OPERATION_FIELDS,
  isLengthFilePath,
  validateLengthAppendIdentity,
  validateLengthAppendPublication
};
