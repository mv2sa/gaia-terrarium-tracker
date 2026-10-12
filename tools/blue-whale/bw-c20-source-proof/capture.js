'use strict';

const path = require('path');
const specData = require('../../../lib/sensor-authority-dla/spec.json');
const { DESCRIPTORS } = require('../../../lib/sensor-authority-dla/archive-contract');
const { encodeRow } = require('../../../lib/sensor-authority-dla/codec');
const { sha256, canonicalBytes } = require('../../../lib/sensor-logical-series-canonical');
const { canonicalPurposeRequest } = require('../../../lib/sensor-authority-schema-v10');
const { admitWitness, matchIdentities } = require('./admission');
const {
  EXERCISED_TABLES,
  PK_COLUMNS,
  computeSchemaDigest,
  computeSourceIdentity,
  computeDbIdentity
} = require('./witness');

function createCaptureError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function validateAndFoldClassB(db, witness, parentCut) {
  let metadataChecks = 0;
  let hashChecksRun = 0;
  let seriesTipChecked = false;
  let classBPointChecked = false;

  const parentTips = parentCut.seriesTips;
  const updatedTips = Object.fromEntries(Object.entries(parentTips).map(([id, tip]) => [id, { ...tip }]));

  // Group events by series_id
  const purposeEventsBySeries = new Map();
  const nameEventsBySeries = new Map();

  for (const change of witness.changes) {
    if (change.operation === 'delete') continue;

    if (change.table === 'sensor_logical_purpose_events') {
      metadataChecks++;
      classBPointChecked = true;
      const event = db.prepare(`
        SELECT event_id, operation_id, series_id, prior_purpose, new_purpose, prior_version, new_version, request_sha256, created_at_ms, entry_sha256
        FROM sensor_logical_purpose_events
        WHERE event_id = ?
      `).get(change.key.event_id);

      if (!event) {
        throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', `Purpose event ${change.key.event_id} not found in database`);
      }

      if (!purposeEventsBySeries.has(event.series_id)) {
        purposeEventsBySeries.set(event.series_id, []);
      }
      purposeEventsBySeries.get(event.series_id).push(event);
    } else if (change.table === 'sensor_logical_name_events') {
      metadataChecks++;
      classBPointChecked = true;
      const event = db.prepare(`
        SELECT event_id, operation_id, series_id, prior_name, new_name, prior_version, new_version, request_sha256, created_at_ms, entry_sha256
        FROM sensor_logical_name_events
        WHERE event_id = ?
      `).get(change.key.event_id);

      if (!event) {
        throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', `Name event ${change.key.event_id} not found in database`);
      }

      if (!nameEventsBySeries.has(event.series_id)) {
        nameEventsBySeries.set(event.series_id, []);
      }
      nameEventsBySeries.get(event.series_id).push(event);
    }
  }

  // Fold and validate purpose transitions in order per series
  for (const [seriesId, events] of purposeEventsBySeries.entries()) {
    events.sort((a, b) => a.prior_version - b.prior_version);

    const baseTip = parentTips[seriesId];
    if (!baseTip) throw createCaptureError('CAPTURE_TRUST_INPUT_REQUIRED', 'Purpose transition has no trusted parent tip');
    let currentVersion = baseTip.purpose_version;
    let currentPurpose = baseTip.purpose;

    for (const event of events) {
      if (event.prior_version !== currentVersion) {
        throw createCaptureError(
          'CLASS_B_INTEGRITY_VIOLATION',
          `Purpose event prior_version gap: expected ${currentVersion}, got ${event.prior_version}`
        );
      }
      if (event.prior_purpose !== currentPurpose) {
        throw createCaptureError(
          'CLASS_B_INTEGRITY_VIOLATION',
          `Purpose event prior_purpose mismatch: expected ${currentPurpose}, got ${event.prior_purpose}`
        );
      }
      if (event.new_version !== event.prior_version + 1) {
        throw createCaptureError(
          'CLASS_B_INTEGRITY_VIOLATION',
          `Purpose event new_version must be prior_version + 1`
        );
      }

      // Entry hash verification
      const eventPayload = {
        event_id: event.event_id,
        operation_id: event.operation_id,
        series_id: event.series_id,
        prior_purpose: event.prior_purpose,
        new_purpose: event.new_purpose,
        prior_version: event.prior_version,
        new_version: event.new_version,
        request_sha256: event.request_sha256,
        created_at_ms: event.created_at_ms
      };
      const expectedEntryHash = sha256(canonicalBytes(eventPayload));
      hashChecksRun++;
      if (event.entry_sha256 !== expectedEntryHash) {
        throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', 'Purpose event entry_sha256 mismatch');
      }

      // Match request
      const req = db.prepare(`
        SELECT operation_id, series_id, base_purpose_version, purpose, request_blob, request_sha256, result, purpose_version, created_at_ms
        FROM sensor_logical_purpose_requests
        WHERE operation_id = ?
      `).get(event.operation_id);

      if (!req) {
        throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', `Missing purpose request for event ${event.event_id}`);
      }
      if (req.series_id !== event.series_id || req.request_sha256 !== event.request_sha256 ||
          req.base_purpose_version !== event.prior_version || req.purpose_version !== event.new_version ||
          req.purpose !== event.new_purpose || req.created_at_ms !== event.created_at_ms) {
        throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', 'Purpose event does not link correctly to purpose request');
      }

      hashChecksRun++;
      const reqBlobHash = sha256(req.request_blob);
      if (reqBlobHash !== req.request_sha256) {
        throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', 'Purpose request blob hash mismatch');
      }

      let parsed;
      try {
        parsed = JSON.parse(req.request_blob.toString('utf8'));
      } catch (_) {
        throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', 'Purpose request blob is not valid JSON');
      }

      const canonicalReq = canonicalPurposeRequest(parsed);
      if (canonicalReq.sha256 !== req.request_sha256 ||
          canonicalReq.value.series_id !== req.series_id ||
          canonicalReq.value.base_purpose_version !== req.base_purpose_version ||
          canonicalReq.value.purpose !== req.purpose) {
        throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', 'Purpose request canonical document mismatch');
      }

      currentVersion = event.new_version;
      currentPurpose = event.new_purpose;
    }

    // Compare with current series table tip in database
    const seriesRow = db.prepare('SELECT series_id, purpose, purpose_version FROM sensor_logical_series WHERE series_id = ?').get(seriesId);
    if (!seriesRow) {
      throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', `Series ${seriesId} not found`);
    }
    if (seriesRow.purpose_version !== currentVersion || seriesRow.purpose !== currentPurpose) {
      throw createCaptureError(
        'CLASS_B_INTEGRITY_VIOLATION',
        `Folded purpose tip (version ${currentVersion}, purpose ${currentPurpose}) does not match current series state (version ${seriesRow.purpose_version}, purpose ${seriesRow.purpose})`
      );
    }
    seriesTipChecked = true;
    updatedTips[seriesId].purpose = currentPurpose;
    updatedTips[seriesId].purpose_version = currentVersion;
  }

  // Fold and validate rename transitions in order per series
  for (const [seriesId, events] of nameEventsBySeries.entries()) {
    events.sort((a, b) => a.prior_version - b.prior_version);

    const baseTip = parentTips[seriesId];
    if (!baseTip) throw createCaptureError('CAPTURE_TRUST_INPUT_REQUIRED', 'Name transition has no trusted parent tip');
    let currentVersion = baseTip.name_version;
    let currentName = baseTip.name;

    for (const event of events) {
      if (event.prior_version !== currentVersion) {
        throw createCaptureError(
          'CLASS_B_INTEGRITY_VIOLATION',
          `Name event prior_version gap: expected ${currentVersion}, got ${event.prior_version}`
        );
      }
      if (event.prior_name !== currentName) {
        throw createCaptureError(
          'CLASS_B_INTEGRITY_VIOLATION',
          `Name event prior_name mismatch: expected ${currentName}, got ${event.prior_name}`
        );
      }
      if (event.new_version !== event.prior_version + 1) {
        throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', 'Name event new_version must be prior_version + 1');
      }

      const eventPayload = {
        event_id: event.event_id,
        operation_id: event.operation_id,
        series_id: event.series_id,
        prior_name: event.prior_name,
        new_name: event.new_name,
        prior_version: event.prior_version,
        new_version: event.new_version,
        request_sha256: event.request_sha256,
        created_at_ms: event.created_at_ms
      };
      const expectedEntryHash = sha256(canonicalBytes(eventPayload));
      hashChecksRun++;
      if (event.entry_sha256 !== expectedEntryHash) {
        throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', 'Name event entry_sha256 mismatch');
      }

      const req = db.prepare(`
        SELECT operation_id, series_id, request_sha256, result, name, name_version, created_at_ms
        FROM sensor_logical_rename_requests
        WHERE operation_id = ?
      `).get(event.operation_id);

      if (!req) {
        throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', `Missing rename request for event ${event.event_id}`);
      }
      if (req.series_id !== event.series_id || req.request_sha256 !== event.request_sha256 ||
          req.name !== event.new_name || req.name_version !== event.new_version ||
          req.result !== 'renamed') {
        throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', 'Name event does not link correctly to rename request');
      }

      // Validate name reservation
      const seriesRow = db.prepare('SELECT terrarium_id FROM sensor_logical_series WHERE series_id = ?').get(seriesId);
      if (seriesRow) {
        const reservation = db.prepare('SELECT series_id FROM sensor_logical_name_reservations WHERE terrarium_id = ? AND name = ?').get(seriesRow.terrarium_id, event.new_name);
        if (!reservation || reservation.series_id !== seriesId) {
          throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', `Name reservation missing or owner mismatch for ${event.new_name}`);
        }
      }

      currentVersion = event.new_version;
      currentName = event.new_name;
    }

    const seriesRow = db.prepare('SELECT series_id, name, name_version FROM sensor_logical_series WHERE series_id = ?').get(seriesId);
    if (!seriesRow) {
      throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', `Series ${seriesId} not found`);
    }
    if (seriesRow.name_version !== currentVersion || seriesRow.name !== currentName) {
      throw createCaptureError(
        'CLASS_B_INTEGRITY_VIOLATION',
        `Folded name tip (version ${currentVersion}, name ${currentName}) does not match current series state (version ${seriesRow.name_version}, name ${seriesRow.name})`
      );
    }
    seriesTipChecked = true;
    updatedTips[seriesId].name = currentName;
    updatedTips[seriesId].name_version = currentVersion;
  }

  for (const change of witness.changes.filter(c => c.table === 'sensor_logical_series')) {
    if (change.operation !== 'update') throw createCaptureError('CAPTURE_UNSUPPORTED_SERIES_CHANGE', 'This experiment supports fixed-cardinality existing series only');
    const tip = updatedTips[change.key.series_id];
    if (!tip) throw createCaptureError('CAPTURE_TRUST_INPUT_REQUIRED', 'Changed series has no trusted parent tip');
    const row = db.prepare('SELECT series_id, purpose, purpose_version, name, name_version FROM sensor_logical_series WHERE series_id = ?').get(change.key.series_id);
    metadataChecks++;
    if (!row || ['purpose', 'purpose_version', 'name', 'name_version'].some(field => row[field] !== tip[field])) {
      throw createCaptureError('CLASS_B_INTEGRITY_VIOLATION', 'Series update is not justified by witnessed transitions from the trusted tip');
    }
    seriesTipChecked = true;
  }

  return {
    metadataChecks,
    hashChecksRun,
    seriesTipChecked,
    classBPointChecked,
    updatedTips
  };
}

function captureAuthorityDelta({
  db,
  witness,
  context,
  parentCut,
  containedSourceRoots = null,
  onDuringCapture = null
} = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof db.pragma !== 'function') {
    throw createCaptureError('CAPTURE_INVALID_DB', 'A valid database handle is required');
  }

  if (!parentCut || typeof parentCut !== 'object') {
    throw createCaptureError('CAPTURE_PARENT_CUT_REQUIRED', 'An explicit trusted parent cut is required');
  }
  if (!containedSourceRoots || ['root', 'appDir', 'mediaDir', 'dbPath'].some(key => typeof containedSourceRoots[key] !== 'string' || !path.isAbsolute(containedSourceRoots[key]))) {
    throw createCaptureError('CAPTURE_SOURCE_ROOTS_REQUIRED', 'Explicit contained source roots are mandatory');
  }

  // 1. Witness admission check with parent cut and filesystem drift validation
  const admission = admitWitness({
    witness,
    context,
    lastCut: parentCut,
    containedSourceRoots,
    freshSourceCheck: true
  });

  // Replay check
  if (admission.replay) {
    if (db.pragma('user_version', { simple: true }) !== 10 || computeSchemaDigest(db) !== context.schemaDigest) {
      throw createCaptureError('CAPTURE_SCHEMA_MISMATCH', 'Replay cannot skip current schema admission');
    }
    return {
      tableChanges: {},
      nextCut: parentCut,
      accounting: {
        rowsRead: 0,
        cellsRead: 0,
        pointQueriesRun: 0,
        metadataChecks: 2,
        hashChecksRun: 0,
        namedEnvelope: {
          seriesTipChecked: false,
          schemaChecked: true,
          classBPointChecked: false
        },
        fixtureOnlyIndexes: []
      }
    };
  }

  // 2. Read-only transaction boundary for consistent capture queries
  db.prepare('BEGIN DEFERRED').run();

  const tableChanges = {};
  let totalRowsRead = 0;
  let totalCellsRead = 0;
  let totalQueriesRun = 0;
  let classBMetrics = null;
  let updatedDbIdentity;

  try {
    // Schema verification each cycle
    const userVersion = db.pragma('user_version', { simple: true });
    if (userVersion !== 10) {
      throw createCaptureError('CAPTURE_INVALID_SCHEMA_VERSION', `Expected user_version 10, got ${userVersion}`);
    }

    const currentSchemaDigest = computeSchemaDigest(db);
    if (currentSchemaDigest !== context.schemaDigest) {
      throw createCaptureError('CAPTURE_SCHEMA_MISMATCH', 'Database schema digest does not match context');
    }

    // 3. Class B integrity verification without historical chain scans
    classBMetrics = validateAndFoldClassB(db, witness, parentCut);

    // 4. Capture rows for each exercised table using indexed PK lookups
    for (const table of EXERCISED_TABLES) {
      const changesForTable = witness.changes.filter(c => c.table === table);
      tableChanges[table] = [];

      if (changesForTable.length === 0) {
        continue;
      }

      const descriptor = DESCRIPTORS[table];
      if (!descriptor) {
        throw createCaptureError('CAPTURE_MISSING_DESCRIPTOR', `No DLA descriptor found for table ${table}`);
      }

      const tableSpec = specData.tables[table];
      const pkCols = PK_COLUMNS[table];
      const selectColumns = descriptor.sourceSelectSql.slice(7, descriptor.sourceSelectSql.indexOf(' FROM '));
      const pkWhere = pkCols.map(col => `${col} = ?`).join(' AND ');
      const querySql = `SELECT ${selectColumns} FROM ${table} WHERE ${pkWhere}`;
      const stmt = db.prepare(querySql).safeIntegers(true);

      for (const change of changesForTable) {
        totalQueriesRun++;

        if (change.operation === 'delete') {
          tableChanges[table].push({
            operation: 'delete',
            key: change.key,
            cells: null
          });
          continue;
        }

        // Convert/bind strictly based on DATA SPEC column types
        const params = pkCols.map(col => {
          const val = change.key[col];
          const colDef = tableSpec && tableSpec.columns ? tableSpec.columns[col] : null;
          const colType = colDef ? (colDef.dla_type || colDef.source_type).toUpperCase() : (col === 'sequence' ? 'INTEGER' : 'TEXT');

          if (colType === 'INTEGER') {
            return BigInt(val);
          }
          // TEXT columns MUST remain exact strings, preserving leading zeros and digits
          return String(val);
        });

        const row = stmt.get(...params);
        if (!row) {
          throw createCaptureError(
            'CAPTURE_ROW_NOT_FOUND',
            `Row in table ${table} not found for key ${JSON.stringify(change.key)}`
          );
        }
        totalRowsRead++;

        const cleanRow = {};
        for (const col of descriptor.projectedColumns) {
          const storageClass = row[`__typeof_${col.name}`];
          const val = row[col.name];

          if (storageClass === 'null') {
            if (col.notnull) {
              throw createCaptureError('CAPTURE_NULL_CONSTRAINT', `Column ${col.name} cannot be null`);
            }
            cleanRow[col.name] = null;
          } else {
            const normType = col.type.toUpperCase();
            if (normType === 'TEXT') {
              if (storageClass !== 'text') {
                throw createCaptureError('CAPTURE_TYPE_MISMATCH', `Storage class mismatch for ${col.name}: expected text, got ${storageClass}`);
              }
              cleanRow[col.name] = val;
            } else if (normType === 'INTEGER') {
              if (storageClass !== 'integer') {
                throw createCaptureError('CAPTURE_TYPE_MISMATCH', `Storage class mismatch for ${col.name}: expected integer, got ${storageClass}`);
              }
              cleanRow[col.name] = val;
            } else if (normType === 'REAL') {
              if (storageClass !== 'real') {
                throw createCaptureError('CAPTURE_TYPE_MISMATCH', `Storage class mismatch for ${col.name}: expected real, got ${storageClass}`);
              }
              cleanRow[col.name] = val;
            } else {
              if (storageClass !== 'blob') {
                throw createCaptureError('CAPTURE_TYPE_MISMATCH', `Storage class mismatch for ${col.name}: expected blob, got ${storageClass}`);
              }
              cleanRow[col.name] = val;
            }
          }
        }

        const cells = encodeRow(cleanRow, descriptor.projectedColumns);
        totalCellsRead += cells.length;

        tableChanges[table].push({
          operation: change.operation,
          key: change.key,
          cells
        });
      }
    }

    // 5. Negative seam: Trigger concurrent drift callback if provided
    if (typeof onDuringCapture === 'function') {
      onDuringCapture({ db, containedSourceRoots });
    }

    // 6. Post-capture re-stat verification: ensure NO concurrent drift occurred during capture
    if (containedSourceRoots && containedSourceRoots.appDir) {
      for (const file of witness.files) {
        if (file.operation !== 'delete') {
          const diskPath = path.join(containedSourceRoots.appDir, file.relativePath);
          const postStat = computeSourceIdentity(diskPath);
          if (!postStat || !matchIdentities(postStat, file.afterIdentity)) {
            throw createCaptureError('CAPTURE_CONCURRENT_DRIFT', `File mutated concurrently during capture: ${file.relativePath}`);
          }
        }
      }
    }

    if (containedSourceRoots && containedSourceRoots.root) {
      for (const mediaItem of witness.media) {
        if (mediaItem.operation !== 'delete') {
          const diskPath = path.join(containedSourceRoots.root, mediaItem.relativePath);
          const postStat = computeSourceIdentity(diskPath);
          if (!postStat || !matchIdentities(postStat, mediaItem.afterIdentity)) {
            throw createCaptureError('CAPTURE_CONCURRENT_DRIFT', `Media mutated concurrently during capture: ${mediaItem.relativePath}`);
          }
        }
      }
    }

    // Re-verify DB state after queries
    if (computeSchemaDigest(db) !== context.schemaDigest) {
      throw createCaptureError('CAPTURE_CONCURRENT_DRIFT', 'Database schema mutated concurrently during capture');
    }
    updatedDbIdentity = computeDbIdentity(containedSourceRoots.dbPath, db);
  } finally {
    // Read-only transaction rollback
    try {
      db.prepare('ROLLBACK').run();
    } catch (_) {}
  }

  // Only validated transitions inside the read snapshot may become the next trusted anchor.
  const updatedSeriesTips = classBMetrics.updatedTips;

  // Build updated file identities for nextCut
  const updatedFileIdentities = { ...(parentCut.fileIdentities || {}) };
  for (const f of witness.files) {
    if (f.operation === 'delete') {
      delete updatedFileIdentities[f.relativePath];
    } else {
      updatedFileIdentities[f.relativePath] = f.afterIdentity;
    }
  }
  for (const m of witness.media) {
    if (m.operation === 'delete') {
      delete updatedFileIdentities[m.relativePath];
    } else {
      updatedFileIdentities[m.relativePath] = m.afterIdentity;
    }
  }


  const accounting = {
    rowsRead: totalRowsRead,
    cellsRead: totalCellsRead,
    pointQueriesRun: totalQueriesRun,
    metadataChecks: classBMetrics.metadataChecks,
    hashChecksRun: classBMetrics.hashChecksRun,
    namedEnvelope: {
      seriesTipChecked: classBMetrics.seriesTipChecked,
      schemaChecked: true,
      classBPointChecked: classBMetrics.classBPointChecked
    },
    fixtureOnlyIndexes: []
  };

  const nextCut = {
    ordinal: witness.cut.ordinal,
    parentOrdinal: witness.cut.parentOrdinal,
    digest: witness.digest,
    seriesTips: updatedSeriesTips,
    fileIdentities: updatedFileIdentities,
    dbIdentity: updatedDbIdentity
  };

  return {
    tableChanges,
    nextCut,
    accounting
  };
}

module.exports = {
  createCaptureError,
  captureAuthorityDelta,
  validateAndFoldClassB
};
