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
  delayMs = 0,
  throwOnKill = false,
  errorOnStart = null,
  stdoutError = null,
  stderrError = null,
  ignoreSigterm = false
} = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 12345;
  child.killed = false;

  let delayTimer = null;

  child.kill = (sig) => {
    if (delayTimer) {
      clearTimeout(delayTimer);
      delayTimer = null;
    }
    if (throwOnKill) {
      setImmediate(() => {
        child.emit('close', null, sig);
      });
      throw new Error('kill failed');
    }
    if (sig === 'SIGTERM' && ignoreSigterm) {
      return;
    }
    child.killed = true;
    setImmediate(() => {
      child.emit('close', null, sig);
    });
  };

  setImmediate(() => {
    if (errorOnStart) {
      child.emit('error', errorOnStart);
      return;
    }
    if (stdoutError) {
      child.stdout.emit('error', stdoutError);
      return;
    }
    if (stderrError) {
      child.stderr.emit('error', stderrError);
      return;
    }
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
      delayTimer = setTimeout(() => {
        if (!child.killed) {
          child.emit('close', exitCode, termSignal);
        }
      }, delayMs);
      if (delayTimer.unref) delayTimer.unref();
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

describe('Restic Repository Engine Process Lifecycle and Stream Errors Suite', () => {
  let tempRoot;
  let validBinary;
  let validPassword;
  let validScratch;
  let validRepo;
  let hashSpy;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'restic-lifecycle-unit-'));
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
  });

  afterEach(() => {
    if (hashSpy) hashSpy.mockRestore();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch (_) {}
  });

  describe('Process Lifecycle, Stream Errors, and Hardened Termination', () => {
    test('signal already aborted rejects before spawning child', async () => {
      const controller = new AbortController();
      controller.abort();
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch
      });

      await expect(repo.initialize({ signal: controller.signal })).rejects.toThrow(/Restic command was aborted/);
    });

    test('signal aborted during execution kills child and waits for close before rejecting', async () => {
      const controller = new AbortController();
      const mockSpawn = () => createMockChild({ delayMs: 5000 });
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      const initPromise = repo.initialize({ signal: controller.signal });
      setTimeout(() => controller.abort(), 10);
      await expect(initPromise).rejects.toMatchObject({ code: 'ERR_RESTIC_ABORTED' });
    });

    test('signal aborted synchronously during spawn call', async () => {
      const controller = new AbortController();
      const mockSpawn = () => {
        controller.abort();
        return createMockChild({ delayMs: 5000 });
      };
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      await expect(repo.initialize({ signal: controller.signal })).rejects.toMatchObject({ code: 'ERR_RESTIC_ABORTED' });
    });

    test('command timeout triggers latched child termination and rejects with timeout error', async () => {
      const mockSpawn = () => createMockChild({ delayMs: 5000 });
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        timeoutMs: 1000,
        spawn: mockSpawn
      });

      await expect(repo.initialize()).rejects.toMatchObject({ code: 'ERR_RESTIC_TIMEOUT' });
    });

    test('stdout truncation when output exceeds maxOutputBytes', async () => {
      const largeOutput = 'a'.repeat(2048);
      const mockSpawn = () => createMockChild({ stdoutData: largeOutput });
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        maxOutputBytes: 1024,
        spawn: mockSpawn
      });

      await expect(repo.initialize()).rejects.toMatchObject({ code: 'ERR_RESTIC_OUTPUT_TRUNCATED' });
    });

    test('stderr truncation when output exceeds maxOutputBytes', async () => {
      const largeOutput = 'b'.repeat(2048);
      const mockSpawn = () => createMockChild({ stderrData: largeOutput });
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        maxOutputBytes: 1024,
        spawn: mockSpawn
      });

      await expect(repo.initialize()).rejects.toMatchObject({ code: 'ERR_RESTIC_OUTPUT_TRUNCATED' });
    });

    test('repeated output after truncation stays latched and does not reset timer', async () => {
      const mockSpawn = () => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.pid = 12345;
        child.killed = false;
        child.kill = (sig) => {
          child.killed = true;
          setImmediate(() => child.emit('close', null, sig));
        };
        setImmediate(() => {
          child.stdout.write('a'.repeat(1500));
          child.stdout.write('b'.repeat(1500));
          child.stderr.write('c'.repeat(1500));
        });
        return child;
      };

      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        maxOutputBytes: 1024,
        spawn: mockSpawn
      });

      await expect(repo.initialize()).rejects.toMatchObject({ code: 'ERR_RESTIC_OUTPUT_TRUNCATED' });
    });

    test('stdout stream error initiates termination and rejects with ERR_RESTIC_STREAM_ERROR', async () => {
      const mockSpawn = () => createMockChild({ stdoutError: new Error('EPIPE on stdout') });
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      await expect(repo.initialize()).rejects.toMatchObject({ code: 'ERR_RESTIC_STREAM_ERROR' });
    });

    test('stderr stream error initiates termination and rejects with ERR_RESTIC_STREAM_ERROR', async () => {
      const mockSpawn = () => createMockChild({ stderrError: new Error('EIO on stderr') });
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      await expect(repo.initialize()).rejects.toMatchObject({ code: 'ERR_RESTIC_STREAM_ERROR' });
    });

    test('spawn throwing synchronously rejects with ERR_RESTIC_SPAWN', async () => {
      const mockSpawn = () => {
        throw new Error('OS spawn failure');
      };
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      await expect(repo.initialize()).rejects.toMatchObject({ code: 'ERR_RESTIC_SPAWN' });
    });

    test('child error event initiates termination and waits for close', async () => {
      const mockSpawn = () => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.pid = 12345;
        child.killed = false;
        child.kill = (sig) => {
          child.killed = true;
          setImmediate(() => child.emit('close', null, sig));
        };
        setImmediate(() => {
          child.emit('error', new Error('Child runtime error'));
        });
        return child;
      };

      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      await expect(repo.initialize()).rejects.toMatchObject({ code: 'ERR_RESTIC_PROCESS_ERROR' });
    });

    test('child terminated by signal rejects with ERR_RESTIC_SIGNAL', async () => {
      const mockSpawn = () => createMockChild({ termSignal: 'SIGKILL', exitCode: null });
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      await expect(repo.initialize()).rejects.toMatchObject({ code: 'ERR_RESTIC_SIGNAL', signal: 'SIGKILL' });
    });

    test('non-zero exit codes mapped to specific errors without embedding raw stderr', async () => {
      const mockSpawnAuth = () => createMockChild({ exitCode: 12, stderrData: 'raw secret leak in stderr' });
      const repoAuth = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawnAuth
      });
      const authErr = await repoAuth.initialize().catch(e => e);
      expect(authErr.code).toBe('ERR_RESTIC_AUTH_FAILED');
      expect(authErr.message).not.toContain('secret');

      const mockSpawnNotFound = () => createMockChild({ exitCode: 10, stderrData: 'repo not found' });
      const repoNotFound = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawnNotFound
      });
      await expect(repoNotFound.initialize()).rejects.toMatchObject({ code: 'ERR_RESTIC_REPO_NOT_FOUND' });

      const mockSpawnLocked = () => createMockChild({ exitCode: 11, stderrData: 'repo locked' });
      const repoLocked = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawnLocked
      });
      await expect(repoLocked.initialize()).rejects.toMatchObject({ code: 'ERR_RESTIC_REPO_LOCKED' });

      const mockSpawnGeneral = () => createMockChild({ exitCode: 1, stderrData: 'general error' });
      const repoGeneral = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawnGeneral
      });
      await expect(repoGeneral.initialize()).rejects.toMatchObject({ code: 'ERR_RESTIC_EXIT_NONZERO', exitCode: 1 });
    });

    test('ignored SIGTERM escalates to SIGKILL via forceKillTimer on timeout', async () => {
      const mockSpawn = () => createMockChild({ delayMs: 5000, ignoreSigterm: true });
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        timeoutMs: 1000,
        forceKillDelayMs: 20,
        spawn: mockSpawn
      });

      await expect(repo.initialize()).rejects.toMatchObject({ code: 'ERR_RESTIC_TIMEOUT' });
    });

    test('ignored SIGTERM escalates to SIGKILL via forceKillTimer on abort', async () => {
      const controller = new AbortController();
      const mockSpawn = () => createMockChild({ delayMs: 5000, ignoreSigterm: true });
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        forceKillDelayMs: 20,
        spawn: mockSpawn
      });

      const p = repo.initialize({ signal: controller.signal });
      setTimeout(() => controller.abort(), 10);
      await expect(p).rejects.toMatchObject({ code: 'ERR_RESTIC_ABORTED' });
    });

    test('killChild catches error when child.kill throws', async () => {
      const mockSpawn = () => createMockChild({ delayMs: 1100, throwOnKill: true });
      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        timeoutMs: 1000,
        spawn: mockSpawn
      });

      await expect(repo.initialize()).rejects.toMatchObject({ code: 'ERR_RESTIC_TIMEOUT' });
    });

    test('handles string chunks on stdout converting to buffer', async () => {
      const mockSpawn = () => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.pid = 12345;
        child.killed = false;
        child.kill = (sig) => {
          child.killed = true;
          setImmediate(() => child.emit('close', null, sig));
        };
        setImmediate(() => {
          child.stdout.emit('data', 'string-chunk');
          child.emit('close', 0, null);
        });
        return child;
      };

      const repo = createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: validScratch,
        spawn: mockSpawn
      });

      const res = await repo.initialize();
      expect(res.initialized).toBe(true);
    });
  });
});
