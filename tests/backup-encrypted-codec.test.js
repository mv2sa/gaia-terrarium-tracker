'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createEncryptedZipStream } = require('../lib/backup-encrypted-zip');
const { MAX_TOTAL_BYTES } = require('../lib/backup-manifest-v2-validation');

let root, file, password, bytes;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'c06-codec-')); fs.chmodSync(root, 0o700);
  file = path.join(root, 'staged.part'); bytes = Buffer.from('unique generated fixture');
  fs.writeFileSync(file, bytes, { mode: 0o600 }); password = crypto.randomBytes(24).toString('base64url');
});
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
const manifest = () => ({ files: [{ path: 'notes/payload.bin', size: bytes.length, sha256: hash(bytes) }] });
const entries = () => [{ name: 'backup-manifest.json', content: JSON.stringify(manifest()) }, { name: 'notes/payload.bin', filePath: file }];

function fakeZip(hooks = {}) {
  class Reader {}
  class Uint8ArrayReader extends Reader {
    constructor(value) { super(); this.value = value; this.size = value.length; }
    async readUint8Array(index, length) { return this.value.subarray(index, index + length); }
  }
  class ZipWriter {
    constructor(writable) { this.sink = writable.getWriter(); this.warnings = []; hooks.construct?.(this); }
    async add(name, reader) {
      await hooks.before?.(name, reader, this);
      if (hooks.read) await hooks.read(name, reader, this);
      else for (let offset = 0; offset < reader.size; offset += 65536) {
        await this.sink.write(await reader.readUint8Array(offset, Math.min(65536, reader.size - offset)));
      }
      await hooks.after?.(name, reader, this);
    }
    async close() {
      if (!this.closed) { this.closed = true; await this.sink.close(); }
      await hooks.close?.(this);
    }
  }
  return { Reader, Uint8ArrayReader, ZipWriter };
}

function consume(extra = {}, selected = entries()) {
  const stream = createEncryptedZipStream(selected, { passphrase: password, scratchDir: root,
    manifest: manifest(), loadZip: () => fakeZip(), ...extra });
  stream.resume(); return stream.completion;
}

test('sequential descriptor reads finish, verify and close before the next entry', async () => {
  const open = new Set(), originalOpen = fs.openSync, originalClose = fs.closeSync; let peak = 0;
  const fsImpl = { ...fs, openSync(...args) { const fd = originalOpen(...args); open.add(fd); peak = Math.max(peak, open.size); return fd; },
    closeSync(fd) { open.delete(fd); return originalClose(fd); } };
  await consume({ fsImpl }); expect(peak).toBe(1); expect(open.size).toBe(0);
});

test.each(['load', 'construct', 'add', 'close'])('secret-bearing SDK %s failures never escape raw or nested', async point => {
  const boom = Object.assign(new Error(password), { cause: new Error(password), errors: [new Error(password)] });
  const hooks = { construct: point === 'construct' ? () => { throw boom; } : undefined,
    before: point === 'add' ? () => { throw boom; } : undefined, close: point === 'close' ? () => { throw boom; } : undefined };
  let caught;
  try { await consume({ loadZip: () => { if (point === 'load') throw boom; return fakeZip(hooks); } }); }
  catch (error) { caught = error; }
  expect(caught?.code).toBe('BACKUP_ENCRYPTION_FAILED');
  expect(`${caught.stack}${JSON.stringify(caught)}`.includes(password)).toBe(false);
  expect(caught.cause).toBeUndefined(); expect(caught.errors).toBeUndefined();
});

test.each(['add', 'close'])('compression warnings at %s refuse publication instead of silent STORE fallback', async point => {
  const hooks = point === 'add' ? { after(_name, _reader, writer) { writer.warnings.push({}); } }
    : { close(writer) { writer.warnings.push({}); } };
  await expect(consume({ loadZip: () => fakeZip(hooks) })).rejects.toHaveProperty('code', 'BACKUP_ENCRYPTION_UNAVAILABLE');
});

test.each([
  { isFile: () => false }, { nlink: 2 }, { uid: -1 }, { size: 0 }
])('unsafe descriptor metadata closes the newly opened FD: %#', async changed => {
  let descriptor;
  const fsImpl = { ...fs, openSync(...args) { descriptor = fs.openSync(...args); return descriptor; },
    fstatSync(fd) { return Object.assign(fs.fstatSync(fd), changed); } };
  await expect(consume({ fsImpl })).rejects.toHaveProperty('code', 'BACKUP_EXPORT_SOURCE_UNSAFE');
  expect(() => fs.fstatSync(descriptor)).toThrow(expect.objectContaining({ code: 'EBADF' }));
});

test('a descriptor escaping the owned scratch directory is rejected and closed', async () => {
  let descriptor;
  const fsImpl = { ...fs, openSync(...args) { descriptor = fs.openSync(...args); return descriptor; },
    realpathSync(value) { return value.startsWith('/proc/') ? '/foreign/file' : fs.realpathSync(value); } };
  await expect(consume({ fsImpl })).rejects.toHaveProperty('code', 'BACKUP_EXPORT_SOURCE_UNSAFE');
  expect(() => fs.fstatSync(descriptor)).toThrow(expect.objectContaining({ code: 'EBADF' }));
});

test('descriptor-stat failure and constructor-close failure preserve safe unsettled ownership', async () => {
  let descriptor;
  const fsImpl = { ...fs, openSync(...args) { descriptor = fs.openSync(...args); return descriptor; },
    fstatSync() { throw new Error(password); }, closeSync() { throw new Error(password); } };
  try {
    await expect(consume({ fsImpl })).rejects.toMatchObject({ code: 'BACKUP_ENCRYPTION_FAILED', resourceUnsettled: true });
    expect(fs.fstatSync(descriptor).isFile()).toBe(true);
  } finally { fs.closeSync(descriptor); }
});

test.each(['short-read', 'changed-stat', 'changed-hash'])('staged %s is refused after owned reads', async kind => {
  let stats = 0;
  const fsImpl = { ...fs, readSync(...args) { return kind === 'short-read' ? 0 : fs.readSync(...args); },
    fstatSync(fd) { const stat = fs.fstatSync(fd); if (++stats === 2 && kind === 'changed-stat') stat.ino += 1; return stat; } };
  const data = manifest(); if (kind === 'changed-hash') data.files[0].sha256 = '0'.repeat(64);
  await expect(consume({ fsImpl, manifest: data })).rejects.toHaveProperty('code', 'OBSERVATION_SOURCE_CHANGED');
});

test.each(['index', 'oversize', 'negative'])('invalid source read %s requests fail without unbounded allocation', async kind => {
  const hooks = { async read(name, reader, writer) {
    if (name === 'backup-manifest.json') { await writer.sink.write(await reader.readUint8Array(0, reader.size)); return; }
    await reader.readUint8Array(kind === 'index' ? 1 : 0, kind === 'oversize' ? 65537 : kind === 'negative' ? -1 : 1);
  } };
  await expect(consume({ loadZip: () => fakeZip(hooks) })).rejects.toHaveProperty('code', 'BACKUP_EXPORT_SOURCE_UNSAFE');
});

test('a close fault cannot mask the primary safe classification and declares source quiescence unknown', async () => {
  let descriptor;
  const fsImpl = { ...fs, openSync(...args) { descriptor = fs.openSync(...args); return descriptor; }, closeSync() { throw new Error(password); } };
  const hooks = { before(name) { if (name !== 'backup-manifest.json') throw Object.assign(new Error(password), { code: 'ENOSPC' }); } };
  try {
    await expect(consume({ fsImpl, loadZip: () => fakeZip(hooks) })).rejects.toMatchObject({ code: 'BACKUP_EXPORT_DISK_FULL', resourceUnsettled: true });
  } finally { fs.closeSync(descriptor); }
});

test('a close-only fault is fixed and unsettled, never a successful stream', async () => {
  let descriptor;
  const fsImpl = { ...fs, openSync(...args) { descriptor = fs.openSync(...args); return descriptor; }, closeSync() { throw new Error(password); } };
  try { await expect(consume({ fsImpl })).rejects.toMatchObject({ code: 'BACKUP_ENCRYPTION_UNSETTLED', resourceUnsettled: true }); }
  finally { fs.closeSync(descriptor); }
});

test.each(['duplicate', 'unsafe', 'content-not-manifest', 'missing-record', 'bad-size'])('entry admission rejects %s', async kind => {
  const selected = entries(), data = manifest();
  if (kind === 'duplicate') selected.push(selected[1]);
  if (kind === 'unsafe') selected[1].name = '../escape';
  if (kind === 'content-not-manifest') selected[1] = { name: 'notes/payload.bin', content: bytes };
  if (kind === 'missing-record') data.files = [];
  if (kind === 'bad-size') data.files[0].size = -1;
  await expect(consume({ manifest: data }, selected)).rejects.toHaveProperty('code');
});

test('raw codec entry-count and declared-total guards retain the production ceilings', async () => {
  await expect(consume({}, Array(5001).fill(entries()[0]))).rejects.toHaveProperty('code', 'BACKUP_V2_LIMIT_EXCEEDED');
  const data = manifest(); data.files[0].size = MAX_TOTAL_BYTES + 1;
  await expect(consume({ manifest: data })).rejects.toHaveProperty('code', 'BACKUP_V2_LIMIT_EXCEEDED');
});

test('active source cancellation is propagated to the SDK and closes the descriptor', async () => {
  const controller = new AbortController(); let descriptor;
  const fsImpl = { ...fs, openSync(...args) { descriptor = fs.openSync(...args); return descriptor; } };
  const hooks = { before(name) { if (name !== 'backup-manifest.json') controller.abort(password); } };
  await expect(consume({ signal: controller.signal, fsImpl, loadZip: () => fakeZip(hooks) }))
    .rejects.toHaveProperty('code', 'BACKUP_EXPORT_CANCELLED');
  expect(() => fs.fstatSync(descriptor)).toThrow(expect.objectContaining({ code: 'EBADF' }));
});

test('abort before asynchronous codec initialization opens no source', async () => {
  const stream = createEncryptedZipStream(entries(), { passphrase: password, scratchDir: root, manifest: manifest() });
  stream.abort(); await expect(stream.completion).rejects.toHaveProperty('code', 'BACKUP_EXPORT_CANCELLED');
});

test('manifest content changes after preparation fail the captured content checksum', async () => {
  const selected = entries();
  const hooks = { construct() { selected[0].content += 'changed'; } };
  await expect(consume({ loadZip: () => fakeZip(hooks) }, selected)).rejects.toHaveProperty('code', 'OBSERVATION_SOURCE_CHANGED');
  expect(() => createEncryptedZipStream()).toThrow(expect.objectContaining({ code: 'BACKUP_ENCRYPTION_INVALID' }));
});

test('prepared authority inventory contributes staged descriptors, hashes and total accounting without SQLite', async () => {
  const authorityPath = 'sensor-authority/chunks/generated.jsonl';
  const data = { files: [], sensor_authority: { tables: [{ chunks: [{ path: authorityPath, size: bytes.length, sha256: hash(bytes) }] }] } };
  const selected = [{ name: 'backup-manifest.json', content: JSON.stringify(data) },
    { name: authorityPath, filePath: file, size: bytes.length, sha256: hash(bytes) }];
  await consume({ manifest: data }, selected);
  selected[1].size = MAX_TOTAL_BYTES + 1;
  await expect(consume({ manifest: data }, selected)).rejects.toHaveProperty('code', 'BACKUP_V2_LIMIT_EXCEEDED');
  selected[1].size = bytes.length; selected[1].sha256 = '0'.repeat(64);
  await expect(consume({ manifest: data }, selected)).rejects.toHaveProperty('code', 'OBSERVATION_SOURCE_CHANGED');
});

test('the explicit qualification worker has a closed case set and no import-time execution', async () => {
  const { qualifyGaiaExport } = require('./helpers/blue-whale-c06a-worker');
  await expect(qualifyGaiaExport('unknown')).rejects.toHaveProperty('code', 'C06_INVALID_CASE');
});

test('a manifest and decoded bytes that agree with each other cannot replace the original fixture expectation', () => {
  const { bindFixtureInventory } = require('./helpers/blue-whale-c06a-worker');
  const { framedSink } = require('./helpers/blue-whale-c05b');
  const photo = 'notes/habitat/photos/payload/entry-00000.bin', correct = Buffer.from('correct distinguishable fixture'), wrong = Buffer.from('bad');
  const expected = new Map([[photo, { size: correct.length, sha256: hash(correct) }]]);
  const wrongManifest = { files: [{ path: photo, size: wrong.length, sha256: hash(wrong) }] };
  const selfExpected = new Map([[photo, { size: wrong.length, sha256: hash(wrong) }]]), selfConsistent = framedSink([{ name: photo, size: wrong.length }], selfExpected);
  selfConsistent.write(wrong); expect(selfConsistent.finish().verifiedEntries).toBe(1);
  expect(() => bindFixtureInventory(wrongManifest, expected)).toThrow(expect.objectContaining({ code: 'C06_FIXTURE_FIDELITY_FAILED' }));
  expect(() => bindFixtureInventory({ files: [] }, expected)).toThrow(expect.objectContaining({ code: 'C06_FIXTURE_FIDELITY_FAILED' }));
  const bound = bindFixtureInventory({ files: [{ path: photo, ...expected.get(photo) }] }, expected);
  expect(bound.expected.get(photo)).toEqual(expected.get(photo)); expect(bound.expected.has('backup-manifest.json')).toBe(true);
});

test('fixture binding rejects duplicated/extra entries and independently includes prepared authority payloads', () => {
  const { bindFixtureInventory } = require('./helpers/blue-whale-c06a-worker');
  const a = { size: 1, sha256: hash('a') }, b = { size: 1, sha256: hash('b') }, expected = new Map([['notes/a', a], ['notes/b', b]]);
  expect(() => bindFixtureInventory({ files: [{ path: 'notes/a', ...a }, { path: 'notes/a', ...a }] }, expected)).toThrow();
  expect(() => bindFixtureInventory({ files: [{ path: 'notes/a', ...a }, { path: 'notes/extra', ...b }] }, expected)).toThrow();
  const authority = new Map([['sensor-authority/generated', a]]);
  expect(bindFixtureInventory({ files: [{ path: 'notes/a', ...a }, { path: 'notes/b', ...b }] }, expected, authority)
    .expected.get('sensor-authority/generated')).toEqual(a);
  expect(() => bindFixtureInventory({ files: [{ path: 'notes/a', ...a }, { path: 'notes/b', ...b }] }, expected, new Map([['notes/a', a]]))).toThrow();
});

test('a held real downstream consumer stalls before EOF and releasing it resumes the bounded stream', async () => {
  const { createGeneratedSources } = require('./helpers/blue-whale-c05b');
  const { observeHeldSinkPlateau } = require('./helpers/blue-whale-c06a-worker');
  const generated = createGeneratedSources(path.join(root, 'pressure'), [8 * 1024 * 1024], 'random');
  const sourceFile = path.join(generated.sourceRoot, generated.names[0]), descriptor = generated.expected.get(generated.names[0]);
  let sourceFd, readBytes = 0;
  const fsImpl = { ...fs, openSync(...args) { sourceFd = fs.openSync(...args); return sourceFd; },
    readSync(...args) { const count = fs.readSync(...args); readBytes += count; return count; } };
  const output = createEncryptedZipStream([{ name: 'notes/pressure.bin', filePath: sourceFile }], {
    passphrase: password, scratchDir: generated.sourceRoot, manifest: { files: [{ path: 'notes/pressure.bin', ...descriptor }] }, fsImpl });
  try {
    const observation = await observeHeldSinkPlateau(output, () => readBytes, descriptor.size);
    expect(observation).toMatchObject({ inputBytes: 8 * 1024 * 1024, plateauObserved: true, sourceEofReached: false });
    expect(readBytes).toBeLessThan(descriptor.size);
    output.resume(); await output.completion; expect(readBytes).toBe(descriptor.size);
    expect(() => fs.fstatSync(sourceFd)).toThrow(expect.objectContaining({ code: 'EBADF' }));
  } finally { output.abort(); await output.completion.catch(() => {}); }
});

test('the byte bridge projects an SDK abort before a Node stream diagnostic can expose it', async () => {
  let abortPromise;
  const hooks = { construct(writer) { abortPromise = writer.sink.abort(new Error(password)); abortPromise.catch(() => {}); } };
  const output = createEncryptedZipStream(entries(), { passphrase: password, scratchDir: root, manifest: manifest(), loadZip: () => fakeZip(hooks) });
  const destroy = jest.spyOn(output, 'destroy');
  const emitted = []; output.on('error', error => emitted.push(error)); output.resume();
  await expect(output.completion).rejects.toHaveProperty('code', 'BACKUP_ENCRYPTION_FAILED'); await abortPromise.catch(() => {});
  if (!output.closed) await new Promise(resolve => output.once('close', resolve));
  expect(destroy).toHaveBeenCalled();
  expect(destroy.mock.calls.every(([error]) => !error || !`${error.stack}${JSON.stringify(error)}`.includes(password))).toBe(true);
  expect(emitted.every(error => !`${error.stack}${JSON.stringify(error)}`.includes(password))).toBe(true);
});
