'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createPositiveClosureFixture } = require('./helpers/dla-closure-fixture');
const { createSensorLogicalSeriesV2Domain } = require('../lib/sensor-logical-series-v2-domain');
const { canonicalBytes } = require('../lib/sensor-logical-series-canonical');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { snapshotLogicalAuthorityForExport } = require('../lib/sensor-logical-authority-export-maintenance');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');
const { EXPORT_OWNER, EXPORT_TYPE, EXPORT_SCOPE } =
  require('../lib/sensor-logical-authority-export-canonical');
const { exportDla, validateDlaManifest } = require('../lib/sensor-authority-dla');
const { TABLES, DESCRIPTORS, MANIFEST_PATH, normalizeLimits } = require('../lib/sensor-authority-dla/archive-contract');
const { readSourceRows } = require('../lib/sensor-authority-dla/source-spec');
const { encodeRow } = require('../lib/sensor-authority-dla/codec');
const { sha256 } = require('../lib/sensor-authority-dla/evidence');
const { createExportStage } = require('../lib/sensor-authority-dla/export-stage');

const OP = '00000000-0000-4000-8000-000000000090';
const JOB = '00000000-0000-4000-8000-000000000091';
const context = { source_fingerprint: sha256('synthetic snapshot'), snapshot_time: '2030-01-01T00:00:00.000Z',
  export_operation_id: OP, app_version: '1.2.3', terrariums: ['terra'] };

function independentTableRoot(database, table) {
  const descriptor = DESCRIPTORS[table];
  const count = database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).safeIntegers(true).get().count;
  function frame(hash, marker, bytes) {
    const data = Buffer.from(bytes);
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(data.length));
    hash.update(marker).update(size).update(data);
  }
  const root = crypto.createHash('sha256');
  frame(root, 'D', 'GAIA_DLA_TABLE_V1');
  frame(root, 'M', table);
  const countBytes = Buffer.alloc(8);
  countBytes.writeBigUInt64BE(count);
  frame(root, 'C', countBytes);
  for (const row of readSourceRows(database, descriptor)) {
    const hash = crypto.createHash('sha256');
    frame(hash, 'D', 'GAIA_DLA_ROW_V1');
    const cells = encodeRow(row, descriptor.projectedColumns);
    cells.forEach((cell, i) => {
      frame(hash, 'K', descriptor.projectedColumns[i].name);
      const bytes = cell[0] === 'N' ? Buffer.alloc(0) : Buffer.from(cell[1], cell[0] === 'I' ? 'utf8' : cell[0] === 'R' ? 'hex' : 'base64');
      frame(hash, cell[0], bytes);
    });
    frame(root, 'H', hash.digest());
  }
  return root.digest('hex');
}

function captureError(callback) {
  try { callback(); } catch (error) { return error; }
  throw new Error('expected the callback to throw');
}

describe('DLA export from a coherent readonly V10 snapshot', () => {
  let root, fixture, source, expectedCoordinator, companionBytes;
  const authorityRoots = [];
  beforeEach(async () => {
    const parent = path.join(__dirname, '..', '.local-ci-tmp');
    fs.mkdirSync(parent, { recursive: true });
    root = fs.mkdtempSync(path.join(parent, 'dla-archive-'));
    fixture = createPositiveClosureFixture();
    await captureSnapshot();
    companionBytes = canonicalBytes(createSensorLogicalSeriesV2Domain({ database: fixture.v10Db,
      now: () => Date.parse(context.snapshot_time) }).exportLogicalSeriesMetadataV2());
  });
  afterEach(() => {
    if (source?.close) source.close();
    fixture.dlaDb.close(); fixture.v10Db.close();
    fs.rmSync(root, { recursive: true, force: true });
    for (const directory of authorityRoots) fs.rmSync(directory, { recursive: true, force: true });
    authorityRoots.length = 0;
  });
  async function captureSnapshot() {
    if (source?.close) source.close();
    const authorityRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dla-authority-'));
    authorityRoots.push(authorityRoot);
    fs.chmodSync(authorityRoot, 0o700);
    const authorityDir = path.join(authorityRoot, 'authority');
    fs.mkdirSync(authorityDir, { mode: 0o700 });
    const dbPath = path.join(authorityDir, 'source.sqlite');
    await fixture.v10Db.backup(dbPath);
    fs.chmodSync(dbPath, 0o600);
    const snapshotParent = fs.mkdtempSync(path.join(authorityRoot, 'snapshot-'));
    fs.chmodSync(snapshotParent, 0o700);
    const config = { enabled: true, runtimeSchema: 'v10', authorityDir, dbPath };
    const service = createSensorAuthorityService({ config, openStore: () => new Database(dbPath),
      hashPayload: hashSensorPayload, readCredentialSecret: () => Buffer.alloc(32),
      randomBytes: size => Buffer.alloc(size, 1), validateTerrarium: () => true, now: () => 1000 });
    source = await snapshotLogicalAuthorityForExport({ config, service, Database, fs,
      operationId: OP, jobId: JOB, snapshotParent });
    expectedCoordinator = source.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
  }
  function output(name = `output-${fs.readdirSync(root).length}`) {
    const directory = path.join(root, name); fs.mkdirSync(directory, { mode: 0o700 }); return directory;
  }
  function run(overrides = {}) {
    return exportDla({ database: source, outputDir: output(), context, companionBytes,
      expectedCoordinator, fs, Database, ...overrides });
  }

  test('real API history produces deterministic ZIP-ready files and independent source roots without credentials', () => {
    const before = fs.readFileSync(source.name);
    const opened = [];
    function DiskDatabase(name) { opened.push(name); return new Database(name); }
    const first = run({ Database: DiskDatabase });
    const second = run({ outputDir: output('repeat') });
    expect(first.sensorAuthority).toEqual(second.sensorAuthority);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toContain('/.validation/authority.sqlite');
    expect(fs.existsSync(opened[0])).toBe(false);
    expect(first.sensorAuthority.tables).toHaveLength(41);
    expect(first.stagedFiles.length).toBeGreaterThan(2);
    expect(fs.readFileSync(source.name)).toEqual(before);
    expect(source.inTransaction).toBe(false);
    const inventory = first.stagedFiles.map(({ path, size, sha256 }) => ({ path, size, sha256 }));
    expect(validateDlaManifest(first.sensorAuthority, { entries: inventory })).toBe(true);
    for (const table of first.sensorAuthority.tables) {
      expect(table.root).toBe(independentTableRoot(source, table.source));
      expect(table.rows).toBe(first.sensorAuthority.context.physical_counts[table.source]);
    }
    for (const [i, file] of first.stagedFiles.entries()) {
      const bytes = fs.readFileSync(file.filePath);
      expect(bytes).toEqual(fs.readFileSync(second.stagedFiles[i].filePath));
      expect(bytes.length).toBe(file.size); expect(sha256(bytes)).toBe(file.sha256);
      expect(fs.statSync(file.filePath).mode & 0o777).toBe(0o600);
      for (const forbidden of ['credential-a', ...['a', 'b', 'c', 'd'].map(x => x.repeat(64))]) {
        expect(bytes.includes(Buffer.from(forbidden))).toBe(false);
        if (file.path.endsWith('.ndjson')) {
          for (const line of bytes.toString().trimEnd().split('\n')) {
            for (const cell of JSON.parse(line)) {
              if (cell[0] === 'T' || cell[0] === 'B') expect(Buffer.from(cell[1], 'base64').includes(Buffer.from(forbidden))).toBe(false);
            }
          }
        }
      }
    }
    const manifest = first.stagedFiles.find(file => file.path === MANIFEST_PATH);
    expect(JSON.parse(fs.readFileSync(manifest.filePath))).toEqual(first.sensorAuthority);
  });

  test('requires exact canonical companion bytes and exact claimed counts', () => {
    const parsed = JSON.parse(companionBytes.toString('utf8'));
    const mutations = [
      Buffer.from(JSON.stringify(parsed, null, 2) + '\n'),
      Buffer.concat([companionBytes, Buffer.from('  \n')]),
      Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(parsed).reverse()))),
      Buffer.from(JSON.stringify({ ...parsed, memberships: [...parsed.memberships, parsed.memberships[0]] })),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), companionBytes]),
      Buffer.from(JSON.stringify({ ...parsed,
        generated_at: new Date(Date.parse(parsed.generated_at) + 1000).toISOString() }))
    ];
    for (const bytes of mutations) {
      const out = output();
      expect(() => exportDla({ database: source, outputDir: out, context, companionBytes: bytes,
        expectedCoordinator, fs, Database }))
        .toThrow(expect.objectContaining({ code: 'DLA_ARCHIVE_INVALID', category: 'source_state',
          check: 'companion_snapshot' }));
      expect(fs.readdirSync(out)).toEqual([]);
    }
    const accepted = run();
    expect(validateDlaManifest(accepted.sensorAuthority)).toBe(true);
    expect(() => run({ outputDir: output('bad-count'), context: { ...accepted.sensorAuthority.context,
      physical_counts: { ...accepted.sensorAuthority.context.physical_counts, sensor_events: 99 } } }))
      .toThrow(expect.objectContaining({ code: 'DLA_ARCHIVE_INVALID' }));
    expect(run({ outputDir: output('claimed'), context: accepted.sensorAuthority.context }).sensorAuthority)
      .toEqual(accepted.sensorAuthority);
  });

  test('rejects non-snapshots, malformed context/companion and any coordinator drift', () => {
    const wrongOp = '11111111-1111-4111-8111-111111111111';
    const wrongJob = '22222222-2222-4222-8222-222222222222';
    const overrides = [
      { database: fixture.v10Db }, { Database: null }, { context: null },
      { context: { ...context, unexpected: true } }, { context: { ...context, unresolved: 1 } },
      { context: { ...context, terrariums: [] } },
      { companionBytes: Buffer.from('{}') }, { companionBytes: Buffer.from([255]) }, { companionBytes: null },
      { expectedCoordinator: undefined }, { expectedCoordinator: null },
      { expectedCoordinator: { ...expectedCoordinator, owner: 'foreign' } },
      { expectedCoordinator: { ...expectedCoordinator, phase: 'draining' } },
      { expectedCoordinator: { ...expectedCoordinator, operation_id: wrongOp } },
      { expectedCoordinator: { ...expectedCoordinator, started_at_ms: expectedCoordinator.started_at_ms + 1 } },
      { expectedCoordinator: { ...expectedCoordinator,
        recovery_metadata: JSON.stringify({ contract_version: 'sensor-logical-authority-export-coordinator-v1',
          operation_id: OP, job_id: wrongJob }) } }
    ];
    for (const override of overrides) {
      const out = output(`invalid-${fs.readdirSync(root).length}`);
      expect(() => exportDla({ database: source, outputDir: out, context, companionBytes,
        expectedCoordinator, fs, Database, ...override }))
        .toThrow(expect.objectContaining({ message: 'DLA archive validation failed' }));
      expect(fs.readdirSync(out)).toEqual([]);
    }
    expect(() => run({ outputDir: output('early'),
      context: { ...context, snapshot_time: '1970-01-01T00:00:00.000Z' } }))
      .toThrow(expect.objectContaining({ category: 'source_state', check: 'coordinator' }));
  });

  test('requires exactly one held export coordinator captured through the shared maintenance API', () => {
    expect(expectedCoordinator).toMatchObject({ singleton: 1, owner: EXPORT_OWNER, type: EXPORT_TYPE,
      scope: EXPORT_SCOPE, phase: 'held', operation_id: OP });
    expect(JSON.parse(expectedCoordinator.recovery_metadata)).toMatchObject({ operation_id: OP, job_id: JOB });
    const before = source.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
    const result = run();
    expect(source.pragma('query_only', { simple: true })).toBe(1);
    expect(run({ fs: undefined }).sensorAuthority.format).toBe('gaia-sensor-authority-logical');
    expect(result.sensorAuthority.tables.some(table => table.source === 'sensor_writer_coordinator')).toBe(false);
    expect(source.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get()).toEqual(before);
  });

  test('rejects an actual draining or foreign coordinator row, not only a mismatched capture', () => {
    const mutations = [['phase', 'draining'], ['owner', 'foreign-owner'], ['type', 'restore'],
      ['scope', 'selected'], ['operation_id', '11111111-1111-4111-8111-111111111111']];
    for (const [column, value] of mutations) {
      const copyName = path.join(root, `coordinator-${column}.sqlite`);
      fs.copyFileSync(source.name, copyName); fs.chmodSync(copyName, 0o600);
      const write = new Database(copyName);
      write.prepare(`UPDATE sensor_writer_coordinator SET ${column}=? WHERE singleton=1`).run(value);
      write.close();
      const readonly = new Database(copyName, { readonly: true, fileMustExist: true });
      try {
        const expected = readonly.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
        const out = output();
        expect(() => exportDla({ database: readonly, outputDir: out, context, companionBytes,
          expectedCoordinator: expected, fs, Database }))
          .toThrow(expect.objectContaining({ code: 'DLA_ARCHIVE_INVALID', category: 'source_state',
            check: 'coordinator' }));
        expect(fs.readdirSync(out)).toEqual([]);
      } finally { readonly.close(); }
    }
  });

  test('a target that cannot close preserves only its owned temporary validation file', () => {
    const realCloses = [];
    function ThrowingCloseDatabase(name) {
      const db = new Database(name);
      const realClose = db.close.bind(db);
      realCloses.push(realClose);
      db.close = () => { throw new Error('close-failed /private/secret'); };
      return db;
    }
    const out = output();
    try {
      const error = captureError(() => exportDla({ database: source, outputDir: out, context,
        companionBytes, expectedCoordinator, fs, Database: ThrowingCloseDatabase }));
      expect(error).toEqual(expect.objectContaining({ code: 'DLA_ARCHIVE_INVALID', check: 'cleanup',
        message: 'DLA archive validation failed' }));
      expect(JSON.stringify(error)).not.toContain('private');
      expect(fs.existsSync(path.join(out, 'sensor-authority', '.validation'))).toBe(true);
    } finally {
      for (const close of realCloses) { try { close(); } catch (_) {} }
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  test('rejects source schema drift and cleans its namespace', async () => {
    const driftName = path.join(root, 'drift.sqlite');
    await fixture.v10Db.backup(driftName);
    fs.chmodSync(driftName, 0o600);
    const build = new Database(driftName);
    build.exec('CREATE TABLE unknown_source_table (id TEXT)');
    build.close();
    const drift = new Database(driftName, { readonly: true, fileMustExist: true });
    try {
      const out = output();
      expect(() => exportDla({ database: drift, outputDir: out, context, companionBytes,
        expectedCoordinator: null, fs, Database }))
        .toThrow(expect.objectContaining({ code: 'DLA_ARCHIVE_INVALID', category: 'source_state' }));
      expect(fs.readdirSync(out)).toEqual([]);
    } finally { drift.close(); }
  });

  test('classifies quota, storage, request and internal failures without leaking private detail', () => {
    const storageOut = output(); fs.writeFileSync(path.join(storageOut, 'unrelated'), 'keep');
    const badFs = Object.create(fs);
    badFs.writeSync = () => { throw Object.assign(new Error('disk full /private/secret'), { code: 'ENOSPC' }); };
    const storage = captureError(() => exportDla({ database: source, outputDir: storageOut, context,
      companionBytes, expectedCoordinator, fs: badFs, Database }));
    expect(storage).toEqual(expect.objectContaining({ code: 'DLA_ARCHIVE_INVALID', category: 'storage',
      check: 'storage', errno: 'ENOSPC' }));
    expect(fs.readdirSync(storageOut)).toEqual(['unrelated']);

    const quota = captureError(() => run({ outputDir: output('row-quota'), limits: { maxEntryBytes: 1 } }));
    expect(quota).toEqual(expect.objectContaining({ category: 'quota', check: 'row_quota' }));

    const request = captureError(() => run({ outputDir: output('context'),
      context: { ...context, snapshot_time: 'not-a-timestamp' } }));
    expect(request).toEqual(expect.objectContaining({ category: 'request', check: 'context' }));

    const sourceState = captureError(() => run({ outputDir: output('companion'),
      companionBytes: Buffer.from('{}') }));
    expect(sourceState).toEqual(expect.objectContaining({ category: 'source_state', check: 'companion_snapshot' }));

    const plainFs = Object.create(fs);
    plainFs.realpathSync = () => { throw new Error('mystery failure /private/secret'); };
    const internal = captureError(() => run({ outputDir: output('internal'), fs: plainFs }));
    expect(internal).toEqual(expect.objectContaining({ category: 'internal', check: 'internal' }));

    for (const error of [storage, quota, request, sourceState, internal]) {
      expect(error.message).toBe('DLA archive validation failed');
      expect(JSON.stringify(error)).not.toContain('private');
      expect(JSON.stringify(error)).not.toContain(root);
    }
  });
});

describe('DLA export staging owns and cleans exactly its namespace', () => {
  let stageRoot;
  beforeEach(() => {
    const parent = path.join(__dirname, '..', '.local-ci-tmp');
    fs.mkdirSync(parent, { recursive: true });
    stageRoot = fs.mkdtempSync(path.join(parent, 'dla-stage-'));
  });
  afterEach(() => { fs.rmSync(stageRoot, { recursive: true, force: true }); });

  function paths() {
    const outputDir = path.join(stageRoot, 'out');
    fs.mkdirSync(outputDir, { mode: 0o700 });
    const sourcePath = path.join(stageRoot, 'source.sqlite');
    fs.writeFileSync(sourcePath, 'x'); fs.chmodSync(sourcePath, 0o600);
    return { outputDir, sourcePath };
  }

  test('cleanup without arguments removes every owned file and directory', () => {
    const { outputDir, sourcePath } = paths();
    const stage = createExportStage({ fs, outputDir, sourcePath, limits: normalizeLimits({}) });
    const sink = stage.openFile('sensor-authority/sensor_events/0001.ndjson');
    sink.write(Buffer.from('line\n'));
    sink.finish();
    expect(() => stage.openFile('sensor-authority/plain/file.txt'))
      .toThrow(expect.objectContaining({ check: 'path' }));
    const blocks = [...stage.readBlocks('sensor-authority/sensor_events/0001.ndjson')];
    expect(Buffer.concat(blocks).toString()).toBe('line\n');
    stage.cleanup();
    expect(fs.readdirSync(outputDir)).toEqual([]);
  });

  test('cleanup reports failures and preserves the owned temporary record', () => {
    const { outputDir, sourcePath } = paths();
    const fsProxy = Object.create(fs);
    const stage = createExportStage({ fs: fsProxy, outputDir, sourcePath, limits: normalizeLimits({}) });
    const sink = stage.openFile('sensor-authority/sensor_events/0001.ndjson');
    sink.write(Buffer.from('line\n'));
    stage.validationPath();
    fsProxy.closeSync = () => { throw new Error('close failed'); };
    fsProxy.unlinkSync = () => { throw new Error('unlink failed'); };
    expect(() => stage.cleanup(true))
      .toThrow(expect.objectContaining({ code: 'DLA_ARCHIVE_INVALID', check: 'cleanup' }));
    expect(fs.existsSync(path.join(outputDir, 'sensor-authority', '.validation'))).toBe(true);
  });
});
