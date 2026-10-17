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

describe('Restic App Manifest Read and Native Inspection Suite', () => {
  let tempRoot;
  let validBinary;
  let validPassword;
  let validScratch;
  let validRepo;
  let defaultRepo;
  let hashSpy;
  const validId = 'a'.repeat(64);

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'restic-manifest-unit-'));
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

    defaultRepo = createResticRepository({
      binaryPath: validBinary,
      passwordFile: validPassword,
      scratchDir: validScratch,
      repositoryDir: validRepo
    });
  });

  afterEach(() => {
    if (hashSpy) hashSpy.mockRestore();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch (_) {}
  });

  describe('readAppManifest method validation', () => {
    test('rejects missing or invalid options object and default parameter', async () => {
      await expect(defaultRepo.readAppManifest()).rejects.toThrow(/Invalid native ID/);
      await expect(defaultRepo.readAppManifest(null)).rejects.toThrow(/Manifest options must be a non-null object/);
      await expect(defaultRepo.readAppManifest([])).rejects.toThrow(/Manifest options must be a non-null object/);
      await expect(defaultRepo.readAppManifest('invalid')).rejects.toThrow(/Manifest options must be a non-null object/);
    });

    test('validates nativeId for readAppManifest', async () => {
      await expect(defaultRepo.readAppManifest({ nativeId: 'latest' })).rejects.toThrow(/Invalid native ID/);
      await expect(defaultRepo.readAppManifest({ nativeId: 'short' })).rejects.toThrow(/Invalid native ID/);
    });

    test('validates maxBytes parameter: non-integer, zero, negative', async () => {
      await expect(defaultRepo.readAppManifest({ nativeId: validId, maxBytes: -10 }))
        .rejects.toThrow(/maxBytes must be a positive integer/);
      await expect(defaultRepo.readAppManifest({ nativeId: validId, maxBytes: 0 }))
        .rejects.toThrow(/maxBytes must be a positive integer/);
      await expect(defaultRepo.readAppManifest({ nativeId: validId, maxBytes: 10.5 }))
        .rejects.toThrow(/maxBytes must be a positive integer/);
      await expect(defaultRepo.readAppManifest({ nativeId: validId, maxBytes: '100' }))
        .rejects.toThrow(/maxBytes must be a positive integer/);
    });

    test('passes fixed path /backup-manifest.json and returns byte-exact Buffer', async () => {
      const manifestData = Buffer.from('{"manifestVersion":2,"generatedAt":"2026-10-16T12:00:00Z"}');
      let capturedArgs;
      const mockSpawn = (cmd, args) => {
        capturedArgs = args;
        return createMockChild({ stdoutData: manifestData });
      };

      const repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: mockSpawn
      });

      const buf = await repo.readAppManifest({ nativeId: validId, maxBytes: 1024 });
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf).toEqual(manifestData);
      expect(capturedArgs).toEqual(['dump', '--repo', validRepo, validId, '/backup-manifest.json']);
    });

    test('rejects when manifest dump exceeds maxBytes bounds', async () => {
      const overflowData = Buffer.alloc(2000, 0x61);
      const mockSpawn = () => createMockChild({ stdoutData: overflowData });

      const repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: mockSpawn
      });

      await expect(repo.readAppManifest({ nativeId: validId, maxBytes: 1024 }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_OUTPUT_TRUNCATED' });
    });

    test('handles non-zero exit when manifest is missing in snapshot', async () => {
      const mockSpawn = () => createMockChild({ exitCode: 1, stderrData: 'path not found' });
      const repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: mockSpawn
      });

      await expect(repo.readAppManifest({ nativeId: validId }))
        .rejects.toMatchObject({ code: 'ERR_RESTIC_EXIT_NONZERO' });
    });
  });
});

describe('Native Restic Inspection Acceptance Suite', () => {
  const engineDirEnv = process.env.BW_C20_TEST_ENGINE_DIR;
  const runNative = engineDirEnv ? describe : describe.skip;

  if (engineDirEnv) {
    test('when BW_C20_TEST_ENGINE_DIR supplied real restic MUST exist and fail if missing', () => {
      const expectedBinary = path.join(engineDirEnv, 'restic');
      expect(fs.existsSync(expectedBinary)).toBe(true);
    });
  }

  runNative('End-to-End Real Restic Snapshot Inspection & Manifest Dump', () => {
    let testRoot;
    let repoDir;
    let passwordFile;
    let scratchDir;
    let sourceDir;
    let repo;
    let binaryCandidate;

    beforeEach(() => {
      jest.restoreAllMocks();

      testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'restic-native-inspect-'));
      fs.chmodSync(testRoot, 0o700);

      binaryCandidate = path.join(process.env.BW_C20_TEST_ENGINE_DIR, 'restic');

      repoDir = path.join(testRoot, 'real-repo');
      scratchDir = path.join(testRoot, 'real-scratch');
      fs.mkdirSync(scratchDir, { mode: 0o700 });

      passwordFile = path.join(testRoot, 'held-password.txt');
      fs.writeFileSync(passwordFile, 'correct-passphrase-inspection\n', { mode: 0o600 });

      sourceDir = path.join(testRoot, 'source');
      fs.mkdirSync(sourceDir, { mode: 0o700 });

      repo = createResticRepository({
        binaryPath: binaryCandidate,
        repositoryDir: repoDir,
        passwordFile,
        scratchDir
      });
    });

    afterEach(() => {
      try {
        fs.rmSync(testRoot, { recursive: true, force: true });
      } catch (_) {}
    });

    test(
      'inspectSnapshot and readAppManifest on real restic repository with point tag, unicode and spaces',
      async () => {
        await repo.initialize();

        // 1. Stage files in source
        const manifestContent = JSON.stringify({
          format: 2,
          appDataFormatVersion: 2,
          generatedAt: '2026-10-16T20:00:00Z'
        });
        fs.writeFileSync(path.join(sourceDir, 'backup-manifest.json'), manifestContent, { mode: 0o600 });

        const spacedDir = path.join(sourceDir, 'dir with spaces');
        fs.mkdirSync(spacedDir, { mode: 0o700 });
        const unicodeFile = path.join(spacedDir, 'unicode-ñ-🚀.txt');
        fs.writeFileSync(unicodeFile, 'unicode content 🚀\n', { mode: 0o600 });

        const nestedDir = path.join(sourceDir, 'nested');
        fs.mkdirSync(nestedDir, { mode: 0o700 });
        fs.writeFileSync(path.join(nestedDir, 'data.bin'), crypto.randomBytes(256), { mode: 0o600 });

        // 2. Perform backup with valid gaia-b point tag pattern
        const pointUuid = crypto.randomUUID();
        const cutoffMs = 1729112400000;
        const pointTag = `gaia-b-${pointUuid}-${cutoffMs}`;
        const backupResult = await repo.backup({ inputDir: sourceDir, tag: pointTag });
        expect(backupResult.nativeId).toMatch(/^[0-9a-f]{64}$/);
        expect(backupResult.tag).toBe(pointTag);

        // 3. Test readAppManifest
        const manifestBuf = await repo.readAppManifest({ nativeId: backupResult.nativeId });
        expect(Buffer.isBuffer(manifestBuf)).toBe(true);
        expect(manifestBuf.toString('utf8')).toBe(manifestContent);

        // 4. Test inspectSnapshot
        const inspection = await repo.inspectSnapshot({ nativeId: backupResult.nativeId });
        expect(inspection.nativeId).toBe(backupResult.nativeId);
        expect(inspection.tags).toEqual([pointTag]); // Binds pointId + cutoff!
        expect(inspection.fileCount).toBe(3); // backup-manifest.json, unicode-ñ-🚀.txt, data.bin
        expect(inspection.totalBytes).toBeGreaterThan(256);

        const paths = inspection.nodes.map(n => n.relativePath).sort();
        expect(paths).toContain('backup-manifest.json');
        expect(paths).toContain('dir with spaces');
        expect(paths).toContain('dir with spaces/unicode-ñ-🚀.txt');
        expect(paths).toContain('nested');
        expect(paths).toContain('nested/data.bin');

        for (const node of inspection.nodes) {
          expect(typeof node.relativePath).toBe('string');
          expect(['file', 'dir']).toContain(node.type);
          expect(typeof node.inode).toBe('string');
          expect(node.inode).toMatch(/^\d+$/);
          expect(typeof node.size).toBe('number');
          expect(typeof node.mtime).toBe('string');
        }
      },
      30000
    );
  });
});
