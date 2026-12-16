'use strict';

const defaultFs = require('node:fs');
const defaultOs = require('node:os');
const defaultPath = require('node:path');
const { expectedV10Objects } = require('./sensor-authority-schema-v10');
const { verifyRecomputableContentHash, sha256 } = require('./sensor-authority-dla/evidence');
const { openPrivateDirRoot } = require('./backup-sensor-retention-proof');

const READ_CHUNK_BYTES = 256 * 1024;
const DEFAULT_MAX_DB_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_ROWS = 250000;
const HEX64 = /^[0-9a-f]{64}$/;
const MIGRATION_PHASES = ['premap-retired', 'epoch-transitioned', 'pre-apply', 'import-complete', 'gate3c-verified'];
const MIGRATION_ROLES = [
  [null, 'prefence_rehearsal'],
  ['premap-retired', 'prefence_rehearsal'],
  ['epoch-transitioned', 'postfence_final'],
  ['pre-apply', 'postfence_final'],
  ['import-complete', 'gate3c_verification']
];
const BLOB_HASH_TABLES = [
  ['sensor_assignment_node_maps', 'map_blob', 'map_hash'],
  ['sensor_assignment_requests', 'request_blob', 'request_hash'],
  ['sensor_assignment_operations', 'desired_blob', 'desired_hash'],
  ['sensor_assignment_operations', 'operation_set_blob', 'operation_set_hash'],
  ['sensor_assignment_publications', 'publication_blob', 'publication_hash'],
  ['sensor_assignment_artifacts', 'authorization_blob', 'authorization_hash'],
  ['sensor_assignment_artifacts', 'grant_blob', 'grant_hash'],
  ['sensor_assignment_receipts', 'receipt_blob', 'receipt_hash'],
  ['sensor_logical_intents', 'intent_blob', 'intent_hash'],
  ['sensor_logical_purpose_requests', 'request_blob', 'request_sha256'],
  ['sensor_logical_import_applications', 'result_blob', 'result_hash']
];

function budgetExceededError() {
  return Object.assign(new Error('budget'), { code: 'INVENTORY_BUDGET_EXCEEDED' });
}

function schemaInvalidError(message = 'schema invalid') {
  return Object.assign(new Error(message), { code: 'AUTHORITY_SCHEMA_INVALID' });
}

function makeInventoryBudget({ maxRows = DEFAULT_MAX_ROWS, maxDbBytes = DEFAULT_MAX_DB_BYTES,
  maxDurationMs = 5000, deadlineMs, nowFn = Date.now } = {}) {
  return {
    rows: 0,
    maxRows,
    dbBytes: 0,
    maxDbBytes,
    deadlineMs: deadlineMs ?? (nowFn() + maxDurationMs),
    nowFn
  };
}

function chargeInventoryBudget(budget) {
  if (!budget) return;
  if (budget.nowFn() > budget.deadlineMs || budget.rows > budget.maxRows || budget.dbBytes > budget.maxDbBytes) {
    throw budgetExceededError();
  }
}

function* checkpoint(budget) {
  chargeInventoryBudget(budget);
  yield;
  chargeInventoryBudget(budget);
}

function* chargeRow(budget) {
  if (budget) budget.rows++;
  yield* checkpoint(budget);
}

function runSync(gen) {
  let step = gen.next();
  while (!step.done) step = gen.next();
  return step.value;
}

async function runAsync(gen, {
  yieldFn = () => new Promise(resolve => setImmediate(resolve)),
  yieldEvery = 64,
  yieldSliceMs = 15,
  nowFn = Date.now
} = {}) {
  let ops = 0;
  let lastYield = nowFn();
  try {
    let step = gen.next();
    while (!step.done) {
      ops++;
      if (ops >= yieldEvery || (nowFn() - lastYield) >= yieldSliceMs) {
        ops = 0;
        await yieldFn();
        lastYield = nowFn();
      }
      step = gen.next();
    }
    return step.value;
  } finally {
    gen.return();
  }
}

function uidOf(value) {
  return typeof value === 'function' ? value() : value === undefined ? process.getuid() : value;
}

function sameStat(a, b) {
  return ['dev', 'ino', 'uid', 'mode', 'size', 'mtimeNs', 'ctimeNs'].every(key => String(a[key]) === String(b[key]));
}

function privateFileSafe(stat, uid, allowReadOnlyRoot) {
  if (!stat || !stat.isFile() || Number(stat.uid) !== uid || Number(stat.nlink) !== 1) return false;
  const mode = Number(stat.mode) & 0o777;
  if ((mode & 0o077) !== 0) return false;
  return allowReadOnlyRoot ? (mode === 0o600 || mode === 0o400) : mode === 0o600;
}

function normalizeSql(sql) {
  return String(sql || '').replace(/\s+/g, ' ').trim();
}

function* validateAuthorityV10BudgetedGen(db, budget) {
  yield* checkpoint(budget);
  let userVersion;
  try { userVersion = db.pragma('user_version', { simple: true }); }
  catch (_) { throw schemaInvalidError('unable to read user_version'); }
  if (userVersion !== 10) throw schemaInvalidError('schema is not V10');

  const expected = expectedV10Objects();
  const seenObjects = new Set();
  const tableNames = [];
  const objStmt = db.prepare("SELECT name, type, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite@_%' ESCAPE '@'");
  for (const row of objStmt.iterate()) {
    yield* chargeRow(budget);
    if (!expected.has(row.name) || normalizeSql(row.sql) !== expected.get(row.name)) {
      throw schemaInvalidError(`invalid V10 object: ${row.name}`);
    }
    seenObjects.add(row.name);
    if (row.type === 'table') tableNames.push(row.name);
  }
  if (seenObjects.size !== expected.size) throw schemaInvalidError('missing V10 schema objects');

  yield* checkpoint(budget);
  const pageCount = Number(db.pragma('page_count', { simple: true }));
  const pageSize = Number(db.pragma('page_size', { simple: true }));
  if (budget && Number.isSafeInteger(pageCount) && Number.isSafeInteger(pageSize) &&
      pageCount * pageSize > budget.maxDbBytes) {
    throw budgetExceededError();
  }
  if (db.pragma('quick_check(1)', { simple: true }) !== 'ok') {
    throw schemaInvalidError('integrity check failed');
  }
  yield* checkpoint(budget);
  for (const tableName of tableNames) {
    yield* checkpoint(budget);
    if (db.pragma(`foreign_key_check(${tableName})`).length > 0) {
      throw schemaInvalidError(`foreign key check failed on ${tableName}`);
    }
  }
  yield* checkpoint(budget);

  for (const table of ['sensor_config_revisions', 'sensor_calibration_revisions']) {
    for (const row of db.prepare(`SELECT payload_json, payload_hash FROM ${table}`).iterate()) {
      yield* chargeRow(budget);
      if (!verifyRecomputableContentHash(table, row).valid) throw schemaInvalidError(`invalid ${table} hash`);
    }
  }
  for (const [table, blobCol, hashCol] of BLOB_HASH_TABLES) {
    for (const row of db.prepare(`SELECT ${blobCol} AS b, ${hashCol} AS h FROM ${table}`).iterate()) {
      yield* chargeRow(budget);
      if (!Buffer.isBuffer(row.b) || sha256(row.b) !== row.h) throw schemaInvalidError(`invalid ${table} blob hash`);
    }
  }
  for (const table of ['sensor_logical_name_events', 'sensor_logical_purpose_events']) {
    for (const row of db.prepare(`SELECT * FROM ${table}`).iterate()) {
      yield* chargeRow(budget);
      if (!verifyRecomputableContentHash(table, row).valid) throw schemaInvalidError(`invalid ${table} hash`);
    }
  }
  yield* validateV10MembershipsAndProducersGen(db, budget);
}

function* validateV10MembershipsAndProducersGen(db, budget) {
  const seriesById = new Map();
  for (const row of db.prepare('SELECT series_id, terrarium_id, recorded_label FROM sensor_logical_series').iterate()) {
    yield* chargeRow(budget);
    seriesById.set(row.series_id, row);
  }
  const producersById = new Map();
  for (const row of db.prepare('SELECT producer_id, terrarium_id, label FROM sensor_producers').iterate()) {
    yield* chargeRow(budget);
    producersById.set(row.producer_id, row);
  }
  const membershipByProducer = new Map();
  for (const m of db.prepare('SELECT series_id, producer_id, terrarium_id, recorded_label FROM sensor_logical_memberships').iterate()) {
    yield* chargeRow(budget);
    const series = seriesById.get(m.series_id);
    if (!series || m.recorded_label === 'heater' ||
        series.terrarium_id !== m.terrarium_id || series.recorded_label !== m.recorded_label) {
      throw schemaInvalidError('invalid sensor_logical_memberships series scope');
    }
    const localProducer = producersById.get(m.producer_id);
    if (localProducer && (localProducer.terrarium_id !== m.terrarium_id || localProducer.label !== m.recorded_label)) {
      throw schemaInvalidError('invalid sensor_logical_memberships producer scope');
    }
    membershipByProducer.set(m.producer_id, m);
  }
  const requiredProducersStmt = db.prepare(
    "SELECT p.producer_id, p.terrarium_id, p.label FROM sensor_producers p WHERE p.label != 'heater' " +
    'AND NOT EXISTS(' +
      'SELECT 1 FROM sensor_assignment_operations o ' +
      'JOIN sensor_assignment_entries e ON e.operation_id=o.operation_id ' +
      "WHERE e.new_producer_id=p.producer_id AND o.phase='cancelled' " +
        "AND NOT EXISTS(SELECT 1 FROM sensor_generations g WHERE g.producer_id=p.producer_id AND g.state='active') " +
        'AND NOT EXISTS(SELECT 1 FROM sensor_events ev WHERE ev.producer_id=p.producer_id)' +
    ')'
  );
  for (const p of requiredProducersStmt.iterate()) {
    yield* chargeRow(budget);
    const m = membershipByProducer.get(p.producer_id);
    if (!m || m.terrarium_id !== p.terrarium_id || m.recorded_label !== p.label) {
      throw schemaInvalidError('producer missing logical series membership');
    }
  }
}

function* copyPinnedFileGen({ fs, sourceFile, destFile, uid, allowReadOnlyRoot, optional, budget }) {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  let fd;
  try {
    fd = fs.openSync(sourceFile, flags);
  } catch (error) {
    if (optional && error?.code === 'ENOENT') return null;
    throw error;
  }
  let outFd;
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!privateFileSafe(stat, uid, allowReadOnlyRoot) ||
        stat.size < 0n || stat.size > BigInt(budget.maxDbBytes) ||
        !sameStat(stat, fs.lstatSync(sourceFile, { bigint: true }))) {
      throw new Error('unsafe authority file');
    }
    const size = Number(stat.size);
    chargeInventoryBudget(budget);
    if (budget && (budget.dbBytes + size) > budget.maxDbBytes) throw budgetExceededError();
    const outFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
      fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
    outFd = fs.openSync(destFile, outFlags, 0o600);
    const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, Math.max(1, size)));
    let offset = 0;
    while (offset < size) {
      chargeInventoryBudget(budget);
      const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - offset), offset);
      if (!count) throw new Error('short read');
      fs.writeSync(outFd, chunk, 0, count, offset);
      offset += count;
      budget.dbBytes += count;
      yield* checkpoint(budget);
    }
    if (!sameStat(stat, fs.fstatSync(fd, { bigint: true })) ||
        !sameStat(stat, fs.lstatSync(sourceFile, { bigint: true }))) {
      throw Object.assign(new Error('authority db changed'), { code: 'AUTHORITY_DB_CHANGED' });
    }
    return stat;
  } finally {
    if (outFd !== undefined) {
      try { fs.closeSync(outFd); } catch (_) { /* cleanup */ }
    }
    fs.closeSync(fd);
  }
}

function assertAbsentFile(fs, file, message) {
  try { fs.lstatSync(file); } catch (err) { if (err?.code === 'ENOENT') return; throw err; }
  throw Object.assign(new Error(message), { code: 'AUTHORITY_DB_CHANGED' });
}

function* openAuthoritySnapshotReadOnlyGen({ dbPath, Database, fs, path, os, uid, allowReadOnlyRoot, budget }) {
  if (typeof dbPath !== 'string' || !path.isAbsolute(dbPath) || path.resolve(dbPath) !== dbPath || typeof Database !== 'function') {
    throw new Error('invalid db configuration');
  }
  const dirSession = openPrivateDirRoot({ root: path.dirname(dbPath), fs, path, uid });
  let tempDir = null;
  let copiedDb = null;
  try {
    const dirStat = fs.fstatSync(dirSession.fd, { bigint: true });
    const dirMode = Number(dirStat.mode) & 0o777;
    if (!allowReadOnlyRoot && dirMode !== 0o700) throw new Error('unsafe authority directory mode');
    if (allowReadOnlyRoot && dirMode !== 0o700 && dirMode !== 0o500) throw new Error('unsafe authority directory mode');

    const base = path.basename(dbPath);
    const root = `/proc/self/fd/${dirSession.fd}`;
    assertAbsentFile(fs, `${root}/${base}-journal`, 'authority rollback journal present');
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-retention-ro-'));
    fs.chmodSync(tempDir, 0o700);
    const copyPath = path.join(tempDir, 'authority.db');

    const dbStat = yield* copyPinnedFileGen({
      fs, sourceFile: `${root}/${base}`, destFile: copyPath, uid, allowReadOnlyRoot, optional: false, budget
    });
    const walStat = yield* copyPinnedFileGen({
      fs, sourceFile: `${root}/${base}-wal`, destFile: `${copyPath}-wal`, uid, allowReadOnlyRoot, optional: true, budget
    });
    yield* copyPinnedFileGen({
      fs, sourceFile: `${root}/${base}-shm`, destFile: `${copyPath}-shm`, uid, allowReadOnlyRoot, optional: true, budget
    });

    assertAbsentFile(fs, `${root}/${base}-journal`, 'authority rollback journal appeared');
    if (!sameStat(dbStat, fs.lstatSync(`${root}/${base}`, { bigint: true }))) {
      throw Object.assign(new Error('authority db changed'), { code: 'AUTHORITY_DB_CHANGED' });
    }
    if (walStat) {
      if (!sameStat(walStat, fs.lstatSync(`${root}/${base}-wal`, { bigint: true }))) {
        throw Object.assign(new Error('authority wal changed'), { code: 'AUTHORITY_DB_CHANGED' });
      }
    } else {
      assertAbsentFile(fs, `${root}/${base}-wal`, 'authority wal appeared');
    }

    yield* checkpoint(budget);
    copiedDb = new Database(copyPath, { fileMustExist: true });
    yield* validateAuthorityV10BudgetedGen(copiedDb, budget);
    copiedDb.pragma('journal_mode=DELETE');
    yield* checkpoint(budget);
    const serialized = copiedDb.serialize();
    copiedDb.close();
    copiedDb = null;

    const readOnlyDb = new Database(serialized, { readonly: true });
    readOnlyDb.pragma('query_only=ON');
    return readOnlyDb;
  } finally {
    if (copiedDb) {
      try { copiedDb.close(); } catch (_) { /* cleanup */ }
    }
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) { /* cleanup */ }
    }
    dirSession.close();
  }
}

function* inspectMigrationStateGen(db, budget) {
  const operations = [];
  for (const row of db.prepare('SELECT DISTINCT operation_id FROM sensor_migration_checkpoints').iterate()) {
    yield* chargeRow(budget);
    operations.push(row);
  }
  if (operations.length === 0) return 'none';
  if (operations.length !== 1) return 'incomplete';
  const operationId = operations[0].operation_id;
  const checkpoints = [];
  for (const row of db.prepare('SELECT * FROM sensor_migration_checkpoints WHERE operation_id=? ORDER BY rowid').iterate(operationId)) {
    yield* chargeRow(budget);
    checkpoints.push(row);
  }
  if (checkpoints.length !== 5 || checkpoints.some((row, idx) =>
    row.phase !== MIGRATION_PHASES[idx] || row.parent_phase !== MIGRATION_ROLES[idx][0] ||
    row.artifact_role !== MIGRATION_ROLES[idx][1])) {
    return 'incomplete';
  }
  const complete = checkpoints[3];
  const verified = checkpoints[4];
  if (!HEX64.test(verified.verification_root_sha256 || '')) return 'incomplete';
  const mutable = new Set(['rowid', 'phase', 'parent_phase', 'artifact_role', 'verification_root_sha256', 'committed_at_ms']);
  if (Object.keys(complete).some(col => !mutable.has(col) && complete[col] !== verified[col])) return 'incomplete';
  const collectRows = function* (stmt, ...params) {
    const out = [];
    for (const row of stmt.iterate(...params)) { yield* chargeRow(budget); out.push(row); }
    return out;
  };
  const activation = yield* collectRows(
    db.prepare('SELECT producer_id,generation_id,final_sequence FROM sensor_activation_old_watermarks WHERE activation_id=? ORDER BY producer_id,generation_id'),
    complete.activation_id
  );
  const epoch = yield* collectRows(
    db.prepare("SELECT producer_id,generation_id,final_sequence FROM sensor_migration_checkpoint_watermarks WHERE operation_id=? AND phase='epoch-transitioned' ORDER BY producer_id,generation_id"),
    operationId
  );
  const gate = yield* collectRows(
    db.prepare("SELECT producer_id,generation_id,final_sequence FROM sensor_migration_checkpoint_watermarks WHERE operation_id=? AND phase='gate3c-verified' ORDER BY producer_id,generation_id"),
    operationId
  );
  if (!activation.length || JSON.stringify(activation) !== JSON.stringify(epoch) ||
      JSON.stringify(activation) !== JSON.stringify(gate)) {
    return 'incomplete';
  }
  return 'completed';
}

function* inspectTransitionFencesGen(db, budget) {
  const unresolvedNodeIds = new Set();
  const unresolvedScopes = new Set();
  const opsStmt = db.prepare(
    "SELECT operation_id, node_id FROM sensor_assignment_operations WHERE phase IN ('requested','published','acknowledged','switched') OR blocked_code IS NOT NULL"
  );
  const entriesStmt = db.prepare('SELECT terrarium, label FROM sensor_assignment_entries WHERE operation_id=?');
  const probesStmt = db.prepare('SELECT terrarium, label FROM sensor_assignment_request_probes WHERE operation_id=?');
  const resetsStmt = db.prepare('SELECT terrarium, label FROM sensor_assignment_request_resets WHERE operation_id=?');
  for (const op of opsStmt.iterate()) {
    yield* chargeRow(budget);
    unresolvedNodeIds.add(op.node_id);
    for (const stmt of [entriesStmt, probesStmt, resetsStmt]) {
      for (const row of stmt.iterate(op.operation_id)) {
        yield* chargeRow(budget);
        unresolvedScopes.add(`${row.terrarium}\0${row.label}`);
      }
    }
  }
  for (const row of db.prepare('SELECT terrarium, label FROM sensor_assignment_scope_reservations').iterate()) {
    yield* chargeRow(budget);
    unresolvedScopes.add(`${row.terrarium}\0${row.label}`);
  }
  for (const row of db.prepare("SELECT terrarium_id, label FROM sensor_generations WHERE state='staged'").iterate()) {
    yield* chargeRow(budget);
    unresolvedScopes.add(`${row.terrarium_id}\0${row.label}`);
  }
  for (const row of db.prepare("SELECT terrarium_id, recorded_label FROM sensor_logical_series WHERE status='staged'").iterate()) {
    yield* chargeRow(budget);
    unresolvedScopes.add(`${row.terrarium_id}\0${row.recorded_label}`);
  }
  return { unresolvedNodeIds, unresolvedScopes };
}

function* inspectWatermarkGapsGen(db, budget) {
  const gappedGens = new Set();
  const maxEventStmt = db.prepare(
    'SELECT /* physical-authority: read-only sensor retention watermark check */ COALESCE(MAX(sequence), 0) AS val FROM sensor_events WHERE producer_id=? AND generation_id=?'
  );
  const maxGapStmt = db.prepare(
    'SELECT COALESCE(MAX(range_end), 0) AS val FROM sensor_gap_markers WHERE producer_id=? AND generation_id=?'
  );
  const actualMax = (producerId, generationId) => Math.max(
    Number(maxEventStmt.get(producerId, generationId).val),
    Number(maxGapStmt.get(producerId, generationId).val)
  );

  // Check current coverage against final_sequence (not immutable server_max_sequence,
  // which stays at commit time even after a retired generation receives its sealed tail).
  for (const row of db.prepare('SELECT producer_id, generation_id, final_sequence FROM sensor_assignment_closing_watermarks').iterate()) {
    yield* chargeRow(budget);
    const maxSeq = actualMax(row.producer_id, row.generation_id);
    if (maxSeq < row.final_sequence || maxSeq > row.final_sequence) {
      gappedGens.add(`${row.producer_id}\0${row.generation_id}`);
    }
  }
  for (const row of db.prepare('SELECT producer_id, generation_id, final_sequence FROM sensor_activation_old_watermarks').iterate()) {
    yield* chargeRow(budget);
    const maxSeq = actualMax(row.producer_id, row.generation_id);
    if (maxSeq < row.final_sequence || maxSeq > row.final_sequence) {
      gappedGens.add(`${row.producer_id}\0${row.generation_id}`);
    }
  }
  return gappedGens;
}

function* loadMetadataCalibrationRefsGen(db, budget) {
  const refsByScope = new Map();
  const addRef = (tid, label, revId) => {
    if (!revId) return;
    const key = `${tid}\0${label}`;
    if (!refsByScope.has(key)) refsByScope.set(key, new Set());
    refsByScope.get(key).add(revId);
  };
  for (const row of db.prepare(
    'SELECT g.terrarium_id, g.label, gr.calibration_revision_id FROM sensor_generation_revisions gr JOIN sensor_generations g USING(producer_id, generation_id)'
  ).iterate()) {
    yield* chargeRow(budget);
    addRef(row.terrarium_id, row.label, row.calibration_revision_id);
  }
  for (const row of db.prepare(
    'SELECT terrarium, label, old_calibration_revision_id, new_calibration_revision_id FROM sensor_assignment_entries'
  ).iterate()) {
    yield* chargeRow(budget);
    addRef(row.terrarium, row.label, row.old_calibration_revision_id);
    addRef(row.terrarium, row.label, row.new_calibration_revision_id);
  }
  for (const row of db.prepare(
    'SELECT terrarium, label, calibration_revision_id FROM sensor_assignment_closing_watermarks'
  ).iterate()) {
    yield* chargeRow(budget);
    addRef(row.terrarium, row.label, row.calibration_revision_id);
  }
  for (const row of db.prepare(
    'SELECT terrarium_id, label, sentinel_calibration_revision_id FROM sensor_migration_allocations'
  ).iterate()) {
    yield* chargeRow(budget);
    addRef(row.terrarium_id, row.label, row.sentinel_calibration_revision_id);
  }
  return refsByScope;
}

function* loadMigrationPinnedSetGen(db, budget) {
  const pinned = new Set();
  for (const table of ['sensor_migration_premap_exclusions', 'sensor_migration_lineage']) {
    for (const row of db.prepare(`SELECT producer_id, generation_id, sequence FROM ${table}`).iterate()) {
      yield* chargeRow(budget);
      pinned.add(`${row.producer_id}\0${row.generation_id}\0${row.sequence}`);
    }
  }
  return pinned;
}

function makeGenerationEntry(row, nodeUnresolved, unresolvedGap) {
  return {
    producer_id: row.producer_id,
    generation_id: row.generation_id,
    fence: row.fence === null ? null : Number(row.fence),
    purpose: row.purpose,
    state: row.state,
    unresolved_transition: row.state === 'staged' || nodeUnresolved,
    unresolved_gap: unresolvedGap,
    events: []
  };
}

function* buildSeriesScaffoldGen(db, { selectedTerrariumSet, registeredTerrariumSet, unresolvedNodeIds, unresolvedScopes, metadataCalRefs, budget }) {
  const seriesMap = new Map();
  const seriesEntriesByScope = new Map();
  const ensureSeries = (terrariumId, label, seriesId, seriesStatus) => {
    const scopeKey = `${terrariumId}\0${label}`;
    const key = `${scopeKey}\0${seriesId ?? ''}`;
    let entry = seriesMap.get(key);
    if (!entry) {
      entry = {
        terrarium_id: terrariumId,
        label,
        series_id: seriesId ?? null,
        series_status: seriesStatus || (label === 'heater' ? 'heater' : 'active'),
        unregistered_terrarium: Boolean(registeredTerrariumSet && !registeredTerrariumSet.has(terrariumId)),
        unresolved_transition: unresolvedScopes.has(scopeKey),
        unresolved_gap: false,
        config_revisions: [],
        calibration_revisions: [],
        referenced_metadata_calibration_ids: [...(metadataCalRefs.get(scopeKey) || [])],
        generations: [],
        _genMap: new Map()
      };
      seriesMap.set(key, entry);
      if (!seriesEntriesByScope.has(scopeKey)) seriesEntriesByScope.set(scopeKey, []);
      seriesEntriesByScope.get(scopeKey).push(entry);
    }
    return entry;
  };

  const logicalSeriesById = new Map();
  for (const row of db.prepare('SELECT series_id, terrarium_id, recorded_label, status FROM sensor_logical_series ORDER BY terrarium_id, recorded_label, series_id').iterate()) {
    yield* chargeRow(budget);
    logicalSeriesById.set(row.series_id, row);
    if (selectedTerrariumSet && !selectedTerrariumSet.has(row.terrarium_id)) continue;
    ensureSeries(row.terrarium_id, row.recorded_label, row.series_id, row.status);
  }

  const membershipByProducer = new Map();
  for (const row of db.prepare('SELECT series_id, producer_id, terrarium_id, recorded_label FROM sensor_logical_memberships').iterate()) {
    yield* chargeRow(budget);
    membershipByProducer.set(row.producer_id, row);
  }

  const producersById = new Map();
  for (const row of db.prepare('SELECT producer_id, node_id, terrarium_id, label FROM sensor_producers').iterate()) {
    yield* chargeRow(budget);
    producersById.set(row.producer_id, row);
    if (selectedTerrariumSet && !selectedTerrariumSet.has(row.terrarium_id)) continue;
    if (row.label === 'heater') {
      const entry = ensureSeries(row.terrarium_id, 'heater', null, 'heater');
      if (unresolvedNodeIds.has(row.node_id)) entry.unresolved_transition = true;
      continue;
    }
    const m = membershipByProducer.get(row.producer_id);
    if (m) {
      const meta = logicalSeriesById.get(m.series_id);
      const entry = ensureSeries(m.terrarium_id, m.recorded_label, m.series_id, meta?.status || 'active');
      if (unresolvedNodeIds.has(row.node_id)) entry.unresolved_transition = true;
    }
  }

  for (const row of db.prepare('SELECT revision_id, terrarium_id, label, payload_hash FROM sensor_config_revisions ORDER BY revision_id').iterate()) {
    yield* chargeRow(budget);
    if (selectedTerrariumSet && !selectedTerrariumSet.has(row.terrarium_id)) continue;
    for (const entry of seriesEntriesByScope.get(`${row.terrarium_id}\0${row.label}`) || []) {
      entry.config_revisions.push({ revision_id: row.revision_id, payload_hash: row.payload_hash });
    }
  }

  for (const row of db.prepare('SELECT revision_id, terrarium_id, label, payload_hash FROM sensor_calibration_revisions ORDER BY revision_id').iterate()) {
    yield* chargeRow(budget);
    if (selectedTerrariumSet && !selectedTerrariumSet.has(row.terrarium_id)) continue;
    for (const entry of seriesEntriesByScope.get(`${row.terrarium_id}\0${row.label}`) || []) {
      entry.calibration_revisions.push({ revision_id: row.revision_id, payload_hash: row.payload_hash });
    }
  }

  return { seriesMap, ensureSeries, logicalSeriesById, membershipByProducer, producersById };
}

function* readAuthorityTablesGen({ db, selectedTerrariumSet, registeredTerrariumSet, budget }) {
  const maintenanceRow = db.prepare('SELECT operation_id FROM sensor_writer_coordinator WHERE singleton=1').get();
  const migrationState = yield* inspectMigrationStateGen(db, budget);
  const { unresolvedNodeIds, unresolvedScopes } = yield* inspectTransitionFencesGen(db, budget);
  const gappedGens = yield* inspectWatermarkGapsGen(db, budget);
  const metadataCalRefs = yield* loadMetadataCalibrationRefsGen(db, budget);
  const migrationPinned = yield* loadMigrationPinnedSetGen(db, budget);
  const { seriesMap, ensureSeries, logicalSeriesById, membershipByProducer, producersById } = yield* buildSeriesScaffoldGen(db, {
    selectedTerrariumSet, registeredTerrariumSet, unresolvedNodeIds, unresolvedScopes, metadataCalRefs, budget
  });

  const allGenerations = new Map();
  for (const row of db.prepare('SELECT producer_id, generation_id, terrarium_id, label, fence, state, purpose FROM sensor_generations ORDER BY producer_id, generation_id').iterate()) {
    yield* chargeRow(budget);
    const prod = producersById.get(row.producer_id);
    if (!prod || prod.terrarium_id !== row.terrarium_id || prod.label !== row.label) {
      throw schemaInvalidError('live sensor_generations scope does not match producer');
    }
    const genKey = `${row.producer_id}\0${row.generation_id}`;
    const membership = row.label === 'heater' ? null : (membershipByProducer.get(row.producer_id) || null);
    if (row.label !== 'heater' && !membership) {
      if (row.state === 'active') throw schemaInvalidError('active generation producer missing logical membership');
      allGenerations.set(genKey, { terrarium_id: row.terrarium_id, label: row.label, series_id: null });
      continue;
    }
    if (membership && (membership.terrarium_id !== row.terrarium_id || membership.recorded_label !== row.label)) {
      throw schemaInvalidError('live sensor_generations membership scope mismatch');
    }
    const seriesId = membership ? membership.series_id : null;
    allGenerations.set(genKey, { terrarium_id: row.terrarium_id, label: row.label, series_id: seriesId });
    if (selectedTerrariumSet && !selectedTerrariumSet.has(row.terrarium_id)) continue;
    const status = seriesId ? (logicalSeriesById.get(seriesId)?.status || row.state) : 'heater';
    const entry = ensureSeries(row.terrarium_id, row.label, seriesId, status);
    const genObj = makeGenerationEntry(row, unresolvedNodeIds.has(prod.node_id), gappedGens.has(genKey));
    entry._genMap.set(genKey, genObj);
    entry.generations.push(genObj);
  }

  const eventStmt = db.prepare(
    'SELECT /* physical-authority: read-only sensor retention preview inventory */ ' +
    'e.producer_id, e.generation_id, e.sequence, e.payload_hash, e.event_type, e.terrarium_id, e.label, ' +
    'e.config_revision_id, e.calibration_revision_id, e.observed_at_utc, e.original_timestamp, ' +
    'e.source_timezone, e.raw_value, e.raw_unit, e.calibrated_value, e.calibrated_unit, ' +
    'e.heater_state, e.heater_reason, g.range_end AS gap_range_end, g.reason AS gap_reason ' +
    'FROM sensor_events e ' +
    'LEFT JOIN sensor_gap_markers g USING(producer_id, generation_id, sequence) ' +
    'ORDER BY e.producer_id, e.generation_id, e.sequence'
  );
  for (const row of eventStmt.iterate()) {
    yield* chargeRow(budget);
    const genKey = `${row.producer_id}\0${row.generation_id}`;
    const genScope = allGenerations.get(genKey);
    if (!genScope || genScope.terrarium_id !== row.terrarium_id || genScope.label !== row.label) {
      throw schemaInvalidError('live sensor_events scope does not match its generation');
    }
    if (selectedTerrariumSet && !selectedTerrariumSet.has(row.terrarium_id)) continue;
    const entry = seriesMap.get(`${row.terrarium_id}\0${row.label}\0${genScope.series_id ?? ''}`);
    const genObj = entry?._genMap.get(genKey);
    if (!genObj) {
      throw schemaInvalidError('live sensor_events references missing generation scaffold');
    }
    const gapRangeEnd = row.gap_range_end === null ? null : Number(row.gap_range_end);
    const gapReason = row.gap_reason ?? null;
    const contentCheck = verifyRecomputableContentHash('sensor_events', row, {
      gap_range_end: gapRangeEnd,
      gap_reason: gapReason
    });
    if (!contentCheck.valid) {
      throw schemaInvalidError('live sensor_events canonical payload_hash mismatch');
    }
    genObj.events.push({
      sequence: Number(row.sequence),
      payload_hash: row.payload_hash,
      event_type: row.event_type,
      config_revision_id: row.config_revision_id,
      calibration_revision_id: row.calibration_revision_id,
      observed_at_utc: row.observed_at_utc,
      gap_range_end: gapRangeEnd,
      gap_reason: gapReason,
      migration_pinned: migrationPinned.has(`${genKey}\0${row.sequence}`)
    });
  }

  const orphanStmt = db.prepare(
    'SELECT /* physical-authority: read-only sensor retention gap check */ g.producer_id, g.generation_id ' +
    'FROM sensor_gap_markers g LEFT JOIN sensor_events e USING(producer_id, generation_id, sequence) ' +
    "WHERE e.event_type IS NULL OR e.event_type <> 'gap_marker'"
  );
  for (const row of orphanStmt.iterate()) {
    yield* chargeRow(budget);
    const genKey = `${row.producer_id}\0${row.generation_id}`;
    for (const entry of seriesMap.values()) {
      const genObj = entry._genMap.get(genKey);
      if (genObj) genObj.unresolved_gap = true;
    }
  }

  const series = [...seriesMap.values()].map(({ _genMap, ...rest }) => rest);
  return {
    status: series.length ? 'ok' : 'empty',
    fail_closed_reason: null,
    schema_version: 10,
    maintenance_lock_active: Boolean(maintenanceRow),
    migration_state: migrationState,
    active_restore_anchors_count: 0,
    series
  };
}

function* inspectSensorAuthorityInventoryGen(options = {}) {
  const {
    dbPath,
    Database,
    openReadOnlyDb,
    fs = defaultFs,
    os = defaultOs,
    path = defaultPath,
    effectiveUid,
    allowReadOnlyRoot = false,
    selectedTerrariumIds = null,
    registeredTerrariumIds = null,
    maxRows = DEFAULT_MAX_ROWS,
    maxDbBytes = DEFAULT_MAX_DB_BYTES,
    maxDurationMs = 5000,
    deadlineMs,
    nowFn = Date.now
  } = options;

  const budget = makeInventoryBudget({ maxRows, maxDbBytes, maxDurationMs, deadlineMs, nowFn });
  const selectedTerrariumSet = Array.isArray(selectedTerrariumIds) ? new Set(selectedTerrariumIds) : null;
  const registeredTerrariumSet = Array.isArray(registeredTerrariumIds) ? new Set(registeredTerrariumIds) : null;

  let db = null;
  try {
    chargeInventoryBudget(budget);
    const uid = uidOf(effectiveUid);
    if (typeof openReadOnlyDb === 'function') {
      db = openReadOnlyDb();
      if (!db || typeof db.prepare !== 'function' ||
          (db.readonly !== true && db.pragma?.('query_only', { simple: true }) !== 1)) {
        throw new Error('invalid read-only db handle');
      }
      yield* validateAuthorityV10BudgetedGen(db, budget);
    } else {
      db = yield* openAuthoritySnapshotReadOnlyGen({
        dbPath, Database, fs, path, os, uid, allowReadOnlyRoot, budget
      });
    }
    return yield* readAuthorityTablesGen({ db, selectedTerrariumSet, registeredTerrariumSet, budget });
  } catch (error) {
    const reason = error?.code === 'INVENTORY_BUDGET_EXCEEDED'
      ? 'inventory_budget_exceeded'
      : error?.code === 'AUTHORITY_SCHEMA_INVALID'
        ? 'authority_schema_invalid'
        : error?.code === 'AUTHORITY_DB_CHANGED'
          ? 'authority_db_changed'
          : 'authority_db_unreadable';
    return {
      status: reason,
      fail_closed_reason: reason,
      schema_version: null,
      maintenance_lock_active: false,
      migration_state: 'unknown',
      active_restore_anchors_count: 0,
      series: []
    };
  } finally {
    if (db && typeof db.close === 'function') {
      try { db.close(); } catch (_) { /* cleanup */ }
    }
  }
}

function inspectSensorAuthorityInventoryReadOnly(options = {}) {
  return runSync(inspectSensorAuthorityInventoryGen(options));
}

function inspectSensorAuthorityInventoryReadOnlyAsync(options = {}) {
  return runAsync(inspectSensorAuthorityInventoryGen(options), options);
}

function inspectMigrationState(db) {
  return runSync(inspectMigrationStateGen(db, null));
}

function inspectTransitionFences(db) {
  return runSync(inspectTransitionFencesGen(db, null));
}

function inspectWatermarkGaps(db) {
  return runSync(inspectWatermarkGapsGen(db, null));
}

module.exports = {
  inspectSensorAuthorityInventoryReadOnly,
  inspectSensorAuthorityInventoryReadOnlyAsync,
  inspectMigrationState,
  inspectTransitionFences,
  inspectWatermarkGaps
};
