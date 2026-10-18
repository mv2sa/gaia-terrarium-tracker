'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { OFFLINE_CONFIRMATION_PHRASE, migrateSensorAuthorityV9 } = require('../scripts/sensor-authority-migration-v9-lib');
const { main, runIfMain } = require('../scripts/migrate-sensor-authority-v9');
const { V7_SCHEMA } = require('../lib/sensor-authority-schema');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { isV9, validateV9 } = require('../lib/sensor-authority-schema-v9');

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function createV8Fixture() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v9-cli-test-'));
  fs.chmodSync(tempDir, 0o700);
  const dbPath = path.join(tempDir, 'sensor-authority.db');

  const db = new Database(dbPath);
  db.transaction(() => db.exec(V7_SCHEMA))();
  db.pragma('user_version = 7');
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-1', 'node-1', 'terra-1', 'temp', 100);
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('cred-1', 'node-1', 'active', 100, null);

  const cfg = Buffer.from('{"channel":0,"terrarium":"terra-1","label":"temp"}');
  const cal = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-1', 'terra-1', 'temp', cfg.toString(), hash(cfg), 100);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-1', 'terra-1', 'temp', cal.toString(), hash(cal), 100);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 100);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-1', 'gen-1', 'cfg-1', 'cal-1', 100);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('producer-1', 'gen-1', 'node-1', 'terra-1', 'temp', 1, 'cfg-1', 'cal-1', 100);

  migrateV7ToV8(db);
  db.close();
  fs.chmodSync(dbPath, 0o600);

  return { tempDir, dbPath };
}

function createSeparateBackupDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v9-backup-cli-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function cleanupFixture(fixture, backupDir) {
  if (fixture?.tempDir) {
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
  }
  if (backupDir) {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('migrate-sensor-authority-v9 CLI execution and recovery', () => {
  describe('success workflow independent scenarios', () => {
    let fixture;
    let backupDir;
    let backupPath;
    let logs;
    let logger;

    beforeEach(() => {
      fixture = createV8Fixture();
      backupDir = createSeparateBackupDir();
      backupPath = path.join(backupDir, 'sensor-authority-backup.db');
      logs = [];
      logger = {
        log: msg => logs.push(msg),
        error: () => {}
      };
    });

    afterEach(() => {
      cleanupFixture(fixture, backupDir);
    });

    test('CLI main dry-run returns 0 and emits sanitized JSON without private paths', async () => {
      const codeDry = await main({
        argv: ['--authority-db', fixture.dbPath, '--pretty'],
        logger,
        dependencies: { fs, path, Database }
      });
      expect(codeDry).toBe(0);
      const parsedDry = JSON.parse(logs[0]);
      expect(parsedDry.status).toBe('dry_run_success');
      expect(parsedDry.applied).toBe(false);
      expect(parsedDry.preflight_sha256).toHaveLength(64);
      expect(logs[0]).not.toContain(fixture.tempDir);
    });

    describe('apply and verify-forward with scoped preparation', () => {
      let token;

      beforeEach(async () => {
        const code = await main({ argv: ['--authority-db', fixture.dbPath, '--pretty'], logger,
          dependencies: { fs, path, Database } });
        expect(code).toBe(0);
        const dry = JSON.parse(logs[0]);
        expect(dry.status).toBe('dry_run_success');
        expect(dry.applied).toBe(false);
        expect(dry.preflight_sha256).toHaveLength(64);
        expect(logs[0]).not.toContain(fixture.tempDir);
        token = dry.preflight_sha256;
        logs.length = 0;
      });

      test('CLI main apply returns 0 and emits sanitized JSON without private paths', async () => {
        const codeApply = await main({
          argv: [
            '--authority-db', fixture.dbPath,
            '--backup-file', backupPath,
            '--apply',
            '--expected-preflight-sha256', token,
            '--offline-confirmation', OFFLINE_CONFIRMATION_PHRASE
          ],
          logger,
          dependencies: { fs, path, Database }
        });
        expect(codeApply).toBe(0);
        const parsedApply = JSON.parse(logs[0]);
        expect(parsedApply.status).toBe('applied_success');
        expect(parsedApply.applied).toBe(true);
        expect(parsedApply.postflight.schema_version).toBe('v9');
        expect(logs[0]).not.toContain(fixture.tempDir);
      });

      describe('verify-forward independent scenario', () => {
        beforeEach(async () => {
          const code = await main({
            argv: [
              '--authority-db', fixture.dbPath,
              '--backup-file', backupPath,
              '--apply',
              '--expected-preflight-sha256', token,
              '--offline-confirmation', OFFLINE_CONFIRMATION_PHRASE
            ],
            logger,
            dependencies: { fs, path, Database }
          });
          expect(code).toBe(0);
          const applied = JSON.parse(logs[0]);
          expect(applied.status).toBe('applied_success');
          expect(applied.applied).toBe(true);
          expect(applied.postflight.schema_version).toBe('v9');
          expect(logs[0]).not.toContain(fixture.tempDir);
          logs.length = 0;
        });

        test('CLI main verify-forward returns 0 and emits sanitized JSON without private paths', async () => {
          const codeVerify = await main({
            argv: [
              '--authority-db', fixture.dbPath,
              '--backup-file', backupPath,
              '--verify-forward',
              '--expected-preflight-sha256', token
            ],
            logger,
            dependencies: { fs, path, Database }
          });
          expect(codeVerify).toBe(0);
          const parsedVerify = JSON.parse(logs[0]);
          expect(parsedVerify.status).toBe('forward_verified_success');
          expect(parsedVerify.applied).toBe(true);
        });
      });
    });
  });

  test('CLI main returns exit code 2 on usage errors and exit code 1 on operational errors with sanitized stderr JSON', async () => {
    const errorLogs = [];
    const logger = {
      log: () => {},
      error: msg => errorLogs.push(msg)
    };

    // Exit code 2: Usage error
    const codeUsage = await main({
      argv: ['--unknown-flag'],
      logger,
      dependencies: { fs, path, Database }
    });
    expect(codeUsage).toBe(2);
    const errJson1 = JSON.parse(errorLogs[0]);
    expect(errJson1).toEqual({
      status: 'error',
      code: 'SENSOR_AUTHORITY_USAGE_INVALID'
    });

    // Exit code 1: Operational error
    errorLogs.length = 0;
    const codeOp = await main({
      argv: ['--authority-db', '/nonexistent-directory/db.db'],
      logger,
      dependencies: { fs, path, Database }
    });
    expect(codeOp).toBe(1);
    const errJson2 = JSON.parse(errorLogs[0]);
    expect(errJson2).toEqual({
      status: 'error',
      code: 'SENSOR_AUTHORITY_STORAGE_INSECURE'
    });

    // Unexpected errors without a stable code use the sanitized fallback.
    errorLogs.length = 0;
    const codeUnexpected = await main({
      argv: ['--authority-db', '/absolute/db.db'],
      logger,
      dependencies: {
        fs,
        path: {
          ...path,
          isAbsolute: () => {
            throw new Error('/private/path and supplied input must not escape');
          }
        },
        Database
      }
    });
    expect(codeUnexpected).toBe(1);
    expect(JSON.parse(errorLogs[0])).toEqual({
      status: 'error',
      code: 'SENSOR_AUTHORITY_MIGRATION_FAILED'
    });
    expect(errorLogs[0]).not.toContain('/private/path');

    // Logger without error method
    const codeNoLog = await main({
      argv: ['--invalid'],
      logger: {},
      dependencies: { fs, path, Database }
    });
    expect(codeNoLog).toBe(2);

    // Default dependencies fallback
    const codeDefaultDeps = await main({
      argv: ['--invalid'],
      logger
    });
    expect(codeDefaultDeps).toBe(2);

    // Default main invocation with no params
    const codeDefault = await main();
    expect(codeDefault).toBe(2);
  });

  describe('forward verification recovery on commit output failure', () => {
    let fixture;
    let backupDir;
    let backupPath;
    let token;

    beforeEach(() => {
      fixture = createV8Fixture();
      backupDir = createSeparateBackupDir();
      backupPath = path.join(backupDir, 'output-failure.db');
    });

    beforeEach(async () => {
      const dry = await migrateSensorAuthorityV9({ authorityDb: fixture.dbPath, apply: false, fs, path, Database });
      token = dry.preflight_sha256;
    });

    afterEach(() => {
      cleanupFixture(fixture, backupDir);
    });

    test('CLI reports forward verification required when success output fails after commit', async () => {
      const errors = [];
      const code = await main({
        argv: ['--authority-db', fixture.dbPath, '--backup-file', backupPath, '--apply',
          '--expected-preflight-sha256', token,
          '--offline-confirmation', OFFLINE_CONFIRMATION_PHRASE],
        logger: { log: () => { throw new Error('output unavailable'); }, error: value => errors.push(JSON.parse(value)) },
        dependencies: { fs, path, Database }
      });
      expect(code).toBe(1);
      expect(errors).toEqual([{ status: 'error', code: 'SENSOR_AUTHORITY_FORWARD_VERIFICATION_REQUIRED' }]);
      await expect(migrateSensorAuthorityV9({ authorityDb: fixture.dbPath, backupFile: backupPath, verifyForward: true,
        expectedPreflightSha256: token, fs, path, Database })).resolves.toMatchObject({ status: 'forward_verified_success' });
    });
  });

  describe('post-commit failure requiring forward verification', () => {
    let fixture;
    let backupDir;
    let token;

    beforeEach(() => {
      fixture = createV8Fixture();
      backupDir = createSeparateBackupDir();
    });

    beforeEach(async () => {
      const dry = await migrateSensorAuthorityV9({ authorityDb: fixture.dbPath, apply: false, fs, path, Database });
      token = dry.preflight_sha256;
    });

    afterEach(() => {
      cleanupFixture(fixture, backupDir);
    });

    test.each(['close', 'permissions'])('post-commit %s failure requires forward verification and remains recoverable', async failure => {
      const backupPath = path.join(backupDir, `${failure}-failure.db`);
      let DatabaseImpl = Database;
      let step;
      if (failure === 'close') {
        DatabaseImpl = function CloseFailDatabase(...args) {
          const db = new Database(...args);
          const close = db.close.bind(db);
          db.close = () => {
            const version = db.open ? db.pragma('user_version', { simple: true }) : 0;
            close();
            if (version === 9) throw new Error('close failed after commit');
          };
          return db;
        };
      } else {
        step = name => { if (name === 'v9-after-commit') fs.chmodSync(fixture.dbPath, 0o640); };
      }
      await expect(migrateSensorAuthorityV9({ authorityDb: fixture.dbPath, backupFile: backupPath, apply: true,
        expectedPreflightSha256: token, offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
        fs, path, Database: DatabaseImpl, step })).rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_FORWARD_VERIFICATION_REQUIRED' });
      fs.chmodSync(fixture.dbPath, 0o600);
      await expect(migrateSensorAuthorityV9({ authorityDb: fixture.dbPath, backupFile: backupPath, verifyForward: true,
        expectedPreflightSha256: token, fs, path, Database })).resolves.toMatchObject({ status: 'forward_verified_success' });
    });
  });

  describe('already-V9 cases with scoped V9 apply preparation', () => {
    let fixture;
    let backupDir;
    let backupPath;
    let token;

    beforeEach(() => {
      fixture = createV8Fixture();
      backupDir = createSeparateBackupDir();
      backupPath = path.join(backupDir, 'already-v9.db');
    });

    beforeEach(async () => {
      const dry = await migrateSensorAuthorityV9({ authorityDb: fixture.dbPath, apply: false, fs, path, Database });
      token = dry.preflight_sha256;
    });

    beforeEach(async () => {
      const applied = await migrateSensorAuthorityV9({ authorityDb: fixture.dbPath, backupFile: backupPath, apply: true,
        expectedPreflightSha256: token, offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE, fs, path, Database });
      expect(applied.status).toBe('applied_success');
      expect(applied.postflight.schema_version).toBe('v9');
    });

    afterEach(() => {
      cleanupFixture(fixture, backupDir);
    });

    test.each([
      ['direct verify-forward close', 'verify', 'close'],
      ['already-V9 apply permission', 'apply', 'permissions']
    ])('%s failure is classified and a clean forward verification succeeds', async (_name, mode, failure) => {
      const DatabaseImpl = function FinalizationFailDatabase(file, options) {
        const db = new Database(file, options);
        if (file === fixture.dbPath) {
          const close = db.close.bind(db);
          db.close = () => {
            close();
            if (failure === 'close') throw new Error('verified V9 close failed');
            fs.chmodSync(fixture.dbPath, 0o640);
          };
        }
        return db;
      };
      const input = { authorityDb: fixture.dbPath, backupFile: backupPath, expectedPreflightSha256: token,
        fs, path, Database: DatabaseImpl };
      if (mode === 'verify') input.verifyForward = true;
      else Object.assign(input, { apply: true, offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE });
      await expect(migrateSensorAuthorityV9(input)).rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_FORWARD_VERIFICATION_REQUIRED' });
      fs.chmodSync(fixture.dbPath, 0o600);
      await expect(migrateSensorAuthorityV9({ authorityDb: fixture.dbPath, backupFile: backupPath, verifyForward: true,
        expectedPreflightSha256: token, fs, path, Database })).resolves.toMatchObject({ status: 'forward_verified_success' });
    });
  });

  test('runIfMain executes main and assigns process.exitCode', async () => {
    expect(runIfMain(false)).toBeNull();

    let exitCodeVal = null;
    const mockInvoke = () => Promise.resolve(0);
    const res = await runIfMain(true, mockInvoke, code => { exitCodeVal = code; });
    expect(res).toBe(0);
    expect(exitCodeVal).toBe(0);

    // Default setExitCode
    const origCode = process.exitCode;
    const res2 = await runIfMain(true, () => Promise.resolve(0));
    expect(res2).toBe(0);
    expect(process.exitCode).toBe(0);
    process.exitCode = origCode;

    // Default invoke
    const origArgv = process.argv;
    process.argv = ['node', 'migrate-sensor-authority-v9.js', '--invalid'];
    let defaultCode = null;
    const res3 = await runIfMain(true, undefined, code => { defaultCode = code; });
    expect(res3).toBe(2);
    expect(defaultCode).toBe(2);
    process.argv = origArgv;
  });
});

describe('child process SIGKILL pre-commit and post-commit recovery tests', () => {
  const preCommitHooks = [
    'v9-locked',
    'v9-objects-created',
    'v9-seeded',
    'v9-version-set',
    'v9-before-commit'
  ];

  test.each(preCommitHooks)('SIGKILL at %s leaves exact V8 state on disk with no V9 tables', hook => {
    const { tempDir, dbPath } = createV8Fixture();
    const backupDir = createSeparateBackupDir();
    const backupPath = path.join(backupDir, 'backup.db');

    const dryRun = migrateSensorAuthorityV9({
      authorityDb: dbPath,
      apply: false,
      fs, path, Database
    });
    return dryRun.then(dry => {
      const token = dry.preflight_sha256;
      const script = `
        const { migrateSensorAuthorityV9 } = require('./scripts/sensor-authority-migration-v9-lib');
        const dbPath = process.argv[1];
        const backupPath = process.argv[2];
        const token = process.argv[3];
        const crashHook = process.argv[4];

        migrateSensorAuthorityV9({
          authorityDb: dbPath,
          backupFile: backupPath,
          apply: true,
          expectedPreflightSha256: token,
          offlineConfirmation: 'app-and-sensor-delivery-stopped',
          step: s => {
            if (s === crashHook) {
              process.kill(process.pid, 'SIGKILL');
            }
          }
        }).catch(() => process.exit(1));
      `;

      const result = spawnSync(process.execPath, ['-e', script, dbPath, backupPath, token, hook], {
        cwd: path.resolve(__dirname, '..')
      });
      expect(result.signal).toBe('SIGKILL');

      // Verify V8 rollback state on disk
      const db = new Database(dbPath, { readonly: true });
      expect(isV9(db)).toBe(false);
      expect(db.pragma('user_version', { simple: true })).toBe(8);
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_series'").get()).toBeUndefined();
      db.close();

      expect(fs.existsSync(backupPath)).toBe(true);
      return migrateSensorAuthorityV9({
        authorityDb: dbPath,
        backupFile: backupPath,
        apply: true,
        expectedPreflightSha256: token,
        offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
        fs, path, Database
      }).then(retry => {
        expect(retry.status).toBe('applied_success');
        expect(retry.backup.verified).toBe(true);
      });
    }).finally(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
      fs.rmSync(backupDir, { recursive: true, force: true });
    });
  });

  test('SIGKILL at v9-after-commit leaves V9 state on disk, recoverable via verifyForward', async () => {
    const { tempDir, dbPath } = createV8Fixture();
    const backupDir = createSeparateBackupDir();
    const backupPath = path.join(backupDir, 'sensor-authority-backup.db');

    const dry = await migrateSensorAuthorityV9({ authorityDb: dbPath, apply: false, fs, path, Database });
    const token = dry.preflight_sha256;

    const script = `
      const { migrateSensorAuthorityV9 } = require('./scripts/sensor-authority-migration-v9-lib');
      const dbPath = process.argv[1];
      const backupPath = process.argv[2];
      const token = process.argv[3];

      migrateSensorAuthorityV9({
        authorityDb: dbPath,
        backupFile: backupPath,
        apply: true,
        expectedPreflightSha256: token,
        offlineConfirmation: 'app-and-sensor-delivery-stopped',
        step: s => {
          if (s === 'v9-after-commit') {
            process.kill(process.pid, 'SIGKILL');
          }
        }
      }).catch(() => process.exit(1));
    `;

    const result = spawnSync(process.execPath, ['-e', script, dbPath, backupPath, token], {
      cwd: path.resolve(__dirname, '..')
    });
    expect(result.signal).toBe('SIGKILL');

    // DB on disk is committed V9
    const db = new Database(dbPath, { readonly: true });
    expect(isV9(db)).toBe(true);
    expect(db.pragma('user_version', { simple: true })).toBe(9);
    validateV9(db);
    db.close();

    // Verify forward recovers and proves complete postflight parity
    const recoveryResult = await migrateSensorAuthorityV9({
      authorityDb: dbPath,
      backupFile: backupPath,
      verifyForward: true,
      expectedPreflightSha256: token,
      fs, path, Database
    });
    expect(recoveryResult.status).toBe('forward_verified_success');
    expect(recoveryResult.applied).toBe(true);
    expect(recoveryResult.postflight.schema_version).toBe('v9');
    expect(recoveryResult.backup.verified).toBe(true);

    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  });
});
