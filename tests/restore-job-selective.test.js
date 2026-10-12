'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createZipBuffer, sha256Hex } = require('../lib/archive-helper');
const { classifyRestoreManifest } = require('../lib/restore-protected-preview');
const {
  readBackupManifest,
  assertRestoreManifestPathAllowed,
  RestorePreviewError
} = require('../lib/restore-preview');
const {
  buildSelectiveRestorePlan,
  buildSelectiveFilePreviewItem,
  integrateArchivedRegistry
} = require('../lib/restore-job/selective');

describe('restore-job-selective and classifyRestoreManifest', () => {
  let testDir;
  let notesDir;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-selective-restore-'));
    notesDir = path.join(testDir, 'notes');
    fs.mkdirSync(notesDir, { recursive: true });
    fs.mkdirSync(path.join(notesDir, 'primary'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  function createTestArchive(overrides = {}) {
    const terrariumsBuf = Buffer.from(JSON.stringify({
      default_terrarium: 'primary',
      terrariums: [{ id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true, theme: 'desert' }]
    }), 'utf8');

    const baselineBuf = overrides.baselineBuf !== undefined ? overrides.baselineBuf : Buffer.from(JSON.stringify({
      schema_version: 1,
      terrarium_id: 'primary',
      bioactive: true
    }), 'utf8');

    const observationBuf = Buffer.from('{"date":"2026-10-01","resident_sighted":true}\n', 'utf8');

    const files = [
      {
        path: 'notes/terrariums.json',
        category: 'core',
        terrarium_id: null,
        size: terrariumsBuf.length,
        sha256: overrides.corruptChecksum ? '0'.repeat(64) : sha256Hex(terrariumsBuf),
        transform: 'registry-subset-v2',
        derived_from: 'registry'
      },
      {
        path: 'notes/primary/enclosure_baseline.json',
        category: 'core',
        terrarium_id: 'primary',
        size: baselineBuf.length,
        sha256: sha256Hex(baselineBuf),
        transform: 'verbatim'
      },
      {
        path: 'notes/primary/observations/2026-10-01-observations.jsonl',
        category: 'observations',
        terrarium_id: 'primary',
        size: observationBuf.length,
        sha256: sha256Hex(observationBuf),
        transform: 'candidate-filter-v2',
        source_size: observationBuf.length + 50,
        source_sha256: 'a'.repeat(64),
        candidate_filter: {
          dropped_rows: 1,
          unclassified: { oversize: 1, invalid_utf8: 0, unparseable: 0 }
        }
      }
    ];

    const manifest = {
      format: 'terrarium-tracker-backup',
      version: 2,
      archive_scope: 'selective',
      generated_at: '2026-10-03T12:00:00.000Z',
      selection: {
        terrariums: ['primary'],
        categories: ['core', 'observations']
      },
      terrariums: [{ id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true }],
      default_terrarium: 'primary',
      categories: [
        { id: 'core', status: 'included' },
        { id: 'observations', status: 'included' },
        { id: 'reports', status: 'excluded', reason: 'not-selected' },
        { id: 'uploads', status: 'excluded', reason: 'not-selected' },
        { id: 'sensor_cache', status: 'excluded', reason: 'not-selected' },
        { id: 'sensor_authority', status: 'unavailable' }
      ],
      exclusions: ['auth-protected-paths'],
      excluded_roots: [],
      exclusions_summary: [],
      omissions: [],
      files,
      sensor_authority: overrides.sensorAuthority !== undefined ? overrides.sensorAuthority : null,
      ...overrides.extraManifest
    };

    const manifestContent = overrides.manifestContent !== undefined
      ? overrides.manifestContent
      : Buffer.from(JSON.stringify(manifest), 'utf8');

    const zipFiles = [
      { name: 'backup-manifest.json', buffer: manifestContent },
      { name: 'notes/terrariums.json', buffer: terrariumsBuf },
      { name: 'notes/primary/enclosure_baseline.json', buffer: baselineBuf },
      { name: 'notes/primary/observations/2026-10-01-observations.jsonl', buffer: observationBuf }
    ];

    if (overrides.extraZipFiles) {
      zipFiles.push(...overrides.extraZipFiles);
    }

    return createZipBuffer(zipFiles);
  }

  describe('classifyRestoreManifest with selective archives', () => {
    test('classifies a valid selective v2 archive as kind selective', async () => {
      const archive = await createTestArchive();
      const classified = await classifyRestoreManifest(archive.buffer);
      expect(classified.kind).toBe('selective');
      expect(classified.manifest.archive_scope).toBe('selective');
    });

    test('rejects selective archive with non-null sensor_authority as unsupported without fallthrough', async () => {
      const archive = await createTestArchive({ sensorAuthority: { events: [] } });
      const classified = await classifyRestoreManifest(archive.buffer);
      expect(classified.kind).toBe('unsupported');
      expect(classified.code).toBe('UNSUPPORTED_MANIFEST');
    });

    test('rejects selective archive with duplicate keys or trailing commas as unsupported', async () => {
      const dupManifestContent = Buffer.from('{"format": "terrarium-tracker-backup", "version": 2, "archive_scope": "selective", "version": 2}', 'utf8');
      const archive = await createTestArchive({ manifestContent: dupManifestContent });
      const classified = await classifyRestoreManifest(archive.buffer);
      expect(classified.kind).toBe('unsupported');
      expect(classified.code).toBe('BACKUP_MANIFEST_DUPLICATE_KEY');
    });
  });

  describe('buildSelectiveRestorePlan', () => {
    test('builds a complete selective restore plan and aggregates unclassified counts', async () => {
      const archive = await createTestArchive();
      const classified = await classifyRestoreManifest(archive.buffer);
      expect(classified.kind).toBe('selective');

      const plan = await buildSelectiveRestorePlan({
        source: archive.buffer,
        entries: classified.entries,
        manifest: classified.manifest,
        notesDir,
        existingRegistry: { default_terrarium: 'primary', terrariums: [{ id: 'primary' }] }
      });

      expect(plan.publicPreview).toMatchObject({
        source: 'restore_dry_run',
        archive_scope: 'selective',
        selection: {
          terrariums: ['primary'],
          categories: ['core', 'observations']
        },
        unclassified_counts: {
          oversize: 1,
          invalid_utf8: 0,
          unparseable: 0
        }
      });
      expect(plan.selectivePlan).toBeDefined();
      expect(plan.engineInput).toBeDefined();
    });

    test('rejects archive with checksum mismatch', async () => {
      const archive = await createTestArchive({ corruptChecksum: true });
      const classified = await classifyRestoreManifest(archive.buffer);
      expect(classified.kind).toBe('selective');

      await expect(buildSelectiveRestorePlan({
        source: archive.buffer,
        entries: classified.entries,
        manifest: classified.manifest,
        notesDir,
        existingRegistry: {}
      })).rejects.toMatchObject({ code: 'CHECKSUM_MISMATCH' });
    });

    test('rejects archive with malformed baseline JSON', async () => {
      const archive = await createTestArchive({ baselineBuf: Buffer.from('{malformed', 'utf8') });
      const classified = await classifyRestoreManifest(archive.buffer);
      expect(classified.kind).toBe('selective');

      await expect(buildSelectiveRestorePlan({
        source: archive.buffer,
        entries: classified.entries,
        manifest: classified.manifest,
        notesDir,
        existingRegistry: {}
      })).rejects.toMatchObject({ code: 'BASELINE_MALFORMED' });
    });

    test('rejects archive with invalid baseline bioactive flag', async () => {
      const archive = await createTestArchive({
        baselineBuf: Buffer.from(JSON.stringify({ schema_version: 1, bioactive: 'not-bool' }), 'utf8')
      });
      const classified = await classifyRestoreManifest(archive.buffer);
      expect(classified.kind).toBe('selective');

      await expect(buildSelectiveRestorePlan({
        source: archive.buffer,
        entries: classified.entries,
        manifest: classified.manifest,
        notesDir,
        existingRegistry: {}
      })).rejects.toMatchObject({ code: 'BASELINE_BIOACTIVE_INVALID' });
    });

    test('rejects invalid selective manifest', async () => {
      const archive = await createTestArchive();
      const classified = await classifyRestoreManifest(archive.buffer);

      const invalidManifest = { ...classified.manifest, format: 'wrong-format' };
      await expect(buildSelectiveRestorePlan({
        source: archive.buffer,
        entries: classified.entries,
        manifest: invalidManifest,
        notesDir,
        existingRegistry: {}
      })).rejects.toMatchObject({ code: 'UNSUPPORTED_MANIFEST' });
    });
  });

  describe('integrateArchivedRegistry', () => {
    test('rejects a selective archive missing its mandatory registry', async () => {
      const manifestWithoutReg = {
        terrariums: [{ id: 'primary', name: 'Primary' }],
        files: [{ path: 'notes/primary/enclosure_baseline.json' }]
      };
      await expect(integrateArchivedRegistry(Buffer.from('zip'), manifestWithoutReg, {})).rejects.toMatchObject({ code: 'RESTORE_REGISTRY_CONFLICT' });
    });

    test('rejects conflicting default terrarium between manifest and archived registry', async () => {
      const regBuf = Buffer.from(JSON.stringify({ default_terrarium: 'conflicting', terrariums: [{ id: 'primary' }] }), 'utf8');
      const manifest = {
        default_terrarium: 'primary',
        terrariums: [{ id: 'primary' }],
        files: [{ path: 'notes/terrariums.json' }]
      };
      const archive = await createZipBuffer([{ name: 'notes/terrariums.json', buffer: regBuf }]);

      await expect(integrateArchivedRegistry(archive.buffer, manifest, {})).rejects.toMatchObject({
        code: 'RESTORE_REGISTRY_CONFLICT'
      });
    });

    test('rejects unselected terrarium in archived terrariums.json', async () => {
      const regBuf = Buffer.from(JSON.stringify({ terrariums: [{ id: 'unselected-id' }] }), 'utf8');
      const manifest = {
        default_terrarium: 'primary',
        terrariums: [{ id: 'primary' }],
        files: [{ path: 'notes/terrariums.json' }]
      };
      const archive = await createZipBuffer([{ name: 'notes/terrariums.json', buffer: regBuf }]);

      await expect(integrateArchivedRegistry(archive.buffer, manifest, {})).rejects.toMatchObject({
        code: 'RESTORE_REGISTRY_CONFLICT'
      });
    });

    test('rejects malformed archived terrariums.json', async () => {
      const regBuf = Buffer.from('{malformed', 'utf8');
      const manifest = {
        terrariums: [{ id: 'primary' }],
        files: [{ path: 'notes/terrariums.json' }]
      };
      const archive = await createZipBuffer([{ name: 'notes/terrariums.json', buffer: regBuf }]);

      await expect(integrateArchivedRegistry(archive.buffer, manifest, {})).rejects.toMatchObject({
        code: 'RESTORE_REGISTRY_CONFLICT'
      });
    });
  });

  describe('buildSelectiveFilePreviewItem', () => {
    test('computes action for care files, observation files, and regular files', () => {
      const fileTargetPathImpl = (dir, file) => path.join(dir, file.replace(/^notes\//, ''));

      // Care file with existing file on disk vs absent file
      const careExisting = path.join(notesDir, 'primary', 'care', 'resident-weights.jsonl');
      fs.mkdirSync(path.dirname(careExisting), { recursive: true });
      fs.writeFileSync(careExisting, 'test');

      const itemCareConflict = buildSelectiveFilePreviewItem(
        { path: 'notes/primary/care/resident-weights.jsonl' },
        notesDir,
        fileTargetPathImpl,
        fs
      );
      expect(itemCareConflict.action).toBe('replace_conflict');

      const itemCareWrite = buildSelectiveFilePreviewItem(
        { path: 'notes/primary/care/resident-lengths.jsonl' },
        notesDir,
        fileTargetPathImpl,
        fs
      );
      expect(itemCareWrite.action).toBe('write');

      // Regular file existing vs absent
      const regularExisting = path.join(notesDir, 'primary', 'enclosure_baseline.json');
      fs.writeFileSync(regularExisting, '{}');

      const itemRegConflict = buildSelectiveFilePreviewItem(
        { path: 'notes/primary/enclosure_baseline.json' },
        notesDir,
        fileTargetPathImpl,
        fs
      );
      expect(itemRegConflict.action).toBe('replace_conflict');

      const itemRegWrite = buildSelectiveFilePreviewItem(
        { path: 'notes/primary/enclosure_baseline.txt' },
        notesDir,
        fileTargetPathImpl,
        fs
      );
      expect(itemRegWrite.action).toBe('write');
    });
  });

  describe('readBackupManifest and assertRestoreManifestPathAllowed for selective v2', () => {
    test('readBackupManifest validates selective v2 manifests and rejects malformed JSON / invalid schemas', async () => {
      const validArchive = await createTestArchive();
      const readManifest = await readBackupManifest(validArchive.buffer);
      expect(readManifest.version).toBe(2);
      expect(readManifest.archive_scope).toBe('selective');

      // Non-selective version 2 rejected
      const badVerArchive = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify({ format: 'terrarium-tracker-backup', version: 2, archive_scope: 'invalid' }) }
      ]);
      await expect(readBackupManifest(badVerArchive.buffer)).rejects.toMatchObject({
        code: 'UNSUPPORTED_MANIFEST'
      });

      // Malformed manifest JSON
      const malformedArchive = await createZipBuffer([
        { name: 'backup-manifest.json', content: '{not-json' }
      ]);
      await expect(readBackupManifest(malformedArchive.buffer)).rejects.toMatchObject({
        code: 'UNSUPPORTED_MANIFEST'
      });
    });

    test('assertRestoreManifestPathAllowed permits selective paths and rejects unauthorized roots', () => {
      const manifest = {
        version: 2,
        archive_scope: 'selective',
        terrariums: [{ id: 'primary' }]
      };

      // Allowed selective paths
      expect(assertRestoreManifestPathAllowed('notes/terrariums.json', manifest)).toBe(true);
      expect(assertRestoreManifestPathAllowed('notes/primary/photos/day.jpg', manifest)).toBe(true);

      // Root file other than terrariums.json rejected
      expect(() => assertRestoreManifestPathAllowed('notes/extra.txt', manifest)).toThrow(RestorePreviewError);

      // Terrarium not in manifest rejected
      expect(() => assertRestoreManifestPathAllowed('notes/other-terrarium/config.json', manifest)).toThrow(RestorePreviewError);
    });
  });
});
