'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');
const { createBoundDlaFixture } = require('../helpers/bw07-two-server-dla');
const { materializeR1 } = require('../../lib/sensor-recovery-runtime/materialize');
const { createRecoveryRuntimeSchema } = require('../../lib/sensor-recovery-runtime/schema');
const { V10_OBJECTS } = require('../../lib/sensor-authority-schema-v10');
const { createRealV10Database } = require('../helpers/dla-fixture');
const { copyV10ToDla } = require('../helpers/dla-closure-fixture');
const { createSensorLogicalPurposeDomain } = require('../../lib/sensor-logical-purpose-domain');

describe('R1 coverage: hardened materialization targets', () => {
  let root;
  let source;
  let bound;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-cov-materialize-'));
    fs.chmodSync(root, 0o700);
    source = new Database(':memory:');
    createDlaSchema(source);
    bound = createBoundDlaFixture(source, root);
  });

  afterEach(() => {
    if (bound) bound.close();
    if (source && source.open) source.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function run(options = {}) {
    return materializeR1({ dla: bound.dla, dlaPath: bound.dlaPath,
      sourceIdentity: bound.sourceIdentity, Database, fs, ...options });
  }

  test('rejects opaque target handles, missing destinations, constructors, and relative paths', () => {
    expect(() => run({ target: { prepare() {} } })).toThrow(/handles must expose a file path/);
    expect(() => run({ r1Path: null })).toThrow(/Valid r1Path or target handle/);
    expect(() => run({ r1Path: '/tmp/r1-no-constructor', Database: null })).toThrow(/Database constructor must be provided/);
    expect(() => run({ r1Path: 'relative.sqlite' })).toThrow(/absolute and normalized/);
  });

  test('initializes memory and owned new-file targets, but removes a failed initialization inode', () => {
    const memory = run({ r1Path: ':memory:' });
    expect(memory.success).toBe(true);
    expect(memory.r1.pragma('application_id', { simple: true })).not.toBe(0);
    memory.r1.close();

    const targetPath = path.join(root, 'new-r1.sqlite');
    const disk = run({ r1Path: targetPath });
    expect(disk.success).toBe(true);
    expect(fs.statSync(targetPath).mode & 0o777).toBe(0o600);
    disk.r1.close();

    const failedPath = path.join(root, 'failed-r1.sqlite');
    function FailedDatabase(filename) {
      if (filename === failedPath) throw new Error('simulated initializer failure');
      return new Database(filename);
    }
    expect(() => run({ r1Path: failedPath, Database: FailedDatabase })).toThrow(/simulated initializer failure/);
    expect(fs.existsSync(failedPath)).toBe(false);

    const failedSchemaPath = path.join(root, 'failed-schema.sqlite');
    function FailedSchemaDatabase(filename, options) {
      const handle = new Database(filename, options);
      if (filename === failedSchemaPath) handle.exec = () => { throw new Error('schema initialization fault'); };
      return handle;
    }
    expect(() => run({ r1Path: failedSchemaPath, Database: FailedSchemaDatabase })).toThrow(/schema initialization fault/);
    expect(fs.existsSync(failedSchemaPath)).toBe(false);
  });

  test('adopts only an exact empty file handle with a canonical path', () => {
    const targetPath = path.join(root, 'empty-r1.sqlite');
    const blank = new Database(targetPath);
    blank.close();
    fs.chmodSync(targetPath, 0o600);
    const openBlank = new Database(targetPath, { fileMustExist: true });
    const result = run({ target: openBlank });
    expect(result.r1.name).toBe(targetPath);
    expect(result.r1.pragma('application_id', { simple: true })).not.toBe(0);
    result.r1.close();
    openBlank.close();

    const aliasPath = path.join(root, 'alias-r1.sqlite');
    const aliased = new Database(aliasPath);
    aliased.close();
    fs.chmodSync(aliasPath, 0o600);
    const aliasHandle = new Database(aliasPath, { fileMustExist: true });
    const nonCanonicalFs = Object.create(fs);
    nonCanonicalFs.realpathSync = file => file === aliasPath ? path.join(root, 'elsewhere.sqlite') : fs.realpathSync(file);
    expect(() => run({ target: aliasHandle, fs: nonCanonicalFs })).toThrow(/path must be canonical/);
    aliasHandle.close();
  });

  test('existing foreign database files are never relabeled as R1', () => {
    const foreignPath = path.join(root, 'foreign.sqlite');
    const foreign = new Database(foreignPath);
    foreign.exec('CREATE TABLE foreign_data (value TEXT)');
    foreign.close();
    fs.chmodSync(foreignPath, 0o600);
    expect(() => run({ r1Path: foreignPath })).toThrow(/Invalid Recovery Runtime application_id/);
    const reopened = new Database(foreignPath, { readonly: true });
    expect(reopened.prepare("SELECT 1 FROM sqlite_master WHERE name='foreign_data'").get()).toBeDefined();
    reopened.close();
  });

  test('materialization audits and refuses a pre-existing R1 machine credential', () => {
    const r1 = new Database(':memory:');
    createRecoveryRuntimeSchema(r1);
    r1.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)')
      .run('unexpected-cred', 'node-1', 'pending', 1, null);
    expect(() => run({ target: r1 })).toThrow(/sensor_node_credentials must remain empty after materialization/);
    expect(r1.prepare('SELECT count(*) c FROM sensor_node_credentials').get().c).toBe(1);
    r1.close();
  });

  test('materialization rolls back and refuses any pre-existing active credential', () => {
    const r1 = new Database(':memory:');
    createRecoveryRuntimeSchema(r1);
    r1.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)')
      .run('foreign-active', 'node-1', 'active', 1, null);
    expect(() => run({ target: r1 })).toThrow(/sensor_node_credentials must remain empty after materialization/);
    expect(r1.prepare('SELECT count(*) c FROM sensor_events').get().c).toBe(0);
    expect(r1.prepare('SELECT state FROM sensor_node_credentials WHERE credential_id=?').get('foreign-active').state)
      .toBe('active');
    r1.close();
  });

  test('materialization refuses pre-existing logical rows that diverge from the validated DLA', () => {
    const r1 = new Database(':memory:');
    createRecoveryRuntimeSchema(r1);
    r1.prepare('INSERT INTO sensor_recovery_epoch VALUES (1,?,?)').run('materialized', 1);
    r1.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('foreign-series', 'terra-1', 'temp', 'Different', 'Purpose', 1, 'active', 1, 1, 1);
    expect(() => run({ target: r1 })).toThrow(/Existing logical purpose history differs from the validated DLA/);
    expect(r1.prepare('SELECT count(*) c FROM sensor_logical_series').get().c).toBe(1);
    r1.close();
  });

  test('materialization replays a real version-one no-change purpose request', () => {
    const v10 = createRealV10Database();
    const series = v10.prepare('SELECT series_id,purpose,purpose_version FROM sensor_logical_series').get();
    const noChange = createSensorLogicalPurposeDomain({ database: v10, now: () => 2000 }).updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: '00000000-0000-4000-8000-000000000099',
      series_id: series.series_id,
      base_purpose_version: series.purpose_version,
      purpose: series.purpose
    });
    expect(noChange.result).toBe('no_change');
    const sourceDla = new Database(':memory:');
    createDlaSchema(sourceDla);
    copyV10ToDla(v10, sourceDla);
    const realSource = createBoundDlaFixture(sourceDla, root);
    const r1 = new Database(':memory:');
    try {
      materializeR1({ dla: realSource.dla, dlaPath: realSource.dlaPath,
        sourceIdentity: realSource.sourceIdentity, target: r1, Database, fs });
      const request = r1.prepare('SELECT result,purpose,purpose_version FROM sensor_logical_purpose_requests WHERE operation_id=?')
        .get('00000000-0000-4000-8000-000000000099');
      expect(request).toEqual({ result: 'no_change', purpose: series.purpose, purpose_version: series.purpose_version });
      expect(r1.prepare('SELECT purpose,purpose_version FROM sensor_logical_series WHERE series_id=?').get(series.series_id))
        .toEqual({ purpose: series.purpose, purpose_version: series.purpose_version });
      const retry = materializeR1({ dla: realSource.dla, dlaPath: realSource.dlaPath,
        sourceIdentity: realSource.sourceIdentity, target: r1, Database, fs });
      expect(retry.newRows).toBe(0);
      r1.exec('DROP TRIGGER sensor_logical_purpose_requests_no_update');
      r1.prepare('UPDATE sensor_logical_purpose_requests SET request_blob=? WHERE operation_id=?')
        .run(Buffer.from('different BLOB bytes'), '00000000-0000-4000-8000-000000000099');
      r1.exec(V10_OBJECTS.sensor_logical_purpose_requests_no_update);
      expect(() => materializeR1({ dla: realSource.dla, dlaPath: realSource.dlaPath,
        sourceIdentity: realSource.sourceIdentity, target: r1, Database, fs }))
        .toThrow(/Existing logical purpose history differs from the validated DLA/);
    } finally {
      r1.close();
      realSource.close();
      sourceDla.close();
      v10.close();
    }
  });

});
