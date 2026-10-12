'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createDlaSchema, DLA_APPLICATION_ID, DLA_USER_VERSION } = require('../lib/sensor-authority-dla/schema');
const { openDla } = require('../lib/sensor-authority-dla/open');

describe('openDla interface', () => {
  let tmpDir;
  let validDbPath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dla-open-test-'));
    fs.chmodSync(tmpDir, 0o700);
    validDbPath = path.join(tmpDir, 'target.sqlite');

    const db = new Database(validDbPath);
    createDlaSchema(db);
    db.close();
    fs.chmodSync(validDbPath, 0o600);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('argument validation', () => {
    test('a caller-created recovery lease without a binding cannot bypass file checks', () => {
      const constructor = jest.fn();
      expect(() => openDla({ dbPath: validDbPath, Database: constructor, recoveryLease: {} }))
        .toThrow(/lease is invalid or expired/);
      expect(constructor).not.toHaveBeenCalled();
    });
    test('rejects missing or non-function Database constructor', () => {
      expect(() => openDla({ dbPath: validDbPath, Database: null }))
        .toThrow(/Database constructor must be provided/);
      expect(() => openDla({ dbPath: validDbPath, Database: 'invalid' }))
        .toThrow(/Database constructor must be provided/);
    });

    test('rejects missing, empty, or non-string dbPath', () => {
      expect(() => openDla({ dbPath: null, Database }))
        .toThrow(/A valid file path must be provided/);
      expect(() => openDla({ dbPath: '', Database }))
        .toThrow(/A valid file path must be provided/);
      expect(() => openDla({ dbPath: 123, Database }))
        .toThrow(/A valid file path must be provided/);
    });

    test('rejects non-absolute dbPath', () => {
      expect(() => openDla({ dbPath: 'relative/target.sqlite', Database }))
        .toThrow(/dbPath must be an absolute path/);
    });

    test('rejects un-normalized dbPath containing dot segments', () => {
      const unnormalized = `${tmpDir}/subdir/../target.sqlite`;
      expect(() => openDla({ dbPath: unnormalized, Database }))
        .toThrow(/dbPath must be a normalized path/);
    });
  });

  describe('directory security guards', () => {
    test('rejects if directory is inaccessible', () => {
      const mockFs = {
        ...fs,
        lstatSync: (p) => {
          if (p === tmpDir) {
            const err = new Error('EACCES');
            err.code = 'EACCES';
            throw err;
          }
          return fs.lstatSync(p);
        }
      };
      expect(() => openDla({ dbPath: validDbPath, Database, fs: mockFs }))
        .toThrow('EACCES');
    });

    test('rejects if directory is not a directory', () => {
      const notDir = path.join(tmpDir, 'not-a-dir');
      fs.writeFileSync(notDir, 'dummy');
      fs.chmodSync(notDir, 0o600);
      const subFile = path.join(notDir, 'target.sqlite');
      expect(() => openDla({ dbPath: subFile, Database }))
        .toThrow(/Directory must be a real directory/);
    });

    test('rejects if directory is a symbolic link', () => {
      const linkDir = path.join(tmpDir, 'link-dir');
      fs.symlinkSync(tmpDir, linkDir);
      const linkDbPath = path.join(linkDir, 'target.sqlite');
      expect(() => openDla({ dbPath: linkDbPath, Database }))
        .toThrow(/Directory must be a real directory, not a symlink/);
    });

    test('rejects if directory permissions are not exact 0700', () => {
      fs.chmodSync(tmpDir, 0o755);
      expect(() => openDla({ dbPath: validDbPath, Database }))
        .toThrow(/Directory must have private 0700 permissions/);
      fs.chmodSync(tmpDir, 0o700);
    });

    test('rejects if directory is owned by another user', () => {
      const mockFs = {
        ...fs,
        lstatSync: (p) => {
          const s = fs.lstatSync(p);
          if (p === tmpDir) {
            return {
              ...s,
              isDirectory: () => true,
              isSymbolicLink: () => false,
              mode: s.mode,
              uid: (process.getuid?.() ?? 1000) + 1
            };
          }
          return s;
        }
      };
      expect(() => openDla({ dbPath: validDbPath, Database, fs: mockFs }))
        .toThrow(/Directory must be owned by current user/);
    });
  });

  describe('file security guards', () => {
    test('a caller-forged lease cannot authorize an ordinary hardlinked DLA open', () => {
      const linkedPath = path.join(tmpDir, 'recovery-alias.sqlite');
      fs.linkSync(validDbPath, linkedPath);
      const DatabaseSpy = jest.fn(() => { throw new Error('database constructor must not run'); });
      expect(() => openDla({
        dbPath: validDbPath,
        Database: DatabaseSpy,
        fs,
        recoveryLease: Object.freeze({}),
        recoveryBinding: {
          recoveryId: 'a'.repeat(32), jobId: '11111111-2222-4333-8444-555566667777',
          archiveSha256: 'b'.repeat(64), allocationToken: 'lease-token'
        }
      })).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
      expect(DatabaseSpy).not.toHaveBeenCalled();
      fs.unlinkSync(linkedPath);
    });

    test('rejects if target file is inaccessible', () => {
      const mockFs = {
        ...fs,
        lstatSync: (p) => {
          if (p === validDbPath) {
            const err = new Error('ENOENT');
            err.code = 'ENOENT';
            throw err;
          }
          return fs.lstatSync(p);
        }
      };
      expect(() => openDla({ dbPath: validDbPath, Database, fs: mockFs }))
        .toThrow('ENOENT');
    });

    test('rejects if target file is a directory', () => {
      const dirAsFile = path.join(tmpDir, 'dir-as-file');
      fs.mkdirSync(dirAsFile, { mode: 0o700 });
      expect(() => openDla({ dbPath: dirAsFile, Database }))
        .toThrow(/Target must be a regular file/);
    });

    test('rejects if target file is a symbolic link', () => {
      const symlinkDb = path.join(tmpDir, 'symlink.sqlite');
      fs.symlinkSync(validDbPath, symlinkDb);
      expect(() => openDla({ dbPath: symlinkDb, Database }))
        .toThrow(/Target must be a regular file, not a symlink/);
    });

    test('rejects if target file has hardlinks (nlink > 1)', () => {
      const hardlinkDb = path.join(tmpDir, 'hardlink.sqlite');
      fs.linkSync(validDbPath, hardlinkDb);
      expect(() => openDla({ dbPath: validDbPath, Database }))
        .toThrow(/File must have link count 1/);
      fs.unlinkSync(hardlinkDb);
    });

    test('rejects if target file permissions are not exact 0600', () => {
      fs.chmodSync(validDbPath, 0o644);
      expect(() => openDla({ dbPath: validDbPath, Database }))
        .toThrow(/File must have private 0600 permissions/);
      fs.chmodSync(validDbPath, 0o600);
    });

    test('rejects if target file is owned by another user', () => {
      const mockFs = {
        ...fs,
        lstatSync: (p) => {
          const s = fs.lstatSync(p);
          if (p === validDbPath) {
            return {
              ...s,
              isFile: () => true,
              isSymbolicLink: () => false,
              nlink: 1,
              mode: s.mode,
              uid: (process.getuid?.() ?? 1000) + 1
            };
          }
          return s;
        }
      };
      expect(() => openDla({ dbPath: validDbPath, Database, fs: mockFs }))
        .toThrow(/File must be owned by current user/);
    });

    test('rejects if realpath does not match canonical dbPath', () => {
      const mockFs = {
        ...fs,
        realpathSync: (p) => {
          if (p === validDbPath) return '/other/canonical/path.sqlite';
          return fs.realpathSync(p);
        }
      };
      expect(() => openDla({ dbPath: validDbPath, Database, fs: mockFs }))
        .toThrow(/Path must be canonical without symlinks/);
    });

    test('rejects if file identity changed during open (postStat mismatch)', () => {
      const mockFs = {
        ...fs,
        statSync: (p) => {
          const s = fs.statSync(p);
          return {
            ...s,
            ino: s.ino + 9999
          };
        }
      };
      expect(() => openDla({ dbPath: validDbPath, Database, fs: mockFs }))
        .toThrow(/File identity changed during open/);
    });
  });

  describe('schema and application isolation', () => {
    test('rejects V10 file (application_id 0 and user_version 10)', () => {
      const v10Path = path.join(tmpDir, 'v10.sqlite');
      const v10Db = new Database(v10Path);
      v10Db.pragma('application_id = 0');
      v10Db.pragma('user_version = 10');
      v10Db.close();
      fs.chmodSync(v10Path, 0o600);

      expect(() => openDla({ dbPath: v10Path, Database }))
        .toThrow(new RegExp(`Invalid DLA application_id: expected ${DLA_APPLICATION_ID}, got 0`));
    });

    test('rejects file with foreign application_id', () => {
      const foreignAppPath = path.join(tmpDir, 'foreign-app.sqlite');
      const foreignDb = new Database(foreignAppPath);
      foreignDb.pragma('application_id = 999999');
      foreignDb.pragma(`user_version = ${DLA_USER_VERSION}`);
      foreignDb.close();
      fs.chmodSync(foreignAppPath, 0o600);

      expect(() => openDla({ dbPath: foreignAppPath, Database }))
        .toThrow(/Invalid DLA application_id/);
    });

    test('rejects file with foreign user_version', () => {
      const foreignVerPath = path.join(tmpDir, 'foreign-ver.sqlite');
      const foreignDb = new Database(foreignVerPath);
      foreignDb.pragma(`application_id = ${DLA_APPLICATION_ID}`);
      foreignDb.pragma('user_version = 42');
      foreignDb.close();
      fs.chmodSync(foreignVerPath, 0o600);

      expect(() => openDla({ dbPath: foreignVerPath, Database }))
        .toThrow(/Invalid DLA user_version: expected 1, got 42/);
    });

    test('rejects database with missing DLA objects or schema corruption', () => {
      const corruptPath = path.join(tmpDir, 'corrupt-schema.sqlite');
      const cDb = new Database(corruptPath);
      cDb.pragma(`application_id = ${DLA_APPLICATION_ID}`);
      cDb.pragma(`user_version = ${DLA_USER_VERSION}`);
      cDb.exec('CREATE TABLE dummy(x INT)');
      cDb.close();
      fs.chmodSync(corruptPath, 0o600);

      expect(() => openDla({ dbPath: corruptPath, Database }))
        .toThrow(/DLA database missing expected object/);
    });

    test('swallows secondary error if db.close() throws during cleanup', () => {
      const badPath = path.join(tmpDir, 'close-throws.sqlite');
      const bDb = new Database(badPath);
      bDb.pragma('application_id = 0');
      bDb.close();
      fs.chmodSync(badPath, 0o600);

      class BadDatabase extends Database {
        close() {
          throw new Error('close failed');
        }
      }

      expect(() => openDla({ dbPath: badPath, Database: BadDatabase }))
        .toThrow(/Invalid DLA application_id/);
    });
  });

  describe('valid DLA database and readonly enforcement', () => {
    test('opens valid DLA database and enforces readonly + query_only handle with no write capability', () => {
      const handle = openDla({ dbPath: validDbPath, Database });
      expect(handle).toBeDefined();
      expect(handle.readonly).toBe(true);
      expect(handle.pragma('query_only', { simple: true })).toBe(1);

      // Read operation succeeds
      const count = handle.prepare('SELECT COUNT(*) AS c FROM sensor_events').safeIntegers(true).get();
      expect(count.c).toBe(0n);

      // Attempting any write operation throws
      expect(() => handle.prepare('CREATE TABLE write_test (x INT)').run())
        .toThrow(/attempt to write a readonly database/);

      expect(() => handle.prepare('INSERT INTO sensor_events (producer_id) VALUES (?)').run('test'))
        .toThrow(/attempt to write a readonly database/);

      expect(() => handle.exec('DROP TABLE sensor_events'))
        .toThrow(/attempt to write a readonly database/);

      handle.close();
    });
  });
});
