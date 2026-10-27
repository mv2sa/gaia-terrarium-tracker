'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBackupArchive, createBackupArchiveToFile } = require('../lib/backup-export');
const { createBufferedBackupArchive } = require('../lib/backup-buffered-adapter');
const { parseSelectionRequest, fullSelectionRequest } = require('../lib/backup-v2-selection');
const { AVAILABLE_CATEGORY_IDS } = require('../lib/backup-v2-categories');
const { readZipEntryBuffer } = require('../lib/archive-helper');
const { readBackupManifest } = require('../lib/restore-preview');
const { createLegacyV1BackupFixture } = require('./helpers/legacy-v1-backup-fixture');
const { MAX_BACKUP_UPLOAD_BYTES } = require('../lib/backup-upload-limit');

const roots = [];
const temp = () => { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-backup-')); roots.push(root); return root; };
const write = (file, bytes) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); };
const registry = {
  default_terrarium: 'keeper-custom', extra: { label: 'custom registry metadata' },
  terrariums: [
    { id: 'keeper-custom', name: 'Keeper', has_camera: false, has_sensors: false, custom: { nested: true } },
    { id: 'room-reference', name: 'Room Reference', role: 'reference', has_camera: false, has_sensors: true }
  ]
};
const selection = { terrariums: ['keeper-custom', 'room-reference'], categories: [...AVAILABLE_CATEGORY_IDS] };

function fixture() {
  const root = temp(), notesDir = path.join(root, 'notes');
  const registryBytes = Buffer.from(JSON.stringify(registry, null, 4) + '\n');
  write(path.join(notesDir, 'terrariums.json'), registryBytes);
  write(path.join(notesDir, 'keeper-custom/photos/stored.jpg'), Buffer.from([0xff, 0xd8, 0xff]));
  write(path.join(notesDir, 'keeper-custom/sensors/2026-10-25-sensors.jsonl'), 'stored cache\r\n');
  write(path.join(notesDir, 'keeper-custom/custom-data.txt'), 'unclassified keeper bytes');
  write(path.join(notesDir, 'room-reference/config.json'), '{}');
  write(path.join(notesDir, 'auth/private.txt'), 'must not export');
  write(path.join(notesDir, 'auth.db'), 'held authority is not ordinary data');
  write(path.join(root, 'external-media/raw.jpg'), 'external media must not be read');
  return { root, notesDir, registryBytes };
}

afterEach(() => { jest.restoreAllMocks(); while (roots.length) fs.rmSync(roots.pop(), { recursive: true, force: true }); });

test.each([undefined, null, {}])('empty request %p is canonical full V2 and never selects held authority', body => {
  expect(parseSelectionRequest(body, registry, { sensorAuthorityArchiveEnabled: true })).toEqual({ ok: true, selection });
  expect(fullSelectionRequest(registry)).toEqual({ ok: true, selection });
});

test('default buffered and file-backed outputs are valid V2, retain disabled capability data, and never call authority snapshot ports', async () => {
  const source = fixture();
  const snapshot = jest.fn(() => { throw new Error('held authority provider must not run'); });
  const ports = { sensorAuthorityArchiveEnabled: true, snapshotLogicalAuthorityForExport: snapshot };
  const buffered = await createBackupArchive({ notesDir: source.notesDir, registry, ports });
  const output = temp();
  const file = await createBackupArchiveToFile({ notesDir: source.notesDir, registry, selectionPlan: null, ports, tmpPath: path.join(output, 'out.tmp'), destPath: path.join(output, 'out.zip'), scratchDir: path.join(output, 'capture') });
  const explicit = await createBackupArchiveToFile({ notesDir: source.notesDir, registry, selectionPlan: selection, ports, tmpPath: path.join(output, 'explicit.tmp'), destPath: path.join(output, 'explicit.zip'), scratchDir: path.join(output, 'explicit-capture') });
  for (const archive of [buffered.buffer, file.path, explicit.path]) {
    const manifest = await readBackupManifest(archive, { sensorAuthorityArchiveEnabled: true });
    expect(manifest).toMatchObject({ version: 2, archive_scope: 'selective', selection, sensor_authority: null });
    expect(manifest.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'notes/keeper-custom/photos/stored.jpg', category: 'uploads' }),
      expect.objectContaining({ path: 'notes/keeper-custom/sensors/2026-10-25-sensors.jsonl', category: 'sensor_cache' }),
      expect.objectContaining({ path: 'notes/keeper-custom/custom-data.txt', category: 'core', class: 'unclassified' })
    ]));
    expect(manifest.omissions).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: 'stored-photos-retained-camera-disabled' }),
      expect.objectContaining({ reason: 'stored-sensor-cache-retained-sensors-disabled' }),
      expect.objectContaining({ reason: 'core-unclassified-data' })
    ]));
    expect(await readZipEntryBuffer(archive, 'notes/terrariums.json')).toEqual(source.registryBytes);
    expect(manifest.terrariums.find(t => t.id === 'keeper-custom').custom).toEqual({ nested: true });
    expect(manifest.files.some(f => /auth|external-media/.test(f.path))).toBe(false);
  }
  expect(snapshot).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(source.notesDir, 'terrariums.json'))).toEqual(source.registryBytes);
  expect(fs.existsSync(path.join(output, 'capture'))).toBe(false);
});

test('new V2 filtering preserves retained raw bytes while explicit historical V1 remains readable with its frozen deltas', async () => {
  const { notesDir } = fixture();
  const relative = 'keeper-custom/observations/2026-10-25-observations.jsonl';
  const confirmed = Buffer.from('{"resident_sighted":true,"resident_confirmed":true}\r\n');
  const blank = Buffer.from('\r\n');
  const pending = Buffer.from('{"resident_sighted":true}\r\n');
  const malformed = Buffer.concat([Buffer.from('{bad:'), Buffer.from([0xc3]), Buffer.from('}\r\n')]);
  const final = Buffer.from('{"resident_sighted":false}');
  const original = Buffer.concat([confirmed, blank, pending, malformed, final]);
  const sourceFile = path.join(notesDir, relative);
  write(sourceFile, original);
  const legacy = await createLegacyV1BackupFixture({ notesDir, registry });
  const current = await createBackupArchive({ notesDir, registry });
  expect((await readBackupManifest(legacy.buffer)).version).toBe(1);
  expect((await readBackupManifest(current.buffer)).version).toBe(2);
  expect(await readZipEntryBuffer(current.buffer, `notes/${relative}`)).toEqual(Buffer.concat([confirmed, blank, malformed, final]));
  expect(await readZipEntryBuffer(legacy.buffer, `notes/${relative}`)).toEqual(Buffer.concat([confirmed, Buffer.from(malformed.toString('utf8')), final, Buffer.from('\n')]));
  expect(fs.readFileSync(sourceFile)).toEqual(original);
  expect(current.manifest.files.find(f => f.path === `notes/${relative}`)).toMatchObject({ transform: 'candidate-filter-v2', source_size: original.length, candidate_filter: { unclassified: { invalid_utf8: 1 } } });
});

test.each([
  [{}, 'BACKUP_SELECTION_EMPTY_REGISTRY'],
  [{ terrariums: [] }, 'BACKUP_SELECTION_EMPTY_REGISTRY'],
  [{ terrariums: [{ id: 'bad/id' }] }, 'BACKUP_SELECTION_MALFORMED_TERRARIUM_ID'],
  [{ terrariums: [{ id: 'same' }, { id: 'same' }] }, 'BACKUP_SELECTION_DUPLICATE_REGISTRY_TERRARIUM']
])('default export rejects invalid registry %p without V1 fallback', async (invalid, code) => {
  const { notesDir } = fixture();
  await expect(createBackupArchive({ notesDir, registry: invalid })).rejects.toMatchObject({ code });
});

test('buffered adapter owns only its exclusive private root and ignores supplied foreign scratch paths', async () => {
  const foreign = temp();
  write(path.join(foreign, 'sentinel'), 'not owned');
  let owned;
  const buffer = await createBufferedBackupArchive({ notesDir: temp(), scratchDir: foreign, destPath: path.join(foreign, 'sentinel') }, async options => {
    owned = path.dirname(options.destPath);
    expect(owned).not.toBe(foreign);
    expect(fs.statSync(owned).mode & 0o777).toBe(0o700);
    write(options.destPath, 'zip bytes');
    return { path: options.destPath, sha256: 'hash', manifest: { version: 2 } };
  });
  expect(buffer.buffer.toString()).toBe('zip bytes');
  expect(fs.existsSync(owned)).toBe(false);
  expect(fs.readFileSync(path.join(foreign, 'sentinel'), 'utf8')).toBe('not owned');
});

test('buffered adapter removes its root after engine failure and preserves the original error', async () => {
  let owned;
  const failure = new Error('engine failed');
  await expect(createBufferedBackupArchive({ notesDir: temp() }, async options => { owned = path.dirname(options.destPath); throw failure; })).rejects.toBe(failure);
  expect(fs.existsSync(owned)).toBe(false);
});

test.each([false, true])('buffered adapter reports owned cleanup failure without masking engine failure=%s', async failEngine => {
  const realRemove = fs.rmSync;
  let owned;
  jest.spyOn(fs, 'rmSync').mockImplementation(file => {
    if (file === owned) throw new Error('adapter cleanup failed');
    return realRemove(file, { recursive: true, force: true });
  });
  let failure;
  try {
    await createBufferedBackupArchive({ notesDir: temp() }, async options => {
      owned = path.dirname(options.destPath);
      if (failEngine) throw new Error('primary engine failure');
      write(options.destPath, 'x');
      return { path: options.destPath };
    });
  } catch (error) { failure = error; }
  expect(failure.backupExportOwnedScratchDir).toBe(owned);
  if (failEngine) expect(failure.cause.message).toBe('primary engine failure');
  else expect(failure.message).toBe('adapter cleanup failed');
  fs.rmSync.mockRestore();
  realRemove(owned, { recursive: true });
});

test.each(['not-file', 'hardlinks', 'oversize'])('buffered adapter rejects unsafe result %s before reading it', async kind => {
  const realFstat = fs.fstatSync;
  jest.spyOn(fs, 'fstatSync').mockImplementation(fd => ({ ...realFstat(fd), isFile: () => kind !== 'not-file', nlink: kind === 'hardlinks' ? 2 : 1, size: kind === 'oversize' ? MAX_BACKUP_UPLOAD_BYTES + 1 : 1 }));
  let owned;
  await expect(createBufferedBackupArchive({ notesDir: temp() }, async options => {
    owned = path.dirname(options.destPath);
    write(options.destPath, 'x');
    return { path: options.destPath };
  })).rejects.toMatchObject({ code: 'BACKUP_EXPORT_SOURCE_UNSAFE' });
  expect(fs.existsSync(owned)).toBe(false);
});

function sourceSnapshot(root) {
  const entries = [];
  function visit(file) {
    const stat = fs.lstatSync(file);
    const entry = { path: path.relative(root, file), mode: stat.mode & 0o777 };
    if (stat.isSymbolicLink()) entry.link = fs.readlinkSync(file);
    else if (stat.isFile()) entry.bytes = fs.readFileSync(file);
    entries.push(entry);
    if (stat.isDirectory()) for (const name of fs.readdirSync(file).sort()) visit(path.join(file, name));
  }
  visit(root);
  return entries;
}

async function withTmpdir(parent, callback) {
  // The repository test harness pins os.tmpdir(); exercise its public resolver
  // directly rather than assuming a process.env mutation changes that binding.
  const resolver = jest.spyOn(os, 'tmpdir').mockReturnValue(parent);
  try { return await callback(); }
  finally { resolver.mockRestore(); }
}

test.each(['notes', 'registered-terrarium', 'dot-prefixed-child', 'temporary-alias', 'source-alias'])('real buffered export rejects %s TMPDIR source containment before allocation', async kind => {
  const source = fixture();
  let notesDir = source.notesDir;
  let parent = source.notesDir;
  if (kind === 'registered-terrarium') parent = path.join(source.notesDir, 'keeper-custom');
  if (kind === 'dot-prefixed-child') {
    parent = path.join(source.notesDir, '..still-inside');
    fs.mkdirSync(parent);
  }
  if (kind === 'temporary-alias') {
    parent = path.join(source.root, 'tmp-alias');
    fs.symlinkSync(path.join(source.notesDir, 'keeper-custom'), parent);
  }
  if (kind === 'source-alias') {
    notesDir = path.join(source.root, 'notes-alias');
    fs.symlinkSync(source.notesDir, notesDir);
    parent = path.join(source.notesDir, 'keeper-custom');
  }
  fs.chmodSync(source.notesDir, 0o750);
  fs.chmodSync(path.join(source.notesDir, 'keeper-custom'), 0o710);
  const before = sourceSnapshot(source.root);
  const allocate = jest.spyOn(fs, 'mkdtempSync');
  const chmod = jest.spyOn(fs, 'chmodSync');
  const progress = jest.fn();
  await withTmpdir(parent, async () => {
    expect(os.tmpdir()).toBe(parent);
    await expect(createBackupArchive({ notesDir, registry, onProgress: progress })).rejects.toMatchObject({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' });
  });
  expect(allocate).not.toHaveBeenCalled();
  expect(chmod).not.toHaveBeenCalled();
  expect(progress).not.toHaveBeenCalled();
  expect(sourceSnapshot(source.root)).toEqual(before);
});

test('real buffered export succeeds with an existing outside-source parent without adopting its mode', async () => {
  const source = fixture();
  const parent = temp();
  fs.chmodSync(parent, 0o750);
  const before = sourceSnapshot(source.notesDir);
  const chmod = jest.spyOn(fs, 'chmodSync');
  const archive = await withTmpdir(parent, () => createBackupArchive({ notesDir: source.notesDir, registry }));
  expect((await readBackupManifest(archive.buffer)).version).toBe(2);
  expect(fs.statSync(parent).mode & 0o777).toBe(0o750);
  expect(chmod.mock.calls.some(([file]) => file === parent)).toBe(false);
  expect(fs.readdirSync(parent)).toEqual([]);
  expect(sourceSnapshot(source.notesDir)).toEqual(before);
});

test.each([undefined, '', 17])('missing or invalid source %p fails before allocation', async notesDir => {
  const allocate = jest.spyOn(fs, 'mkdtempSync');
  const engine = jest.fn();
  await expect(createBufferedBackupArchive({ notesDir }, engine)).rejects.toMatchObject({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' });
  expect(allocate).not.toHaveBeenCalled();
  expect(engine).not.toHaveBeenCalled();
});

test.each(['relative', 'regular-file', 'missing'])('unsafe temporary parent %s fails closed without allocation or fallback', async kind => {
  const source = fixture();
  let parent = 'relative-backup-parent';
  if (kind !== 'relative') parent = path.join(source.root, 'not-a-directory');
  if (kind === 'regular-file') write(parent, 'foreign parent bytes');
  const before = sourceSnapshot(source.root);
  const allocate = jest.spyOn(fs, 'mkdtempSync');
  const engine = jest.fn();
  await withTmpdir(parent, async () => {
    await expect(createBufferedBackupArchive({ notesDir: source.notesDir }, engine)).rejects.toMatchObject({ code: kind === 'missing' ? 'ENOENT' : 'BACKUP_EXPORT_STAGING_UNSAFE' });
  });
  expect(allocate).not.toHaveBeenCalled();
  expect(engine).not.toHaveBeenCalled();
  expect(sourceSnapshot(source.root)).toEqual(before);
});

test('allocated root is rechecked before engine entry and only that owned root is removed on failure', async () => {
  const source = fixture();
  const parent = temp();
  write(path.join(parent, 'foreign-sentinel'), 'not owned');
  const realRealpath = fs.realpathSync;
  const realAllocate = fs.mkdtempSync;
  let owned;
  jest.spyOn(fs, 'mkdtempSync').mockImplementation(prefix => { owned = realAllocate(prefix); return owned; });
  jest.spyOn(fs, 'realpathSync').mockImplementation(file => file === owned ? source.notesDir : realRealpath(file));
  const engine = jest.fn();
  const before = sourceSnapshot(source.notesDir);
  await withTmpdir(parent, async () => {
    await expect(createBufferedBackupArchive({ notesDir: source.notesDir }, engine)).rejects.toMatchObject({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' });
  });
  expect(engine).not.toHaveBeenCalled();
  expect(owned).toBeDefined();
  expect(fs.existsSync(owned)).toBe(false);
  expect(fs.readFileSync(path.join(parent, 'foreign-sentinel'), 'utf8')).toBe('not owned');
  expect(sourceSnapshot(source.notesDir)).toEqual(before);
});
