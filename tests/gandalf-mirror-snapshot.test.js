'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { safeCopyFileWithNoFollow: copy, isExcludedSourceEntry, readBundleManifest,
  immutableFilesystem, hashFile } = require('../scripts/mirror-snapshot');

describe('offline copy primitives (not a snapshot qualification)', () => {
  let root;
  let source;
  let destination;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-copy-'));
    source = path.join(root, 'source');
    destination = path.join(root, 'destination');
    fs.writeFileSync(source, Buffer.alloc(150000, 37));
  });
  afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
  const runCopy = () => copy(source, destination, { sourceRoot: root });

  test('full bounded copy loops over partial reads and writes', () => {
    const read = fs.readSync;
    const write = fs.writeSync;
    jest.spyOn(fs, 'readSync').mockImplementation((fd, buf, offset, length, pos) => read(fd, buf, offset, Math.min(length, 713), pos));
    jest.spyOn(fs, 'writeSync').mockImplementation((fd, buf, offset, length, pos) => write(fd, buf, offset, Math.min(length, 177), pos));
    runCopy();
    expect(fs.readFileSync(destination)).toEqual(fs.readFileSync(source));
  });

  test('zero read fails, never pads with zeros and claims success', () => {
    jest.spyOn(fs, 'readSync').mockReturnValue(0);
    expect(runCopy).toThrow('SOURCE_SHORT_READ');
  });

  test('mutation during copy fails pre/post verification', () => {
    const read = fs.readSync;
    let changed = false;
    jest.spyOn(fs, 'readSync').mockImplementation((...args) => {
      const count = read(...args);
      if (!changed) { changed = true; fs.appendFileSync(source, 'changed'); }
      return count;
    });
    expect(runCopy).toThrow('SOURCE_CHANGED_DURING_COPY');
  });

  test('rejects oversized, hardlinked, ancestor-linked and out-of-root files', () => {
    expect(() => copy(source, destination, { sourceRoot: root, maxBytes: 3 })).toThrow('SIZE_LIMIT');
    expect(() => copy(source, destination, { sourceRoot: path.join(root, 'other') })).toThrow('OUTSIDE_ROOT');
    fs.linkSync(source, path.join(root, 'hardlink'));
    expect(runCopy).toThrow('non-hardlinked');
    fs.unlinkSync(path.join(root, 'hardlink'));
    fs.symlinkSync(root, path.join(root, 'link'));
    expect(() => copy(path.join(root, 'link/source'), destination, { sourceRoot: root })).toThrow('ancestor link');
  });

  test('destination ancestor links cannot redirect writes', () => {
    fs.symlinkSync(root, path.join(root, 'link'));
    expect(() => copy(source, path.join(root, 'link/stolen'), { sourceRoot: root })).toThrow('ancestor link');
    expect(fs.existsSync(path.join(root, 'stolen'))).toBe(false);
  });

  test.each(['AUTH/auth.db-wal', 'nested/Setup-Token.txt', 'x/local-auth.json',
    'x/.env.production', 'x/private.PEM', 'x/.ssh/config', 'x/sensor-authority.db',
    'x/credentials.json', 'x/beta-privacy-consent.json', 'x/support.log'])('denies secret path %s', name => {
    expect(isExcludedSourceEntry(name)).toBe(true);
  });

  function writeManifest(relative = 'notes/terrariums.json') {
    fs.mkdirSync(path.join(root, 'notes'));
    const filename = path.join(root, 'notes/terrariums.json');
    fs.writeFileSync(filename, '{"terrariums":[]}');
    const manifest = { version: 1, kind: 'notes-cache', provenance: { boundary: 'entire-artifact', artifactId: 'synthetic' },
      omissions: ['authority-history', 'credentials', 'private-media'],
      selection: [{ path: relative, size: fs.statSync(filename).size, sha256: hashFile(filename, root) }] };
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest));
  }

  test('real filesystem probe refuses mutable directories regardless of manifest claims', () => {
    writeManifest();
    expect(() => immutableFilesystem(root)).toThrow('IMMUTABLE_FILESYSTEM_REQUIRED');
  });

  test('manifest revalidation detects selected-file and manifest tampering', () => {
    writeManifest();
    const artifact = readBundleManifest(root);
    fs.writeFileSync(path.join(root, 'notes/terrariums.json'), 'tampered');
    expect(artifact.revalidate).toThrow('HASH_MISMATCH');
    fs.appendFileSync(path.join(root, 'manifest.json'), ' ');
    expect(artifact.revalidate).toThrow('MANIFEST_CHANGED');
  });

  test.each(['notes/../credentials.json', 'notes/auth/auth.db', 'notes/private.jpg', 'notes/sensor-authority.db'])('manifest cannot authorize unsafe selection %s', relative => {
    writeManifest(relative);
    expect(() => readBundleManifest(root)).toThrow('INVALID_SELECTION');
  });
});
