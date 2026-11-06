'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { openEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
const { createEncryptedFixture, sha256 } = require('./helpers/blue-whale-c06b-fixture');
const { loadPinnedNativeZip } = require('../lib/backup-encrypted-zip');

let fixtureRoot;
let fixture;

beforeEach(async () => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'c06b-entry-lifetime-'));
  fs.chmodSync(fixtureRoot, 0o700);
  fixture = await createEncryptedFixture(fixtureRoot, { photoBytes: 512 });
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

function overlapArchive(bytes) {
  const endSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const end = bytes.lastIndexOf(endSignature);
  if (end < 0) throw new Error('test ZIP is missing its end record');
  const centralStart = bytes.readUInt32LE(end + 16);
  const centralEnd = centralStart + bytes.readUInt32LE(end + 12);
  let central = centralStart;
  const rows = [];
  while (central < centralEnd && bytes.readUInt32LE(central) === 0x02014b50) {
    const nameLength = bytes.readUInt16LE(central + 28);
    const extraLength = bytes.readUInt16LE(central + 30);
    const commentLength = bytes.readUInt16LE(central + 32);
    const header = Buffer.from(bytes.subarray(central, central + 46));
    rows.push({
      header,
      name: Buffer.from(bytes.subarray(central + 46, central + 46 + nameLength)),
      extra: Buffer.from(bytes.subarray(central + 46 + nameLength, central + 46 + nameLength + extraLength)),
      comment: Buffer.from(bytes.subarray(central + 46 + nameLength + extraLength,
        central + 46 + nameLength + extraLength + commentLength)),
      localOffset: bytes.readUInt32LE(central + 42)
    });
    central += 46 + nameLength + extraLength + commentLength;
  }
  if (rows.length < 2) throw new Error('test ZIP needs two central-directory entries');
  rows[1].header.writeUInt16LE(rows[0].name.length, 28);
  rows[1].header.writeUInt32LE(rows[0].localOffset, 42);
  rows[1].name = Buffer.from(rows[0].name);
  const centralDirectory = Buffer.concat(rows.flatMap(row => [row.header, row.name, row.extra, row.comment]));
  const endRecord = Buffer.from(bytes.subarray(end));
  endRecord.writeUInt32LE(centralDirectory.length, 12);
  return {
    bytes: Buffer.concat([bytes.subarray(0, centralStart), centralDirectory, endRecord]),
    firstName: rows[0].name.toString('utf8')
  };
}

function instrumentEntries(zip, onEntry, onAfterYield) {
  const originalGenerator = zip.ZipReader.prototype.getEntriesGenerator;
  return {
    ...zip,
    ZipReader: class extends zip.ZipReader {
      async *getEntriesGenerator(...args) {
        for await (const entry of originalGenerator.apply(this, args)) {
          const originalGetData = entry.getData.bind(entry);
          entry.getData = async (...dataArgs) => {
            try { return await originalGetData(...dataArgs); }
            catch (error) { onEntry?.failed?.(entry, error); throw error; }
          };
          onEntry?.seen?.(entry);
          yield entry;
          onAfterYield?.(entry);
        }
      }
    }
  };
}

test('real pinned SDK callbacks remain usable while getData is pending, then only extraction callbacks are released', async () => {
  const zip = loadPinnedNativeZip();
  let enterPending;
  const pending = new Promise(resolve => { enterPending = resolve; });
  let releasePending;
  const held = new Promise(resolve => { releasePending = resolve; });
  let opened = false;
  let heldEntry;
  const releasedEntries = [];
  const loadZip = () => instrumentEntries(zip, {
    seen(entry) {
      if (heldEntry || !fixture.known.has(entry.filename)) return;
      heldEntry = entry;
      const getData = entry.getData.bind(entry);
      entry.getData = async (...args) => { enterPending(); await held; return getData(...args); };
    }
  }, entry => {
    if (entry.getData === undefined && entry.arrayBuffer === undefined) releasedEntries.push(entry);
  });
  const opening = openEncryptedRestoreDataset({ ...fixture.options, loadZip })
    .then(handle => { opened = true; return handle; });
  try {
    await pending;
    expect(opened).toBe(false);
    expect(typeof heldEntry.getData).toBe('function');
    expect(typeof heldEntry.arrayBuffer).toBe('function');
    const expected = fixture.known.get(heldEntry.filename);
    expect(Buffer.from(await heldEntry.arrayBuffer())).toEqual(expected);
    const metadata = {
      filename: heldEntry.filename,
      uncompressedSize: heldEntry.uncompressedSize,
      compressedSize: heldEntry.compressedSize,
      offset: heldEntry.offset,
      localDirectory: { ...heldEntry.localDirectory },
      warnings: [...heldEntry.warnings]
    };
    releasePending();
    const dataset = await opening;
    expect(opened).toBe(true);
    expect(releasedEntries.length).toBe(dataset.entries.length);
    expect(heldEntry.getData).toBeUndefined();
    expect(heldEntry.arrayBuffer).toBeUndefined();
    expect({
      filename: heldEntry.filename,
      uncompressedSize: heldEntry.uncompressedSize,
      compressedSize: heldEntry.compressedSize,
      offset: heldEntry.offset,
      localDirectory: { ...heldEntry.localDirectory },
      warnings: [...heldEntry.warnings]
    }).toEqual(metadata);
    for (const [name, bytes] of fixture.known) expect(await dataset.readEntryBuffer(name)).toEqual(bytes);
    await expect(dataset.close()).resolves.toMatchObject({ quiescent: true, cleanupComplete: true });
  } finally {
    releasePending();
    await opening.catch(() => {});
  }
});

test('failed late authentication preserves failing-entry callbacks and returns no handle', async () => {
  const damaged = fs.readFileSync(fixture.options.archivePath);
  const localHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  let offset = damaged.indexOf(localHeader), last = offset;
  while (offset >= 0) { last = offset; offset = damaged.indexOf(localHeader, offset + 4); }
  const payload = last + 30 + damaged.readUInt16LE(last + 26) + damaged.readUInt16LE(last + 28);
  damaged[payload + 18] ^= 0x1;
  const archivePath = path.join(fixtureRoot, 'late-damaged-ciphertext.zip');
  fs.writeFileSync(archivePath, damaged, { mode: 0o600 });
  const zip = loadPinnedNativeZip();
  const releasedEntries = [];
  let failedEntry;
  let fsyncCalls = 0;
  const instrumentedZip = instrumentEntries(zip, {
    failed(entry) { failedEntry = entry; }
  }, entry => {
    if (entry.getData === undefined && entry.arrayBuffer === undefined) releasedEntries.push(entry);
  });
  const error = await openEncryptedRestoreDataset({
    ...fixture.options,
    archivePath,
    expectedSha256: sha256(damaged),
    expectedSize: damaged.length,
    fsImpl: { ...fs, fsyncSync() { fsyncCalls++; } },
    loadZip: () => instrumentedZip
  }).catch(value => value);
  expect(error.code).toBe('RESTORE_AUTHENTICATION_FAILED');
  expect(releasedEntries.length).toBeGreaterThan(0);
  expect(typeof failedEntry.getData).toBe('function');
  expect(typeof failedEntry.arrayBuffer).toBe('function');
  expect(fsyncCalls).toBe(0);
  expect(error.cleanup.cleanupComplete).toBe(true);
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test('pinned SDK reports its real overlap error after the prior public entry callbacks are released', async () => {
  const damaged = overlapArchive(fs.readFileSync(fixture.options.archivePath));
  const archivePath = path.join(fixtureRoot, 'overlapping-central-range.zip');
  fs.writeFileSync(archivePath, damaged.bytes, { mode: 0o600 });
  const zip = loadPinnedNativeZip();
  const releasedEntries = [];
  let overlapError;
  const instrumentedZip = instrumentEntries(zip, {
    failed(_entry, error) { if (error?.overlappingEntry) overlapError = error; }
  }, entry => {
    if (entry.getData === undefined && entry.arrayBuffer === undefined) releasedEntries.push(entry);
  });
  const SDKReader = instrumentedZip.ZipReader;
  const testOnlyArchive = {
    ...instrumentedZip,
    ZipReader: class extends SDKReader {
      constructor(reader, options) {
        expect(options.checkLocalFilename).toBe(true);
        super(reader, options);
      }
      async *getEntriesGenerator(...args) {
        let index = 0;
        for await (const entry of super.getEntriesGenerator(...args)) {
          if (index === 1) entry.filename = 'notes/habitat/photos/overlap-trigger.bin';
          index++;
          yield entry;
        }
      }
    }
  };
  const error = await openEncryptedRestoreDataset({
    ...fixture.options,
    archivePath,
    expectedSha256: sha256(damaged.bytes),
    expectedSize: damaged.bytes.length,
    loadZip: () => testOnlyArchive
  }).catch(value => value);
  expect(error.code).toBe('RESTORE_ARCHIVE_INVALID');
  expect(overlapError?.message).toMatch(/overlap/i);
  expect(releasedEntries.length).toBeGreaterThan(0);
  expect(overlapError.overlappingEntry).toBe(releasedEntries[0]);
  expect(releasedEntries[0].filename).toBe(damaged.firstName);
  expect(releasedEntries[0].getData).toBeUndefined();
  expect(releasedEntries[0].arrayBuffer).toBeUndefined();
  expect(releasedEntries[0].localDirectory).toBeDefined();
  expect(releasedEntries[0].warnings).toBeDefined();
  expect(error.cleanup.cleanupComplete).toBe(true);
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});
