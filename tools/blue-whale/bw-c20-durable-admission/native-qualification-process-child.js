'use strict';

const fs = require('fs');
const Database = require('better-sqlite3');
const { openSensorAuthorityRequestV10 } = require('../../../lib/sensor-authority-store-v10');
const { createSensorAuthorityService } = require('../../../lib/services/sensor-authority');
const { createSensorAssignmentDomain } = require('../../../lib/sensor-assignment-domain');
const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');

function executeNativePublisher(dbPath, lineage, crash) {
  const opened = [];
  const service = createSensorAuthorityService({
    config: { enabled: true, runtimeSchema: 'v10', dbPath },
    openStore: () => {
      const db = openSensorAuthorityRequestV10({ dbPath, Database, fs });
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
    const timestamp = new Date().toISOString();
    const event = {
      producer_id: lineage.producer_id, generation_id: lineage.generation_id,
      sequence: lineage.sequence, event_type: 'reading', terrarium_id: lineage.terrarium_id,
      label: lineage.label, config_revision_id: lineage.config_revision_id,
      calibration_revision_id: lineage.calibration_revision_id,
      observed_at_utc: timestamp, original_timestamp: timestamp, source_timezone: 'UTC',
      raw_value: 27 + lineage.sequence % 10, raw_unit: 'C',
      calibrated_value: 27 + lineage.sequence % 10, calibrated_unit: 'C'
    };
    event.payload_hash = hashSensorPayload(event);
    const result = service.ingest({ batch_id: `native-process-${lineage.sequence}`,
      node_id: 'node-a', producer_id: lineage.producer_id, generation_id: lineage.generation_id,
      fence: lineage.fence, terrarium_id: lineage.terrarium_id, label: lineage.label,
      events: [event] }, release.lease);
    if (!result.acknowledged) throw new Error('Native service did not acknowledge the committed event');
    // The actual service transaction has committed; no raw SQL or replacement transaction wrapper.
    if (crash) process.kill(process.pid, 'SIGKILL');
    release();
    for (const db of opened) if (db.open) db.close();
    process.send({ type: 'committed' }, () => process.disconnect());
  }
  if (crash) ingest();
  else {
    process.on('message', message => { if (message?.type === 'run') ingest(); });
    process.send({ type: 'ready' });
  }
}

try { executeNativePublisher(process.argv[2], JSON.parse(process.argv[3]), process.argv[4] === 'crash'); }
catch (error) { console.error(error.message); process.exitCode = 1; if (process.connected) process.disconnect(); }
