'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createPreparedRestoreDataset } = require('../lib/restore-prepared-dataset');

const hash = buf => crypto.createHash('sha256').update(buf).digest('hex');

describe('restore-prepared-dataset', () => {
  let scratchParent;

  beforeEach(() => {
    scratchParent = fs.mkdtempSync(path.join(os.tmpdir(), 'c06b-prep-test-'));
    fs.chmodSync(scratchParent, 0o700);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    try {
      fs.rmSync(scratchParent, { recursive: true, force: true });
    } catch (_) {}
  });

  describe('baseline functionality, descriptors, getters and metadata', () => {
    test('exact read bytes, non-enumerable read-only getter, extensible metadata, and zero length', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });

      const content = Buffer.from('hello prepared world');
      const entry = await store.put('notes/sample.txt', content);

      expect(entry.name).toBe('notes/sample.txt');
      expect(entry.size).toBe(content.length);
      expect(entry.sha256).toBe(hash(content));

      expect(Object.keys(entry)).toEqual(['name', 'size', 'sha256']);
      expect(Object.prototype.propertyIsEnumerable.call(entry, 'buffer')).toBe(false);

      expect(() => {
        entry.buffer = Buffer.from('mutate');
      }).toThrow(TypeError);

      const b1 = entry.buffer;
      const b2 = entry.buffer;
      expect(b1).not.toBe(b2);
      expect(b1.equals(content)).toBe(true);
      expect(b2.equals(content)).toBe(true);

      const direct = store.readBuffer('notes/sample.txt');
      expect(direct.equals(content)).toBe(true);

      entry.targetPath = '/data/notes/sample.txt';
      entry.corrections = { reason: 'fix-encoding' };
      expect(entry.targetPath).toBe('/data/notes/sample.txt');
      expect(entry.corrections).toEqual({ reason: 'fix-encoding' });

      const spread = { ...entry };
      expect(spread.name).toBe('notes/sample.txt');
      expect(spread.size).toBe(content.length);
      expect(spread.targetPath).toBe('/data/notes/sample.txt');
      expect(spread.buffer).toBeUndefined();

      const emptyBuf = Buffer.alloc(0);
      const emptyEntry = await store.put('notes/empty.bin', emptyBuf);
      expect(emptyEntry.size).toBe(0);
      expect(emptyEntry.sha256).toBe(hash(emptyBuf));
      expect(emptyEntry.buffer.length).toBe(0);
      expect(store.readBuffer('notes/empty.bin').length).toBe(0);

      const uint8 = new Uint8Array([1, 2, 3, 4]);
      const uint8Entry = await store.put('notes/uint8.dat', uint8);
      expect(uint8Entry.size).toBe(4);
      expect(uint8Entry.buffer.equals(Buffer.from([1, 2, 3, 4]))).toBe(true);

      const closeRes = await store.close();
      expect(closeRes).toEqual({ quiescent: true, cleanupComplete: true, retainedPaths: [] });
    });

    test('multi-chunk reads and writes exceeding 65536 bytes work with exact counts', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });
      const largeContent = Buffer.alloc(150000);
      for (let i = 0; i < largeContent.length; i++) {
        largeContent[i] = i % 256;
      }

      const entry = await store.put('large.dat', largeContent);
      expect(entry.size).toBe(150000);
      expect(entry.sha256).toBe(hash(largeContent));

      const readBack = store.readBuffer('large.dat');
      expect(readBack.length).toBe(150000);
      expect(readBack.equals(largeContent)).toBe(true);

      // Replaced with another multi-chunk buffer
      const largeContent2 = Buffer.alloc(140000, 0x5a);
      const repEntry = await store.replace('large.dat', largeContent2);
      expect(repEntry.size).toBe(140000);
      expect(store.readBuffer('large.dat').equals(largeContent2)).toBe(true);

      await store.close();
    });
  });

  describe('duplicates, missing, and entry name safety', () => {
    test('duplicate puts fail', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });
      await store.put('item.txt', Buffer.from('a'));

      await expect(store.put('item.txt', Buffer.from('b'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
      await store.close();
    });

    test('missing get, replace, and readBuffer fail', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });

      expect(() => store.get('missing.txt')).toThrow(
        expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' })
      );
      expect(() => store.readBuffer('missing.txt')).toThrow(
        expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' })
      );
      await expect(store.replace('missing.txt', Buffer.from('x'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
      await store.close();
    });

    test('unsafe entry names fail', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });

      for (const unsafe of ['', '../escape', '/absolute', 'null\0byte', 123, null, undefined]) {
        await expect(store.put(unsafe, Buffer.from('a'))).rejects.toMatchObject({
          code: 'RESTORE_DATASET_IO_FAILED'
        });
        expect(() => store.get(unsafe)).toThrow(
          expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' })
        );
        expect(() => store.readBuffer(unsafe)).toThrow(
          expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' })
        );
        await expect(store.replace(unsafe, Buffer.from('a'))).rejects.toMatchObject({
          code: 'RESTORE_DATASET_IO_FAILED'
        });
      }
      await store.close();
    });

    test('invalid buffer arguments fail', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });
      await store.put('valid.txt', Buffer.from('initial'));

      for (const invalid of ['string', 123, null, undefined, {}, []]) {
        await expect(store.put('new.txt', invalid)).rejects.toMatchObject({
          code: 'RESTORE_DATASET_IO_FAILED'
        });
        await expect(store.replace('valid.txt', invalid)).rejects.toMatchObject({
          code: 'RESTORE_DATASET_IO_FAILED'
        });
      }
      await store.close();
    });
  });

  describe('valid and failed replacement semantics', () => {
    test('overwrite old on valid replace returns new descriptor and updates store without post-publication IO', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });

      const oldEntry = await store.put('data.bin', Buffer.from('old-bytes'));
      const newBytes = Buffer.from('new-updated-replacement-bytes');
      const newEntry = await store.replace('data.bin', newBytes);

      expect(newEntry).not.toBe(oldEntry);
      expect(newEntry.name).toBe('data.bin');
      expect(newEntry.size).toBe(newBytes.length);
      expect(newEntry.sha256).toBe(hash(newBytes));
      expect(newEntry.buffer.equals(newBytes)).toBe(true);

      expect(store.get('data.bin')).toBe(newEntry);
      expect(store.readBuffer('data.bin').equals(newBytes)).toBe(true);

      await store.close();
    });

    test('failed replacement preserves entry bytes and quota state on limit exceeded', async () => {
      const store = await createPreparedRestoreDataset({
        scratchParent,
        limits: { maxTotalBytes: 30 }
      });

      const initialA = Buffer.from('123456789012345'); // 15 bytes
      const initialB = Buffer.from('1234567890'); // 10 bytes
      await store.put('a.txt', initialA);
      const entryB = await store.put('b.txt', initialB);

      const oversizedB = Buffer.alloc(20);
      await expect(store.replace('b.txt', oversizedB)).rejects.toMatchObject({
        code: 'RESTORE_LIMIT_EXCEEDED'
      });

      expect(store.get('b.txt')).toBe(entryB);
      expect(store.readBuffer('b.txt').equals(initialB)).toBe(true);
      expect(entryB.buffer.equals(initialB)).toBe(true);

      const validB = Buffer.alloc(15, 0x42);
      const replaced = await store.replace('b.txt', validB);
      expect(replaced.size).toBe(15);
      expect(store.readBuffer('b.txt').equals(validB)).toBe(true);

      await store.close();
    });

    test('failed replacement preserves entry bytes on rename failure', async () => {
      const customFs = { ...fs };
      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });

      const initial = Buffer.from('durable-initial-bytes');
      const entry = await store.put('target.txt', initial);

      customFs.renameSync = () => {
        const err = new Error('simulated rename failure');
        err.code = 'EIO';
        throw err;
      };

      await expect(store.replace('target.txt', Buffer.from('failed-replacement'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });

      expect(store.get('target.txt')).toBe(entry);
      expect(store.readBuffer('target.txt').equals(initial)).toBe(true);

      await store.close();
    });
  });

  describe('limits, boundary checks and lower-only constraints', () => {
    test('limits lower-only: values above caps are clamped to caps', async () => {
      const store = await createPreparedRestoreDataset({
        scratchParent,
        limits: {
          maxEntries: 100000,
          maxFileBytes: 100 * 1024 * 1024,
          maxTotalBytes: 1024 * 1024 * 1024
        }
      });

      const overMaxFile = new Uint8Array(50 * 1024 * 1024 + 1);
      await expect(store.put('huge.bin', overMaxFile)).rejects.toMatchObject({
        code: 'RESTORE_LIMIT_EXCEEDED'
      });

      await store.close();
    });

    test('maxFileBytes alias maxEntryBytes works', async () => {
      const store = await createPreparedRestoreDataset({
        scratchParent,
        limits: { maxEntryBytes: 10 }
      });

      await store.put('small.bin', Buffer.alloc(10));
      await expect(store.put('big.bin', Buffer.alloc(11))).rejects.toMatchObject({
        code: 'RESTORE_LIMIT_EXCEEDED'
      });
      await expect(store.replace('small.bin', Buffer.alloc(11))).rejects.toMatchObject({
        code: 'RESTORE_LIMIT_EXCEEDED'
      });

      await store.close();
    });

    test('count limit boundary', async () => {
      const store = await createPreparedRestoreDataset({
        scratchParent,
        limits: { maxEntries: 2 }
      });

      await store.put('1.bin', Buffer.from('a'));
      await store.put('2.bin', Buffer.from('b'));
      await expect(store.put('3.bin', Buffer.from('c'))).rejects.toMatchObject({
        code: 'RESTORE_LIMIT_EXCEEDED'
      });

      await store.replace('1.bin', Buffer.from('replaced'));
      await store.close();
    });

    test('total bytes limit boundary', async () => {
      const store = await createPreparedRestoreDataset({
        scratchParent,
        limits: { maxTotalBytes: 10 }
      });

      await store.put('1.bin', Buffer.alloc(6));
      await expect(store.put('2.bin', Buffer.alloc(5))).rejects.toMatchObject({
        code: 'RESTORE_LIMIT_EXCEEDED'
      });

      await store.put('2.bin', Buffer.alloc(4));
      await expect(store.replace('2.bin', Buffer.alloc(5))).rejects.toMatchObject({
        code: 'RESTORE_LIMIT_EXCEEDED'
      });

      await store.close();
    });

    test('invalid limits values reject', async () => {
      for (const invalid of [
        'not-object',
        [],
        { maxEntries: -1 },
        { maxEntries: 1.5 },
        { maxEntries: '10' },
        { maxFileBytes: -1 },
        { maxFileBytes: NaN },
        { maxTotalBytes: -1 },
        { maxTotalBytes: '500' }
      ]) {
        await expect(createPreparedRestoreDataset({ scratchParent, limits: invalid })).rejects.toMatchObject({
          code: 'RESTORE_LIMIT_EXCEEDED'
        });
      }
    });
  });

  describe('unsafe scratch parent and opening failures', () => {
    test('unsafe parent paths fail', async () => {
      await expect(createPreparedRestoreDataset({ scratchParent: '' })).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
      await expect(createPreparedRestoreDataset({ scratchParent: null })).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
      await expect(createPreparedRestoreDataset({ scratchParent: 'relative/path' })).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
      await expect(createPreparedRestoreDataset({ scratchParent: path.join(scratchParent, 'non-existent') })).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });

      const filePath = path.join(scratchParent, 'file.txt');
      fs.writeFileSync(filePath, 'hello');
      await expect(createPreparedRestoreDataset({ scratchParent: filePath })).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });

      fs.chmodSync(scratchParent, 0o755);
      await expect(createPreparedRestoreDataset({ scratchParent })).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
      fs.chmodSync(scratchParent, 0o700);

      const symlinkParent = path.join(scratchParent, 'symlink-parent');
      fs.symlinkSync(scratchParent, symlinkParent);
      await expect(createPreparedRestoreDataset({ scratchParent: symlinkParent })).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
    });

    test('foreign uid on scratch parent fails', async () => {
      const customFs = { ...fs };
      customFs.lstatSync = p => {
        const st = fs.lstatSync(p);
        st.uid = (process.getuid?.() ?? 0) + 999;
        return st;
      };

      await expect(createPreparedRestoreDataset({ scratchParent, fsImpl: customFs })).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
    });

    test('realpath failure on scratch parent fails', async () => {
      const customFs = { ...fs };
      customFs.realpathSync = () => {
        throw new Error('realpath error');
      };

      await expect(createPreparedRestoreDataset({ scratchParent, fsImpl: customFs })).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
    });

    test('opening failure removes only owned allocation', async () => {
      const customFs = { ...fs };
      let createdSubroot = null;
      const originalMkdir = customFs.mkdirSync.bind(fs);
      customFs.mkdirSync = (p, opts) => {
        createdSubroot = p;
        return originalMkdir(p, opts);
      };

      customFs.realpathSync = file => {
        if (file !== createdSubroot) return fs.realpathSync(file);
        throw Object.assign(new Error('initial root validation failed'), { code: 'EACCES' });
      };

      const err = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs }).catch(e => e);
      expect(err.code).toBe('RESTORE_DATASET_IO_FAILED');
      expect(createdSubroot).toBeTruthy();
      expect(fs.existsSync(createdSubroot)).toBe(false);
      expect(err.cleanup).toEqual({
        quiescent: true,
        cleanupComplete: true,
        retainedPaths: []
      });
    });

    test('opening failure with subroot realpath mismatch', async () => {
      const customFs = { ...fs };
      const origRealpath = fs.realpathSync.bind(fs);
      customFs.realpathSync = p => {
        if (p.includes('prepared-')) return '/mismatched/path';
        return origRealpath(p);
      };

      await expect(createPreparedRestoreDataset({ scratchParent, fsImpl: customFs })).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
    });

    test('no arguments to createPreparedRestoreDataset throws RESTORE_DATASET_IO_FAILED', async () => {
      await expect(createPreparedRestoreDataset()).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
    });
  });
});
