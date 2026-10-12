'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { privateDirectory, privateFile, assertStrictAncestors } = require('./pilot-file-security');
const { IntegrationContractError } = require('./contracts');

// Neutral transport namespace marker for the CONTROL media view when the real
// source has no media artifacts. The enrolled pilot cohort declares the media
// (T) writer BLOCKED and the pinned Restic 0.19.1 refuses to snapshot an empty
// source, so the control media namespace carries exactly one declared metadata
// object. It is listed in the control manifest media_payloads so readArtifactSet
// can verify it, but it is NEVER part of the resolved_inventory, the file
// publication chain, or any source-T object, so legacy foldFiles ignores it and
// the reconstructed roots/T stays empty.
const EMPTY_MEDIA_NAMESPACE_REL = 'namespace/empty-media.json';
const EMPTY_MEDIA_ROLE = 'empty-namespace-metadata';
const EMPTY_MEDIA_FORMAT = 'bw-c20-control-empty-media-namespace';

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createEmptyMediaNamespace({ mediaViewDir }) {
  if (!mediaViewDir || typeof mediaViewDir !== 'string') {
    throw new IntegrationContractError('MEDIA_VIEW_REQUIRED', 'mediaViewDir string required for empty media namespace');
  }
  const root = privateDirectory(mediaViewDir, true);
  const target = path.join(root, EMPTY_MEDIA_NAMESPACE_REL);
  assertStrictAncestors(target);
  if (fs.existsSync(target)) {
    const existing = privateFile(target, true);
    if (existing) {
      throw new IntegrationContractError('IMMUTABLE_FILE_EXISTS', `Empty media namespace marker already exists: ${target}`);
    }
  }
  privateDirectory(path.dirname(target), true);

  const bytes = Buffer.from(JSON.stringify({
    format: EMPTY_MEDIA_FORMAT,
    version: 1,
    role: EMPTY_MEDIA_ROLE
  }) + '\n', 'utf8');

  const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeSync(fd, bytes, 0, bytes.length, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  return {
    path: EMPTY_MEDIA_NAMESPACE_REL,
    size: bytes.length,
    sha256: sha256Hex(bytes),
    role: EMPTY_MEDIA_ROLE
  };
}

module.exports = {
  createEmptyMediaNamespace
};
