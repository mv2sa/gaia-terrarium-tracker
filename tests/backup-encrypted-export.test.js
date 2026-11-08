'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable, PassThrough } = require('stream');
const { getEventListeners } = require('events');
const { createBackupArchive, createBackupArchiveToFile } = require('../lib/backup-export');
const { writeZipEntriesToFile, stageFileToScratch } = require('../lib/backup-export-jobs');
const { ENCRYPTION_MODE, projectEncryptionFailure, checkExportSignal, loadPinnedNativeZip,
  prepareEncryption, assertEncryptedExportPaths, createEncryptedZipStream } = require('../lib/backup-encrypted-zip');
const pins = require('./fixtures/blue-whale-c05a-artifacts.json');
const { createPreparedAuthorityFixture } = require('./helpers/blue-whale-c06a-authority-fixture');

let root, notesDir, out, registry, password;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const paths = () => ({ tmpPath: path.join(out, 'archive.tmp'), destPath: path.join(out, 'archive.zip'), scratchDir: path.join(out, 'scratch') });
const args = extra => ({ notesDir, registry, generatedAt: '2026-01-01T00:00:00.000Z', ...paths(),
  encryption: { mode: ENCRYPTION_MODE, passphrase: password }, ...extra });
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'c06-export-')); fs.chmodSync(root, 0o700);
  notesDir = path.join(root, 'notes'); out = path.join(root, 'out');
  fs.mkdirSync(notesDir, { mode: 0o700 }); fs.mkdirSync(out, { mode: 0o700 });
  fs.mkdirSync(path.join(notesDir, 'habitat'), { mode: 0o700 });
  fs.mkdirSync(path.join(notesDir, 'habitat', 'observations'), { mode: 0o700 });
  fs.mkdirSync(path.join(notesDir, 'habitat', 'observations', '.locks'), { mode: 0o700 });
  registry = { default_terrarium: 'habitat', terrariums: [{ id: 'habitat', name: 'Habitat', role: 'animal', has_camera: false, has_sensors: false }] };
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));
  fs.writeFileSync(path.join(notesDir, 'habitat', 'config.json'), '{"temperature":23.5}');
  fs.writeFileSync(path.join(notesDir, 'habitat', 'observations', '2026-01-01-observations.jsonl'),
    Buffer.concat([Buffer.from('{"resident_sighted":false}\r\n\r\n{malformed\r\n'), Buffer.from([255, 0, 10])]));
  password = `  ${crypto.randomBytes(24).toString('base64url')} π  `;
});
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

async function smallRead(file, passphrase) {
  const zip = loadPinnedNativeZip(), reader = new zip.ZipReader(new zip.Uint8ArrayReader(fs.readFileSync(file)), {
    password: passphrase, useWebWorkers: false, strictness: 'strict', checkAuthenticationCode: true });
  try {
    const result = [];
    for (const entry of await reader.getEntries()) {
      const bytes = await entry.getData(new zip.Uint8ArrayWriter(), { password: passphrase, checkAuthenticationCode: true });
      result.push({ name: entry.filename, size: bytes.length, sha256: hash(bytes), encrypted: entry.encrypted,
        strength: entry.extraFieldAES?.strength, compression: entry.compressionMethod, zipCrypto: entry.zipCrypto });
    }
    return result;
  } finally { await reader.close(); }
}

test('default loader selects the exact installed publisher conditional artifact, not public WASM or private cache', () => {
  const metadataPath = require.resolve('@zip.js/zip.js/package.json');
  const entry = path.join(path.dirname(metadataPath), 'index-native.cjs');
  expect(require(metadataPath).version).toBe('2.23.0');
  expect(hash(fs.readFileSync(entry))).toBe(pins.candidate.entrySha256);
  expect(loadPinnedNativeZip()).toBe(require(entry));
  const relativeEntry = path.relative(path.dirname(metadataPath), entry);
  expect(relativeEntry).toBe('index-native.cjs');
  expect(relativeEntry.split(path.sep)).not.toContain('.cache');
});

test.each([
  { name: 'other', version: '2.23.0' }, { name: '@zip.js/zip.js', version: '2.23.1' },
  { name: '@zip.js/zip.js', version: '2.23.0', exports: {} },
  { name: '@zip.js/zip.js', version: '2.23.0', exports: { '.': { 'react-native': { default: './index.cjs' } } } }
])('loader refuses metadata mismatch %# without fallback', metadata => {
  const load = jest.fn(() => metadata);
  expect(() => loadPinnedNativeZip(load, () => '/unused/package.json')).toThrow(expect.objectContaining({ code: 'BACKUP_ENCRYPTION_UNAVAILABLE' }));
  expect(load).toHaveBeenCalledTimes(1);
});

test('loader projects package-resolution and native-load failures', () => {
  expect(() => loadPinnedNativeZip(() => { throw new Error(password); })).toThrow(expect.objectContaining({ code: 'BACKUP_ENCRYPTION_UNAVAILABLE' }));
  const metadata = require('@zip.js/zip.js/package.json');
  expect(() => loadPinnedNativeZip(() => metadata, () => { throw new Error(password); })).toThrow(expect.objectContaining({ code: 'BACKUP_ENCRYPTION_UNAVAILABLE' }));
  expect(() => loadPinnedNativeZip(name => { if (name.endsWith('package.json')) return metadata; throw new Error(password); }, () => '/package/package.json'))
    .toThrow(expect.objectContaining({ code: 'BACKUP_ENCRYPTION_UNAVAILABLE' }));
});

test.each([null, true, [], {}, { mode: 'zipcrypto', passphrase: 'not-used' }, { mode: ENCRYPTION_MODE },
  { mode: ENCRYPTION_MODE, passphrase: '' }, { mode: ENCRYPTION_MODE, passphrase: 'short' },
  { mode: ENCRYPTION_MODE, passphrase: 'x'.repeat(1025) }, { mode: ENCRYPTION_MODE, passphrase: 'x'.repeat(16) + '\n' },
  { mode: ENCRYPTION_MODE, passphrase: 'x'.repeat(16) + '\0' }, { mode: ENCRYPTION_MODE, passphrase: 'x'.repeat(16), extra: true }
])('malformed explicit encryption fails before staging, never plaintext fallback: %#', async encryption => {
  await expect(createBackupArchiveToFile(args({ encryption }))).rejects.toHaveProperty('code', 'BACKUP_ENCRYPTION_INVALID');
  expect(fs.readdirSync(out)).toEqual([]);
});

test('signal validation/pre-abort and released operation references fail closed', async () => {
  for (const signal of [null, {}, { aborted: false }, { aborted: false, addEventListener() {} }]) {
    expect(() => checkExportSignal(signal)).toThrow(expect.objectContaining({ code: 'BACKUP_ENCRYPTION_INVALID' }));
  }
  const controller = new AbortController(); controller.abort(password);
  await expect(createBackupArchiveToFile(args({ signal: controller.signal }))).rejects.toHaveProperty('code', 'BACKUP_EXPORT_CANCELLED');
  expect(fs.readdirSync(out)).toEqual([]);
  const prepared = prepareEncryption({ mode: ENCRYPTION_MODE, passphrase: password });
  expect(JSON.stringify(prepared).includes(password)).toBe(false); prepared.release();
  expect(() => prepared.createStream([], {})).toThrow(expect.objectContaining({ code: 'BACKUP_ENCRYPTION_INVALID' }));
});

test('safe failures remove secret-bearing messages, causes, nested errors and unknown codes', () => {
  const raw = new AggregateError([new Error(password)], password, { cause: new Error(password) });
  raw.code = password; raw.resourceUnsettled = true; raw.publicationPending = true;
  raw.backupExportOwnedScratchDir = paths().scratchDir;
  const safe = projectEncryptionFailure(raw);
  expect(safe).toMatchObject({ code: 'BACKUP_ENCRYPTION_FAILED', cleanupFailed: true, resourceUnsettled: true,
    publicationPending: true, backupExportOwnedScratchDir: paths().scratchDir });
  expect(`${safe.stack}${JSON.stringify(safe)}`.includes(password)).toBe(false);
  expect(safe.cause).toBeUndefined(); expect(safe.errors).toBeUndefined();
  expect(projectEncryptionFailure({ code: 'ENOSPC' }).code).toBe('BACKUP_EXPORT_DISK_FULL');
  expect(projectEncryptionFailure({ name: 'AbortError' }).code).toBe('BACKUP_EXPORT_CANCELLED');
  expect(projectEncryptionFailure({ code: 'EIO' }).code).toBe('EIO');
  expect(projectEncryptionFailure().code).toBe('BACKUP_ENCRYPTION_FAILED');
});

test('actual V2 file-backed API encrypts every entry including manifest and preserves plain dataset fidelity', async () => {
  const plainOut = path.join(root, 'plain'); fs.mkdirSync(plainOut, { mode: 0o700 });
  const plain = await createBackupArchiveToFile(args({ encryption: undefined,
    tmpPath: path.join(plainOut, 'plain.tmp'), destPath: path.join(plainOut, 'plain.zip'), scratchDir: path.join(plainOut, 'scratch') }));
  const progress = [], controller = new AbortController();
  const encrypted = await createBackupArchiveToFile(args({ signal: controller.signal, onProgress: event => progress.push(event) }));
  const decrypted = await smallRead(encrypted.path, password), ordinary = await smallRead(plain.path);
  expect(encrypted.manifest).toEqual(plain.manifest); expect(encrypted.manifest.version).toBe(2);
  const inventory = items => items.map(({ name, size, sha256 }) => ({ name, size, sha256 })).sort((a, b) => a.name.localeCompare(b.name));
  expect(inventory(decrypted)).toEqual(inventory(ordinary));
  expect(decrypted[0].name).toBe('backup-manifest.json');
  expect(decrypted.length).toBe(encrypted.manifest.files.length + 1);
  expect(decrypted.every(entry => entry.encrypted && entry.strength === 3 && !entry.zipCrypto && entry.compression === 8)).toBe(true);
  expect(fs.readFileSync(encrypted.path).includes(Buffer.from('backup-manifest.json'))).toBe(true);
  expect(encrypted.encryption).toBe(ENCRYPTION_MODE); expect(plain.encryption).toBeUndefined();
  expect(fs.statSync(encrypted.path).mode & 0o777).toBe(0o600);
  expect(fs.existsSync(paths().tmpPath) || fs.existsSync(paths().scratchDir)).toBe(false);
  expect(JSON.stringify({ result: encrypted, progress }).includes(password)).toBe(false);
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  await expect(smallRead(encrypted.path, password.trim())).rejects.toThrow();
});

test('buffered compatibility explicitly rejects encryption before allocation', async () => {
  await expect(createBackupArchive(args())).rejects.toHaveProperty('code', 'BACKUP_ENCRYPTION_FILE_BACKED_ONLY');
  expect(fs.readdirSync(out)).toEqual([]);
});

test.each(['tmpPath', 'destPath', 'scratchDir'])('foreign %s survives refusal exactly', async key => {
  fs.writeFileSync(paths()[key], 'foreign sentinel', { mode: 0o600 });
  await expect(createBackupArchiveToFile(args())).rejects.toHaveProperty('code', 'EEXIST');
  expect(fs.readFileSync(paths()[key], 'utf8')).toBe('foreign sentinel');
});

test('unsafe staging modes, aliases, notes containment and duplicate output paths fail before staging', async () => {
  fs.chmodSync(out, 0o755);
  await expect(createBackupArchiveToFile(args())).rejects.toHaveProperty('code', 'BACKUP_EXPORT_STAGING_UNSAFE');
  fs.chmodSync(out, 0o700);
  const alias = path.join(root, 'alias'); fs.symlinkSync(out, alias);
  expect(() => assertEncryptedExportPaths({ notesDir, ...paths(), tmpPath: path.join(alias, 'temp') })).toThrow();
  expect(() => assertEncryptedExportPaths({ notesDir, ...paths(), tmpPath: paths().destPath })).toThrow();
  expect(() => assertEncryptedExportPaths({ notesDir, ...paths(), tmpPath: 'relative' })).toThrow();
  await expect(createBackupArchiveToFile(args({ tmpPath: path.join(notesDir, 'temp') }))).rejects.toHaveProperty('code', 'BACKUP_EXPORT_STAGING_UNSAFE');
  expect(fs.readdirSync(out)).toEqual([]);
});

test('the ciphertext cap rejects before publication and preserves sources', async () => {
  const before = hash(fs.readFileSync(path.join(notesDir, 'habitat', 'config.json'))), link = jest.spyOn(fs, 'link');
  await expect(createBackupArchiveToFile(args({ ports: { quotaRules: { maxArchiveBytes: 32 } } })))
    .rejects.toHaveProperty('code', 'BACKUP_V2_LIMIT_EXCEEDED');
  expect(link).not.toHaveBeenCalled(); expect(fs.readdirSync(out)).toEqual([]);
  expect(hash(fs.readFileSync(path.join(notesDir, 'habitat', 'config.json')))).toBe(before);
});

test('source changes after immutable capture do not change the archived snapshot', async () => {
  const original = hash(fs.readFileSync(path.join(notesDir, 'habitat', 'config.json')));
  const result = await createBackupArchiveToFile(args({ onProgress(event) {
    if (event.phase === 'archiving') fs.writeFileSync(path.join(notesDir, 'habitat', 'config.json'), 'later source');
  } }));
  expect((await smallRead(result.path, password)).find(entry => entry.name === 'notes/habitat/config.json').sha256).toBe(original);
});

test('changed staged bytes fail hash verification and cannot leave a ready artifact', async () => {
  await expect(createBackupArchiveToFile(args({ onProgress(event) {
    if (event.phase === 'archiving') {
      const part = fs.readdirSync(paths().scratchDir).find(name => fs.statSync(path.join(paths().scratchDir, name)).size === 20);
      fs.writeFileSync(path.join(paths().scratchDir, part), 'x'.repeat(20));
    }
  } }))).rejects.toHaveProperty('code', 'OBSERVATION_SOURCE_CHANGED');
  expect(fs.readdirSync(out)).toEqual([]);
});

test('staging abort waits for an active source to close before scratch cleanup', async () => {
  const controller = new AbortController(); let closed = false, removedEarly = false;
  const remove = fs.rmSync.bind(fs);
  jest.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
    if (file === paths().scratchDir && !closed) removedEarly = true;
    return remove(file, options);
  });
  const stream = new Readable({ read() {}, destroy(error, done) { setImmediate(() => { closed = true; done(error); }); } });
  await expect(createBackupArchiveToFile(args({ signal: controller.signal, ports: {
    openRegularFileReadStream() { setImmediate(() => controller.abort(password)); return stream; }
  } }))).rejects.toHaveProperty('code', 'BACKUP_EXPORT_CANCELLED');
  expect(closed).toBe(true); expect(removedEarly).toBe(false); expect(fs.readdirSync(out)).toEqual([]);
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
});

test('archiving cancellation and composed staging checks release listeners and owned resources', async () => {
  const controller = new AbortController(), check = jest.fn();
  await expect(createBackupArchiveToFile(args({ signal: controller.signal, ports: { check }, onProgress(event) {
    if (event.phase === 'archiving') controller.abort(password);
  } }))).rejects.toHaveProperty('code', 'BACKUP_EXPORT_CANCELLED');
  expect(check).toHaveBeenCalled(); expect(fs.readdirSync(out)).toEqual([]);
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
});

test('non-ENOENT output preflight failures are projected without allocating scratch', async () => {
  const original = fs.lstatSync.bind(fs);
  jest.spyOn(fs, 'lstatSync').mockImplementation((file, ...rest) => {
    if (file === paths().tmpPath) throw Object.assign(new Error(password), { code: 'EIO' });
    return original(file, ...rest);
  });
  await expect(createBackupArchiveToFile(args())).rejects.toHaveProperty('code', 'EIO');
  expect(fs.readdirSync(out)).toEqual([]);
});

test('observation pre-abort and non-directory registered roots are conservative without SQLite', async () => {
  const { snapshotObservationLogToFile } = require('../lib/backup-observation-snapshot');
  const { snapshotBaselineFiles } = require('../lib/backup-export');
  const controller = new AbortController(); controller.abort();
  await expect(snapshotObservationLogToFile({ signal: controller.signal })).rejects.toHaveProperty('code', 'BACKUP_EXPORT_CANCELLED');
  fs.writeFileSync(path.join(notesDir, 'not-a-directory'), 'generated');
  expect(await snapshotBaselineFiles([], notesDir, { buffer: true,
    registry: { terrariums: [{ id: 'not-a-directory' }] } })).toEqual([]);
  await expect(createBackupArchiveToFile(args({ encryption: undefined,
    selection: { terrariums: ['habitat'], categories: ['core', 'sensor_authority'] },
    ports: { sensorAuthorityArchiveEnabled: true } }))).rejects.toHaveProperty('code', 'SENSOR_AUTHORITY_SNAPSHOT_UNAVAILABLE');
});

test.each(['close-only', 'disk-full-plus-close'])('unsettled producer %s retains the owned dataset and safe state through the real API', async kind => {
  let descriptor;
  const open = fs.openSync.bind(fs), close = fs.closeSync.bind(fs);
  jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...rest) => {
    const fd = open(file, flags, ...rest);
    if (String(file).startsWith(paths().scratchDir + path.sep) && flags === (fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)) descriptor = fd;
    return fd;
  });
  const closing = jest.spyOn(fs, 'closeSync').mockImplementation(fd => {
    if (fd === descriptor) throw new Error(password);
    return close(fd);
  });
  const read = fs.readSync.bind(fs);
  jest.spyOn(fs, 'readSync').mockImplementation((fd, ...rest) => {
    if (fd === descriptor && kind === 'disk-full-plus-close') throw Object.assign(new Error(password), { code: 'ENOSPC' });
    return read(fd, ...rest);
  });
  try {
    let caught; try { await createBackupArchiveToFile(args()); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ resourceUnsettled: true, backupExportOwnedScratchDir: paths().scratchDir });
    expect(caught.code).toBe(kind === 'close-only' ? 'BACKUP_ENCRYPTION_UNSETTLED' : 'BACKUP_EXPORT_DISK_FULL');
    expect(fs.existsSync(paths().scratchDir)).toBe(true); expect(fs.existsSync(paths().destPath)).toBe(false);
    expect(JSON.stringify(caught).includes(password)).toBe(false);
  } finally { closing.mockRestore(); if (descriptor !== undefined) close(descriptor); }
});

test('untrusted SDK-like cleanup promises are not exposed as application cleanup authority', () => {
  expect(projectEncryptionFailure({ cleanupCompletion: Promise.resolve(password) }).cleanupCompletion).toBeUndefined();
});

test('real V2 API encrypts the complete prepared authority inventory without opening SQLite or activating authority', async () => {
  const prepared = createPreparedAuthorityFixture(['habitat']), provider = jest.fn(prepared.stage);
  const result = await createBackupArchiveToFile(args({
    selection: { terrariums: ['habitat'], categories: ['core', 'sensor_authority'] },
    ports: { sensorAuthorityArchiveEnabled: true, stageSensorAuthorityExport: provider }
  }));
  expect(provider).toHaveBeenCalledTimes(1); expect(result.manifest.sensor_authority).not.toBeNull();
  const recovered = await smallRead(result.path, password);
  for (const [name, expected] of prepared.expected) {
    expect(recovered.find(entry => entry.name === name)).toMatchObject({ name, ...expected, encrypted: true, strength: 3 });
    expect(result.manifest.files.some(entry => entry.path === name)).toBe(false);
  }
  expect(recovered.length).toBe(result.manifest.files.length + prepared.expected.size + 1);
  expect(fs.readdirSync(out)).toEqual(['archive.zip']);
});

test('real API preserves disk-full pending-publication state and exposes late cleanup separately', async () => {
  let output, publish;
  const create = fs.createWriteStream.bind(fs), link = fs.link.bind(fs), unlink = fs.unlinkSync.bind(fs);
  jest.spyOn(fs, 'createWriteStream').mockImplementation((file, options) => {
    const stream = create(file, options); if (file === paths().tmpPath) output = stream; return stream;
  });
  jest.spyOn(fs, 'link').mockImplementation((from, to, done) => { publish = () => link(from, to, done); });
  const operation = createBackupArchiveToFile(args()); operation.catch(() => {});
  const end = Date.now() + 2000;
  while (!publish && Date.now() < end) await new Promise(resolve => setImmediate(resolve));
  expect(typeof publish).toBe('function');
  output.emit('error', Object.assign(new Error(password), { code: 'ENOSPC' }));
  let caught; try { await operation; } catch (error) { caught = error; }
  expect(caught).toMatchObject({ code: 'BACKUP_EXPORT_DISK_FULL', resourceUnsettled: true, publicationPending: true });
  // The immutable dataset was safely cleaned BEFORE metadata publication began;
  // do not invent ownership of that now-absent scratch directory.
  expect(caught.backupExportOwnedScratchDir).toBeUndefined(); expect(fs.existsSync(paths().scratchDir)).toBe(false);
  expect(fs.existsSync(paths().tmpPath)).toBe(true); expect(JSON.stringify(caught).includes(password)).toBe(false);
  jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
    if (file === paths().tmpPath || file === paths().destPath) throw Object.assign(new Error(password), { code: 'EACCES' });
    return unlink(file);
  });
  publish();
  expect(await caught.cleanupCompletion).toMatchObject({ publicationSettled: true, cleanupFailed: true,
    ownedTempPath: paths().tmpPath, ownedArchivePath: paths().destPath });
});

test('real SDK sources larger than its default chunk keep the per-source 64-KiB bound', async () => {
  registry.terrariums[0].has_camera = true; fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));
  const photos = path.join(notesDir, 'habitat/photos'); fs.mkdirSync(photos, { mode: 0o700 });
  const bytes = Buffer.alloc(1024 * 1024, 42); fs.writeFileSync(path.join(photos, 'generated.bin'), bytes);
  const open = fs.openSync.bind(fs), read = fs.readSync.bind(fs), close = fs.closeSync.bind(fs), sources = new Set(); let peak = 0;
  jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...rest) => {
    const fd = open(file, flags, ...rest);
    if (String(file).startsWith(paths().scratchDir + path.sep) && flags === (fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)) sources.add(fd);
    return fd;
  });
  jest.spyOn(fs, 'readSync').mockImplementation((fd, buffer, offset, length, position) => {
    if (sources.has(fd)) peak = Math.max(peak, length);
    return read(fd, buffer, offset, length, position);
  });
  jest.spyOn(fs, 'closeSync').mockImplementation(fd => { const result = close(fd); sources.delete(fd); return result; });
  const result = await createBackupArchiveToFile(args());
  expect(peak).toBe(65536); expect(sources.size).toBe(0);
  expect((await smallRead(result.path, password)).find(entry => entry.name.endsWith('generated.bin')).sha256).toBe(hash(bytes));
});
