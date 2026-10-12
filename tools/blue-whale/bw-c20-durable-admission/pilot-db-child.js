'use strict';

const fs = require('fs');
const Database = require('better-sqlite3');
const { openPilotDatabase } = require('./pilot-schema');
const { createPilotLedger } = require('./pilot-ledger');
const { createSensorAuthorityService } = require('../../../lib/services/sensor-authority');
const { createSensorAssignmentDomain } = require('../../../lib/sensor-assignment-domain');
const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');

function executePilotPublisher(dbPath, lineage, crash) {
  const opened = [];
  let ledger;

  const service = createSensorAuthorityService({
    config: { enabled: true, runtimeSchema: 'v11', dbPath },
    openStore: () => {
      const db = openPilotDatabase({ dbPath, DatabaseImpl: Database, fsImpl: fs });
      const epochRow = db.prepare("SELECT value FROM _bw_meta WHERE key='epoch' OR key='incarnation' LIMIT 1").get();
      const epoch = epochRow ? epochRow.value : 'pilot-epoch';
      ledger = createPilotLedger({
        db,
        epoch,
        writers: ['sensor-authority']
      });
      opened.push(db);
      return db;
    },
    hashPayload: hashSensorPayload,
    authorizeAssignmentInTransaction: (database, valid) =>
      createSensorAssignmentDomain({ database, now: Date.now }).authorizeIngestInTransaction(valid),
    now: Date.now,
    validateTerrarium: terrariumId => terrariumId === lineage.terrarium_id
  });

  const release = service.admitIngest();
  function ingest() {
    const timestamp = lineage.timestamp || new Date().toISOString();
    const event = {
      producer_id: lineage.producer_id,
      generation_id: lineage.generation_id,
      sequence: lineage.sequence,
      event_type: 'reading',
      terrarium_id: lineage.terrarium_id,
      label: lineage.label,
      config_revision_id: lineage.config_revision_id,
      calibration_revision_id: lineage.calibration_revision_id,
      observed_at_utc: timestamp,
      original_timestamp: timestamp,
      source_timezone: 'UTC',
      raw_value: 27 + (lineage.sequence % 10),
      raw_unit: 'C',
      calibrated_value: 27 + (lineage.sequence % 10),
      calibrated_unit: 'C'
    };
    event.payload_hash = hashSensorPayload(event);

    ledger.transact({
      transactionId: `tx-process-${lineage.sequence}`,
      writerId: 'sensor-authority',
      requestDigest: event.payload_hash
    }, () => {
      const result = service.ingest({
        batch_id: `pilot-process-${lineage.sequence}`,
        node_id: 'node-a',
        producer_id: lineage.producer_id,
        generation_id: lineage.generation_id,
        fence: lineage.fence,
        terrarium_id: lineage.terrarium_id,
        label: lineage.label,
        events: [event]
      }, release.lease);

      if (!result.acknowledged) {
        throw new Error('Pilot authority service did not acknowledge the committed event');
      }

      if (crash === 'crash_before') {
        process.kill(process.pid, 'SIGKILL');
      }
    });

    if (crash === 'crash' || crash === true) {
      process.kill(process.pid, 'SIGKILL');
    }

    release();
    for (const db of opened) {
      if (db.open) {
        db.close();
      }
    }
    if (typeof process.send === 'function') {
      process.send({ type: 'committed' }, () => {
        if (typeof process.disconnect === 'function') process.disconnect();
      });
    }
  }

  if (crash) {
    ingest();
  } else {
    process.on('message', message => {
      if (message?.type === 'run') {
        ingest();
      }
    });
    process.send({ type: 'ready' });
  }
}

try {
  executePilotPublisher(process.argv[2], JSON.parse(process.argv[3]), process.argv[4] || false);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
  if (process.connected) {
    process.disconnect();
  }
}
