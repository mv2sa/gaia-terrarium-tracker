'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

const {
  isAuthProtectedPath,
  isMisplacedSecretPath
} = require('../lib/auth-data-protection');
const {
  classifyNotesPath
} = require('../lib/backup-v2-categories');
const {
  validateSelectiveManifest
} = require('../lib/backup-manifest-v2-validation');
const {
  RestorePreviewError,
  assertRestoreManifestPathAllowed,
  buildRestorePreview
} = require('../lib/restore-preview');
const {
  createSelectiveBackupArchiveToFile
} = require('../lib/backup-selective-export');
const {
  snapshotBaselineFiles,
  BACKUP_MANIFEST_ENTRY,
  buildBackupManifest
} = require('../lib/backup-export');
const {
  createZipBuffer,
  listZipEntries,
  readZipEntryBuffer,
  sha256Hex
} = require('../lib/archive-helper');

// Canonical frozen backup wire format, derived from the export manifest builder
// rather than re-declaring the literal in this file.
const BACKUP_WIRE_FORMAT = buildBackupManifest().format;

function scratchDir() {
  const dir = trackTempDir(path.join(os.tmpdir(), 'bw-c20-secret-scratch-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function writePrivateFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, content, { mode: 0o600 });
}

describe('BW-C20 selective backup misplaced secret exclusion contract', () => {
  const sampleRegistry = {
    default_terrarium: 'desert-01',
    terrariums: [
      { id: 'desert-01', name: 'Desert Vivarium', has_camera: true, has_sensors: true, role: 'animal' },
      { id: 'rainforest-02', name: 'Rainforest Habitat', has_camera: false, has_sensors: false, role: 'animal' },
      { id: 'ambient-ref', name: 'Room Ambient Reference', has_camera: false, has_sensors: true, role: 'reference' }
    ]
  };
  const selectedIds = ['desert-01'];

  describe('isMisplacedSecretPath predicate', () => {
    test('matches exact .env and .env.<variant> case-insensitively at any depth', () => {
      expect(isMisplacedSecretPath('.env')).toBe(true);
      expect(isMisplacedSecretPath('.ENV')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/.env')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/.ENV')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/photos/.env.local')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/photos/.ENV.PRODUCTION')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/nested/dir/.Env.Staging')).toBe(true);
      expect(isMisplacedSecretPath('notes/desert-01/.env.test')).toBe(true);
    });

    test('preserves .env suffix near misses such as .environment, .env_backup, and empty suffix', () => {
      expect(isMisplacedSecretPath('.environment')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/.environment')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/config/.environment')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/.env_backup')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/.env.')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/.envrc')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/my.env')).toBe(false);
    });

    test('matches any ending .key and .pem including exact .key and .pem case-insensitively', () => {
      expect(isMisplacedSecretPath('.key')).toBe(true);
      expect(isMisplacedSecretPath('.KEY')).toBe(true);
      expect(isMisplacedSecretPath('.pem')).toBe(true);
      expect(isMisplacedSecretPath('.PEM')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/server.key')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/SERVER.KEY')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/cert.pem')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/CERT.PEM')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/deep/nested/device.key')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/deep/nested/ca.pem')).toBe(true);
    });

    test('preserves .key and .pem near misses without dot or with following extensions', () => {
      expect(isMisplacedSecretPath('key')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/key')).toBe(false);
      expect(isMisplacedSecretPath('pem')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/pem')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/monkey')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/donkey')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/poem')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/keyboard.json')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/key.txt')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/pem.crt')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/server.key.bak')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/cert.pem.old')).toBe(false);
    });

    test('matches exact support.log case-insensitively', () => {
      expect(isMisplacedSecretPath('support.log')).toBe(true);
      expect(isMisplacedSecretPath('SUPPORT.LOG')).toBe(true);
      expect(isMisplacedSecretPath('Support.Log')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/support.log')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/care/support.log')).toBe(true);
      expect(isMisplacedSecretPath('notes/desert-01/logs/support.log')).toBe(true);
    });

    test('preserves support.log near misses', () => {
      expect(isMisplacedSecretPath('support.log.txt')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/my_support.log')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/support.log.bak')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/support.log.1')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/support_log')).toBe(false);
      expect(isMisplacedSecretPath('desert-01/support.logging')).toBe(false);
    });

    test('denies subtree when directory name matches any forbidden pattern', () => {
      expect(isMisplacedSecretPath('desert-01/.env/config.json')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/.env.local/file')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/.key/id_rsa')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/keys.pem/cert.txt')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/support.log/trace.dump')).toBe(true);
      expect(isMisplacedSecretPath('desert-01/deep/.key/sub/file.txt')).toBe(true);
    });
  });

  describe('classifyNotesPath integration', () => {
    test('excludes misplaced secrets under selected registered terrarium without itemizing', () => {
      // .env variants
      expect(classifyNotesPath('desert-01/.env', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('desert-01/.env.local', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      // Nested under photos/ (does NOT become uploads)
      expect(classifyNotesPath('desert-01/photos/.env', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      // Nested under residents/ (does NOT become core)
      expect(classifyNotesPath('desert-01/residents/gecko-01/secret.key', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      // Nested under care/ (does NOT become core)
      expect(classifyNotesPath('desert-01/care/support.log', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      // Nested under observations/ (does NOT become observations)
      expect(classifyNotesPath('desert-01/observations/cert.pem', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      // Subtree directory denial
      expect(classifyNotesPath('desert-01/.key/id_rsa', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
    });

    test('preserves legitimate files with near-miss names', () => {
      expect(classifyNotesPath('desert-01/.environment', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'core',
        class: 'unclassified'
      });
      expect(classifyNotesPath('desert-01/my_support.log', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'core',
        class: 'unclassified'
      });
      expect(classifyNotesPath('desert-01/photos/monkey.jpg', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'uploads'
      });
      expect(classifyNotesPath('desert-01/care/resident-weights.jsonl', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'core'
      });
    });

    test('preserves arbitrary registered terrarium ids and normal unclassified data', () => {
      const arbitraryRegistry = {
        terrariums: [
          { id: 'habitat-99', name: 'Arbitrary Habitat', role: 'animal' }
        ]
      };
      // Misplaced secret is excluded with auth-protected-paths
      expect(classifyNotesPath('habitat-99/.env', { registry: arbitraryRegistry, selectedIds: ['habitat-99'] })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      // Normal arbitrary business data is included as core unclassified
      expect(classifyNotesPath('habitat-99/custom-lighting-schedule.json', { registry: arbitraryRegistry, selectedIds: ['habitat-99'] })).toEqual({
        kind: 'file',
        terrariumId: 'habitat-99',
        category: 'core',
        class: 'unclassified'
      });
    });

    test('preserves unregistered and unselected reasons when misplaced secret filename is present', () => {
      expect(classifyNotesPath('unknown-enclosure/.env', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'not-listed-in-terrariums-json',
        itemize: true
      });
      expect(classifyNotesPath('ambient-ref/.env', { registry: sampleRegistry, selectedIds: ['desert-01'] })).toEqual({
        kind: 'excluded',
        reason: 'terrarium-not-selected',
        itemize: false
      });
    });
  });

  describe('Restore and Manifest contracts (both public paths)', () => {
    const v2ManifestTemplate = {
      format: BACKUP_WIRE_FORMAT,
      version: 2,
      archive_scope: 'selective',
      generated_at: '2026-10-09T00:00:00.000Z',
      selection: {
        terrariums: ['desert-01'],
        categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache']
      },
      terrariums: [
        { id: 'desert-01', name: 'Desert Vivarium', has_camera: true, has_sensors: true, role: 'animal' }
      ],
      default_terrarium: 'desert-01',
      categories: [
        { id: 'core', status: 'included' },
        { id: 'observations', status: 'included' },
        { id: 'reports', status: 'included' },
        { id: 'uploads', status: 'included' },
        { id: 'sensor_cache', status: 'included' },
        { id: 'sensor_authority', status: 'unavailable', reason: 'not-configured' }
      ],
      exclusions: [],
      excluded_roots: [],
      exclusions_summary: [],
      omissions: [],
      files: [],
      sensor_authority: null
    };

    test('assertRestoreManifestPathAllowed rejects misplaced secrets in selective v2 manifests with UNSUPPORTED_MANIFEST_PATH', () => {
      const v2Manifest = { ...v2ManifestTemplate };
      expect(() => assertRestoreManifestPathAllowed('notes/desert-01/.env', v2Manifest))
        .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
      expect(() => assertRestoreManifestPathAllowed('notes/desert-01/photos/.env.local', v2Manifest))
        .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
      expect(() => assertRestoreManifestPathAllowed('notes/desert-01/server.key', v2Manifest))
        .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
      expect(() => assertRestoreManifestPathAllowed('notes/desert-01/certs/ca.pem', v2Manifest))
        .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
      expect(() => assertRestoreManifestPathAllowed('notes/desert-01/support.log', v2Manifest))
        .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
      expect(() => assertRestoreManifestPathAllowed('notes/desert-01/.key/id_rsa', v2Manifest))
        .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));

      // Accepts legitimate notes paths
      expect(assertRestoreManifestPathAllowed('notes/desert-01/config.json', v2Manifest)).toBe(true);
      expect(assertRestoreManifestPathAllowed('notes/desert-01/.environment', v2Manifest)).toBe(true);
      expect(assertRestoreManifestPathAllowed('notes/desert-01/photos/monkey.jpg', v2Manifest)).toBe(true);
    });

    test('validateSelectiveManifest rejects manifests containing misplaced secret files', () => {
      const manifestWithSecret = {
        ...v2ManifestTemplate,
        files: [
          {
            path: 'notes/desert-01/.env',
            category: 'core',
            terrarium_id: 'desert-01',
            size: 42,
            sha256: 'a'.repeat(64),
            transform: 'verbatim'
          }
        ]
      };
      const res = validateSelectiveManifest(manifestWithSecret);
      expect(res.valid).toBe(false);
      expect(res.error).toContain('auth-protected-paths');
    });

    test('buildRestorePreview rejects selective v2 archives containing misplaced secrets before reads or writes', async () => {
      const secretBytes = Buffer.from('DATABASE_SECRET=supersecret', 'utf8');
      const manifestWithSecret = {
        ...v2ManifestTemplate,
        files: [
          {
            path: 'notes/desert-01/server.key',
            category: 'core',
            terrarium_id: 'desert-01',
            size: secretBytes.length,
            sha256: sha256Hex(secretBytes),
            transform: 'verbatim'
          }
        ]
      };
      const archive = await createZipBuffer([
        { name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify(manifestWithSecret, null, 2) },
        { name: 'notes/desert-01/server.key', buffer: secretBytes }
      ]);

      const notesDir = scratchDir();
      await expect(buildRestorePreview({
        buffer: archive.buffer,
        notesDir,
        existingRegistry: { terrariums: [{ id: 'desert-01' }] }
      })).rejects.toMatchObject({ code: 'UNSUPPORTED_MANIFEST' });
    });

    test('preserves existing v1 restore behavior untouched', () => {
      const v1Manifest = {
        format: BACKUP_WIRE_FORMAT,
        version: 1,
        terrariums: [{ id: 'desert-01', name: 'Desert Vivarium', role: 'animal' }],
        files: []
      };
      // Legitimate terrarium file allowed in v1
      expect(assertRestoreManifestPathAllowed('notes/desert-01/config.json', v1Manifest)).toBe(true);
      // Auth path still rejected in v1 by existing reserved roots check
      expect(() => assertRestoreManifestPathAllowed('notes/auth/local-auth.json', v1Manifest))
        .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
    });
  });

  describe('Real generated fixture selective export', () => {
    test('excludes misplaced secrets, populates exclusions_summary, and does not leak filenames or secret bytes', async () => {
      const rootNotes = scratchDir();
      const exportOut = scratchDir();

      // Write registry
      writePrivateFile(path.join(rootNotes, 'terrariums.json'), JSON.stringify(sampleRegistry, null, 2));

      // Write legitimate notes files
      const baselineData = JSON.stringify({ gen: 1, baseline: 'ok' });
      writePrivateFile(path.join(rootNotes, 'desert-01', 'enclosure_baseline.json'), baselineData);
      const configData = JSON.stringify({ enclosure: 'desert-01' });
      writePrivateFile(path.join(rootNotes, 'desert-01', 'config.json'), configData);
      const photoBytes = Buffer.from('CANARY_LEGIT_PHOTO_CONTENT', 'utf8');
      writePrivateFile(path.join(rootNotes, 'desert-01', 'photos', 'camera1.jpg'), photoBytes);

      // Write canary secret files that MUST NEVER be included or leaked
      const canaryEnv = 'SECRET_CANARY_ENV_VAL_987654321';
      writePrivateFile(path.join(rootNotes, 'desert-01', '.env'), canaryEnv);
      const canaryEnvLocal = 'SECRET_CANARY_ENV_LOCAL_VAR_123';
      writePrivateFile(path.join(rootNotes, 'desert-01', 'photos', '.env.local'), canaryEnvLocal);
      const canaryKey = '-----BEGIN RSA PRIVATE KEY-----\nCANARY_SECRET_KEY\n-----END RSA PRIVATE KEY-----';
      writePrivateFile(path.join(rootNotes, 'desert-01', 'server.key'), canaryKey);
      const canaryPem = '-----BEGIN CERTIFICATE-----\nCANARY_SECRET_CERT\n-----END CERTIFICATE-----';
      writePrivateFile(path.join(rootNotes, 'desert-01', 'certs', 'domain.pem'), canaryPem);
      const canaryLog = 'CANARY_LOG_LINE_SECRET_TOKEN_XYZ';
      writePrivateFile(path.join(rootNotes, 'desert-01', 'support.log'), canaryLog);
      const canarySubKey = 'CANARY_SUBKEY_SECRET';
      writePrivateFile(path.join(rootNotes, 'desert-01', '.key', 'token.secret'), canarySubKey);

      // Generate selective export to file
      const tmpPath = path.join(exportOut, 'in-flight.zip');
      const destPath = path.join(exportOut, 'backup.zip');
      const scratch = path.join(exportOut, 'scratch');

      const result = await createSelectiveBackupArchiveToFile({
        notesDir: rootNotes,
        registry: sampleRegistry,
        tmpPath,
        destPath,
        scratchDir: scratch,
        selection: {
          terrariums: ['desert-01'],
          categories: ['core', 'uploads']
        },
        ports: { snapshotBaselineFiles }
      });

      expect(result.path).toBe(destPath);
      const archiveBuffer = fs.readFileSync(destPath);

      // 1. Secret canary strings MUST NOT appear anywhere in the raw zip archive bytes
      expect(archiveBuffer.includes(canaryEnv)).toBe(false);
      expect(archiveBuffer.includes(canaryEnvLocal)).toBe(false);
      expect(archiveBuffer.includes('CANARY_SECRET_KEY')).toBe(false);
      expect(archiveBuffer.includes('CANARY_SECRET_CERT')).toBe(false);
      expect(archiveBuffer.includes(canaryLog)).toBe(false);
      expect(archiveBuffer.includes(canarySubKey)).toBe(false);

      // 2. Archive zip entries list must NOT contain any misplaced secret files
      const zipEntries = await listZipEntries(destPath);
      const entryNames = zipEntries.map(e => e.name);
      expect(entryNames.some(name => name.includes('.env'))).toBe(false);
      expect(entryNames.some(name => name.includes('server.key'))).toBe(false);
      expect(entryNames.some(name => name.includes('domain.pem'))).toBe(false);
      expect(entryNames.some(name => name.includes('support.log'))).toBe(false);
      expect(entryNames.some(name => name.includes('.key'))).toBe(false);

      // 3. Legitimate files are preserved with exact bytes
      expect(entryNames).toContain('notes/terrariums.json');
      expect(entryNames).toContain('notes/desert-01/enclosure_baseline.json');
      expect(entryNames).toContain('notes/desert-01/config.json');
      expect(entryNames).toContain('notes/desert-01/photos/camera1.jpg');

      const archivedBaseline = await readZipEntryBuffer(archiveBuffer, 'notes/desert-01/enclosure_baseline.json');
      expect(archivedBaseline.toString('utf8')).toBe(baselineData);

      const archivedPhoto = await readZipEntryBuffer(archiveBuffer, 'notes/desert-01/photos/camera1.jpg');
      expect(archivedPhoto.equals(photoBytes)).toBe(true);

      // 4. Manifest checks:
      const manifest = result.manifest;
      expect(manifest.version).toBe(2);
      expect(manifest.archive_scope).toBe('selective');

      // manifest.files contains NO secret paths
      const manifestFilePaths = manifest.files.map(f => f.path);
      expect(manifestFilePaths.some(p => p.includes('.env'))).toBe(false);
      expect(manifestFilePaths.some(p => p.includes('.key'))).toBe(false);
      expect(manifestFilePaths.some(p => p.includes('.pem'))).toBe(false);
      expect(manifestFilePaths.some(p => p.includes('support.log'))).toBe(false);

      // No secret filenames leaked in exclusions or excluded_roots or omissions
      expect(manifest.exclusions.some(item => typeof item === 'string' && (item.includes('.env') || item.includes('.key') || item.includes('.pem') || item.includes('support.log')))).toBe(false);
      expect(manifest.excluded_roots.some(er => er.root && (er.root.includes('.env') || er.root.includes('.key') || er.root.includes('.pem') || er.root.includes('support.log')))).toBe(false);
      expect(manifest.omissions.some(om => om.path && (om.path.includes('.env') || om.path.includes('.key') || om.path.includes('.pem') || om.path.includes('support.log')))).toBe(false);

      // exclusions_summary aggregates auth-protected-paths count
      // We placed 6 secret files inside desert-01: .env, photos/.env.local, server.key, certs/domain.pem, support.log, .key/token.secret
      const authSummary = manifest.exclusions_summary.find(s => s.reason === 'auth-protected-paths');
      expect(authSummary).toBeDefined();
      expect(authSummary.count).toBe(6);
    });
  });
});
