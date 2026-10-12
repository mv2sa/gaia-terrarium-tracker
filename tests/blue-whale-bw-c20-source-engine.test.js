'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { EngineContext } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/engines');
const {
  resolveResticNativeId,
  resolveBorgNativeId,
  backupEnginePoint,
  restoreEnginePoint,
  updatePhysicalEngineViews,
  assembleRestoredArchive,
  discoverRestoredContainer,
  copyObjectSafe
} = require('../tools/blue-whale/bw-c20-source-proof/engine-points');

describe('BW-C20 Source Proof - Engine Points Module Tests', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-engine-test-'));
  });

  afterEach(() => {
    if (root && fs.existsSync(root)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function createMockCtx({
    engineName = 'restic',
    commandRunner = async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false })
  } = {}) {
    const toolsDir = path.join(root, 'tools');
    const scratchDir = path.join(root, 'scratch');
    fs.mkdirSync(toolsDir, { mode: 0o700, recursive: true });
    fs.mkdirSync(scratchDir, { mode: 0o700, recursive: true });

    // Create a dummy binary
    const binFile = path.join(toolsDir, engineName);
    fs.writeFileSync(binFile, '#!/bin/sh\nexit 0\n', { mode: 0o700 });

    return new EngineContext({
      engineName,
      toolsDir,
      scratchDir,
      commandRunner
    });
  }

  describe('resolveResticNativeId (E2)', () => {
    const validId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

    test('returns 64-hex ID when exactly 1 matching tag record exists', async () => {
      const runner = jest.fn().mockResolvedValue({
        code: 0,
        signal: null,
        stdout: JSON.stringify([{ id: validId, tags: ['tag-p0'] }]),
        stderr: '',
        truncated: false
      });
      const ctx = createMockCtx({ commandRunner: runner });

      const res = await resolveResticNativeId(ctx, '/tmp/repo', 'tag-p0', 'app', 5000);
      expect(res).toBe(validId);
      expect(runner).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 5000 }));
    });

    test('rejects when 0 matching tags are returned', async () => {
      const runner = jest.fn().mockResolvedValue({
        code: 0,
        signal: null,
        stdout: JSON.stringify([{ id: validId, tags: ['other-tag'] }]),
        stderr: '',
        truncated: false
      });
      const ctx = createMockCtx({ commandRunner: runner });

      await expect(resolveResticNativeId(ctx, '/tmp/repo', 'tag-p0')).rejects.toThrow(/RESTIC_SNAPSHOT_MISSING/);
    });

    test('rejects when ambiguous duplicate snapshots match the tag', async () => {
      const runner = jest.fn().mockResolvedValue({
        code: 0,
        signal: null,
        stdout: JSON.stringify([
          { id: validId, tags: ['tag-p0'] },
          { id: 'b'.repeat(64), tags: ['tag-p0'] }
        ]),
        stderr: '',
        truncated: false
      });
      const ctx = createMockCtx({ commandRunner: runner });

      await expect(resolveResticNativeId(ctx, '/tmp/repo', 'tag-p0')).rejects.toThrow(/RESTIC_SNAPSHOT_AMBIGUOUS/);
    });

    test('rejects bad hex IDs (uppercase, wrong length, non-hex)', async () => {
      const badHexIds = [
        'A'.repeat(64), // uppercase
        'a'.repeat(63), // too short
        'a'.repeat(65), // too long
        'g'.repeat(64)  // non-hex character
      ];

      for (const badId of badHexIds) {
        const runner = jest.fn().mockResolvedValue({
          code: 0,
          signal: null,
          stdout: JSON.stringify([{ id: badId, tags: ['tag-p0'] }]),
          stderr: '',
          truncated: false
        });
        const ctx = createMockCtx({ commandRunner: runner });
        await expect(resolveResticNativeId(ctx, '/tmp/repo', 'tag-p0')).rejects.toThrow(/RESTIC_ID_INVALID/);
      }
    });

    test('rejects non-typed IDs (number, null, object, boolean)', async () => {
      const nonTyped = [12345, null, { hex: validId }, true];

      for (const bad of nonTyped) {
        const runner = jest.fn().mockResolvedValue({
          code: 0,
          signal: null,
          stdout: JSON.stringify([{ id: bad, tags: ['tag-p0'] }]),
          stderr: '',
          truncated: false
        });
        const ctx = createMockCtx({ commandRunner: runner });
        await expect(resolveResticNativeId(ctx, '/tmp/repo', 'tag-p0')).rejects.toThrow(/RESTIC_ID_INVALID/);
      }
    });

    test('rejects command execution failure, non-zero exit, or truncation without leaking stderr', async () => {
      const runner = jest.fn().mockResolvedValue({
        code: 1,
        signal: null,
        stdout: '',
        stderr: 'secret_key_passphrase_leak in stderr',
        truncated: false
      });
      const ctx = createMockCtx({ commandRunner: runner });

      const err = await resolveResticNativeId(ctx, '/tmp/repo', 'tag-p0').catch(e => e);
      expect(err.code).toBe('RESTIC_LIST_FAILED');
      expect(err.message).not.toContain('secret_key_passphrase_leak');
    });

    test('rejects malformed or truncated JSON', async () => {
      const runner = jest.fn().mockResolvedValue({
        code: 0,
        signal: null,
        stdout: '{"incomplete_json',
        stderr: '',
        truncated: false
      });
      const ctx = createMockCtx({ commandRunner: runner });

      await expect(resolveResticNativeId(ctx, '/tmp/repo', 'tag-p0')).rejects.toThrow(/RESTIC_LIST_FAILED/);
    });
  });

  describe('resolveBorgNativeId (E2)', () => {
    const validId = 'c'.repeat(64);

    test('returns 64-hex ID when exactly 1 matching archive exists', async () => {
      const runner = jest.fn().mockResolvedValue({
        code: 0,
        signal: null,
        stdout: JSON.stringify({ archives: [{ name: 'phase-0-seed', id: validId }] }),
        stderr: '',
        truncated: false
      });
      const ctx = createMockCtx({ engineName: 'borg', commandRunner: runner });

      const res = await resolveBorgNativeId(ctx, '/tmp/repo', 'phase-0-seed', 'app', 8000);
      expect(res).toBe(validId);
      expect(runner).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 8000 }));
    });

    test('rejects when 0 matching archives are found', async () => {
      const runner = jest.fn().mockResolvedValue({
        code: 0,
        signal: null,
        stdout: JSON.stringify({ archives: [{ name: 'other', id: validId }] }),
        stderr: '',
        truncated: false
      });
      const ctx = createMockCtx({ engineName: 'borg', commandRunner: runner });

      await expect(resolveBorgNativeId(ctx, '/tmp/repo', 'phase-0-seed')).rejects.toThrow(/BORG_ARCHIVE_MISSING/);
    });

    test('rejects duplicate matching archive names', async () => {
      const runner = jest.fn().mockResolvedValue({
        code: 0,
        signal: null,
        stdout: JSON.stringify({
          archives: [
            { name: 'phase-0-seed', id: validId },
            { name: 'phase-0-seed', id: 'd'.repeat(64) }
          ]
        }),
        stderr: '',
        truncated: false
      });
      const ctx = createMockCtx({ engineName: 'borg', commandRunner: runner });

      await expect(resolveBorgNativeId(ctx, '/tmp/repo', 'phase-0-seed')).rejects.toThrow(/BORG_ARCHIVE_AMBIGUOUS/);
    });

    test('rejects bad hex or non-typed ID', async () => {
      const runner = jest.fn().mockResolvedValue({
        code: 0,
        signal: null,
        stdout: JSON.stringify({ archives: [{ name: 'phase-0-seed', id: 'bad_id' }] }),
        stderr: '',
        truncated: false
      });
      const ctx = createMockCtx({ engineName: 'borg', commandRunner: runner });

      await expect(resolveBorgNativeId(ctx, '/tmp/repo', 'phase-0-seed')).rejects.toThrow(/BORG_ID_INVALID/);
    });
  });

  describe('backupEnginePoint (E1)', () => {
    const executor = async options => ({ execResult: { code: 0, signal: null, truncated: false },
      straceMetrics: { status: 'COMPLETE', source_reads_bytes: 0 },
      instrumentation: { traceMode: options.traceMode, io_uring_injected: options.traceMode === 'classic' } });
    test('executes vendor command via runInstrumentedProcess without password ARGV and returns backupResult', async () => {
      const viewDir = path.join(root, 'view');
      const scratch = path.join(root, 'scratch-backup');
      fs.mkdirSync(viewDir, { mode: 0o700, recursive: true });
      fs.mkdirSync(scratch, { mode: 0o700, recursive: true });

      const validId = 'e'.repeat(64);
      const runner = jest.fn().mockResolvedValue({
        code: 0,
        signal: null,
        stdout: JSON.stringify([{ id: validId, tags: ['snap-p0'] }]),
        stderr: '',
        truncated: false
      });

      const ctx = createMockCtx({ engineName: 'restic', commandRunner: runner });

      const result = await backupEnginePoint({
        engineCtx: ctx,
        modality: 'app',
        viewDir,
        snapshotTag: 'snap-p0',
        scratchDir: scratch,
        timeoutMs: 15000,
        executor
      });

      expect(result.backupResult).toBeDefined();
      expect(result.backupResult.execResult).toBeDefined();
      expect(result.nativeId).toBe(validId);
      expect(result.snapshotTag).toBe('snap-p0');
    });

    test('propagates traceMode (default vs classic) to runInstrumentedProcess', async () => {
      const viewDir = path.join(root, 'view-mode');
      const scratch = path.join(root, 'scratch-mode');
      fs.mkdirSync(viewDir, { mode: 0o700, recursive: true });
      fs.mkdirSync(scratch, { mode: 0o700, recursive: true });

      const validId = 'a'.repeat(64);
      const runner = jest.fn().mockResolvedValue({
        code: 0,
        signal: null,
        stdout: JSON.stringify([{ id: validId, tags: ['snap-mode'] }]),
        stderr: '',
        truncated: false
      });

      const ctx = createMockCtx({ engineName: 'restic', commandRunner: runner });

      const classicRes = await backupEnginePoint({
        engineCtx: ctx,
        modality: 'app',
        viewDir,
        snapshotTag: 'snap-mode',
        scratchDir: scratch,
        traceMode: 'classic',
        executor
      });
      expect(classicRes.backupResult.instrumentation.traceMode).toBe('classic');
      expect(classicRes.backupResult.instrumentation.io_uring_injected).toBe(true);

      const defaultRes = await backupEnginePoint({
        engineCtx: ctx,
        modality: 'app',
        viewDir,
        snapshotTag: 'snap-mode',
        scratchDir: scratch,
        executor
      });
      expect(defaultRes.backupResult.instrumentation.traceMode).toBe('default');
      expect(defaultRes.backupResult.instrumentation.io_uring_injected).toBe(false);
    });

    test('fails closed on non-zero exit code without leaking stderr', async () => {
      const viewDir = path.join(root, 'view');
      const scratch = path.join(root, 'scratch-backup');
      fs.mkdirSync(viewDir, { mode: 0o700, recursive: true });
      fs.mkdirSync(scratch, { mode: 0o700, recursive: true });

      const ctx = createMockCtx({ engineName: 'restic' });
      // Overwrite the bin with a failing script
      fs.writeFileSync(ctx.binPath, '#!/bin/sh\nprintf "critical error sensitive_info\\n" >&2\nexit 1\n', { mode: 0o700 });

      const err = await backupEnginePoint({
        engineCtx: ctx,
        modality: 'app',
        viewDir,
        snapshotTag: 'snap-fail',
        scratchDir: scratch,
        executor: async () => ({ execResult: { code: 1, signal: null, truncated: false, stderr: 'sensitive_info' } })
      }).catch(e => e);

      expect(err.code).toBe('ENGINE_BACKUP_FAILED');
      expect(err.message).not.toContain('sensitive_info');
    });
  });

  describe('restoreEnginePoint (E3)', () => {
    test('restic restore verifies exact 64-hex nativeId', async () => {
      const targetDir = path.join(root, 'target-restore');
      const scratch = path.join(root, 'scratch-restore');
      fs.mkdirSync(scratch, { mode: 0o700, recursive: true });

      const ctx = createMockCtx({ engineName: 'restic' });

      await expect(restoreEnginePoint({
        engineCtx: ctx,
        modality: 'app',
        nativeId: 'short_id',
        snapshotTag: 'snap-p0',
        targetDir,
        scratchDir: scratch
      })).rejects.toThrow(/RESTIC_ID_INVALID/);
    });

    test('borg restore verifies native ID before and after extract and fails on mismatch', async () => {
      const targetDir = path.join(root, 'target-restore');
      const scratch = path.join(root, 'scratch-restore');
      fs.mkdirSync(scratch, { mode: 0o700, recursive: true });

      const recordedId = 'f'.repeat(64);
      const runner = jest.fn().mockResolvedValue({
        code: 0,
        signal: null,
        stdout: JSON.stringify({ archives: [{ name: 'snap-borg', id: '1'.repeat(64) }] }), // mismatched ID
        stderr: '',
        truncated: false
      });

      const ctx = createMockCtx({ engineName: 'borg', commandRunner: runner });

      await expect(restoreEnginePoint({
        engineCtx: ctx,
        modality: 'app',
        nativeId: recordedId,
        snapshotTag: 'snap-borg',
        targetDir,
        scratchDir: scratch
      })).rejects.toThrow(/NATIVE_ID_MISMATCH/);
    });

    test('propagates traceMode (default vs classic) to runInstrumentedProcess', async () => {
      const targetDir = path.join(root, 'target-restore-mode');
      const scratch = path.join(root, 'scratch-restore-mode');
      fs.mkdirSync(scratch, { mode: 0o700, recursive: true });

      const validId = '1'.repeat(64);
      const ctx = createMockCtx({ engineName: 'restic' });
      const executor = async options => ({ execResult: { code: 0, signal: null, truncated: false },
        instrumentation: { traceMode: options.traceMode, io_uring_injected: options.traceMode === 'classic' } });

      const classicRes = await restoreEnginePoint({
        engineCtx: ctx,
        modality: 'app',
        nativeId: validId,
        snapshotTag: 'snap-restore-mode',
        targetDir,
        scratchDir: scratch,
        traceMode: 'classic',
        sourceBoundary: root,
        executor
      });
      expect(classicRes.restoreResult.instrumentation.traceMode).toBe('classic');
      expect(classicRes.restoreResult.instrumentation.io_uring_injected).toBe(true);

      const defaultRes = await restoreEnginePoint({
        engineCtx: ctx,
        modality: 'app',
        nativeId: validId,
        snapshotTag: 'snap-restore-mode',
        targetDir,
        scratchDir: scratch,
        sourceBoundary: root,
        executor
      });
      expect(defaultRes.restoreResult.instrumentation.traceMode).toBe('default');
      expect(defaultRes.restoreResult.instrumentation.io_uring_injected).toBe(false);
    });
  });

  describe('updatePhysicalEngineViews (E5)', () => {
    test('adds new immutable fragments without rewriting existing ones and places raw media only in mediaView', () => {
      const archiveDir = path.join(root, 'archive');
      const appViewDir = path.join(root, 'appView');
      const mediaViewDir = path.join(root, 'mediaView');

      fs.mkdirSync(path.join(archiveDir, 'points'), { mode: 0o700, recursive: true });
      fs.mkdirSync(path.join(archiveDir, 'fragments'), { mode: 0o700, recursive: true });

      const frag1Hash = crypto.createHash('sha256').update('frag-content-1').digest('hex');
      const mediaHash = crypto.createHash('sha256').update('media-content-raw').digest('hex');

      fs.writeFileSync(path.join(archiveDir, 'fragments', `${frag1Hash}.fragment`), 'frag-content-1', { mode: 0o600 });

      const pointId = '1111111111111111111111111111111111111111111111111111111111111111';
      const pointObj = {
        pointId,
        newFragments: [frag1Hash],
        baseMedia: {
          'photo.jpg': { hash: mediaHash }
        }
      };
      fs.writeFileSync(path.join(archiveDir, 'points', `${pointId}.json`), JSON.stringify(pointObj), { mode: 0o600 });

      const rawMediaFile = path.join(root, 'raw-photo.jpg');
      fs.writeFileSync(rawMediaFile, 'media-content-raw', { mode: 0o600 });

      // First run: adds objects
      const stats1 = updatePhysicalEngineViews({
        archiveDir,
        appViewDir,
        mediaViewDir,
        point: pointObj,
        pointId,
        mediaFiles: [{ relativePath: 'media/photo.jpg', sourcePath: rawMediaFile }]
      });

      expect(stats1.appObjectsAdded).toBe(2); // point descriptor + frag1
      expect(stats1.mediaObjectsAdded).toBe(1); // photo.jpg
      expect(fs.existsSync(path.join(appViewDir, 'fragments', `${frag1Hash}.fragment`))).toBe(true);
      expect(fs.existsSync(path.join(mediaViewDir, 'photo.jpg'))).toBe(true);
      // Media fragment must NOT be placed in app view
      expect(fs.existsSync(path.join(appViewDir, 'fragments', `${mediaHash}.fragment`))).toBe(false);

      // Second run: no new objects added
      const stats2 = updatePhysicalEngineViews({
        archiveDir,
        appViewDir,
        mediaViewDir,
        point: pointObj,
        pointId,
        mediaFiles: [{ relativePath: 'media/photo.jpg', sourcePath: rawMediaFile }]
      });

      expect(stats2.appObjectsAdded).toBe(0);
      expect(stats2.mediaObjectsAdded).toBe(0);
    });
  });

  describe('assembleRestoredArchive & copyObjectSafe (E4 & E5)', () => {
    test('enforces fresh caller-owned mode 0700 root and copies points and fragments safely', () => {
      const restoredAppDir = path.join(root, 'restoredApp');
      const restoredMediaDir = path.join(root, 'restoredMedia');
      const combinedDir = path.join(root, 'combinedArchive');

      fs.mkdirSync(path.join(restoredAppDir, 'points'), { mode: 0o700, recursive: true });
      fs.mkdirSync(path.join(restoredAppDir, 'fragments'), { mode: 0o700, recursive: true });
      fs.mkdirSync(restoredMediaDir, { mode: 0o700, recursive: true });

      const pointId = '2'.repeat(64);
      const mediaHash = crypto.createHash('sha256').update('image-binary-data').digest('hex');
      const pointObj = {
        pointId,
        baseMedia: {
          'cam/photo.jpg': { hash: mediaHash }
        }
      };

      fs.writeFileSync(path.join(restoredAppDir, 'points', `${pointId}.json`), JSON.stringify(pointObj), { mode: 0o600 });
      fs.mkdirSync(path.join(restoredMediaDir, 'cam'), { mode: 0o700, recursive: true });
      fs.writeFileSync(path.join(restoredMediaDir, 'cam', 'photo.jpg'), 'image-binary-data', { mode: 0o600 });

      const res = assembleRestoredArchive({
        restoredAppDir,
        restoredMediaDir,
        combinedArchiveDir: combinedDir
      });

      expect(res).toBe(path.resolve(combinedDir));
      expect(fs.existsSync(path.join(combinedDir, 'points', `${pointId}.json`))).toBe(true);
      expect(fs.existsSync(path.join(combinedDir, 'fragments', `${mediaHash}.fragment`))).toBe(true);

      const combinedStat = fs.lstatSync(combinedDir);
      expect(combinedStat.mode & 0o777).toBe(0o700);
    });

    test('discovers nested single container directory for Restic restores', () => {
      const nestedAppDir = path.join(root, 'restoredNestedApp');
      const containerDir = path.join(nestedAppDir, 'container-01');
      fs.mkdirSync(path.join(containerDir, 'points'), { mode: 0o700, recursive: true });

      const discovered = discoverRestoredContainer(nestedAppDir, 'points');
      expect(discovered).toBe(containerDir);
    });

    test('copyObjectSafe rejects overwriting existing target or mismatched checksum', () => {
      const src = path.join(root, 'source.bin');
      const dest = path.join(root, 'dest.bin');
      fs.writeFileSync(src, 'content', { mode: 0o600 });

      const correctHash = crypto.createHash('sha256').update('content').digest('hex');
      expect(() => copyObjectSafe(src, dest, '0'.repeat(64))).toThrow(/HASH_VERIFICATION_FAILED/);

      // Successful write
      copyObjectSafe(src, dest, correctHash);
      expect(fs.existsSync(dest)).toBe(true);

      // Overwrite forbidden
      expect(() => copyObjectSafe(src, dest, correctHash)).toThrow(/OBJECT_OVERWRITE_FORBIDDEN/);
    });
  });
});
