'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');
const { validateV10, canonicalImportApplicationResult } = require('../lib/sensor-authority-schema-v10');
const { createV9Fixture } = require('./helpers/sensor-authority-v10-fixture');
const {
  canonicalExportRecoveryMetadata,
  CONTRACT_VERSION,
  EXPORT_OWNER,
  EXPORT_TYPE,
  EXPORT_SCOPE
} = require('../lib/sensor-logical-authority-export-canonical');
const {
  canonicalImportRecoveryMetadata,
  importOperationId
} = require('../lib/sensor-logical-series-v2-canonical');
const {
  OWNER,
  createSensorLogicalAuthorityExportRecovery,
  recoverStartupCoordinator
} = require('../lib/sensor-logical-authority-export-recovery');

const validOp = '11111111-1111-4111-8111-111111111111';
const validJob = '22222222-2222-4222-8222-222222222222';

function createFileV10() {
  const fixture = createV9Fixture();
  const db = new Database(fixture.dbPath);
  migrateV9ToV10(db);
  db.close();
  return fixture;
}

function insertExportCoordinator(db, {
  operationId = validOp,
  jobId = validJob,
  owner = EXPORT_OWNER,
  type = EXPORT_TYPE,
  scope = EXPORT_SCOPE,
  phase = 'held',
  metadata
} = {}) {
  let recoveryMetadata = metadata;
  if (recoveryMetadata === undefined) {
    recoveryMetadata = canonicalExportRecoveryMetadata({
      contract_version: CONTRACT_VERSION,
      operation_id: operationId,
      job_id: jobId
    }).text;
  }
  db.prepare(`
    INSERT INTO sensor_writer_coordinator
      (singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms,recovery_metadata)
    VALUES (1,?,?,?,?,?,?,?,?)
  `).run(operationId, owner, type, scope, phase, 100, 100, recoveryMetadata);
  return { operationId, jobId, recoveryMetadata };
}

function insertProofRow(db, { operationId, documentSha256, archiveVersion = 2, appliedAtMs = 150 } = {}) {
  const canonical = canonicalImportApplicationResult({
    contract_version: 'sensor-logical-series-import-application-v1',
    operation_id: operationId,
    document_sha256: documentSha256,
    archive_version: archiveVersion,
    result: 'applied',
    series_added: 1,
    name_events_added: 0,
    rename_requests_added: 0,
    purpose_events_added: 0,
    purpose_requests_added: 0,
    reservations_added: 0,
    memberships_added: 0,
    detached_memberships: 0,
    applied_at_ms: appliedAtMs
  });
  db.prepare(`
    INSERT INTO sensor_logical_import_applications
      (document_sha256,operation_id,archive_version,result_blob,result_hash,applied_at_ms)
    VALUES (?,?,?,?,?,?)
  `).run(documentSha256, operationId, archiveVersion, canonical.bytes, canonical.sha256, appliedAtMs);
  return canonical;
}

function recoveryChild(dbPath, hook) {
  const script = `
    const Database = require('better-sqlite3');
    const { createSensorLogicalAuthorityExportRecovery } = require('./lib/sensor-logical-authority-export-recovery');
    const db = new Database(process.argv[1]);
    createSensorLogicalAuthorityExportRecovery({ database: db, step: name => {
      if (name === process.argv[2]) process.kill(process.pid, 'SIGKILL');
    }}).recoverStartupCoordinator();
    db.close();
  `;
  return spawnSync(process.execPath, ['-e', script, dbPath, hook], {
    cwd: path.resolve(__dirname, '..')
  });
}

describe('sensor logical authority export recovery', () => {
  test('constants and interface validation', () => {
    expect(OWNER).toBe('v10-logical-authority-export');
    for (const invalid of [undefined, null, {}, { database: null }, { database: {} }, { database: { prepare: () => {} } }]) {
      expect(() => createSensorLogicalAuthorityExportRecovery(invalid)).toThrow(TypeError);
    }

    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    const recovery = createSensorLogicalAuthorityExportRecovery({ database: db });
    expect(Object.isFrozen(recovery)).toBe(true);
    expect(Object.keys(recovery).sort()).toEqual(['recoverHeldExport', 'recoverStartupCoordinator']);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('no coordinator returns frozen no_coordinator status', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    const recovery = createSensorLogicalAuthorityExportRecovery({ database: db });
    const res1 = recovery.recoverStartupCoordinator();
    expect(res1).toEqual({ status: 'no_coordinator', released: false, committed: null });
    expect(Object.isFrozen(res1)).toBe(true);

    const res2 = recovery.recoverHeldExport();
    expect(res2).toEqual({ status: 'no_coordinator', released: false, committed: null });
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('startup dispatcher delegates companion import locks to companion recovery', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    const docSha = 'a'.repeat(64);
    const opId = importOperationId(docSha);
    const companionMeta = canonicalImportRecoveryMetadata({
      contract_version: 'sensor-logical-series-companion-import-coordinator-v1',
      operation_id: opId,
      document_sha256: docSha,
      archive_version: 2
    }).bytes.toString('utf8');
    db.prepare(`
      INSERT INTO sensor_writer_coordinator
        (singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms,recovery_metadata)
      VALUES (1,?,?,?,?,?,?,?,?)
    `).run(opId, 'v10-logical-series-companion-import', 'import', 'all', 'held', 100, 100, companionMeta);

    const res = createSensorLogicalAuthorityExportRecovery({ database: db }).recoverStartupCoordinator();
    expect(res).toMatchObject({ status: 'released_rolled_back', released: true });
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('startup dispatcher delegates companion import locks with matching proof to companion recovery and commits released_committed', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    const docSha = 'b'.repeat(64);
    const opId = importOperationId(docSha);
    const companionMeta = canonicalImportRecoveryMetadata({
      contract_version: 'sensor-logical-series-companion-import-coordinator-v1',
      operation_id: opId,
      document_sha256: docSha,
      archive_version: 2
    }).bytes.toString('utf8');
    db.prepare(`
      INSERT INTO sensor_writer_coordinator
        (singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms,recovery_metadata)
      VALUES (1,?,?,?,?,?,?,?,?)
    `).run(opId, 'v10-logical-series-companion-import', 'import', 'all', 'held', 100, 100, companionMeta);

    insertProofRow(db, { operationId: opId, documentSha256: docSha, archiveVersion: 2, appliedAtMs: 200 });

    const res = createSensorLogicalAuthorityExportRecovery({ database: db }).recoverStartupCoordinator();
    expect(res).toMatchObject({ status: 'released_committed', released: true, committed: true });
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('held companion process kill before commit rolls back release through dispatcher', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    const docSha = 'c'.repeat(64);
    const opId = importOperationId(docSha);
    const companionMeta = canonicalImportRecoveryMetadata({
      contract_version: 'sensor-logical-series-companion-import-coordinator-v1',
      operation_id: opId,
      document_sha256: docSha,
      archive_version: 2
    }).bytes.toString('utf8');
    db.prepare(`
      INSERT INTO sensor_writer_coordinator
        (singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms,recovery_metadata)
      VALUES (1,?,?,?,?,?,?,?,?)
    `).run(opId, 'v10-logical-series-companion-import', 'import', 'all', 'held', 100, 100, companionMeta);
    db.close();

    const killed = recoveryChild(fixture.dbPath, 'v2-import-recovery-before-delete');
    expect(killed.signal).toBe('SIGKILL');

    const reopened = new Database(fixture.dbPath);
    expect(reopened.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    reopened.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('held companion process kill after commit is actually durably committed through dispatcher', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    const docSha = 'd'.repeat(64);
    const opId = importOperationId(docSha);
    const companionMeta = canonicalImportRecoveryMetadata({
      contract_version: 'sensor-logical-series-companion-import-coordinator-v1',
      operation_id: opId,
      document_sha256: docSha,
      archive_version: 2
    }).bytes.toString('utf8');
    db.prepare(`
      INSERT INTO sensor_writer_coordinator
        (singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms,recovery_metadata)
      VALUES (1,?,?,?,?,?,?,?,?)
    `).run(opId, 'v10-logical-series-companion-import', 'import', 'all', 'held', 100, 100, companionMeta);
    db.close();

    const killed = recoveryChild(fixture.dbPath, 'v2-import-recovery-after-commit');
    expect(killed.signal).toBe('SIGKILL');

    const reopened = new Database(fixture.dbPath);
    expect(reopened.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    reopened.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test.each(['draining', 'held'])('recovers and atomically deletes exact export coordinator in %s phase', phase => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertExportCoordinator(db, { phase });

    const steps = [];
    const recovery = createSensorLogicalAuthorityExportRecovery({
      database: db,
      step: s => steps.push(s)
    });
    const result = recovery.recoverStartupCoordinator();

    expect(result).toEqual({
      status: 'released_export',
      operation_id: validOp,
      job_id: validJob,
      phase,
      released: true
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(steps).toEqual([
      'export-recovery-before-delete',
      'export-recovery-after-delete',
      'export-recovery-after-commit'
    ]);
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('recoverHeldExport recovers held export lock and convenience function works', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertExportCoordinator(db, { phase: 'held' });

    const result = createSensorLogicalAuthorityExportRecovery({ database: db }).recoverHeldExport();
    expect(result.status).toBe('released_export');
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);

    // Convenience function
    insertExportCoordinator(db, { phase: 'held' });
    const convenienceResult = recoverStartupCoordinator({ database: db });
    expect(convenienceResult.status).toBe('released_export');
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);

    // recoverHeldExport rejects foreign owner
    insertExportCoordinator(db, { owner: 'foreign-owner' });
    expect(() => createSensorLogicalAuthorityExportRecovery({ database: db }).recoverHeldExport())
      .toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_RECOVERY_BLOCKED' }));

    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('foreign owner delegates to companion recovery and fails closed with legacy SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertExportCoordinator(db, { owner: 'foreign-owner' });

    expect(() => createSensorLogicalAuthorityExportRecovery({ database: db }).recoverStartupCoordinator())
      .toThrow(expect.objectContaining({
        code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED',
        status: 503,
        retryable: false
      }));

    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test.each([
    ['foreign type', { type: 'restore' }],
    ['foreign scope', { scope: 'one' }],
    ['blocked phase', { phase: 'blocked' }]
  ])('fails closed with SENSOR_LOGICAL_EXPORT_RECOVERY_BLOCKED on export with %s', (_label, overrides) => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertExportCoordinator(db, overrides);

    expect(() => createSensorLogicalAuthorityExportRecovery({ database: db }).recoverStartupCoordinator())
      .toThrow(expect.objectContaining({
        code: 'SENSOR_LOGICAL_EXPORT_RECOVERY_BLOCKED',
        status: 503,
        retryable: false
      }));

    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test.each([
    ['missing metadata', null],
    ['invalid JSON', '{'],
    ['non-canonical JSON', JSON.stringify({ contract_version: CONTRACT_VERSION, operation_id: validOp, job_id: validJob }, null, 2)],
    ['unexpected keys', JSON.stringify({ contract_version: CONTRACT_VERSION, operation_id: validOp, job_id: validJob, unexpected: 1 })],
    ['mismatched contract version', JSON.stringify({ contract_version: 'wrong', operation_id: validOp, job_id: validJob })],
    ['invalid job_id', JSON.stringify({ contract_version: CONTRACT_VERSION, operation_id: validOp, job_id: 'bad-uuid' })]
  ])('fails closed on %s', (_label, metadata) => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertExportCoordinator(db, { metadata });

    expect(() => createSensorLogicalAuthorityExportRecovery({ database: db }).recoverStartupCoordinator())
      .toThrow(expect.objectContaining({
        code: 'SENSOR_LOGICAL_EXPORT_RECOVERY_BLOCKED'
      }));

    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('fails closed when coordinator operation_id does not match metadata operation_id', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertExportCoordinator(db, {
      operationId: '99999999-9999-4999-8999-999999999999',
      metadata: canonicalExportRecoveryMetadata({
        contract_version: CONTRACT_VERSION,
        operation_id: validOp,
        job_id: validJob
      }).text
    });

    expect(() => createSensorLogicalAuthorityExportRecovery({ database: db }).recoverStartupCoordinator())
      .toThrow(expect.objectContaining({
        code: 'SENSOR_LOGICAL_EXPORT_RECOVERY_BLOCKED'
      }));

    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('fails closed if V10 database schema integrity validation fails', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertExportCoordinator(db);
    db.exec('DROP TRIGGER sensor_logical_import_applications_no_update');

    expect(() => createSensorLogicalAuthorityExportRecovery({ database: db }).recoverStartupCoordinator())
      .toThrow(expect.objectContaining({
        code: 'SENSOR_LOGICAL_EXPORT_RECOVERY_BLOCKED'
      }));

    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('fails closed if coordinator row is mutated concurrently during delete (ownership race)', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertExportCoordinator(db);

    const recovery = createSensorLogicalAuthorityExportRecovery({
      database: db,
      step(name, lockedDb) {
        if (name === 'export-recovery-before-delete') {
          lockedDb.prepare('DELETE FROM sensor_writer_coordinator WHERE singleton=1').run();
        }
      }
    });

    expect(() => recovery.recoverStartupCoordinator()).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_RECOVERY_BLOCKED' })
    );

    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('fails closed if started_at_ms is invalid or mutated before delete (CAS check)', () => {
    // Non-integer started_at_ms
    const fix1 = createFileV10();
    const db1 = new Database(fix1.dbPath);
    insertExportCoordinator(db1);
    db1.prepare("UPDATE sensor_writer_coordinator SET started_at_ms='not-int' WHERE singleton=1").run();
    expect(() => createSensorLogicalAuthorityExportRecovery({ database: db1 }).recoverStartupCoordinator())
      .toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_RECOVERY_BLOCKED' }));
    expect(db1.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    db1.close();
    fs.rmSync(fix1.tempDir, { recursive: true, force: true });

    // Negative started_at_ms
    const fix2 = createFileV10();
    const db2 = new Database(fix2.dbPath);
    insertExportCoordinator(db2);
    db2.prepare("UPDATE sensor_writer_coordinator SET started_at_ms=-1 WHERE singleton=1").run();
    expect(() => createSensorLogicalAuthorityExportRecovery({ database: db2 }).recoverStartupCoordinator())
      .toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_RECOVERY_BLOCKED' }));
    expect(db2.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    db2.close();
    fs.rmSync(fix2.tempDir, { recursive: true, force: true });

    // Mutated started_at_ms before delete (CAS failure)
    const fix3 = createFileV10();
    const db3 = new Database(fix3.dbPath);
    insertExportCoordinator(db3);
    const recovery = createSensorLogicalAuthorityExportRecovery({
      database: db3,
      step(name, lockedDb) {
        if (name === 'export-recovery-before-delete') {
          lockedDb.prepare('UPDATE sensor_writer_coordinator SET started_at_ms=started_at_ms + 1000 WHERE singleton=1').run();
        }
      }
    });
    expect(() => recovery.recoverStartupCoordinator()).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_RECOVERY_BLOCKED' })
    );
    expect(db3.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    db3.close();
    fs.rmSync(fix3.tempDir, { recursive: true, force: true });
  });

  test.each(['export-recovery-before-delete', 'export-recovery-after-delete'])(
    'SIGKILL at %s rolls back coordinator release',
    hook => {
      const fixture = createFileV10();
      const db = new Database(fixture.dbPath);
      insertExportCoordinator(db);
      db.close();

      const killed = recoveryChild(fixture.dbPath, hook);
      expect(killed.signal).toBe('SIGKILL');

      const reopened = new Database(fixture.dbPath);
      expect(reopened.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
      const res = createSensorLogicalAuthorityExportRecovery({ database: reopened }).recoverStartupCoordinator();
      expect(res.status).toBe('released_export');
      expect(reopened.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
      reopened.close();
      fs.rmSync(fixture.tempDir, { recursive: true, force: true });
    }
  );

  test('SIGKILL after commit leaves coordinator durably released', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertExportCoordinator(db);
    db.close();

    const killed = recoveryChild(fixture.dbPath, 'export-recovery-after-commit');
    expect(killed.signal).toBe('SIGKILL');

    const reopened = new Database(fixture.dbPath);
    expect(reopened.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    expect(createSensorLogicalAuthorityExportRecovery({ database: reopened }).recoverStartupCoordinator().status).toBe('no_coordinator');
    reopened.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });
});
