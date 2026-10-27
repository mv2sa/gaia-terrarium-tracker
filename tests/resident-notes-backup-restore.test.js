'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { shouldKeepObservationLine, createObservationLineFilterTransform } = require('../lib/backup-export-line-filter');
const { backupContentForFile, createBackupArchive, createBackupArchiveToFile } = require('../lib/backup-export');
const { buildRestorePreview, fileTargetPath } = require('../lib/restore-preview');
const { createRestoreApplyEngine } = require('../lib/restore-apply');
const { readZipEntryBuffer } = require('../lib/archive-helper');
const { createObservationLogStore } = require('../lib/observation-log-store');
const writeFileAtomic = (file, bytes) => fs.writeFileSync(file, bytes);
const { createResidentNotesService } = require('../lib/services/resident-notes');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { contextEpoch } = require('../lib/occupancy-authority');

const roots = [];
afterEach(() => {
  jest.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-restore-notes-'));
  roots.push(dir);
  return dir;
}

const id = n => `123e4567-e89b-42d3-a456-${String(n).padStart(12, '0')}`;

function streamThroughTransform(buffer, chunkSize = 16) {
  return new Promise((resolve, reject) => {
    const transform = createObservationLineFilterTransform();
    const chunks = [];
    transform.on('data', chunk => chunks.push(chunk));
    transform.on('end', () => resolve(Buffer.concat(chunks)));
    transform.on('error', reject);
    let offset = 0;
    while (offset < buffer.length) {
      transform.write(buffer.subarray(offset, offset + chunkSize));
      offset += chunkSize;
    }
    transform.end();
  });
}

describe('resident-notes backup export and restore round trip', () => {
  test('shouldKeepObservationLine keeps resident_note lines and drops candidates and blanks', () => {
    const rootRow = JSON.stringify({
      type: 'resident_note', version: 1, note_id: id(1), revision_id: id(1),
      revises: null, terrarium_id: 'habitat-1', resident_id: 'res-1',
      date: '2026-08-01', note: 'Keeper note', source: null
    });
    const candidateRow = JSON.stringify({ image: 'frame.jpg', resident_sighted: true });

    expect(shouldKeepObservationLine(rootRow)).toBe(true);
    expect(shouldKeepObservationLine(candidateRow)).toBe(false);
    expect(shouldKeepObservationLine('')).toBe(false);
    expect(shouldKeepObservationLine('   ')).toBe(false);
  });

  test('backupContentForFile and createObservationLineFilterTransform preserve resident note lines byte-for-byte and full restore flow round-trips', async () => {
    const sourceDir = tempDir();
    const sourceNotesDir = path.join(sourceDir, 'notes');
    fs.mkdirSync(path.join(sourceNotesDir, 'habitat-1', 'observations'), { recursive: true });

    const generalNote = JSON.stringify({ type: 'caretaker_note', date: '2026-08-01', timestamp: '2026-08-01T09:00:00.000Z', note: 'General note' });
    const resNote1 = JSON.stringify({
      type: 'resident_note', version: 1, note_id: id(1), revision_id: id(1), revises: null,
      terrarium_id: 'habitat-1', resident_id: 'res-1', date: '2026-08-01', note: 'Resident note 1', source: null,
      context_epoch: 'epoch-1', entered_at: '2026-08-01T10:00:00.000Z', actor: { kind: 'keeper', label: 'Keeper' },
      request_hash: 'a'.repeat(64)
    });
    const candidateRow = JSON.stringify({ image: 'pending.jpg', resident_sighted: true });
    const resNote2 = JSON.stringify({
      type: 'resident_note', version: 1, note_id: id(1), revision_id: id(2), revises: id(1),
      terrarium_id: 'habitat-1', resident_id: 'res-1', date: '2026-08-01', note: 'Resident note 1 revised', source: null,
      context_epoch: 'epoch-1', entered_at: '2026-08-01T12:00:00.000Z', actor: { kind: 'keeper', label: 'Keeper' },
      request_hash: 'b'.repeat(64)
    });

    const authority = {
      schema_version: 1,
      installation_timezone: 'UTC',
      residents: [{ id: 'res-1', name: 'Resident 1', species: 'Example', active: true }],
      primary_resident_id: 'res-1',
      periods: [{ resident_id: 'res-1', start_at: '2026-01-01T00:00:00Z', end_at: null }],
      provenance: { source: 'test' }
    };
    authority.context_epoch = contextEpoch(authority);

    fs.writeFileSync(path.join(sourceNotesDir, 'habitat-1', 'enclosure_baseline.json'), JSON.stringify(authority));
    fs.writeFileSync(path.join(sourceNotesDir, 'habitat-1', 'enclosure_baseline.txt'), '# habitat-1\n');

    // Content includes blank lines and candidate lines that v1 line-filter drops
    const rawContent = Buffer.from([
      generalNote,
      '',
      resNote1,
      '   ',
      candidateRow,
      resNote2
    ].join('\n') + '\n', 'utf8');

    const obsPath = path.join(sourceNotesDir, 'habitat-1', 'observations', '2026-08-01-observations.jsonl');
    fs.writeFileSync(obsPath, rawContent);

    const registry = { default_terrarium: 'habitat-1', terrariums: [{ id: 'habitat-1', role: 'managed' }] };
    fs.writeFileSync(path.join(sourceNotesDir, 'terrariums.json'), JSON.stringify(registry));

    const file = {
      filePath: obsPath,
      relativePath: 'notes/habitat-1/observations/2026-08-01-observations.jsonl',
      buffer: rawContent
    };

    // 1. Buffered whole-file filter
    const bufferedExport = backupContentForFile(file);
    expect(bufferedExport).not.toBeNull();
    const bufferedLines = bufferedExport.toString('utf8').trim().split('\n');
    expect(bufferedLines).toHaveLength(3);
    expect(bufferedLines[0]).toBe(generalNote);
    expect(bufferedLines[1]).toBe(resNote1);
    expect(bufferedLines[2]).toBe(resNote2);

    // 2. Streaming transform filter
    const streamedExport = await streamThroughTransform(rawContent, 16);
    expect(streamedExport.equals(bufferedExport)).toBe(true);

    // 3. Real buffered export archive
    const bufferedArchive = await createBackupArchive({
      notesDir: sourceNotesDir,
      registry,
      generatedAt: '2026-08-15T00:00:00.000Z'
    });
    expect(bufferedArchive.manifest.files.map(f => f.path)).toContain(
      'notes/habitat-1/observations/2026-08-01-observations.jsonl'
    );

    // 4. Real streaming/job export to file
    const streamedZipPath = path.join(sourceDir, 'job-export.zip');
    await createBackupArchiveToFile({
      notesDir: sourceNotesDir,
      registry,
      generatedAt: '2026-08-15T00:00:00.000Z',
      destPath: streamedZipPath,
      tmpPath: `${streamedZipPath}.tmp`,
      scratchDir: path.join(sourceDir, 'scratch')
    });
    expect(fs.existsSync(streamedZipPath)).toBe(true);
    const streamedArchiveBuffer = fs.readFileSync(streamedZipPath);

    // Test both buffered and streaming archive artifacts through preview, apply and readback
    for (const [kind, archiveBuffer] of [['buffered', bufferedArchive.buffer], ['streaming', streamedArchiveBuffer]]) {
      const restoreDir = tempDir();
      const restoredNotesDir = path.join(restoreDir, 'notes');
      fs.mkdirSync(restoredNotesDir, { recursive: true });

      const preview = await buildRestorePreview({
        buffer: archiveBuffer,
        notesDir: restoredNotesDir,
        existingRegistry: { terrariums: [] }
      });
      expect(preview.checksum_verified).toBe(true);
      expect(preview.live_writes_performed).toBe(false);

      const engine = createRestoreApplyEngine({
        fs,
        path,
        observationLog: createObservationLogStore({ fs, path }),
        readZipEntryBuffer,
        correctLegacyJsonPaths: text => ({ text, corrections: [] }),
        getRegistryTerrariums: () => [{ id: 'habitat-1', role: 'managed' }],
        isValidTrendDate: () => true,
        getLocalDateStr: () => '2026-08-15',
        RestorePreviewError: class RestorePreviewError extends Error {},
        fileTargetPath,
        assertNoSymlinkPathComponents: () => {},
        assertNotAuthProtectedPath: () => {},
        writeFileAtomic
      });

      const audit = engine.createRestoreAudit([{ id: 'habitat-1' }]);
      await engine.writeRestoreFiles({
        buffer: archiveBuffer,
        notesDir: restoredNotesDir,
        writes: preview.files,
        legacyPathRewrites: [],
        audit
      });

      expect(audit.observation_count).toBe(3);

      const targetFile = path.join(restoredNotesDir, 'habitat-1', 'observations', '2026-08-01-observations.jsonl');
      expect(fs.existsSync(targetFile)).toBe(true);
      const restoredContent = fs.readFileSync(targetFile, 'utf8').trim().split('\n');
      const nonBlankLines = restoredContent.filter(l => l.trim().length > 0);
      expect(nonBlankLines).toHaveLength(3);
      expect(nonBlankLines[0]).toBe(generalNote);
      expect(nonBlankLines[1]).toBe(resNote1);
      expect(nonBlankLines[2]).toBe(resNote2);

      const lifecycle = createResidentLifecycleService({ fs });
      const service = createResidentNotesService({
        fs,
        path,
        crypto,
        loadAuthority: p => lifecycle.load(p),
        assertRepairClearLocked: () => Promise.resolve(),
        resolveScope: () => ({
          terrariumId: 'habitat-1',
          notesDir: path.join(restoredNotesDir, 'habitat-1'),
          observationsDir: path.join(restoredNotesDir, 'habitat-1', 'observations'),
          baselineJsonFile: path.join(restoredNotesDir, 'habitat-1', 'enclosure_baseline.json')
        }),
        authorize: () => ({ kind: 'keeper', label: 'Keeper' }),
        restoreBlocked: () => false,
        installationTimezone: 'UTC',
        withDemoFence: (_p, work) => work()
      });

      const readRes = await service.list({
        request: {},
        query: { terrarium: 'habitat-1', resident_id: 'res-1' }
      });

      expect(readRes.items).toHaveLength(1);
      expect(readRes.items[0].note_id).toBe(id(1));
      expect(readRes.items[0].note).toBe('Resident note 1 revised');
      expect(readRes.items[0].revisions).toHaveLength(2);
      expect(readRes.unavailable).toEqual([]);
      expect(readRes.skipped_lines).toBe(0);
    }
  });
});
