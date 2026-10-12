'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { getSourceProjectDescriptors, readSourceRows } = require('../../../lib/sensor-authority-dla/source-spec');
const { createRealV10Database } = require('../../../tests/helpers/dla-fixture');
const { insertSecretCanaries } = require('../bw-c20-synthetic-evaluation/fixtures');
const { createSensorAuthorityService } = require('../../../lib/services/sensor-authority');
const { createSensorLogicalPurposeDomain } = require('../../../lib/sensor-logical-purpose-domain');
const { createSensorAssignmentDomain } = require('../../../lib/sensor-assignment-domain');
const { openSensorAuthorityRequestV10 } = require('../../../lib/sensor-authority-store-v10');
const { encodeRow } = require('../../../lib/sensor-authority-dla/codec');
const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');
const { createObservationLogStore } = require('../../../lib/observation-log-store');
const { createResidentProfileAuthorityService } = require('../../../lib/services/resident-profile-authority');
const { makeProfile, RESIDENT_ID } = require('../../../lib/resident-profile-schema');
const { contextEpoch } = require('../../../lib/occupancy-authority');
const {
  seedPilotAuthorityEvents,
  validateCompleteSeed
} = require('./pilot-db-fixtures');
const { installPilotSchema, openPilotDatabase } = require('./pilot-schema');
const { createPilotLedger } = require('./pilot-ledger');
const { createPilotFileCohort } = require('./pilot-file-cohort');
const { assertStrictAncestors, privateFile } = require('./pilot-file-security');
const { deepCloneAndFreeze } = require('./pilot-component-cut');

function sha256Hex(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// New seeds may only be laid down in an empty, caller-owned, 0700 directory. A
// pre-existing root (or any foreign content) is never adopted or overwritten.
function assertFreshPrivateRoot(dir) {
  const abs = assertStrictAncestors(dir);
  let st;
  if (fs.existsSync(abs)) {
    st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Fresh pilot root must be a concrete directory: ${abs}`);
    }
  } else {
    fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
    st = fs.lstatSync(abs);
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`Fresh pilot root must be owned by the caller: ${abs}`);
  }
  if ((st.mode & 0o777) !== 0o700) {
    throw new Error(`Fresh pilot root must be exact 0700: ${abs} mode ${(st.mode & 0o777).toString(8)}`);
  }
  if (fs.readdirSync(abs).length !== 0) {
    const err = new Error(`NONQUALIFIABLE_ROOT_NOT_EMPTY: refusing to adopt existing content in ${abs}`);
    err.code = 'NONQUALIFIABLE_ROOT_NOT_EMPTY';
    throw err;
  }
  return abs;
}

// A cleanly closed fixture never leaves a WAL/SHM/journal sidecar. An unexpected
// one on reopen signals an unclean or foreign source and is rejected, not adopted.
function assertNoUnexpectedSqliteSidecars(dbPath) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = `${dbPath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      const err = new Error(`UNEXPECTED_SQLITE_SIDECAR: refusing to adopt ${sidecar}`);
      err.code = 'UNEXPECTED_SQLITE_SIDECAR';
      throw err;
    }
  }
}

// Fresh seeds are created exclusively. A pre-existing database (or stale WAL) can never
// be adopted: the exclusive create fails closed instead of overwriting prior evidence.
function writeExclusiveSeed(dbPath, bytes) {
  try {
    fs.writeFileSync(dbPath, bytes, { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      throw new Error(`STALE_SEED_REJECTED: refusing to overwrite existing seed database ${dbPath}`);
    }
    throw err;
  }
}

function canonicalJsonClassA(val) {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'bigint') return `"${val.toString()}"`;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return 'null';
    return String(val);
  }
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'string') return JSON.stringify(val);
  if (Buffer.isBuffer(val)) return `"${val.toString('hex')}"`;
  if (Array.isArray(val)) {
    return '[' + val.map(canonicalJsonClassA).join(',') + ']';
  }
  if (typeof val === 'object') {
    const keys = Object.keys(val).sort();
    const parts = keys.map(k => `${JSON.stringify(k)}:${canonicalJsonClassA(val[k])}`);
    return '{' + parts.join(',') + '}';
  }
  return JSON.stringify(val);
}

// Raw T (uploads/reference media) is outside the positive envelope. The only object
// permitted under the T root is the private research incarnation marker, and it must
// pass strict ownership/mode/nlink validation. Every other durable object — including
// hidden files such as .DS_Store or .hidden-media and unexpected directories — fails
// the digest closed. Nothing is repaired, deleted or silently omitted.
function assertUnsupportedRootEmpty(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Symbolic link rejected under T root: ${full}`);
    if (entry.name === '.bw-research-incarnation') {
      privateFile(full);
      continue;
    }
    throw new Error(`UNSUPPORTED_T_CONTENT: raw T content is outside the positive envelope: ${full}`);
  }
}

// Generated JSON sources are compared semantically: key order and whitespace are
// canonicalised so bare and coupled writers that format equivalently still match.
// Only generated scalar/string JSON is used here, so int64 values remain strings.
function canonicalJsonSourceHash(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Unparseable generated JSON source ${file}: ${err.message}`);
  }
  return sha256Hex(canonicalJsonClassA(parsed));
}

function collectSupportedFileHashes(roots, terrariumId) {
  const jsonInventory = [
    ['base', path.join(roots.N, terrariumId, 'enclosure_baseline.json')],
    ['terra', path.join(roots.N, terrariumId, 'terrarium.json')],
    ['registry', path.join(roots.N, 'terrariums.json')],
    ['prof-active', path.join(roots.R, terrariumId, `resident-${terrariumId}-active.json`)],
    ['prof-archived', path.join(roots.R, terrariumId, `resident-${terrariumId}-archived.json`)]
  ];
  // Raw positive bytes: append-only observation log and generated baseline text.
  const rawInventory = [
    ['obs', path.join(roots.N, terrariumId, 'observations', '2026-10-01-observations.jsonl')],
    ['base-txt', path.join(roots.N, terrariumId, 'enclosure_baseline.txt')]
  ];
  const fileHashes = [];
  for (const [label, file] of jsonInventory) {
    if (!fs.existsSync(file)) continue;
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`Symbolic link rejected: ${file}`);
    fileHashes.push(`${label}:json:${canonicalJsonSourceHash(file)}`);
  }
  for (const [label, file] of rawInventory) {
    if (!fs.existsSync(file)) continue;
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`Symbolic link rejected: ${file}`);
    fileHashes.push(`${label}:raw:${sha256Hex(fs.readFileSync(file))}`);
  }
  return fileHashes;
}

function computePublicSeedDigest({ db, roots, terrariumId = 'forest-1' }) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('Valid open database instance required to compute public seed digest');
  }

  const descriptors = getSourceProjectDescriptors();
  const tableNames = Object.keys(descriptors).sort();
  if (tableNames.length !== 41) {
    throw new Error(`Expected exactly 41 source project descriptors, got ${tableNames.length}`);
  }

  const tableHashes = [];
  for (const tableName of tableNames) {
    const descriptor = descriptors[tableName];
    if (!descriptor || typeof descriptor.sourceSelectSql !== 'string') {
      throw new Error(`Missing or invalid source project descriptor for table ${tableName}`);
    }

    const rows = Array.from(readSourceRows(db, descriptor), row => encodeRow(row, descriptor.projectedColumns));
    const serializedRows = canonicalJsonClassA(rows);
    tableHashes.push(`${tableName}:${sha256Hex(serializedRows)}`);
  }

  let fileHashes = [];
  if (roots) {
    for (const r of ['N', 'T', 'R']) {
      if (!roots[r] || !fs.existsSync(roots[r])) {
        throw new Error(`Root directory ${r} does not exist: ${roots[r]}`);
      }
      if (fs.lstatSync(roots[r]).isSymbolicLink()) {
        throw new Error(`Root directory ${r} must not be a symbolic link: ${roots[r]}`);
      }
    }
    assertUnsupportedRootEmpty(roots.T);
    fileHashes = collectSupportedFileHashes(roots, terrariumId);
  }

  return sha256Hex(`${tableHashes.join(';')}|${fileHashes.join(';')}`);
}

function assertMatchedSeeds(bareFixture, coupledFixture) {
  if (!bareFixture || !coupledFixture) {
    throw new TypeError('Both bareFixture and coupledFixture are required for seed comparison');
  }
  const bareDigest = computePublicSeedDigest(bareFixture);
  const coupledDigest = computePublicSeedDigest(coupledFixture);
  if (bareDigest !== coupledDigest) {
    const err = new Error(
      `NONQUALIFYING_SEED_MISMATCH: Bare (${bareDigest}) and Coupled (${coupledDigest}) public seed digests do not match`
    );
    err.code = 'NONQUALIFYING_SEED_MISMATCH';
    err.details = {
      bareDigest,
      coupledDigest
    };
    throw err;
  }
  return true;
}

function generateDeterministicSeedBytes({ scale = 16, terrariumId = 'forest-1', clockBase = 1790856000000 } = {}) {
  const memDb = createRealV10Database({ terrariumId });
  memDb.pragma('mmap_size = 0');
  seedPilotAuthorityEvents(memDb, scale, terrariumId);
  insertSecretCanaries(memDb);
  if (terrariumId !== 'terra') {
    memDb.prepare('INSERT OR REPLACE INTO sensor_credential_terrariums (credential_id, terrarium_id) VALUES (?, ?)').run('cred-canary-1', terrariumId);
  }

  // Enforce deterministic timestamps on canaries so seed bytes are 100% reproducible across calls
  const fixedExpires = Math.floor(clockBase / 1000) + 3600;
  memDb.prepare('UPDATE sensor_activation_authorizations SET expires_at=?, created_at_ms=? WHERE activation_id=?').run(fixedExpires, clockBase, 'act-canary-1');
  memDb.prepare('UPDATE sensor_node_credentials SET created_at_ms=?').run(clockBase);
  memDb.prepare('UPDATE sensor_credential_proofs SET created_at_ms=?, expires_at_ms=?').run(clockBase, clockBase + 3600000);

  validateCompleteSeed(memDb);
  const bytes = memDb.serialize();
  memDb.close();
  return bytes;
}

function seedCostFileRoots({ roots, terrariumId, scale, clockBase = 1790856000000 }) {
  for (const dir of Object.values(roots)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const tDirN = path.join(roots.N, terrariumId);
  const tDirR = path.join(roots.R, terrariumId);
  fs.mkdirSync(tDirN, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tDirR, { recursive: true, mode: 0o700 });

  const residentActive = `resident-${terrariumId}-active`;
  const residentArchived = `resident-${terrariumId}-archived`;

  const baseline = {
    schema_version: 2,
    installation_timezone: 'Etc/UTC',
    residents: [{ id: residentActive, active: true }, { id: residentArchived, active: false }],
    primary_resident_id: residentActive,
    periods: [{
      resident_id: residentActive,
      start_at: '2020-01-01T00:00:00Z',
      end_at: null,
      arrival_date: '2020-01-01',
      departure_date: null,
      recognition_namespace: `gen-${terrariumId}`,
      primary: true
    }],
    provenance: { source: 'pilot-test-fixture' }
  };
  baseline.context_epoch = contextEpoch(baseline);

  fs.writeFileSync(path.join(tDirN, 'enclosure_baseline.json'), JSON.stringify(baseline, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(path.join(tDirN, 'enclosure_baseline.txt'), `Generated baseline for ${terrariumId}\n`, { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(path.join(tDirN, 'terrarium.json'), JSON.stringify({ id: terrariumId, has_camera: false, has_sensors: false }) + '\n', { mode: 0o600, flag: 'wx' });

  const registry = {
    version: 1,
    terrariums: [{ id: terrariumId, name: `Generated ${terrariumId}`, has_camera: false, has_sensors: false }],
    contexts: { [terrariumId]: baseline.context_epoch }
  };
  fs.writeFileSync(path.join(roots.N, 'terrariums.json'), JSON.stringify(registry, null, 2) + '\n', { mode: 0o600, flag: 'wx' });

  const obsDir = path.join(tDirN, 'observations');
  fs.mkdirSync(obsDir, { recursive: true, mode: 0o700 });
  const obsFile = path.join(obsDir, '2026-10-01-observations.jsonl');
  const baseTime = Date.parse('2026-10-01T10:00:00.000Z');
  const lines = [];
  for (let i = 0; i < scale; i++) {
    const timeIso = new Date(baseTime + i * 1000).toISOString();
    lines.push(JSON.stringify({
      timestamp: timeIso,
      resident_sighted: true,
      resident_notes: `Initial history record ${i}`
    }));
  }
  fs.writeFileSync(obsFile, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });

  const archivedProfileFile = path.join(tDirR, `${residentArchived}.json`);
  const initialProfile = makeProfile({
    terrariumId,
    residentId: residentArchived,
    story: `Initial archived story for ${residentArchived}`,
    highlights: []
  });
  fs.writeFileSync(archivedProfileFile, JSON.stringify(initialProfile, null, 2) + '\n', { mode: 0o600, flag: 'wx' });

  const activeProfileFile = path.join(tDirR, `${residentActive}.json`);
  const activeProfile = makeProfile({
    terrariumId,
    residentId: residentActive,
    story: `Initial active story for ${residentActive}`,
    highlights: []
  });
  fs.writeFileSync(activeProfileFile, JSON.stringify(activeProfile, null, 2) + '\n', { mode: 0o600, flag: 'wx' });

  return { residentActive, residentArchived, baseline };
}

function buildDeterministicBatch(db, terrariumId, deltaStep, clockBase) {
  const maxSeq = db.prepare('SELECT COALESCE(MAX(sequence), 0) AS m FROM sensor_events').get().m;
  const baseSeq = maxSeq + 10;
  const events = [];

  for (let i = 1; i <= 32; i++) {
    const timeIso = new Date(clockBase + deltaStep * 60000 + i * 1000).toISOString();
    const rawVal = 24.0 + Number((i * 0.1).toFixed(2));
    const ev = {
      producer_id: 'producer-a',
      generation_id: 'generation-a',
      sequence: baseSeq + i,
      event_type: 'reading',
      terrarium_id: terrariumId,
      label: 'temp',
      config_revision_id: 'config-a',
      calibration_revision_id: 'calibration-a',
      observed_at_utc: timeIso,
      original_timestamp: timeIso,
      source_timezone: 'UTC',
      raw_value: rawVal,
      raw_unit: 'C',
      calibrated_value: rawVal,
      calibrated_unit: 'C'
    };
    ev.payload_hash = hashSensorPayload(ev);
    events.push(ev);
  }

  return {
    batch_id: `batch-step-${deltaStep}`,
    node_id: 'node-a',
    producer_id: 'producer-a',
    generation_id: 'generation-a',
    fence: 1,
    terrarium_id: terrariumId,
    label: 'temp',
    events
  };
}

// Identical injected native profile authority on both variants. Bare and coupled
// prepare the same profile lookup/CAS through this factory; neither reads the raw
// profile JSON directly.
function createCostProfileService({ fsImpl = fs, roots, terrariumId }) {
  return createResidentProfileAuthorityService({
    fs: fsImpl,
    profileRoot: roots.R,
    notesDir: roots.N,
    loadAuthority: tid => {
      if (tid !== terrariumId) throw new Error('Unknown explicit terrarium');
      return JSON.parse(fsImpl.readFileSync(path.join(roots.N, tid, 'enclosure_baseline.json'), 'utf8'));
    },
    tPathsFor: tid => {
      if (tid !== terrariumId) throw new Error('Unknown explicit terrarium');
      return { baselineJsonFile: path.join(roots.N, tid, 'enclosure_baseline.json') };
    },
    terrariumIdPattern: /^[a-zA-Z0-9_-]+$/,
    residentIdPattern: RESIDENT_ID
  });
}

// Same public-request preparation for both variants: identical batch, complete Purpose
// request, observation record, native profile lookup and profile CAS/context args. No
// source write happens here; the returned descriptor is deeply frozen. Native signing
// credentials, nonces and proofs are never part of the public intent.
async function prepareDeterministicPublicWorkload({
  db,
  profileReader,
  roots,
  terrariumId = 'forest-1',
  deltaStep = 1,
  clockBase = 1790856000000
}) {
  const clockTime = clockBase + deltaStep * 60000;
  const batch = buildDeterministicBatch(db, terrariumId, deltaStep, clockBase);
  const series = db.prepare('SELECT series_id, purpose_version FROM sensor_logical_series LIMIT 1').get();
  const deterministicEventId = `00000000-0000-4000-8000-${String(deltaStep * 100 + 1).padStart(12, '0')}`;
  const purposeRequest = series ? {
    contract_version: 'sensor-logical-purpose-update-v1',
    operation_id: `00000000-0000-4000-8000-${String(deltaStep).padStart(12, '0')}`,
    series_id: series.series_id,
    base_purpose_version: series.purpose_version,
    purpose: `ambient_climate_delta_${deltaStep}`
  } : null;
  const observation = {
    timestamp: new Date(clockTime + 50000).toISOString(),
    resident_sighted: true,
    resident_confirmed: true,
    resident_notes: `Deterministic sighting delta ${deltaStep}`
  };
  const residentArchived = `resident-${terrariumId}-archived`;
  const story = `Deterministic updated story at delta ${deltaStep}`;
  const currentProfile = await profileReader.get({ terrariumId, residentId: residentArchived });
  const baselineDoc = JSON.parse(fs.readFileSync(path.join(roots.N, terrariumId, 'enclosure_baseline.json'), 'utf8'));
  const profileRequest = {
    terrariumId,
    residentId: residentArchived,
    context_epoch: baselineDoc.context_epoch,
    expected_revision: currentProfile ? currentProfile.revision : null,
    story,
    highlights: []
  };
  const publicIntent = { batch, purposeRequest, observation, profileRequest };
  const canonicalIntent = canonicalJsonClassA(publicIntent);
  return deepCloneAndFreeze({
    step: deltaStep,
    clockTime,
    deterministicEventId,
    batch,
    purposeRequest,
    observation,
    profileRequest,
    publicIntent,
    purposeUpdated: series ? 1 : 0,
    publicIntentDigest: sha256Hex(canonicalIntent),
    publicIntentBytes: Buffer.byteLength(canonicalIntent)
  });
}

// Real native execution of a prepared descriptor. Native ingest and Purpose stay
// separate durable database phases; file writes keep their native locks and CAS args.
async function executePreparedDeterministicPublicWorkload({
  db,
  variant,
  ledger = null,
  cohort = null,
  obsStore = null,
  profileService = null,
  roots = null,
  prepared
}) {
  if (!prepared || typeof prepared !== 'object') throw new TypeError('Prepared workload descriptor required');
  const { batch, purposeRequest, observation, profileRequest, clockTime, step } = prepared;

  const authService = createSensorAuthorityService({
    config: { enabled: true, runtimeSchema: 'v10' },
    openStore: () => db,
    hashPayload: hashSensorPayload,
    now: () => clockTime,
    authorizeAssignmentInTransaction: (database, valid) =>
      createSensorAssignmentDomain({ database, now: () => clockTime }).authorizeIngestInTransaction(valid)
  });

  const release = authService.admitIngest();
  const beforeCount = db.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count;

  const recordPhase = (phase, publicRequest, fn) => {
    if (variant === 'bare') return fn();
    if (!ledger) throw new Error('Ledger instance required for coupled variant execution');
    return ledger.transact({ transactionId: `tx-pilot-${phase}-${step}`, writerId: 'sensor-authority',
      requestDigest: sha256Hex(canonicalJsonClassA(publicRequest)) }, fn);
  };
  try { recordPhase('ingest', batch, () => authService.ingest(batch, release.lease)); }
  finally { release(); }
  if (purposeRequest) {
    recordPhase('purpose', purposeRequest, () => createSensorLogicalPurposeDomain({ database: db,
      now: () => clockTime, randomUUID: () => prepared.deterministicEventId }).updatePurpose(purposeRequest));
  }

  if (variant === 'bare') {
    if (!obsStore || !profileService || !roots) throw new Error('Bare file services required');
    const obsDir = path.join(roots.N, profileRequest.terrariumId, 'observations');
    await obsStore.appendObservationEntry(obsDir, '2026-10-01-observations.jsonl', observation);
    await profileService.put({
      terrariumId: profileRequest.terrariumId,
      residentId: profileRequest.residentId,
      context_epoch: profileRequest.context_epoch,
      expected_revision: profileRequest.expected_revision,
      story: profileRequest.story,
      highlights: profileRequest.highlights
    });
  } else {
    if (!cohort) throw new Error('Cohort instance required for coupled variant execution');
    await cohort.appendObservation({
      transactionId: `tx-workload-obs-${step}`,
      terrariumId: profileRequest.terrariumId,
      record: observation
    });
    await cohort.putProfile({
      transactionId: `tx-workload-prof-${step}`,
      terrariumId: profileRequest.terrariumId,
      residentId: profileRequest.residentId,
      contextEpoch: profileRequest.context_epoch,
      expectedRevision: profileRequest.expected_revision,
      profile: { story: profileRequest.story, highlights: profileRequest.highlights }
    });
  }

  const afterCount = db.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count;
  return { dbEventsAdded: afterCount - beforeCount, purposeUpdated: prepared.purposeUpdated, fileAppended: 1, profilePut: 1,
    publicIntentBytes: prepared.publicIntentBytes, publicIntentDigest: prepared.publicIntentDigest,
    byteScope: 'canonical public workload encoding; not database pages or physical writes' };
}

// Compatibility wrapper: prepare then execute in one call.
async function executeDeterministicPublicWorkload({
  db,
  variant,
  ledger = null,
  cohort = null,
  obsStore = null,
  profileService = null,
  profileReader = null,
  roots = null,
  terrariumId = 'forest-1',
  deltaStep = 1,
  clockBase = 1790856000000
}) {
  const prepared = await prepareDeterministicPublicWorkload({
    db,
    profileReader: profileReader || profileService,
    roots,
    terrariumId,
    deltaStep,
    clockBase
  });
  return executePreparedDeterministicPublicWorkload({ db, variant, ledger, cohort, obsStore, profileService, roots, prepared });
}

function prepareCostSeedData({ scratchRoot, scale = 16, terrariumId = 'forest-1', clockBase = 1790856000000 }) {
  const resolvedRoot = path.resolve(scratchRoot);
  assertStrictAncestors(resolvedRoot);
  if (!fs.existsSync(resolvedRoot)) fs.mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });

  const seedBytes = generateDeterministicSeedBytes({ scale, terrariumId });

  const bareDir = path.join(resolvedRoot, 'bare');
  const coupledDir = path.join(resolvedRoot, 'coupled');
  assertFreshPrivateRoot(bareDir);
  assertFreshPrivateRoot(coupledDir);

  const bareDbPath = path.join(bareDir, 'sensor-authority.db');
  writeExclusiveSeed(bareDbPath, seedBytes);

  const coupledDbPath = path.join(coupledDir, 'sensor-authority.db');
  writeExclusiveSeed(coupledDbPath, seedBytes);

  const bareRoots = { N: path.join(bareDir, 'files', 'N'), T: path.join(bareDir, 'files', 'T'), R: path.join(bareDir, 'files', 'R') };
  const coupledRoots = { N: path.join(coupledDir, 'files', 'N'), T: path.join(coupledDir, 'files', 'T'), R: path.join(coupledDir, 'files', 'R') };

  seedCostFileRoots({ roots: bareRoots, terrariumId, scale, clockBase });
  seedCostFileRoots({ roots: coupledRoots, terrariumId, scale, clockBase });

  const coupledDb = new Database(coupledDbPath);
  coupledDb.pragma('mmap_size = 0');
  const epoch = crypto.randomUUID();
  installPilotSchema(coupledDb, { epoch });
  coupledDb.close();

  return { bareDbPath, coupledDbPath, bareRoots, coupledRoots, epoch };
}

function createBareCostFixture({ scratchRoot, scale = 16, terrariumId = 'forest-1', clockBase = 1790856000000, seedBytes = null, openExisting = false } = {}) {
  const resolvedRoot = path.resolve(scratchRoot);
  const dbPath = path.join(resolvedRoot, 'sensor-authority.db');
  if (!openExisting) {
    assertFreshPrivateRoot(resolvedRoot);
    const bytes = seedBytes || generateDeterministicSeedBytes({ scale, terrariumId });
    writeExclusiveSeed(dbPath, bytes);
  } else {
    assertStrictAncestors(resolvedRoot);
    if (!fs.existsSync(resolvedRoot)) throw new Error(`Cost fixture root does not exist: ${resolvedRoot}`);
    assertNoUnexpectedSqliteSidecars(dbPath);
  }

  const db = openSensorAuthorityRequestV10({ dbPath, Database, fs });
  db.pragma('mmap_size = 0');
  db.pragma('journal_mode = WAL');

  const roots = { N: path.join(resolvedRoot, 'files', 'N'), T: path.join(resolvedRoot, 'files', 'T'), R: path.join(resolvedRoot, 'files', 'R') };
  const residentActive = `resident-${terrariumId}-active`;
  const residentArchived = `resident-${terrariumId}-archived`;
  if (!openExisting) seedCostFileRoots({ roots, terrariumId, scale, clockBase });
  const publicSeedDigest = computePublicSeedDigest({ db, roots, terrariumId });

  const obsStore = createObservationLogStore({ fs });
  const profileService = createCostProfileService({ roots, terrariumId });

  function prepareWorkload(deltaStep = 1) {
    return prepareDeterministicPublicWorkload({ db, profileReader: profileService, roots, terrariumId, deltaStep, clockBase });
  }

  function executePreparedWorkload(prepared) {
    return executePreparedDeterministicPublicWorkload({
      db, variant: 'bare', obsStore, profileService, roots, prepared
    });
  }

  async function applyWorkload(deltaStep = 1) {
    return executePreparedWorkload(await prepareWorkload(deltaStep));
  }

  function close() {
    try { db.close(); } catch (_) {}
  }

  return {
    variant: 'bare',
    db,
    dbPath,
    roots,
    terrariumId,
    residentActive,
    residentArchived,
    publicSeedDigest,
    prepareWorkload,
    executePreparedWorkload,
    applyDelta: applyWorkload,
    applyFileDelta: async () => ({ appended: 1 }),
    applyWorkload,
    close
  };
}

function createCoupledCostFixture({ scratchRoot, scale = 16, terrariumId = 'forest-1', epoch = null, clockBase = 1790856000000, seedBytes = null, openExisting = false } = {}) {
  const resolvedRoot = path.resolve(scratchRoot);
  const dbPath = path.join(resolvedRoot, 'sensor-authority.db');
  if (!openExisting) {
    assertFreshPrivateRoot(resolvedRoot);
    const bytes = seedBytes || generateDeterministicSeedBytes({ scale, terrariumId });
    writeExclusiveSeed(dbPath, bytes);
  } else {
    assertStrictAncestors(resolvedRoot);
    if (!fs.existsSync(resolvedRoot)) throw new Error(`Cost fixture root does not exist: ${resolvedRoot}`);
    assertNoUnexpectedSqliteSidecars(dbPath);
  }

  const db = openExisting ? openPilotDatabase({ dbPath }) : new Database(dbPath);
  db.pragma('mmap_size = 0');
  if (!openExisting) installPilotSchema(db, { epoch: epoch || crypto.randomUUID() });
  const persistedEpoch = db.prepare("SELECT value FROM _bw_meta WHERE key='epoch'").get()?.value;
  if (!persistedEpoch || (epoch && persistedEpoch !== epoch)) { db.close(); throw new Error('Cost fixture epoch mismatch'); }
  epoch = persistedEpoch;
  const ledger = createPilotLedger({ db, epoch, writers: ['sensor-authority'] });

  const roots = { N: path.join(resolvedRoot, 'files', 'N'), T: path.join(resolvedRoot, 'files', 'T'), R: path.join(resolvedRoot, 'files', 'R') };
  const journalRoot = path.join(resolvedRoot, 'files', 'pilot-journal');
  if (!openExisting) seedCostFileRoots({ roots, terrariumId, scale, clockBase });

  const cohort = createPilotFileCohort({
    root: path.join(resolvedRoot, 'files'),
    terrariumId,
    historyRows: scale,
    roots,
    journalRoot
  });

  const publicSeedDigest = computePublicSeedDigest({ db, roots, terrariumId });
  // Same injected native profile authority as the bare fixture for preparation/lookup;
  // writes still flow through the enrolled cohort.
  const profileReader = createCostProfileService({ roots, terrariumId });

  function prepareWorkload(deltaStep = 1) {
    return prepareDeterministicPublicWorkload({ db, profileReader, roots, terrariumId, deltaStep, clockBase });
  }

  function executePreparedWorkload(prepared) {
    return executePreparedDeterministicPublicWorkload({ db, variant: 'coupled', ledger, cohort, roots, prepared });
  }

  async function applyWorkload(deltaStep = 1) {
    return executePreparedWorkload(await prepareWorkload(deltaStep));
  }

  function close() {
    cohort.close();
    try { db.close(); } catch (_) {}
  }

  return {
    variant: 'coupled',
    db,
    ledger,
    cohort,
    dbPath,
    roots,
    journalRoot,
    terrariumId,
    publicSeedDigest,
    prepareWorkload,
    executePreparedWorkload,
    applyDelta: applyWorkload,
    applyFileDelta: async () => ({ appended: 1 }),
    applyWorkload,
    close
  };
}

module.exports = {
  sha256Hex,
  canonicalJsonClassA,
  writeExclusiveSeed,
  assertFreshPrivateRoot,
  assertNoUnexpectedSqliteSidecars,
  assertUnsupportedRootEmpty,
  computePublicSeedDigest,
  assertMatchedSeeds,
  generateDeterministicSeedBytes,
  seedCostFileRoots,
  buildDeterministicBatch,
  createCostProfileService,
  prepareDeterministicPublicWorkload,
  executePreparedDeterministicPublicWorkload,
  executeDeterministicPublicWorkload,
  prepareCostSeedData,
  createBareCostFixture,
  createCoupledCostFixture
};
