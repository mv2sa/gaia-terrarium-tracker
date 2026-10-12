'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  cameraCredentialFile,
  cameraConfigFile,
  writeCameraLiveConfig,
  readCameraLiveConfig,
  deleteCameraLiveConfig,
  cameraLiveConfigExists,
  cameraCredentialError
} = require('../lib/camera-credentials');
const createTempDirCleanup = require('./temp-dir-cleanup');

const { trackTempDir, cleanupTempDirs } = createTempDirCleanup(fs, { restoreWritable: true });

afterAll(cleanupTempDirs);

describe('camera-credentials', () => {
  let authDir;

  beforeEach(() => {
    const root = trackTempDir(path.join(os.tmpdir(), 'camera-cred-test-'));
    authDir = path.join(root, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  });

  describe('cameraCredentialFile and validation', () => {
    test('returns the expected path for valid inputs', () => {
      const target = cameraCredentialFile(authDir, 'terra-1');
      expect(target).toBe(path.join(authDir, 'camera-credentials', 'terra-1.json'));
    });

    test('rejects missing or empty authDir', () => {
      expect(() => cameraCredentialFile('', 'terra-1')).toThrow(expect.objectContaining({
        code: 'CAMERA_CREDENTIAL_INVALID'
      }));
      expect(() => cameraCredentialFile(null, 'terra-1')).toThrow(expect.objectContaining({
        code: 'CAMERA_CREDENTIAL_INVALID'
      }));
    });

    test('rejects invalid terrarium ids', () => {
      const invalidIds = ['', ' ', 'terra/bad', '../escaped', '-starting-hyphen', '_starting_under', 'a'.repeat(65), 'emoji-🦎'];
      for (const id of invalidIds) {
        expect(() => cameraCredentialFile(authDir, id)).toThrow(expect.objectContaining({
          code: 'CAMERA_CREDENTIAL_INVALID'
        }));
      }
    });

    test('cameraCredentialError attaches code and cause', () => {
      const cause = new Error('root cause');
      const err = cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Insecure', cause);
      expect(err.code).toBe('CAMERA_CREDENTIAL_STORAGE_INSECURE');
      expect(err.cause).toBe(cause);
      expect(err.message).toBe('Insecure');
    });
  });

  describe('writeCameraLiveConfig', () => {
    test('writes credential with 0600 mode and creates directory with 0700 mode', () => {
      const result = writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 'enclosure-1',
        username: 'admin',
        password: 'super-secret-password-123'
      });

      expect(result).toMatchObject({
        terrariumId: 'enclosure-1',
        path: path.join(authDir, 'camera-credentials', 'enclosure-1.json')
      });

      const dirStat = fs.lstatSync(path.join(authDir, 'camera-credentials'));
      expect(dirStat.mode & 0o777).toBe(0o700);

      const fileStat = fs.lstatSync(result.path);
      expect(fileStat.mode & 0o777).toBe(0o600);
      expect(fileStat.isFile()).toBe(true);

      const parsed = JSON.parse(fs.readFileSync(result.path, 'utf8'));
      expect(parsed).toMatchObject({
        username: 'admin',
        password: 'super-secret-password-123',
        snapshotQuality: '720p'
      });
      expect(result.config.snapshotQuality).toBe('720p');
    });

    test('writes, round-trips, and defaults snapshotQuality (720p/1080p/4k) and rejects invalid values', () => {
      for (const emptyVal of [undefined, null, '']) {
        const res = writeCameraLiveConfig({ host: '192.168.1.50', authDir, terrariumId: 't-def', username: 'u', password: 'p', snapshotQuality: emptyVal });
        expect(res.config.snapshotQuality).toBe('720p');
      }
      for (const quality of ['720p', '1080p', '4k']) {
        const res = writeCameraLiveConfig({ host: '192.168.1.50', authDir, terrariumId: `t-${quality}`, username: 'u', password: 'p', snapshotQuality: quality });
        expect(res.config.snapshotQuality).toBe(quality);
        expect(readCameraLiveConfig({ authDir, terrariumId: `t-${quality}` }).snapshotQuality).toBe(quality);
      }
      for (const invalid of ['480p', '1440p', '8k', 'HD', 'invalid', 1080, {}]) {
        expect(() => writeCameraLiveConfig({ host: '192.168.1.50', authDir, terrariumId: 't-bad', username: 'u', password: 'p', snapshotQuality: invalid }))
          .toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_INVALID' }));
      }
    });

    test('rejects invalid username or password without leaking secret', () => {
      const secret = 'super-sensitive-token-xyz';
      expect(() => writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: '',
        password: secret
      })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_INVALID' }));

      expect(() => writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'admin',
        password: ''
      })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_INVALID' }));

      expect(() => writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'admin',
        password: 'a'.repeat(257)
      })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_INVALID' }));

      try {
        writeCameraLiveConfig({
        host: '192.168.1.50',
          authDir,
          terrariumId: 't1',
          username: 'admin',
          password: `pass\x00word-${secret}`
        });
        throw new Error('Should have thrown');
      } catch (err) {
        expect(err.code).toBe('CAMERA_CREDENTIAL_INVALID');
        expect(err.message).not.toContain(secret);
      }
    });

    test('rejects unsafe credential directory (symlink or regular file)', () => {
      const targetDir = path.join(authDir, 'camera-credentials');
      fs.writeFileSync(targetDir, 'not a dir');

      expect(() => writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'user',
        password: 'pwd'
      })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' }));
    });

    test('writeCameraLiveConfig rejects when camera-credentials is a symlinked directory', () => {
      const realDir = trackTempDir(path.join(os.tmpdir(), 'real-creds-dir-'));
      fs.chmodSync(realDir, 0o700);
      const linkPath = path.join(authDir, 'camera-credentials');
      fs.symlinkSync(realDir, linkPath);

      expect(() => writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'user',
        password: 'password'
      })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' }));
    });

    test('propagates directory inspection error when lstat fails unexpectedly', () => {
      const deniedFs = {
        ...fs,
        lstatSync: () => {
          const err = new Error('EACCES');
          err.code = 'EACCES';
          throw err;
        }
      };

      expect(() => writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'user',
        password: 'pwd',
        fs: deniedFs
      })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' }));
    });

    test('atomically replaces existing credential without error when writing for the same terrarium', () => {
      // Write credential A
      const resA = writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'user-a',
        password: 'password-a'
      });
      expect(readCameraLiveConfig({ authDir, terrariumId: 't1' })).toMatchObject({
        username: 'user-a',
        password: 'password-a'
      });

      // Write credential B for the same terrarium
      const resB = writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'user-b',
        password: 'password-b'
      });
      expect(resB.path).toBe(resA.path);

      // readCameraLiveConfig returns B
      const current = readCameraLiveConfig({ authDir, terrariumId: 't1' });
      expect(current).toMatchObject({
        username: 'user-b',
        password: 'password-b'
      });

      // File mode is 0600 and directory mode is 0700
      const fileStat = fs.lstatSync(resB.path);
      expect(fileStat.mode & 0o777).toBe(0o600);
      expect(fileStat.isFile()).toBe(true);

      const dirStat = fs.lstatSync(path.join(authDir, 'camera-credentials'));
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(dirStat.isDirectory()).toBe(true);
    });

    test('rejects replacing when existing target is a symlink or unsafe', () => {
      const dir = path.join(authDir, 'camera-credentials');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const outside = path.join(authDir, 'outside.json');
      fs.writeFileSync(outside, '{}', { mode: 0o600 });
      fs.symlinkSync(outside, path.join(dir, 'symlink-target.json'));

      expect(() => writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 'symlink-target',
        username: 'u',
        password: 'p'
      })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' }));
    });

    test('propagates unexpected error during target file inspection before replace', () => {
      const dir = path.join(authDir, 'camera-credentials');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const target = path.join(dir, 't1.json');
      fs.writeFileSync(target, '{}', { mode: 0o600 });

      const lstatErrorFs = {
        ...fs,
        lstatSync: file => {
          if (String(file).endsWith('t1.json')) {
            const err = new Error('EIO');
            err.code = 'EIO';
            throw err;
          }
          return fs.lstatSync(file);
        }
      };

      expect(() => writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'u',
        password: 'p',
        fs: lstatErrorFs
      })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' }));
    });

    test('cleans up temp file if temp file inspection or rename fails', () => {
      let tempCreated = null;
      const failingRenameFs = {
        ...fs,
        writeFileSync: (f, ...args) => {
          if (String(f).includes('.tmp')) tempCreated = f;
          return fs.writeFileSync(f, ...args);
        },
        renameSync: () => {
          const err = new Error('EIO rename');
          err.code = 'EIO';
          throw err;
        }
      };

      expect(() => writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'u',
        password: 'p',
        fs: failingRenameFs
      })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' }));

      if (tempCreated) {
        expect(fs.existsSync(tempCreated)).toBe(false);
      }
    });

    test('fails if temp file is inspected as unsafe', () => {
      const unsafeTempFs = {
        ...fs,
        lstatSync: target => {
          const stat = fs.lstatSync(target);
          if (String(target).includes('.tmp')) {
            return { ...stat, isSymbolicLink: () => true, isFile: () => true };
          }
          return stat;
        }
      };

      expect(() => writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'u',
        password: 'p',
        fs: unsafeTempFs
      })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' }));
    });

    test('handles writeFileSync failure when writing temp file', () => {
      const failingWriteFs = {
        ...fs,
        writeFileSync: () => {
          const err = new Error('EIO write');
          err.code = 'EIO';
          throw err;
        }
      };

      expect(() => writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'u',
        password: 'p',
        fs: failingWriteFs
      })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' }));
    });

    test('removes temp file when writeFileSync throws after creating the file', () => {
      let createdTemp = null;
      const throwAfterCreateFs = {
        ...fs,
        writeFileSync: (filePath, data, options) => {
          if (String(filePath).includes('.tmp')) {
            createdTemp = filePath;
            fs.writeFileSync(filePath, data, options);
            const err = new Error('ENOSPC: no space left on device');
            err.code = 'ENOSPC';
            throw err;
          }
          return fs.writeFileSync(filePath, data, options);
        }
      };

      expect(() => writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'u',
        password: 'p',
        fs: throwAfterCreateFs
      })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' }));

      expect(createdTemp).toBeDefined();
      expect(fs.existsSync(createdTemp)).toBe(false);
      const credsDir = path.join(authDir, 'camera-credentials');
      const files = fs.readdirSync(credsDir);
      expect(files.filter(f => f.includes('.tmp'))).toHaveLength(0);
    });

    test('fails if target file is inspected as unsafe after write', () => {
      const unsafeFs = {
        ...fs,
        lstatSync: target => {
          const stat = fs.lstatSync(target);
          if (String(target).endsWith('.json')) {
            return { ...stat, isSymbolicLink: () => true, isFile: () => true };
          }
          return stat;
        }
      };

      expect(() => writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'user',
        password: 'pwd',
        fs: unsafeFs
      })).toThrow(expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' }));
    });
  });

  describe('readCameraLiveConfig', () => {
    test('returns null when credential file or directory is missing', () => {
      expect(readCameraLiveConfig({ authDir, terrariumId: 'non-existent' })).toBeNull();

      const emptyAuth = trackTempDir(path.join(os.tmpdir(), 'empty-auth-'));
      expect(readCameraLiveConfig({ authDir: emptyAuth, terrariumId: 't1' })).toBeNull();
    });

    test('reads valid stored credential round-trip', () => {
      writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'cam-user',
        password: 'cam-password-999'
      });

      const cred = readCameraLiveConfig({ authDir, terrariumId: 't1' });
      expect(cred).toMatchObject({
        username: 'cam-user',
        password: 'cam-password-999'
      });
    });

    test('rejects unsafe directory (wrong mode or not a directory)', () => {
      writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'user',
        password: 'pwd'
      });

      const dir = path.join(authDir, 'camera-credentials');
      fs.chmodSync(dir, 0o755);

      expect(() => readCameraLiveConfig({ authDir, terrariumId: 't1' })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );

      fs.chmodSync(dir, 0o700);
      const unsafeDirFs = {
        ...fs,
        fstatSync: () => ({ isDirectory: () => false, mode: 0o700 })
      };
      expect(() => readCameraLiveConfig({ authDir, terrariumId: 't1', fs: unsafeDirFs })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );
    });

    test('rejects unsafe secret file (wrong mode or not a regular file)', () => {
      writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'user',
        password: 'pwd'
      });

      const file = path.join(authDir, 'camera-credentials', 't1.json');
      fs.chmodSync(file, 0o644);

      expect(() => readCameraLiveConfig({ authDir, terrariumId: 't1' })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );
    });

    test('rejects oversized or empty credential file', () => {
      const dir = path.join(authDir, 'camera-credentials');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

      fs.writeFileSync(path.join(dir, 'empty.json'), '', { mode: 0o600 });
      expect(() => readCameraLiveConfig({ authDir, terrariumId: 'empty' })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );

      fs.writeFileSync(path.join(dir, 'huge.json'), 'x'.repeat(8193), { mode: 0o600 });
      expect(() => readCameraLiveConfig({ authDir, terrariumId: 'huge' })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );
    });

    test('rejects malformed JSON or invalid schema inside credential file', () => {
      const dir = path.join(authDir, 'camera-credentials');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

      fs.writeFileSync(path.join(dir, 'bad-json.json'), '{ not valid json', { mode: 0o600 });
      expect(() => readCameraLiveConfig({ authDir, terrariumId: 'bad-json' })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );

      fs.writeFileSync(path.join(dir, 'bad-shape.json'), JSON.stringify(['array']), { mode: 0o600 });
      expect(() => readCameraLiveConfig({ authDir, terrariumId: 'bad-shape' })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );

      fs.writeFileSync(path.join(dir, 'missing-fields.json'), JSON.stringify({ username: 'user' }), { mode: 0o600 });
      expect(() => readCameraLiveConfig({ authDir, terrariumId: 'missing-fields' })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );
    });

    test('defaults snapshotQuality to 720p for legacy files without snapshotQuality or invalid quality', () => {
      const dir = path.join(authDir, 'camera-credentials');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

      // Legacy file without snapshotQuality
      fs.writeFileSync(path.join(dir, 'legacy.json'), JSON.stringify({
        host: '192.168.1.50',
        port: 443,
        channel: 0,
        username: 'admin',
        password: 'pwd'
      }), { mode: 0o600 });

      const readLegacy = readCameraLiveConfig({ authDir, terrariumId: 'legacy' });
      expect(readLegacy.snapshotQuality).toBe('720p');
      expect(readLegacy.configured).toBe(true);

      // File with unknown/corrupted snapshotQuality
      fs.writeFileSync(path.join(dir, 'corrupt-q.json'), JSON.stringify({
        host: '192.168.1.50',
        port: 443,
        channel: 0,
        username: 'admin',
        password: 'pwd',
        snapshotQuality: 'corrupted-quality-value'
      }), { mode: 0o600 });

      const readCorrupt = readCameraLiveConfig({ authDir, terrariumId: 'corrupt-q' });
      expect(readCorrupt.snapshotQuality).toBe('720p');
    });

    test('rejects symlinks in credentials path', () => {
      const dir = path.join(authDir, 'camera-credentials');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const target = path.join(dir, 'target.json');
      fs.writeFileSync(target, JSON.stringify({ username: 'u', password: 'p' }), { mode: 0o600 });
      fs.symlinkSync(target, path.join(dir, 'symlink.json'));

      expect(() => readCameraLiveConfig({ authDir, terrariumId: 'symlink' })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );
    });

    test('handles file descriptor close failures and read errors', () => {
      writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'user',
        password: 'pwd'
      });

      let closes = 0;
      const closeFailureFs = {
        ...fs,
        closeSync: fd => {
          closes += 1;
          if (closes === 1) throw new Error('close failed');
          return fs.closeSync(fd);
        }
      };

      expect(() => readCameraLiveConfig({ authDir, terrariumId: 't1', fs: closeFailureFs })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );

      let dirCloses = 0;
      const dirCloseFailureFs = {
        ...fs,
        closeSync: fd => {
          dirCloses += 1;
          if (dirCloses === 2) throw new Error('dir close failed');
          return fs.closeSync(fd);
        }
      };

      expect(() => readCameraLiveConfig({ authDir, terrariumId: 't1', fs: dirCloseFailureFs })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );

      const readErrFs = {
        ...fs,
        readFileSync: () => {
          const err = new Error('EIO');
          err.code = 'EIO';
          throw err;
        }
      };

      expect(() => readCameraLiveConfig({ authDir, terrariumId: 't1', fs: readErrFs })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );

      // Both descriptor closes fail
      const bothCloseFailFs = {
        ...fs,
        closeSync: () => {
          throw new Error('both close failed');
        }
      };
      expect(() => readCameraLiveConfig({ authDir, terrariumId: 't1', fs: bothCloseFailFs })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );

      // Preserves original read error when close also fails (content is undefined)
      let opened = 0;
      const readAndCloseFailFs = {
        ...fs,
        openSync: (target, ...args) => {
          opened += 1;
          return fs.openSync(target, ...args);
        },
        readFileSync: () => {
          const err = new Error('read denied');
          err.code = 'EIO';
          throw err;
        },
        closeSync: fd => {
          if (opened > 0) throw new Error(`close denied ${fd}`);
          return fs.closeSync(fd);
        }
      };
      expect(() => readCameraLiveConfig({ authDir, terrariumId: 't1', fs: readAndCloseFailFs })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE', cause: expect.objectContaining({ code: 'EIO' }) })
      );
    });
  });

  describe('deleteCameraLiveConfig', () => {
    test('removes file and reports deleted: true', () => {
      writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'u',
        password: 'p'
      });

      expect(deleteCameraLiveConfig({ authDir, terrariumId: 't1' })).toEqual({
        terrariumId: 't1',
        deleted: true
      });

      expect(readCameraLiveConfig({ authDir, terrariumId: 't1' })).toBeNull();
    });

    test('reports deleted: false when file is already absent', () => {
      expect(deleteCameraLiveConfig({ authDir, terrariumId: 't1' })).toEqual({
        terrariumId: 't1',
        deleted: false
      });
    });

    test('reports deleted: false on concurrent unlink race', () => {
      writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'u',
        password: 'p'
      });

      const racedFs = {
        ...fs,
        unlinkSync: file => {
          fs.unlinkSync(file);
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        }
      };

      expect(deleteCameraLiveConfig({ authDir, terrariumId: 't1', fs: racedFs })).toEqual({
        terrariumId: 't1',
        deleted: false
      });
    });

    test('rejects symlink or non-file deletion target', () => {
      const dir = path.join(authDir, 'camera-credentials');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const target = path.join(dir, 'real.json');
      fs.writeFileSync(target, 'x', { mode: 0o600 });
      fs.symlinkSync(target, path.join(dir, 'link.json'));

      expect(() => deleteCameraLiveConfig({ authDir, terrariumId: 'link' })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );
    });

    test('propagates lstat or unlink unexpected failures', () => {
      writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'u',
        password: 'p'
      });

      const lstatFailFs = {
        ...fs,
        lstatSync: () => {
          const err = new Error('EIO');
          err.code = 'EIO';
          throw err;
        }
      };
      expect(() => deleteCameraLiveConfig({ authDir, terrariumId: 't1', fs: lstatFailFs })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );

      const unlinkFailFs = {
        ...fs,
        unlinkSync: () => {
          const err = new Error('EIO');
          err.code = 'EIO';
          throw err;
        }
      };
      expect(() => deleteCameraLiveConfig({ authDir, terrariumId: 't1', fs: unlinkFailFs })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );
    });
  });

  describe('cameraLiveConfigExists', () => {
    test('reports existence accurately', () => {
      expect(cameraLiveConfigExists({ authDir, terrariumId: 't1' })).toBe(false);

      writeCameraLiveConfig({
        host: '192.168.1.50',
        authDir,
        terrariumId: 't1',
        username: 'u',
        password: 'p'
      });

      expect(cameraLiveConfigExists({ authDir, terrariumId: 't1' })).toBe(true);
    });

    test('rejects unsafe file when checking existence', () => {
      const dir = path.join(authDir, 'camera-credentials');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, 'bad-mode.json');
      fs.writeFileSync(file, '{}', { mode: 0o644 });

      expect(() => cameraLiveConfigExists({ authDir, terrariumId: 'bad-mode' })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );
    });

    test('propagates unexpected lstat error during existence check', () => {
      const errFs = {
        ...fs,
        lstatSync: () => {
          const err = new Error('EACCES');
          err.code = 'EACCES';
          throw err;
        }
      };
      expect(() => cameraLiveConfigExists({ authDir, terrariumId: 't1', fs: errFs })).toThrow(
        expect.objectContaining({ code: 'CAMERA_CREDENTIAL_STORAGE_INSECURE' })
      );
    });
  });
});
