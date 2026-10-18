'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createResticRepository, RESTIC_PINNED_SHA256 } = require('../lib/backup-engine-restic');

const FAKE_BIN_CONTENT = '#!/bin/sh\nexit 0\n';

function createMockChild({
  exitCode = 0,
  termSignal = null,
  stdoutData = '',
  stderrData = '',
  delayMs = 0
} = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 12345;
  child.killed = false;

  child.kill = (sig) => {
    child.killed = true;
    setImmediate(() => {
      child.emit('close', null, sig);
    });
  };

  setImmediate(() => {
    if (stdoutData) {
      if (Buffer.isBuffer(stdoutData)) {
        child.stdout.write(stdoutData);
      } else {
        child.stdout.write(Buffer.from(stdoutData));
      }
    }
    child.stdout.end();
    if (stderrData) {
      child.stderr.write(Buffer.from(stderrData));
    }
    child.stderr.end();

    if (delayMs > 0) {
      const timer = setTimeout(() => {
        if (!child.killed) {
          child.emit('close', exitCode, termSignal);
        }
      }, delayMs);
      if (timer.unref) timer.unref();
    } else {
      setImmediate(() => {
        if (!child.killed) {
          child.emit('close', exitCode, termSignal);
        }
      });
    }
  });

  return child;
}

describe('Restic Repository Engine Operations Suite (Backup, Restore, Verify, Init)', () => {
  let tempRoot;
  let validBinary;
  let validPassword;
  let validScratch;
  let validRepo;
  let validSource;
  let validTarget;
  let hashSpy;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'restic-ops-unit-'));
    fs.chmodSync(tempRoot, 0o700);

    const binDir = path.join(tempRoot, 'bin');
    fs.mkdirSync(binDir, { mode: 0o700 });
    validBinary = path.join(binDir, 'restic');
    fs.writeFileSync(validBinary, FAKE_BIN_CONTENT, { mode: 0o700 });

    validPassword = path.join(tempRoot, 'pw.txt');
    fs.writeFileSync(validPassword, 'master-password\n', { mode: 0o600 });

    validScratch = path.join(tempRoot, 'scratch');
    fs.mkdirSync(validScratch, { mode: 0o700 });

    validRepo = path.join(tempRoot, 'repo');

    validSource = path.join(tempRoot, 'source');
    fs.mkdirSync(validSource, { mode: 0o700 });

    validTarget = path.join(tempRoot, 'target');
    fs.mkdirSync(validTarget, { mode: 0o700 });

    const originalCreateHash = crypto.createHash;
    hashSpy = jest.spyOn(crypto, 'createHash').mockImplementation((algorithm, options) => {
      const hash = originalCreateHash.call(crypto, algorithm, options);
      return {
        update: (data) => {
          hash.update(data);
          return {
            digest: (enc) => {
              if (
                algorithm === 'sha256' &&
                Buffer.isBuffer(data) &&
                data.includes(Buffer.from(FAKE_BIN_CONTENT))
              ) {
                return RESTIC_PINNED_SHA256;
              }
              return hash.digest(enc);
            }
          };
        }
      };
    });
  });

  afterEach(() => {
    if (hashSpy) hashSpy.mockRestore();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch (_) {}
  });

  describe('Backup Method Validation and Processing', () => {
    let repo;
    beforeEach(() => {
      repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch
      });
    });

    test('calling backup without arguments exercises default options parameter', async () => {
      await expect(repo.backup()).rejects.toThrow(/Backup inputDir must be a non-empty string/);
    });

    test('validates inputDir: missing, non-string, relative, null byte, not found, symlink, file, owner, non-private, canonical, overlap', async () => {
      await expect(repo.backup({ inputDir: '' })).rejects.toThrow(/Backup inputDir must be a non-empty string/);
      await expect(repo.backup({ inputDir: null })).rejects.toThrow(/Backup inputDir must be a non-empty string/);
      await expect(repo.backup({ inputDir: '/path\0with/null' })).rejects.toThrow(/Backup inputDir contains null byte/);
      await expect(repo.backup({ inputDir: 'relative/dir' })).rejects.toThrow(/Backup inputDir must be absolute/);
      await expect(repo.backup({ inputDir: path.join(tempRoot, 'absent-input') })).rejects.toThrow(/Backup input directory does not exist/);

      const symlinkInput = path.join(tempRoot, 'input-symlink');
      fs.symlinkSync(validSource, symlinkInput);
      await expect(repo.backup({ inputDir: symlinkInput, tag: 't' })).rejects.toThrow(/Backup input directory is a symlink/);

      const fileInput = path.join(tempRoot, 'input-file');
      fs.writeFileSync(fileInput, 'data', { mode: 0o600 });
      await expect(repo.backup({ inputDir: fileInput, tag: 't' })).rejects.toThrow(/Backup input directory is not a directory/);

      fs.chmodSync(validSource, 0o755);
      await expect(repo.backup({ inputDir: validSource, tag: 't' })).rejects.toThrow(/Backup input directory permissions must be private/);
      fs.chmodSync(validSource, 0o700);

      await expect(repo.backup({ inputDir: validScratch, tag: 't' })).rejects.toThrow(/overlaps with/);
      await expect(repo.backup({ inputDir: path.dirname(validPassword), tag: 't' })).rejects.toThrow(/overlaps with/);

      const insecureParent = path.join(tempRoot, 'insecure-input-parent');
      fs.mkdirSync(insecureParent, { mode: 0o777 });
      fs.chmodSync(insecureParent, 0o777);
      expect(fs.statSync(insecureParent).mode & 0o022).toBe(0o022);
      const subInput = path.join(insecureParent, 'input');
      fs.mkdirSync(subInput, { mode: 0o700 });
      await expect(repo.backup({ inputDir: subInput, tag: 't' })).rejects.toThrow(/Backup input parent directory has insecure writable permissions/);

      const fakeFsOwner = {
        ...fs,
        lstatSync: (p) => {
          const s = fs.lstatSync(p);
          if (p === validSource) {
            return Object.assign(Object.create(s), { uid: 99999 });
          }
          return s;
        }
      };
      const repoOwnerMismatch = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        fs: fakeFsOwner
      });
      await expect(repoOwnerMismatch.backup({ inputDir: validSource, tag: 't' })).rejects.toThrow(/Backup input directory owner UID .* does not match current process UID/);

      const fakeFsCanonical = {
        ...fs,
        realpathSync: (p) => {
          if (p === validSource) return '/different/source';
          return fs.realpathSync(p);
        }
      };
      const repoCanonicalMismatch = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        fs: fakeFsCanonical
      });
      await expect(repoCanonicalMismatch.backup({ inputDir: validSource, tag: 't' })).rejects.toThrow(/Backup input directory path must be canonical/);
    });

    test('validates tag parameter: non-string, empty, length bound, control characters', async () => {
      await expect(repo.backup({ inputDir: validSource, tag: '' })).rejects.toThrow(/Tag must be a non-empty string/);
      await expect(repo.backup({ inputDir: validSource, tag: '   ' })).rejects.toThrow(/Tag must be a non-empty string/);
      await expect(repo.backup({ inputDir: validSource, tag: null })).rejects.toThrow(/Tag must be a non-empty string/);
      await expect(repo.backup({ inputDir: validSource, tag: 'tag,with,comma' })).rejects.toThrow(/Tag contains forbidden control characters or commas/);
      await expect(repo.backup({ inputDir: validSource, tag: 'tag\nnewline' })).rejects.toThrow(/Tag contains forbidden control characters or commas/);
      await expect(repo.backup({ inputDir: validSource, tag: 'a'.repeat(257) })).rejects.toThrow(/Tag exceeds maximum allowed length/);
    });

    test('rejects malformed JSON output from backup command', async () => {
      const mockSpawn = () => createMockChild({ stdoutData: 'not valid json\n' });
      const customRepo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      await expect(customRepo.backup({ inputDir: validSource, tag: 'c1' }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_MALFORMED_JSON' });
    });

    test('parses summary from backup JSON and strictly validates metrics and timestamps', async () => {
      const mockId = 'a'.repeat(64);
      const jsonLine1 = JSON.stringify({ message_type: 'status', percent_done: 0.5 });
      const jsonLine2 = JSON.stringify({
        message_type: 'summary',
        files_new: 3,
        files_changed: 1,
        files_unmodified: 0,
        dirs_new: 1,
        dirs_changed: 0,
        dirs_unmodified: 0,
        data_blobs: 4,
        tree_blobs: 2,
        data_added: 500,
        data_added_packed: 450,
        total_files_processed: 4,
        total_bytes_processed: 1024,
        total_duration: 1.25,
        backup_start: '2026-10-16T12:00:00Z',
        backup_end: '2026-10-16T12:00:01Z',
        snapshot_id: mockId,
        sensitive_paths: ['/synthetic-private-canary/do-not-expose']
      });

      const mockSpawn = () => createMockChild({ stdoutData: `${jsonLine1}\n\n${jsonLine2}\n` });
      const customRepo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      const res = await customRepo.backup({ inputDir: validSource, tag: 'test-tag' });
      expect(res.nativeId).toBe(mockId);
      expect(res.tag).toBe('test-tag');
      expect(res.summary.files_new).toBe(3);
      expect(res.summary.total_bytes_processed).toBe(1024);
      expect(res.summary.total_duration).toBe(1.25);
      expect(res.summary.backup_start).toBe('2026-10-16T12:00:00Z');
      expect(res.summary.sensitive_paths).toBeUndefined();
    });

    test('rejects corrupted or untrusted types in summary metrics', async () => {
      const mockId = 'a'.repeat(64);

      const badInt = JSON.stringify({
        message_type: 'summary',
        files_new: 'three',
        snapshot_id: mockId
      });
      let customRepo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: () => createMockChild({ stdoutData: `${badInt}\n` })
      });
      await expect(customRepo.backup({ inputDir: validSource, tag: 't' }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_MALFORMED_JSON' });

      const negInt = JSON.stringify({
        message_type: 'summary',
        files_new: -1,
        snapshot_id: mockId
      });
      customRepo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: () => createMockChild({ stdoutData: `${negInt}\n` })
      });
      await expect(customRepo.backup({ inputDir: validSource, tag: 't' }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_MALFORMED_JSON' });

      const badDur = JSON.stringify({
        message_type: 'summary',
        total_duration: { secret: 'leak' },
        snapshot_id: mockId
      });
      customRepo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: () => createMockChild({ stdoutData: `${badDur}\n` })
      });
      await expect(customRepo.backup({ inputDir: validSource, tag: 't' }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_MALFORMED_JSON' });

      const badDate = JSON.stringify({
        message_type: 'summary',
        backup_start: 'not-a-date',
        snapshot_id: mockId
      });
      customRepo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: () => createMockChild({ stdoutData: `${badDate}\n` })
      });
      await expect(customRepo.backup({ inputDir: validSource, tag: 't' }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_MALFORMED_JSON' });
    });

    test('falls back to resolveTaggedSnapshot when summary lacks snapshot_id', async () => {
      const mockId = 'b'.repeat(64);
      const backupOutput = JSON.stringify({ message_type: 'summary', files_new: 1 });
      const snapshotsOutput = JSON.stringify([
        { id: mockId, tags: ['fallback-tag'] },
        { id: 'c'.repeat(64), tags: ['other-tag'] },
        null,
        { id: 'no-tags' }
      ]);

      let callCount = 0;
      const mockSpawn = (cmd, args) => {
        callCount++;
        if (args.includes('backup')) {
          return createMockChild({ stdoutData: `${backupOutput}\n` });
        }
        if (args.includes('snapshots')) {
          return createMockChild({ stdoutData: `${snapshotsOutput}\n` });
        }
        return createMockChild();
      };

      const customRepo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      const res = await customRepo.backup({ inputDir: validSource, tag: 'fallback-tag' });
      expect(res.nativeId).toBe(mockId);
      expect(callCount).toBe(2);
    });

    test('backup output with no summary object falls back to snapshots with empty summary', async () => {
      const mockId = 'c'.repeat(64);
      const backupOutput = JSON.stringify({ message_type: 'status', percent_done: 1.0 });
      const snapshotsOutput = JSON.stringify([{ id: mockId, tags: ['no-summary-tag'] }]);

      const mockSpawn = (cmd, args) => {
        if (args.includes('backup')) {
          return createMockChild({ stdoutData: `${backupOutput}\n` });
        }
        if (args.includes('snapshots')) {
          return createMockChild({ stdoutData: `${snapshotsOutput}\n` });
        }
        return createMockChild();
      };

      const customRepo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      const res = await customRepo.backup({ inputDir: validSource, tag: 'no-summary-tag' });
      expect(res.nativeId).toBe(mockId);
      expect(res.summary).toEqual({});
    });

    test('resolveTaggedSnapshot error branches: malformed JSON, non-array, missing tag, ambiguous tag, invalid ID', async () => {
      let mockStdout = 'bad json';
      const mockSpawn = (cmd, args) => {
        if (args.includes('backup')) {
          return createMockChild({ stdoutData: `${JSON.stringify({ message_type: 'other' })}\n` });
        }
        return createMockChild({ stdoutData: mockStdout });
      };

      const customRepo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      await expect(customRepo.backup({ inputDir: validSource, tag: 't' }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_MALFORMED_JSON' });

      mockStdout = JSON.stringify({ error: 'not an array' });
      await expect(customRepo.backup({ inputDir: validSource, tag: 't' }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_MALFORMED_JSON' });

      mockStdout = JSON.stringify([{ id: 'a'.repeat(64), tags: ['different-tag'] }]);
      await expect(customRepo.backup({ inputDir: validSource, tag: 't' }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_SNAPSHOT_MISSING' });

      mockStdout = JSON.stringify([
        { id: 'a'.repeat(64), tags: ['t'] },
        { id: 'b'.repeat(64), tags: ['t'] }
      ]);
      await expect(customRepo.backup({ inputDir: validSource, tag: 't' }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_SNAPSHOT_AMBIGUOUS' });

      mockStdout = JSON.stringify([{ id: 'short-id', tags: ['t'] }]);
      await expect(customRepo.backup({ inputDir: validSource, tag: 't' }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_ID_INVALID' });

      mockStdout = JSON.stringify([{ id: 12345, tags: ['t'] }]);
      await expect(customRepo.backup({ inputDir: validSource, tag: 't' }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_ID_INVALID' });
    });
  });

  describe('Restore Method Validation and Processing', () => {
    let repo;
    beforeEach(() => {
      repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch
      });
    });

    test('calling restore without arguments exercises default options parameter', async () => {
      await expect(repo.restore()).rejects.toThrow(/Invalid native ID/);
    });

    test('validates nativeId: rejects latest, tags, non-strings, uppercase, short hex', async () => {
      await expect(repo.restore({ nativeId: 'latest', targetDir: validTarget })).rejects.toThrow(/Invalid native ID/);
      await expect(repo.restore({ nativeId: 'my-snapshot-tag', targetDir: validTarget })).rejects.toThrow(/Invalid native ID/);
      await expect(repo.restore({ nativeId: '123456', targetDir: validTarget })).rejects.toThrow(/Invalid native ID/);
      await expect(repo.restore({ nativeId: 'A'.repeat(64), targetDir: validTarget })).rejects.toThrow(/Invalid native ID/);
      await expect(repo.restore({ nativeId: null, targetDir: validTarget })).rejects.toThrow(/Invalid native ID/);
    });

    test('validates targetDir: missing, relative, null byte, overlap, insecure parent', async () => {
      const validId = 'd'.repeat(64);
      await expect(repo.restore({ nativeId: validId, targetDir: '' })).rejects.toThrow(/Restore targetDir must be a non-empty string/);
      await expect(repo.restore({ nativeId: validId, targetDir: 'relative/dir' })).rejects.toThrow(/Restore targetDir must be absolute/);
      await expect(repo.restore({ nativeId: validId, targetDir: '/path\0with/null' })).rejects.toThrow(/Restore targetDir contains null byte/);

      await expect(repo.restore({ nativeId: validId, targetDir: validScratch })).rejects.toThrow(/overlaps with/);
      await expect(repo.restore({ nativeId: validId, targetDir: path.dirname(validPassword) })).rejects.toThrow(/overlaps with/);

      const insecureParent = path.join(tempRoot, 'insecure-target-parent');
      fs.mkdirSync(insecureParent, { mode: 0o777 });
      fs.chmodSync(insecureParent, 0o777);
      expect(fs.statSync(insecureParent).mode & 0o022).toBe(0o022);
      await expect(repo.restore({ nativeId: validId, targetDir: path.join(insecureParent, 't') }))
        .rejects.toThrow(/Restore target parent directory has insecure writable permissions/);
    });

    test('validates existing targetDir: symlink, not directory, owner mismatch, canonical, not 0700, not fresh', async () => {
      const validId = 'e'.repeat(64);

      const symlinkTarget = path.join(tempRoot, 'target-symlink');
      fs.symlinkSync(validTarget, symlinkTarget);
      await expect(repo.restore({ nativeId: validId, targetDir: symlinkTarget })).rejects.toThrow(/Restore target directory is a symlink/);

      const fileTarget = path.join(tempRoot, 'target-file');
      fs.writeFileSync(fileTarget, 'data', { mode: 0o600 });
      await expect(repo.restore({ nativeId: validId, targetDir: fileTarget })).rejects.toThrow(/Restore target directory is not a directory/);

      fs.writeFileSync(path.join(validTarget, 'existing-file.txt'), 'old-content', { mode: 0o600 });
      await expect(repo.restore({ nativeId: validId, targetDir: validTarget })).rejects.toThrow(/Restore target directory must be fresh \(empty\)/);
      fs.rmSync(path.join(validTarget, 'existing-file.txt'));

      fs.chmodSync(validTarget, 0o755);
      await expect(repo.restore({ nativeId: validId, targetDir: validTarget })).rejects.toThrow(/Restore target directory permissions must be 0700/);
      fs.chmodSync(validTarget, 0o700);

      const fakeFsOwner = {
        ...fs,
        lstatSync: (p) => {
          const s = fs.lstatSync(p);
          if (p === validTarget) {
            return Object.assign(Object.create(s), { uid: 99999 });
          }
          return s;
        }
      };
      const repoOwnerMismatch = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        fs: fakeFsOwner
      });
      await expect(repoOwnerMismatch.restore({ nativeId: validId, targetDir: validTarget }))
        .rejects.toThrow(/Restore target directory owner UID .* does not match current process UID/);

      const fakeFsCanonical = {
        ...fs,
        realpathSync: (p) => {
          if (p === validTarget) return '/different/target';
          return fs.realpathSync(p);
        }
      };
      const repoCanonicalMismatch = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        fs: fakeFsCanonical
      });
      await expect(repoCanonicalMismatch.restore({ nativeId: validId, targetDir: validTarget }))
        .rejects.toThrow(/Restore target directory path must be canonical/);
    });

    test('restore succeeds into an existing empty target directory', async () => {
      const validId = 'a'.repeat(64);
      const mockSpawn = () => createMockChild();
      const customRepo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      const res = await customRepo.restore({ nativeId: validId, targetDir: validTarget });
      expect(res.restored).toBe(true);
      expect(res.targetDir).toBe(validTarget);
    });

    test('validates non-existent targetDir: parent checks and automatic creation with 0700', async () => {
      const validId = 'f'.repeat(64);
      const absentParentTarget = path.join(tempRoot, 'absent-parent', 'target');
      await expect(repo.restore({ nativeId: validId, targetDir: absentParentTarget }))
        .rejects.toThrow(/Restore target parent directory does not exist/);

      const freshSubTarget = path.join(tempRoot, 'fresh-created-target');
      const mockSpawn = () => createMockChild();
      const customRepo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      const res = await customRepo.restore({ nativeId: validId, targetDir: freshSubTarget });
      expect(res.restored).toBe(true);
      expect(res.nativeId).toBe(validId);
      expect(res.targetDir).toBe(freshSubTarget);
      expect(fs.existsSync(freshSubTarget)).toBe(true);
      expect(fs.statSync(freshSubTarget).mode & 0o777).toBe(0o700);
    });
  });

  describe('Verify and Initialize Methods', () => {
    test('verify command executes check and returns verified: true', async () => {
      const mockSpawn = () => createMockChild();
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      const res = await repo.verify();
      expect(res).toEqual({ verified: true });
    });

    test('initialize command executes init and returns initialized: true', async () => {
      const mockSpawn = () => createMockChild();
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      const res = await repo.initialize();
      expect(res).toEqual({ initialized: true });
    });
  });
});
