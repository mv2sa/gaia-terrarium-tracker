'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { createResticRepository, RESTIC_PINNED_SHA256 } = require('../lib/backup-engine-restic');

const FAKE_BIN_CONTENT = '#!/bin/sh\nexit 0\n';

describe('Restic Repository Engine Configuration and Path Validation Suite', () => {
  let tempRoot;
  let validBinary;
  let validPassword;
  let validScratch;
  let validRepo;
  let hashSpy;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'restic-cfg-unit-'));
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

  const validBase = () => ({
    binaryPath: validBinary,
    passwordFile: validPassword,
    scratchDir: validScratch,
    repositoryDir: validRepo
  });

  describe('Configuration and Options Validation', () => {
    test('rejects missing or invalid options object', () => {
      expect(() => createResticRepository()).toThrow(/Repository options must be a non-null object/);
      expect(() => createResticRepository(null)).toThrow(/Repository options must be a non-null object/);
      expect(() => createResticRepository('invalid')).toThrow(/Repository options must be a non-null object/);
      expect(() => createResticRepository([])).toThrow(/Repository options must be a non-null object/);
    });

    test('validates timeoutMs bounds and type', () => {
      expect(() => createResticRepository({ ...validBase(), timeoutMs: '100' })).toThrow(/timeoutMs must be an integer/);
      expect(() => createResticRepository({ ...validBase(), timeoutMs: 1000.5 })).toThrow(/timeoutMs must be an integer/);
      expect(() => createResticRepository({ ...validBase(), timeoutMs: NaN })).toThrow(/timeoutMs must be an integer/);
      expect(() => createResticRepository({ ...validBase(), timeoutMs: 500 })).toThrow(/timeoutMs must be an integer/);
      expect(() => createResticRepository({ ...validBase(), timeoutMs: 400000 })).toThrow(/timeoutMs must be an integer/);

      const repo = createResticRepository({ ...validBase(), timeoutMs: 5000 });
      expect(repo).toBeDefined();
    });

    test('validates maxOutputBytes bounds and type', () => {
      expect(() => createResticRepository({ ...validBase(), maxOutputBytes: '100' })).toThrow(/maxOutputBytes must be an integer/);
      expect(() => createResticRepository({ ...validBase(), maxOutputBytes: 1024.5 })).toThrow(/maxOutputBytes must be an integer/);
      expect(() => createResticRepository({ ...validBase(), maxOutputBytes: Infinity })).toThrow(/maxOutputBytes must be an integer/);
      expect(() => createResticRepository({ ...validBase(), maxOutputBytes: 500 })).toThrow(/maxOutputBytes must be an integer/);
      expect(() => createResticRepository({ ...validBase(), maxOutputBytes: 200 * 1024 * 1024 })).toThrow(/maxOutputBytes must be an integer/);

      const repo = createResticRepository({ ...validBase(), maxOutputBytes: 2048 });
      expect(repo).toBeDefined();
    });

    test('validates forceKillDelayMs bounds and type', () => {
      expect(() => createResticRepository({ ...validBase(), forceKillDelayMs: '50' })).toThrow(/forceKillDelayMs must be an integer/);
      expect(() => createResticRepository({ ...validBase(), forceKillDelayMs: 5 })).toThrow(/forceKillDelayMs must be an integer/);
      expect(() => createResticRepository({ ...validBase(), forceKillDelayMs: 40000 })).toThrow(/forceKillDelayMs must be an integer/);

      const repo = createResticRepository({ ...validBase(), forceKillDelayMs: 100 });
      expect(repo).toBeDefined();
    });
  });

  describe('Binary Path Validation', () => {
    test('rejects missing, empty, or null-byte binaryPath', () => {
      expect(() => createResticRepository({ ...validBase(), binaryPath: '' })).toThrow(/Binary path must be a non-empty string/);
      expect(() => createResticRepository({ ...validBase(), binaryPath: null })).toThrow(/Binary path must be a non-empty string/);
      expect(() => createResticRepository({ ...validBase(), binaryPath: '   ' })).toThrow(/Binary path must be a non-empty string/);
      expect(() => createResticRepository({ ...validBase(), binaryPath: '/path\0with/null' })).toThrow(/Binary path contains null byte/);
    });

    test('rejects non-existent binary', () => {
      expect(() => createResticRepository({ ...validBase(), binaryPath: path.join(tempRoot, 'absent-binary') }))
        .toThrow(/Binary not found at/);
    });

    test('rejects symlink binary', () => {
      const link = path.join(tempRoot, 'bin-link');
      fs.symlinkSync(validBinary, link);
      expect(() => createResticRepository({ ...validBase(), binaryPath: link }))
        .toThrow(/Binary path is a forbidden symlink/);
    });

    test('rejects binary that is a directory', () => {
      const dir = path.join(tempRoot, 'bin-dir');
      fs.mkdirSync(dir, { mode: 0o700 });
      expect(() => createResticRepository({ ...validBase(), binaryPath: dir }))
        .toThrow(/Binary is not a regular file/);
    });

    test('rejects binary with multiple hardlinks', () => {
      const hardlink = path.join(tempRoot, 'bin-hardlink');
      fs.linkSync(validBinary, hardlink);
      expect(() => createResticRepository({ ...validBase(), binaryPath: validBinary }))
        .toThrow(/Binary must be single-link/);
    });

    test('rejects binary with non-canonical path or failing realpath', () => {
      const fakeFs = {
        ...fs,
        realpathSync: (p) => {
          if (p === validBinary) return '/different/canonical/path';
          return fs.realpathSync(p);
        }
      };
      expect(() => createResticRepository({ ...validBase(), binaryPath: validBinary, fs: fakeFs }))
        .toThrow(/Binary path must be canonical/);

      const errorFs = {
        ...fs,
        realpathSync: (p) => {
          if (p === validBinary) throw new Error('EACCES resolution error');
          return fs.realpathSync(p);
        }
      };
      expect(() => createResticRepository({ ...validBase(), binaryPath: validBinary, fs: errorFs }))
        .toThrow(/Binary path resolution failed/);
    });

    test('rejects binary owned by another UID', () => {
      const fakeFs = {
        ...fs,
        lstatSync: (p) => {
          const s = fs.lstatSync(p);
          if (p === validBinary) {
            return Object.assign(Object.create(s), { uid: 99999 });
          }
          return s;
        }
      };
      expect(() => createResticRepository({ ...validBase(), binaryPath: validBinary, fs: fakeFs }))
        .toThrow(/Binary owner UID .* does not match current process UID/);
    });

    test('rejects non-executable or group/world writable binary', () => {
      const notExec = path.join(tempRoot, 'bin-not-exec');
      fs.writeFileSync(notExec, FAKE_BIN_CONTENT, { mode: 0o600 });
      expect(() => createResticRepository({ ...validBase(), binaryPath: notExec }))
        .toThrow(/Binary is not executable/);

      const groupWritable = path.join(tempRoot, 'bin-group-writable');
      fs.writeFileSync(groupWritable, FAKE_BIN_CONTENT, { mode: 0o770 });
      fs.chmodSync(groupWritable, 0o770);
      expect(fs.statSync(groupWritable).mode & 0o022).toBe(0o020);
      expect(() => createResticRepository({ ...validBase(), binaryPath: groupWritable }))
        .toThrow(/Binary must not be group- or world-writable/);
    });

    test('rejects binary with zero or excessive size', () => {
      const zeroFile = path.join(tempRoot, 'bin-zero');
      fs.writeFileSync(zeroFile, '', { mode: 0o700 });
      expect(() => createResticRepository({ ...validBase(), binaryPath: zeroFile }))
        .toThrow(/Binary size \(0\) is outside allowed bounds/);

      const fakeFs = {
        ...fs,
        lstatSync: (p) => {
          const s = fs.lstatSync(p);
          if (p === validBinary) {
            return Object.assign(Object.create(s), { size: 200 * 1024 * 1024 });
          }
          return s;
        }
      };
      expect(() => createResticRepository({ ...validBase(), binaryPath: validBinary, fs: fakeFs }))
        .toThrow(/is outside allowed bounds/);
    });

    test('rejects binary with checksum mismatch', () => {
      const badDigest = path.join(tempRoot, 'bin-bad-digest');
      fs.writeFileSync(badDigest, '#!/bin/sh\necho "wrong digest"\n', { mode: 0o700 });
      expect(() => createResticRepository({ ...validBase(), binaryPath: badDigest }))
        .toThrow(/Binary SHA-256 .* does not match pinned restic 0.19.1 checksum/);
    });
  });

  describe('Password File Validation', () => {
    test('rejects missing, empty, or null-byte passwordFile', () => {
      expect(() => createResticRepository({ ...validBase(), passwordFile: '' })).toThrow(/Password file path must be a non-empty string/);
      expect(() => createResticRepository({ ...validBase(), passwordFile: null })).toThrow(/Password file path must be a non-empty string/);
      expect(() => createResticRepository({ ...validBase(), passwordFile: '   ' })).toThrow(/Password file path must be a non-empty string/);
      expect(() => createResticRepository({ ...validBase(), passwordFile: '/path\0with/null' })).toThrow(/Password file path contains null byte/);
    });

    test('rejects non-existent password file', () => {
      expect(() => createResticRepository({ ...validBase(), passwordFile: path.join(tempRoot, 'absent-pw') }))
        .toThrow(/Password file not found at/);
    });

    test('rejects symlink password file', () => {
      const link = path.join(tempRoot, 'pw-link');
      fs.symlinkSync(validPassword, link);
      expect(() => createResticRepository({ ...validBase(), passwordFile: link }))
        .toThrow(/Password file is a forbidden symlink/);
    });

    test('rejects password file that is a directory', () => {
      const dir = path.join(tempRoot, 'pw-dir');
      fs.mkdirSync(dir, { mode: 0o700 });
      expect(() => createResticRepository({ ...validBase(), passwordFile: dir }))
        .toThrow(/Password file is not a regular file/);
    });

    test('rejects password file with multiple hardlinks', () => {
      const hardlink = path.join(tempRoot, 'pw-hardlink');
      fs.linkSync(validPassword, hardlink);
      expect(() => createResticRepository({ ...validBase(), passwordFile: validPassword }))
        .toThrow(/Password file must be single-link/);
    });

    test('rejects password file with non-canonical path or resolution failure', () => {
      const fakeFs = {
        ...fs,
        realpathSync: (p) => {
          if (p === validPassword) return '/different/canonical/pw';
          return fs.realpathSync(p);
        }
      };
      expect(() => createResticRepository({ ...validBase(), passwordFile: validPassword, fs: fakeFs }))
        .toThrow(/Password file path must be canonical/);

      const errorFs = {
        ...fs,
        realpathSync: (p) => {
          if (p === validPassword) throw new Error('realpath error');
          return fs.realpathSync(p);
        }
      };
      expect(() => createResticRepository({ ...validBase(), passwordFile: validPassword, fs: errorFs }))
        .toThrow(/Password file path resolution failed/);
    });

    test('rejects password file owned by another UID', () => {
      const fakeFs = {
        ...fs,
        lstatSync: (p) => {
          const s = fs.lstatSync(p);
          if (p === validPassword) {
            return Object.assign(Object.create(s), { uid: 99999 });
          }
          return s;
        }
      };
      expect(() => createResticRepository({ ...validBase(), passwordFile: validPassword, fs: fakeFs }))
        .toThrow(/Password file owner UID .* does not match current process UID/);
    });

    test('rejects password file permissions other than 0600', () => {
      const pw644 = path.join(tempRoot, 'pw-644');
      fs.writeFileSync(pw644, 'pass\n', { mode: 0o644 });
      fs.chmodSync(pw644, 0o644);
      expect(() => createResticRepository({ ...validBase(), passwordFile: pw644 }))
        .toThrow(/Password file permissions must be 0600/);

      const pw700 = path.join(tempRoot, 'pw-700');
      fs.writeFileSync(pw700, 'pass\n', { mode: 0o700 });
      expect(() => createResticRepository({ ...validBase(), passwordFile: pw700 }))
        .toThrow(/Password file permissions must be 0600/);
    });

    test('rejects password file in insecure parent directory', () => {
      const insecureParent = path.join(tempRoot, 'insecure-parent');
      fs.mkdirSync(insecureParent, { mode: 0o777 });
      fs.chmodSync(insecureParent, 0o777);
      expect(fs.statSync(insecureParent).mode & 0o022).toBe(0o022);
      const pw = path.join(insecureParent, 'key.txt');
      fs.writeFileSync(pw, 'pass\n', { mode: 0o600 });
      expect(() => createResticRepository({ ...validBase(), passwordFile: pw }))
        .toThrow(/Password file parent directory has insecure writable permissions/);
    });
  });

  describe('Scratch Directory and Work Subdirectories Validation', () => {
    test('rejects missing, empty, or null-byte scratchDir', () => {
      expect(() => createResticRepository({ ...validBase(), scratchDir: '' })).toThrow(/Scratch directory path must be a non-empty string/);
      expect(() => createResticRepository({ ...validBase(), scratchDir: null })).toThrow(/Scratch directory path must be a non-empty string/);
      expect(() => createResticRepository({ ...validBase(), scratchDir: '   ' })).toThrow(/Scratch directory path must be a non-empty string/);
      expect(() => createResticRepository({ ...validBase(), scratchDir: '/path\0with/null' })).toThrow(/Scratch directory path contains null byte/);
    });

    test('rejects non-existent scratch directory', () => {
      expect(() => createResticRepository({ ...validBase(), scratchDir: path.join(tempRoot, 'absent-scratch') }))
        .toThrow(/Scratch directory not found at/);
    });

    test('rejects symlink scratch directory', () => {
      const link = path.join(tempRoot, 'scratch-link');
      fs.symlinkSync(validScratch, link);
      expect(() => createResticRepository({ ...validBase(), scratchDir: link }))
        .toThrow(/Scratch directory is a forbidden symlink/);
    });

    test('rejects scratch path that is a file', () => {
      const file = path.join(tempRoot, 'scratch-file');
      fs.writeFileSync(file, 'test', { mode: 0o600 });
      expect(() => createResticRepository({ ...validBase(), scratchDir: file }))
        .toThrow(/Scratch path is not a directory/);
    });

    test('rejects scratch directory with non-canonical path or resolution failure', () => {
      const fakeFs = {
        ...fs,
        realpathSync: (p) => {
          if (p === validScratch) return '/different/canonical/scratch';
          return fs.realpathSync(p);
        }
      };
      expect(() => createResticRepository({ ...validBase(), scratchDir: validScratch, fs: fakeFs }))
        .toThrow(/Scratch directory path must be canonical/);

      const errorFs = {
        ...fs,
        realpathSync: (p) => {
          if (p === validScratch) throw new Error('scratch realpath error');
          return fs.realpathSync(p);
        }
      };
      expect(() => createResticRepository({ ...validBase(), scratchDir: validScratch, fs: errorFs }))
        .toThrow(/Scratch directory path resolution failed/);
    });

    test('rejects scratch directory owned by another UID', () => {
      const fakeFs = {
        ...fs,
        lstatSync: (p) => {
          const s = fs.lstatSync(p);
          if (p === validScratch) {
            return Object.assign(Object.create(s), { uid: 99999 });
          }
          return s;
        }
      };
      expect(() => createResticRepository({ ...validBase(), scratchDir: validScratch, fs: fakeFs }))
        .toThrow(/Scratch directory owner UID .* does not match current process UID/);
    });

    test('rejects scratch directory permissions other than 0700', () => {
      const sc755 = path.join(tempRoot, 'scratch-755');
      fs.mkdirSync(sc755, { mode: 0o755 });
      fs.chmodSync(sc755, 0o755);
      expect(() => createResticRepository({ ...validBase(), scratchDir: sc755 }))
        .toThrow(/Scratch directory permissions must be 0700/);
    });

    test('rejects scratch directory with insecure parent directory', () => {
      const insecure = path.join(tempRoot, 'insecure-dir');
      fs.mkdirSync(insecure, { mode: 0o777 });
      fs.chmodSync(insecure, 0o777);
      expect(fs.statSync(insecure).mode & 0o022).toBe(0o022);
      const sc = path.join(insecure, 'sc');
      fs.mkdirSync(sc, { mode: 0o700 });
      expect(() => createResticRepository({ ...validBase(), scratchDir: sc }))
        .toThrow(/Scratch parent directory has insecure writable permissions/);
    });

    test('rejects pre-existing symlinks in scratch work subdirectories (cache, home, tmp)', () => {
      const foreign = path.join(tempRoot, 'foreign-private');
      fs.mkdirSync(foreign, { mode: 0o700 });

      const sc1 = path.join(tempRoot, 'sc-cache-symlink');
      fs.mkdirSync(sc1, { mode: 0o700 });
      fs.symlinkSync(foreign, path.join(sc1, 'cache'));
      expect(() => createResticRepository({ ...validBase(), scratchDir: sc1 }))
        .toThrow(/Scratch cache directory is a forbidden symlink/);

      const sc2 = path.join(tempRoot, 'sc-home-symlink');
      fs.mkdirSync(sc2, { mode: 0o700 });
      fs.symlinkSync(foreign, path.join(sc2, 'home'));
      expect(() => createResticRepository({ ...validBase(), scratchDir: sc2 }))
        .toThrow(/Scratch home directory is a forbidden symlink/);

      const sc3 = path.join(tempRoot, 'sc-tmp-symlink');
      fs.mkdirSync(sc3, { mode: 0o700 });
      fs.symlinkSync(foreign, path.join(sc3, 'tmp'));
      expect(() => createResticRepository({ ...validBase(), scratchDir: sc3 }))
        .toThrow(/Scratch tmp directory is a forbidden symlink/);
    });

    test('rejects pre-existing scratch subdirectories that are files, non-0700, or non-canonical', () => {
      const scFile = path.join(tempRoot, 'sc-file-sub');
      fs.mkdirSync(scFile, { mode: 0o700 });
      fs.writeFileSync(path.join(scFile, 'cache'), 'stray', { mode: 0o600 });
      expect(() => createResticRepository({ ...validBase(), scratchDir: scFile }))
        .toThrow(/Scratch cache path is not a directory/);

      const scMode = path.join(tempRoot, 'sc-mode-sub');
      fs.mkdirSync(scMode, { mode: 0o700 });
      fs.mkdirSync(path.join(scMode, 'cache'), { mode: 0o755 });
      fs.chmodSync(path.join(scMode, 'cache'), 0o755);
      expect(() => createResticRepository({ ...validBase(), scratchDir: scMode }))
        .toThrow(/Scratch cache directory permissions must be 0700/);

      const scOwner = path.join(tempRoot, 'sc-owner-sub');
      fs.mkdirSync(scOwner, { mode: 0o700 });
      fs.mkdirSync(path.join(scOwner, 'cache'), { mode: 0o700 });
      const fakeFsOwner = {
        ...fs,
        lstatSync: (p) => {
          const s = fs.lstatSync(p);
          if (p === path.join(scOwner, 'cache')) {
            return Object.assign(Object.create(s), { uid: 99999 });
          }
          return s;
        }
      };
      expect(() => createResticRepository({ ...validBase(), scratchDir: scOwner, fs: fakeFsOwner }))
        .toThrow(/Scratch cache owner UID .* does not match current process UID/);

      const fakeFsCanonical = {
        ...fs,
        realpathSync: (p) => {
          if (p === path.join(scMode, 'home')) return '/different/home';
          return fs.realpathSync(p);
        }
      };
      expect(() => createResticRepository({ ...validBase(), scratchDir: scMode, fs: fakeFsCanonical }))
        .toThrow(/Scratch home path must be canonical/);
    });

    test('planted symlink before child execution is caught and rejected before child spawns', async () => {
      let spawnAttempted = false;
      const mockSpawn = () => {
        spawnAttempted = true;
        return {
          stdout: { on: () => {} },
          stderr: { on: () => {} },
          on: () => {},
          kill: () => {}
        };
      };
      const repo = createResticRepository({
        binaryPath: validBinary,
        passwordFile: validPassword,
        scratchDir: validScratch,
        repositoryDir: validRepo,
        spawn: mockSpawn
      });

      const foreign = path.join(tempRoot, 'planted-foreign');
      fs.mkdirSync(foreign, { mode: 0o700 });
      const cachePath = path.join(validScratch, 'cache');
      fs.rmSync(cachePath, { recursive: true });
      fs.symlinkSync(foreign, cachePath);

      await expect(repo.initialize()).rejects.toThrow(/Scratch cache directory is a forbidden symlink/);
      expect(spawnAttempted).toBe(false);
    });
  });

  describe('Repository Directory Validation', () => {
    test('rejects missing, empty, or null-byte repositoryDir', () => {
      expect(() => createResticRepository({ ...validBase(), repositoryDir: '' })).toThrow(/Repository directory path must be a non-empty string/);
      expect(() => createResticRepository({ ...validBase(), repositoryDir: null })).toThrow(/Repository directory path must be a non-empty string/);
      expect(() => createResticRepository({ ...validBase(), repositoryDir: '   ' })).toThrow(/Repository directory path must be a non-empty string/);
      expect(() => createResticRepository({ ...validBase(), repositoryDir: '/path\0with/null' })).toThrow(/contains null byte/);
    });

    test('rejects network / URL / relative repository paths', () => {
      expect(() => createResticRepository({ ...validBase(), repositoryDir: 'sftp:user@host:/repo' })).toThrow(/Network or URL repository paths are forbidden/);
      expect(() => createResticRepository({ ...validBase(), repositoryDir: 'rest:http://localhost:8000/' })).toThrow(/Network or URL repository paths are forbidden/);
      expect(() => createResticRepository({ ...validBase(), repositoryDir: '//remote/share' })).toThrow(/Network or URL repository paths are forbidden/);
      expect(() => createResticRepository({ ...validBase(), repositoryDir: '\\\\remote\\share' })).toThrow(/Network or URL repository paths are forbidden/);
      expect(() => createResticRepository({ ...validBase(), repositoryDir: 'relative/path/repo' })).toThrow(/Repository path must be absolute/);
    });

    test('handles existing repository directory checks: symlink, not directory, owner mismatch, non-private, non-canonical, malformed config', () => {
      const existingDir = path.join(tempRoot, 'existing-repo');
      fs.mkdirSync(existingDir, { mode: 0o700 });

      const link = path.join(tempRoot, 'repo-link');
      fs.symlinkSync(existingDir, link);
      expect(() => createResticRepository({ ...validBase(), repositoryDir: link }))
        .toThrow(/Repository directory is a forbidden symlink/);

      const file = path.join(tempRoot, 'repo-file');
      fs.writeFileSync(file, 'data', { mode: 0o600 });
      expect(() => createResticRepository({ ...validBase(), repositoryDir: file }))
        .toThrow(/Repository path is not a directory/);

      fs.chmodSync(existingDir, 0o755);
      expect(() => createResticRepository({ ...validBase(), repositoryDir: existingDir }))
        .toThrow(/Repository directory permissions must be private/);
      fs.chmodSync(existingDir, 0o700);

      const fakeFsOwner = {
        ...fs,
        lstatSync: (p) => {
          const s = fs.lstatSync(p);
          if (p === existingDir) {
            return Object.assign(Object.create(s), { uid: 99999 });
          }
          return s;
        }
      };
      expect(() => createResticRepository({ ...validBase(), repositoryDir: existingDir, fs: fakeFsOwner }))
        .toThrow(/Repository owner UID .* does not match current process UID/);

      const fakeFsCanonical = {
        ...fs,
        realpathSync: (p) => {
          if (p === existingDir) return '/different/canonical/repo';
          return fs.realpathSync(p);
        }
      };
      expect(() => createResticRepository({ ...validBase(), repositoryDir: existingDir, fs: fakeFsCanonical }))
        .toThrow(/Repository path must be canonical/);

      fs.writeFileSync(path.join(existingDir, 'stray.txt'), 'hello', { mode: 0o600 });
      expect(() => createResticRepository({ ...validBase(), repositoryDir: existingDir }))
        .toThrow(/Repository directory must be empty or an existing restic repository/);

      fs.writeFileSync(path.join(existingDir, 'config'), '', { mode: 0o600 });
      expect(() => createResticRepository({ ...validBase(), repositoryDir: existingDir }))
        .toThrow(/Repository config file is invalid or malformed/);

      fs.rmSync(path.join(existingDir, 'config'));
      const dummyTarget = path.join(tempRoot, 'cfg-target');
      fs.writeFileSync(dummyTarget, 'dummy', { mode: 0o600 });
      fs.symlinkSync(dummyTarget, path.join(existingDir, 'config'));
      expect(() => createResticRepository({ ...validBase(), repositoryDir: existingDir }))
        .toThrow(/Repository config file is invalid or malformed/);

      fs.rmSync(path.join(existingDir, 'config'));
      fs.writeFileSync(path.join(existingDir, 'config'), 'restic-config-stub', { mode: 0o660 });
      fs.chmodSync(path.join(existingDir, 'config'), 0o660);
      expect(fs.statSync(path.join(existingDir, 'config')).mode & 0o022).toBe(0o020);
      expect(() => createResticRepository({ ...validBase(), repositoryDir: existingDir }))
        .toThrow(/Repository config must not be group\/world writable/);

      fs.chmodSync(path.join(existingDir, 'config'), 0o600);
      expect(createResticRepository({ ...validBase(), repositoryDir: existingDir })).toBeDefined();
    });

    test('handles non-existent repository: checks parent directory', () => {
      const nonExistentRepo = path.join(tempRoot, 'parent-missing', 'repo');
      expect(() => createResticRepository({ ...validBase(), repositoryDir: nonExistentRepo }))
        .toThrow(/Repository parent directory does not exist/);

      const parentFile = path.join(tempRoot, 'parent-is-file');
      fs.writeFileSync(parentFile, 'data', { mode: 0o600 });
      expect(() => createResticRepository({ ...validBase(), repositoryDir: path.join(parentFile, 'repo') }))
        .toThrow(/Repository parent is not a directory/);

      const parentSymlink = path.join(tempRoot, 'parent-symlink');
      const targetParent = path.join(tempRoot, 'real-parent');
      fs.mkdirSync(targetParent, { mode: 0o700 });
      fs.symlinkSync(targetParent, parentSymlink);
      expect(() => createResticRepository({ ...validBase(), repositoryDir: path.join(parentSymlink, 'repo') }))
        .toThrow(/Repository parent is a forbidden symlink/);

      const insecureParent = path.join(tempRoot, 'parent-insecure');
      fs.mkdirSync(insecureParent, { mode: 0o777 });
      fs.chmodSync(insecureParent, 0o777);
      expect(fs.statSync(insecureParent).mode & 0o022).toBe(0o022);
      expect(() => createResticRepository({ ...validBase(), repositoryDir: path.join(insecureParent, 'repo') }))
        .toThrow(/Repository parent directory has insecure writable permissions/);
    });
  });

  describe('Path Overlap Detection', () => {
    test('rejects overlap between repositoryDir and passwordFile', () => {
      const existingRepoDir = path.join(tempRoot, 'existing-repo-for-overlap');
      fs.mkdirSync(existingRepoDir, { mode: 0o700 });
      fs.writeFileSync(path.join(existingRepoDir, 'config'), 'restic-config\n', { mode: 0o600 });
      const pwInRepo = path.join(existingRepoDir, 'pw.txt');
      fs.writeFileSync(pwInRepo, 'pass\n', { mode: 0o600 });

      expect(() => createResticRepository({
        binaryPath: validBinary,
        repositoryDir: existingRepoDir,
        passwordFile: pwInRepo,
        scratchDir: validScratch
      })).toThrow(/overlaps with/);
    });

    test('rejects overlap between repositoryDir and scratchDir', () => {
      const repoInScratch = path.join(validScratch, 'nested-repo');
      expect(() => createResticRepository({
        binaryPath: validBinary,
        repositoryDir: repoInScratch,
        passwordFile: validPassword,
        scratchDir: validScratch
      })).toThrow(/overlaps with/);

      expect(() => createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validScratch,
        passwordFile: validPassword,
        scratchDir: validScratch
      })).toThrow(/overlaps with/);
    });

    test('rejects overlap between scratchDir and passwordFile', () => {
      const pwInScratch = path.join(validScratch, 'pass.txt');
      fs.writeFileSync(pwInScratch, 'pass\n', { mode: 0o600 });
      expect(() => createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: pwInScratch,
        scratchDir: validScratch
      })).toThrow(/overlaps with/);
    });

    test('covers root slash path check in isPathOverlap', () => {
      const fakeFs = {
        ...fs,
        lstatSync: (p) => {
          const s = fs.lstatSync(p);
          if (p === '/') {
            return Object.assign(Object.create(s), { uid: process.getuid(), mode: 0o700, isDirectory: () => true, isSymbolicLink: () => false });
          }
          return s;
        },
        readdirSync: () => [],
        realpathSync: (p) => p
      };
      expect(() => createResticRepository({
        binaryPath: validBinary,
        repositoryDir: '/',
        passwordFile: validPassword,
        scratchDir: validScratch,
        fs: fakeFs
      })).toThrow(/overlaps with/);
    });

    test('covers pathB root slash in isPathOverlap', () => {
      const fakeFs = {
        ...fs,
        lstatSync: (p) => {
          const s = fs.lstatSync(p);
          if (p === '/') {
            return Object.assign(Object.create(s), {
              uid: process.getuid(),
              mode: 0o700,
              isDirectory: () => true,
              isSymbolicLink: () => false
            });
          }
          return s;
        },
        realpathSync: (p) => p
      };
      expect(() => createResticRepository({
        binaryPath: validBinary,
        repositoryDir: validRepo,
        passwordFile: validPassword,
        scratchDir: '/',
        fs: fakeFs
      })).toThrow(/overlaps with/);
    });
  });
});
