'use strict';

const fs = require('fs');
const path = require('path');
const { parseTree, getNodeValue } = require('jsonc-parser');
const { assertNoSymlinkAncestors, normalizeAndAssertPath, assertPathContained } = require('./file-path-security');
const { assertRegularFileAndPermissions, assertDirectoryPermissions, assertNotSecretPath } = require('./file-admission');
const { canonicalJson, sha256Hex, validateCaptureManifest, validateSealWire } = require('./contracts');

function parseStrict(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const errors = [];
  const tree = parseTree(text, errors, { disallowComments: true, allowTrailingComma: false });
  if (!tree || errors.length) throw new Error('Invalid strict artifact JSON');
  const visit = node => {
    if (node.type === 'object') {
      const seen = new Set();
      for (const property of node.children || []) {
        const name = property.children[0].value;
        if (seen.has(name) || ['__proto__', 'prototype', 'constructor'].includes(name)) throw new Error('Duplicate or unsafe artifact JSON key');
        seen.add(name);
      }
    }
    for (const child of node.children || []) visit(child);
  };
  visit(tree);
  return getNodeValue(tree);
}

function readPrivate(root, relative, maxBytes = 52428800) {
  const safe = normalizeAndAssertPath(relative);
  const file = path.join(root, safe);
  assertPathContained(root, file); assertNoSymlinkAncestors(file); assertRegularFileAndPermissions(file);
  if (fs.statSync(file).size > maxBytes) throw new Error('Artifact exceeds declared byte quota');
  return fs.readFileSync(file);
}

function readArtifactSet({ publicationRecord, restoredAppArtifacts, restoredMediaArtifacts, limits = {} }) {
  const app = path.resolve(restoredAppArtifacts), media = path.resolve(restoredMediaArtifacts);
  assertNoSymlinkAncestors(app); assertNoSymlinkAncestors(media);
  assertDirectoryPermissions(app); assertDirectoryPermissions(media);
  const cut = `cuts/${publicationRecord.seal_sha256}`;
  const seal = parseStrict(readPrivate(app, `${cut}/seal.json`));
  const manifest = parseStrict(readPrivate(app, `${cut}/manifest.json`));
  validateSealWire(seal); validateCaptureManifest(manifest);
  if (seal.sha256 !== publicationRecord.seal_sha256 || manifest.sha256 !== publicationRecord.descriptor_sha256 ||
      manifest.seal_sha256 !== seal.sha256 || canonicalJson(seal.authority) !== canonicalJson(publicationRecord.authority) ||
      canonicalJson(seal.files) !== canonicalJson(publicationRecord.files) || manifest.parent_publication_sha256 !== seal.parent_publication_sha256 ||
      seal.dependency_index_sha256 !== publicationRecord.closure_sha256) throw new Error('Restored descriptor, source cursors or closure differs from publication');
  if (canonicalJson(manifest.authority) !== canonicalJson(seal.authority) || canonicalJson(manifest.files) !== canonicalJson(seal.files) ||
      sha256Hex(canonicalJson({ inventory: seal.resolved_inventory, dependencyIndex: seal.dependency_index })) !== seal.dependency_index_sha256) {
    throw new Error('Manifest or dependency commitment does not belong to the sealed cut');
  }
  const maxEntries = limits.maxEntries ?? 5000, maxChunk = limits.maxChunkBytes ?? 52428800, maxBytes = limits.maxAggregateBytes ?? 536870912;
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0 || maxEntries > 5000 || !Number.isSafeInteger(maxChunk) || maxChunk <= 0 || maxChunk > 52428800 ||
      !Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > 536870912) throw new Error('Unsupported artifact quota');
  const buffers = new Map();
  const metadataPaths = new Set(['seal.json', 'capture-manifest.json']);
  for (const shard of manifest.db_shards) {
    if (!/^transactions\/[0-9a-f]{64}\.jsonl$/.test(shard.path)) throw new Error('Unsupported immutable transaction shard namespace');
    const hash = path.basename(shard.path, '.jsonl');
    metadataPaths.add(`cuts/${hash}/seal.json`);
    metadataPaths.add(`cuts/${hash}/manifest.json`);
  }
  let entryCount = 0;
  for (const [root, objects, namespace] of [[app, manifest.app_payloads, 'app'], [media, manifest.media_payloads, 'media']]) {
    const allowed = new Set(objects.map(object => object.path));
    if (namespace === 'app') for (const file of metadataPaths) allowed.add(file);
    const walk = directory => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (++entryCount > maxEntries) throw new Error('Artifact entry quota exceeded');
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) { assertDirectoryPermissions(file); walk(file); }
        else {
          assertRegularFileAndPermissions(file);
          if (!allowed.has(path.relative(root, file).split(path.sep).join('/'))) throw new Error('Unexpected, unsafe or unmanifested restored artifact');
        }
      }
    };
    walk(root);
  }
  let bytes = 0;
  for (const [root, objects, namespace] of [[app, manifest.app_payloads, 'app'], [media, manifest.media_payloads, 'media']]) {
    for (const object of objects) {
      if (buffers.size + 3 > maxEntries) throw new Error('Artifact entry quota exceeded');
      const key = `${namespace}:${object.path}`;
      if (buffers.has(key)) throw new Error('Duplicate artifact object');
      assertNotSecretPath(object.path);
      const content = readPrivate(root, object.path, maxChunk);
      bytes += content.length;
      if (bytes > maxBytes || content.length !== object.size || sha256Hex(content) !== object.sha256) throw new Error('Artifact payload missing, corrupt or over quota');
      buffers.set(key, content);
    }
  }
  return { seal, manifest, buffers, bytes, get(namespace, relative) {
    const bytes = buffers.get(`${namespace}:${relative}`);
    if (!bytes) throw new Error('Required artifact is absent from the declared inventory');
    return bytes;
  } };
}

function readShardChain({ shards, artifacts, through, kind }) {
  if (!Array.isArray(shards) || !shards.length) throw new Error('Missing declared witness shards');
  const rows = [];
  let previous = { ...through, sequence: '0', digest: '0'.repeat(64) };
  for (const shard of shards) {
    if (canonicalJson(shard.after) !== canonicalJson(previous)) throw new Error('Witness shard basis is gapped or conflicting');
    const bytes = artifacts.get('app', shard.path);
    if (bytes.length && bytes.at(-1) !== 10) throw new Error('Torn witness shard');
    const lines = bytes.length ? new TextDecoder('utf-8', { fatal: true }).decode(bytes).slice(0, -1).split('\n') : [];
    for (const line of lines) {
      if (!line) throw new Error('Blank witness line is not valid evidence');
      const row = parseStrict(Buffer.from(line));
      const { digest, ...body } = row;
      if (row.sequence !== String(BigInt(previous.sequence) + 1n) || row.parentDigest !== previous.digest || digest !== sha256Hex(canonicalJson(body))) throw new Error('Witness gap, replay or digest conflict');
      if (kind === 'db' && (row.incarnation !== through.incarnation || row.schemaDigest !== through.schemaDigest || row.specDigest !== through.specDigest)) throw new Error('Witness source epoch differs');
      previous = { ...through, sequence: row.sequence, digest };
      rows.push(row);
    }
    if (canonicalJson(shard.through) !== canonicalJson(previous)) throw new Error('Witness shard terminal commitment differs');
  }
  if (canonicalJson(previous) !== canonicalJson(through)) throw new Error('Witness terminal cursor is incomplete');
  return rows;
}

module.exports = { parseStrict, readPrivate, readArtifactSet, readShardChain };
