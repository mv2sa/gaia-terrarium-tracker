'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  MAX_COMPACT_PROJECTION_BYTES,
  PROJECTION_FILE_NAME,
  serializeCompactProjection,
  hydrateCompactProjection,
  readVerifiedCompactProjection,
  createCompactProjectionDescriptorOwner
} = require('../lib/report-latest-projection');

const snapshotId = 'a'.repeat(64);
function projectionValue() {
  const fact = { id: 'ev_targets_1', label: 'Targets', value: { min_c: 24 }, section: 'Targets' };
  return { manifest: { snapshot_id: snapshotId, evidence_count: 1 }, snapshotId, projectionText: 'evidence', evidenceMap: new Map([[fact.id, fact]]) };
}
function dtoValue() {
  const { evidenceMap, ...dto } = projectionValue();
  return { ...dto, evidenceEntries: [...evidenceMap.values()] };
}
function manifestFor(bytes, overrides = {}) {
  return { scopeId: 'test-enclosure', reportId: 'rep-1', status: 'saved', resultStatus: 200,
    savedAt: '2026-10-12T12:00:00.000Z', projection: { name: PROJECTION_FILE_NAME, size: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex') }, ...overrides };
}
function fsWith({ realpathSync, open } = {}) {
  return new Proxy(fs, {
    get(target, key) {
      if (key === 'realpathSync' && realpathSync) return realpathSync;
      if (key === 'promises' && open) return { ...target.promises, open };
      return Reflect.get(target, key, target);
    }
  });
}
function fileHandleWith(handle, overrides = {}) {
  return new Proxy(handle, {
    get(target, key) {
      if (Object.hasOwn(overrides, key)) return overrides[key];
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

describe('bounded saved report projection transport', () => {
  let root;
  let spoolDir;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-projection-transport-'));
    spoolDir = path.join(root, 'spool');
    fs.mkdirSync(spoolDir, { mode: 0o700 });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('serializes and hydrates only the bounded projection DTO, reconstructing evidence Map once', () => {
    const bytes = serializeCompactProjection(projectionValue());
    expect(bytes.length).toBeLessThan(MAX_COMPACT_PROJECTION_BYTES);
    expect(hydrateCompactProjection(JSON.parse(bytes.toString('utf8')))).toEqual({
      manifest: { snapshot_id: snapshotId, evidence_count: 1 }, snapshotId, projectionText: 'evidence',
      evidenceMap: new Map([['ev_targets_1', { id: 'ev_targets_1', label: 'Targets', value: { min_c: 24 }, section: 'Targets' }]])
    });
  });

  test('rejects invalid compact source, serialization failure, and whole DTO byte overflow', () => {
    for (const invalid of [null, {}, { manifest: {}, snapshotId, projectionText: '', evidenceMap: [] }]) {
      expect(() => serializeCompactProjection(invalid)).toThrow('REPORT_LATEST_UNAVAILABLE');
    }
    const circular = projectionValue();
    circular.manifest.loop = circular.manifest;
    expect(() => serializeCompactProjection(circular)).toThrow('REPORT_LATEST_UNAVAILABLE');
    const oversized = projectionValue();
    oversized.manifest.omission_details = 'x'.repeat(MAX_COMPACT_PROJECTION_BYTES);
    expect(() => serializeCompactProjection(oversized)).toThrow('REPORT_SAVE_TOO_LARGE');
  });

  test('rejects malformed or duplicate evidence entries and inconsistent manifest count', () => {
    const valid = dtoValue();
    const invalidValues = [
      null, [], {}, { ...valid, manifest: [] }, { ...valid, snapshotId: 'bad' },
      { ...valid, manifest: { snapshot_id: 'b'.repeat(64), evidence_count: 1 } },
      { ...valid, projectionText: 2 }, { ...valid, projectionText: 'x'.repeat(100001) },
      { ...valid, evidenceEntries: {} }, { ...valid, evidenceEntries: Array(1001).fill(valid.evidenceEntries[0]) },
      { ...valid, evidenceEntries: [null] }, { ...valid, evidenceEntries: [{ id: '', label: 'a', section: 'b', value: 1 }] },
      { ...valid, evidenceEntries: [{ id: 'x', label: 1, section: 'b', value: 1 }] },
      { ...valid, evidenceEntries: [{ id: 'x', label: 'a', section: 1, value: 1 }] },
      { ...valid, evidenceEntries: [{ id: 'x', label: 'a', section: 'b' }] },
      { ...valid, evidenceEntries: [valid.evidenceEntries[0], valid.evidenceEntries[0]] },
      { ...valid, manifest: { ...valid.manifest, evidence_count: 2 } }
    ];
    for (const value of invalidValues) expect(() => hydrateCompactProjection(value)).toThrow('REPORT_LATEST_UNAVAILABLE');
  });

  test('reads a descriptor-anchored file, verifies its digest and identity, then closes it', async () => {
    const bytes = serializeCompactProjection(projectionValue());
    fs.writeFileSync(path.join(spoolDir, PROJECTION_FILE_NAME), bytes, { mode: 0o600, flag: 'wx' });
    const directoryStat = fs.statSync(spoolDir);
    const result = await readVerifiedCompactProjection({ fs, path, spoolDir, manifest: manifestFor(bytes),
      expect: { scopeId: 'test-enclosure', reportId: 'rep-1' },
      expectedSpoolIdentity: { dev: directoryStat.dev, ino: directoryStat.ino } });
    expect(result.evidenceMap.get('ev_targets_1')).toEqual(projectionValue().evidenceMap.get('ev_targets_1'));
    expect(fs.readdirSync(spoolDir)).toEqual([PROJECTION_FILE_NAME]);
  });

  test('rejects invalid descriptors, anchors, malformed JSON, and digest mismatch', async () => {
    const bytes = serializeCompactProjection(projectionValue());
    const good = manifestFor(bytes);
    const rejected = [
      { ...good, status: 'absent' }, { ...good, resultStatus: 201 }, { ...good, scopeId: 'other' },
      { ...good, reportId: 'other' }, { ...good, savedAt: 'invalid' }, { ...good, projection: null },
      { ...good, projection: { ...good.projection, name: 'other.json' } },
      { ...good, projection: { ...good.projection, size: 0 } },
      { ...good, projection: { ...good.projection, size: MAX_COMPACT_PROJECTION_BYTES + 1 } },
      { ...good, projection: { ...good.projection, sha256: 'bad' } }
    ];
    for (const manifest of rejected) {
      await expect(readVerifiedCompactProjection({ fs, path, spoolDir, manifest,
        expect: { scopeId: 'test-enclosure', reportId: 'rep-1' } })).rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
    }
    await expect(readVerifiedCompactProjection({ fs, path, spoolDir: `${spoolDir}/..`, manifest: good,
      expect: { scopeId: 'test-enclosure' } })).rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
    const wrongIdentity = fs.statSync(spoolDir);
    await expect(readVerifiedCompactProjection({ fs, path, spoolDir, manifest: good, expect: { scopeId: 'test-enclosure' },
      expectedSpoolIdentity: { dev: wrongIdentity.dev, ino: wrongIdentity.ino + 1 } })).rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });

    fs.writeFileSync(path.join(spoolDir, PROJECTION_FILE_NAME), bytes, { mode: 0o600 });
    const wrongHash = { ...good, projection: { ...good.projection, sha256: 'b'.repeat(64) } };
    await expect(readVerifiedCompactProjection({ fs, path, spoolDir, manifest: wrongHash,
      expect: { scopeId: 'test-enclosure' } })).rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
    const badJson = Buffer.from('{');
    fs.writeFileSync(path.join(spoolDir, PROJECTION_FILE_NAME), badJson, { mode: 0o600 });
    await expect(readVerifiedCompactProjection({ fs, path, spoolDir, manifest: manifestFor(badJson),
      expect: { scopeId: 'test-enclosure' } })).rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
  });

  test('closes held descriptors on read failures and covers the fail-closed filesystem seams', async () => {
    const bytes = serializeCompactProjection(projectionValue());
    const good = manifestFor(bytes);
    fs.writeFileSync(path.join(spoolDir, PROJECTION_FILE_NAME), bytes, { mode: 0o600 });

    const symlink = path.join(root, 'spool-link');
    fs.symlinkSync(spoolDir, symlink);
    await expect(readVerifiedCompactProjection({ fs, path, spoolDir: symlink, manifest: good,
      expect: { scopeId: 'test-enclosure' } })).rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });

    const noProcPath = fsWith({ realpathSync: value => value.startsWith('/proc/self/fd/') ? '/detached' : fs.realpathSync(value) });
    await expect(readVerifiedCompactProjection({ fs: noProcPath, path, spoolDir, manifest: good,
      expect: { scopeId: 'test-enclosure' } })).rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });

    const sizeMismatch = { ...good, projection: { ...good.projection, size: bytes.length - 1 } };
    await expect(readVerifiedCompactProjection({ fs, path, spoolDir, manifest: sizeMismatch,
      expect: { scopeId: 'test-enclosure' } })).rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });

    const shortReadFs = fsWith({ open: async (...args) => {
      const handle = await fs.promises.open(...args);
      return String(args[0]).endsWith(PROJECTION_FILE_NAME)
        ? fileHandleWith(handle, { read: async () => ({ bytesRead: 0 }) })
        : handle;
    } });
    await expect(readVerifiedCompactProjection({ fs: shortReadFs, path, spoolDir, manifest: good,
      expect: { scopeId: 'test-enclosure' } })).rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });

    const extraProbeFs = fsWith({ open: async (...args) => {
      const handle = await fs.promises.open(...args);
      if (!String(args[0]).endsWith(PROJECTION_FILE_NAME)) return handle;
      let reads = 0;
      return fileHandleWith(handle, { read: async (...readArgs) => {
        reads++;
        return reads === 1 ? handle.read(...readArgs) : { bytesRead: 1 };
      } });
    } });
    await expect(readVerifiedCompactProjection({ fs: extraProbeFs, path, spoolDir, manifest: good,
      expect: { scopeId: 'test-enclosure' } })).rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });

    const noRoot = fsWith({ realpathSync: value => {
      if (value === spoolDir) throw new Error('injected filesystem failure');
      return fs.realpathSync(value);
    } });
    await expect(readVerifiedCompactProjection({ fs: noRoot, path, spoolDir, manifest: good,
      expect: { scopeId: 'test-enclosure' } })).rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });

    const cannotOpenDirectory = fsWith({ open: async (...args) => {
      if (args[0] === spoolDir) throw Object.assign(new Error('directory open failure'), { code: 'EACCES' });
      return fs.promises.open(...args);
    } });
    await expect(readVerifiedCompactProjection({ fs: cannotOpenDirectory, path, spoolDir, manifest: good,
      expect: { scopeId: 'test-enclosure' } })).rejects.toMatchObject({ code: 'EACCES' });

    const makeCloseFailingFs = (allowClose, opened) => fsWith({ open: async (...args) => {
      const handle = await fs.promises.open(...args);
      const kind = args[0] === spoolDir ? 'directory' : 'file';
      const held = fileHandleWith(handle, { close: async () => {
        if (!allowClose[kind]) throw new Error(`${kind} close rejected before close`);
        await handle.close();
      } });
      opened.set(kind, held);
      return held;
    } });
    const assertHeldHandlesOpen = opened => {
      expect([...opened.values()]).toHaveLength(2);
      const directory = fs.statSync(spoolDir);
      const file = fs.statSync(path.join(spoolDir, PROJECTION_FILE_NAME));
      expect(fs.fstatSync(opened.get('directory').fd)).toMatchObject({ dev: directory.dev, ino: directory.ino });
      expect(fs.fstatSync(opened.get('file').fd)).toMatchObject({ dev: file.dev, ino: file.ino });
    };

    const successfulReadOwner = createCompactProjectionDescriptorOwner();
    const successfulReadCloses = { file: false, directory: false };
    const successfulReadHandles = new Map();
    await expect(readVerifiedCompactProjection({ fs: makeCloseFailingFs(successfulReadCloses, successfulReadHandles),
      path, spoolDir, manifest: good, expect: { scopeId: 'test-enclosure' }, descriptorOwner: successfulReadOwner }))
      .rejects.toThrow('file close rejected before close');
    expect(successfulReadOwner.pendingCount()).toBe(2);
    assertHeldHandlesOpen(successfulReadHandles);
    successfulReadCloses.file = true;
    successfulReadCloses.directory = true;
    expect(await successfulReadOwner.closeAllOnce()).toEqual([]);
    expect(successfulReadOwner.pendingCount()).toBe(0);

    const malformedBytes = Buffer.from('{');
    fs.writeFileSync(path.join(spoolDir, PROJECTION_FILE_NAME), malformedBytes, { mode: 0o600 });
    const failedReadOwner = createCompactProjectionDescriptorOwner();
    const failedReadCloses = { file: false, directory: false };
    const failedReadHandles = new Map();
    await expect(readVerifiedCompactProjection({ fs: makeCloseFailingFs(failedReadCloses, failedReadHandles),
      path, spoolDir, manifest: manifestFor(malformedBytes), expect: { scopeId: 'test-enclosure' }, descriptorOwner: failedReadOwner }))
      .rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
    expect(failedReadOwner.pendingCount()).toBe(2);
    assertHeldHandlesOpen(failedReadHandles);
    failedReadCloses.file = true;
    failedReadCloses.directory = true;
    expect(await failedReadOwner.closeAllOnce()).toEqual([]);
    expect(failedReadOwner.pendingCount()).toBe(0);

    fs.writeFileSync(path.join(spoolDir, PROJECTION_FILE_NAME), bytes, { mode: 0o600 });
    const directoryOnlyOwner = createCompactProjectionDescriptorOwner();
    const directoryOnlyCloses = { file: true, directory: false };
    const directoryOnlyHandles = new Map();
    await expect(readVerifiedCompactProjection({ fs: makeCloseFailingFs(directoryOnlyCloses, directoryOnlyHandles),
      path, spoolDir, manifest: good, expect: { scopeId: 'test-enclosure' }, descriptorOwner: directoryOnlyOwner }))
      .rejects.toThrow('directory close rejected before close');
    expect(directoryOnlyOwner.pendingCount()).toBe(1);
    expect(directoryOnlyHandles.size).toBe(2);
    directoryOnlyCloses.directory = true;
    expect(await directoryOnlyOwner.closeAllOnce()).toEqual([]);
    expect(directoryOnlyOwner.pendingCount()).toBe(0);
  });

  test('descriptor owner bounds failed close attempts and retains handles until confirmed closure', async () => {
    const owner = createCompactProjectionDescriptorOwner();
    const handle = { close: jest.fn(async () => { throw new Error('still open'); }) };
    expect(await owner.closeHandleOnce(handle)).toBeNull();
    owner.retain(handle);
    expect(await owner.closeHandleOnce(handle)).toMatchObject({ message: 'still open' });
    expect(await owner.closeHandleOnce(handle)).toMatchObject({ message: 'still open' });
    expect(await owner.closeHandleOnce(handle)).toMatchObject({ code: 'REPORT_STREAM_FAILED' });
    expect(handle.close).toHaveBeenCalledTimes(2);
    expect(await owner.closeAllOnce()).toMatchObject([{ code: 'REPORT_STREAM_FAILED' }]);
    expect(owner.hasOpenDescriptors()).toBe(true);
    expect(owner.pendingCount()).toBe(1);
    expect(owner.pendingHandles()).toEqual([handle]);
    owner.confirmClosed(handle);
    expect(owner.hasOpenDescriptors()).toBe(false);
    expect(owner.pendingCount()).toBe(0);
    expect(owner.pendingHandles()).toEqual([]);
  });

});
