'use strict';

const { sha256Hex, ZERO_DIGEST, canonicalJson, validateDbCursor, validateFileCursor } = require('./contracts');
const { isVerifiedCut, getVerifiedCutProvenance } = require('./pilot-component-verify');
const { isTrustedSeed, getSeedProvenance, validateTrustedSeedDescriptor } = require('./pilot-component-seed');
const { materializeLegacyControlView, materializeV11WeightPreferenceControlView } = require('./pilot-control-adapter');
const { validateEnrolledPilotLedger } = require('./pilot-ledger');
const { validateEnrolledPilotCohort, getEnrolledPilotCohort } = require('./pilot-file-cohort');

// Private, non-forgeable bindings between bridged control content and the exact
// captured seed capability it was materialized from, and between a produced
// control view and the genuine verified component cut that owns it. JSON clones,
// rebuilt arrays and caller-supplied lookalikes never register here.
const BRIDGED_SEEDS = new WeakMap();
const BOUND_CONTROL_VIEWS = new WeakMap();

const EXPECTED_SEED_TABLE_COUNT = 41;
const COMPARISON_FIXTURE_ID = 'pilot-v11-comparison';

function decodeSeedBytes(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (typeof bytes === 'string') return Buffer.from(bytes, 'base64');
  return Buffer.alloc(0);
}

function tablesDigest(tables) {
  return sha256Hex(canonicalJson(tables.map(table => ({
    table: table.table,
    size: table.bytes.length,
    sha256: sha256Hex(table.bytes)
  }))));
}

// File identity and content commitments include the explicit observation
// projection (completeBytes/eofBytes/eofHash/ranges) so a mutated projection,
// swapped EOF tail or relabelled identity is detected rather than re-derived.
function filesDigest(files) {
  return sha256Hex(canonicalJson(files.map(file => ({
    ...file,
    bytes: file.bytes.toString('base64'),
    completeBytes: file.completeBytes ? file.completeBytes.toString('base64') : null,
    eofBytes: file.eofBytes ? file.eofBytes.toString('base64') : null,
    projection: file.projection
  }))));
}

function normalizeDbCursor(cursor) {
  if (!cursor || typeof cursor !== 'object') throw new TypeError('Explicit database cursor required');
  const normalized = {
    sequence: cursor.sequence ?? cursor.seq,
    digest: cursor.digest,
    incarnation: cursor.incarnation ?? cursor.epoch,
    schemaDigest: cursor.schemaDigest ?? cursor.schema_digest,
    specDigest: cursor.specDigest ?? cursor.spec_digest
  };
  validateDbCursor(normalized);
  return normalized;
}

function normalizeFileCursor(cursor) {
  if (!cursor || typeof cursor !== 'object') throw new TypeError('Explicit file cursor required');
  const normalized = {
    sequence: String(cursor.sequence),
    digest: String(cursor.digest),
    rootIncarnations: { ...cursor.rootIncarnations }
  };
  validateFileCursor(normalized);
  return normalized;
}

function seedTableFromDescriptor(table) {
  const lines = table.rows.map(row => JSON.stringify(row));
  const bytes = Buffer.from(lines.length ? lines.join('\n') + '\n' : '', 'utf8');
  return { table: table.name, bytes, size: bytes.length, sha256: sha256Hex(bytes) };
}

// Preserve the exact retained observation projection. `bytes` is already the
// projected content (completeBytes followed by the eligible EOF tail); the EOF
// tail is never appended a second time and never re-derived from raw history.
function seedFileFromProjection(file) {
  const bytes = decodeSeedBytes(file.bytes);
  const projection = file.projection ? JSON.parse(JSON.stringify(file.projection)) : null;
  let completeBytes = bytes;
  let eofBytes = null;
  let rawSize = String(bytes.length);
  let completedLfOffset = String(bytes.length);
  let supersedesEof = null;

  if (projection) {
    if (projection.completeBytes) completeBytes = Buffer.from(projection.completeBytes, 'base64');
    if (projection.eofBytes) eofBytes = Buffer.from(projection.eofBytes, 'base64');
    if (projection.to !== undefined && projection.to !== null) rawSize = String(projection.to);
    if (projection.completedLfOffset !== undefined && projection.completedLfOffset !== null) {
      completedLfOffset = String(projection.completedLfOffset);
    }
    supersedesEof = projection.supersedesEof || null;
  }

  return {
    root: file.root,
    path: file.path,
    category: file.category || (file.path.endsWith('.jsonl') ? 'obs' : 'staticDeclared'),
    incarnation: file.incarnation ?? null,
    bytes,
    completeBytes,
    eofBytes,
    size: bytes.length,
    sha256: sha256Hex(bytes),
    projection,
    rawSize,
    completedLfOffset,
    supersedesEof,
    continuity_encoding: file.continuity_encoding || { indent: null, newline: false },
    mtimeMs: file.mtimeMs ?? file.media?.mtimeMs ?? null,
    ownerTerrarium: file.ownerTerrarium || (file.media?.ownerTerrarium ?? null)
  };
}

function bridgeSeedToControl({ seedData, seedRef = null } = {}) {
  if (!isTrustedSeed(seedRef)) throw new Error('Context-bound captured seed capability required');
  if (seedRef.role !== 'seed_descriptor') throw new Error('Captured seed capability role must be seed_descriptor');
  const seedBytes = Buffer.from(canonicalJson(seedData) + '\n');
  if (seedBytes.length !== seedRef.size || sha256Hex(seedBytes) !== seedRef.sha256) {
    throw new Error('Captured seed content differs from its commitment');
  }
  validateTrustedSeedDescriptor(seedData);
  if (!seedData || !Array.isArray(seedData.tables) || !Array.isArray(seedData.projections)) {
    throw new TypeError('Valid seedData with tables and projections arrays required');
  }
  if (seedData.tables.length !== EXPECTED_SEED_TABLE_COUNT) {
    throw new Error(`Missing seed table: expected ${EXPECTED_SEED_TABLE_COUNT} tables, got ${seedData.tables.length}`);
  }

  const seedTables = seedData.tables.map(seedTableFromDescriptor);
  const seedFiles = seedData.projections.map(seedFileFromProjection);
  if (seedFiles.some(file => file.root === 'T')) {
    throw new Error('Captured seed must not materialize or write source T');
  }

  const seedAuthorityCursor = normalizeDbCursor(seedData.dbCursor);
  const seedFileCursor = normalizeFileCursor(seedData.fileCursor);
  BRIDGED_SEEDS.set(seedTables, Object.freeze({
    seedRef,
    seedFiles,
    tablesDigest: tablesDigest(seedTables),
    filesDigest: filesDigest(seedFiles),
    provenance: getSeedProvenance(seedRef)
  }));

  return { seedTables, seedFiles, seedAuthorityCursor, seedFileCursor, seedRef };
}

// The live enrolled source must still be the exact source the seed was captured
// from: path, roots, epoch, schema/spec digests, file incarnations and terrarium.
// This applies to every root and successor bridge, not only the initial cut.
function assertSeedMatchesEnrolledSource(seedProof, dbBinding, fileBinding) {
  const provenance = seedProof && seedProof.provenance;
  const matches = Boolean(provenance) &&
    provenance.dbPath === dbBinding.dbPath &&
    canonicalJson(provenance.roots) === canonicalJson(fileBinding.roots) &&
    provenance.scope.terrariumId === fileBinding.terrariumId &&
    provenance.scope.epoch === dbBinding.epoch &&
    provenance.dbCursor.schemaDigest === dbBinding.schemaDigest &&
    provenance.dbCursor.specDigest === dbBinding.specDigest &&
    canonicalJson(provenance.fileCursor.rootIncarnations) === canonicalJson(fileBinding.incarnations);
  if (!matches) {
    throw new Error('Live enrolled source path/roots/epoch/schema/spec/incarnations/terrarium differ from captured seed');
  }
}

// A bound predecessor control view must be the actual verified parent of this
// cut and must carry the same common seed, scope and basis. A genuine-looking
// but unbound or unrelated view cannot be borrowed as the predecessor.
function resolveBoundParentProof(parentControlView, verifiedCut, verifiedWire) {
  const parentProof = BOUND_CONTROL_VIEWS.get(parentControlView);
  if (!parentProof) throw new Error('Actual bound predecessor control view is required');
  const parentCut = parentProof.verifiedCut;
  if (!isVerifiedCut(parentCut)) throw new Error('Bound predecessor is not a genuine verified component cut');
  // Candidate parent field is `cut_sha256`; inspect the actual wire field name.
  const parentCutSha = verifiedWire.parent ? verifiedWire.parent.cut_sha256 : null;
  if (!parentCutSha || parentCutSha !== parentCut.sha256) {
    throw new Error('Control parent is not the verified component predecessor');
  }
  if (canonicalJson(verifiedCut.seed) !== canonicalJson(parentCut.seed)) {
    throw new Error('Successor seed differs from the verified predecessor seed');
  }
  if (verifiedCut.scope_sha256 !== parentCut.scope_sha256 || verifiedCut.basis_sha256 !== parentCut.basis_sha256) {
    throw new Error('Successor scope/basis differs from the verified predecessor');
  }
  return parentProof.seedProof;
}

// Root bridge: the bridged table/file arrays must be the exact immutable arrays
// registered from the captured seed, with unchanged content commitments.
function resolveRootSeedProof(seedTables, seedFiles) {
  const seedProof = BRIDGED_SEEDS.get(seedTables);
  if (!seedProof || seedProof.seedFiles !== seedFiles ||
      seedProof.tablesDigest !== tablesDigest(seedTables) ||
      seedProof.filesDigest !== filesDigest(seedFiles)) {
    throw new Error('Control seed was not bridged from its immutable captured content');
  }
  return seedProof;
}

function zeroDbCursorFromThrough(authThrough) {
  return {
    sequence: '0',
    digest: ZERO_DIGEST,
    incarnation: authThrough.incarnation ?? authThrough.epoch,
    schemaDigest: authThrough.schemaDigest ?? authThrough.schema_digest,
    specDigest: authThrough.specDigest ?? authThrough.spec_digest
  };
}

function zeroFileCursorFromThrough(filesThrough) {
  return {
    sequence: '0',
    digest: ZERO_DIGEST,
    rootIncarnations: { ...filesThrough.rootIncarnations }
  };
}

// The verified cut was captured after/through an exact pair of cursors. The live
// source tip must still equal the through cursor and the predecessor view must
// equal the after cursor, rejected BEFORE any range read or materialization.
function assertExactRangeCursors({ source, verifiedCut, parentControlView }) {
  const authThrough = verifiedCut.authority.through;
  const filesThrough = verifiedCut.files.through;
  const currentDbCursor = normalizeDbCursor(source.dbLedger.cursor());
  const currentFileCursor = normalizeFileCursor(source.fileCohort.cursor());
  if (canonicalJson(currentDbCursor) !== canonicalJson(normalizeDbCursor(authThrough)) ||
      canonicalJson(currentFileCursor) !== canonicalJson(normalizeFileCursor(filesThrough))) {
    throw new Error('Live source cursor differs from verified cut through cursor');
  }

  const parentDbThrough = parentControlView
    ? normalizeDbCursor(parentControlView.dbCursor)
    : normalizeDbCursor(zeroDbCursorFromThrough(authThrough));
  const parentFileThrough = parentControlView
    ? normalizeFileCursor(parentControlView.sourceFileCursor)
    : normalizeFileCursor(zeroFileCursorFromThrough(filesThrough));
  if (canonicalJson(parentDbThrough) !== canonicalJson(normalizeDbCursor(verifiedCut.authority.after)) ||
      canonicalJson(parentFileThrough) !== canonicalJson(normalizeFileCursor(verifiedCut.files.after))) {
    throw new Error('Control predecessor differs from verified cut');
  }

  return { currentDbCursor, currentFileCursor };
}

function buildComponentCutBinding({ verifiedCut, dbBinding, fileBinding, currentDbCursor, currentFileCursor }) {
  const registryVersion = fileBinding.registry ? fileBinding.registry.version : undefined;
  if (registryVersion === undefined || registryVersion === null) {
    throw new Error('Enrolled registry version required from the actual enrolled registry');
  }
  const authThrough = verifiedCut.authority.through;
  // One full, immutable binding is built here and handed to the adapter. It is
  // never replaced afterwards by an abbreviated mutable wrapper.
  return Object.freeze({
    verifiedCut,
    componentCutSha256: verifiedCut.sha256,
    fixtureId: COMPARISON_FIXTURE_ID,
    seedRef: verifiedCut.seed,
    sourceAuthorityCursor: currentDbCursor,
    sourceFileCursor: currentFileCursor,
    epochSha256: sha256Hex(authThrough.incarnation ?? authThrough.epoch),
    registryVersion,
    qualifying: true
  });
}

function exactV11WeightPreferenceBinding(binding, enrollment) {
  const exactFlags = binding?.careEnabled === true && binding.weightPreferenceEnabled === true &&
    binding.lengthEnabled !== true && binding.lengthPreferenceEnabled !== true &&
    binding.careContinuityEnabled !== true && binding.continuityEnabled !== true &&
    binding.birthEnabled !== true && binding.reservedPublication !== true &&
    binding.recoveryEnabled !== true && binding.authOutboxEnabled !== true;
  if (!exactFlags) return false;
  if (enrollment !== null && enrollment !== undefined) {
    return enrollment.contractVersion === 11 &&
      require('./pilot-weight-preference-contract').isWeightPreferenceEnrollment(enrollment);
  }
  // Initial C1 provenance intentionally has no authenticated-continuation enrollment
  // payload. Its source contract is the constructor-owned cohort binding protected by
  // the genuine care-read admission asserted at the bridge entry above.
  return true;
}

function bridgeCutDeltaToControl({
  verifiedCut,
  candidate = null,
  source,
  seedTables = null,
  seedFiles = [],
  controlRoot,
  parentControlView = null,
  careReadAdmission = null,
  careReadScope = null
}) {
  if (!verifiedCut || typeof verifiedCut !== 'object') {
    throw new TypeError('verifiedCut object required for comparison bridging');
  }
  if (!source || !source.dbLedger || !source.fileCohort) {
    throw new TypeError('source with dbLedger and fileCohort required');
  }

  const isGenuineVerifiedCut = isVerifiedCut(verifiedCut);
  if (!isGenuineVerifiedCut) throw new Error('Genuine verified component capability required before source cursors');
  const dbBinding = validateEnrolledPilotLedger(source.dbLedger);
  const fileBinding = validateEnrolledPilotCohort(source.fileCohort);
  const enrolledCohort = getEnrolledPilotCohort(source.fileCohort);
  if (!enrolledCohort || enrolledCohort !== fileBinding) throw new Error('Private enrolled cohort facts are required');
  if (fileBinding.careEnabled) {
    require('./pilot-component-authority').assertCareReadAdmission(careReadAdmission, source.fileCohort, 'bridge', careReadScope);
  }
  const verifiedProvenance = getVerifiedCutProvenance(verifiedCut);
  const v11WeightPreference = exactV11WeightPreferenceBinding(enrolledCohort, verifiedProvenance?.enrollment);
  if (enrolledCohort.weightPreferenceEnabled === true && !v11WeightPreference) {
    throw new Error('Enrolled weight preference source contract is not the exact v11 care-only tuple');
  }
  const verifiedWire = verifiedProvenance?.candidate;
  if (!verifiedWire || (candidate && canonicalJson(candidate) !== canonicalJson(verifiedWire))) {
    throw new Error('Verified cut wire provenance mismatch');
  }

  const seedProof = parentControlView
    ? resolveBoundParentProof(parentControlView, verifiedCut, verifiedWire)
    : resolveRootSeedProof(seedTables, seedFiles);
  if (canonicalJson(verifiedCut.seed) !== canonicalJson(seedProof.seedRef)) {
    throw new Error('Verified cut seed differs from control seed');
  }
  assertSeedMatchesEnrolledSource(seedProof, dbBinding, fileBinding);

  const { currentDbCursor, currentFileCursor } = assertExactRangeCursors({ source, verifiedCut, parentControlView });

  const authThrough = verifiedCut.authority.through;
  const filesThrough = verifiedCut.files.through;
  const dbRange = source.dbLedger.readRange({ after: verifiedCut.authority.after, through: authThrough });
  const fileRange = source.fileCohort.readRange({ after: verifiedCut.files.after, through: filesThrough });

  const componentCutBinding = buildComponentCutBinding({
    verifiedCut,
    dbBinding,
    fileBinding,
    currentDbCursor,
    currentFileCursor
  });

  const materializeControlView = v11WeightPreference
    ? materializeV11WeightPreferenceControlView
    : materializeLegacyControlView;
  const controlView = materializeControlView({
    seedTables,
    seedFiles,
    dbTransactions: dbRange,
    filePublications: fileRange,
    sourceAuthorityCursor: currentDbCursor,
    sourceFileCursor: currentFileCursor,
    controlRoot,
    componentCutBinding,
    previousControlView: parentControlView,
    filePublisher: source.fileCohort
  });

  controlView.sourceFileCursor = currentFileCursor;
  controlView.sourceDbCursor = currentDbCursor;
  controlView.componentCutBinding = componentCutBinding;
  controlView.verifiedCut = verifiedCut;
  controlView.componentCutSha256 = verifiedCut.sha256;
  // The bound-view proof records the enrolled source identity (dbPath, roots,
  // journalRoot, terrarium, epoch, schema/spec, incarnations) validated by
  // assertSeedMatchesEnrolledSource. Only the bridge can mint this entry; a direct
  // adapter caller has no proof, so its claimed cap cannot qualify.
  BOUND_CONTROL_VIEWS.set(controlView, Object.freeze({
    verifiedCut,
    seedProof,
    enrolledSource: Object.freeze({
      dbPath: dbBinding.dbPath,
      roots: Object.freeze({ ...fileBinding.roots }),
      journalRoot: fileBinding.journalRoot,
      terrariumId: fileBinding.terrariumId,
      epoch: dbBinding.epoch,
      schemaDigest: dbBinding.schemaDigest,
      specDigest: dbBinding.specDigest,
      incarnations: Object.freeze({ ...fileBinding.incarnations })
    })
  }));

  return {
    controlView,
    verifiedCut,
    candidate,
    isGenuineVerifiedCut,
    dbRangeCount: dbRange.length,
    fileRangeCount: fileRange.length
  };
}

function bridgeSeedDataToControl(seedData, seedRef) {
  const bridged = bridgeSeedToControl({ seedData, seedRef });
  return {
    tableObjects: bridged.seedTables,
    fileObjects: bridged.seedFiles,
    authorityCursor: bridged.seedAuthorityCursor,
    fileCursor: bridged.seedFileCursor,
    cursor: { sequence: '0' }
  };
}

function bridgeDbTransactionsToControl(ledger, afterThrough, throughCursor, epoch, schemaDigest, specDigest) {
  if (!ledger || typeof ledger.readRange !== 'function') {
    throw new TypeError('Valid enrolled ledger required');
  }
  const dbRange = ledger.readRange({ after: afterThrough, through: throughCursor });
  const seqStr = String(throughCursor.sequence || throughCursor.seq || '0');
  const authorityCursor = {
    sequence: seqStr,
    digest: throughCursor.digest,
    incarnation: epoch,
    schemaDigest,
    specDigest
  };
  return { dbTransactions: dbRange, authorityCursor };
}

function bridgeFilePublicationsToControl(cohort, afterThrough, throughCursor) {
  if (!cohort || typeof cohort.readRange !== 'function') {
    throw new TypeError('Valid enrolled cohort required');
  }
  const fileRange = cohort.readRange({ after: afterThrough, through: throughCursor });
  return { filePublications: fileRange, fileCursor: throughCursor };
}

function bridgeVerifiedCutToComponentBinding(verifiedCut, fixtureId, epochSha256, registryVersion = 1) {
  if (!verifiedCut || !isVerifiedCut(verifiedCut)) {
    throw new Error('Authoritative verified cut capability required');
  }
  return Object.freeze({
    verifiedCut,
    componentCutSha256: verifiedCut.sha256,
    fixtureId,
    epochSha256,
    registryVersion,
    qualifying: true
  });
}

function isComponentCapabilityValid(cut) {
  const target = cut?.componentCutBinding?.verifiedCut || cut?.verifiedCut || cut;
  return isVerifiedCut(target);
}

// Read-only accessor for the bridge-private bound-view proof. A control view is
// only source-bound when it carries this proof, so a borrowed cap materialized
// directly through the adapter (no proof) can never qualify.
function getBoundControlViewProof(view) {
  const proof = BOUND_CONTROL_VIEWS.get(view);
  if (!proof) return null;
  return Object.freeze({
    verifiedCut: proof.verifiedCut,
    seedProof: proof.seedProof,
    enrolledSource: proof.enrolledSource || null
  });
}

module.exports = {
  normalizeDbCursor,
  bridgeSeedToControl,
  bridgeSeedDataToControl,
  bridgeDbTransactionsToControl,
  bridgeFilePublicationsToControl,
  bridgeVerifiedCutToComponentBinding,
  isComponentCapabilityValid,
  getBoundControlViewProof,
  bridgeCutDeltaToControl
};
