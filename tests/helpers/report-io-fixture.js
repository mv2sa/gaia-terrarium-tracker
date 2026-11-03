'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { ARTIFACT_HEADER_V1 } = require('../../lib/report-artifact-codec');

function createTempDir(prefix = 'async-io-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
}

function createValidArtifact(payload = '{"hello":"world"}') {
  return Buffer.concat([ARTIFACT_HEADER_V1, Buffer.from(payload, 'utf8')]);
}

function setupSpool(tempDir, options = {}) {
  const notesDir = path.join(tempDir, 'notes');
  const spoolDir = path.join(tempDir, 'spool');
  if (!fs.existsSync(notesDir)) fs.mkdirSync(notesDir, { mode: 0o700, recursive: true });
  if (!fs.existsSync(spoolDir)) fs.mkdirSync(spoolDir, { mode: 0o700, recursive: true });

  const artifactContent = options.artifactContent || createValidArtifact();
  const artifactSha256 = crypto.createHash('sha256').update(artifactContent).digest('hex');
  const artifactPath = path.join(spoolDir, 'artifact.bin');
  fs.writeFileSync(artifactPath, artifactContent, { mode: 0o600 });
  fs.chmodSync(artifactPath, 0o600);

  const wireContent = Buffer.from(
    options.wireContent || JSON.stringify({ contract_version: 'keeper-report-latest-v1', status: 'saved', report: { id: 'rep-123' } }),
    'utf8'
  );
  const wireSha256 = crypto.createHash('sha256').update(wireContent).digest('hex');
  const wirePath = path.join(spoolDir, 'wire.json');
  fs.writeFileSync(wirePath, wireContent, { mode: 0o600 });
  fs.chmodSync(wirePath, 0o600);

  const manifest = {
    scopeId: options.scopeId || 'enc-1',
    reportId: options.reportId || 'rep-123',
    savedAt: options.savedAt || '2026-11-01T12:00:00.000Z',
    codec: 'keeper-report-v1',
    version: '1',
    artifact: {
      name: 'artifact.bin',
      size: artifactContent.length,
      sha256: artifactSha256
    },
    wire: {
      name: 'wire.json',
      size: wireContent.length,
      sha256: wireSha256
    }
  };

  return { notesDir, spoolDir, artifactContent, artifactSha256, wireContent, wireSha256, manifest };
}

module.exports = {
  createTempDir,
  cleanupTempDir,
  createValidArtifact,
  setupSpool
};
