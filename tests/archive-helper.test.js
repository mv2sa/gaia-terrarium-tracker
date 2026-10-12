'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Readable } = require('stream');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

const {
  ArchiveValidationError,
  assertSafeEntryName,
  isSafeEntryName,
  resolveEntryPath,
  assertNoSymlinkPathComponents,
  getEntryUnixMode,
  isSymlinkEntry,
  isDirectoryEntry,
  sha256Hex,
  createZipStream,
  createZipBuffer,
  iterateZipEntries,
  listZipEntries,
  readZipEntryBuffer
} = require('../lib/archive-helper');

// Hand-rolled minimal ZIP builder (STORE method, zero-length bodies) used
// only to exercise malicious entry names (and other invalid metadata) that
// legitimate zip writers (archiver included) sanitize away before we'd
// ever see them. This lets tests prove the *read* path independently
// rejects zip-slip/absolute paths and other invalid entries even if a
// hostile/non-conforming zip producer created them.
//
// `entries` is an array of strings (entry name) or
// `{ name, generalPurposeBitFlag, compressionMethod }` objects for tests
// that need to set otherwise-inaccessible header fields (e.g. the "strong
// encryption" bit, or an unsupported compression method).
function buildRawZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const rawEntry of entries) {
    const {
      name,
      generalPurposeBitFlag = 0,
      compressionMethod = 0
    } = typeof rawEntry === 'string' ? { name: rawEntry } : rawEntry;
    const nameBuf = Buffer.from(name, 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(generalPurposeBitFlag, 6);
    local.writeUInt16LE(compressionMethod, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(0, 18);
    local.writeUInt32LE(0, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(generalPurposeBitFlag, 8);
    central.writeUInt16LE(compressionMethod, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(0, 20);
    central.writeUInt32LE(0, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const localData = Buffer.concat(localParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localData.length, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([localData, centralDir, eocd]);
}

// Hand-rolled single-entry DEFLATE zip that lies about its uncompressed
// size in both the local and central directory headers, used to prove
// yauzl's own actual-vs-declared size consistency check (not ours) is what
// prevents a crafted entry from decompressing to more bytes than its
// metadata claims.
function buildForgedSizeUncompressedSizeZip(name, actualContent, declaredUncompressedSize) {
  const compressed = zlib.deflateRawSync(Buffer.from(actualContent));
  const nameBuf = Buffer.from(name, 'utf8');

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(8, 8); // compression method: deflate
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0x21, 12);
  local.writeUInt32LE(0, 14); // crc32 (unused by the failure path under test)
  local.writeUInt32LE(compressed.length, 18); // true compressed size
  local.writeUInt32LE(declaredUncompressedSize, 22); // forged (too small) uncompressed size
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  const localHeader = Buffer.concat([local, nameBuf, compressed]);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0x21, 14);
  central.writeUInt32LE(0, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(declaredUncompressedSize, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(0, 42);
  const centralHeader = Buffer.concat([central, nameBuf]);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralHeader.length, 12);
  eocd.writeUInt32LE(localHeader.length, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, centralHeader, eocd]);
}

async function drain(generator) {
  const items = [];
  for await (const item of generator) items.push(item);
  return items;
}

describe('archive-helper: assertSafeEntryName / isSafeEntryName', () => {
  test('accepts normal relative paths and normalizes backslashes', () => {
    expect(assertSafeEntryName('a.txt')).toBe('a.txt');
    expect(assertSafeEntryName('dir/sub/file.txt')).toBe('dir/sub/file.txt');
    expect(assertSafeEntryName('dir\\sub\\file.txt')).toBe('dir/sub/file.txt');
  });

  test('rejects empty or non-string names', () => {
    expect(() => assertSafeEntryName('')).toThrow(ArchiveValidationError);
    expect(() => assertSafeEntryName(undefined)).toThrow(ArchiveValidationError);
    expect(() => assertSafeEntryName(null)).toThrow(ArchiveValidationError);
    expect(() => assertSafeEntryName(42)).toThrow(ArchiveValidationError);
  });

  test('rejects names containing a null byte', () => {
    try {
      assertSafeEntryName('evil\0.txt');
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveValidationError);
      expect(err.code).toBe('INVALID_ENTRY_NAME');
    }
  });

  test('rejects absolute unix paths', () => {
    try {
      assertSafeEntryName('/etc/passwd');
      throw new Error('expected throw');
    } catch (err) {
      expect(err.code).toBe('ABSOLUTE_PATH');
    }
  });

  test('rejects absolute Windows drive-letter paths', () => {
    try {
      assertSafeEntryName('C:\\Windows\\System32\\evil.dll');
      throw new Error('expected throw');
    } catch (err) {
      expect(err.code).toBe('ABSOLUTE_PATH');
    }
  });

  test('rejects `..` traversal segments anywhere in the path', () => {
    for (const name of ['../evil.txt', 'a/../../evil.txt', 'a/b/../../../evil.txt']) {
      try {
        assertSafeEntryName(name);
        throw new Error(`expected throw for ${name}`);
      } catch (err) {
        expect(err.code).toBe('ZIP_SLIP');
      }
    }
  });

  test('isSafeEntryName is a non-throwing boolean wrapper', () => {
    expect(isSafeEntryName('a/b.txt')).toBe(true);
    expect(isSafeEntryName('../evil.txt')).toBe(false);
    expect(isSafeEntryName('/etc/passwd')).toBe(false);
    expect(isSafeEntryName(null)).toBe(false);
  });
});

describe('archive-helper: resolveEntryPath', () => {
  const destDir = path.join(os.tmpdir(), 'archive-helper-test-dest');

  test('resolves a safe relative entry name inside destDir', () => {
    const resolved = resolveEntryPath(destDir, 'a/b.txt');
    expect(resolved).toBe(path.resolve(destDir, 'a/b.txt'));
    expect(resolved.startsWith(path.resolve(destDir) + path.sep)).toBe(true);
  });

  test('rejects traversal that would resolve outside destDir', () => {
    try {
      resolveEntryPath(destDir, '../../evil.txt');
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveValidationError);
      expect(err.code).toBe('ZIP_SLIP');
    }
  });

  test('rejects an entry name that resolves exactly to destDir itself', () => {
    try {
      resolveEntryPath(destDir, '.');
      throw new Error('expected throw');
    } catch (err) {
      expect(err.code).toBe('ZIP_SLIP');
    }
  });

  test('rejects absolute paths before ever resolving against destDir', () => {
    try {
      resolveEntryPath(destDir, '/etc/passwd');
      throw new Error('expected throw');
    } catch (err) {
      expect(err.code).toBe('ABSOLUTE_PATH');
    }
  });

  test('accepts existing non-symlink destination path components', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'archive-helper-realpath-'));
    fs.mkdirSync(path.join(root, 'photos'));
    const target = resolveEntryPath(root, 'photos/file.jpg');
    expect(assertNoSymlinkPathComponents(root, target)).toBe(true);
  });

  test('accepts a destination root under a symlinked parent', () => {
    const base = trackTempDir(path.join(os.tmpdir(), 'archive-helper-symlinked-prefix-'));
    const actualParent = path.join(base, 'actual-parent');
    fs.mkdirSync(actualParent);
    const linkedParent = path.join(base, 'linked-parent');
    fs.symlinkSync(actualParent, linkedParent);
    const root = path.join(linkedParent, 'extract-root');
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(root, 'photos'));
    const target = resolveEntryPath(root, 'photos/file.jpg');
    expect(assertNoSymlinkPathComponents(root, target)).toBe(true);
  });

  test('accepts a file directly under the destination root', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'archive-helper-direct-child-'));
    const target = resolveEntryPath(root, 'file.jpg');
    expect(assertNoSymlinkPathComponents(root, target)).toBe(true);
  });

  test('rejects a direct target file that is already a symlink', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'archive-helper-leaf-symlink-'));
    const outsideDir = trackTempDir(path.join(os.tmpdir(), 'archive-helper-leaf-target-'));
    const outside = path.join(outsideDir, 'archive-helper-leaf-target.txt');
    fs.writeFileSync(outside, 'outside');
    fs.symlinkSync(outside, path.join(root, 'file.jpg'));
    const target = resolveEntryPath(root, 'file.jpg');
    try {
      assertNoSymlinkPathComponents(root, target);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveValidationError);
      expect(err.code).toBe('DESTINATION_SYMLINK');
    }
  });

  test('rejects a direct target file that is a dangling symlink', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'archive-helper-dangling-leaf-'));
    fs.symlinkSync(path.join(os.tmpdir(), 'archive-helper-missing-target.txt'), path.join(root, 'file.jpg'));
    const target = resolveEntryPath(root, 'file.jpg');
    try {
      assertNoSymlinkPathComponents(root, target);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveValidationError);
      expect(err.code).toBe('DESTINATION_SYMLINK');
    }
  });

  test('rejects a destination path component that is a symlink', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'archive-helper-symlink-'));
    const outside = trackTempDir(path.join(os.tmpdir(), 'archive-helper-outside-'));
    fs.symlinkSync(outside, path.join(root, 'photos'));
    const target = resolveEntryPath(root, 'photos/file.jpg');
    try {
      assertNoSymlinkPathComponents(root, target);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveValidationError);
      expect(err.code).toBe('DESTINATION_SYMLINK');
    }
  });

  test('rejects a destination path component that is a dangling symlink', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'archive-helper-dangling-component-'));
    fs.symlinkSync(path.join(os.tmpdir(), 'archive-helper-missing-dir'), path.join(root, 'photos'));
    const target = resolveEntryPath(root, 'photos/file.jpg');
    try {
      assertNoSymlinkPathComponents(root, target);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveValidationError);
      expect(err.code).toBe('DESTINATION_SYMLINK');
    }
  });

  test('rejects a nested target file that is already a symlink', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'archive-helper-nested-leaf-symlink-'));
    fs.mkdirSync(path.join(root, 'photos'));
    const outsideDir = trackTempDir(path.join(os.tmpdir(), 'archive-helper-nested-leaf-target-'));
    const outside = path.join(outsideDir, 'archive-helper-nested-leaf-target.txt');
    fs.writeFileSync(outside, 'outside');
    fs.symlinkSync(outside, path.join(root, 'photos', 'file.jpg'));
    const target = resolveEntryPath(root, 'photos/file.jpg');
    try {
      assertNoSymlinkPathComponents(root, target);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveValidationError);
      expect(err.code).toBe('DESTINATION_SYMLINK');
    }
  });

  test('rejects a target path outside the real destination directory', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'archive-helper-real-root-'));
    const outside = trackTempDir(path.join(os.tmpdir(), 'archive-helper-real-outside-'));
    try {
      assertNoSymlinkPathComponents(root, path.join(outside, 'file.jpg'));
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveValidationError);
      expect(err.code).toBe('ZIP_SLIP');
    }
  });

  test('allows missing destination path components because extraction may create them later', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'archive-helper-missing-component-'));
    const target = resolveEntryPath(root, 'new/photos/file.jpg');
    expect(assertNoSymlinkPathComponents(root, target)).toBe(true);
  });

  test('rejects an existing path component whose real path escapes the destination root', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'archive-helper-realpath-root-'));
    fs.mkdirSync(path.join(root, 'photos'));
    const realpathSync = jest.spyOn(fs, 'realpathSync').mockImplementation((value) => {
      if (value === root) return root;
      if (value === path.join(root, 'photos')) return path.join(os.tmpdir(), 'archive-helper-outside-realpath');
      return value;
    });
    try {
      const target = resolveEntryPath(root, 'photos/file.jpg');
      expect(() => assertNoSymlinkPathComponents(root, target)).toThrow(ArchiveValidationError);
    } finally {
      realpathSync.mockRestore();
    }
  });

  test('propagates unexpected lstat errors while checking destination paths', () => {
    const root = trackTempDir(path.join(os.tmpdir(), 'archive-helper-lstat-error-'));
    const lstatSync = jest.spyOn(fs, 'lstatSync').mockImplementation(() => {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      throw err;
    });
    try {
      const target = resolveEntryPath(root, 'file.jpg');
      expect(() => assertNoSymlinkPathComponents(root, target)).toThrow('permission denied');
    } finally {
      lstatSync.mockRestore();
    }
  });
});

describe('archive-helper: symlink / entry metadata helpers', () => {
  test('getEntryUnixMode extracts the mode from unix-authored external attributes', () => {
    const entry = { versionMadeBy: (3 << 8) | 20, externalFileAttributes: (0o120644 << 16) >>> 0 };
    expect(getEntryUnixMode(entry).toString(8)).toBe('120644');
  });

  test('getEntryUnixMode returns null for non-unix-authored entries', () => {
    const entry = { versionMadeBy: (0 << 8) | 20, externalFileAttributes: (0o100644 << 16) >>> 0 };
    expect(getEntryUnixMode(entry)).toBeNull();
  });

  test('getEntryUnixMode returns null for malformed/missing entries', () => {
    expect(getEntryUnixMode(null)).toBeNull();
    expect(getEntryUnixMode({})).toBeNull();
    expect(getEntryUnixMode({ versionMadeBy: 'nope', externalFileAttributes: 0 })).toBeNull();
  });

  test('isSymlinkEntry identifies unix symlink mode bits', () => {
    const symlink = { versionMadeBy: (3 << 8) | 20, externalFileAttributes: (0o120777 << 16) >>> 0 };
    const regularFile = { versionMadeBy: (3 << 8) | 20, externalFileAttributes: (0o100644 << 16) >>> 0 };
    expect(isSymlinkEntry(symlink)).toBe(true);
    expect(isSymlinkEntry(regularFile)).toBe(false);
    expect(isSymlinkEntry({})).toBe(false);
  });

  test('isDirectoryEntry checks for a trailing slash in fileName', () => {
    expect(isDirectoryEntry({ fileName: 'dir/' })).toBe(true);
    expect(isDirectoryEntry({ fileName: 'dir/file.txt' })).toBe(false);
    expect(isDirectoryEntry(null)).toBe(false);
    expect(isDirectoryEntry({})).toBe(false);
  });
});

describe('archive-helper: sha256Hex', () => {
  test('computes a stable digest for a Buffer synchronously', () => {
    const buffer = Buffer.from('hello world');
    const expected = crypto.createHash('sha256').update(buffer).digest('hex');
    expect(sha256Hex(buffer)).toBe(expected);
  });

  test('computes a digest for a Readable stream asynchronously', async () => {
    const content = 'hello streamed world';
    const expected = crypto.createHash('sha256').update(Buffer.from(content)).digest('hex');
    const digest = await sha256Hex(Readable.from([content]));
    expect(digest).toBe(expected);
  });

  test('rejects when the input stream errors', async () => {
    const boom = new Readable({
      read() {
        this.emit('error', new Error('boom'));
      }
    });
    await expect(sha256Hex(boom)).rejects.toThrow('boom');
  });
});

describe('archive-helper: createZipStream / createZipBuffer', () => {
  test('throws for a non-array or empty entries list', () => {
    expect(() => createZipStream([])).toThrow(ArchiveValidationError);
    expect(() => createZipStream(null)).toThrow(ArchiveValidationError);
  });

  test('throws for an entry missing a name', () => {
    expect(() => createZipStream([{ buffer: Buffer.from('x') }])).toThrow(ArchiveValidationError);
  });

  test('throws for an entry with no recognized content source', () => {
    expect(() => createZipStream([{ name: 'a.txt' }])).toThrow(ArchiveValidationError);
  });

  test('throws for an unsafe entry name at creation time', () => {
    expect(() => createZipStream([{ name: '../evil.txt', buffer: Buffer.from('x') }])).toThrow(ArchiveValidationError);
  });

  test('honors a custom zlibLevel option and an explicit entry date', async () => {
    const date = new Date('2020-01-01T00:00:00Z');
    const { buffer } = await createZipBuffer([{ name: 'a.txt', buffer: Buffer.from('content'), date }], { zlibLevel: 1 });
    const entries = await listZipEntries(buffer);
    expect(entries).toHaveLength(1);
    expect(await readZipEntryBuffer(buffer, 'a.txt')).toEqual(Buffer.from('content'));
  });

  test('round-trips buffer, string content, stream, file, and directory entries', async () => {
    const tmpFile = path.join(os.tmpdir(), `archive-helper-test-file-${crypto.randomUUID()}.txt`);
    fs.writeFileSync(tmpFile, 'content from disk');
    try {
      const entries = [
        { name: 'buffer.txt', buffer: Buffer.from('buffer content') },
        { name: 'string.txt', content: 'string content' },
        { name: 'stream.txt', stream: Readable.from(['stream content']) },
        { name: 'from-disk.txt', filePath: tmpFile },
        { name: 'empty-dir', isDirectory: true }
      ];
      const { buffer, sha256 } = await createZipBuffer(entries);
      expect(Buffer.isBuffer(buffer)).toBe(true);
      expect(sha256).toBe(crypto.createHash('sha256').update(buffer).digest('hex'));

      const listed = await listZipEntries(buffer);
      const byName = Object.fromEntries(listed.map((e) => [e.name, e]));

      expect(await readZipEntryBuffer(buffer, 'buffer.txt')).toEqual(Buffer.from('buffer content'));
      expect(await readZipEntryBuffer(buffer, 'string.txt')).toEqual(Buffer.from('string content'));
      expect(await readZipEntryBuffer(buffer, 'stream.txt')).toEqual(Buffer.from('stream content'));
      expect(await readZipEntryBuffer(buffer, 'from-disk.txt')).toEqual(Buffer.from('content from disk'));
      expect(byName['empty-dir/'].isDirectory).toBe(true);
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  test('createZipStream can be piped directly to a destination without buffering in memory', async () => {
    const destFile = path.join(os.tmpdir(), `archive-helper-test-dest-${crypto.randomUUID()}.zip`);
    try {
      const archive = createZipStream([{ name: 'a.txt', buffer: Buffer.from('piped content') }]);
      await new Promise((resolve, reject) => {
        const dest = fs.createWriteStream(destFile);
        archive.pipe(dest);
        dest.on('finish', resolve);
        archive.on('error', reject);
        dest.on('error', reject);
      });
      const entries = await listZipEntries(destFile);
      expect(entries).toHaveLength(1);
      expect(await readZipEntryBuffer(destFile, 'a.txt')).toEqual(Buffer.from('piped content'));
    } finally {
      fs.unlinkSync(destFile);
    }
  });

  test('surfaces archiver file-stat failures (missing filePath) as stream errors', async () => {
    const archive = createZipStream([{ name: 'missing.txt', filePath: path.join(os.tmpdir(), 'does-not-exist-archive-helper.txt') }]);
    await expect(
      new Promise((resolve, reject) => {
        archive.on('error', reject);
        archive.on('end', resolve);
        archive.resume();
      })
    ).rejects.toThrow();
  });
});

describe('archive-helper: listZipEntries / iterateZipEntries metadata', () => {
  test('rejects a source that is neither a Buffer nor a file path string', async () => {
    await expect(listZipEntries(12345)).rejects.toThrow(ArchiveValidationError);
    await expect(listZipEntries(12345)).rejects.toMatchObject({ code: 'INVALID_SOURCE' });
  });

  test('lists entries with size, crc32, and directory metadata', async () => {
    const { buffer } = await createZipBuffer([
      { name: 'a.txt', buffer: Buffer.from('hello world') },
      { name: 'dir/', isDirectory: true },
      { name: 'dir/b.txt', content: 'nested content' }
    ]);
    const entries = await listZipEntries(buffer);
    const a = entries.find((e) => e.name === 'a.txt');
    expect(a.isDirectory).toBe(false);
    expect(a.isSymlink).toBe(false);
    expect(a.uncompressedSize).toBe(Buffer.byteLength('hello world'));
    expect(a.crc32).toBe(0x0d4a1185); // well-known CRC-32 of "hello world"
    expect(a.lastModified).toBeInstanceOf(Date);

    const dir = entries.find((e) => e.name === 'dir/');
    expect(dir.isDirectory).toBe(true);

    const nested = entries.find((e) => e.name === 'dir/b.txt');
    expect(nested.uncompressedSize).toBe(Buffer.byteLength('nested content'));
  });

  test('reads a zip from a file path source, not just a Buffer', async () => {
    const destFile = path.join(os.tmpdir(), `archive-helper-test-path-source-${crypto.randomUUID()}.zip`);
    const { buffer } = await createZipBuffer([{ name: 'a.txt', buffer: Buffer.from('from a path') }]);
    fs.writeFileSync(destFile, buffer);
    try {
      const entries = await listZipEntries(destFile);
      expect(entries).toHaveLength(1);
      expect(await readZipEntryBuffer(destFile, 'a.txt')).toEqual(Buffer.from('from a path'));
    } finally {
      fs.unlinkSync(destFile);
    }
  });

  test('iterateZipEntries yields entries lazily with a working openReadStream per entry', async () => {
    const { buffer } = await createZipBuffer([
      { name: 'first.txt', buffer: Buffer.from('first') },
      { name: 'second.txt', buffer: Buffer.from('second') }
    ]);
    const seen = [];
    for await (const entry of iterateZipEntries(buffer)) {
      const chunks = [];
      const readStream = await entry.openReadStream();
      for await (const chunk of readStream) chunks.push(chunk);
      seen.push({ name: entry.name, content: Buffer.concat(chunks).toString() });
    }
    expect(seen).toEqual([
      { name: 'first.txt', content: 'first' },
      { name: 'second.txt', content: 'second' }
    ]);
  });
});

describe('archive-helper: readZipEntryBuffer', () => {
  test('throws ENTRY_NOT_FOUND for a missing entry name', async () => {
    const { buffer } = await createZipBuffer([{ name: 'a.txt', buffer: Buffer.from('x') }]);
    await expect(readZipEntryBuffer(buffer, 'missing.txt')).rejects.toMatchObject({
      code: 'ENTRY_NOT_FOUND'
    });
  });

  test('throws IS_DIRECTORY when reading a directory placeholder entry', async () => {
    const { buffer } = await createZipBuffer([
      { name: 'a.txt', buffer: Buffer.from('x') },
      { name: 'dir', isDirectory: true }
    ]);
    await expect(readZipEntryBuffer(buffer, 'dir/')).rejects.toMatchObject({ code: 'IS_DIRECTORY' });
  });
});

describe('archive-helper: symlink entry detection and rejection', () => {
  test('rejects symlink entries by default when reading', async () => {
    const { buffer } = await createZipBuffer([
      { name: 'file.txt', buffer: Buffer.from('hello world') },
      { name: 'link.txt', symlinkTarget: 'file.txt' }
    ]);
    await expect(listZipEntries(buffer)).rejects.toMatchObject({ code: 'SYMLINK_ENTRY' });
    await expect(readZipEntryBuffer(buffer, 'link.txt')).rejects.toMatchObject({ code: 'SYMLINK_ENTRY' });
  });

  test('exposes isSymlink metadata and allows opting in to read symlinks', async () => {
    const { buffer } = await createZipBuffer([
      { name: 'file.txt', buffer: Buffer.from('hello world') },
      { name: 'link.txt', symlinkTarget: 'file.txt' }
    ]);
    const entries = await listZipEntries(buffer, { rejectSymlinks: false });
    const link = entries.find((e) => e.name === 'link.txt');
    const file = entries.find((e) => e.name === 'file.txt');
    expect(link.isSymlink).toBe(true);
    expect(file.isSymlink).toBe(false);

    // A symlink entry's "content" in a zip is its link target text.
    const linkContent = await readZipEntryBuffer(buffer, 'link.txt', { rejectSymlinks: false });
    expect(linkContent.toString()).toBe('file.txt');
  });
});

describe('archive-helper: size/count limit hooks', () => {
  test('enforces maxEntries', async () => {
    const { buffer } = await createZipBuffer([
      { name: 'a.txt', buffer: Buffer.from('a') },
      { name: 'b.txt', buffer: Buffer.from('b') }
    ]);
    await expect(listZipEntries(buffer, { limits: { maxEntries: 1 } })).rejects.toMatchObject({
      code: 'ENTRY_COUNT_LIMIT'
    });
    await expect(listZipEntries(buffer, { limits: { maxEntries: 2 } })).resolves.toHaveLength(2);
  });

  test('enforces maxEntryBytes per entry during iteration', async () => {
    const { buffer } = await createZipBuffer([{ name: 'big.txt', buffer: Buffer.alloc(100, 'x') }]);
    await expect(listZipEntries(buffer, { limits: { maxEntryBytes: 10 } })).rejects.toMatchObject({
      code: 'ENTRY_SIZE_LIMIT'
    });
    await expect(listZipEntries(buffer, { limits: { maxEntryBytes: 100 } })).resolves.toHaveLength(1);
  });

  test('enforces maxTotalBytes across all entries', async () => {
    const { buffer } = await createZipBuffer([
      { name: 'a.txt', buffer: Buffer.alloc(60, 'a') },
      { name: 'b.txt', buffer: Buffer.alloc(60, 'b') }
    ]);
    await expect(listZipEntries(buffer, { limits: { maxTotalBytes: 100 } })).rejects.toMatchObject({
      code: 'TOTAL_SIZE_LIMIT'
    });
    await expect(listZipEntries(buffer, { limits: { maxTotalBytes: 1000 } })).resolves.toHaveLength(2);
  });

  test('readZipEntryBuffer enforces archive-wide size limits before returning an early entry', async () => {
    const { buffer } = await createZipBuffer([
      { name: 'manifest.json', content: '{}' },
      { name: 'later.bin', buffer: Buffer.alloc(100, 'x') }
    ]);
    await expect(readZipEntryBuffer(buffer, 'manifest.json', { limits: { maxTotalBytes: 10 } }))
      .rejects.toMatchObject({ code: 'TOTAL_SIZE_LIMIT' });
  });

  test('rejects entries whose actual decompressed size exceeds their own declared metadata (zip-bomb style size forgery)', async () => {
    // yauzl itself guarantees a stream can't decompress to more bytes than
    // its own central directory metadata declares — proving our
    // maxEntryBytes check (based on that same trusted metadata) can't be
    // bypassed by a crafted entry that under-reports its uncompressed size.
    const forgedZip = buildForgedSizeUncompressedSizeZip('a.txt', 'x'.repeat(1000), 10);
    await expect(readZipEntryBuffer(forgedZip, 'a.txt')).rejects.toThrow(/too many bytes/);
  });

  test('directory entries do not count toward size limits', async () => {
    const { buffer } = await createZipBuffer([{ name: 'dir', isDirectory: true }]);
    await expect(listZipEntries(buffer, { limits: { maxEntryBytes: 0, maxTotalBytes: 0 } })).resolves.toHaveLength(1);
  });
});

describe('archive-helper: reading a hostile raw zip (bypassing archiver sanitization)', () => {
  test('rejects `..` traversal entry names surfaced by the zip reader itself', async () => {
    const traversalZip = buildRawZip(['../../etc/passwd']);
    await expect(listZipEntries(traversalZip)).rejects.toBeInstanceOf(ArchiveValidationError);
    await expect(listZipEntries(traversalZip)).rejects.toMatchObject({ code: 'ZIP_SLIP' });
  });

  test('rejects absolute path entry names surfaced by the zip reader itself', async () => {
    const absoluteZip = buildRawZip(['/etc/shadow']);
    await expect(listZipEntries(absoluteZip)).rejects.toBeInstanceOf(ArchiveValidationError);
    await expect(listZipEntries(absoluteZip)).rejects.toMatchObject({ code: 'ABSOLUTE_PATH' });
  });

  test('normalizes backslashes to forward slashes on read, matching creation-side normalization', async () => {
    const backslashZip = buildRawZip(['dir\\file.txt']);
    const entries = await listZipEntries(backslashZip);
    expect(entries).toEqual([expect.objectContaining({ name: 'dir/file.txt' })]);
  });

  test('passes through unrecognized zip-reader errors unchanged (not misclassified)', async () => {
    // Bit 6 (0x40) of the general purpose flag marks "strong encryption",
    // which yauzl refuses to read but which isn't one of our known
    // path-validation error messages — it should surface as-is rather than
    // being misclassified as one of our ArchiveValidationError codes.
    const encryptedZip = buildRawZip([{ name: 'secret.txt', generalPurposeBitFlag: 0x40 }]);
    await expect(listZipEntries(encryptedZip)).rejects.toThrow('strong encryption is not supported');
    await expect(listZipEntries(encryptedZip)).rejects.not.toBeInstanceOf(ArchiveValidationError);
  });

  test('surfaces an unsupported-compression-method error when opening an entry read stream', async () => {
    // Listing succeeds (the central directory itself is well-formed); the
    // error only occurs once we try to actually decompress the entry,
    // exercising openEntryReadStream's error-callback path.
    const weirdZip = buildRawZip([{ name: 'weird.bin', compressionMethod: 99 }]);
    const entries = await listZipEntries(weirdZip);
    expect(entries).toHaveLength(1);
    await expect(readZipEntryBuffer(weirdZip, 'weird.bin')).rejects.toThrow(/unsupported compression method/);
  });
});

describe('archive-helper: drain() test utility sanity check', () => {
  test('collects an async generator into an array', async () => {
    async function* gen() {
      yield 1;
      yield 2;
    }
    expect(await drain(gen())).toEqual([1, 2]);
  });
});
