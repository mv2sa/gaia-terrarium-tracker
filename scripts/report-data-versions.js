'use strict';

// Metadata-only Data Versions Inspector (Project Chronos CH-00).
//
// Strictly read-only inspection of persisted data and database schemas:
// - SQLite sensor authority database: user_version, application_id, quick_check,
//   table/index/trigger/view counts, and expectedV10Fingerprint match boolean.
// - Installation state app-data-format.json: schema_version & app_data_format_version.
// - Per-terrarium enclosure_baseline.json: schema_version (no resident names or care content).
// - terrariums.json: presence and unversioned contract validity.
// - Retained backup .zip archives: counts by manifest version (1 vs 2) and archive_scope.
//
// STRICT SAFETY:
// - Fails closed on any write/apply flag (APPLY_FORBIDDEN).
// - Never emits tokens, secrets, credentials, resident care text, or raw observation rows.

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { readZipEntryBuffer } = require('../lib/archive-helper');
const { BACKUP_MANIFEST_ENTRY, buildBackupManifest } = require('../lib/backup-export');
const { schemaFingerprint, expectedV10Fingerprint } = require('../lib/sensor-authority-schema-v10');

// Persisted metadata is untrusted: only bounded integers and closed categories may escape.
function metadataVersion(value) {
  if (value === undefined) return null;
  return Number.isSafeInteger(value) && value >= 1 && value <= 2147483647 ? value : 'invalid';
}

function metadataScope(value) {
  if (value === undefined) return '(unscoped)';
  if (value === 'selective' || value === 'keeper_continuity') return value;
  return typeof value === 'string' && value.length <= 64 && /^[a-z][a-z_]*$/.test(value)
    ? 'unknown' : 'invalid';
}

function assertNoWriteFlags(args = []) {
  for (const arg of args) {
    if (arg === '--apply' || arg === '--write' || arg === '--mutate' ||
        arg === '--update' || arg === '--modify') {
      throw new Error('APPLY_FORBIDDEN: report-data-versions is strictly read-only; write and apply flags are forbidden.');
    }
  }
}

function hasDatabaseSidecars(dbPath) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      fs.lstatSync(`${dbPath}${suffix}`);
      return true;
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        return true;
      }
    }
  }
  return false;
}

function inspectAuthorityDatabase(dbPath) {
  if (!dbPath || typeof dbPath !== 'string') {
    return { exists: false, error: 'Database file not found' };
  }

  let statBefore;
  try {
    statBefore = fs.lstatSync(dbPath);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { exists: false, error: 'Database file not found' };
    }
    return { exists: true, error: 'DATABASE_INSPECTION_FAILED' };
  }

  if (statBefore.isSymbolicLink() || !statBefore.isFile()) {
    return { exists: true, error: 'INVALID_DATABASE_FILE' };
  }

  if (hasDatabaseSidecars(dbPath)) {
    return { exists: true, error: 'SQLITE_SIDECARS_PRESENT' };
  }

  let tempDir = null;
  let db = null;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'authority-snapshot-'));
    try {
      fs.chmodSync(tempDir, 0o700);
    } catch (_) {}

    const snapshotPath = path.join(tempDir, 'snapshot.db');
    fs.copyFileSync(dbPath, snapshotPath);
    try {
      fs.chmodSync(snapshotPath, 0o600);
    } catch (_) {}

    let statAfter;
    try {
      statAfter = fs.lstatSync(dbPath);
    } catch (_) {
      return { exists: true, error: 'SOURCE_DATABASE_MUTATED' };
    }

    if (
      statBefore.dev !== statAfter.dev ||
      statBefore.ino !== statAfter.ino ||
      statBefore.size !== statAfter.size ||
      statBefore.mtimeMs !== statAfter.mtimeMs ||
      statBefore.ctimeMs !== statAfter.ctimeMs ||
      statBefore.mode !== statAfter.mode ||
      statAfter.isSymbolicLink() ||
      !statAfter.isFile()
    ) {
      return { exists: true, error: 'SOURCE_DATABASE_MUTATED' };
    }

    if (hasDatabaseSidecars(dbPath)) {
      return { exists: true, error: 'SQLITE_SIDECARS_PRESENT' };
    }

    db = new Database(snapshotPath, { readonly: true, fileMustExist: true });
    const userVersion = db.pragma('user_version', { simple: true });
    const applicationId = db.pragma('application_id', { simple: true });
    const quickCheck = db.pragma('quick_check', { simple: true });

    const tableCount = db.prepare("SELECT count(*) as c FROM sqlite_master WHERE type='table'").get().c;
    const indexCount = db.prepare("SELECT count(*) as c FROM sqlite_master WHERE type='index'").get().c;
    const triggerCount = db.prepare("SELECT count(*) as c FROM sqlite_master WHERE type='trigger'").get().c;
    const viewCount = db.prepare("SELECT count(*) as c FROM sqlite_master WHERE type='view'").get().c;

    let v10FingerprintMatch = false;
    try {
      const currentFingerprint = schemaFingerprint(db);
      const expectedFingerprint = expectedV10Fingerprint();
      v10FingerprintMatch = (JSON.stringify(currentFingerprint) === JSON.stringify(expectedFingerprint));
    } catch (_) {
      v10FingerprintMatch = false;
    }

    return {
      exists: true,
      user_version: userVersion,
      application_id: applicationId,
      quick_check: quickCheck === 'ok' ? 'ok' : 'failed',
      table_count: tableCount,
      index_count: indexCount,
      trigger_count: triggerCount,
      view_count: viewCount,
      v10_fingerprint_match: v10FingerprintMatch
    };
  } catch (_) {
    return { exists: true, error: 'DATABASE_INSPECTION_FAILED' };
  } finally {
    if (db) {
      try {
        db.close();
      } catch (_) {}
    }
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (_) {}
    }
  }
}

function inspectAppDataFormat(installationStateDir) {
  if (!installationStateDir || !fs.existsSync(installationStateDir)) {
    return { exists: false };
  }

  const formatPath = path.join(installationStateDir, 'app-data-format.json');
  if (!fs.existsSync(formatPath)) {
    return { exists: false };
  }

  try {
    const content = JSON.parse(fs.readFileSync(formatPath, 'utf8'));
    return {
      exists: true,
      schema_version: metadataVersion(content?.schema_version),
      app_data_format_version: metadataVersion(content?.app_data_format_version)
    };
  } catch (_) {
    return { exists: true, error: 'MALFORMED_FORMAT_MARKER' };
  }
}

function inspectTerrariumBaselines(notesDir) {
  if (!notesDir || !fs.existsSync(notesDir)) {
    return [];
  }

  const terrariumBaselines = [];
  const entries = fs.readdirSync(notesDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'auth' || entry.name.startsWith('.')) continue;
    // Match the bounded terrarium path contract used by Evergreen migration tooling.
    const terrariumId = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(entry.name) ? entry.name : '(invalid)';

    const baselineJsonPath = path.join(notesDir, entry.name, 'enclosure_baseline.json');
    if (fs.existsSync(baselineJsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(baselineJsonPath, 'utf8'));
        terrariumBaselines.push({
          terrarium_id: terrariumId,
          schema_version: metadataVersion(parsed?.schema_version)
        });
      } catch (_) {
        terrariumBaselines.push({
          terrarium_id: terrariumId,
          error: 'MALFORMED_BASELINE_JSON'
        });
      }
    }
  }

  terrariumBaselines.sort((a, b) => a.terrarium_id.localeCompare(b.terrarium_id));
  return terrariumBaselines;
}

function inspectTerrariumsRegistry(notesDir) {
  if (!notesDir) return { exists: false };

  const regPath = path.join(notesDir, 'terrariums.json');
  if (!fs.existsSync(regPath)) {
    return { exists: false };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    const isArray = Array.isArray(parsed.terrariums);
    const hasSyntheticSchemaVersion = Object.prototype.hasOwnProperty.call(parsed, 'schema_version');
    return {
      exists: true,
      valid_unversioned_contract: isArray,
      has_synthetic_schema_version: hasSyntheticSchemaVersion,
      terrarium_count: isArray ? parsed.terrariums.length : 0
    };
  } catch (_) {
    return { exists: true, error: 'MALFORMED_REGISTRY_JSON' };
  }
}

async function inspectRetainedBackups(backupsDir) {
  if (!backupsDir || !fs.existsSync(backupsDir)) {
    return { total_archives: 0, by_version: {}, by_scope: {} };
  }

  const entries = fs.readdirSync(backupsDir);
  const zipFiles = entries.filter(name => name.endsWith('.zip')).sort();

  const byVersion = {};
  const byScope = {};
  let totalArchives = 0;

  for (const zipName of zipFiles) {
    const zipPath = path.join(backupsDir, zipName);
    totalArchives++;
    let version;
    let scope;
    try {
      const raw = await readZipEntryBuffer(zipPath, BACKUP_MANIFEST_ENTRY);
      ({ version, scope } = classifyBackupManifest(raw));
    } catch (error) {
      version = scope = error.code === 'ENTRY_NOT_FOUND' ? 'missing_manifest' : 'unreadable';
    }
    byVersion[version] = (byVersion[version] || 0) + 1;
    byScope[scope] = (byScope[scope] || 0) + 1;
  }

  return {
    total_archives: totalArchives,
    by_version: byVersion,
    by_scope: byScope
  };
}

function classifyBackupManifest(raw) {
  if (!raw) return { version: 'missing_manifest', scope: 'missing_manifest' };
  const manifest = JSON.parse(raw.toString('utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { version: 'invalid_manifest', scope: 'invalid_manifest' };
  }
  if (manifest.format !== buildBackupManifest().format) {
    return { version: 'unknown_format', scope: 'unknown_format' };
  }
  return {
    version: metadataVersion(manifest.version) ?? 'unknown',
    scope: metadataScope(manifest.archive_scope)
  };
}

async function reportDataVersions({
  dataRoot = null,
  notesDir = null,
  authorityDbPath = null,
  installationStateDir = null,
  backupsDir = null
} = {}) {
  const root = dataRoot ? path.resolve(dataRoot) : path.resolve(__dirname, '..');
  const targetNotesDir = notesDir ? path.resolve(notesDir) : path.join(root, 'notes');
  const targetStateDir = installationStateDir ? path.resolve(installationStateDir) : path.join(root, 'evergreen-installation-state');
  const targetDbPath = authorityDbPath ? path.resolve(authorityDbPath) : path.join(root, 'sensor-authority/sensor-authority.db');
  const targetBackupsDir = backupsDir ? path.resolve(backupsDir) : path.join(targetNotesDir, 'backups');

  const authorityDb = inspectAuthorityDatabase(targetDbPath);
  const appDataFormat = inspectAppDataFormat(targetStateDir);
  const baselines = inspectTerrariumBaselines(targetNotesDir);
  const terrariumsRegistry = inspectTerrariumsRegistry(targetNotesDir);
  const retainedBackups = await inspectRetainedBackups(targetBackupsDir);

  return {
    inspection_kind: 'metadata_only_data_versions',
    read_only: true,
    sensor_authority_db: authorityDb,
    app_data_format: appDataFormat,
    enclosure_baselines: baselines,
    terrariums_registry: terrariumsRegistry,
    retained_backups: retainedBackups
  };
}

function parseCliArgs(args) {
  assertNoWriteFlags(args);

  const parsed = {};
  for (const arg of args) {
    if (arg.startsWith('--data-root=')) {
      parsed.dataRoot = arg.slice('--data-root='.length);
    } else if (arg.startsWith('--notes-dir=')) {
      parsed.notesDir = arg.slice('--notes-dir='.length);
    } else if (arg.startsWith('--authority-db=')) {
      parsed.authorityDbPath = arg.slice('--authority-db='.length);
    } else if (arg.startsWith('--installation-state-dir=')) {
      parsed.installationStateDir = arg.slice('--installation-state-dir='.length);
    } else if (arg.startsWith('--backups-dir=')) {
      parsed.backupsDir = arg.slice('--backups-dir='.length);
    }
  }
  return parsed;
}

async function main() {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    const report = await reportDataVersions(options);
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = 0;
  } catch (_) {
    console.error('[report-data-versions] INSPECTION_FAILED');
    process.exitCode = 1;
  }
}

if (require.main === module) {
  void main();
}

module.exports = {
  assertNoWriteFlags,
  inspectAuthorityDatabase,
  inspectAppDataFormat,
  inspectTerrariumBaselines,
  inspectTerrariumsRegistry,
  inspectRetainedBackups,
  reportDataVersions
};
