'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');
const { createBoundDlaFixture } = require('../helpers/bw07-two-server-dla');
const {
  readDlaRestoreBinding,
  readVerifiedDlaIdentity,
  readVerifiedDlaSourceIdentity,
  hashPrivateArtifactTree
} = require('../../lib/sensor-recovery-runtime/provenance');

function statWith(stat, fields) {
  const copy = Object.create(Object.getPrototypeOf(stat));
  Object.assign(copy, stat, fields);
  return copy;
}

describe('R1 coverage: restore bindings and immutable artifact files', () => {
  let root;
  let source;
  let bound;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-cov-provenance-'));
    fs.chmodSync(root, 0o700);
    source = new Database(':memory:');
    createDlaSchema(source);
    bound = createBoundDlaFixture(source, root);
  });

  afterEach(() => {
    if (bound) bound.close();
    if (source && source.open) source.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('restore binding rejects relative and wrongly named DLA paths', () => {
    expect(() => readDlaRestoreBinding('relative')).toThrow(/absolute and normalized/);
    expect(() => readDlaRestoreBinding(path.join(path.dirname(bound.dlaPath), 'other.sqlite')))
      .toThrow(/must name the bound dla.sqlite file/);
    expect(readDlaRestoreBinding(bound.dlaPath)).toEqual({
      recoveryId: bound.sourceIdentity.recoveryId,
      archiveSha256: bound.sourceIdentity.archiveSha256,
      jobId: bound.sourceIdentity.jobId
    });
    expect(() => readVerifiedDlaIdentity(bound.dla, path.join(root, 'elsewhere.sqlite')))
      .toThrow(/handle path differs from its canonical database path/);
    expect(readVerifiedDlaIdentity(bound.dla, bound.dlaPath)).toEqual(bound.sourceIdentity);
    expect(readVerifiedDlaSourceIdentity(bound.dla, bound.dlaPath)).toEqual(bound.sourceIdentity);
    expect(() => readVerifiedDlaIdentity(null, bound.dlaPath)).toThrow(/handle is required/);
    expect(() => readVerifiedDlaIdentity({ prepare() {} }, bound.dlaPath)).toThrow(/pragmas are unavailable/);
    expect(() => readVerifiedDlaIdentity({ prepare() {}, pragma: () => [] }, bound.dlaPath))
      .toThrow(/does not reference the bound file/);
    const noFollowFs = Object.create(fs);
    Object.defineProperty(noFollowFs, 'constants', { value: { ...fs.constants, O_NOFOLLOW: 0 } });
    expect(readDlaRestoreBinding(bound.dlaPath, { fs: noFollowFs })).toMatchObject({
      recoveryId: bound.sourceIdentity.recoveryId, jobId: bound.sourceIdentity.jobId
    });
  });

  test('oversized and malformed private restore bindings fail closed', () => {
    const bindingPath = path.join(path.dirname(bound.dlaPath), 'target-binding.json');
    const valid = fs.readFileSync(bindingPath);
    fs.writeFileSync(bindingPath, Buffer.alloc(4097, 0x20), { mode: 0o600 });
    expect(() => readDlaRestoreBinding(bound.dlaPath)).toThrow(/target binding identity changed during open/);
    fs.writeFileSync(bindingPath, valid, { mode: 0o600 });
    const doc = JSON.parse(valid.toString('utf8'));
    doc.bound_at_utc = 'not-a-time';
    fs.writeFileSync(bindingPath, JSON.stringify(doc), { mode: 0o600 });
    expect(() => readDlaRestoreBinding(bound.dlaPath)).toThrow(/target binding is invalid/);
  });

  test('bound DLA directory name must equal its private recovery identity', () => {
    const wrongDir = path.join(root, 'wrong-recovery-directory');
    fs.mkdirSync(wrongDir, { mode: 0o700 });
    const wrongDla = path.join(wrongDir, 'dla.sqlite');
    fs.copyFileSync(bound.dlaPath, wrongDla);
    fs.chmodSync(wrongDla, 0o600);
    const originalBinding = path.join(path.dirname(bound.dlaPath), 'target-binding.json');
    fs.copyFileSync(originalBinding, path.join(wrongDir, 'target-binding.json'));
    fs.chmodSync(path.join(wrongDir, 'target-binding.json'), 0o600);
    expect(() => readDlaRestoreBinding(wrongDla)).toThrow(/does not match its recovery binding/);
  });

  test('restore binding replacement during descriptor read is rejected', () => {
    const bindingPath = path.join(path.dirname(bound.dlaPath), 'target-binding.json');
    const racingFs = Object.create(fs);
    racingFs.readFileSync = descriptor => {
      const bytes = fs.readFileSync(descriptor);
      if (typeof descriptor === 'number') {
        const moved = `${bindingPath}.old`;
        fs.renameSync(bindingPath, moved);
        fs.writeFileSync(bindingPath, bytes, { mode: 0o600 });
      }
      return bytes;
    };
    expect(() => readDlaRestoreBinding(bound.dlaPath, { fs: racingFs }))
      .toThrow(/identity|permissions|regular single-link/);
  });

  test('restore binding read rejects oversized bytes returned from an opened descriptor', () => {
    const oversizedReadFs = Object.create(fs);
    oversizedReadFs.readFileSync = descriptor => typeof descriptor === 'number'
      ? Buffer.alloc(4097, 0x20)
      : fs.readFileSync(descriptor);
    expect(() => readDlaRestoreBinding(bound.dlaPath, { fs: oversizedReadFs }))
      .toThrow(/changed or exceeds its size limit/);
  });

  test('artifact reader rejects unsafe names, absent entries, and bytes swapped after hashing', () => {
    const artifactRoot = path.join(root, 'artifacts');
    fs.mkdirSync(artifactRoot, { mode: 0o700 });
    fs.writeFileSync(path.join(artifactRoot, 'archive-manifest.json'), '{}', { mode: 0o600, flag: 'wx' });
    const chunk = path.join(artifactRoot, 'chunk.bin');
    fs.writeFileSync(chunk, 'original', { mode: 0o600, flag: 'wx' });
    const verified = hashPrivateArtifactTree(artifactRoot);
    expect(() => verified.readChunk('../chunk.bin')).toThrow(/path is invalid/);
    expect(() => verified.readChunk('')).toThrow(/path is invalid/);
    expect(() => verified.readChunk('/absolute')).toThrow(/path is invalid/);
    expect(() => verified.readChunk('missing.bin')).toThrow(/absent from the verified file tree/);
    const noFollowFs = Object.create(fs);
    Object.defineProperty(noFollowFs, 'constants', { value: { ...fs.constants, O_NOFOLLOW: 0 } });
    const compatibleReader = hashPrivateArtifactTree(artifactRoot, { fs: noFollowFs });
    expect(compatibleReader.readChunk('chunk.bin')).toEqual(Buffer.from('original'));
    fs.writeFileSync(chunk, 'modified', { mode: 0o600 });
    expect(() => verified.readChunk('chunk.bin')).toThrow(/changed after hashing/);
  });

  test('artifact tree rejects links, a missing manifest, and oversized manifests', () => {
    const missing = path.join(root, 'missing-manifest');
    fs.mkdirSync(missing, { mode: 0o700 });
    expect(() => hashPrivateArtifactTree(missing)).toThrow(/missing archive-manifest/);

    const linked = path.join(root, 'linked-artifacts');
    fs.mkdirSync(linked, { mode: 0o700 });
    fs.writeFileSync(path.join(linked, 'archive-manifest.json'), '{}', { mode: 0o600 });
    fs.symlinkSync(path.join(root, 'outside'), path.join(linked, 'linked.bin'));
    expect(() => hashPrivateArtifactTree(linked)).toThrow(/symbolic links/);
    fs.unlinkSync(path.join(linked, 'linked.bin'));

    const oversized = path.join(root, 'oversized-manifest');
    fs.mkdirSync(oversized, { mode: 0o700 });
    fs.writeFileSync(path.join(oversized, 'archive-manifest.json'), Buffer.alloc(2 * 1024 * 1024 + 1), { mode: 0o600 });
    expect(() => hashPrivateArtifactTree(oversized)).toThrow(/manifest exceeds its byte limit/);
  });

  test('artifact tree enforces the aggregate byte quota across individually bounded chunks', () => {
    const artifactRoot = path.join(root, 'quota-artifacts');
    fs.mkdirSync(artifactRoot, { mode: 0o700 });
    fs.writeFileSync(path.join(artifactRoot, 'archive-manifest.json'), '{}', { mode: 0o600 });
    for (let index = 0; index < 11; index += 1) {
      fs.writeFileSync(path.join(artifactRoot, `chunk-${String(index).padStart(2, '0')}.bin`), '', { mode: 0o600 });
    }
    const chunkSize = 50 * 1024 * 1024;
    const chunkBytes = Buffer.alloc(chunkSize);
    const openedPaths = new Map();
    const quotaFs = Object.create(fs);
    quotaFs.openSync = (filePath, ...args) => {
      const descriptor = fs.openSync(filePath, ...args);
      openedPaths.set(descriptor, filePath);
      return descriptor;
    };
    quotaFs.lstatSync = filePath => {
      const stat = fs.lstatSync(filePath);
      return path.basename(filePath).startsWith('chunk-') ? statWith(stat, { size: chunkSize }) : stat;
    };
    quotaFs.fstatSync = descriptor => {
      const stat = fs.fstatSync(descriptor);
      return path.basename(openedPaths.get(descriptor) || '').startsWith('chunk-')
        ? statWith(stat, { size: chunkSize }) : stat;
    };
    quotaFs.readFileSync = (descriptor, ...args) => path.basename(openedPaths.get(descriptor) || '').startsWith('chunk-')
      ? chunkBytes : fs.readFileSync(descriptor, ...args);
    expect(() => hashPrivateArtifactTree(artifactRoot, { fs: quotaFs })).toThrow(/total byte limit/);
  });

  test('artifact tree caps entry count before opening any of the files', () => {
    const artifactRoot = path.join(root, 'entry-limit-artifacts');
    fs.mkdirSync(artifactRoot, { mode: 0o700 });
    fs.writeFileSync(path.join(artifactRoot, 'archive-manifest.json'), '{}', { mode: 0o600 });
    for (let index = 0; index < 5000; index += 1) {
      fs.writeFileSync(path.join(artifactRoot, `entry-${String(index).padStart(4, '0')}`), '', { mode: 0o600 });
    }
    expect(() => hashPrivateArtifactTree(artifactRoot)).toThrow(/entry limits/);
  });

  test('artifact hashing detects a name swap and readChunk detects changed bytes on the same inode', () => {
    const artifactRoot = path.join(root, 'artifact-race');
    fs.mkdirSync(artifactRoot, { mode: 0o700 });
    fs.writeFileSync(path.join(artifactRoot, 'archive-manifest.json'), '{}', { mode: 0o600, flag: 'wx' });
    const chunk = path.join(artifactRoot, 'chunk.bin');
    fs.writeFileSync(chunk, 'same-size', { mode: 0o600, flag: 'wx' });
    let calls = 0;
    const alteredReadFs = Object.create(fs);
    alteredReadFs.readFileSync = descriptor => {
      const value = fs.readFileSync(descriptor);
      calls += 1;
      // The first two descriptor reads hash the manifest and chunk. Alter only the
      // returned bytes on the later readChunk operation while file identity is stable.
      return calls === 3 ? Buffer.from('same-sizE') : value;
    };
    const verified = hashPrivateArtifactTree(artifactRoot, { fs: alteredReadFs });
    expect(() => verified.readChunk('chunk.bin')).toThrow(/bytes changed after hashing/);

    const changedIdentityFs = Object.create(fs);
    changedIdentityFs.fstatSync = descriptor => {
      const stat = fs.fstatSync(descriptor);
      return statWith(stat, { dev: stat.dev + 1 });
    };
    expect(() => hashPrivateArtifactTree(artifactRoot, { fs: changedIdentityFs }))
      .toThrow(/identity changed during hashing/);

    const raceRoot = path.join(root, 'artifact-hash-race');
    fs.mkdirSync(raceRoot, { mode: 0o700 });
    fs.writeFileSync(path.join(raceRoot, 'archive-manifest.json'), '{}', { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(path.join(raceRoot, 'chunk.bin'), 'before', { mode: 0o600, flag: 'wx' });
    const racePath = path.join(raceRoot, 'chunk.bin');
    const swapDuringHash = Object.create(fs);
    swapDuringHash.readFileSync = descriptor => {
      const value = fs.readFileSync(descriptor);
      if (typeof descriptor === 'number' && fs.existsSync(racePath)) {
        const current = fs.lstatSync(racePath);
        if (current.size === 6) fs.writeFileSync(racePath, 'after!', { mode: 0o600 });
      }
      return value;
    };
    expect(() => hashPrivateArtifactTree(raceRoot, { fs: swapDuringHash })).toThrow(/bytes changed during hashing/);
  });
});
