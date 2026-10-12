'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createResidentCareStorage,
  readCareFile,
  LEDGER_READ_LIMIT,
  LEDGER_APPEND_LIMIT,
  PREFERENCE_LIMIT
} = require('../lib/resident-care-storage');

describe('resident-care-storage', () => {
  const roots = [];
  afterEach(() => {
    jest.restoreAllMocks();
    for (const r of roots.splice(0)) {
      try { fs.rmSync(r, { recursive: true, force: true }); } catch (_) {}
    }
  });

  function makeTmp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'care-storage-'));
    roots.push(dir);
    return dir;
  }

  describe('readCareFile', () => {
    test('reads valid file completely within limit and handles defaults', () => {
      const root = makeTmp();
      const file = path.join(root, 'test.jsonl');
      fs.writeFileSync(file, 'line 1\nline 2\n');
      const bytes = readCareFile(fs, file, 1024, 'TEST');
      expect(bytes.toString('utf8')).toBe('line 1\nline 2\n');

      // Test with default limit and default prefix
      const defaultBytes = readCareFile(fs, file);
      expect(defaultBytes.toString('utf8')).toBe('line 1\nline 2\n');
    });

    test('throws ENOENT when file is absent', () => {
      const root = makeTmp();
      const absentFile = path.join(root, 'care', 'absent.jsonl');
      expect(() => readCareFile(fs, absentFile, 1024, 'TEST')).toThrow(
        expect.objectContaining({ code: 'ENOENT' })
      );
    });

    test('rejects file larger than limit', () => {
      const root = makeTmp();
      const file = path.join(root, 'large.jsonl');
      fs.writeFileSync(file, 'a'.repeat(200));
      expect(() => readCareFile(fs, file, 100, 'TEST')).toThrow('TEST_READ_LIMIT');
    });

    test('rejects non-file or multi-link or unsafe stat', () => {
      const root = makeTmp();
      const dir = path.join(root, 'subdir');
      fs.mkdirSync(dir);
      expect(() => readCareFile(fs, dir, 1024, 'TEST')).toThrow('TEST_PATH_UNSAFE');

      const file = path.join(root, 'multi.txt');
      fs.writeFileSync(file, 'data');
      const hardlink = path.join(root, 'multi-link.txt');
      try {
        fs.linkSync(file, hardlink);
        expect(() => readCareFile(fs, file, 1024, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      } catch (e) {
        if (e.code !== 'EPERM') throw e;
      }
    });

    test('rejects file that shrank or changed during read', () => {
      const root = makeTmp();
      const file = path.join(root, 'shrink.txt');
      fs.writeFileSync(file, 'sample data');
      const origReadSync = fs.readSync;
      jest.spyOn(fs, 'readSync').mockImplementation((fd, buffer, offset, length, position) => {
        if (offset === 0) return 0; // Simulate EOF when bytes expected
        return origReadSync.call(fs, fd, buffer, offset, length, position);
      });
      expect(() => readCareFile(fs, file, 1024, 'TEST')).toThrow('TEST_LEDGER_CHANGED');
    });

    test('rejects file that grew during probe or stat mismatch', () => {
      const root = makeTmp();
      const file = path.join(root, 'grow.txt');
      fs.writeFileSync(file, 'sample data');
      const origFstatSync = fs.fstatSync;
      let calls = 0;
      jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
        calls++;
        const stat = origFstatSync.call(fs, fd);
        if (calls > 2) {
          return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { size: stat.size + 1 });
        }
        return stat;
      });
      expect(() => readCareFile(fs, file, 1024, 'TEST')).toThrow('TEST_LEDGER_CHANGED');
    });
  });

  describe('createResidentCareStorage', () => {
    function setupStorage(prefix = 'TEST') {
      const root = makeTmp();
      const p = {
        notesDir: root,
        terrariumId: 'test_terrarium'
      };
      const writePreference = jest.fn((filePath, content) => {
        fs.writeFileSync(filePath, content);
      });
      const storage = createResidentCareStorage({
        fs,
        path,
        writePreference,
        ledgerFilename: 'test-care.jsonl',
        preferenceFilename: 'test-care-preferences.json',
        prefix
      });
      return { root, p, storage, writePreference };
    }

    test('reads empty buffer for absent files and supports default prefix', () => {
      const { p, storage } = setupStorage();
      expect(storage.read(p, 'test-care.jsonl')).toEqual(Buffer.alloc(0));
      expect(storage.read(p, 'test-care-preferences.json')).toEqual(Buffer.alloc(0));

      const defaultStorage = createResidentCareStorage({
        fs,
        writePreference: jest.fn(),
        ledgerFilename: 'test-care.jsonl',
        preferenceFilename: 'test-care-preferences.json'
      });
      expect(defaultStorage.read(p, 'test-care.jsonl')).toEqual(Buffer.alloc(0));
    });

    test('appends events with newline separator when needed and creates care dir', () => {
      const { p, storage } = setupStorage();
      const event1 = { id: 1, val: 'a' };
      storage.append(p, Buffer.alloc(0), event1);
      const read1 = storage.read(p, 'test-care.jsonl');
      expect(read1.toString('utf8')).toBe(`${JSON.stringify(event1)}\n`);

      // Append with existing newline-terminated bytes
      const event2 = { id: 2, val: 'b' };
      storage.append(p, read1, event2);
      const read2 = storage.read(p, 'test-care.jsonl');
      expect(read2.toString('utf8')).toBe(`${JSON.stringify(event1)}\n${JSON.stringify(event2)}\n`);

      // Append with unterminated bytes
      const unterminated = Buffer.from('raw_bytes');
      const event3 = { id: 3, val: 'c' };
      fs.writeFileSync(path.join(p.notesDir, 'care/test-care.jsonl'), unterminated);
      storage.append(p, unterminated, event3);
      const read3 = storage.read(p, 'test-care.jsonl');
      expect(read3.toString('utf8')).toBe(`raw_bytes\n${JSON.stringify(event3)}\n`);
    });

    test('rejects append when exceeding ledger capacity', () => {
      const { p, storage } = setupStorage();
      const hugeBytes = Buffer.alloc(LEDGER_APPEND_LIMIT);
      expect(() => storage.append(p, hugeBytes, { foo: 'bar' })).toThrow('TEST_LEDGER_CAPACITY');
    });

    test('rejects append when ledger changed concurrently before lock write', () => {
      const { p, storage } = setupStorage();
      fs.mkdirSync(path.join(p.notesDir, 'care'), { recursive: true });
      fs.writeFileSync(path.join(p.notesDir, 'care/test-care.jsonl'), 'line 1\n');
      // Pass empty buffer indicating caller thought size was 0
      expect(() => storage.append(p, Buffer.alloc(0), { id: 1 })).toThrow('TEST_LEDGER_CHANGED');
    });

    test('writes preferences within limit and rejects when over limit', () => {
      const { p, storage, writePreference } = setupStorage();
      const validPref = { version: 1, residents: { r1: { unit: 'mm' } } };
      storage.preference(p, validPref);
      expect(writePreference).toHaveBeenCalled();

      const hugeValue = { data: 'x'.repeat(PREFERENCE_LIMIT) };
      expect(() => storage.preference(p, hugeValue)).toThrow('TEST_PREFERENCE_CAPACITY');
    });

    test('fails closed on symlinks or unsafe paths in notesDir or care directory', () => {
      const { root, p, storage } = setupStorage();
      const realNotes = path.join(root, 'real_notes');
      fs.mkdirSync(realNotes);
      const symlinkNotes = path.join(root, 'symlink_notes');
      try {
        fs.symlinkSync(realNotes, symlinkNotes);
        const badScope = { notesDir: symlinkNotes };
        expect(() => storage.read(badScope, 'test-care.jsonl')).toThrow('TEST_PATH_UNSAFE');
      } catch (e) {
        if (e.code !== 'EPERM') throw e;
      }

      // Care dir is symlink
      const careDir = path.join(p.notesDir, 'care');
      const targetDir = path.join(root, 'target_care');
      fs.mkdirSync(targetDir);
      try {
        fs.symlinkSync(targetDir, careDir);
        expect(() => storage.read(p, 'test-care.jsonl')).toThrow('TEST_PATH_UNSAFE');
      } catch (e) {
        if (e.code !== 'EPERM') throw e;
      }
    });

    test('fails closed with PATH_UNSAFE on unexpected fs error during open', () => {
      const { p, storage } = setupStorage();
      jest.spyOn(fs, 'openSync').mockImplementation(() => {
        const err = new Error('EACCES: permission denied');
        err.code = 'EACCES';
        throw err;
      });
      expect(() => storage.read(p, 'test-care.jsonl')).toThrow('TEST_PATH_UNSAFE');
    });
  });
});
