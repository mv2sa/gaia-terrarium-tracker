'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');
const { validateV10, canonicalImportApplicationResult } = require('../lib/sensor-authority-schema-v10');
const {
  canonicalImportRecoveryMetadata,
  importOperationId
} = require('../lib/sensor-logical-series-v2-canonical');
const {
  OWNER,
  createSensorLogicalSeriesImportRecovery
} = require('../lib/sensor-logical-series-import-recovery');
const { createV9Fixture } = require('./helpers/sensor-authority-v10-fixture');

function metadataFor(documentSha256, archiveVersion = 2) {
  const operationId = importOperationId(documentSha256);
  const canonical = canonicalImportRecoveryMetadata({
    contract_version: 'sensor-logical-series-companion-import-coordinator-v1',
    operation_id: operationId,
    document_sha256: documentSha256,
    archive_version: archiveVersion
  });
  return { operationId, canonical };
}

function insertCoordinator(db, documentSha256 = 'a'.repeat(64), archiveVersion = 2, overrides = {}) {
  const { operationId, canonical } = metadataFor(documentSha256, archiveVersion);
  const row = {
    operationId,
    owner: OWNER,
    type: 'import',
    scope: 'all',
    phase: 'held',
    metadata: canonical.bytes.toString('utf8'),
    ...overrides
  };
  db.prepare(`
    INSERT INTO sensor_writer_coordinator
      (singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms,recovery_metadata)
    VALUES (1,?,?,?,?,?,?,?,?)
  `).run(row.operationId, row.owner, row.type, row.scope, row.phase, 1, 1, row.metadata);
  return { documentSha256, archiveVersion, operationId, canonical, row };
}

function insertProof(db, {
  documentSha256,
  operationId,
  archiveVersion = 2,
  result = 'applied',
  appliedAtMs = 100,
  counts = {}
}) {
  const canonical = canonicalImportApplicationResult({
    contract_version: 'sensor-logical-series-import-application-v1',
    operation_id: operationId,
    document_sha256: documentSha256,
    archive_version: archiveVersion,
    result,
    series_added: counts.series_added || 0,
    name_events_added: counts.name_events_added || 0,
    rename_requests_added: counts.rename_requests_added || 0,
    purpose_events_added: counts.purpose_events_added || 0,
    purpose_requests_added: counts.purpose_requests_added || 0,
    reservations_added: counts.reservations_added || 0,
    memberships_added: counts.memberships_added || 0,
    detached_memberships: counts.detached_memberships || 0,
    applied_at_ms: appliedAtMs
  });
  db.prepare(`
    INSERT INTO sensor_logical_import_applications
      (document_sha256,operation_id,archive_version,result_blob,result_hash,applied_at_ms)
    VALUES (?,?,?,?,?,?)
  `).run(documentSha256, operationId, archiveVersion, canonical.bytes, canonical.sha256, appliedAtMs);
  return canonical;
}

function createFileV10() {
  const fixture = createV9Fixture();
  const db = new Database(fixture.dbPath);
  migrateV9ToV10(db);
  db.close();
  return fixture;
}

function recoveryChild(dbPath, hook) {
  const script = `
    const Database=require('better-sqlite3');
    const {createSensorLogicalSeriesImportRecovery}=require('./lib/sensor-logical-series-import-recovery');
    const db=new Database(process.argv[1]);
    createSensorLogicalSeriesImportRecovery({database:db,step:name=>{
      if(name===process.argv[2]) process.kill(process.pid,'SIGKILL');
    }}).recoverHeldImport();
    db.close();
  `;
  return spawnSync(process.execPath, ['-e', script, dbPath, hook], {
    cwd: path.resolve(__dirname, '..')
  });
}

describe('sensor logical companion import recovery', () => {
  test('validates dependencies and exposes a frozen recovery interface', () => {
    for (const value of [undefined, {}, { database: null }, { database: {} }, { database: { prepare() {} } }]) {
      expect(() => createSensorLogicalSeriesImportRecovery(value)).toThrow(TypeError);
    }
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    const recovery = createSensorLogicalSeriesImportRecovery({ database: db });
    expect(Object.isFrozen(recovery)).toBe(true);
    expect(Object.keys(recovery)).toEqual(['recoverHeldImport']);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('returns a frozen no-op result when no coordinator exists', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    const result = createSensorLogicalSeriesImportRecovery({ database: db }).recoverHeldImport();
    expect(result).toEqual({ status: 'no_coordinator', released: false, committed: null });
    expect(Object.isFrozen(result)).toBe(true);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test.each([
    ['owner', { owner: 'other-owner' }],
    ['type', { type: 'restore' }],
    ['scope', { scope: 'one' }],
    ['draining phase', { phase: 'draining' }],
    ['blocked phase', { phase: 'blocked' }]
  ])('never releases a coordinator with wrong %s', (_label, overrides) => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertCoordinator(db, 'a'.repeat(64), 2, overrides);
    expect(() => createSensorLogicalSeriesImportRecovery({ database: db }).recoverHeldImport()).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', status: 503, retryable: false })
    );
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test.each([
    ['missing', null],
    ['invalid JSON', '{'],
    ['noncanonical', JSON.stringify({ archive_version: 2, document_sha256: 'a'.repeat(64), operation_id: importOperationId('a'.repeat(64)), contract_version: 'sensor-logical-series-companion-import-coordinator-v1' }, null, 2)]
  ])('never releases coordinator metadata that is %s', (_label, metadata) => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertCoordinator(db, 'a'.repeat(64), 2, { metadata });
    expect(() => createSensorLogicalSeriesImportRecovery({ database: db }).recoverHeldImport()).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED' })
    );
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('rejects coordinator operation identity that differs from canonical metadata', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertCoordinator(db, 'a'.repeat(64), 2, { operationId: '00000000-0000-4000-8000-000000000000' });
    expect(() => createSensorLogicalSeriesImportRecovery({ database: db }).recoverHeldImport()).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED' })
    );
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('releases an exact held coordinator with no proof as positively rolled back', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    const expected = insertCoordinator(db);
    const steps = [];
    const result = createSensorLogicalSeriesImportRecovery({ database: db, step: name => steps.push(name) }).recoverHeldImport();
    expect(result).toEqual({
      status: 'released_rolled_back',
      operation_id: expected.operationId,
      document_sha256: expected.documentSha256,
      archive_version: 2,
      released: true,
      committed: false
    });
    expect(steps).toEqual(['v2-import-recovery-before-delete', 'v2-import-recovery-after-delete', 'v2-import-recovery-after-commit']);
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('releases a committed import only from an exact canonical proof and returns its durable counts', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    const expected = insertCoordinator(db, 'b'.repeat(64), 2);
    insertProof(db, {
      documentSha256: expected.documentSha256,
      operationId: expected.operationId,
      counts: { series_added: 1, memberships_added: 1, detached_memberships: 1 }
    });
    validateV10(db);
    const result = createSensorLogicalSeriesImportRecovery({ database: db }).recoverHeldImport();
    expect(result).toMatchObject({
      status: 'released_committed',
      result: 'applied',
      series_added: 1,
      memberships_added: 1,
      detached_memberships: 1,
      released: true,
      committed: true
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('invalid V10 authority and malformed proof remain blocked with coordinator intact', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    const expected = insertCoordinator(db);
    insertProof(db, { documentSha256: expected.documentSha256, operationId: expected.operationId });
    db.exec('DROP TRIGGER sensor_logical_import_applications_no_update');
    expect(() => createSensorLogicalSeriesImportRecovery({ database: db }).recoverHeldImport()).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED' })
    );
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('proof selected by document or operation must match coordinator metadata exactly', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    const expected = insertCoordinator(db, 'a'.repeat(64), 2);
    insertProof(db, {
      documentSha256: expected.documentSha256,
      operationId: '00000000-0000-4000-8000-000000000000'
    });
    expect(() => createSensorLogicalSeriesImportRecovery({ database: db }).recoverHeldImport()).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED' })
    );
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('two valid proofs matching opposite coordinator identities remain blocked', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    const expected = insertCoordinator(db, 'a'.repeat(64), 2);
    const otherDocument = 'b'.repeat(64);
    const otherOperation = importOperationId(otherDocument);
    insertProof(db, { documentSha256: expected.documentSha256, operationId: otherOperation });
    insertProof(db, { documentSha256: otherDocument, operationId: expected.operationId });
    validateV10(db);
    expect(() => createSensorLogicalSeriesImportRecovery({ database: db }).recoverHeldImport()).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED' })
    );
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('compare-and-delete ownership race rolls back and remains blocked', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertCoordinator(db);
    const recovery = createSensorLogicalSeriesImportRecovery({
      database: db,
      step(name, lockedDb) {
        if (name === 'v2-import-recovery-before-delete') {
          lockedDb.prepare('DELETE FROM sensor_writer_coordinator WHERE singleton=1').run();
        }
      }
    });
    expect(() => recovery.recoverHeldImport()).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED' })
    );
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    db.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test.each(['v2-import-recovery-before-delete', 'v2-import-recovery-after-delete'])('SIGKILL at %s rolls back coordinator release', hook => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertCoordinator(db);
    db.close();
    const killed = recoveryChild(fixture.dbPath, hook);
    expect(killed.signal).toBe('SIGKILL');
    const reopened = new Database(fixture.dbPath);
    expect(reopened.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    expect(createSensorLogicalSeriesImportRecovery({ database: reopened }).recoverHeldImport().status).toBe('released_rolled_back');
    reopened.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });

  test('SIGKILL after recovery commit leaves the exact coordinator durably released', () => {
    const fixture = createFileV10();
    const db = new Database(fixture.dbPath);
    insertCoordinator(db);
    db.close();
    const killed = recoveryChild(fixture.dbPath, 'v2-import-recovery-after-commit');
    expect(killed.signal).toBe('SIGKILL');
    const reopened = new Database(fixture.dbPath);
    expect(reopened.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    expect(createSensorLogicalSeriesImportRecovery({ database: reopened }).recoverHeldImport().status).toBe('no_coordinator');
    reopened.close();
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  });
});
