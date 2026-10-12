'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomicDurable } = require('../../../lib/atomic-write');
const { getSourceProjectDescriptors, INCLUDED_TABLES, readSourceRows } = require('../../../lib/sensor-authority-dla/source-spec');
const { encodeRow } = require('../../../lib/sensor-authority-dla/codec');
const { assertNoSymlinkAncestors } = require('./file-path-security');
const { assertDirectoryPermissions, assertRegularFileAndPermissions } = require('./file-admission');
const { FORMAT_MANIFEST, ZERO_DIGEST, canonicalJson, sha256Hex, validateSealWire } = require('./contracts');

function captureStable({ seal, parentCaptureState = null, dbRecorder, filePublisher, stagingRoot, rawDb = null, accounting = null }) {
  validateSealWire(seal);
  if (!path.isAbsolute(stagingRoot || '')) throw new Error('Absolute owned staging root required');
  const base = parentCaptureState?.stagingRoot || stagingRoot;
  const appViewDir = parentCaptureState?.appViewDir || path.join(base, 'app');
  const mediaViewDir = parentCaptureState?.mediaViewDir || path.join(base, 'media');
  for (const directory of [base, appViewDir, mediaViewDir]) {
    assertNoSymlinkAncestors(directory);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    assertDirectoryPermissions(directory);
  }
  let capturedBytes = 0;
  const freshApp = [], freshMedia = [];
  const put = (root, relative, bytes, list) => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (fs.existsSync(target)) throw new Error('Immutable capture object already exists');
    fs.writeFileSync(target, bytes, { mode: 0o600, flag: 'wx' });
    const fd = fs.openSync(target, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    list.push({ path: relative, sha256: sha256Hex(bytes), size: bytes.length });
    capturedBytes += bytes.length;
  };
  const seedTables = parentCaptureState?.manifest.seed_tables || [];
  if (!parentCaptureState) {
    if (!rawDb) throw new Error('Explicit sealed seed reader required');
    const ownsTransaction = !rawDb.inTransaction;
    if (ownsTransaction) rawDb.exec('BEGIN DEFERRED');
    try {
      const metadata = Object.fromEntries(rawDb.prepare('SELECT key,value FROM _bw_meta').all().map(row => [row.key, row.value]));
      if (metadata.last_sequence !== seal.authority.sequence || metadata.last_digest !== seal.authority.digest || metadata.incarnation !== seal.authority.incarnation) {
        throw new Error('Seed reader does not belong to the sealed source cut');
      }
      const descriptors = getSourceProjectDescriptors();
      for (const table of INCLUDED_TABLES) {
        const descriptor = descriptors[table];
        const rows = [...readSourceRows(rawDb, descriptor)].map(row => JSON.stringify(encodeRow(row, descriptor.projectedColumns)));
        const bytes = Buffer.from(rows.length ? rows.join('\n') + '\n' : '');
        put(appViewDir, `dla/seed/${table}.jsonl`, bytes, freshApp);
        seedTables.push({ table, ...freshApp.at(-1) });
      }
    } finally { if (ownsTransaction) rawDb.exec('ROLLBACK'); }
  }
  const afterAuthority = parentCaptureState?.seal.authority || { ...seal.authority, sequence: '0', digest: ZERO_DIGEST };
  const afterFiles = parentCaptureState?.seal.files || { ...seal.files, sequence: '0', digest: ZERO_DIGEST };
  const transactions = dbRecorder.readRange({ after: afterAuthority, through: seal.authority });
  const publications = filePublisher.readRange({ after: afterFiles, through: seal.files });
  const suffix = seal.sha256;
  const dbPath = `transactions/${suffix}.jsonl`;
  const filePath = `file-publications/${suffix}.jsonl`;
  put(appViewDir, dbPath, Buffer.from(transactions.map(tx => JSON.stringify(tx) + '\n').join('')), freshApp);
  put(appViewDir, filePath, Buffer.from(publications.map(pub => JSON.stringify(pub) + '\n').join('')), freshApp);
  for (const pub of publications) {
    for (const [index, payload] of pub.payloads.entries()) {
      const root = pub.root === 'T' ? mediaViewDir : appViewDir;
      const list = pub.root === 'T' ? freshMedia : freshApp;
      put(root, payload.path, filePublisher.retainedPayload(pub, index), list);
    }
  }
  const manifest = { format: FORMAT_MANIFEST, version: 1, seal_sha256: seal.sha256, parent_publication_sha256: seal.parent_publication_sha256,
    authority: seal.authority, files: seal.files, seed_tables: seedTables,
    db_shards: [...(parentCaptureState?.manifest.db_shards || []), { path: dbPath, after: afterAuthority, through: seal.authority }],
    file_shards: [...(parentCaptureState?.manifest.file_shards || []), { path: filePath, after: afterFiles, through: seal.files }],
    app_payloads: [...(parentCaptureState?.manifest.app_payloads || []), ...freshApp],
    media_payloads: [...(parentCaptureState?.manifest.media_payloads || []), ...freshMedia] };
  manifest.sha256 = sha256Hex(canonicalJson(manifest));
  const sealBytes = Buffer.from(JSON.stringify(seal));
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const cut = `cuts/${seal.sha256}`;
  put(appViewDir, `${cut}/seal.json`, sealBytes, []);
  put(appViewDir, `${cut}/manifest.json`, manifestBytes, []);
  // Only bounded, named metadata aliases change; historical payloads/shards never copy or rewrite.
  writeFileAtomicDurable(fs, path.join(appViewDir, 'seal.json'), sealBytes, { mode: 0o600 });
  writeFileAtomicDurable(fs, path.join(appViewDir, 'capture-manifest.json'), manifestBytes, { mode: 0o600 });
  accounting?.recordCaptureBytes(capturedBytes, parentCaptureState ? 'delta' : 'seed');
  accounting?.recordMetadataBytes(manifestBytes.length + sealBytes.length);
  return { seal, manifest, stagingRoot: base, appViewDir, mediaViewDir, manifestPath: path.join(appViewDir, `${cut}/manifest.json`),
    stagedTxCount: transactions.length, stagedPubCount: publications.length, capturedBytes, newAppPayloads: freshApp, newMediaPayloads: freshMedia };
}

function validateCaptureObjects(capture) {
  for (const [root, objects] of [[capture.appViewDir, capture.manifest.app_payloads], [capture.mediaViewDir, capture.manifest.media_payloads]]) {
    assertDirectoryPermissions(root);
    for (const object of objects) {
      const file = path.join(root, object.path);
      assertNoSymlinkAncestors(file); assertRegularFileAndPermissions(file);
      if (fs.statSync(file).size !== object.size) throw new Error('Capture object size differs');
    }
  }
}

module.exports = { captureStable, validateCaptureObjects };
