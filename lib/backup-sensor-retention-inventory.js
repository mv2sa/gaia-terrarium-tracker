'use strict';

const defaultFs = require('node:fs');
const defaultOs = require('node:os');
const defaultPath = require('node:path');
const { validateV10 } = require('./sensor-authority-schema-v10');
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

function budgetExceededError() {
  return Object.assign(new Error('budget'), { code: 'INVENTORY_BUDGET_EXCEEDED' });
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

    // Re-verify live DB + WAL identity after copy to reject torn snapshots from concurrent writes.
    if (!sameStat(dbStat, fs.lstatSync(`${root}/${base}`, { bigint: true }))) {
      throw Object.assign(new Error('authority db changed'), { code: 'AUTHORITY_DB_CHANGED' });
    }
    if (walStat) {
      if (!sameStat(walStat, fs.lstatSync(`${root}/${base}-wal`, { bigint: true }))) {
        throw Object.assign(new Error('authority wal changed'), { code: 'AUTHORITY_DB_CHANGED' });
      }
    } else {
      try {
        fs.lstatSync(`${root}/${base}-wal`);
        throw Object.assign(new Error('authority wal appeared'), { code: 'AUTHORITY_DB_CHANGED' });
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    }

    copiedDb = new Database(copyPath, { fileMustExist: true });
    try {
      validateV10(copiedDb, message => {
        throw Object.assign(new Error(message), { code: 'AUTHORITY_SCHEMA_INVALID' });
      });
    } catch (error) {
      if (error?.code === 'AUTHORITY_SCHEMA_INVALID') throw error;
      throw Object.assign(new Error('schema invalid'), { code: 'AUTHORITY_SCHEMA_INVALID' });
    }
    copiedDb.pragma('journal_mode=DELETE');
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

function inspectMigrationState(db) {
  const operations = db.prepare('SELECT DISTINCT operation_id FROM sensor_migration_checkpoints').all();
  if (operations.length === 0) return 'none';
  if (operations.length !== 1) return 'incomplete';
  const operationId = operations[0].operation_id;
  const checkpoints = db.prepare('SELECT * FROM sensor_migration_checkpoints WHERE operation_id=? ORDER BY rowid').all(operationId);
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
  const activation = db.prepare('SELECT producer_id,generation_id,final_sequence FROM sensor_activation_old_watermarks WHERE activation_id=? ORDER BY producer_id,generation_id').all(complete.activation_id);
  const epoch = db.prepare("SELECT producer_id,generation_id,final_sequence FROM sensor_migration_checkpoint_watermarks WHERE operation_id=? AND phase='epoch-transitioned' ORDER BY producer_id,generation_id").all(operationId);
  const gate = db.prepare("SELECT producer_id,generation_id,final_sequence FROM sensor_migration_checkpoint_watermarks WHERE operation_id=? AND phase='gate3c-verified' ORDER BY producer_id,generation_id").all(operationId);
  if (!activation.length || JSON.stringify(activation) !== JSON.stringify(epoch) ||
      JSON.stringify(activation) !== JSON.stringify(gate)) {
    return 'incomplete';
  }
  return 'completed';
}

function inspectTransitionFences(db) {
  const unresolvedNodeIds = new Set();
  const unresolvedScopes = new Set();
  const unresolvedOps = db.prepare(
    "SELECT operation_id, node_id FROM sensor_assignment_operations WHERE phase IN ('requested','published','acknowledged','switched') OR blocked_code IS NOT NULL"
  ).all();
  for (const op of unresolvedOps) {
    unresolvedNodeIds.add(op.node_id);
    for (const row of db.prepare('SELECT terrarium, label FROM sensor_assignment_entries WHERE operation_id=?').all(op.operation_id)) {
      unresolvedScopes.add(`${row.terrarium}\0${row.label}`);
    }
    for (const row of db.prepare('SELECT terrarium, label FROM sensor_assignment_request_probes WHERE operation_id=?').all(op.operation_id)) {
      unresolvedScopes.add(`${row.terrarium}\0${row.label}`);
    }
    for (const row of db.prepare('SELECT terrarium, label FROM sensor_assignment_request_resets WHERE operation_id=?').all(op.operation_id)) {
      unresolvedScopes.add(`${row.terrarium}\0${row.label}`);
    }
  }
  for (const row of db.prepare('SELECT terrarium, label FROM sensor_assignment_scope_reservations').all()) {
    unresolvedScopes.add(`${row.terrarium}\0${row.label}`);
  }
  for (const row of db.prepare("SELECT terrarium_id, label FROM sensor_generations WHERE state='staged'").all()) {
    unresolvedScopes.add(`${row.terrarium_id}\0${row.label}`);
  }
  for (const row of db.prepare("SELECT terrarium_id, recorded_label FROM sensor_logical_series WHERE status='staged'").all()) {
    unresolvedScopes.add(`${row.terrarium_id}\0${row.recorded_label}`);
  }
  return { unresolvedNodeIds, unresolvedScopes };
}

function inspectWatermarkGaps(db) {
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

  for (const row of db.prepare('SELECT producer_id, generation_id, server_max_sequence, final_sequence FROM sensor_assignment_closing_watermarks').all()) {
    if (row.server_max_sequence < row.final_sequence || actualMax(row.producer_id, row.generation_id) < row.final_sequence) {
      gappedGens.add(`${row.producer_id}\0${row.generation_id}`);
    }
  }
  for (const row of db.prepare('SELECT producer_id, generation_id, final_sequence FROM sensor_activation_old_watermarks').all()) {
    if (actualMax(row.producer_id, row.generation_id) < row.final_sequence) {
      gappedGens.add(`${row.producer_id}\0${row.generation_id}`);
    }
  }
  return gappedGens;
}

function loadMetadataCalibrationRefs(db) {
  const refsByScope = new Map();
  const addRef = (tid, label, revId) => {
    if (!revId) return;
    const key = `${tid}\0${label}`;
    if (!refsByScope.has(key)) refsByScope.set(key, new Set());
    refsByScope.get(key).add(revId);
  };
  for (const row of db.prepare(
    'SELECT g.terrarium_id, g.label, gr.calibration_revision_id FROM sensor_generation_revisions gr JOIN sensor_generations g USING(producer_id, generation_id)'
  ).all()) {
    addRef(row.terrarium_id, row.label, row.calibration_revision_id);
  }
  for (const row of db.prepare(
    'SELECT terrarium, label, old_calibration_revision_id, new_calibration_revision_id FROM sensor_assignment_entries'
  ).all()) {
    addRef(row.terrarium, row.label, row.old_calibration_revision_id);
    addRef(row.terrarium, row.label, row.new_calibration_revision_id);
  }
  for (const row of db.prepare(
    'SELECT terrarium, label, calibration_revision_id FROM sensor_assignment_closing_watermarks'
  ).all()) {
    addRef(row.terrarium, row.label, row.calibration_revision_id);
  }
  for (const row of db.prepare(
    'SELECT terrarium_id, label, sentinel_calibration_revision_id FROM sensor_migration_allocations'
  ).all()) {
    addRef(row.terrarium_id, row.label, row.sentinel_calibration_revision_id);
  }
  return refsByScope;
}

function* loadMigrationPinnedSetGen(db, budget) {
  const pinned = new Set();
  for (const table of ['sensor_migration_premap_exclusions', 'sensor_migration_lineage']) {
    const stmt = db.prepare(`SELECT producer_id, generation_id, sequence FROM ${table}`);
    for (const row of stmt.iterate()) {
      budget.rows++;
      yield* checkpoint(budget);
      pinned.add(`${row.producer_id}\0${row.generation_id}\0${row.sequence}`);
    }
  }
  return pinned;
}

function buildSeriesScaffold(db, { selectedTerrariumSet, registeredTerrariumSet, unresolvedNodeIds, unresolvedScopes, metadataCalRefs }) {
  const seriesMap = new Map();
  const ensureSeries = (terrariumId, label, seriesId, seriesStatus) => {
    const key = `${terrariumId}\0${label}`;
    let entry = seriesMap.get(key);
    if (!entry) {
      entry = {
        terrarium_id: terrariumId,
        label,
        series_id: seriesId ?? null,
        series_status: seriesStatus || (label === 'heater' ? 'heater' : 'active'),
        unregistered_terrarium: Boolean(registeredTerrariumSet && !registeredTerrariumSet.has(terrariumId)),
        unresolved_transition: unresolvedScopes.has(key),
        unresolved_gap: false,
        calibration_revisions: [],
        referenced_metadata_calibration_ids: [...(metadataCalRefs.get(key) || [])],
        generations: [],
        _genMap: new Map()
      };
      seriesMap.set(key, entry);
    }
    return entry;
  };

  for (const row of db.prepare('SELECT series_id, terrarium_id, recorded_label, status FROM sensor_logical_series ORDER BY terrarium_id, recorded_label').all()) {
    if (selectedTerrariumSet && !selectedTerrariumSet.has(row.terrarium_id)) continue;
    ensureSeries(row.terrarium_id, row.recorded_label, row.series_id, row.status);
  }

  const producerNodes = new Map();
  for (const row of db.prepare('SELECT producer_id, node_id, terrarium_id, label FROM sensor_producers').all()) {
    producerNodes.set(row.producer_id, row.node_id);
    if (selectedTerrariumSet && !selectedTerrariumSet.has(row.terrarium_id)) continue;
    const entry = ensureSeries(row.terrarium_id, row.label, null, row.label === 'heater' ? 'heater' : 'active');
    if (unresolvedNodeIds.has(row.node_id)) entry.unresolved_transition = true;
  }

  for (const row of db.prepare('SELECT revision_id, terrarium_id, label, payload_hash FROM sensor_calibration_revisions ORDER BY revision_id').all()) {
    if (selectedTerrariumSet && !selectedTerrariumSet.has(row.terrarium_id)) continue;
    const entry = seriesMap.get(`${row.terrarium_id}\0${row.label}`);
    if (entry) entry.calibration_revisions.push({ revision_id: row.revision_id, payload_hash: row.payload_hash });
  }

  return { seriesMap, ensureSeries, producerNodes };
}

function* readAuthorityTablesGen({ db, selectedTerrariumSet, registeredTerrariumSet, budget }) {
  const maintenanceRow = db.prepare('SELECT operation_id FROM sensor_writer_coordinator WHERE singleton=1').get();
  const migrationState = inspectMigrationState(db);
  const { unresolvedNodeIds, unresolvedScopes } = inspectTransitionFences(db);
  const gappedGens = inspectWatermarkGaps(db);
  const metadataCalRefs = loadMetadataCalibrationRefs(db);
  const migrationPinned = yield* loadMigrationPinnedSetGen(db, budget);
  const { seriesMap, ensureSeries, producerNodes } = buildSeriesScaffold(db, {
    selectedTerrariumSet, registeredTerrariumSet, unresolvedNodeIds, unresolvedScopes, metadataCalRefs
  });

  for (const row of db.prepare('SELECT producer_id, generation_id, terrarium_id, label, fence, state, purpose FROM sensor_generations ORDER BY producer_id, generation_id').all()) {
    if (selectedTerrariumSet && !selectedTerrariumSet.has(row.terrarium_id)) continue;
    const entry = ensureSeries(row.terrarium_id, row.label, null, row.label === 'heater' ? 'heater' : row.state);
    const genKey = `${row.producer_id}\0${row.generation_id}`;
    const nodeUnresolved = unresolvedNodeIds.has(producerNodes.get(row.producer_id));
    const genObj = {
      producer_id: row.producer_id,
      generation_id: row.generation_id,
      fence: row.fence === null ? null : Number(row.fence),
      purpose: row.purpose,
      state: row.state,
      unresolved_transition: row.state === 'staged' || nodeUnresolved,
      unresolved_gap: gappedGens.has(genKey),
      events: []
    };
    entry._genMap.set(genKey, genObj);
    entry.generations.push(genObj);
  }

  const eventStmt = db.prepare(
    'SELECT /* physical-authority: read-only sensor retention preview inventory */ ' +
    'e.producer_id, e.generation_id, e.sequence, e.payload_hash, e.event_type, e.terrarium_id, e.label, ' +
    'e.config_revision_id, e.calibration_revision_id, e.observed_at_utc, ' +
    'g.range_end AS gap_range_end, g.reason AS gap_reason ' +
    'FROM sensor_events e ' +
    'LEFT JOIN sensor_gap_markers g USING(producer_id, generation_id, sequence) ' +
    'ORDER BY e.producer_id, e.generation_id, e.sequence'
  );
  for (const row of eventStmt.iterate()) {
    budget.rows++;
    yield* checkpoint(budget);
    if (selectedTerrariumSet && !selectedTerrariumSet.has(row.terrarium_id)) continue;
    const entry = seriesMap.get(`${row.terrarium_id}\0${row.label}`);
    const genKey = `${row.producer_id}\0${row.generation_id}`;
    const genObj = entry?._genMap.get(genKey);
    if (!genObj) continue;
    genObj.events.push({
      sequence: Number(row.sequence),
      payload_hash: row.payload_hash,
      event_type: row.event_type,
      config_revision_id: row.config_revision_id,
      calibration_revision_id: row.calibration_revision_id,
      observed_at_utc: row.observed_at_utc,
      gap_range_end: row.gap_range_end === null ? null : Number(row.gap_range_end),
      gap_reason: row.gap_reason ?? null,
      migration_pinned: migrationPinned.has(`${genKey}\0${row.sequence}`)
    });
  }

  const orphanGap = db.prepare(
    'SELECT /* physical-authority: read-only sensor retention gap check */ g.producer_id, g.generation_id ' +
    'FROM sensor_gap_markers g LEFT JOIN sensor_events e USING(producer_id, generation_id, sequence) ' +
    "WHERE e.event_type IS NULL OR e.event_type <> 'gap_marker'"
  ).all();
  for (const row of orphanGap) {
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
      try {
        validateV10(db, message => {
          throw Object.assign(new Error(message), { code: 'AUTHORITY_SCHEMA_INVALID' });
        });
      } catch (error) {
        if (error?.code === 'AUTHORITY_SCHEMA_INVALID') throw error;
        throw Object.assign(new Error('schema invalid'), { code: 'AUTHORITY_SCHEMA_INVALID' });
      }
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

module.exports = {
  inspectSensorAuthorityInventoryReadOnly,
  inspectSensorAuthorityInventoryReadOnlyAsync,
  inspectMigrationState,
  inspectTransitionFences,
  inspectWatermarkGaps
};
