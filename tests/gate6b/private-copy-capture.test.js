'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createPositiveClosureFixture } = require('../helpers/dla-closure-fixture');
const { createSensorAssignmentDomain } = require('../../lib/sensor-assignment-domain');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const { validateV10 } = require('../../lib/sensor-authority-schema-v10');
const { assertStableSnapshot, capturePrivateCopy } = require('../../tools/gate6b/capture_private_copy');

const ROOT_PARENT = os.tmpdir();

function privateDirectory(parent, name) {
  const directory = path.join(parent, name);
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  return directory;
}

function createReading(sequence) {
  const event = {
    producer_id: 'producer-a', generation_id: 'generation-a', sequence, event_type: 'reading',
    terrarium_id: 'terra', label: 'temp', config_revision_id: 'config-a', calibration_revision_id: 'calibration-a',
    observed_at_utc: `2026-10-01T12:0${sequence}:00.000Z`,
    original_timestamp: `2026-10-01T12:0${sequence}:00.000Z`, source_timezone: 'UTC',
    raw_value: 27.25, raw_unit: 'C', calibrated_value: 27.25, calibrated_unit: 'C'
  };
  return { ...event, payload_hash: hashSensorPayload(event) };
}

async function makeFixture({ walTail = true } = {}) {
  fs.mkdirSync(ROOT_PARENT, { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join(ROOT_PARENT, 'private-copy-capture-'));
  fs.chmodSync(root, 0o700);
  expect(path.dirname(root)).toBe(os.tmpdir());
  const authorityDir = privateDirectory(root, 'authority');
  const scratchParent = privateDirectory(root, 'scratch');
  const notesDir = privateDirectory(root, 'notes');
  const authDir = privateDirectory(root, 'auth');
  const mediaDir = privateDirectory(root, 'media');
  const sourcePath = path.join(authorityDir, 'sensor-authority.sqlite');
  const fixture = createPositiveClosureFixture();
  await fixture.v10Db.backup(sourcePath);
  fs.chmodSync(sourcePath, 0o600);
  fixture.v10Db.close();

  const source = new Database(sourcePath);
  source.pragma('journal_mode=WAL');
  source.pragma('wal_autocheckpoint=0');
  if (walTail) {
    const event = createReading(6);
    source.prepare(`INSERT INTO sensor_events (
      producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,
      config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,
      received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,heater_state,heater_reason
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      event.producer_id, event.generation_id, event.sequence, event.payload_hash, event.event_type,
      event.terrarium_id, event.label, event.config_revision_id, event.calibration_revision_id,
      event.observed_at_utc, event.original_timestamp, event.source_timezone, event.observed_at_utc,
      event.raw_value, event.raw_unit, event.calibrated_value, event.calibrated_unit, null, null
    );
    validateV10(source);
  }
  const paths = { root, authorityDir, scratchParent, notesDir, authDir, mediaDir, sourcePath };
  return {
    ...paths,
    source,
    fixture,
    protectedRoots: { notesDir, authDir, mediaDir },
    capture(overrides = {}) {
      return capturePrivateCopy({ sourcePath, scratchParent, Database, fs,
        protectedRoots: { notesDir, authDir, mediaDir }, ...overrides });
    },
    cleanup() {
      try { source.close(); } catch (_) { /* already closed */ }
      try { fixture.dlaDb.close(); } catch (_) { /* already closed */ }
      try { fixture.v10Db.close(); } catch (_) { /* already closed */ }
      if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

function semanticState(db) {
  const hash = crypto.createHash('sha256');
  const queries = [
    ['sensor_events', 'SELECT rowid,producer_id,generation_id,sequence,payload_hash,event_type FROM sensor_events ORDER BY rowid'],
    ['sensor_config_revisions', 'SELECT revision_id,payload_hash,payload_json FROM sensor_config_revisions ORDER BY revision_id'],
    ['sensor_calibration_revisions', 'SELECT revision_id,payload_hash,payload_json FROM sensor_calibration_revisions ORDER BY revision_id'],
    ['sensor_writer_coordinator', 'SELECT * FROM sensor_writer_coordinator ORDER BY singleton']
  ];
  for (const [table, sql] of queries) {
    hash.update(`${table}\n`);
    for (const row of db.prepare(sql).iterate()) hash.update(`${JSON.stringify(row)}\n`);
  }
  return hash.digest('hex');
}

function failAt(stage) {
  return currentStage => {
    if (currentStage === stage) throw new Error('fault');
  };
}

function databaseWithInjectedValidationFailure({ quickCheck = false, foreignKeys = false, counts = false } = {}) {
  return class InjectedDatabase extends Database {
    constructor(filePath, options) {
      super(filePath, options);
      this.captureTarget = path.basename(filePath) === 'authority.sqlite';
      this.foreignKeyChecks = 0;
      this.quickCheckComplete = false;
    }

    pragma(statement, options) {
      if (this.captureTarget && statement === 'quick_check') {
        this.quickCheckComplete = true;
        if (quickCheck) return 'synthetic-corruption';
      }
      if (this.captureTarget && statement === 'foreign_key_check') {
        this.foreignKeyChecks += 1;
        if (foreignKeys && this.foreignKeyChecks > 1) return [{ table: 'synthetic', rowid: 1 }];
      }
      return super.pragma(statement, options);
    }

    prepare(statement, ...args) {
      const prepared = super.prepare(statement, ...args);
      if (this.captureTarget && counts && this.quickCheckComplete &&
          statement === 'SELECT COUNT(*) AS count FROM sensor_events') {
        return {
          get(...parameters) {
            return { count: prepared.get(...parameters).count + 1 };
          }
        };
      }
      return prepared;
    }
  };
}

describe('Gate6b private V10 copy capture', () => {
  test('uses SQLite Backup API for a WAL-visible, read-only validated, retained private copy', async () => {
    const fixture = await makeFixture();
    try {
      expect(fs.existsSync(`${fixture.sourcePath}-wal`)).toBe(true);
      expect(fs.statSync(`${fixture.sourcePath}-wal`).size).toBeGreaterThan(0);
      const before = semanticState(fixture.source);
      const stages = [];
      const result = await fixture.capture({ step: name => stages.push(name) });
      expect(stages).toEqual([
        'source-validated', 'backup-snapshot-opened', 'zero-coordinator-verified',
        'target-allocated', 'backup-complete', 'copy-verified', 'copy-retained'
      ]);
      expect(fs.existsSync(result.databasePath)).toBe(true);
      expect(fs.existsSync(`${result.databasePath}-wal`)).toBe(false);
      expect(fs.existsSync(`${result.databasePath}-shm`)).toBe(false);
      expect(fs.statSync(path.dirname(result.databasePath)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(result.databasePath).mode & 0o777).toBe(0o600);
      expect(result.counts).toEqual({
        physicalEvents: 4, configRevisions: 3, calibrationRevisions: 3,
        premapExclusions: 0, coordinators: 0
      });
      expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(result.schemaFingerprint).toMatch(/^[0-9a-f]{64}$/);

      const copy = new Database(result.databasePath, { readonly: true, fileMustExist: true });
      try {
        validateV10(copy);
        expect(copy.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count).toBe(4);
        expect(copy.prepare('SELECT payload_hash FROM sensor_events WHERE sequence=6').get().payload_hash)
          .toBe(fixture.source.prepare('SELECT payload_hash FROM sensor_events WHERE sequence=6').get().payload_hash);
        expect(() => copy.prepare("UPDATE sensor_events SET raw_value=0 WHERE sequence=6").run()).toThrow();
      } finally {
        copy.close();
      }
      const readonlySource = new Database(fixture.sourcePath, { readonly: true, fileMustExist: true });
      try {
        expect(() => readonlySource.pragma('user_version=99')).toThrow();
      } finally {
        readonlySource.close();
      }
      expect(semanticState(fixture.source)).toBe(before);
      expect(fixture.source.prepare('SELECT COUNT(*) AS count FROM sensor_writer_coordinator').get().count).toBe(0);
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(1);
    } finally {
      fixture.cleanup();
    }
  });

  test('refuses an existing coordinator row without clearing or otherwise changing the source', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      fixture.source.prepare(`INSERT INTO sensor_writer_coordinator
        (singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms,recovery_metadata)
        VALUES (1,'foreign-operation','another-writer','ingest','all','held',1,1,NULL)`).run();
      const before = semanticState(fixture.source);
      await expect(fixture.capture()).rejects.toMatchObject({ code: 'CAPTURE_COORDINATOR_PRESENT' });
      expect(fixture.source.prepare('SELECT COUNT(*) AS count FROM sensor_writer_coordinator').get().count).toBe(1);
      expect(semanticState(fixture.source)).toBe(before);
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects unresolved assignment operations, staged capture generations, and staged series', async () => {
    const unresolved = await makeFixture({ walTail: false });
    try {
      const domain = createSensorAssignmentDomain({ database: unresolved.source });
      const nodeMap = domain.getNodeMap('node-a');
      domain.assign({ operation_id: crypto.randomUUID(), node_id: 'node-a', base_version: nodeMap.node_version,
        destination: { channel: 2, terrarium: 'terra', name: 'Pending synthetic probe', purpose: 'Ambient' } });
      await expect(unresolved.capture()).rejects.toMatchObject({ code: 'CAPTURE_UNRESOLVED_ASSIGNMENT' });
      expect(fs.readdirSync(unresolved.scratchParent)).toHaveLength(0);
    } finally {
      unresolved.cleanup();
    }

    const stagedGeneration = await makeFixture({ walTail: false });
    try {
      stagedGeneration.source.prepare(`INSERT INTO sensor_generations
        (producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms)
        VALUES ('producer-a','staged-copy','terra','temp',2,'staged','capture',10)`).run();
      stagedGeneration.source.prepare(`INSERT INTO sensor_generation_revisions
        (producer_id,generation_id,config_revision_id,calibration_revision_id,created_at_ms)
        VALUES ('producer-a','staged-copy','config-a','calibration-a',10)`).run();
      await expect(stagedGeneration.capture()).rejects.toMatchObject({ code: 'CAPTURE_STAGED_GENERATION' });
    } finally {
      stagedGeneration.cleanup();
    }

    const stagedSeries = await makeFixture({ walTail: false });
    try {
      stagedSeries.source.prepare(`INSERT INTO sensor_logical_series
        (series_id,terrarium_id,recorded_label,name,purpose,name_version,status,created_at_ms,updated_at_ms,purpose_version)
        VALUES ('series-staged-copy','terra','staged-probe-label','Synthetic staged','Ambient',1,'staged',10,10,1)`).run();
      await expect(stagedSeries.capture()).rejects.toThrow();
      expect(() => assertStableSnapshot(stagedSeries.source)).toThrow(expect.objectContaining({ code: 'CAPTURE_STAGED_SERIES' }));
    } finally {
      stagedSeries.cleanup();
    }
  });

  test('rejects unsafe source/scratch aliases and preserves occupied neighboring allocations', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      const hardlink = path.join(fixture.root, 'source-hardlink.sqlite');
      fs.linkSync(fixture.sourcePath, hardlink);
      await expect(fixture.capture()).rejects.toMatchObject({ code: 'CAPTURE_FILE_ALIAS' });
      fs.unlinkSync(hardlink);

      const symlink = path.join(fixture.root, 'source-symlink.sqlite');
      fs.symlinkSync(fixture.sourcePath, symlink);
      await expect(fixture.capture({ sourcePath: symlink })).rejects.toMatchObject({ code: 'CAPTURE_FILE_UNSAFE' });
      fs.unlinkSync(symlink);

      const authorityAlias = path.join(fixture.root, 'authority-alias');
      fs.symlinkSync(fixture.authorityDir, authorityAlias, 'dir');
      await expect(fixture.capture({ sourcePath: path.join(authorityAlias, path.basename(fixture.sourcePath)) }))
        .rejects.toMatchObject({ code: 'CAPTURE_DIRECTORY_UNSAFE' });
      fs.unlinkSync(authorityAlias);

      const ancestorAlias = path.join(fixture.root, 'root-alias');
      fs.symlinkSync(fixture.root, ancestorAlias, 'dir');
      await expect(fixture.capture({ sourcePath: path.join(ancestorAlias, 'authority', path.basename(fixture.sourcePath)) }))
        .rejects.toMatchObject({ code: 'CAPTURE_DIRECTORY_NONCANONICAL' });
      fs.unlinkSync(ancestorAlias);
      await expect(fixture.capture({ sourcePath: path.join(fixture.sourcePath, 'child') }))
        .rejects.toMatchObject({ code: 'CAPTURE_DIRECTORY_UNSAFE' });

      const sourceMode = fs.statSync(fixture.sourcePath).mode & 0o777;
      fs.chmodSync(fixture.sourcePath, 0o644);
      await expect(fixture.capture()).rejects.toMatchObject({ code: 'CAPTURE_FILE_PERMISSIONS' });
      fs.chmodSync(fixture.sourcePath, sourceMode);

      const scratchMode = fs.statSync(fixture.scratchParent).mode & 0o777;
      fs.chmodSync(fixture.scratchParent, 0o755);
      await expect(fixture.capture()).rejects.toThrow();
      fs.chmodSync(fixture.scratchParent, scratchMode);

      const fakeOwnerFs = new Proxy(fs, {
        get(target, property) {
          if (property === 'lstatSync') {
            return targetPath => {
              const stat = fs.lstatSync(targetPath);
              if (targetPath !== fixture.authorityDir) return stat;
              const foreign = Object.create(Object.getPrototypeOf(stat));
              return Object.assign(foreign, stat, { uid: process.getuid() + 1 });
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
      await expect(fixture.capture({ fs: fakeOwnerFs })).rejects.toMatchObject({ code: 'CAPTURE_DIRECTORY_PERMISSIONS' });

      await expect(fixture.capture({ sourcePath: fixture.scratchParent }))
        .rejects.toMatchObject({ code: 'CAPTURE_FILE_UNSAFE' });

      const scratchAlias = path.join(fixture.root, 'scratch-alias');
      fs.symlinkSync(fixture.scratchParent, scratchAlias, 'dir');
      await expect(fixture.capture({ scratchParent: scratchAlias })).rejects.toThrow();
      fs.unlinkSync(scratchAlias);

      const nested = privateDirectory(fixture.authorityDir, 'nested-scratch');
      await expect(fixture.capture({ scratchParent: nested })).rejects.toThrow();

      const occupied = privateDirectory(fixture.scratchParent, 'private-copy-occupied');
      const sentinel = path.join(occupied, 'keep.txt');
      fs.writeFileSync(sentinel, 'preserve');
      const result = await fixture.capture();
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('preserve');
      expect(fs.existsSync(result.databasePath)).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects hardlinked SQLite sidecars and cleans only its own incomplete allocation', async () => {
    const fixture = await makeFixture();
    try {
      const wal = `${fixture.sourcePath}-wal`;
      expect(fs.existsSync(wal)).toBe(true);
      const walLink = path.join(fixture.root, 'wal-hardlink');
      fs.linkSync(wal, walLink);
      await expect(fixture.capture()).rejects.toMatchObject({ code: 'CAPTURE_FILE_ALIAS' });
      fs.unlinkSync(walLink);

      const movedWal = `${wal}.private-test-copy`;
      fs.renameSync(wal, movedWal);
      fs.symlinkSync(movedWal, wal);
      await expect(fixture.capture()).rejects.toMatchObject({ code: 'CAPTURE_FILE_UNSAFE' });
      fs.unlinkSync(wal);
      fs.renameSync(movedWal, wal);

      for (const failingStage of ['target-allocated', 'backup-complete']) {
        await expect(fixture.capture({ step: failAt(failingStage) })).rejects.toMatchObject({ code: 'CAPTURE_STEP_FAILED' });
        expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);
      }

      await expect(fixture.capture({ step: failAt('copy-retained') })).rejects.toMatchObject({ code: 'CAPTURE_STEP_FAILED' });
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(1);
      const completedDir = path.join(fixture.scratchParent, fs.readdirSync(fixture.scratchParent)[0]);
      expect(fs.statSync(path.join(completedDir, 'authority.sqlite')).mode & 0o777).toBe(0o600);
    } finally {
      fixture.cleanup();
    }
  });

  test('cleans an exclusive target after an injected SQLite backup failure', async () => {
    const fixture = await makeFixture();
    try {
      let backupCalls = 0;
      class FailingSecondBackup extends Database {
        backup(destination, options) {
          backupCalls += 1;
          if (backupCalls === 2) return Promise.reject(new Error('synthetic disk full'));
          return super.backup(destination, options);
        }
      }
      await expect(fixture.capture({ Database: FailingSecondBackup })).rejects.toMatchObject({ code: 'CAPTURE_FAILED' });
      expect(backupCalls).toBe(2);
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects copied integrity, foreign-key, and count-parity failures before retention', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      await expect(fixture.capture({ Database: databaseWithInjectedValidationFailure({ quickCheck: true }) }))
        .rejects.toMatchObject({ code: 'CAPTURE_INTEGRITY_FAILED' });
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);
      await expect(fixture.capture({ Database: databaseWithInjectedValidationFailure({ foreignKeys: true }) }))
        .rejects.toMatchObject({ code: 'CAPTURE_FOREIGN_KEYS_FAILED' });
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);
      await expect(fixture.capture({ Database: databaseWithInjectedValidationFailure({ counts: true }) }))
        .rejects.toMatchObject({ code: 'CAPTURE_COUNT_PARITY_FAILED' });
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  });

  test('validates arguments and accepts absent WAL/SHM sidecars', async () => {
    await expect(capturePrivateCopy()).rejects.toMatchObject({ code: 'CAPTURE_PATH_INVALID' });
    await expect(capturePrivateCopy(null)).rejects.toMatchObject({ code: 'CAPTURE_INPUT_INVALID' });
    await expect(capturePrivateCopy({ sourcePath: null, scratchParent: null, Database, fs }))
      .rejects.toMatchObject({ code: 'CAPTURE_PATH_INVALID' });
    await expect(capturePrivateCopy({ sourcePath: 'relative.sqlite', scratchParent: '/tmp', Database, fs }))
      .rejects.toMatchObject({ code: 'CAPTURE_SOURCE_PATH_INVALID' });
    await expect(capturePrivateCopy({ sourcePath: '/tmp/../tmp/source.sqlite', scratchParent: '/tmp', Database, fs }))
      .rejects.toMatchObject({ code: 'CAPTURE_SOURCE_PATH_INVALID' });
    await expect(capturePrivateCopy({ sourcePath: '/tmp/source.sqlite', scratchParent: 'relative', Database, fs }))
      .rejects.toMatchObject({ code: 'CAPTURE_SCRATCH_PATH_INVALID' });
    await expect(capturePrivateCopy({ sourcePath: '/tmp/source.sqlite', scratchParent: '/tmp/../tmp', Database, fs }))
      .rejects.toMatchObject({ code: 'CAPTURE_SCRATCH_PATH_INVALID' });
    await expect(capturePrivateCopy({ sourcePath: '/tmp/source.sqlite', scratchParent: '/tmp', fs }))
      .rejects.toMatchObject({ code: 'CAPTURE_DEPENDENCY_INVALID' });
    await expect(capturePrivateCopy({ sourcePath: '/tmp/source.sqlite', scratchParent: '/tmp', Database, fs, step: true }))
      .rejects.toMatchObject({ code: 'CAPTURE_STEP_INVALID' });

    const fixture = await makeFixture({ walTail: false });
    try {
      await expect(capturePrivateCopy({ sourcePath: path.join(fixture.authorityDir, 'missing.sqlite'),
        scratchParent: fixture.scratchParent, Database, fs })).rejects.toMatchObject({ code: 'CAPTURE_FAILED' });
      fixture.source.close();
      expect(fs.existsSync(`${fixture.sourcePath}-wal`)).toBe(false);
      expect(fs.existsSync(`${fixture.sourcePath}-shm`)).toBe(false);
      const copy = await capturePrivateCopy({ sourcePath: fixture.sourcePath,
        scratchParent: fixture.scratchParent, Database });
      expect(copy.counts.coordinators).toBe(0);
    } finally {
      fixture.cleanup();
    }
  });

  test('detects source replacement after the validated SQLite snapshot is captured', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      const moved = path.join(fixture.root, 'authority-original');
      await expect(fixture.capture({ step(stage) {
        if (stage !== 'backup-snapshot-opened') return;
        fs.renameSync(fixture.authorityDir, moved);
        fs.mkdirSync(fixture.authorityDir, { mode: 0o700 });
        fs.chmodSync(fixture.authorityDir, 0o700);
        fs.renameSync(path.join(moved, path.basename(fixture.sourcePath)), fixture.sourcePath);
      } })).rejects.toMatchObject({ code: 'CAPTURE_SOURCE_IDENTITY_CHANGED' });
      expect(fs.existsSync(fixture.sourcePath)).toBe(true);
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  });

  test('detects a source database inode replacement independently of its directory', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      const replacement = path.join(fixture.root, 'source-replacement.sqlite');
      await expect(fixture.capture({ step(stage) {
        if (stage !== 'backup-snapshot-opened') return;
        fs.renameSync(fixture.sourcePath, replacement);
        fs.copyFileSync(replacement, fixture.sourcePath);
        fs.chmodSync(fixture.sourcePath, 0o600);
      } })).rejects.toMatchObject({ code: 'CAPTURE_SOURCE_IDENTITY_CHANGED' });
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  });

  test('detects an in-place directory replacement and does not clean a foreign identity', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      const moved = path.join(fixture.root, 'authority-original');
      await expect(fixture.capture({ step(stage) {
        if (stage !== 'backup-snapshot-opened') return;
        fs.renameSync(fixture.authorityDir, moved);
        fs.mkdirSync(fixture.authorityDir, { mode: 0o700 });
        fs.chmodSync(fixture.authorityDir, 0o700);
        fs.renameSync(path.join(moved, path.basename(fixture.sourcePath)), fixture.sourcePath);
      } })).rejects.toMatchObject({ code: 'CAPTURE_SOURCE_IDENTITY_CHANGED' });
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  });

  test('allocated-directory permission failure removes only the fresh empty directory', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      const guardedFs = new Proxy(fs, {
        get(target, property) {
          if (property === 'chmodSync') {
            return (targetPath, mode) => {
              if (path.basename(targetPath).startsWith('private-copy-')) throw new Error('synthetic permission failure');
              return fs.chmodSync(targetPath, mode);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
      await expect(fixture.capture({ fs: guardedFs })).rejects.toMatchObject({ code: 'CAPTURE_FAILED' });
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  });

  test('rejects allocation device mismatch and preserves an allocation swapped to a symlink', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      let alterParentStat = false;
      const wrongDeviceFs = new Proxy(fs, {
        get(target, property) {
          if (property === 'statSync') {
            return targetPath => {
              const stat = fs.statSync(targetPath);
              if (!alterParentStat || targetPath !== fixture.scratchParent) return stat;
              const changed = Object.create(Object.getPrototypeOf(stat));
              return Object.assign(changed, stat, { dev: stat.dev + 1 });
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
      await expect(fixture.capture({ fs: wrongDeviceFs, step(stage) {
        if (stage === 'zero-coordinator-verified') alterParentStat = true;
      } })).rejects.toMatchObject({ code: 'CAPTURE_DIRECTORY_DEVICE' });
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);

      const swappingFs = new Proxy(fs, {
        get(target, property) {
          if (property === 'chmodSync') {
            return (targetPath, mode) => {
              if (!path.basename(targetPath).startsWith('private-copy-')) return fs.chmodSync(targetPath, mode);
              const moved = `${targetPath}-target`;
              fs.renameSync(targetPath, moved);
              fs.symlinkSync(moved, targetPath, 'dir');
              throw new Error('allocation replaced during private mkdir');
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
      await expect(fixture.capture({ fs: swappingFs })).rejects.toMatchObject({ code: 'CAPTURE_FAILED' });
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(2);
      const linkName = fs.readdirSync(fixture.scratchParent)
        .find(entry => entry.startsWith('private-copy-') && !entry.endsWith('-target'));
      expect(fs.lstatSync(path.join(fixture.scratchParent, linkName)).isSymbolicLink()).toBe(true);
      expect(fs.statSync(path.join(fixture.scratchParent, `${linkName}-target`)).isDirectory()).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  test('fails closed on a copied source schema that is no longer V10', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      fixture.source.pragma('user_version=9');
      await expect(fixture.capture()).rejects.toMatchObject({ code: 'CAPTURE_FAILED' });
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  });

  test('does not publish a completed artifact if its owned allocation directory identity changes', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      await expect(fixture.capture({ step(stage) {
        if (stage !== 'copy-verified') return;
        const name = fs.readdirSync(fixture.scratchParent).find(entry => entry.startsWith('private-copy-'));
        const allocation = path.join(fixture.scratchParent, name);
        fs.renameSync(allocation, `${allocation}-moved`);
        fs.mkdirSync(allocation, { mode: 0o700 });
        fs.chmodSync(allocation, 0o700);
      } })).rejects.toMatchObject({ code: 'CAPTURE_CLEANUP_IDENTITY' });
    } finally {
      fixture.cleanup();
    }
  });

  test('closes a target handle after close uncertainty and removes only its owned partial', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      class FailingTargetCloseDatabase extends Database {
        constructor(filePath, options) {
          super(filePath, options);
          this.isCaptureTarget = path.basename(filePath) === 'authority.sqlite';
          this.targetCloseCalls = 0;
        }

        close() {
          if (this.isCaptureTarget) {
            this.targetCloseCalls += 1;
            if (this.targetCloseCalls === 1) throw new Error('synthetic close uncertainty');
            if (this.targetCloseCalls === 2) {
              super.close();
              throw new Error('synthetic second close report');
            }
          }
          return super.close();
        }
      }
      await expect(fixture.capture({ Database: FailingTargetCloseDatabase }))
        .rejects.toMatchObject({ code: 'CAPTURE_CLOSE_FAILED' });
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  });

  test('retains a completed copy if closing its validated ephemeral source reports uncertainty', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      class SnapshotCloseReportsError extends Database {
        constructor(filePath, options) {
          super(filePath, options);
          this.isSnapshotCopy = path.basename(filePath) === 'authority.db' &&
            path.basename(path.dirname(filePath)).startsWith('sensor-authority-v10-snapshot-');
          this.closeReported = false;
        }

        close() {
          if (this.isSnapshotCopy && !this.closeReported) {
            this.closeReported = true;
            super.close();
            throw new Error('synthetic close report uncertainty');
          }
          return super.close();
        }
      }
      await expect(fixture.capture({ Database: SnapshotCloseReportsError }))
        .rejects.toMatchObject({ code: 'CAPTURE_SNAPSHOT_CLOSE_FAILED' });
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(1);
      const retainedDir = path.join(fixture.scratchParent, fs.readdirSync(fixture.scratchParent)[0]);
      expect(fs.statSync(path.join(retainedDir, 'authority.sqlite')).mode & 0o777).toBe(0o600);
    } finally {
      fixture.cleanup();
    }
  });

  test('only deletes the exact owned incomplete target and refuses cleanup identity drift', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      await expect(fixture.capture({ step(stage) {
        if (stage !== 'target-allocated') return;
        const name = fs.readdirSync(fixture.scratchParent).find(entry => entry.startsWith('private-copy-'));
        fs.rmSync(path.join(fixture.scratchParent, name), { recursive: true });
        throw new Error('removed owned incomplete target');
      } })).rejects.toMatchObject({ code: 'CAPTURE_STEP_FAILED' });
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);

      await expect(fixture.capture({ step(stage) {
        if (stage !== 'target-allocated') return;
        const name = fs.readdirSync(fixture.scratchParent).find(entry => entry.startsWith('private-copy-'));
        const allocation = path.join(fixture.scratchParent, name);
        const moved = `${allocation}-moved`;
        fs.renameSync(allocation, moved);
        fs.symlinkSync(moved, allocation, 'dir');
        throw new Error('swapped incomplete target identity');
      } })).rejects.toMatchObject({ code: 'CAPTURE_CLEANUP_IDENTITY' });
      expect(fs.lstatSync(path.join(fixture.scratchParent,
        fs.readdirSync(fixture.scratchParent).find(entry => entry.startsWith('private-copy-')))).isSymbolicLink()).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  test('refuses unexpected files during cleanup and safely handles inaccessible allocated paths', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      await expect(fixture.capture({ step(stage) {
        if (stage !== 'target-allocated') return;
        const name = fs.readdirSync(fixture.scratchParent).find(entry => entry.startsWith('private-copy-'));
        fs.writeFileSync(path.join(fixture.scratchParent, name, 'unexpected-marker'), 'keep');
        throw new Error('keep unexpected file');
      } })).rejects.toMatchObject({ code: 'CAPTURE_CLEANUP_NOT_EMPTY' });
      const retainedName = fs.readdirSync(fixture.scratchParent).find(entry => entry.startsWith('private-copy-'));
      expect(fs.readFileSync(path.join(fixture.scratchParent, retainedName, 'unexpected-marker'), 'utf8')).toBe('keep');
      fs.rmSync(path.join(fixture.scratchParent, retainedName), { recursive: true });

      await expect(fixture.capture({ step(stage) {
        if (stage !== 'target-allocated') return;
        const name = fs.readdirSync(fixture.scratchParent).find(entry => entry.startsWith('private-copy-'));
        fs.symlinkSync(fixture.sourcePath, path.join(fixture.scratchParent, name, 'authority.sqlite-wal'));
        throw new Error('leave symlink for cleanup guard');
      } })).rejects.toMatchObject({ code: 'CAPTURE_CLEANUP_FAILED' });
      const sidecarDir = path.join(fixture.scratchParent,
        fs.readdirSync(fixture.scratchParent).find(entry => entry.startsWith('private-copy-')));
      expect(fs.lstatSync(path.join(sidecarDir, 'authority.sqlite-wal')).isSymbolicLink()).toBe(true);
      fs.rmSync(sidecarDir, { recursive: true });

      let denyAllocationLookup = false;
      const guardedFs = new Proxy(fs, {
        get(target, property) {
          if (property === 'lstatSync') {
            return targetPath => {
              if (denyAllocationLookup && targetPath.startsWith(path.join(fixture.scratchParent, 'private-copy-'))) {
                throw Object.assign(new Error('synthetic inaccessible path'), { code: 'EACCES' });
              }
              return fs.lstatSync(targetPath);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
      await expect(fixture.capture({ fs: guardedFs, step(stage) {
        if (stage === 'target-allocated') {
          denyAllocationLookup = true;
          throw new Error('cleanup lookup failure');
        }
      } })).rejects.toMatchObject({ code: 'CAPTURE_CLEANUP_FAILED' });
    } finally {
      fixture.cleanup();
    }
  });

  test('reports failure of the captured database hash without retaining an incomplete copy', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      const brokenFs = new Proxy(fs, {
        get(target, property) {
          if (property === 'createReadStream') {
            return () => {
              const stream = new (require('events').EventEmitter)();
              process.nextTick(() => stream.emit('error', new Error('synthetic read failure')));
              return stream;
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
      await expect(fixture.capture({ fs: brokenFs })).rejects.toMatchObject({ code: 'CAPTURE_HASH_FAILED' });
      expect(fs.readdirSync(fixture.scratchParent)).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  });

  test('allocates a new exclusive target path without replacing completed copies', async () => {
    const fixture = await makeFixture({ walTail: false });
    try {
      const first = await fixture.capture();
      const second = await fixture.capture();
      expect(second.databasePath).not.toBe(first.databasePath);
      expect(fs.existsSync(first.databasePath)).toBe(true);
      expect(fs.existsSync(second.databasePath)).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });
});
