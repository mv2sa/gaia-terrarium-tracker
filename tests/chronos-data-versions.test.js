'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const archiver = require('archiver');
const Database = require('better-sqlite3');
const {
  assertNoWriteFlags,
  inspectAuthorityDatabase,
  inspectAppDataFormat,
  inspectTerrariumBaselines,
  inspectTerrariumsRegistry,
  inspectRetainedBackups,
  reportDataVersions
} = require('../scripts/report-data-versions');
const { expectedV10Fingerprint } = require('../lib/sensor-authority-schema-v10');
const { BACKUP_MANIFEST_ENTRY, buildBackupManifest, createBackupArchive } = require('../lib/backup-export');

function createZipArchive(destPath, files = {}) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(destPath);
    const archive = archiver('zip', { zlib: { level: 1 } });

    output.on('close', resolve);
    archive.on('error', reject);

    archive.pipe(output);
    for (const [entryName, content] of Object.entries(files)) {
      archive.append(content, { name: entryName });
    }
    archive.finalize();
  });
}

describe('Chronos CH-00: report-data-versions metadata inspector', () => {
  let tempBaseDir;
  let notesDir;
  let authorityDbPath;
  let stateDir;
  let backupsDir;

  beforeEach(() => {
    tempBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch00-test-'));
    notesDir = path.join(tempBaseDir, 'notes');
    stateDir = path.join(tempBaseDir, 'state');
    backupsDir = path.join(tempBaseDir, 'backups');
    authorityDbPath = path.join(tempBaseDir, 'sensor-authority.db');

    fs.mkdirSync(notesDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(backupsDir, { recursive: true });

    // Setup app-data-format.json
    fs.writeFileSync(path.join(stateDir, 'app-data-format.json'), JSON.stringify({
      schema_version: 2,
      app_data_format_version: 2,
      marker: 'evergreen-format-marker'
    }));

    // Setup terrariums.json (unversioned contract)
    fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
      terrariums: [
        { id: 'desert-1', name: 'Desert Enclosure' },
        { id: 'rainforest-2', name: 'Rainforest Enclosure' }
      ]
    }));

    // Setup per-terrarium enclosure_baseline.json with sensitive care content
    fs.mkdirSync(path.join(notesDir, 'desert-1'), { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'desert-1/enclosure_baseline.json'), JSON.stringify({
      schema_version: 2,
      terrarium_id: 'desert-1',
      resident_names: ['SecretDragon'],
      resident_notes: 'Confidential veterinary instructions',
      care_content: 'Confidential diet instructions'
    }));

    fs.mkdirSync(path.join(notesDir, 'rainforest-2'), { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'rainforest-2/enclosure_baseline.json'), JSON.stringify({
      schema_version: 1,
      terrarium_id: 'rainforest-2',
      resident_names: ['PrivateGecko'],
      resident_notes: 'Sensitive health notes'
    }));

    // Setup SQLite sensor authority DB
    const db = new Database(authorityDbPath);
    db.pragma('user_version = 10');
    db.pragma('application_id = 123456');
    db.exec(`
      CREATE TABLE sensor_nodes (id TEXT PRIMARY KEY, label TEXT);
      CREATE TABLE sensor_readings (id TEXT PRIMARY KEY, value REAL);
      CREATE INDEX idx_sensor_readings_value ON sensor_readings(value);
      CREATE VIEW v_active_sensors AS SELECT id FROM sensor_nodes;
      CREATE TRIGGER trg_sensor_audit AFTER INSERT ON sensor_readings BEGIN SELECT 1; END;
    `);
    db.close();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tempBaseDir && fs.existsSync(tempBaseDir)) {
      fs.rmSync(tempBaseDir, { recursive: true, force: true });
    }
  });

  describe('Strict read-only safety: rejects write and apply flags', () => {
    it.each([
      ['--apply'],
      ['--write'],
      ['--mutate'],
      ['--update'],
      ['--modify']
    ])('rejects write flag %s with APPLY_FORBIDDEN', flag => {
      expect(() => assertNoWriteFlags([flag])).toThrow(/APPLY_FORBIDDEN/);
      expect(() => assertNoWriteFlags(['--data-root=/tmp', flag])).toThrow(/APPLY_FORBIDDEN/);
    });

    it('permits read-only inspection flags', () => {
      expect(() => assertNoWriteFlags(['--data-root=/tmp', '--notes-dir=/tmp/notes'])).not.toThrow();
    });
  });

  describe('SQLite sensor authority DB inspection', () => {
    it('inspects user_version, application_id, quick_check, and object counts', () => {
      const info = inspectAuthorityDatabase(authorityDbPath);
      expect(info.exists).toBe(true);
      expect(info.user_version).toBe(10);
      expect(info.application_id).toBe(123456);
      expect(info.quick_check).toBe('ok');
      expect(info.table_count).toBeGreaterThanOrEqual(2);
      expect(info.index_count).toBeGreaterThanOrEqual(1);
      expect(info.trigger_count).toBe(1);
      expect(info.view_count).toBe(1);
      expect(typeof info.v10_fingerprint_match).toBe('boolean');
    });

    it('returns exists: false for non-existent database file', () => {
      const info = inspectAuthorityDatabase(path.join(tempBaseDir, 'nonexistent.db'));
      expect(info.exists).toBe(false);
    });

    it('inspects a synthetic WAL-mode DB without creating sidecars or modifying source entries, bytes, or modes', () => {
      const walDir = path.join(tempBaseDir, 'wal-authority');
      fs.mkdirSync(walDir, { recursive: true });
      const walDbPath = path.join(walDir, 'sensor-authority.db');

      const setupDb = new Database(walDbPath);
      setupDb.pragma('journal_mode = WAL');
      setupDb.pragma('user_version = 10');
      setupDb.pragma('application_id = 987654');
      setupDb.exec(`
        CREATE TABLE sensor_nodes (id TEXT PRIMARY KEY, label TEXT);
        CREATE TABLE sensor_readings (id TEXT PRIMARY KEY, value REAL);
        CREATE INDEX idx_wal_readings_value ON sensor_readings(value);
        CREATE VIEW v_wal_sensors AS SELECT id FROM sensor_nodes;
        CREATE TRIGGER trg_wal_audit AFTER INSERT ON sensor_readings BEGIN SELECT 1; END;
      `);
      // Checkpoint and close so source directory has only the DB file
      setupDb.pragma('wal_checkpoint(TRUNCATE)');
      setupDb.close();

      expect(fs.readdirSync(walDir)).toEqual(['sensor-authority.db']);

      const distinctiveMode = 0o640;
      fs.chmodSync(walDbPath, distinctiveMode);

      const snapshotSource = dir => {
        const entries = fs.readdirSync(dir).sort();
        const details = {};
        for (const name of entries) {
          const filePath = path.join(dir, name);
          const stat = fs.lstatSync(filePath);
          details[name] = {
            mode: stat.mode & 0o777,
            size: stat.size,
            bytes: fs.readFileSync(filePath).toString('hex')
          };
        }
        return { entries, details };
      };

      const beforeSnapshot = snapshotSource(walDir);
      expect(beforeSnapshot.details['sensor-authority.db'].mode).toBe(distinctiveMode);

      const info = inspectAuthorityDatabase(walDbPath);

      expect(info.exists).toBe(true);
      expect(info.user_version).toBe(10);
      expect(info.application_id).toBe(987654);
      expect(info.quick_check).toBe('ok');
      expect(info.table_count).toBeGreaterThanOrEqual(2);
      expect(info.index_count).toBeGreaterThanOrEqual(1);
      expect(info.trigger_count).toBe(1);
      expect(info.view_count).toBe(1);
      expect(typeof info.v10_fingerprint_match).toBe('boolean');

      const afterSnapshot = snapshotSource(walDir);
      expect(afterSnapshot.entries).toEqual(['sensor-authority.db']);
      expect(afterSnapshot).toEqual(beforeSnapshot);
    });

    it.each(['-wal', '-shm', '-journal'])('fails closed when active sidecar %s is present without modifying source', suffix => {
      const activeDir = path.join(tempBaseDir, `sidecar${suffix}`);
      fs.mkdirSync(activeDir, { recursive: true });
      const activeDbPath = path.join(activeDir, 'sensor-authority.db');

      const setupDb = new Database(activeDbPath);
      setupDb.pragma('user_version = 10');
      setupDb.exec('CREATE TABLE t (id TEXT);');
      setupDb.close();

      const distinctiveMode = 0o640;
      fs.chmodSync(activeDbPath, distinctiveMode);

      const sidecarPath = `${activeDbPath}${suffix}`;
      fs.writeFileSync(sidecarPath, Buffer.from('active-sidecar-canary-bytes'));
      fs.chmodSync(sidecarPath, 0o600);

      const snapshotSource = dir => {
        const entries = fs.readdirSync(dir).sort();
        const details = {};
        for (const name of entries) {
          const filePath = path.join(dir, name);
          const stat = fs.lstatSync(filePath);
          details[name] = {
            mode: stat.mode & 0o777,
            size: stat.size,
            bytes: fs.readFileSync(filePath).toString('hex')
          };
        }
        return { entries, details };
      };

      const beforeSnapshot = snapshotSource(activeDir);

      const info = inspectAuthorityDatabase(activeDbPath);

      expect(info.exists).toBe(true);
      expect(info.error).toBe('SQLITE_SIDECARS_PRESENT');
      expect(info.user_version).toBeUndefined();

      const afterSnapshot = snapshotSource(activeDir);
      expect(afterSnapshot).toEqual(beforeSnapshot);
    });

    it('rejects symlinks and non-regular files without opening SQLite', () => {
      const symlinkPath = path.join(tempBaseDir, 'authority-symlink.db');
      fs.symlinkSync(authorityDbPath, symlinkPath);

      const symlinkInfo = inspectAuthorityDatabase(symlinkPath);
      expect(symlinkInfo.exists).toBe(true);
      expect(symlinkInfo.error).toBe('INVALID_DATABASE_FILE');

      const dirInfo = inspectAuthorityDatabase(tempBaseDir);
      expect(dirInfo.exists).toBe(true);
      expect(dirInfo.error).toBe('INVALID_DATABASE_FILE');
    });

    it('detects and rejects source mutation during snapshot acquisition', () => {
      const origCopy = fs.copyFileSync;
      jest.spyOn(fs, 'copyFileSync').mockImplementation((src, dest) => {
        origCopy(src, dest);
        fs.appendFileSync(src, '\nEXTRA_MUTATION_BYTES');
      });

      const info = inspectAuthorityDatabase(authorityDbPath);
      expect(info.exists).toBe(true);
      expect(info.error).toBe('SOURCE_DATABASE_MUTATED');
    });
  });

  describe('Installation state & app-data-format.json inspection', () => {
    it('inspects schema_version and app_data_format_version', () => {
      const format = inspectAppDataFormat(stateDir);
      expect(format.exists).toBe(true);
      expect(format.schema_version).toBe(2);
      expect(format.app_data_format_version).toBe(2);
    });

    it('returns exists: false when directory or file is absent', () => {
      const format = inspectAppDataFormat(path.join(tempBaseDir, 'no-such-state'));
      expect(format.exists).toBe(false);
    });
  });

  describe('Per-terrarium enclosure_baseline.json inspection (never leaks care content)', () => {
    it('reports schema_version per terrarium without emitting resident names, notes, or care text', () => {
      const baselines = inspectTerrariumBaselines(notesDir);
      expect(baselines).toHaveLength(2);

      expect(baselines[0]).toEqual({ terrarium_id: 'desert-1', schema_version: 2 });
      expect(baselines[1]).toEqual({ terrarium_id: 'rainforest-2', schema_version: 1 });

      const serialized = JSON.stringify(baselines);
      expect(serialized).not.toContain('SecretDragon');
      expect(serialized).not.toContain('Confidential veterinary instructions');
      expect(serialized).not.toContain('PrivateGecko');
      expect(serialized).not.toContain('Sensitive health notes');
    });
  });

  describe('terrariums.json unversioned contract inspection', () => {
    it('validates unversioned contract and confirms no synthetic schema_version stamp is present', () => {
      const reg = inspectTerrariumsRegistry(notesDir);
      expect(reg.exists).toBe(true);
      expect(reg.valid_unversioned_contract).toBe(true);
      expect(reg.has_synthetic_schema_version).toBe(false);
      expect(reg.terrarium_count).toBe(2);
    });

    it('detects if synthetic schema_version was erroneously stamped', () => {
      fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
        schema_version: 1,
        terrariums: []
      }));
      const reg = inspectTerrariumsRegistry(notesDir);
      expect(reg.has_synthetic_schema_version).toBe(true);
    });
  });

  describe('Retained backup .zip archives inspection', () => {
    it('rejects a new default archive with an empty registry rather than falling back to V1', async () => {
      await expect(createBackupArchive({ notesDir, registry: { terrariums: [] } })).rejects.toMatchObject({ code: 'BACKUP_SELECTION_EMPTY_REGISTRY' });
    });

    it('counts a real synthetic exporter archive and every invalid or missing manifest exactly once', async () => {
      const exportNotes = path.join(tempBaseDir, 'export-notes');
      fs.mkdirSync(exportNotes);
      const registry = { default_terrarium: 'synthetic-habitat', terrariums: [{ id: 'synthetic-habitat', name: 'Synthetic habitat' }] };
      fs.writeFileSync(path.join(exportNotes, 'terrariums.json'), JSON.stringify(registry));
      const exported = await createBackupArchive({ notesDir: exportNotes, registry });
      const exportedPath = path.join(backupsDir, 'exported.zip');
      fs.writeFileSync(exportedPath, exported.buffer);
      await createZipArchive(path.join(backupsDir, 'absent.zip'), { 'other.txt': 'SECRET_CANARY' });
      // The previously used filename is not the canonical export entry.
      await createZipArchive(path.join(backupsDir, 'stale-entry.zip'), {
        'manifest.json': JSON.stringify(buildBackupManifest())
      });
      await createZipArchive(path.join(backupsDir, 'invalid-shape.zip'), {
        [BACKUP_MANIFEST_ENTRY]: JSON.stringify(['SECRET_CANARY'])
      });
      await createZipArchive(path.join(backupsDir, 'unknown-format.zip'), {
        [BACKUP_MANIFEST_ENTRY]: JSON.stringify({ format: { secret: 'SECRET_CANARY' }, version: 2, archive_scope: 'selective' })
      });
      await createZipArchive(path.join(backupsDir, 'invalid-json.zip'), {
        [BACKUP_MANIFEST_ENTRY]: '{SECRET_CANARY'
      });
      fs.writeFileSync(path.join(backupsDir, 'unreadable.zip'), 'SECRET_CANARY');
      const before = fs.readFileSync(exportedPath);
      const result = await inspectRetainedBackups(backupsDir);
      expect(result).toEqual({
        total_archives: 7,
        by_version: { 2: 1, missing_manifest: 2, invalid_manifest: 1, unknown_format: 1, unreadable: 2 },
        by_scope: { selective: 1, missing_manifest: 2, invalid_manifest: 1, unknown_format: 1, unreadable: 2 }
      });
      expect(Object.values(result.by_version).reduce((sum, count) => sum + count, 0)).toBe(7);
      expect(Object.values(result.by_scope).reduce((sum, count) => sum + count, 0)).toBe(7);
      expect(JSON.stringify(result)).not.toContain('SECRET_CANARY');
      expect(fs.readFileSync(exportedPath)).toEqual(before);
    });

    it('counts retained archives by manifest version (1 vs 2) and archive_scope', async () => {
      // Archive 1: v1 legacy archive (unscoped)
      await createZipArchive(path.join(backupsDir, 'backup-legacy-v1.zip'), {
        [BACKUP_MANIFEST_ENTRY]: JSON.stringify({ format: 'terrarium-tracker-backup', version: 1 })
      });

      // Archive 2: v2 selective archive
      await createZipArchive(path.join(backupsDir, 'backup-selective-v2.zip'), {
        [BACKUP_MANIFEST_ENTRY]: JSON.stringify({ format: 'terrarium-tracker-backup', version: 2, archive_scope: 'selective' })
      });

      // Archive 3: v2 keeper_continuity archive
      await createZipArchive(path.join(backupsDir, 'backup-continuity-v2.zip'), {
        [BACKUP_MANIFEST_ENTRY]: JSON.stringify({ format: 'terrarium-tracker-backup', version: 2, archive_scope: 'keeper_continuity' })
      });

      const backups = await inspectRetainedBackups(backupsDir);
      expect(backups.total_archives).toBe(3);
      expect(backups.by_version['1']).toBe(1);
      expect(backups.by_version['2']).toBe(2);
      expect(backups.by_scope['(unscoped)']).toBe(1);
      expect(backups.by_scope['selective']).toBe(1);
      expect(backups.by_scope['keeper_continuity']).toBe(1);
    });
  });

  describe('Full metadata-only reportDataVersions aggregation', () => {
    it.each([
      'SECRET_CANARY',
      { nested: { secret: 'SECRET_CANARY' } },
      ['SECRET_CANARY'],
      'SECRET_CANARY'.repeat(10000),
      null, 0, -1, 1.5, 2147483648, Number.MAX_SAFE_INTEGER
    ])('sanitizes untrusted persisted version and scope fields (%#)', async value => {
      const markerPath = path.join(stateDir, 'app-data-format.json');
      const baselinePath = path.join(notesDir, 'desert-1/enclosure_baseline.json');
      const marker = JSON.stringify({ schema_version: value, app_data_format_version: value });
      const baseline = JSON.stringify({ schema_version: value });
      fs.writeFileSync(markerPath, marker);
      fs.writeFileSync(baselinePath, baseline);
      const archivePath = path.join(backupsDir, 'SECRET_CANARY.zip');
      await createZipArchive(archivePath, {
        [BACKUP_MANIFEST_ENTRY]: JSON.stringify({ ...buildBackupManifest(), version: value, archive_scope: value })
      });
      const archiveBefore = fs.readFileSync(archivePath);
      const report = await reportDataVersions({ notesDir, installationStateDir: stateDir, authorityDbPath, backupsDir });
      expect(report.app_data_format.schema_version).toBe('invalid');
      expect(report.app_data_format.app_data_format_version).toBe('invalid');
      expect(report.enclosure_baselines[0].schema_version).toBe('invalid');
      expect(report.retained_backups.by_version).toEqual({ invalid: 1 });
      expect(report.retained_backups.by_scope).toEqual({ invalid: 1 });
      expect(JSON.stringify(report)).not.toContain('SECRET_CANARY');
      expect(fs.readFileSync(markerPath, 'utf8')).toBe(marker);
      expect(fs.readFileSync(baselinePath, 'utf8')).toBe(baseline);
      expect(fs.readFileSync(archivePath)).toEqual(archiveBefore);
    });

    it('reports bounded future integer versions and categorizes unknown scopes without reflecting them', async () => {
      fs.writeFileSync(path.join(stateDir, 'app-data-format.json'), JSON.stringify({
        schema_version: 2147483647, app_data_format_version: 3
      }));
      await createZipArchive(path.join(backupsDir, 'future.zip'), {
        [BACKUP_MANIFEST_ENTRY]: JSON.stringify({ ...buildBackupManifest(), version: 3, archive_scope: 'secret_canary' })
      });
      expect(inspectAppDataFormat(stateDir)).toEqual({
        exists: true, schema_version: 2147483647, app_data_format_version: 3
      });
      const report = await inspectRetainedBackups(backupsDir);
      expect(report).toEqual({ total_archives: 1, by_version: { 3: 1 }, by_scope: { unknown: 1 } });
      expect(JSON.stringify(report)).not.toContain('secret_canary');
    });

    it('distinguishes absent version metadata from invalid values and retains future baseline versions', () => {
      fs.writeFileSync(path.join(stateDir, 'app-data-format.json'), '{}');
      expect(inspectAppDataFormat(stateDir)).toEqual({
        exists: true, schema_version: null, app_data_format_version: null
      });
      fs.writeFileSync(path.join(notesDir, 'desert-1/enclosure_baseline.json'), '{"schema_version":3}');
      fs.writeFileSync(path.join(notesDir, 'rainforest-2/enclosure_baseline.json'), '{}');
      expect(inspectTerrariumBaselines(notesDir)).toEqual([
        { terrarium_id: 'desert-1', schema_version: 3 },
        { terrarium_id: 'rainforest-2', schema_version: null }
      ]);
    });

    it('sanitizes malformed baseline path identifiers, registry metadata and parser failures', async () => {
      for (const name of ['SECRET_CANARY with spaces', 'secret_canary'.repeat(10)]) {
        fs.mkdirSync(path.join(notesDir, name));
        fs.writeFileSync(path.join(notesDir, name, 'enclosure_baseline.json'), '{SECRET_CANARY');
      }
      fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
        schema_version: { secret: 'SECRET_CANARY' }, terrariums: [{ id: 'SECRET_CANARY' }]
      }));
      fs.writeFileSync(path.join(stateDir, 'app-data-format.json'), '{SECRET_CANARY');
      await createZipArchive(path.join(backupsDir, 'broken.zip'), { [BACKUP_MANIFEST_ENTRY]: '{SECRET_CANARY' });
      const report = await reportDataVersions({ notesDir, installationStateDir: stateDir, authorityDbPath, backupsDir });
      expect(report.enclosure_baselines.filter(item => item.terrarium_id === '(invalid)')).toEqual([
        { terrarium_id: '(invalid)', error: 'MALFORMED_BASELINE_JSON' },
        { terrarium_id: '(invalid)', error: 'MALFORMED_BASELINE_JSON' }
      ]);
      expect(report.app_data_format.error).toBe('MALFORMED_FORMAT_MARKER');
      expect(report.retained_backups.by_version).toEqual({ unreadable: 1 });
      expect(JSON.stringify(report)).not.toMatch(/SECRET_CANARY|secret_canary/);
    });

    it('aggregates all metadata-only inspector outputs and leaks no observation rows or secrets', async () => {
      const report = await reportDataVersions({
        notesDir,
        installationStateDir: stateDir,
        authorityDbPath,
        backupsDir
      });

      expect(report.inspection_kind).toBe('metadata_only_data_versions');
      expect(report.read_only).toBe(true);
      expect(report.sensor_authority_db.exists).toBe(true);
      expect(report.app_data_format.exists).toBe(true);
      expect(report.enclosure_baselines).toHaveLength(2);
      expect(report.terrariums_registry.exists).toBe(true);
      expect(report.retained_backups).toBeDefined();

      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain('password');
      expect(serialized).not.toContain('token');
      expect(serialized).not.toContain('Confidential');
      expect(serialized).not.toContain('SecretDragon');
    });
  });
});
