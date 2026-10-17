'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  materializeError,
  normalizeRestoreLimits,
  assertInspectionPort,
  validateInspection,
  validateManifestBytes,
  validateInspectedClosure,
  verifyExtractedTrees,
  assertPrivateDirectory,
  validateDestinationRoot,
  assertSafeTreeObjects,
  assertSafeContainedPath,
  enumerateExactTree,
  ensureOutputParents,
  ensurePrivateOutputDirectory,
  verifyCompletedOutputClosure,
  outputRootFor,
  hashAbsolutePath,
  writePrivateFile,
  copyBoundedOutput,
  verifyStoredZipManifest,
  writeStoredArchive,
  buildPortableZipFromRestoredApp,
  existsSyncNoFollow,
  unlinkOwnedFile
} = require('../lib/backup-recovery/materialize-files');
const { KNOWN_CONTROL_FILES } = require('../lib/backup-engine-restic-inspection');
const { parseSelectiveManifestBytes } = require('../lib/backup-manifest-v2-validation');
const { createMinimalCaptureFixture } = require('./helpers/backup-recovery-minimal-fixture');
const { createCompletedJobEvidenceFixture, ensurePrivateDir } = require('./helpers/backup-recovery-evidence-fixture');

const tempRoots = [];

function createTempDir(prefix = 'mat-files-safety-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
  }
});

describe('materialize-files invariants, boundary checks, and failure recovery', () => {
  test('covers error, limits, inspection port contracts, and output root resolution defaults', () => {
    const defaultErr = materializeError('unadorned failure');
    expect(defaultErr.message).toBe('unadorned failure');
    expect(defaultErr.code).toBe('RESTORE_FAILED');

    const defaultLimits = normalizeRestoreLimits();
    expect(Number.isSafeInteger(defaultLimits.maxZipBytes)).toBe(true);

    KNOWN_CONTROL_FILES.add('unexpected-control-file.json');
    try {
      expect(() => assertInspectionPort()).toThrow(expect.objectContaining({ code: 'INSPECTION_PORT_INVALID' }));
    } finally {
      KNOWN_CONTROL_FILES.delete('unexpected-control-file.json');
    }
    expect(() => assertInspectionPort()).not.toThrow();

    expect(outputRootFor({ profileDir: '/p', timelapseDir: '/t' }, 'timelapse')).toBe('/t');
    const dest = createTempDir('dest-root-');
    expect(validateDestinationRoot(dest).path).toBe(dest);
  });

  test('enforces restic inspection integrity, timestamps, repository controls, and byte totals', () => {
    const caps = normalizeRestoreLimits(), tag = 'valid-tag';

    expect(() => validateInspection(null, 'app', 'id', tag, caps)).toThrow(expect.objectContaining({ code: 'INSPECTION_INVALID' }));
    expect(() => validateInspection({ nativeId: 'wrong' }, 'app', 'id', tag, caps)).toThrow(expect.objectContaining({ code: 'INSPECTION_INVALID' }));
    expect(() => validateInspection({ nativeId: 'id', nodes: null }, 'app', 'id', tag, caps)).toThrow(expect.objectContaining({ code: 'INSPECTION_INVALID' }));
    expect(() => validateInspection({ nativeId: 'id', nodes: [], fileCount: -1, totalBytes: 0, tags: [tag] }, 'app', 'id', tag, caps)).toThrow(expect.objectContaining({ code: 'INSPECTION_INVALID' }));
    expect(() => validateInspection({ nativeId: 'id', nodes: [], fileCount: 0, totalBytes: -1, tags: [tag] }, 'app', 'id', tag, caps)).toThrow(expect.objectContaining({ code: 'INSPECTION_INVALID' }));
    expect(() => validateInspection({ nativeId: 'id', nodes: [], fileCount: 0, totalBytes: 0, tags: null }, 'app', 'id', tag, caps)).toThrow(expect.objectContaining({ code: 'INSPECTION_INVALID' }));

    expect(() => validateInspection({
      nativeId: 'id', tags: [tag], fileCount: 1, totalBytes: 5,
      nodes: [{ relativePath: 'file.txt', type: 'file', inode: '1', mtime: 'not-a-timestamp', size: 5 }]
    }, 'app', 'id', tag, caps)).toThrow(expect.objectContaining({ code: 'INSPECTION_INVALID', message: 'Restic node mtime is invalid' }));

    expect(() => validateInspection({
      nativeId: 'id', tags: [tag], fileCount: 1, totalBytes: 5,
      nodes: [{ relativePath: 'backup-manifest.json', type: 'file', inode: '1', mtime: '2026-10-16T12:00:00.000Z', size: 5 }]
    }, 'media', 'id', tag, caps)).toThrow(expect.objectContaining({ code: 'INSPECTION_INVALID', message: 'Media repository contains an app control file' }));

    const baseNode = { relativePath: 'backup-manifest.json', type: 'file', inode: '1', mtime: '2026-10-16T12:00:00.000Z', size: 10 };
    expect(() => validateInspection({ nativeId: 'id', tags: [tag], fileCount: 2, totalBytes: 10, nodes: [baseNode] }, 'app', 'id', tag, caps))
      .toThrow('totals differ from normalized nodes');

    const n1 = { relativePath: 'backup-manifest.json', type: 'file', inode: '1', mtime: '2026-10-16T12:00:00.000Z', size: 80 };
    const n2 = { relativePath: 'notes/terrariums.json', type: 'file', inode: '2', mtime: '2026-10-16T12:00:00.000Z', size: 80 };
    expect(() => validateInspection({ nativeId: 'id', tags: [tag], fileCount: 2, totalBytes: 160, nodes: [n1, n2] }, 'app', 'id', tag, { maxFileBytes: 100, maxTotalBytes: 50 }))
      .toThrow('totals differ from normalized nodes');

    expect(() => validateInspection({
      nativeId: 'id', tags: [tag], fileCount: 1, totalBytes: 10,
      nodes: [{ relativePath: 'other.txt', type: 'file', inode: '1', mtime: '2026-10-16T12:00:00.000Z', size: 10 }]
    }, 'app', 'id', tag, caps)).toThrow(expect.objectContaining({ code: 'INSPECTION_CLOSURE_MISMATCH', message: 'App snapshot must contain exactly one portable-manifest control' }));
  });

  test('validates manifest bytes against point cutoff, selective schema, and archive quotas', async () => {
    const base = createTempDir('manifest-safety-');
    const fixture = await createMinimalCaptureFixture(base, {});
    const mBytes = fs.readFileSync(path.join(fixture.appStagingDir, 'backup-manifest.json'));
    const manifest = parseSelectiveManifestBytes(mBytes), limits = fixture.limits;

    const malformedBytes = Buffer.from('{ malformed');
    const malformedPoint = { sourceCutoff: manifest.generated_at, manifestSha256: crypto.createHash('sha256').update(malformedBytes).digest('hex') };
    expect(() => validateManifestBytes(malformedBytes, malformedPoint, limits)).toThrow('Portable manifest is invalid:');

    const cutoffBytes = Buffer.from(JSON.stringify({ ...manifest, generated_at: '2026-10-15T00:00:00.000Z' }));
    const cutoffPoint = { sourceCutoff: manifest.generated_at, manifestSha256: crypto.createHash('sha256').update(cutoffBytes).digest('hex') };
    expect(() => validateManifestBytes(cutoffBytes, cutoffPoint, limits)).toThrow(expect.objectContaining({ code: 'POINT_MANIFEST_BINDING_MISMATCH' }));

    const incompleteBytes = Buffer.from(JSON.stringify({
      format: 'terrarium-tracker-backup', version: 2, archive_scope: 'selective',
      generated_at: manifest.generated_at, files: [{ path: 'notes/terrariums.json', size: 10, sha256: '0'.repeat(64) }]
    }));
    const incompletePoint = { sourceCutoff: manifest.generated_at, manifestSha256: crypto.createHash('sha256').update(incompleteBytes).digest('hex') };
    expect(() => validateManifestBytes(incompleteBytes, incompletePoint, limits)).toThrow(expect.objectContaining({ code: 'PORTABLE_MANIFEST_INVALID' }));

    const noDlaBytes = Buffer.from(JSON.stringify({
      ...manifest, sensor_authority: null,
      selection: { ...manifest.selection, categories: manifest.selection.categories.filter(c => c !== 'sensor_authority') },
      categories: manifest.categories.map(c => c.id === 'sensor_authority' ? { id: 'sensor_authority', status: 'unavailable', reason: 'disabled' } : c)
    }));
    const noDlaPoint = { sourceCutoff: manifest.generated_at, manifestSha256: crypto.createHash('sha256').update(noDlaBytes).digest('hex') };
    expect(() => validateManifestBytes(noDlaBytes, noDlaPoint, limits)).toThrow(expect.objectContaining({ code: 'DLA_MANIFEST_REQUIRED' }));

    const excessiveFiles = [...manifest.files];
    for (let i = 0; i < 4985; i += 1) {
      excessiveFiles.push({ path: `notes/terra-1/photos/photo-${i}.jpg`, category: 'uploads', terrarium_id: 'terra-1', size: 1, sha256: '0'.repeat(64), transform: 'verbatim' });
    }
    const excessiveBytes = Buffer.from(JSON.stringify({ ...manifest, files: excessiveFiles }));
    const excessivePoint = { sourceCutoff: manifest.generated_at, manifestSha256: crypto.createHash('sha256').update(excessiveBytes).digest('hex') };
    expect(() => validateManifestBytes(excessiveBytes, excessivePoint, limits)).toThrow(expect.objectContaining({ code: 'PORTABLE_MANIFEST_INVALID' }));

    let isolatedMat;
    jest.isolateModules(() => {
      jest.doMock('../lib/backup-manifest-v2-validation', () => ({
        ...jest.requireActual('../lib/backup-manifest-v2-validation'),
        parseSelectiveManifestBytes: () => { const err = new Error('Parser exploded without a code'); err.code = undefined; throw err; }
      }));
      isolatedMat = require('../lib/backup-recovery/materialize-files');
    });
    const validPoint = { sourceCutoff: manifest.generated_at, manifestSha256: crypto.createHash('sha256').update(mBytes).digest('hex') };
    expect(() => isolatedMat.validateManifestBytes(mBytes, validPoint, limits)).toThrow(expect.objectContaining({ code: 'PORTABLE_MANIFEST_INVALID' }));
  });

  test('validates inspected closure against file sizes, category classification, and media formats', async () => {
    const base = createTempDir('closure-safety-');
    const fixture = await createMinimalCaptureFixture(base, {});
    const mBytes = fs.readFileSync(path.join(fixture.appStagingDir, 'backup-manifest.json'));
    const manifest = parseSelectiveManifestBytes(mBytes);
    const common = { point: fixture.point, manifest, manifestBytes: mBytes, appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection, limits: fixture.limits };

    expect(() => validateInspectedClosure()).toThrow();

    const notesFile = manifest.files.find(f => f.path === 'notes/terrariums.json');
    const alteredAppInspection = {
      ...fixture.appInspection,
      nodes: fixture.appInspection.nodes.map(n => n.relativePath === 'notes/terrariums.json' ? { ...n, size: notesFile.size + 1 } : n),
      totalBytes: fixture.appInspection.totalBytes + 1
    };
    expect(() => validateInspectedClosure({ ...common, appInspection: alteredAppInspection })).toThrow(expect.objectContaining({ code: 'INSPECTION_CLOSURE_MISMATCH' }));

    const noNotesApp = {
      ...fixture.appInspection,
      nodes: fixture.appInspection.nodes.filter(n => n.relativePath !== 'notes/terrariums.json'),
      fileCount: fixture.appInspection.fileCount - 1, totalBytes: fixture.appInspection.totalBytes - notesFile.size
    };
    expect(() => validateInspectedClosure({ ...common, appInspection: noNotesApp })).toThrow(expect.objectContaining({ code: 'INSPECTION_CLOSURE_MISMATCH' }));

    const dlaNode = fixture.appInspection.nodes.find(n => n.relativePath === 'sensor-authority/manifest.json');
    const noDlaApp = {
      ...fixture.appInspection,
      nodes: fixture.appInspection.nodes.filter(n => n.relativePath !== 'sensor-authority/manifest.json'),
      fileCount: fixture.appInspection.fileCount - 1, totalBytes: fixture.appInspection.totalBytes - dlaNode.size
    };
    expect(() => validateInspectedClosure({ ...common, appInspection: noDlaApp })).toThrow(expect.objectContaining({ code: 'INSPECTION_CLOSURE_MISMATCH' }));

    const contNode = fixture.appInspection.nodes.find(n => n.relativePath === 'keeper-continuity/events.json');
    const noContApp = {
      ...fixture.appInspection,
      nodes: fixture.appInspection.nodes.filter(n => n.relativePath !== 'keeper-continuity/events.json'),
      fileCount: fixture.appInspection.fileCount - 1, totalBytes: fixture.appInspection.totalBytes - contNode.size
    };
    expect(() => validateInspectedClosure({ ...common, appInspection: noContApp })).toThrow(expect.objectContaining({ code: 'INSPECTION_CLOSURE_MISMATCH' }));

    const outsideMedia = {
      ...fixture.mediaInspection,
      nodes: [...fixture.mediaInspection.nodes, { relativePath: 'other-media/frame.jpg', type: 'file', size: 10, inode: '99991', mtime: manifest.generated_at }],
      fileCount: fixture.mediaInspection.fileCount + 1, totalBytes: fixture.mediaInspection.totalBytes + 10
    };
    expect(() => validateInspectedClosure({ ...common, mediaInspection: outsideMedia })).toThrow(expect.objectContaining({ code: 'INSPECTION_CLOSURE_MISMATCH' }));

    const forbiddenMedia = {
      ...fixture.mediaInspection,
      nodes: [...fixture.mediaInspection.nodes, { relativePath: 'timelapse/node_modules/frame.jpg', type: 'file', size: 10, inode: '99992', mtime: manifest.generated_at }],
      fileCount: fixture.mediaInspection.fileCount + 1, totalBytes: fixture.mediaInspection.totalBytes + 10
    };
    expect(() => validateInspectedClosure({ ...common, mediaInspection: forbiddenMedia })).toThrow(expect.objectContaining({ code: 'MEDIA_PATH_FORBIDDEN' }));

    const unsupportedFormatMedia = {
      ...fixture.mediaInspection,
      nodes: [...fixture.mediaInspection.nodes, { relativePath: 'timelapse/frame.png', type: 'file', size: 10, inode: '99993', mtime: manifest.generated_at }],
      fileCount: fixture.mediaInspection.fileCount + 1, totalBytes: fixture.mediaInspection.totalBytes + 10
    };
    expect(() => validateInspectedClosure({ ...common, mediaInspection: unsupportedFormatMedia })).toThrow(expect.objectContaining({ code: 'MEDIA_FORMAT_UNSUPPORTED' }));
  });

  test('verifies extracted tree integrity, per-file sizes, checksums, and manifest bindings', async () => {
    const base = createTempDir('verify-tree-');
    const fixture = await createMinimalCaptureFixture(base, {});
    const mBytes = fs.readFileSync(path.join(fixture.appStagingDir, 'backup-manifest.json'));
    const manifest = parseSelectiveManifestBytes(mBytes);
    const closure = validateInspectedClosure({
      point: fixture.point, manifest, manifestBytes: mBytes,
      appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection, limits: fixture.limits
    });

    const trees = verifyExtractedTrees({
      extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir,
      closure, manifest, manifestBytes: mBytes, limits: fixture.limits
    });
    expect(trees.appTree).toBeDefined();

    const alteredClosure = {
      ...closure,
      app: { ...closure.app, files: closure.app.files.map(n => n.relativePath === 'backup-manifest.json' ? { ...n, size: n.size + 1 } : n) }
    };
    expect(() => verifyExtractedTrees({
      extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir,
      closure: alteredClosure, manifest, manifestBytes: mBytes, limits: fixture.limits
    })).toThrow(expect.objectContaining({ code: 'FILE_SIZE_MISMATCH' }));

    const badChecksumManifest = {
      ...manifest,
      files: manifest.files.map(f => f.path === 'notes/terrariums.json' ? { ...f, sha256: '0'.repeat(64) } : f)
    };
    expect(() => verifyExtractedTrees({
      extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir,
      closure, manifest: badChecksumManifest, manifestBytes: mBytes, limits: fixture.limits
    })).toThrow(expect.objectContaining({ code: 'CHECKSUM_MISMATCH' }));

    const alteredPointClosure = { ...closure, point: { ...closure.point, manifestSha256: '0'.repeat(64) } };
    expect(() => verifyExtractedTrees({
      extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir,
      closure: alteredPointClosure, manifest, manifestBytes: mBytes, limits: fixture.limits
    })).toThrow(expect.objectContaining({ code: 'MANIFEST_HASH_MISMATCH' }));
  });

  test('enforces private directory permissions, contained path safety, and tree object invariants', () => {
    const base = createTempDir('dir-safety-');
    expect(() => assertPrivateDirectory('relative/path')).toThrow(expect.objectContaining({ code: 'RESTORE_PATH_INVALID' }));

    const regularFile = path.join(base, 'file.txt');
    fs.writeFileSync(regularFile, 'data', { mode: 0o600 });
    expect(() => assertPrivateDirectory(regularFile)).toThrow(expect.objectContaining({ code: 'RESTORE_PATH_UNSAFE' }));
    expect(() => assertPrivateDirectory(base, fs, true)).toThrow(expect.objectContaining({ code: 'DESTINATION_NOT_EMPTY' }));

    expect(() => assertSafeTreeObjects(regularFile)).toThrow(expect.objectContaining({ code: 'RESTORE_TREE_UNSAFE', message: 'Restore tree root is unsafe' }));
    const symlinkDir = path.join(base, 'symlink-dir');
    fs.symlinkSync(base, symlinkDir);
    expect(() => assertSafeTreeObjects(symlinkDir)).toThrow(expect.objectContaining({ code: 'RESTORE_TREE_UNSAFE', message: 'Restore tree root is unsafe' }));

    const cleanTree = path.join(base, 'clean-tree');
    fs.mkdirSync(cleanTree, { mode: 0o700 });
    const cleanSub = path.join(cleanTree, 'nested');
    fs.mkdirSync(cleanSub, { mode: 0o700 });
    const safeRegular = path.join(cleanSub, 'item.bin');
    fs.writeFileSync(safeRegular, 'item', { mode: 0o600 });
    expect(() => assertSafeTreeObjects(cleanTree)).not.toThrow();

    const symInside = path.join(cleanSub, 'link.bin');
    fs.symlinkSync(safeRegular, symInside);
    expect(() => assertSafeTreeObjects(cleanTree)).toThrow(expect.objectContaining({ code: 'RESTORE_TREE_UNSAFE' }));
    fs.unlinkSync(symInside);

    const hardlinkInside = path.join(cleanSub, 'hardlink.bin');
    fs.linkSync(safeRegular, hardlinkInside);
    expect(() => assertSafeTreeObjects(cleanTree)).toThrow(expect.objectContaining({ code: 'RESTORE_TREE_UNSAFE' }));
    fs.unlinkSync(hardlinkInside);

    expect(assertSafeContainedPath(cleanTree, 'nested/item.bin').path).toBe(safeRegular);
    expect(() => assertSafeContainedPath(cleanTree, 'nested/item.bin/child.bin')).toThrow(expect.objectContaining({ code: 'RESTORE_SOURCE_PATH_UNSAFE' }));
  });

  test('validates exact tree enumeration limits, directory closures, and output parent creation', () => {
    const base = createTempDir('tree-enum-');
    const treeDir = path.join(base, 'tree');
    fs.mkdirSync(treeDir, { mode: 0o700 });
    const f1 = path.join(treeDir, 'f1.txt');
    fs.writeFileSync(f1, Buffer.alloc(10), { mode: 0o600 });
    const f2 = path.join(treeDir, 'f2.txt');
    fs.writeFileSync(f2, Buffer.alloc(10), { mode: 0o600 });

    expect(enumerateExactTree(treeDir, ['f1.txt', 'f2.txt']).files.size).toBe(2);
    expect(() => enumerateExactTree(treeDir, ['f1.txt', 'f2.txt'], { limits: { maxFileBytes: 5, maxTotalBytes: 100 } }))
      .toThrow(expect.objectContaining({ code: 'RESTORE_LIMIT_EXCEEDED' }));
    expect(() => enumerateExactTree(treeDir, ['f1.txt'])).toThrow(expect.objectContaining({ code: 'RESTORE_TREE_CLOSURE_MISMATCH' }));

    const subDir = path.join(treeDir, 'sub');
    fs.mkdirSync(subDir, { mode: 0o700 });
    fs.writeFileSync(path.join(subDir, 'f3.txt'), 'sub', { mode: 0o600 });
    expect(() => enumerateExactTree(treeDir, ['f1.txt', 'f2.txt', 'sub/f3.txt'], { expectedDirs: new Set() }))
      .toThrow(expect.objectContaining({ code: 'RESTORE_TREE_CLOSURE_MISMATCH' }));

    expect(() => enumerateExactTree(treeDir, ['f1.txt', 'f2.txt', 'sub/f3.txt'], { limits: { maxFileBytes: 10, maxTotalBytes: 1 } }))
      .toThrow(expect.objectContaining({ code: 'RESTORE_LIMIT_EXCEEDED' }));

    const allowedTree = path.join(base, 'allowed-tree');
    fs.mkdirSync(allowedTree, { mode: 0o700 });
    const allowedSub = path.join(allowedTree, 'sub');
    fs.mkdirSync(allowedSub, { mode: 0o700 });
    fs.mkdirSync(path.join(allowedSub, 'extra'), { mode: 0o700 });
    fs.writeFileSync(path.join(allowedTree, 'f1.txt'), Buffer.alloc(10), { mode: 0o600 });
    expect(enumerateExactTree(allowedTree, ['f1.txt'], { allowedDirs: ['sub/extra'] }).directories.has('sub/extra')).toBe(true);

    const symTree = path.join(base, 'sym-tree');
    fs.mkdirSync(symTree, { mode: 0o700 });
    const symReal = path.join(symTree, 'real.txt');
    fs.writeFileSync(symReal, 'data', { mode: 0o600 });
    fs.symlinkSync(symReal, path.join(symTree, 'link.txt'));
    expect(() => enumerateExactTree(symTree, ['real.txt', 'link.txt'])).toThrow(expect.objectContaining({ code: 'RESTORE_TREE_UNSAFE' }));

    expect(ensureOutputParents(base, 'level1/level2/file.txt')).toBe(path.join(base, 'level1', 'level2'));
    const errorThrowingFs = { ...fs, mkdirSync() { const err = new Error('Disk full'); err.code = 'EACCES'; throw err; } };
    expect(() => ensureOutputParents(base, 'err/file.txt', errorThrowingFs)).toThrow('Disk full');

    const unsafeIntermediate = path.join(base, 'unsafe-parent');
    fs.mkdirSync(unsafeIntermediate, { mode: 0o755 });
    fs.chmodSync(unsafeIntermediate, 0o755);
    expect(() => ensureOutputParents(base, 'unsafe-parent/sub/file.txt')).toThrow(expect.objectContaining({ code: 'RESTORE_OUTPUT_UNSAFE' }));
  });

  test('covers private file writes, sync error handling, and bounded hashing/copying defaults', () => {
    const base = createTempDir('fs-write-');

    const safeFile = path.join(base, 'private.bin');
    writePrivateFile(safeFile, Buffer.from('payload'));
    expect(fs.existsSync(safeFile)).toBe(true);

    const failFile = path.join(base, 'fail.bin');
    const writeFsyncErrorFs = { ...fs, fsyncSync() { throw new Error('disk sync failure'); } };
    expect(() => writePrivateFile(failFile, Buffer.from('payload'), writeFsyncErrorFs)).toThrow('disk sync failure');

    const doubleFailFile = path.join(base, 'double-fail.bin');
    const bothErrorFs = { ...fs, fsyncSync() { throw new Error('fsync failure'); }, closeSync() { throw new Error('close failure'); } };
    expect(() => writePrivateFile(doubleFailFile, Buffer.from('payload'), bothErrorFs)).toThrow(expect.any(AggregateError));

    const closeFailFile = path.join(base, 'close-fail.bin');
    let closeThrown = false;
    const closeErrorOnlyFs = {
      ...fs,
      closeSync(fd) { if (!closeThrown) { closeThrown = true; throw new Error('isolated close failure'); } return fs.closeSync(fd); }
    };
    expect(() => writePrivateFile(closeFailFile, Buffer.from('payload'), closeErrorOnlyFs)).toThrow('isolated close failure');

    const hashInfo = hashAbsolutePath(safeFile);
    expect(hashInfo.sha256).toMatch(/^[0-9a-f]{64}$/);

    const destDir = path.join(base, 'copied-dest');
    fs.mkdirSync(destDir, { mode: 0o700 });
    const copied = copyBoundedOutput({
      sourceRoot: base, item: { relativePath: 'private.bin', size: 7, sha256: hashInfo.sha256 },
      destinationRoot: destDir, relativePath: 'out.bin', maxBytes: 100, check: () => {}
    });
    expect(copied.size).toBe(7);
  });

  test('guards file-backed ZIP streaming bounds, destination conflicts, and manifest verifications', async () => {
    const base = createTempDir('archive-safety-');

    await expect(writeStoredArchive()).rejects.toMatchObject({ code: 'ZIP_DESTINATION_REQUIRED' });
    await expect(writeStoredArchive({ entries: [] })).rejects.toMatchObject({ code: 'ZIP_DESTINATION_REQUIRED' });

    await expect(writeStoredArchive({
      entries: [{ name: 'test.bin', buffer: Buffer.alloc(1000) }],
      tmpPath: path.join(base, 'bounded.tmp'), destPath: path.join(base, 'bounded.zip'), limits: { maxTotalBytes: 5 }
    })).rejects.toMatchObject({ code: 'RESTORE_LIMIT_EXCEEDED' });

    await expect(buildPortableZipFromRestoredApp()).rejects.toMatchObject({ code: 'ZIP_DESTINATION_REQUIRED' });
    await expect(buildPortableZipFromRestoredApp({ manifestBytes: 'not a buffer', zipPath: path.join(base, 'test.zip') }))
      .rejects.toMatchObject({ code: 'ZIP_DESTINATION_REQUIRED' });
    await expect(buildPortableZipFromRestoredApp({ manifestBytes: Buffer.from('{}'), zipPath: 'relative/test.zip' }))
      .rejects.toMatchObject({ code: 'ZIP_DESTINATION_REQUIRED' });

    const fixture = await createMinimalCaptureFixture(base, {});
    const mBytes = fs.readFileSync(path.join(fixture.appStagingDir, 'backup-manifest.json'));
    const manifest = parseSelectiveManifestBytes(mBytes);
    const conflictZip = path.join(base, 'existing.zip');
    fs.writeFileSync(conflictZip, 'already present', { mode: 0o600 });
    await expect(buildPortableZipFromRestoredApp({
      extractedAppDir: fixture.appStagingDir, manifest, manifestBytes: mBytes, zipPath: conflictZip, limits: fixture.limits
    })).rejects.toMatchObject({ code: 'RESTORE_OUTPUT_CONFLICT' });

    const safeZip = path.join(base, 'safe-output.zip');
    const built = await buildPortableZipFromRestoredApp({
      extractedAppDir: fixture.appStagingDir, manifestBytes: mBytes, zipPath: safeZip, limits: fixture.limits
    });
    expect(built.path).toBe(safeZip);

    const targetNote = path.join(fixture.appStagingDir, 'notes/terrariums.json');
    fs.writeFileSync(targetNote, 'tampered notes content', { mode: 0o600 });
    await expect(buildPortableZipFromRestoredApp({
      extractedAppDir: fixture.appStagingDir, manifest, manifestBytes: mBytes, zipPath: path.join(base, 'tampered.zip'), limits: fixture.limits
    })).rejects.toMatchObject({ code: 'CHECKSUM_MISMATCH' });

    expect(() => verifyStoredZipManifest({
      manifest, manifestBytes: mBytes, entries: [{ name: 'backup-manifest.json' }], limits: fixture.limits
    })).toThrow(expect.objectContaining({ code: 'PORTABLE_MANIFEST_INVALID' }));

    let isolatedMat;
    jest.isolateModules(() => {
      jest.doMock('../lib/backup-manifest-v2-validation', () => ({
        ...jest.requireActual('../lib/backup-manifest-v2-validation'),
        validateSelectiveManifest: () => ({ valid: true, value: {} }),
        getAuthorityManifestInventory: () => ({ paths: new Set(['backup-manifest.json']), bytes: 0 })
      }));
      isolatedMat = require('../lib/backup-recovery/materialize-files');
    });

    await expect(isolatedMat.buildPortableZipFromRestoredApp({
      extractedAppDir: fixture.appStagingDir, manifest: { files: [] }, manifestBytes: mBytes, zipPath: path.join(base, 'dup.zip'), limits: fixture.limits
    })).rejects.toMatchObject({ code: 'PORTABLE_MANIFEST_INVALID', message: 'Duplicate portable archive entry: backup-manifest.json' });
  });

  test('enforces atomic partial unlink ownership, mode validation, and checksum verification', () => {
    const base = createTempDir('unlink-safety-');

    const missing = path.join(base, 'absent.bin');
    expect(existsSyncNoFollow(missing)).toBe(false);

    const rethrowFs = { lstatSync() { const err = new Error('Permission denied'); err.code = 'EACCES'; throw err; } };
    expect(() => existsSyncNoFollow(missing, rethrowFs)).toThrow('Permission denied');

    const partialPath = path.join(base, 'partial.bin');
    const bytes = Buffer.from('recoverable-bytes');
    fs.writeFileSync(partialPath, bytes, { mode: 0o600 });
    const stat = fs.lstatSync(partialPath, { bigint: true });
    const authenticCheckpoint = {
      dev: String(stat.dev), ino: String(stat.ino), size: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex')
    };

    expect(() => unlinkOwnedFile(partialPath, { ...authenticCheckpoint, dev: '999999999' })).toThrow(expect.objectContaining({ code: 'RESTORE_PARTIAL_UNSAFE' }));
    expect(() => unlinkOwnedFile(partialPath, { ...authenticCheckpoint, ino: '999999999' })).toThrow(expect.objectContaining({ code: 'RESTORE_PARTIAL_UNSAFE' }));

    fs.chmodSync(partialPath, 0o644);
    expect(() => unlinkOwnedFile(partialPath, authenticCheckpoint)).toThrow(expect.objectContaining({ code: 'RESTORE_PARTIAL_UNSAFE' }));
    fs.chmodSync(partialPath, 0o600);

    expect(() => unlinkOwnedFile(partialPath, { ...authenticCheckpoint, sha256: '0'.repeat(64) })).toThrow(expect.objectContaining({ code: 'RESTORE_PARTIAL_INVALID' }));

    unlinkOwnedFile(partialPath, authenticCheckpoint);
    expect(fs.existsSync(partialPath)).toBe(false);
  });

  test('guards private output directory creation and completed output closure invariants', () => {
    const base = createTempDir('output-closure-');
    const fixture = createCompletedJobEvidenceFixture(base);
    ensurePrivateDir(path.join(fixture.paths.notesDir, 'auth'));

    // 1. ensurePrivateOutputDirectory creation and permissions
    const newDir = path.join(base, 'fresh-dir');
    const ensured = ensurePrivateOutputDirectory(newDir);
    expect(ensured.path).toBe(newDir);
    expect(Number(BigInt(fs.lstatSync(newDir).mode) & 0o777n)).toBe(0o700);

    let statCalls = 0;
    const fallbackFs = {
      ...fs,
      lstatSync(target, opts) {
        statCalls += 1;
        if (statCalls === 1) return undefined;
        return fs.lstatSync(target, opts);
      }
    };
    expect(ensurePrivateOutputDirectory(base, { fsImpl: fallbackFs }).stat).toBeDefined();

    // 2. ensurePrivateOutputDirectory with allowCreate: false
    const nonExistent = path.join(base, 'absent-dir');
    expect(() => ensurePrivateOutputDirectory(nonExistent, { allowCreate: false })).toThrow(expect.objectContaining({ code: 'ENOENT' }));

    // 3. ensurePrivateOutputDirectory requireEmpty conflict
    fs.writeFileSync(path.join(newDir, 'artifact.bin'), 'payload');
    expect(() => ensurePrivateOutputDirectory(newDir, { requireEmpty: true })).toThrow(expect.objectContaining({ code: 'RESTORE_OUTPUT_CONFLICT' }));

    // 4. verifyCompletedOutputClosure with observations and repair journal allowed directories
    const manifestWithJournal = {
      ...fixture.manifest,
      files: [
        ...fixture.manifest.files,
        { path: 'notes/terra-1/observations/2026-10-16-observations.jsonl', size: 10, sha256: '0'.repeat(64) },
        { path: 'notes/terra-1/enclosure_baseline.json', size: 10, sha256: '0'.repeat(64) }
      ]
    };
    ensurePrivateDir(path.join(fixture.paths.notesDir, 'terra-1/observations/.locks'));
    ensurePrivateDir(path.join(fixture.paths.notesDir, 'terra-1/enclosure_baseline.json.restore-repair-journals'));
    fs.writeFileSync(path.join(fixture.paths.notesDir, 'terra-1/observations/2026-10-16-observations.jsonl'), Buffer.alloc(10), { mode: 0o600 });
    fs.writeFileSync(path.join(fixture.paths.notesDir, 'terra-1/enclosure_baseline.json'), Buffer.alloc(10), { mode: 0o600 });

    const closureArgs = {
      paths: fixture.paths, manifest: manifestWithJournal, profileNodes: [], mediaNodes: [],
      recoveryId: fixture.job.recoveryId, limits: fixture.limits
    };
    expect(() => verifyCompletedOutputClosure(closureArgs)).not.toThrow();

    // 5. Future live authority directory must remain empty
    const strayAuthority = path.join(fixture.paths.authorityDir, 'unauthorized.bin');
    fs.writeFileSync(strayAuthority, 'data');
    expect(() => verifyCompletedOutputClosure(closureArgs)).toThrow(expect.objectContaining({
      code: 'RESTORE_OUTPUT_CLOSURE_MISMATCH',
      message: 'Future live authority root must remain empty during restore verification'
    }));
    fs.unlinkSync(strayAuthority);

    // 6. Sensor-history root contains unowned or foreign entry
    const strayHistory = path.join(fixture.historyRoot, 'foreign-recovery');
    fs.writeFileSync(strayHistory, 'data');
    expect(() => verifyCompletedOutputClosure(closureArgs)).toThrow(expect.objectContaining({
      code: 'RESTORE_OUTPUT_CLOSURE_MISMATCH',
      message: 'Sensor-history root contains an unowned recovery entry'
    }));
    fs.unlinkSync(strayHistory);

    // 7. Managed history database path differs from fixed sibling root
    expect(() => verifyCompletedOutputClosure({
      ...closureArgs,
      paths: { ...fixture.paths, historyDbPath: '/tmp/wrong/dla.sqlite' }
    })).toThrow(expect.objectContaining({
      code: 'RESTORE_OUTPUT_CLOSURE_MISMATCH',
      message: 'Managed history database path differs from its fixed sibling root'
    }));

    // 8. Installation state contains unknown output
    const strayState = path.join(fixture.paths.installationStateDir, 'extra.json');
    fs.writeFileSync(strayState, 'data');
    expect(() => verifyCompletedOutputClosure(closureArgs)).toThrow(expect.objectContaining({
      code: 'RESTORE_OUTPUT_CLOSURE_MISMATCH',
      message: 'Installation state contains an unknown output'
    }));
    fs.unlinkSync(strayState);

    // 9. Recovery evidence contains unknown entry
    const strayEvidence = path.join(fixture.evidenceDir, 'extra-evidence.json');
    fs.writeFileSync(strayEvidence, 'data');
    expect(() => verifyCompletedOutputClosure(closureArgs)).toThrow(expect.objectContaining({
      code: 'RESTORE_OUTPUT_CLOSURE_MISMATCH',
      message: 'Recovery evidence contains an unknown entry'
    }));
    fs.unlinkSync(strayEvidence);
  });
});
