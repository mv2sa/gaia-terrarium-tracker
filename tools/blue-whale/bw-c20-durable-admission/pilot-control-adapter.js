'use strict';

const fs = require('fs');
const path = require('path');
const {
  FORMAT_SEAL,
  FORMAT_MANIFEST,
  FORMAT_PUBLICATION,
  ZERO_DIGEST,
  canonicalJson,
  sha256Hex,
  validateDbCursor,
  validateFileCursor,
  validateSealWire,
  validateCaptureManifest,
  validatePublicationWire,
  validateDependencyIndex,
  IntegrationContractError
} = require('./contracts');
const {
  INCLUDED_TABLES,
  getCanonicalSpecDataSha256
} = require('../../../lib/sensor-authority-dla/source-spec');
const { normalizeAndAssertPath } = require('./file-path-security');
const { privateDirectory } = require('./pilot-file-security');
const { writeFileAtomicDurable } = require('../../../lib/atomic-write');
const {
  writePrivateFile,
  processSeedTables,
  copyPreviousArtifactsIfRebased
} = require('./pilot-control-view-files');
function safeIsVerifiedCut(cut) {
  try {
    const { isVerifiedCut } = require('./pilot-component-verify');
    return typeof isVerifiedCut === 'function' ? isVerifiedCut(cut) : false;
  } catch (_) {
    return false;
  }
}

// Immutable origin snapshots and CURRENT-view revalidation live in the dedicated
// binding helper so a claimed-but-unregistered or tampered component binding is
// refused rather than downgraded to a nonqualifying diagnostic.
const { registerControlViewOrigin } = require('./pilot-control-binding');
const {
  validateDbTxWire,
  validateNativeFilePub,
  convertNativeFilePubToLegacy,
  convertSeedFileToLegacy
} = require('./pilot-control-wire');
const { createEmptyMediaNamespace } = require('./pilot-control-empty-media');

const MAX_ENTRIES_DEFAULT = 5000;
const MAX_CHUNK_DEFAULT = 52428800; // 50 MiB
const MAX_AGGREGATE_DEFAULT = 536870912; // 512 MiB

function validateAndFormatDbTransactions({ dbTransactions, afterAuthority, throughAuthority }) {
  let previous = { ...afterAuthority };
  const lines = [];

  for (const tx of dbTransactions) {
    const nextSeq = String(BigInt(previous.sequence) + 1n);
    validateDbTxWire(tx, throughAuthority, nextSeq, previous.digest);

    previous = {
      sequence: tx.sequence,
      digest: tx.digest,
      incarnation: tx.incarnation,
      schemaDigest: tx.schemaDigest,
      specDigest: tx.specDigest
    };
    lines.push(JSON.stringify(tx));
  }

  if (canonicalJson(previous) !== canonicalJson(throughAuthority)) {
    throw new IntegrationContractError('DB_CURSOR_TERMINAL_MISMATCH', 'DB transactions terminal cursor differs from authority cursor');
  }

  return Buffer.from(lines.length ? lines.join('\n') + '\n' : '', 'utf8');
}

function deriveSeedFiles({ seedFiles, fileState, payloadMaps, weightPreferenceEnabled = false }) {
  const seedPubs = [];
  const filesList = Array.isArray(seedFiles) ? seedFiles : (seedFiles ? Object.values(seedFiles) : []);

  for (const file of filesList) {
    const { legacyRow, payloadBuffers } = convertSeedFileToLegacy(
      file,
      'seed',
      String(seedPubs.length + 1),
      seedPubs.length ? seedPubs[seedPubs.length - 1].digest : ZERO_DIGEST,
      fileState,
      { weightPreferenceEnabled }
    );
    seedPubs.push(legacyRow);
    for (const pb of payloadBuffers) {
      payloadMaps.set(pb.path, { bytes: pb.bytes, isMedia: (pb.root === 'T') });
    }
  }

  return seedPubs;
}

function deriveDeltaFilePublicationCore(pub, fileState, payloadMaps, options = {}, weightPreferenceEnabled = false) {
  let pubWithBytes = pub;
  if (Array.isArray(pub.payloads)) {
    const filePub = options.filePublisher || options.parentBridge;
    pubWithBytes = {
      ...pub,
      payloads: pub.payloads.map((pl, idx) => ({
        ...pl,
        bytes: pl.bytes || (filePub && typeof filePub.retainedPayload === 'function' ? filePub.retainedPayload(pub, idx) : null)
      }))
    };
  }
  // Strict original-wire validation (canonical digest, kind, root, path privacy,
  // sourceRange presence) BEFORE any conversion or range mapping.
  validateNativeFilePub(pubWithBytes, pubWithBytes.sequence, pubWithBytes.parentDigest,
    { weightPreferenceEnabled });
  const { legacyRow, payloadBuffers } = convertNativeFilePubToLegacy(
    pubWithBytes,
    fileState,
    options.sealSha256 || 'delta',
    options.sequence || '1',
    options.parentDigest || ZERO_DIGEST,
    { weightPreferenceEnabled }
  );
  for (const pb of payloadBuffers) {
    payloadMaps.set(pb.path, { bytes: pb.bytes, isMedia: (pb.root === 'T') });
  }
  return legacyRow;
}

function deriveDeltaFilePublication(pub, fileState, payloadMaps, options = {}) {
  return deriveDeltaFilePublicationCore(pub, fileState, payloadMaps, options, false);
}

function chainFilePublications({ pubs, afterFiles, rootIncarnations }) {
  let lastSeq = BigInt(afterFiles.sequence);
  let lastDigest = afterFiles.digest;

  for (const pub of pubs) {
    lastSeq += 1n;
    pub.sequence = String(lastSeq);
    pub.parentDigest = lastDigest;
    const { digest: _, ...body } = pub;
    pub.digest = sha256Hex(canonicalJson(body));
    lastDigest = pub.digest;
  }

  const controlFileCursor = {
    sequence: String(lastSeq),
    digest: lastDigest,
    rootIncarnations: { ...rootIncarnations }
  };
  validateFileCursor(controlFileCursor);

  const lines = pubs.map(p => JSON.stringify(p));
  const shardBytes = Buffer.from(lines.length ? lines.join('\n') + '\n' : '', 'utf8');

  return { controlFileCursor, shardBytes };
}

function buildResolvedInventory(fileState) {
  const inventory = [];
  for (const f of fileState.values()) {
    inventory.push({
      root: f.root,
      entity: f.path,
      version: f.version,
      owner_terrarium: f.media?.ownerTerrarium || null
    });
  }
  for (const table of INCLUDED_TABLES) {
    inventory.push({
      root: 'A',
      entity: table,
      version: '1',
      owner_terrarium: null
    });
  }
  inventory.sort((a, b) => {
    if (a.root !== b.root) return a.root < b.root ? -1 : 1;
    return a.entity < b.entity ? -1 : a.entity > b.entity ? 1 : 0;
  });
  return inventory;
}

function buildControlSeal({
  sourceAuthorityCursor,
  controlFileCursor,
  componentCutBinding,
  previousControlView,
  cutoffUtc,
  fileState
}) {
  const resolvedInventory = buildResolvedInventory(fileState);
  const dependencyIndex = componentCutBinding.dependencyIndex || resolvedInventory.filter(e => e.root !== 'A');
  validateDependencyIndex(dependencyIndex);

  const dependencyIndexSha256 = sha256Hex(canonicalJson({
    inventory: resolvedInventory,
    dependencyIndex
  }));

  const seal = {
    format: FORMAT_SEAL,
    version: 1,
    seal_id: `seal-control-${sha256Hex(`${sourceAuthorityCursor.digest}:${controlFileCursor.digest}`).slice(0, 16)}`,
    parent_publication_sha256: previousControlView ? previousControlView.publicationRecordSha256 || previousControlView.seal.sha256 : ZERO_DIGEST,
    cutoff_utc: cutoffUtc,
    fixture_id: componentCutBinding.fixtureId || 'pilot-control-fixture',
    root_incarnations: {
      ...controlFileCursor.rootIncarnations,
      A: sourceAuthorityCursor.incarnation
    },
    epoch_sha256: componentCutBinding.epochSha256 || sha256Hex('pilot-epoch'),
    authority: sourceAuthorityCursor,
    files: controlFileCursor,
    registry_version: componentCutBinding.registryVersion ?? 1,
    dependency_index_sha256: dependencyIndexSha256,
    missing_evidence: [],
    resolved_inventory: resolvedInventory,
    dependency_index: dependencyIndex
  };
  seal.sha256 = sha256Hex(canonicalJson(seal));
  validateSealWire(seal);
  return seal;
}

function writeControlArtifactsAndPayloads({
  appViewDir,
  mediaViewDir,
  seal,
  dbBytes,
  fileShardBytes,
  payloadMaps,
  previousControlView,
  limits,
  seedTablesManifest,
  freshAppPayloads,
  freshMediaPayloads,
  afterAuthority,
  afterFiles
}) {
  const maxEntries = limits.maxEntries ?? MAX_ENTRIES_DEFAULT;
  const maxChunk = limits.maxChunkBytes ?? MAX_CHUNK_DEFAULT;
  const maxAggregate = limits.maxAggregateBytes ?? MAX_AGGREGATE_DEFAULT;

  const dbShardRelPath = `transactions/${seal.sha256}.jsonl`;
  writePrivateFile(path.join(appViewDir, dbShardRelPath), dbBytes);
  freshAppPayloads.push({ path: dbShardRelPath, size: dbBytes.length, sha256: sha256Hex(dbBytes) });

  const fileShardRelPath = `file-publications/${seal.sha256}.jsonl`;
  writePrivateFile(path.join(appViewDir, fileShardRelPath), fileShardBytes);
  freshAppPayloads.push({ path: fileShardRelPath, size: fileShardBytes.length, sha256: sha256Hex(fileShardBytes) });

  for (const [relPath, item] of payloadMaps.entries()) {
    const rawBytes = item.bytes || item;
    if (rawBytes.length > maxChunk) {
      throw new IntegrationContractError('CHUNK_QUOTA_EXCEEDED', `Payload ${relPath} exceeds max chunk`);
    }
    const isMedia = item.isMedia || relPath.startsWith('payloads/T/') || relPath.startsWith('file-payloads/T/');
    const targetRoot = isMedia ? mediaViewDir : appViewDir;
    writePrivateFile(path.join(targetRoot, relPath), rawBytes);

    const hash = sha256Hex(rawBytes);
    const pItem = { path: relPath, size: rawBytes.length, sha256: hash };
    if (isMedia) freshMediaPayloads.push(pItem);
    else freshAppPayloads.push(pItem);
  }

  const inheritedMediaPayloads = previousControlView?.manifest.media_payloads || [];
  let mediaMarkerBytes = 0;
  if (inheritedMediaPayloads.length === 0 && freshMediaPayloads.length === 0) {
    const marker = createEmptyMediaNamespace({ mediaViewDir });
    freshMediaPayloads.push(marker);
    mediaMarkerBytes = marker.size;
  }

  const totalEntries = (previousControlView?.totalEntries || 0) + 2 + payloadMaps.size + freshMediaPayloads.length;
  const totalAggregateBytes = (previousControlView?.totalAggregateBytes || 0) + dbBytes.length + fileShardBytes.length + mediaMarkerBytes +
    [...payloadMaps.values()].reduce((a, b) => a + (b.bytes ? b.bytes.length : b.length), 0);

  if (totalEntries > maxEntries) throw new IntegrationContractError('ENTRY_QUOTA_EXCEEDED', `Total entries (${totalEntries}) exceeds limit (${maxEntries})`);
  if (totalAggregateBytes > maxAggregate) throw new IntegrationContractError('BYTE_QUOTA_EXCEEDED', `Total bytes (${totalAggregateBytes}) exceeds limit (${maxAggregate})`);

  const manifest = {
    format: FORMAT_MANIFEST,
    version: 1,
    seal_sha256: seal.sha256,
    parent_publication_sha256: seal.parent_publication_sha256,
    authority: seal.authority,
    files: seal.files,
    seed_tables: seedTablesManifest,
    db_shards: [
      ...(previousControlView?.manifest.db_shards || []),
      { path: dbShardRelPath, after: afterAuthority, through: seal.authority }
    ],
    file_shards: [
      ...(previousControlView?.manifest.file_shards || []),
      { path: fileShardRelPath, after: afterFiles, through: seal.files }
    ],
    app_payloads: [
      ...(previousControlView?.manifest.app_payloads || []),
      ...freshAppPayloads
    ],
    media_payloads: [
      ...(previousControlView?.manifest.media_payloads || []),
      ...freshMediaPayloads
    ]
  };
  manifest.sha256 = sha256Hex(canonicalJson(manifest));
  validateCaptureManifest(manifest);

  const sealBytes = Buffer.from(JSON.stringify(seal));
  const manifestBytes = Buffer.from(JSON.stringify(manifest));

  writePrivateFile(path.join(appViewDir, `cuts/${seal.sha256}/seal.json`), sealBytes);
  writePrivateFile(path.join(appViewDir, `cuts/${seal.sha256}/manifest.json`), manifestBytes);

  writeFileAtomicDurable(fs, path.join(appViewDir, 'seal.json'), sealBytes, { mode: 0o600 });
  writeFileAtomicDurable(fs, path.join(appViewDir, 'capture-manifest.json'), manifestBytes, { mode: 0o600 });

  return { manifest, totalEntries, totalAggregateBytes };
}

function prepareControlFilePublications({
  seedFiles,
  filePublications,
  previousControlView,
  filePublisher,
  parentBridge,
  sourceFileCursor,
  weightPreferenceEnabled = false
}) {
  const fileState = new Map(previousControlView?.fileState || []);
  const payloadMaps = new Map();
  const unchainedPubs = [];

  if (!previousControlView && seedFiles && seedFiles.length > 0) {
    const seedPubs = deriveSeedFiles({ seedFiles, fileState, payloadMaps, weightPreferenceEnabled });
    unchainedPubs.push(...seedPubs);
  }

  const frameId = sha256Hex(`control-frame:${sourceFileCursor.sequence}:${sourceFileCursor.digest}`);
  for (const pub of filePublications) {
    const derived = deriveDeltaFilePublicationCore(pub, fileState, payloadMaps, {
      filePublisher: filePublisher || parentBridge,
      sealSha256: frameId
    }, weightPreferenceEnabled);
    unchainedPubs.push(derived);
  }

  const afterFiles = previousControlView?.seal.files || {
    ...sourceFileCursor,
    sequence: '0',
    digest: ZERO_DIGEST
  };

  const { controlFileCursor, shardBytes: fileShardBytes } = chainFilePublications({
    pubs: unchainedPubs,
    afterFiles,
    rootIncarnations: sourceFileCursor.rootIncarnations
  });

  return { fileState, payloadMaps, afterFiles, controlFileCursor, fileShardBytes };
}

function materializeControlViewCore({
  seedTables = null,
  seedFiles = [],
  dbTransactions = [],
  filePublications = [],
  sourceAuthorityCursor,
  sourceFileCursor,
  controlRoot,
  componentCutBinding = {},
  parentBridge = null,
  filePublisher = null,
  previousControlView = null,
  cutoffUtc = new Date().toISOString(),
  limits = {}
}, weightPreferenceEnabled) {
  validateDbCursor(sourceAuthorityCursor);
  validateFileCursor(sourceFileCursor);

  if (!controlRoot && !previousControlView?.stagingRoot) {
    throw new IntegrationContractError('CONTROL_ROOT_REQUIRED', 'controlRoot or previousControlView required');
  }

  const stagingRoot = controlRoot ? path.resolve(controlRoot, 'staging') : previousControlView.stagingRoot;
  const appViewDir = path.join(stagingRoot, 'app');
  const mediaViewDir = path.join(stagingRoot, 'media');

  copyPreviousArtifactsIfRebased(previousControlView, stagingRoot, appViewDir, mediaViewDir);

  for (const dir of [stagingRoot, appViewDir, mediaViewDir]) {
    privateDirectory(dir, true);
  }

  const maxChunk = limits.maxChunkBytes ?? MAX_CHUNK_DEFAULT;
  const seedRes = !previousControlView ? processSeedTables({ seedTables, appViewDir, limits: { maxChunkBytes: maxChunk } }) : null;
  const seedTablesManifest = previousControlView?.manifest.seed_tables || seedRes.seedTablesManifest;
  const freshAppPayloads = seedRes?.freshAppPayloads ? [...seedRes.freshAppPayloads] : [];
  const freshMediaPayloads = [];

  const afterAuthority = previousControlView?.seal.authority || { ...sourceAuthorityCursor, sequence: '0', digest: ZERO_DIGEST };
  const dbBytes = validateAndFormatDbTransactions({ dbTransactions, afterAuthority, throughAuthority: sourceAuthorityCursor });

  const { fileState, payloadMaps, afterFiles, controlFileCursor, fileShardBytes } = prepareControlFilePublications({
    seedFiles,
    filePublications,
    previousControlView,
    filePublisher,
    parentBridge,
    sourceFileCursor,
    weightPreferenceEnabled
  });

  const seal = buildControlSeal({
    sourceAuthorityCursor,
    controlFileCursor,
    componentCutBinding,
    previousControlView,
    cutoffUtc,
    fileState
  });

  const { manifest, totalEntries: finalEntries, totalAggregateBytes: finalAggregateBytes } = writeControlArtifactsAndPayloads({
    appViewDir,
    mediaViewDir,
    seal,
    dbBytes,
    fileShardBytes,
    payloadMaps,
    previousControlView,
    limits,
    seedTablesManifest,
    freshAppPayloads,
    freshMediaPayloads,
    afterAuthority,
    afterFiles
  });

  const hasVerifiedCutCap = Boolean(
    componentCutBinding &&
    componentCutBinding.verifiedCut &&
    safeIsVerifiedCut(componentCutBinding.verifiedCut) &&
    componentCutBinding.verifiedCut.sha256 === (componentCutBinding.componentCutSha256 || seal.sha256)
  );
  const qualifying = hasVerifiedCutCap && componentCutBinding.qualifying !== false;

  const view = {
    seal,
    manifest,
    capture: { manifest, appViewDir, mediaViewDir },
    appViewDir,
    mediaViewDir,
    stagingRoot,
    legacyControlManifestSha256: manifest.sha256,
    componentBinding: componentCutBinding,
    controlFileCursor,
    dbCursor: sourceAuthorityCursor,
    payloadMaps,
    fileState,
    totalEntries: finalEntries,
    totalAggregateBytes: finalAggregateBytes,
    qualifying
  };

  registerControlViewOrigin(view, {
    componentCutBinding,
    controlFileCursor,
    sourceAuthorityCursor,
    sourceFileCursor,
    seal,
    manifest
  });

  return view;
}

function materializeLegacyControlView(options) {
  return materializeControlViewCore(options, false);
}

function materializeV11WeightPreferenceControlView(options) {
  return materializeControlViewCore(options, true);
}

class PilotControlAdapter {
  constructor(options) {
    if (!options?.scratchRoot || typeof options.scratchRoot !== 'string') {
      throw new IntegrationContractError('SCRATCH_ROOT_REQUIRED', 'scratchRoot string required');
    }
    if (!options.sourceBinding || typeof options.sourceBinding !== 'object') {
      throw new IntegrationContractError('SOURCE_BINDING_REQUIRED', 'sourceBinding object required');
    }
    if (!options.seed || typeof options.seed !== 'object') {
      throw new IntegrationContractError('SEED_REQUIRED', 'seed object required');
    }
    if (options.seed.cursor && String(options.seed.cursor.sequence) !== '0') {
      throw new IntegrationContractError(
        'UNSUPPORTED_NONZERO_SEED',
        'Unsupported non-zero seed cursor: first supported fixture generated seq 0'
      );
    }
    this.seed = options.seed;
    this.sourceBinding = options.sourceBinding;
    this.scratchRoot = path.resolve(options.scratchRoot);
    this.accounting = options.accounting;

    const specDigest = this.seed?.authorityCursor?.specDigest || getCanonicalSpecDataSha256();
    let schemaDigest = this.seed?.authorityCursor?.schemaDigest || this.sourceBinding?.schemaDigest;
    let incarnation = this.seed?.authorityCursor?.incarnation || this.sourceBinding?.incarnations?.A;
    if ((!schemaDigest || !incarnation) && this.sourceBinding?.dbPath && fs.existsSync(this.sourceBinding.dbPath)) {
      try {
        const Database = require('better-sqlite3');
        const rDb = new Database(this.sourceBinding.dbPath, { readonly: true });
        const metaRows = rDb.prepare('SELECT key, value FROM _bw_meta').all();
        rDb.close();
        const meta = Object.fromEntries(metaRows.map(r => [r.key, r.value]));
        if (meta.schema_digest && !schemaDigest) schemaDigest = meta.schema_digest;
        if (meta.incarnation && !incarnation) incarnation = meta.incarnation;
      } catch (_) {}
    }
    if (!schemaDigest) schemaDigest = sha256Hex('schema-v10');
    if (!incarnation) incarnation = this.sourceBinding?.incarnations?.N || 'seed-authority';

    const sourceAuthorityCursor = {
      sequence: '0',
      digest: ZERO_DIGEST,
      incarnation,
      schemaDigest,
      specDigest
    };
    const sourceFileCursor = {
      sequence: '0',
      digest: ZERO_DIGEST,
      rootIncarnations: {
        N: this.sourceBinding?.incarnations?.N || 'inc-n',
        T: this.sourceBinding?.incarnations?.T || 'inc-t',
        R: this.sourceBinding?.incarnations?.R || 'inc-r'
      }
    };
    this.cut0 = materializeLegacyControlView({
      seedTables: this.seed.tableObjects || this.seed.tables || this.seed.seedData?.tables,
      seedFiles: this.seed.fileObjects || this.seed.files || this.seed.projections || [],
      sourceAuthorityCursor,
      sourceFileCursor,
      controlRoot: this.scratchRoot,
      componentCutBinding: {
        fixtureId: this.sourceBinding?.fixtureId,
        epochSha256: this.sourceBinding?.epochSha256,
        registryVersion: this.sourceBinding?.registryVersion || this.sourceBinding?.registry?.version || 1
      },
      filePublisher: this.sourceBinding?.filePublisher
    });
    this.cut0.ordinal = '0';
    this.cut0.componentCutSha256 = sha256Hex('seed-cut-0');
    this.cut0.adapter = this;
    this.currentControl = this.cut0;
  }

  materializeControlCut(options) {
    const ordStr = String(options.ordinal);
    const parent = options.parentControl || this.currentControl || this.cut0;
    const cut = materializeLegacyControlView({
      dbTransactions: options.dbTransactions || [],
      filePublications: options.filePublications || [],
      sourceAuthorityCursor: options.authorityCursor,
      sourceFileCursor: parent.seal.files,
      controlRoot: this.scratchRoot,
      previousControlView: parent,
      componentCutBinding: {
        fixtureId: this.sourceBinding.fixtureId,
        epochSha256: this.sourceBinding.epochSha256,
        componentCutSha256: options.componentCutSha256,
        registryVersion: this.sourceBinding.registryVersion || this.sourceBinding.registry?.version || 1
      },
      filePublisher: options.filePublisher || this.sourceBinding.filePublisher
    });
    cut.ordinal = ordStr;
    cut.componentCutSha256 = options.componentCutSha256;
    cut.adapter = this;
    cut.finalizePublication = ({ receipts }) => {
      const pubBody = {
        format: FORMAT_PUBLICATION,
        version: 1,
        ordinal: ordStr,
        publication_id: `pub-control-${ordStr}-${cut.seal.sha256.slice(0, 16)}`,
        parent: parent.publicationRecord ? {
          publication_id: parent.publicationRecord.publication_id,
          sha256: parent.publicationRecord.sha256
        } : (parent.seal.sha256 !== ZERO_DIGEST && parent.publicationRecordSha256 ? {
          publication_id: `pub-control-${parent.ordinal || '0'}-${parent.seal.sha256.slice(0, 16)}`,
          sha256: parent.publicationRecordSha256
        } : null),
        seal_sha256: cut.seal.sha256,
        authority: cut.seal.authority,
        files: cut.seal.files,
        descriptor_sha256: cut.manifest.sha256,
        closure_sha256: cut.seal.dependency_index_sha256,
        coverage_sha256: sha256Hex(`coverage-control-${ordStr}`),
        engine_receipts: receipts,
        verification_scope: {
          new_payload_readback: 'complete',
          required_metadata: 'complete',
          unread_ancestor_payload: 'not-scrubbed'
        }
      };
      const pubSha256 = sha256Hex(canonicalJson(pubBody));
      const pubRecord = { ...pubBody, sha256: pubSha256 };
      validatePublicationWire(pubRecord);
      cut.publicationRecord = pubRecord;
      cut.publicationRecordSha256 = pubSha256;
      return pubRecord;
    };
    this.currentControl = cut;
    return cut;
  }
}

function createPilotControlAdapter(options) {
  return new PilotControlAdapter(options);
}

module.exports = {
  createPilotControlAdapter,
  materializeLegacyControlView,
  materializeV11WeightPreferenceControlView,
  PilotControlAdapter,
  deriveDeltaFilePublication
};
