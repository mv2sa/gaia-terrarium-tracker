'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');
const { tableEvidence, validateV10 } = require('../lib/sensor-authority-schema-v10');
const { createSensorLogicalSeriesImportRecovery } = require('../lib/sensor-logical-series-import-recovery');
const { createV9Fixture } = require('./helpers/sensor-authority-v10-fixture');
const {
  buildV2Document,
  heldCoordinator
} = require('./helpers/sensor-logical-v2-domain-fixture');

const SID = 'series-99999999-9999-4999-8999-999999999999';

function roots(db) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
  return Object.fromEntries(names.map(name => [name, tableEvidence(db, name)]));
}

function fixture() {
  const store = createV9Fixture();
  const db = new Database(store.dbPath);
  migrateV9ToV10(db);
  const document = buildV2Document({
    seriesSpecs: [{
      series_id: SID,
      terrarium_id: 'terra-2',
      recorded_label: 'co2',
      created_at_ms: 100,
      status: 'detached',
      names: ['co2', 'CO2 Sensor'],
      purposes: ['co2', 'Ambient CO2'],
      purpose_no_change: [{ seed: 'crash-no-change', version: 1, purpose: 'co2' }]
    }],
    memberships: [{
      series_id: SID,
      producer_id: 'detached-co2-producer',
      terrarium_id: 'terra-2',
      recorded_label: 'co2',
      reason: 'restore',
      linked_at_ms: 100
    }]
  });
  heldCoordinator(db, document.value, 2);
  const before = roots(db);
  db.close();
  return { ...store, document, before };
}

function killAt(dbPath, document, hook) {
  const encoded = Buffer.from(JSON.stringify(document.value), 'utf8').toString('base64');
  const script = `
    const Database=require('better-sqlite3');
    const {createSensorLogicalSeriesV2Domain}=require('./lib/sensor-logical-series-v2-domain');
    const {importConfirmationCodeV2}=require('./lib/sensor-logical-series-v2-canonical');
    const db=new Database(process.argv[1]);
    const document=JSON.parse(Buffer.from(process.argv[2],'base64').toString('utf8'));
    createSensorLogicalSeriesV2Domain({database:db,now:()=>5000,step:name=>{
      if(name===process.argv[3]) process.kill(process.pid,'SIGKILL');
    }}).applyLogicalSeriesMetadataV10({
      document,
      document_sha256:document.document_sha256,
      confirmation_code:importConfirmationCodeV2(document.document_sha256)
    },()=>true);
    db.close();
  `;
  return spawnSync(process.execPath, ['-e', script, dbPath, encoded, hook], {
    cwd: path.resolve(__dirname, '..')
  });
}

describe('sensor logical companion V2 real process-crash matrix', () => {
  const preCommitHooks = [
    'v2-import-transaction-begin',
    'v2-import-series',
    'v2-import-name',
    'v2-import-purpose',
    'v2-import-memberships-status',
    'v2-import-before-proof',
    'v2-import-after-proof',
    'v2-import-before-commit'
  ];

  test.each(preCommitHooks)('SIGKILL at %s preserves exact pre-import typed roots and remains safely recoverable', hook => {
    const state = fixture();
    const killed = killAt(state.dbPath, state.document, hook);
    expect(killed.signal).toBe('SIGKILL');

    const reopened = new Database(state.dbPath);
    expect(roots(reopened)).toEqual(state.before);
    validateV10(reopened);
    expect(reopened.prepare('SELECT COUNT(*) count FROM sensor_logical_import_applications').get().count).toBe(0);
    expect(reopened.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    const recovery = createSensorLogicalSeriesImportRecovery({ database: reopened }).recoverHeldImport();
    expect(recovery).toMatchObject({ status: 'released_rolled_back', committed: false, released: true });
    expect(reopened.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    reopened.close();
    fs.rmSync(state.tempDir, { recursive: true, force: true });
  });

  test('SIGKILL after import commit preserves valid imported state and proof, then recovery releases without reapplying', () => {
    const state = fixture();
    const killed = killAt(state.dbPath, state.document, 'v2-import-after-commit');
    expect(killed.signal).toBe('SIGKILL');

    const reopened = new Database(state.dbPath);
    validateV10(reopened);
    expect(reopened.prepare('SELECT purpose,purpose_version FROM sensor_logical_series WHERE series_id=?').get(SID))
      .toEqual({ purpose: 'Ambient CO2', purpose_version: 2 });
    expect(reopened.prepare('SELECT COUNT(*) count FROM sensor_logical_import_applications').get().count).toBe(1);
    expect(reopened.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    const beforeRecovery = roots(reopened);
    const recovery = createSensorLogicalSeriesImportRecovery({ database: reopened }).recoverHeldImport();
    expect(recovery).toMatchObject({
      status: 'released_committed', committed: true, released: true,
      result: 'applied', series_added: 1, purpose_events_added: 1,
      purpose_requests_added: 2, memberships_added: 1, detached_memberships: 1
    });
    const afterRecovery = roots(reopened);
    for (const [name, evidence] of Object.entries(beforeRecovery)) {
      if (name !== 'sensor_writer_coordinator') expect(afterRecovery[name]).toEqual(evidence);
    }
    expect(reopened.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    reopened.close();
    fs.rmSync(state.tempDir, { recursive: true, force: true });
  });
});
