'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createExternalFixtureScratch } = require('./private-fixture-scratch');

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, '../..'));

function isOutsideRepository(candidate) {
  const relative = path.relative(REPO_ROOT, candidate);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function createPrivateFixtureRoot(label = 'fixture') {
  const prefix = `blue-whale-c09-${String(label).replace(/[^a-zA-Z0-9_-]/g, '-')}-`;
  return createExternalFixtureScratch(prefix, process.env.C09_TEST_ROOT);
}

function createPrivateDirectory(root, name) {
  const target = path.join(root, name);
  fs.mkdirSync(target, { mode: 0o700 });
  fs.chmodSync(target, 0o700);
  return target;
}

function removeOwnedFixture(root, { allConsumersClosed, preserve = false } = {}) {
  if (preserve || allConsumersClosed !== true) return false;
  const resolved = fs.realpathSync(root);
  if (!isOutsideRepository(resolved) || !path.basename(resolved).startsWith('blue-whale-c09-')) return false;
  fs.rmSync(resolved, { recursive: true });
  return true;
}

function destinationAttemptRecord({ attemptId, idempotencyKey, sourceJobId, sourceSha256, sourceBytes,
  sourceIdentity, sourceKind = 'plain', sourceSelection = null, destinationId = 'local-test',
  destinationLabel = 'Generated local destination', destinationKind = 'local', configRevision = 'a'.repeat(64),
  destinationIdentity = null, now = 1000 } = {}) {
  const immutable = [destinationId, configRevision, sourceJobId, sourceSha256, sourceBytes, sourceKind].join('\0');
  return {
    attemptId,
    idempotencyKey,
    requestFingerprint: crypto.createHash('sha256').update(immutable).digest('hex'),
    destinationId,
    destinationLabel,
    destinationKind,
    configRevision,
    sourceJobId,
    sourceSha256,
    sourceBytes,
    sourceFormatVersion: 2,
    sourceKind,
    sourceSelection,
    sourceIdentity: { ...sourceIdentity },
    destinationIdentity: destinationIdentity || { dev: 1, ino: 2, uid: process.getuid(), mode: 0o700, mountFingerprint: null },
    riskAcknowledged: true,
    riskCondition: 'different-filesystem-unverified',
    status: 'accepted',
    phase: 'accepted',
    resumePhase: 'accepted',
    sourceHold: true,
    createdAt: now,
    updatedAt: now,
    verifiedAt: null,
    tempIdentity: null,
    publishedIdentity: null,
    receiptIdentity: null,
    copiedBytes: 0,
    outputSha256: null,
    outputBytes: null,
    errorCode: null
  };
}

module.exports = { createPrivateFixtureRoot, createPrivateDirectory,
  removeOwnedFixture, destinationAttemptRecord };
