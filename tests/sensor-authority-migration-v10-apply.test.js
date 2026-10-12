'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { withMigrationCase } = require('./helpers/migration-case');
const {
  OFFLINE_CONFIRMATION_PHRASE,
  canonicalJson,
  parseArgs,
  assertSafePathChain,
  inspectDatabasePath,
  inspectBackupPath,
  loadVerifiedBackup,
  computeTableEvidence,
  computeRowRoot,
  computePreflightEvidence,
  computePostflightEvidence,
  sha256StreamFd,
  fsyncDirectory,
  createBackup,
  verifyPermissions,
  verifyForward,
  assertPostflightMatches,
  migrateSensorAuthorityV10,
  migrate
} = require('../scripts/sensor-authority-migration-v10-lib');
const { validateV10, isV10, schemaFingerprint, expectedV10Fingerprint } = require('../lib/sensor-authority-schema-v10');
const { validateV9, isV9 } = require('../lib/sensor-authority-schema-v9');
const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
const { hash, hex, createV9Fixture, createSeparateBackupDir } = require('./helpers/sensor-authority-v10-fixture');

afterEach(() => {
  jest.restoreAllMocks();
});


describe('sensor-authority-migration-v10-lib apply and verification tests', () => {
  // Real locked apply can perform native SQLite backup/fsync work under full-gate load; not a latency SLA.
  test('apply mode validates token, offline phrase, concurrent writer ABA, and preflight check under lock', async () => {
    const { tempDir, dbPath } = createV9Fixture();
    const backupDir = createSeparateBackupDir();
    const backupPath = path.join(backupDir, 'backup.db');
    const dryRun = await migrateSensorAuthorityV10({ authorityDb: dbPath, apply: false, fs, path, Database });
    const validToken = dryRun.preflight_sha256;
    await expect(migrateSensorAuthorityV10({ authorityDb: dbPath, backupFile: backupPath, apply: true, expectedPreflightSha256: validToken, offlineConfirmation: 'wrong', fs, path, Database })).rejects.toThrow(/Invalid offline confirmation phrase/);
    await expect(migrateSensorAuthorityV10({ authorityDb: dbPath, backupFile: backupPath, apply: true, expectedPreflightSha256: validToken, fs, path, Database })).rejects.toThrow(/--offline-confirmation is required/);
    await expect(migrateSensorAuthorityV10({ authorityDb: dbPath, backupFile: backupPath, apply: true, offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE, fs, path, Database })).rejects.toThrow(/--expected-preflight-sha256 is required/);
    await expect(migrateSensorAuthorityV10({ authorityDb: dbPath, backupFile: backupPath, apply: true, expectedPreflightSha256: 'INVALID-HEX-TOKEN', offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE, fs, path, Database })).rejects.toThrow(/must be a lowercase 64-character hex string/);
    await expect(migrateSensorAuthorityV10({ authorityDb: dbPath, backupFile: backupPath, apply: true, expectedPreflightSha256: '0'.repeat(64), offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE, fs, path, Database })).rejects.toThrow(/Expected preflight token does not match live database/);
    await expect(migrateSensorAuthorityV10({ authorityDb: dbPath, apply: true, expectedPreflightSha256: validToken, offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE, fs, path, Database })).rejects.toThrow(/--backup-file is required/);

    let drifted = false;
    await expect(migrateSensorAuthorityV10({
      authorityDb: dbPath,
      backupFile: backupPath,
      apply: true,
      expectedPreflightSha256: validToken,
      offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
      fs, path, Database,
      step: (s, db) => {
        if (s === 'v10-locked' && !drifted) {
          drifted = true;
          db.prepare("UPDATE sensor_node_credentials SET created_at_ms=999 WHERE credential_id='cred-1'").run();
        }
      }
    })).rejects.toThrow(/Preflight token mismatch under transaction lock: database has drifted/);

    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  }, 30000);

  // Each rollback case performs a real SQLite backup and fsync before injecting the failure.
  test.each(['v10-locked', 'v10-series-altered', 'v10-objects-created', 'v10-purpose-seeded', 'v10-version-set', 'v10-before-commit'])(
    'pre-commit failure at %s proves exact V9 rollback and source integrity', async hook => {
    await withMigrationCase(createV9Fixture, createSeparateBackupDir, async ({ dbPath, backupDir }) => {
      const backupPath = path.join(backupDir, `backup-${hook}.db`);
      const dryRun = await migrateSensorAuthorityV10({ authorityDb: dbPath, apply: false, fs, path, Database });
      const validToken = dryRun.preflight_sha256;
      await expect(migrateSensorAuthorityV10({
        authorityDb: dbPath, backupFile: backupPath, apply: true, expectedPreflightSha256: validToken,
        offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE, fs, path, Database,
        step: s => { if (s === hook) throw new Error(`Injected pre-commit failure at ${hook}`); }
      })).rejects.toThrow(`Injected pre-commit failure at ${hook}`);
      const db = new Database(dbPath, { readonly: true });
      try {
      expect(db.pragma('user_version', { simple: true })).toBe(9);
      expect(isV10(db)).toBe(false);
      expect(isV9(db)).toBe(true);
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_purpose_requests'").get()).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_purpose_events'").get()).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_import_applications'").get()).toBeUndefined();
      const seriesColumns = db.prepare("PRAGMA table_info('sensor_logical_series')").all().map(c => c.name);
      expect(seriesColumns).not.toContain('purpose_version');
      } finally { db.close(); }
    });
  }, 30000);

  // Successful V10 apply creates and verifies a native SQLite backup; allow integrated-gate I/O contention.
  test('successful apply validates old V9 rows and roots, seeds purpose_version=1, and verifies postflight', async () => {
    const { tempDir, dbPath } = createV9Fixture();
    const backupDir = createSeparateBackupDir();
    const backupPath = path.join(backupDir, 'sensor-authority-backup.db');
    const dryRun = await migrateSensorAuthorityV10({ authorityDb: dbPath, apply: false, fs, path, Database });
    const validToken = dryRun.preflight_sha256;
    const steps = [];
    const result = await migrate({
      authorityDb: dbPath, backupFile: backupPath, apply: true, expectedPreflightSha256: validToken,
      offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE, fs, path, Database, step: s => steps.push(s)
    });
    expect(result.status).toBe('applied_success');
    expect(result.applied).toBe(true);
    expect(result.preflight_sha256).toBe(validToken);
    expect(result.postflight.user_version).toBe(10);
    expect(result.postflight.schema_version).toBe('v10');
    expect(result.postflight.logical_series_count).toBe(3);
    expect(result.postflight.purpose_requests_count).toBe(0);
    expect(result.postflight.purpose_events_count).toBe(0);
    expect(result.postflight.import_applications_count).toBe(0);
    expect(result.backup.verified).toBe(true);
    expect(result.backup.sha256).toHaveLength(64);
    expect(steps).toEqual(['v10-locked', 'v10-series-altered', 'v10-objects-created', 'v10-purpose-seeded', 'v10-version-set', 'v10-before-commit', 'v10-after-commit']);
    const db = new Database(dbPath, { readonly: true });
    expect(isV10(db)).toBe(true);
    validateV10(db);
    expect(schemaFingerprint(db)).toEqual(expectedV10Fingerprint());
    const nonOneCount = db.prepare('SELECT COUNT(*) count FROM sensor_logical_series WHERE purpose_version <> 1').get().count;
    expect(nonOneCount).toBe(0);
    db.close();
    const bakDb = new Database(backupPath, { readonly: true });
    expect(bakDb.pragma('user_version', { simple: true })).toBe(9);
    validateV9(bakDb);
    bakDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  }, 30000);

  // Each tamper arm performs a real migration backup before checking its specific postflight failure.
  test.each([
    ['credential row count', 'v10-after-commit', db => db.prepare("INSERT INTO sensor_node_credentials VALUES ('cred-extra', 'node-extra', 'active', 200, null)").run()],
    ['credential row root', 'v10-after-commit', db => db.prepare("UPDATE sensor_node_credentials SET created_at_ms=999 WHERE credential_id='cred-1'").run()],
    ['logical series row root', 'v10-after-commit', db => db.prepare("UPDATE sensor_logical_series SET name_version=999 WHERE recorded_label='temp'").run()],
    ['import ledger', 'v10-after-commit', db => {
      const raw = Buffer.from('{"test":1}');
      db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(hash(raw), '33333333-3333-4333-8333-333333333333', 1, raw, hash(raw), 100);
    }],
    ['pre-commit source drift', 'v10-objects-created', db => db.prepare("INSERT INTO sensor_node_credentials VALUES ('sneaky-cred', 'node-extra', 'active', 999, null)").run()]
  ])('postflight verification detects %s tampering', async (_name, hook, tamper) => {
    await withMigrationCase(createV9Fixture, createSeparateBackupDir, async ({ dbPath, backupDir }) => {
      const backupPath = path.join(backupDir, 'backup.db');
      const dryRun = await migrateSensorAuthorityV10({ authorityDb: dbPath, apply: false, fs, path, Database });
      const migration = migrateSensorAuthorityV10({
        authorityDb: dbPath, backupFile: backupPath, apply: true, expectedPreflightSha256: dryRun.preflight_sha256,
        offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE, fs, path, Database,
        step: (s, db) => { if (s === hook) tamper(db); }
      });
      if (hook === 'v10-after-commit') {
        await expect(migration).rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_FORWARD_VERIFICATION_REQUIRED' });
      } else {
        await expect(migration).rejects.toThrow(/V9 table changed during V10 migration/);
      }
    });
  }, 30000);

  // Real V9-to-V10 migration and native backup/fsync verification need bounded integrated-gate headroom; not a latency SLA.
  test('assertPostflightMatches validates all postflight rules and branch invariants', async () => {
    const { tempDir, dbPath } = createV9Fixture();
    const backupDir = createSeparateBackupDir();
    const backupFile = path.join(backupDir, 'bak.db');
    const handles = [];
    const openDb = (file, options) => {
      const db = new Database(file, options);
      handles.push(db);
      return db;
    };
    try {
      const dry = await migrateSensorAuthorityV10({ authorityDb: dbPath, apply: false, fs, path, Database });
      await migrateSensorAuthorityV10({ authorityDb: dbPath, backupFile, apply: true, expectedPreflightSha256: dry.preflight_sha256, offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE, fs, path, Database });
      const db = openDb(dbPath);
      const validPreBackupDb = openDb(backupFile, { readonly: true });
      const validPre = computePreflightEvidence(validPreBackupDb);

      expect(() => assertPostflightMatches({ db, preflight: { report: { ...validPre.report, table_counts: { ...validPre.report.table_counts, sensor_logical_series: 999 } }, preflight_sha256: validPre.preflight_sha256 }, backupInfo: { sha256: hex('a') } })).toThrow(/V9 table count changed for sensor_logical_series/);
      expect(() => assertPostflightMatches({ db, preflight: { report: { ...validPre.report, table_row_roots: { ...validPre.report.table_row_roots, sensor_logical_series: hex('f') } }, preflight_sha256: validPre.preflight_sha256 }, backupInfo: { sha256: hex('a') } })).toThrow(/V9 table row root changed for sensor_logical_series/);
      expect(() => assertPostflightMatches({ db, preflight: { report: { ...validPre.report, table_counts: { ...validPre.report.table_counts, sensor_node_credentials: 999 } }, preflight_sha256: validPre.preflight_sha256 }, backupInfo: { sha256: hex('a') } })).toThrow(/V9 table count changed for sensor_node_credentials/);
      expect(() => assertPostflightMatches({ db, preflight: { report: { ...validPre.report, table_row_roots: { ...validPre.report.table_row_roots, sensor_node_credentials: hex('f') } }, preflight_sha256: validPre.preflight_sha256 }, backupInfo: { sha256: hex('a') } })).toThrow(/V9 table row root changed for sensor_node_credentials/);

      const badPurposeDb = { prepare: sql => sql.includes('purpose_version <> 1') ? { get: () => ({ count: 1 }) } : db.prepare(sql), pragma: (opt, arg) => db.pragma(opt, arg) };
      expect(() => assertPostflightMatches({ db: badPurposeDb, preflight: validPre, backupInfo: { sha256: hex('a') } })).toThrow(/V10 logical series purpose_version not seeded to 1/);

      const badReqDb = { prepare: sql => sql.includes('SELECT COUNT(*) as count FROM sensor_logical_purpose_requests') ? { get: () => ({ count: 1 }) } : db.prepare(sql), pragma: (opt, arg) => db.pragma(opt, arg) };
      expect(() => assertPostflightMatches({ db: badReqDb, preflight: validPre, backupInfo: { sha256: hex('a') } })).toThrow(/V10 purpose requests table is not empty/);

      const badEvtDb = { prepare: sql => sql.includes('SELECT COUNT(*) as count FROM sensor_logical_purpose_events') ? { get: () => ({ count: 1 }) } : db.prepare(sql), pragma: (opt, arg) => db.pragma(opt, arg) };
      expect(() => assertPostflightMatches({ db: badEvtDb, preflight: validPre, backupInfo: { sha256: hex('a') } })).toThrow(/V10 purpose events table is not empty/);

      const badAppDb = { prepare: sql => sql.includes('SELECT COUNT(*) as count FROM sensor_logical_import_applications') ? { get: () => ({ count: 1 }) } : db.prepare(sql), pragma: (opt, arg) => db.pragma(opt, arg) };
      expect(() => assertPostflightMatches({ db: badAppDb, preflight: validPre, backupInfo: { sha256: hex('a') } })).toThrow(/V10 import applications table is not empty/);

    } finally {
      let closeError;
      for (const db of handles) {
        try { db.close(); } catch (error) { closeError ||= error; }
      }
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
        fs.rmSync(backupDir, { recursive: true, force: true });
      } finally {
        if (closeError) throw closeError;
      }
    }
  }, 30000);

  // Forward verification reopens real V9/V10 SQLite backups and computes row roots; budget host contention only.
  test('verifyForward and apply-against-already-V10 validate forward-only recovery against backup', async () => {
    const { tempDir, dbPath } = createV9Fixture();
    const backupDir = createSeparateBackupDir();
    const backupPath = path.join(backupDir, 'sensor-authority-backup.db');
    const dryRun = await migrateSensorAuthorityV10({ authorityDb: dbPath, apply: false, fs, path, Database });
    const validToken = dryRun.preflight_sha256;
    await migrateSensorAuthorityV10({ authorityDb: dbPath, backupFile: backupPath, apply: true, expectedPreflightSha256: validToken, offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE, fs, path, Database });
    const v10Dry = await migrateSensorAuthorityV10({ authorityDb: dbPath, apply: false, fs, path, Database });
    expect(v10Dry.status).toBe('already_v10');
    expect(v10Dry.applied).toBe(false);

    const corruptDb = new Database(dbPath);
    corruptDb.prepare("UPDATE sensor_logical_series SET name='heater'").run();
    corruptDb.close();
    await expect(migrateSensorAuthorityV10({ authorityDb: dbPath, apply: false, fs, path, Database })).rejects.toThrow(/forbidden name 'heater'/);

    const fixDb = new Database(dbPath);
    fixDb.prepare("UPDATE sensor_logical_series SET name=recorded_label").run();
    fixDb.close();

    const forwardResult = await verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database });
    expect(forwardResult.status).toBe('forward_verified_success');
    expect(forwardResult.applied).toBe(true);
    expect(forwardResult.postflight.logical_series_count).toBe(3);

    const applyAlreadyV10 = await migrateSensorAuthorityV10({ authorityDb: dbPath, backupFile: backupPath, apply: true, expectedPreflightSha256: validToken, offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE, fs, path, Database });
    expect(applyAlreadyV10.status).toBe('forward_verified_success');
    expect(applyAlreadyV10.applied).toBe(true);

    await expect(verifyForward({})).rejects.toThrow(/Authority database path is required/);
    await expect(verifyForward({ authorityDb: dbPath })).rejects.toThrow(/Backup file path is required/);
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath })).rejects.toThrow(/Expected preflight token is required/);
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: 'bad' })).rejects.toThrow(/must be a lowercase 64-character hex string/);

    const fakeBak = path.join(backupDir, 'fake-bak.db');
    const fDb = new Database(fakeBak);
    fDb.pragma('user_version = 8');
    fDb.close();
    fs.chmodSync(fakeBak, 0o600);
    await expect(verifyForward({ authorityDb: dbPath, backupFile: fakeBak, expectedPreflightSha256: validToken, fs, path, Database })).rejects.toThrow(/Backup database is not V9/);
    fs.rmSync(fakeBak);

    const corruptV9Bak = path.join(backupDir, 'corrupt-v9.db');
    const cDb = new Database(corruptV9Bak);
    cDb.pragma('user_version = 9');
    cDb.close();
    fs.chmodSync(corruptV9Bak, 0o600);
    await expect(verifyForward({ authorityDb: dbPath, backupFile: corruptV9Bak, expectedPreflightSha256: validToken, fs, path, Database })).rejects.toThrow(/Backup V9 validation failed/);
    fs.rmSync(corruptV9Bak);

    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: '0'.repeat(64), fs, path, Database })).rejects.toThrow(/Backup preflight token does not match expected preflight token/);

    const v9Temp = createV9Fixture();
    await expect(verifyForward({ authorityDb: v9Temp.dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database })).rejects.toThrow(/Sensor authority database is not V10/);
    fs.rmSync(v9Temp.tempDir, { recursive: true, force: true });

    const authCorruptDb = new Database(dbPath);
    authCorruptDb.prepare("UPDATE sensor_logical_series SET name='heater'").run();
    authCorruptDb.close();
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database })).rejects.toThrow(/V10 validation failed/);

    const authFixDb = new Database(dbPath);
    authFixDb.prepare("UPDATE sensor_logical_series SET name=recorded_label").run();
    authFixDb.close();

    const countMismatchBak = path.join(backupDir, 'count-mismatch.db');
    fs.copyFileSync(backupPath, countMismatchBak);
    const cmDb = new Database(countMismatchBak);
    cmDb.prepare("INSERT INTO sensor_node_credentials VALUES ('extra-cred', 'node-extra', 'active', 999, null)").run();
    cmDb.close();
    const countMismatchReadDb = new Database(countMismatchBak, { readonly: true });
    let cmPreflight;
    try {
      cmPreflight = computePreflightEvidence(countMismatchReadDb);
    } finally {
      countMismatchReadDb.close();
    }
    await expect(verifyForward({ authorityDb: dbPath, backupFile: countMismatchBak, expectedPreflightSha256: cmPreflight.preflight_sha256, fs, path, Database })).rejects.toThrow(/V9 table count changed for sensor_node_credentials/);
    fs.rmSync(countMismatchBak);

    const tamperedDb = new Database(dbPath);
    tamperedDb.prepare("UPDATE sensor_node_credentials SET created_at_ms=999 WHERE credential_id='cred-1'").run();
    tamperedDb.close();
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database })).rejects.toThrow(/V9 table row root changed for sensor_node_credentials/);

    const untamperDb = new Database(dbPath);
    untamperDb.prepare("UPDATE sensor_node_credentials SET created_at_ms=100 WHERE credential_id='cred-1'").run();
    untamperDb.close();

    const seriesTamperDb = new Database(dbPath);
    seriesTamperDb.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
    seriesTamperDb.prepare("UPDATE sensor_logical_series SET purpose='tampered purpose' WHERE recorded_label='temp'").run();
    seriesTamperDb.exec("CREATE TRIGGER sensor_logical_series_immutable_fields BEFORE UPDATE ON sensor_logical_series WHEN NEW.series_id IS NOT OLD.series_id OR NEW.terrarium_id IS NOT OLD.terrarium_id OR NEW.recorded_label IS NOT OLD.recorded_label OR NEW.created_at_ms IS NOT OLD.created_at_ms OR ((NEW.purpose IS NOT OLD.purpose OR NEW.purpose_version IS NOT OLD.purpose_version) AND (OLD.status='staged' OR NEW.purpose IS OLD.purpose OR NEW.purpose_version IS NOT (OLD.purpose_version+1) OR NEW.name IS NOT OLD.name OR NEW.name_version IS NOT OLD.name_version OR NEW.status IS NOT OLD.status OR NEW.updated_at_ms<OLD.updated_at_ms OR NOT EXISTS(SELECT 1 FROM sensor_logical_purpose_events e WHERE e.series_id=NEW.series_id AND e.prior_purpose=OLD.purpose AND e.new_purpose=NEW.purpose AND e.prior_version=OLD.purpose_version AND e.new_version=NEW.purpose_version AND e.created_at_ms=NEW.updated_at_ms))) BEGIN SELECT RAISE(ABORT,'sensor logical series scope and purpose are immutable'); END");
    seriesTamperDb.close();
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database })).rejects.toThrow(/V9 table row root changed for sensor_logical_series/);

    const seriesUntamperDb = new Database(dbPath);
    seriesUntamperDb.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
    seriesUntamperDb.prepare("UPDATE sensor_logical_series SET purpose='temp' WHERE recorded_label='temp'").run();
    seriesUntamperDb.exec("CREATE TRIGGER sensor_logical_series_immutable_fields BEFORE UPDATE ON sensor_logical_series WHEN NEW.series_id IS NOT OLD.series_id OR NEW.terrarium_id IS NOT OLD.terrarium_id OR NEW.recorded_label IS NOT OLD.recorded_label OR NEW.created_at_ms IS NOT OLD.created_at_ms OR ((NEW.purpose IS NOT OLD.purpose OR NEW.purpose_version IS NOT OLD.purpose_version) AND (OLD.status='staged' OR NEW.purpose IS OLD.purpose OR NEW.purpose_version IS NOT (OLD.purpose_version+1) OR NEW.name IS NOT OLD.name OR NEW.name_version IS NOT OLD.name_version OR NEW.status IS NOT OLD.status OR NEW.updated_at_ms<OLD.updated_at_ms OR NOT EXISTS(SELECT 1 FROM sensor_logical_purpose_events e WHERE e.series_id=NEW.series_id AND e.prior_purpose=OLD.purpose AND e.new_purpose=NEW.purpose AND e.prior_version=OLD.purpose_version AND e.new_version=NEW.purpose_version AND e.created_at_ms=NEW.updated_at_ms))) BEGIN SELECT RAISE(ABORT,'sensor logical series scope and purpose are immutable'); END");
    seriesUntamperDb.close();

    let mockMode = null;
    function MockForwardDb(p, opts) {
      const realDb = new Database(p, opts);
      const origPrepare = realDb.prepare.bind(realDb);
      realDb.prepare = function (sql) {
        if (mockMode === 'series_count' && sql.includes('sensor_logical_series ORDER BY rowid')) return { safeIntegers: () => ({ iterate: () => [][Symbol.iterator]() }) };
        if (mockMode === 'purpose_version' && sql.includes('purpose_version <> 1')) return { get: () => ({ count: 1 }) };
        if (mockMode === 'purpose_requests' && sql.includes('SELECT COUNT(*) as count FROM sensor_logical_purpose_requests')) return { get: () => ({ count: 1 }) };
        if (mockMode === 'purpose_events' && sql.includes('SELECT COUNT(*) as count FROM sensor_logical_purpose_events')) return { get: () => ({ count: 1 }) };
        if (mockMode === 'import_applications' && sql.includes('SELECT COUNT(*) as count FROM sensor_logical_import_applications')) return { get: () => ({ count: 1 }) };
        return origPrepare(sql);
      };
      return realDb;
    }

    mockMode = 'series_count';
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database: MockForwardDb })).rejects.toThrow(/V9 table count changed for sensor_logical_series/);

    mockMode = 'purpose_version';
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database: MockForwardDb })).rejects.toThrow(/V10 logical series purpose_version not seeded to 1/);

    mockMode = 'purpose_requests';
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database: MockForwardDb })).rejects.toThrow(/V10 purpose requests table is not empty/);

    mockMode = 'purpose_events';
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database: MockForwardDb })).rejects.toThrow(/V10 purpose events table is not empty/);

    mockMode = 'import_applications';
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database: MockForwardDb })).rejects.toThrow(/V10 import applications table is not empty/);

    const CloseFailNonV10Db = function (file, options) {
      const db = new Database(file, options);
      if (file === dbPath) {
        const origPragma = db.pragma.bind(db);
        db.pragma = (str, opt) => str === 'user_version' ? 8 : origPragma(str, opt);
        const close = db.close.bind(db);
        db.close = () => { close(); throw new Error('close failed on non-V10'); };
      }
      return db;
    };
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database: CloseFailNonV10Db })).rejects.toThrow(/Sensor authority database is not V10/);

    const preFailFixture = createV9Fixture();
    const CloseFailPreCommitDb = function (file, options) {
      const db = new Database(file, options);
      if (file === preFailFixture.dbPath) {
        const close = db.close.bind(db);
        db.close = () => { close(); throw new Error('close failed before commit'); };
      }
      return db;
    };
    await expect(migrateSensorAuthorityV10({ authorityDb: preFailFixture.dbPath, backupFile: backupPath, apply: true, expectedPreflightSha256: '0'.repeat(64), offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE, fs, path, Database: CloseFailPreCommitDb })).rejects.toThrow(/Expected preflight token does not match live database/);
    fs.rmSync(preFailFixture.tempDir, { recursive: true, force: true });

    const v9DirectDb = new Database(backupPath, { readonly: true });
    expect(() => computePostflightEvidence(v9DirectDb, 'a'.repeat(64), { sha256: 'a'.repeat(64), verified: true })).toThrow(/Sensor authority schema is not V10/);
    v9DirectDb.close();

    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  }, 30000);

  test('fsyncDirectory fsyncs directory descriptor safely', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fsync-test-'));
    expect(() => fsyncDirectory(fs, tempDir)).not.toThrow();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('missing authorityDb argument throws error', async () => {
    await expect(migrateSensorAuthorityV10({})).rejects.toThrow(/database path is required/);
    await expect(migrateSensorAuthorityV10()).rejects.toThrow(/database path is required/);
  });

  // This larger real migration writes and verifies a native SQLite backup; bounded I/O headroom, not an SLA.
  test('production-shaped synthetic V9 fixture proof with hashes only', async () => {
    const { tempDir, dbPath } = createV9Fixture({
      afterV9(db) {
        db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-2', 'node-2', 'terra-2', 'light', 150);
        db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('cred-2', 'node-2', 'active', 150, null);
        const cfg2 = Buffer.from('{"channel":0,"terrarium":"terra-2","label":"light"}');
        const cal2 = Buffer.from('{"lux_factor":1.0}');
        db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-2', 'terra-2', 'light', cfg2.toString(), hash(cfg2), 150);
        db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-2', 'terra-2', 'light', cal2.toString(), hash(cal2), 150);
        db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-2', 'gen-2', 'terra-2', 'light', 1, 'active', 'capture', 150);
        db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-2', 'gen-2', 'cfg-2', 'cal-2', 150);
        db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('producer-2', 'gen-2', 'node-2', 'terra-2', 'light', 1, 'cfg-2', 'cal-2', 150);

        db.prepare('INSERT INTO sensor_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
          'producer-1', 'gen-1', 1, 'e'.repeat(64), 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'UTC', '2026-01-01T00:00:01.000Z', 1, 'c', 1, 'c', null, null
        );

        db.prepare('INSERT INTO sensor_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
          'producer-1', 'gen-1', 2, 'f'.repeat(64), 'gap_marker', 'terra-1', 'temp', 'cfg-1', 'cal-1',
          '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:02.000Z', 'UTC', '2026-01-01T00:00:03.000Z', null, null, null, null, null, null
        );

        db.prepare('INSERT INTO sensor_gap_markers VALUES (?,?,?,?,?)').run(
          'producer-1', 'gen-1', 2, 3, 'reboot'
        );

        db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?)').run(
          'series-terra-2-light', 'terra-2', 'light', 'Light Sensor', 'light monitoring', 1, 'active', 150, 150
        );
        db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run(
          'terra-2', 'Light Sensor', 'series-terra-2-light', 150
        );
        db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(
          'series-terra-2-light', 'producer-2', 'terra-2', 'light', 'v9_seed', 150
        );
      }
    });

    const backupDir = createSeparateBackupDir();
    const backupPath = path.join(backupDir, 'production-backup.db');

    const dry = await migrateSensorAuthorityV10({ authorityDb: dbPath, apply: false, fs, path, Database });
    expect(dry.status).toBe('dry_run_success');
    expect(dry.preflight_sha256).toMatch(/^[0-9a-f]{64}$/);

    const applyResult = await migrateSensorAuthorityV10({
      authorityDb: dbPath,
      backupFile: backupPath,
      apply: true,
      expectedPreflightSha256: dry.preflight_sha256,
      offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
      fs, path, Database
    });
    expect(applyResult.status).toBe('applied_success');
    expect(applyResult.postflight.schema_version).toBe('v10');
    expect(applyResult.postflight.user_version).toBe(10);
    expect(applyResult.postflight.fingerprint_sha256).toMatch(/^[0-9a-f]{64}$/);

    const verifyResult = await verifyForward({
      authorityDb: dbPath,
      backupFile: backupPath,
      expectedPreflightSha256: dry.preflight_sha256,
      fs, path, Database
    });
    expect(verifyResult.status).toBe('forward_verified_success');
    expect(verifyResult.postflight.schema_version).toBe('v10');
    expect(verifyResult.postflight.purpose_requests_count).toBe(0);
    expect(verifyResult.postflight.purpose_events_count).toBe(0);
    expect(verifyResult.postflight.import_applications_count).toBe(0);

    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  }, 30000);
});
