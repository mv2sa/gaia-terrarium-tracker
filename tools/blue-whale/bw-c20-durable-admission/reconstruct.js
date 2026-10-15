'use strict';

const fs = require('fs');
const path = require('path');
const { INCLUDED_TABLES, getCanonicalSpecDataSha256 } = require('../../../lib/sensor-authority-dla/source-spec');
const { validatePublicationWire, sha256Hex, canonicalJson } = require('./contracts');
const { readArtifactSet, readShardChain } = require('./core-artifacts');
const { foldTables } = require('./core-table-fold');
const { foldFiles } = require('./core-file-fold');
const { assertNoSymlinkAncestors, assertPathContained } = require('./file-path-security');
const { assertDirectoryPermissions } = require('./file-admission');

function reconstructFromArtifactsCore({ publicationRecord, restoredAppArtifacts, restoredMediaArtifacts,
  freshTarget, limits = {} }, weightPreferenceEnabled) {
  validatePublicationWire(publicationRecord);
  if (publicationRecord.authority.specDigest !== getCanonicalSpecDataSha256()) throw new Error('Unsupported source specification epoch');
  if (!path.isAbsolute(freshTarget || '')) throw new Error('Absolute fresh target is required');
  assertNoSymlinkAncestors(freshTarget);
  if (fs.existsSync(freshTarget)) {
    assertDirectoryPermissions(freshTarget);
    if (fs.readdirSync(freshTarget).length) throw new Error('Fresh target must be empty');
  }
  const artifacts = readArtifactSet({ publicationRecord, restoredAppArtifacts, restoredMediaArtifacts, limits });
  const transactions = readShardChain({ shards: artifacts.manifest.db_shards, artifacts, through: publicationRecord.authority, kind: 'db' });
  const publications = readShardChain({ shards: artifacts.manifest.file_shards, artifacts, through: publicationRecord.files, kind: 'files' });
  const tables = foldTables({ artifacts, transactions });
  const files = foldFiles({ artifacts, publications, allowWeightPreference: weightPreferenceEnabled });
  const expected = artifacts.seal.resolved_inventory;
  if (!Array.isArray(expected)) throw new Error('Sealed complete inventory is missing');
  const wanted = expected.filter(entry => entry.root !== 'A');
  if (wanted.length !== files.size) throw new Error('Reconstructed category inventory is partial or unexpected');
  for (const entry of wanted) {
    const file = files.get(`${entry.root}:${entry.entity}`);
    if (!file || file.version !== entry.version || (entry.root === 'T' && file.media.ownerTerrarium !== entry.owner_terrarium)) throw new Error('Reconstructed source version or ownership differs from the sealed cut');
  }
  const maxBytes = limits.maxAggregateBytes ?? 536870912;
  const maxChunk = limits.maxChunkBytes ?? 52428800;
  const outputBytes = [...tables.values(), ...[...files.values()].map(file => file.bytes)].reduce((sum, bytes) => sum + bytes.length, 0);
  if (outputBytes > maxBytes || [...tables.values(), ...[...files.values()].map(file => file.bytes)].some(bytes => bytes.length > maxChunk)) throw new Error('Reconstructed output exceeds unchanged quotas');
  // Validate every input before making any target visible.
  fs.mkdirSync(freshTarget, { recursive: true, mode: 0o700 });
  const inventory = [];
  const put = (relative, bytes, media = null) => {
    const target = path.join(freshTarget, relative);
    assertPathContained(freshTarget, target);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
    if (media) fs.utimesSync(target, media.mtimeMs / 1000, media.mtimeMs / 1000);
    inventory.push({ path: relative, size: bytes.length, sha256: sha256Hex(bytes), ...(media ? { mtimeMs: media.mtimeMs, owner: media.ownerTerrarium } : {}) });
  };
  for (const table of INCLUDED_TABLES) put(`sensor-authority/${table}.jsonl`, tables.get(table));
  for (const file of files.values()) put(`roots/${file.root}/${file.path}`, file.bytes, file.root === 'T' ? file.media : null);
  inventory.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  return { tablesReconstructed: tables.size, filesReconstructed: files.size, authoritySequence: publicationRecord.authority.sequence,
    fileSequence: publicationRecord.files.sequence, inventory, bytesWritten: outputBytes,
    verificationDigest: sha256Hex(canonicalJson(inventory)), freshTarget };
}

function reconstructFromArtifacts(options) {
  return reconstructFromArtifactsCore(options, false);
}

function reconstructWeightPreferenceFromArtifacts(options) {
  return reconstructFromArtifactsCore(options, true);
}

module.exports = { reconstructFromArtifacts, reconstructWeightPreferenceFromArtifacts };
