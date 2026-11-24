'use strict';

const path = require('path');
const crypto = require('crypto');
const { readPrivateRegularFile } = require('./admin-store-private');

const ID = /^[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
const fail = () => { throw new Error('Legacy source-history expiry unavailable.'); };

function exact(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}

function buildLegacyExpiryIntent(fields) {
  const keys = ['requestId', 'batchIntentDigest', 'archiveIntentDigest', 'archiveCompletionDigest',
    'archiveCommittedDigest', 'manifestDigest', 'expiresAtMs', 'decisionAtMs', 'journalFingerprint', 'epoch'];
  if (!exact(fields, keys) || !ID.test(fields.requestId) ||
      ![fields.batchIntentDigest, fields.archiveIntentDigest, fields.archiveCompletionDigest,
        fields.archiveCommittedDigest, fields.manifestDigest, fields.journalFingerprint, fields.epoch]
        .every(value => typeof value === 'string' && HASH.test(value)) ||
      !Number.isSafeInteger(fields.expiresAtMs) || fields.expiresAtMs < 0 ||
      !Number.isSafeInteger(fields.decisionAtMs) || fields.decisionAtMs < fields.expiresAtMs) fail();
  return Object.freeze({ version: 2, action: 'expire', requestId: fields.requestId, operationId: null,
    scopeId: '0'.repeat(64), generation: 0, ...fields });
}

function canonicalLegacyExpiryIntent(intent) {
  const keys = ['version', 'action', 'requestId', 'operationId', 'scopeId', 'generation',
    'batchIntentDigest', 'archiveIntentDigest', 'archiveCompletionDigest', 'archiveCommittedDigest',
    'manifestDigest', 'expiresAtMs', 'decisionAtMs', 'journalFingerprint', 'epoch'];
  if (!exact(intent, keys) || intent.version !== 2 || intent.action !== 'expire' ||
      intent.operationId !== null || intent.scopeId !== '0'.repeat(64) || intent.generation !== 0) fail();
  const fields = Object.fromEntries(Object.entries(intent).filter(([key]) => ![
    'version', 'action', 'operationId', 'scopeId', 'generation'
  ].includes(key)));
  const rebuilt = buildLegacyExpiryIntent(fields);
  if (JSON.stringify(rebuilt) !== JSON.stringify(intent)) fail();
  return rebuilt;
}

function readVerifiedArchiveCommit(root, batchIntentDigest, options = {}) {
  if (typeof batchIntentDigest !== 'string' || !HASH.test(batchIntentDigest)) fail();
  const directory = path.join(root, 'batches', batchIntentDigest);
  const read = name => readPrivateRegularFile(path.join(directory, name), {
    fsImpl: options.fsImpl, maxBytes: 4096, inodeMap: options.inodeMap
  });
  const committed = read('archive-committed.json');
  const receipt = read('archive-committed.sha256.json');
  let value, receiptValue;
  try {
    value = JSON.parse(committed.text);
    receiptValue = JSON.parse(receipt.text);
  } catch (_) { fail(); }
  const digest = crypto.createHash('sha256').update(committed.bytes).digest('hex');
  if (committed.text !== JSON.stringify(value) || receipt.text !== JSON.stringify(receiptValue) ||
      !exact(receiptValue, ['version', 'action', 'batchIntentDigest', 'committedDigest']) ||
      receiptValue.version !== 1 || receiptValue.action !== 'archive-committed-digest' ||
      receiptValue.batchIntentDigest !== batchIntentDigest || receiptValue.committedDigest !== digest ||
      !exact(value, ['version', 'action', 'intentDigest', 'completionDigest', 'epoch',
        'committedAtMs', 'checkpointDigest', 'checkpoint']) ||
      value.version !== 1 || value.action !== 'archive-committed' ||
      value.intentDigest !== batchIntentDigest || !HASH.test(value.completionDigest) ||
      !HASH.test(value.epoch) || !Number.isSafeInteger(value.committedAtMs) || value.committedAtMs < 0 ||
      !HASH.test(value.checkpointDigest)) fail();
  return { value, digest, bytes: committed.bytes, receipt: receiptValue };
}

module.exports = { buildLegacyExpiryIntent, canonicalLegacyExpiryIntent, readVerifiedArchiveCommit };
