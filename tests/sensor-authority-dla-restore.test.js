'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createDlaRestoreFixture } = require('./helpers/dla-restore-fixture');
const {
  restoreDla,
  openDla,
  validateDlaManifest,
  createDlaTableReader,
  exportDla: exportDlaFromIndex
} = require('../lib/sensor-authority-dla');
const {
  MANIFEST_PATH,
  COMPANION_PATH
} = require('../lib/sensor-authority-dla/archive-contract');
const {
  TARGET_DB_FILENAME,
  resolveRecoveryTarget,
  allocateRecoveryPartial
} = require('../lib/sensor-recovery-paths');

describe('restoreDla interface', () => {
  let harness;
  let tmpRoot;
  let recoveryRoot;
  let liveAuthDir;
  let notesDir;
  let authDir;
  let protectedRoots;
  let exportedManifest;
  let stagedFilesMap;
  let validJobId;
  let validArchiveSha;

  beforeAll(async () => {
    harness = await createDlaRestoreFixture();
    tmpRoot = harness.tmpRoot;
    liveAuthDir = harness.liveAuthDir;
    exportedManifest = harness.exportedManifest;
    stagedFilesMap = harness.stagedFiles;
    validJobId = harness.validJobId;
    validArchiveSha = harness.validArchiveSha;
  });

  afterAll(() => harness?.cleanup());

  beforeEach(() => {
    ({ recoveryRoot, notesDir, authDir, protectedRoots } = harness.startRequest());
  });

  function createChunkReader(overrides = {}) { return harness.createChunkReader(overrides); }

  describe('module exports index', () => {
    test('index exports restoreDla, openDla, exportDla, validateDlaManifest, and createDlaTableReader', () => {
      expect(typeof restoreDla).toBe('function');
      expect(typeof openDla).toBe('function');
      expect(typeof exportDlaFromIndex).toBe('function');
      expect(typeof validateDlaManifest).toBe('function');
      expect(typeof createDlaTableReader).toBe('function');
    });
  });

  describe('real export -> restore round trip & idempotency', () => {
    test('replay-only refuses missing and invalid targets without building a replacement', async () => {
      const recoveryId = 'a'.repeat(32);
      const steps = [];
      const base = {
        manifest: exportedManifest, readChunk: createChunkReader(), recoveryRoot, recoveryId,
        archiveSha256: validArchiveSha, jobId: validJobId, protectedRoots, fs, Database,
        step: name => steps.push(name)
      };
      await expect(restoreDla({ ...base, requireExistingPublication: true }))
        .rejects.toMatchObject({ code: 'DLA_ARCHIVE_INVALID', category: 'storage' });
      expect(steps).not.toContain('before-allocate-partial');
      const first = await restoreDla(base);
      expect(first.replayed).toBe(false);
      const replay = await restoreDla({ ...base, requireExistingPublication: true });
      expect(replay).toEqual({ ...first, replayed: true });
      const target = resolveRecoveryTarget({ recoveryRoot, recoveryId, archiveSha256: validArchiveSha, jobId: validJobId, protectedRoots, fs });
      fs.writeFileSync(target.dbPath, 'invalid synthetic database');
      const invalidBytes = fs.readFileSync(target.dbPath);
      steps.length = 0;
      await expect(restoreDla({ ...base, requireExistingPublication: true })).rejects.toThrow();
      expect(fs.readFileSync(target.dbPath)).toEqual(invalidBytes);
      expect(steps).not.toContain('before-allocate-partial');
    });

    test('SQLite I/O errors during restart validation preserve the committed partial instead of rebuilding it', async () => {
      const recoveryId = 'f'.repeat(32);
      const base = {
        manifest: exportedManifest,
        readChunk: createChunkReader(),
        recoveryRoot,
        recoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      };
      await expect(restoreDla({ ...base, step: name => {
        if (name === 'before-publish-target') throw new Error('simulated process interruption');
      } })).rejects.toMatchObject({ code: 'DLA_ARCHIVE_INVALID' });
      const target = resolveRecoveryTarget({
        recoveryRoot, recoveryId, archiveSha256: validArchiveSha, jobId: validJobId, protectedRoots, fs
      });
      const originalPartial = fs.readFileSync(target.partialPath);
      const originalInode = fs.lstatSync(target.partialPath).ino;
      const storageError = new Error('SQLite storage unavailable');
      storageError.code = 'SQLITE_IOERR';
      const storageFaultDatabase = jest.fn((filePath, openOptions) => {
        if (openOptions?.readonly) throw storageError;
        return new Database(filePath, openOptions);
      });
      await expect(restoreDla({ ...base, Database: storageFaultDatabase }))
        .rejects.toMatchObject({ code: 'DLA_ARCHIVE_INVALID', category: 'storage', errno: 'SQLITE_IOERR' });
      expect(fs.lstatSync(target.partialPath).ino).toBe(originalInode);
      expect(fs.readFileSync(target.partialPath)).toEqual(originalPartial);
      expect(fs.existsSync(path.join(target.targetDir, 'dla.sqlite.partial.anchor'))).toBe(true);
      expect(fs.existsSync(path.join(target.targetDir, 'partial-binding.json'))).toBe(true);
    });

    test('null filesystem throws remain sanitized at the partial-target preflight boundary', async () => {
      const recoveryId = 'e'.repeat(32);
      const targetDb = path.join(recoveryRoot, recoveryId, TARGET_DB_FILENAME);
      const nullFaultFs = {
        ...fs,
        lstatSync: name => {
          if (name === targetDb) throw null;
          return fs.lstatSync(name);
        }
      };
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk: createChunkReader(),
        recoveryRoot,
        recoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs: nullFaultFs,
        Database
      })).rejects.toMatchObject({ code: 'DLA_ARCHIVE_INVALID', category: 'internal' });
    });

    test('restores real G2 snapshot cleanly and produces valid DLA handle', async () => {
      const readChunk = createChunkReader();
      const res = await restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      });

      expect(res.replayed).toBe(false);
      expect(res.dlaRoot).toBe(exportedManifest.dla_root);
      expect(res.counts).toEqual(exportedManifest.context.physical_counts);
      expect(typeof res.recoveryId).toBe('string');
      expect(res.recoveryId).toMatch(/^[0-9a-f]{32}$/);

      // Verify restored target can be opened with openDla and is read-only
      const targetDir = path.join(recoveryRoot, res.recoveryId);
      const dbPath = path.join(targetDir, TARGET_DB_FILENAME);
      const handle = openDla({ dbPath, Database, fs });
      expect(handle.readonly).toBe(true);
      expect(handle.pragma('query_only', { simple: true })).toBe(1);

      // Verify row counts in the opened DLA database
      const eventCount = handle.prepare('SELECT COUNT(*) AS c FROM sensor_events').safeIntegers(true).get();
      expect(eventCount.c).toBe(BigInt(exportedManifest.context.physical_counts.sensor_events));

      // Attempted write fails
      expect(() => handle.prepare('CREATE TABLE write_test(x INT)').run())
        .toThrow(/attempt to write a readonly database/);

      handle.close();
    });

    test('byte-identical second restore is idempotent and replayed: true', async () => {
      const readChunk = createChunkReader();
      const res1 = await restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      });
      expect(res1.replayed).toBe(false);

      const res2 = await restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      });
      expect(res2.replayed).toBe(true);
      expect(res2.recoveryId).toBe(res1.recoveryId);
      expect(res2.dlaRoot).toBe(res1.dlaRoot);
      expect(res2.counts).toEqual(res1.counts);
    });

    test('accepts outer manifest wrapped in sensor_authority key and custom recoveryId', async () => {
      const customRecoveryId = '9'.repeat(32);
      const wrappedManifest = {
        format: 'gaia-backup-manifest',
        version: 2,
        sensor_authority: exportedManifest
      };
      const readChunk = createChunkReader();

      const res = await restoreDla({
        manifest: wrappedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        recoveryId: customRecoveryId,
        protectedRoots,
        fs,
        Database
      });

      expect(res.recoveryId).toBe(customRecoveryId);
      expect(res.replayed).toBe(false);
    });
  });

  describe('tampered chunks, manifests, and inventory', () => {
    test('rejects tampered chunk bytes (corrupted NDJSON line)', async () => {
      const eventChunkPath = exportedManifest.tables.find(t => t.source === 'sensor_events').chunks[0].path;
      const originalBytes = stagedFilesMap.get(eventChunkPath);
      const tamperedBytes = Buffer.from(originalBytes);
      tamperedBytes[tamperedBytes.length - 2] = tamperedBytes[tamperedBytes.length - 2] ^ 1;

      const readChunk = createChunkReader({
        [eventChunkPath]: tamperedBytes
      });

      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID',
        category: 'source_state'
      });
    });

    test('rejects tampered chunk size in descriptor', async () => {
      const cloneManifest = JSON.parse(JSON.stringify(exportedManifest));
      const table = cloneManifest.tables.find(t => t.chunks.length > 0);
      table.chunks[0].size += 1;

      const readChunk = createChunkReader();
      await expect(restoreDla({
        manifest: cloneManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID',
        category: 'source_state'
      });
    });

    test('rejects tampered chunk hash in descriptor', async () => {
      const cloneManifest = JSON.parse(JSON.stringify(exportedManifest));
      const table = cloneManifest.tables.find(t => t.chunks.length > 0);
      table.chunks[0].sha256 = 'f'.repeat(64);

      const readChunk = createChunkReader();
      await expect(restoreDla({
        manifest: cloneManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID',
        category: 'source_state'
      });
    });

    test('rejects out-of-order rows or canonical row mismatch', async () => {
      const eventChunkPath = exportedManifest.tables.find(t => t.source === 'sensor_events').chunks[0].path;
      const originalBytes = stagedFilesMap.get(eventChunkPath);
      const lines = originalBytes.toString('utf8').trim().split('\n');
      if (lines.length >= 2) {
        const reordered = Buffer.from(lines[1] + '\n' + lines[0] + '\n' + lines.slice(2).join('\n') + '\n');
        const readChunk = createChunkReader({
          [eventChunkPath]: reordered
        });
        await expect(restoreDla({
          manifest: exportedManifest,
          readChunk,
          recoveryRoot,
          archiveSha256: validArchiveSha,
          jobId: validJobId,
          protectedRoots,
          fs,
          Database
        })).rejects.toMatchObject({
          code: 'DLA_ARCHIVE_INVALID',
          category: 'source_state'
        });
      }
    });

    test('rejects tampered table root in table descriptor', async () => {
      const cloneManifest = JSON.parse(JSON.stringify(exportedManifest));
      cloneManifest.tables[0].root = 'e'.repeat(64);

      const readChunk = createChunkReader();
      await expect(restoreDla({
        manifest: cloneManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID',
        category: 'source_state'
      });
    });

    test('rejects tampered overall dla_root in manifest', async () => {
      const cloneManifest = JSON.parse(JSON.stringify(exportedManifest));
      cloneManifest.dla_root = 'd'.repeat(64);

      const readChunk = createChunkReader();
      await expect(restoreDla({
        manifest: cloneManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID',
        category: 'source_state'
      });
    });

    test('rejects inner manifest not byte-equal to manifestBytes(outer subdocument)', async () => {
      const tamperedInnerBytes = Buffer.from(JSON.stringify({ ...exportedManifest, format: 'tampered' }) + '\n');
      const readChunk = createChunkReader({
        [MANIFEST_PATH]: tamperedInnerBytes
      });

      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID',
        category: 'source_state'
      });
    });

    test('rejects companion bytes hash mismatch', async () => {
      const tamperedCompanion = Buffer.from(JSON.stringify({ format: 'invalid' }));
      const readChunk = createChunkReader({
        [COMPANION_PATH]: tamperedCompanion
      });

      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID',
        category: 'source_state'
      });
    });

    test('rejects companion when parse fails despite hash matching', async () => {
      const corruptPayload = Buffer.from('invalid-json');
      const corruptHash = crypto.createHash('sha256').update(corruptPayload).digest('hex');
      const cloneManifest = JSON.parse(JSON.stringify(exportedManifest));
      cloneManifest.companion.sha256 = corruptHash;
      const cloneManifestBytes = Buffer.from(JSON.stringify(cloneManifest) + '\n', 'utf8');

      const readChunk = createChunkReader({
        [MANIFEST_PATH]: cloneManifestBytes,
        [COMPANION_PATH]: corruptPayload
      });

      await expect(restoreDla({
        manifest: cloneManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID',
        category: 'source_state'
      });
    });

    test('rejects missing chunk file', async () => {
      const eventChunkPath = exportedManifest.tables.find(t => t.source === 'sensor_events').chunks[0].path;
      const readChunk = createChunkReader({
        [eventChunkPath]: () => {
          const err = new Error('Chunk missing');
          err.code = 'ENOENT';
          throw err;
        }
      });

      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID',
        category: 'source_state'
      });
    });

    test('rejects missing or extra entries when explicit inventory is provided', async () => {
      const readChunk = createChunkReader();
      const validEntries = [];
      for (const [p, b] of stagedFilesMap.entries()) {
        validEntries.push({
          path: p,
          size: b.length,
          sha256: crypto.createHash('sha256').update(b).digest('hex')
        });
      }

      // Extra entry
      const extraEntries = [
        ...validEntries,
        { path: 'sensor-authority/extra.ndjson', size: 10, sha256: '0'.repeat(64) }
      ];
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        entries: extraEntries,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID'
      });

      // Missing entry
      const missingEntries = validEntries.slice(0, validEntries.length - 1);
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        entries: missingEntries,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID'
      });

      // Valid entries matches
      const matchRes = await restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        entries: validEntries,
        protectedRoots,
        fs,
        Database
      });
      expect(matchRes.replayed).toBe(false);
    });
  });

  describe('caller-widened limits and request validation', () => {
    test('rejects caller-widened maxEntries limit', async () => {
      const readChunk = createChunkReader();
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        limits: { maxEntries: 99999 },
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID',
        category: 'request'
      });
    });

    test('rejects caller-widened maxEntryBytes limit', async () => {
      const readChunk = createChunkReader();
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        limits: { maxEntryBytes: 100 * 1024 * 1024 },
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID',
        category: 'request'
      });
    });

    test('rejects invalid or missing manifest, readChunk, Database, recoveryRoot, archiveSha256, or jobId', async () => {
      const readChunk = createChunkReader();
      const base = {
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      };

      await expect(restoreDla({ ...base, manifest: null }))
        .rejects.toMatchObject({ category: 'source_state' });
      await expect(restoreDla({ ...base, manifest: [] }))
        .rejects.toMatchObject({ category: 'source_state' });
      await expect(restoreDla({ ...base, readChunk: null }))
        .rejects.toMatchObject({ category: 'request' });
      await expect(restoreDla({ ...base, Database: null }))
        .rejects.toMatchObject({ category: 'request' });
      await expect(restoreDla({ ...base, recoveryRoot: '' }))
        .rejects.toMatchObject({ category: 'request' });
      await expect(restoreDla({ ...base, archiveSha256: 'not-hex' }))
        .rejects.toMatchObject({ category: 'request' });
      await expect(restoreDla({ ...base, jobId: 'not-uuid' }))
        .rejects.toMatchObject({ category: 'request' });
      await expect(restoreDla({ ...base, recoveryId: 'short' }))
        .rejects.toMatchObject({ category: 'request' });
    });
  });

  describe('divergent occupied target and isolation', () => {
    test('divergent occupied target directory blocks restore with storage category', async () => {
      const recoveryId = '2'.repeat(32);
      // Pre-create target directory with conflicting ledger
      resolveRecoveryTarget({
        recoveryRoot,
        recoveryId,
        archiveSha256: 'b'.repeat(64),
        jobId: '22222222-3333-4aaa-8bbb-666677778888',
        protectedRoots,
        fs
      });

      const readChunk = createChunkReader();
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        recoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID',
        category: 'storage',
        check: 'target_divergent'
      });
    });
  });

  describe('ENOSPC injection and privacy-preserving error classification', () => {
    test('ENOSPC injection yields storage category with zero path leak', async () => {
      const mockFs = {
        ...fs,
        openSync: (p, flags, mode) => {
          if (typeof p === 'string' && p.endsWith('.partial')) {
            const err = new Error(`ENOSPC: no space left on device, write '${p}'`);
            err.code = 'ENOSPC';
            throw err;
          }
          return fs.openSync(p, flags, mode);
        }
      };

      const readChunk = createChunkReader();
      let caughtError = null;
      try {
        await restoreDla({
          manifest: exportedManifest,
          readChunk,
          recoveryRoot,
          archiveSha256: validArchiveSha,
          jobId: validJobId,
          protectedRoots,
          fs: mockFs,
          Database
        });
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).not.toBeNull();
      expect(caughtError.code).toBe('DLA_ARCHIVE_INVALID');
      expect(caughtError.category).toBe('storage');
      expect(caughtError.errno).toBe('ENOSPC');

      // Verify ZERO path leak in message, check, category, or serialized properties
      expect(caughtError.message).not.toContain(recoveryRoot);
      expect(caughtError.message).not.toContain(tmpRoot);
      expect(caughtError.message).not.toContain('/home/');
      expect(caughtError.message).not.toContain('/tmp/');
      const serialized = JSON.stringify(caughtError);
      expect(serialized).not.toContain(recoveryRoot);
      expect(serialized).not.toContain(tmpRoot);
    });

    test('classifies various error types into fixed privacy-preserving categories', async () => {
      const readChunk = createChunkReader();

      // SENSOR_RECOVERY_STORAGE_INSECURE / FSYNC_UNCERTAIN
      const errorInsecure = new Error('insecure');
      errorInsecure.code = 'SENSOR_RECOVERY_STORAGE_INSECURE';
      const readChunkInsecure = async () => { throw errorInsecure; };
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk: readChunkInsecure,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({ category: 'storage' });

      const errorFsync = new Error('fsync uncertain');
      errorFsync.code = 'SENSOR_RECOVERY_FSYNC_UNCERTAIN';
      const readChunkFsync = async () => { throw errorFsync; };
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk: readChunkFsync,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({ category: 'storage' });

      // SENSOR_RECOVERY_ROOT_UNAVAILABLE
      const errorRoot = new Error('root unavailable');
      errorRoot.code = 'SENSOR_RECOVERY_ROOT_UNAVAILABLE';
      const readChunkRoot = async () => { throw errorRoot; };
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk: readChunkRoot,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({ category: 'request' });

      // SENSOR_LOGICAL_
      const errorLogical = new Error('logical error');
      errorLogical.code = 'SENSOR_LOGICAL_INVALID';
      const readChunkLogical = async () => { throw errorLogical; };
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk: readChunkLogical,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({ category: 'source_state' });

      // SQLITE_IOERR injection
      class IoErrDatabase extends Database {
        constructor(p, opts) {
          super(p, opts);
          const err = new Error('disk I/O error');
          err.code = 'SQLITE_IOERR';
          throw err;
        }
      }
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database: IoErrDatabase
      })).rejects.toMatchObject({ category: 'storage' });

      // Generic SqliteError
      class GenericSqliteDb extends Database {
        constructor(p, opts) {
          super(p, opts);
          const err = new Error('generic sqlite error');
          err.name = 'SqliteError';
          throw err;
        }
      }
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database: GenericSqliteDb
      })).rejects.toMatchObject({ category: 'source_state' });

      // Unknown internal error
      const unknownErr = new Error('completely unexpected');
      unknownErr.code = 'UNKNOWN_WEIRD_CODE';
      const readChunkUnknown = async () => { throw unknownErr; };
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk: readChunkUnknown,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({ category: 'internal' });
    });
  });

  describe('readChunk input varieties', () => {
    test('supports readChunk returning Buffer array or AsyncIterable blocks', async () => {
      const readChunk = async (entryPath) => {
        const buf = stagedFilesMap.get(entryPath);
        if (!buf) {
          const err = new Error('Not found: ' + entryPath);
          err.code = 'ENOENT';
          throw err;
        }
        if (entryPath.endsWith('.ndjson') && buf.length > 20) {
          return [buf.subarray(0, 10), buf.subarray(10)];
        }
        if (entryPath.endsWith('manifest.json')) {
          return {
            async *[Symbol.asyncIterator]() {
              yield buf.subarray(0, 5);
              yield buf.subarray(5);
            }
          };
        }
        return buf;
      };

      const res = await restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      });

      expect(res.replayed).toBe(false);
      expect(res.dlaRoot).toBe(exportedManifest.dla_root);
    });

    test('rejects readChunk returning invalid chunk type', async () => {
      const readChunk = async () => 'string-not-allowed';
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        code: 'DLA_ARCHIVE_INVALID',
        category: 'source_state'
      });
    });

    test('rejects readChunk returning empty buffer or empty array or empty async iterator', async () => {
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk: async () => Buffer.alloc(0),
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({ category: 'source_state' });

      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk: async () => [],
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({ category: 'source_state' });

      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk: async () => ({
          async *[Symbol.asyncIterator]() {}
        }),
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({ category: 'source_state' });
    });

    test('readChunk throwing non-FS error rethrows directly and is classified as internal', async () => {
      const readChunk = async () => {
        const err = new Error('Custom read stream failure');
        throw err;
      };
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        category: 'internal'
      });
    });
  });

  describe('fallback protected roots', () => {
    test('creates fallback protected roots when protectedRoots is omitted and succeeds', async () => {
      const readChunk = createChunkReader();
      const res = await restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        fs,
        Database
      });
      expect(res.replayed).toBe(false);
      expect(res.dlaRoot).toBe(exportedManifest.dla_root);
    });

    test('handles fallback protected roots creation error gracefully', async () => {
      const mockFs = {
        ...fs,
        existsSync: () => false,
        mkdirSync: (p, opts) => {
          if (typeof p === 'string' && p.includes('.protected-')) {
            throw new Error('Permission denied');
          }
          return fs.mkdirSync(p, opts);
        }
      };

      const readChunk = createChunkReader();
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        fs: mockFs,
        Database
      })).rejects.toMatchObject({
        category: 'storage'
      });
    });

    test('invokes restoreDla with default options parameter and default fs parameter', async () => {
      // restoreDla() with no arguments
      await expect(restoreDla()).rejects.toMatchObject({ category: 'source_state' });

      // restoreDla without fs parameter (uses nodeFs default)
      const readChunk = createChunkReader();
      const res = await restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        Database
      });
      expect(res.replayed).toBe(false);
    });

    test('classifies SENSOR_RECOVERY_TARGET_INVALID and DLA_ error codes', async () => {
      const errorTarget = new Error('target invalid');
      errorTarget.code = 'SENSOR_RECOVERY_TARGET_INVALID';
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk: async () => { throw errorTarget; },
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        Database
      })).rejects.toMatchObject({ category: 'request' });

      const errorDla = new Error('dla error');
      errorDla.code = 'DLA_SCHEMA_INVALID';
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk: async () => { throw errorDla; },
        recoveryRoot,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        Database
      })).rejects.toMatchObject({ category: 'source_state' });
    });
  });
});
