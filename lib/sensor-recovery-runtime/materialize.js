'use strict';

const crypto = require('crypto');
const nodeFs = require('fs');
const path = require('path');
const { validateDlaSchema } = require('../sensor-authority-dla/schema');
const { preparePurposeHistory, copyPurposeHistory } = require('./materialize-purpose');
const {
  createRecoveryRuntimeSchema,
  validateRecoveryRuntimeSchema
} = require('./schema');
const { openSensorRecoveryRuntime } = require('./open');
const {
  assertPrivateDirectory,
  assertPrivateRegularFile,
  createExclusivePrivateFile
} = require('./files');
const { readVerifiedDlaSourceIdentity, validateRecoveryProvenance } = require('./provenance');
const {
  recordRecoveryProvenance,
  recordVerifiedMaterialization
} = require('./ledger');
const {
  initRecoveryEpoch,
  getRecoveryEpoch
} = require('./epoch');
const {
  ERROR_CODES,
  createR1Error
} = require('./errors');

function sha256Hex(data) {
  const buf = Buffer.from(data, 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function resolveR1Handle({ r1Path, target, Database, fsImpl }) {
  let targetObj = null;
  if (typeof target === 'object' && target !== null) {
    targetObj = target;
  } else if (typeof r1Path === 'object' && r1Path !== null) {
    targetObj = r1Path;
  }

  let dbPath = null;
  if (targetObj && typeof targetObj.dbPath === 'string') {
    dbPath = targetObj.dbPath;
  } else if (targetObj && typeof targetObj.name === 'string' && targetObj.name !== ':memory:') {
    dbPath = targetObj.name;
  } else if (typeof r1Path === 'string') {
    dbPath = r1Path;
  } else if (typeof target === 'string') {
    dbPath = target;
  }

  if (targetObj && typeof targetObj.prepare === 'function' && !dbPath) {
    if (targetObj.name !== ':memory:') {
      throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'Existing database handles must expose a file path and be reopened through the hardened R1 opener.', 400);
    }
    if (isPristineDatabase(targetObj)) {
      createRecoveryRuntimeSchema(targetObj);
    } else {
      validateRecoveryRuntimeSchema(targetObj);
    }
    return targetObj;
  }

  if (!dbPath) {
    throw createR1Error(
      ERROR_CODES.R1_MATERIALIZATION_FAILED,
      'Valid r1Path or target handle must be provided to materializeR1.',
      400
    );
  }

  if (!Database || typeof Database !== 'function') {
    throw createR1Error(
      ERROR_CODES.R1_MATERIALIZATION_FAILED,
      'Database constructor must be provided to materializeR1.',
      500
    );
  }

  if (dbPath === ':memory:') {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    return db;
  }

  if (!path.isAbsolute(dbPath) || path.normalize(dbPath) !== dbPath) {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'R1 path must be absolute and normalized.', 400);
  }

  let created = null;
  let existingStat = null;
  try {
    const stat = fsImpl.lstatSync(dbPath);
    existingStat = assertPrivateRegularFile(dbPath, fsImpl, { dev: stat.dev, ino: stat.ino });
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    const dir = path.dirname(dbPath);
    assertPrivateDirectory(dir, fsImpl);
    created = createExclusivePrivateFile(dbPath, fsImpl);
    fsImpl.closeSync(created.fd);
  }

  if (created) {
    let initializer;
    try {
      assertPrivateRegularFile(dbPath, fsImpl, created);
      initializer = new Database(dbPath, { fileMustExist: true });
      createRecoveryRuntimeSchema(initializer);
      initializer.close();
      initializer = null;
      assertPrivateRegularFile(dbPath, fsImpl, created);
    } catch (err) {
      if (initializer) {
        try { initializer.close(); } catch (_) {}
      }
      try {
        assertPrivateRegularFile(dbPath, fsImpl, created);
        fsImpl.unlinkSync(dbPath);
      } catch (_) {
        // Preserve the failure; only our exact newly allocated inode may be removed.
      }
      throw err;
    }
  }

  // A caller may explicitly open a newly allocated, still-empty SQLite file
  // before handing it to the materializer. Adopt only that exact pristine
  // handle after rechecking its private path and inode; foreign databases are
  // never schema-initialized merely because their R1 identity is absent.
  if (!created && existingStat && targetObj && typeof targetObj.prepare === 'function' &&
      targetObj.name === dbPath && isPristineDatabase(targetObj)) {
    assertPrivateDirectory(path.dirname(dbPath), fsImpl);
    if (fsImpl.realpathSync(dbPath) !== dbPath) {
      throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'New R1 target path must be canonical.', 400);
    }
    assertPrivateRegularFile(dbPath, fsImpl, existingStat);
    createRecoveryRuntimeSchema(targetObj);
    assertPrivateRegularFile(dbPath, fsImpl, existingStat);
  }

  // Existing files are always opened through the R1-only hardened opener. In
  // particular, never make a V10, DLA, or foreign SQLite file look like R1.
  return openSensorRecoveryRuntime({ dbPath, Database, fs: fsImpl });
}

function isPristineDatabase(db) {
  if (db.pragma('application_id', { simple: true }) !== 0 || db.pragma('user_version', { simple: true }) !== 0) return false;
  const objects = db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
  const integrity = db.pragma('integrity_check');
  const foreignKeys = db.pragma('foreign_key_check');
  return objects === undefined && integrity.length === 1 && integrity[0].integrity_check === 'ok' && foreignKeys.length === 0;
}

function copyRevisions(dla, r1) {
  let changes = 0;
  const configRows = dla.prepare(
    'SELECT revision_id, terrarium_id, label, payload_json, payload_hash, created_at_ms FROM sensor_config_revisions ORDER BY rowid'
  ).all();

  const insertConfig = r1.prepare(
    'INSERT OR IGNORE INTO sensor_config_revisions (revision_id, terrarium_id, label, payload_json, payload_hash, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)'
  );

  for (const row of configRows) {
    const computed = sha256Hex(row.payload_json);
    if (computed !== row.payload_hash) {
      throw createR1Error(
        ERROR_CODES.R1_MATERIALIZATION_FAILED,
        `Config revision ${row.revision_id} payload_hash mismatch: expected ${row.payload_hash}, computed ${computed}`,
        409
      );
    }
    const info = insertConfig.run(
      row.revision_id,
      row.terrarium_id,
      row.label,
      row.payload_json,
      row.payload_hash,
      row.created_at_ms
    );
    changes += info.changes;
  }

  const calibRows = dla.prepare(
    'SELECT revision_id, terrarium_id, label, payload_json, payload_hash, created_at_ms FROM sensor_calibration_revisions ORDER BY rowid'
  ).all();

  const insertCalib = r1.prepare(
    'INSERT OR IGNORE INTO sensor_calibration_revisions (revision_id, terrarium_id, label, payload_json, payload_hash, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)'
  );

  for (const row of calibRows) {
    const computed = sha256Hex(row.payload_json);
    if (computed !== row.payload_hash) {
      throw createR1Error(
        ERROR_CODES.R1_MATERIALIZATION_FAILED,
        `Calibration revision ${row.revision_id} payload_hash mismatch: expected ${row.payload_hash}, computed ${computed}`,
        409
      );
    }
    const info = insertCalib.run(
      row.revision_id,
      row.terrarium_id,
      row.label,
      row.payload_json,
      row.payload_hash,
      row.created_at_ms
    );
    changes += info.changes;
  }

  return changes;
}

function copyTopology(dla, r1) {
  let changes = 0;

  const producers = dla.prepare(
    'SELECT producer_id, node_id, terrarium_id, label, created_at_ms FROM sensor_producers ORDER BY rowid'
  ).all();
  const insertProducer = r1.prepare(
    'INSERT OR IGNORE INTO sensor_producers (producer_id, node_id, terrarium_id, label, created_at_ms) VALUES (?, ?, ?, ?, ?)'
  );
  for (const p of producers) {
    const info = insertProducer.run(p.producer_id, p.node_id, p.terrarium_id, p.label, p.created_at_ms);
    changes += info.changes;
  }

  const generations = dla.prepare(
    'SELECT producer_id, generation_id, terrarium_id, label, fence, state, purpose, created_at_ms FROM sensor_generations ORDER BY rowid'
  ).all();
  const insertGen = r1.prepare(
    'INSERT OR IGNORE INTO sensor_generations (producer_id, generation_id, terrarium_id, label, fence, state, purpose, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  for (const g of generations) {
    const info = insertGen.run(g.producer_id, g.generation_id, g.terrarium_id, g.label, g.fence, g.state, g.purpose, g.created_at_ms);
    changes += info.changes;
  }

  const genRevs = dla.prepare(
    'SELECT producer_id, generation_id, config_revision_id, calibration_revision_id, created_at_ms FROM sensor_generation_revisions ORDER BY rowid'
  ).all();
  const insertGenRev = r1.prepare(
    'INSERT OR IGNORE INTO sensor_generation_revisions (producer_id, generation_id, config_revision_id, calibration_revision_id, created_at_ms) VALUES (?, ?, ?, ?, ?)'
  );
  for (const gr of genRevs) {
    const info = insertGenRev.run(gr.producer_id, gr.generation_id, gr.config_revision_id, gr.calibration_revision_id, gr.created_at_ms);
    changes += info.changes;
  }

  const provAcks = dla.prepare(
    'SELECT producer_id, generation_id, node_id, terrarium_id, label, fence, config_revision_id, calibration_revision_id, acknowledged_at_ms FROM sensor_provisioning_acknowledgments ORDER BY rowid'
  ).all();
  const insertProvAck = r1.prepare(
    'INSERT OR IGNORE INTO sensor_provisioning_acknowledgments (producer_id, generation_id, node_id, terrarium_id, label, fence, config_revision_id, calibration_revision_id, acknowledged_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  for (const pa of provAcks) {
    const info = insertProvAck.run(pa.producer_id, pa.generation_id, pa.node_id, pa.terrarium_id, pa.label, pa.fence, pa.config_revision_id, pa.calibration_revision_id, pa.acknowledged_at_ms);
    changes += info.changes;
  }

  const stagedAcks = dla.prepare(
    'SELECT producer_id, generation_id, node_id, terrarium_id, label, fence, config_revision_id, calibration_revision_id, acknowledged_at_ms FROM sensor_staged_acknowledgments ORDER BY rowid'
  ).all();
  const insertStagedAck = r1.prepare(
    'INSERT OR IGNORE INTO sensor_staged_acknowledgments (producer_id, generation_id, node_id, terrarium_id, label, fence, config_revision_id, calibration_revision_id, acknowledged_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  for (const sa of stagedAcks) {
    const info = insertStagedAck.run(sa.producer_id, sa.generation_id, sa.node_id, sa.terrarium_id, sa.label, sa.fence, sa.config_revision_id, sa.calibration_revision_id, sa.acknowledged_at_ms);
    changes += info.changes;
  }

  return changes;
}

function copyEventsAndMarkers(dla, r1) {
  let changes = 0;

  const rowidCol = 'event_rowid';
  const events = dla.prepare(
    `SELECT ${rowidCol} AS event_rowid, producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason FROM sensor_events ORDER BY ${rowidCol}`
  ).all();

  const insertEvent = r1.prepare(
    'INSERT OR IGNORE INTO sensor_events (rowid, producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );

  for (const e of events) {
    const info = insertEvent.run(
      e.event_rowid,
      e.producer_id,
      e.generation_id,
      e.sequence,
      e.payload_hash,
      e.event_type,
      e.terrarium_id,
      e.label,
      e.config_revision_id,
      e.calibration_revision_id,
      e.observed_at_utc,
      e.original_timestamp,
      e.source_timezone,
      e.received_at_utc,
      e.raw_value,
      e.raw_unit,
      e.calibrated_value,
      e.calibrated_unit,
      e.heater_state,
      e.heater_reason
    );
    changes += info.changes;
  }

  const markers = dla.prepare(
    'SELECT producer_id, generation_id, sequence, range_end, reason FROM sensor_gap_markers ORDER BY rowid'
  ).all();

  const insertMarker = r1.prepare(
    'INSERT OR IGNORE INTO sensor_gap_markers (producer_id, generation_id, sequence, range_end, reason) VALUES (?, ?, ?, ?, ?)'
  );

  for (const m of markers) {
    const info = insertMarker.run(
      m.producer_id,
      m.generation_id,
      m.sequence,
      m.range_end,
      m.reason
    );
    changes += info.changes;
  }

  return changes;
}

function copyExclusions(dla, r1) {
  let changes = 0;
  const rows = dla.prepare(
    'SELECT producer_id, generation_id, sequence, payload_hash, event_type FROM sensor_migration_premap_exclusions ORDER BY rowid'
  ).all();

  const insertExclusion = r1.prepare(
    'INSERT OR IGNORE INTO sensor_recovery_event_exclusions (producer_id, generation_id, sequence, payload_hash, event_type) VALUES (?, ?, ?, ?, ?)'
  );

  for (const row of rows) {
    const info = insertExclusion.run(
      row.producer_id,
      row.generation_id,
      row.sequence,
      row.payload_hash,
      row.event_type
    );
    changes += info.changes;
  }

  return changes;
}

function copyLogicalEvidence(dla, r1) {
  let changes = 0;
  const purposeHistory = preparePurposeHistory(dla, r1);
  changes += copyPurposeHistory(r1, purposeHistory);

  const mems = dla.prepare(
    'SELECT series_id, producer_id, terrarium_id, recorded_label, reason, linked_at_ms FROM sensor_logical_memberships ORDER BY rowid'
  ).all();
  const insertMem = r1.prepare(
    'INSERT OR IGNORE INTO sensor_logical_memberships (series_id, producer_id, terrarium_id, recorded_label, reason, linked_at_ms) VALUES (?, ?, ?, ?, ?, ?)'
  );
  for (const m of mems) {
    const info = insertMem.run(m.series_id, m.producer_id, m.terrarium_id, m.recorded_label, m.reason, m.linked_at_ms);
    changes += info.changes;
  }

  const res = dla.prepare(
    'SELECT terrarium_id, name, series_id, reserved_at_ms FROM sensor_logical_name_reservations ORDER BY rowid'
  ).all();
  const insertRes = r1.prepare(
    'INSERT OR IGNORE INTO sensor_logical_name_reservations (terrarium_id, name, series_id, reserved_at_ms) VALUES (?, ?, ?, ?)'
  );
  for (const r of res) {
    const info = insertRes.run(r.terrarium_id, r.name, r.series_id, r.reserved_at_ms);
    changes += info.changes;
  }

  const evts = dla.prepare(
    'SELECT event_id, operation_id, series_id, prior_name, new_name, prior_version, new_version, request_sha256, created_at_ms, entry_sha256 FROM sensor_logical_name_events ORDER BY rowid'
  ).all();
  const insertEvt = r1.prepare(
    'INSERT OR IGNORE INTO sensor_logical_name_events (event_id, operation_id, series_id, prior_name, new_name, prior_version, new_version, request_sha256, created_at_ms, entry_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  for (const e of evts) {
    const info = insertEvt.run(e.event_id, e.operation_id, e.series_id, e.prior_name, e.new_name, e.prior_version, e.new_version, e.request_sha256, e.created_at_ms, e.entry_sha256);
    changes += info.changes;
  }

  const apps = dla.prepare(
    'SELECT document_sha256, operation_id, archive_version, result_blob, result_hash, applied_at_ms FROM sensor_logical_import_applications ORDER BY rowid'
  ).all();
  const insertApp = r1.prepare(
    'INSERT OR IGNORE INTO sensor_logical_import_applications (document_sha256, operation_id, archive_version, result_blob, result_hash, applied_at_ms) VALUES (?, ?, ?, ?, ?, ?)'
  );
  for (const a of apps) {
    const info = insertApp.run(a.document_sha256, a.operation_id, a.archive_version, a.result_blob, a.result_hash, a.applied_at_ms);
    changes += info.changes;
  }

  const renames = dla.prepare(
    'SELECT operation_id, series_id, request_sha256, result, name, name_version, created_at_ms FROM sensor_logical_rename_requests ORDER BY rowid'
  ).all();
  const insertRename = r1.prepare(
    'INSERT OR IGNORE INTO sensor_logical_rename_requests (operation_id, series_id, request_sha256, result, name, name_version, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  for (const rn of renames) {
    const info = insertRename.run(rn.operation_id, rn.series_id, rn.request_sha256, rn.result, rn.name, rn.name_version, rn.created_at_ms);
    changes += info.changes;
  }

  return changes;
}

function auditPostMaterialization(r1) {
  const credCount = r1.prepare('SELECT count(*) c FROM sensor_node_credentials').get().c;
  if (credCount !== 0) {
    throw createR1Error(
      ERROR_CODES.R1_MATERIALIZATION_FAILED,
      `sensor_node_credentials must remain empty after materialization, found ${credCount} rows.`,
      500
    );
  }

  const ic = r1.pragma('integrity_check');
  if (!ic.length || ic[0].integrity_check !== 'ok') {
    throw createR1Error(
      ERROR_CODES.R1_MATERIALIZATION_FAILED,
      `Integrity check failed: ${JSON.stringify(ic)}`,
      500
    );
  }

  const fk = r1.pragma('foreign_key_check');
  if (fk.length > 0) {
    throw createR1Error(
      ERROR_CODES.R1_MATERIALIZATION_FAILED,
      `Foreign key check failed: ${JSON.stringify(fk)}`,
      500
    );
  }
}

function materializeR1(options = {}) {
  const {
    dla,
    dlaPath,
    sourceIdentity: inputSourceIdentity,
    r1Path,
    target,
    fs: fsImpl = nodeFs,
    Database,
    now = Date.now,
    step = () => {}
  } = options;

  if (!dla || typeof dla.prepare !== 'function') {
    throw createR1Error(
      ERROR_CODES.R1_MATERIALIZATION_FAILED,
      'Valid DLA database handle must be provided to materializeR1.',
      400
    );
  }
  validateDlaSchema(dla, { checkIntegrity: true, checkForeignKeys: true });
  if (inputSourceIdentity === undefined) {
    throw createR1Error(ERROR_CODES.R1_MATERIALIZATION_FAILED, 'Verified DLA source identity is required to materialize R1.', 409);
  }
  const requestedIdentity = validateRecoveryProvenance(inputSourceIdentity);
  const sourceIdentity = readVerifiedDlaSourceIdentity(dla, dlaPath, { fs: fsImpl });
  if (requestedIdentity.recoveryId !== sourceIdentity.recoveryId ||
      requestedIdentity.archiveSha256 !== sourceIdentity.archiveSha256 ||
      requestedIdentity.dlaRootSha256 !== sourceIdentity.dlaRootSha256 ||
      requestedIdentity.jobId !== sourceIdentity.jobId) {
    throw createR1Error(ERROR_CODES.R1_MATERIALIZATION_FAILED, 'Requested source identity does not match verified DLA provenance.', 409);
  }

  const r1 = resolveR1Handle({ r1Path, target, Database, fsImpl });

  step('r1-handle-resolved', r1);

  initRecoveryEpoch(r1, { phase: 'materialized', now });
  const epoch = getRecoveryEpoch(r1);
  if (epoch.phase !== 'materialized') {
    throw createR1Error(
      ERROR_CODES.R1_MATERIALIZATION_FAILED,
      `Cannot materialize R1 while recovery epoch phase is '${epoch.phase}'; must be 'materialized'.`,
      409
    );
  }

  step('epoch-materialized', r1);

  let newRows = 0;
  r1.pragma('foreign_keys = ON');

  const executeMaterialize = r1.transaction(() => {
    newRows += copyRevisions(dla, r1);
    step('revisions-copied', r1);

    newRows += copyTopology(dla, r1);
    step('topology-copied', r1);

    newRows += copyEventsAndMarkers(dla, r1);
    step('events-copied', r1);

    newRows += copyExclusions(dla, r1);
    step('exclusions-copied', r1);

    newRows += copyLogicalEvidence(dla, r1);
    step('logical-copied', r1);

    auditPostMaterialization(r1);
    recordRecoveryProvenance(r1, sourceIdentity);
    recordVerifiedMaterialization(r1, { sourceIdentity, now });
    step('materialization-audited', r1);
  });

  executeMaterialize();

  return Object.freeze({
    success: true,
    r1,
    newRows,
    epoch: getRecoveryEpoch(r1),
    sourceIdentity
  });
}

module.exports = {
  materializeR1
};
