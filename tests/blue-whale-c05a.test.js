'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { DEFAULT_LIMITS, C05ProbeError, safeFailure, resolveLimits, safeName, privateDirectory,
  createAdmission, cleanupOwned } = require('./helpers/blue-whale-c05a-policy');
const { nativeArguments, secretGuard, runSevenZip, DEADLINE_MS, parseListing, assertNativePayloads } = require('./helpers/blue-whale-c05a-native');
const { loadArtifacts, artifactTree, sha256 } = require('./helpers/blue-whale-c05a-artifacts');
const { createArchive, candidateFailure } = require('./helpers/blue-whale-c05a');
const { createEvidence } = require('./helpers/blue-whale-c05a-evidence');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'c05-policy-')); fs.chmodSync(root, 0o700); });
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

const entry = (filename = 'payload.bin', uncompressedSize = 3) => ({ filename, uncompressedSize,
  encrypted: true, zipCrypto: false, extraFieldAES: { strength: 3 }, directory: false, symlink: false, externalFileAttributes: 0 });

test('probe limits come from existing application quotas and private overrides can only lower them', () => {
  expect(DEFAULT_LIMITS).toEqual({ maxEntries: 5000, maxFileBytes: 50 * 1024 * 1024,
    maxTotalBytes: 512 * 1024 * 1024, maxArchiveBytes: 512 * 1024 * 1024 });
  expect(resolveLimits({ maxEntries: 5001, maxFileBytes: 10 })).toMatchObject({ maxEntries: 5000, maxFileBytes: 10 });
  for (const value of [-1, 1.5, '5', NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => resolveLimits({ maxEntries: value })).toThrow(expect.objectContaining({ code: 'C05_INVALID_LIMITS' }));
  }
});

test.each(['../escape', '/absolute', 'C:/absolute', 'C:relative', '..\\escape', 'a/../b', '.', '', 'nul\0name'])(
  'unsafe archive path is rejected: %#', name => {
    expect(() => safeName(name)).toThrow(expect.objectContaining({ code: 'C05_UNSAFE_ENTRY' }));
  });

test('normalized duplicates, file/parent collisions, symlinks and unsafe sizes fail before payload', () => {
  const admission = createAdmission();
  expect(admission.admit(entry('folder\\data.bin')).name).toBe('folder/data.bin');
  expect(() => admission.admit(entry('folder/data.bin'))).toThrow(expect.objectContaining({ code: 'C05_UNSAFE_ENTRY' }));
  const parent = createAdmission(); parent.admit(entry('parent'));
  expect(() => parent.admit(entry('parent/child'))).toThrow(expect.objectContaining({ code: 'C05_UNSAFE_ENTRY' }));
  const child = createAdmission(); child.admit(entry('parent/child'));
  expect(() => child.admit(entry('parent'))).toThrow(expect.objectContaining({ code: 'C05_UNSAFE_ENTRY' }));
  for (const changed of [{ symlink: true }, { externalFileAttributes: 0o120777 << 16 },
    { uncompressedSize: -1 }, { uncompressedSize: Number.MAX_SAFE_INTEGER + 1 }, { directory: true }]) {
    expect(() => createAdmission().admit({ ...entry(), ...changed })).toThrow(C05ProbeError);
  }
});

test('AES-128/192, ZipCrypto and plain entries never qualify as AES-256 evidence', () => {
  for (const changed of [{ encrypted: false }, { zipCrypto: true }, { extraFieldAES: { strength: 1 } },
    { extraFieldAES: { strength: 2 } }, { extraFieldAES: undefined }]) {
    expect(() => createAdmission().admit({ ...entry(), ...changed }))
      .toThrow(expect.objectContaining({ code: 'C05_UNSUPPORTED_ENCRYPTION' }));
  }
  const directory = createAdmission().admit({ ...entry('folder/', 0), directory: true, encrypted: false });
  directory.finish();
});

test('entry count, metadata totals and actual streaming growth use independent checks', () => {
  expect(() => createAdmission({ maxEntries: 0 }).admit(entry())).toThrow(expect.objectContaining({ code: 'C05_QUOTA_EXCEEDED' }));
  expect(() => createAdmission({ maxFileBytes: 2 }).admit(entry())).toThrow(expect.objectContaining({ code: 'C05_QUOTA_EXCEEDED' }));
  const total = createAdmission({ maxTotalBytes: 5 }); total.admit(entry('first'));
  expect(() => total.admit(entry('second'))).toThrow(expect.objectContaining({ code: 'C05_QUOTA_EXCEEDED' }));
  const growing = createAdmission().admit(entry()); growing.account(Buffer.alloc(2));
  expect(() => growing.account(Buffer.alloc(2))).toThrow(expect.objectContaining({ code: 'C05_QUOTA_EXCEEDED' }));
  const short = createAdmission().admit(entry()); short.account(Buffer.alloc(2));
  expect(() => short.finish()).toThrow(expect.objectContaining({ code: 'C05_FIDELITY_FAILED' }));
  const exact = createAdmission().admit(entry()); exact.account(Buffer.alloc(3)); exact.finish();
});

test('private directory checks reject links, unsafe modes and unavailable roots without adopting them', () => {
  privateDirectory(root);
  const alias = path.join(root, 'alias'); fs.symlinkSync(root, alias);
  expect(() => privateDirectory(alias)).toThrow(expect.objectContaining({ code: 'C05_PROFILE_BLOCKED' }));
  fs.chmodSync(root, 0o775);
  expect(() => privateDirectory(root)).toThrow(C05ProbeError);
  fs.chmodSync(root, 0o700);
  expect(() => privateDirectory(path.join(root, 'missing'))).toThrow(C05ProbeError);
});

test('safe failures never retain raw exception text and cleanup failure preserves the primary classification', () => {
  const secret = crypto.randomBytes(24).toString('base64url');
  const safe = safeFailure(new Error(secret));
  expect(safe.code).toBe('C05_CANDIDATE_REJECTED');
  expect(JSON.stringify(safe).includes(secret)).toBe(false);
  expect(safeFailure(new Error(secret), { aborted: true }).code).toBe('C05_CANCELLED');
  expect(safeFailure(safe)).toBe(safe);
  const remove = () => { throw new Error(secret); };
  expect(cleanupOwned(root, safe, remove)).toBe(safe);
  expect(safe.cleanupCode).toBe('C05_CLEANUP_FAILED');
  expect(cleanupOwned(root, null, remove).code).toBe('C05_CLEANUP_FAILED');
  const owned = path.join(root, 'owned'); fs.mkdirSync(owned, { mode: 0o700 });
  expect(cleanupOwned(owned, null)).toBeNull();
  expect(fs.existsSync(owned)).toBe(false);
});

test('artifact loading is explicit, pin-checked and never silently installed or skipped', () => {
  expect(() => loadArtifacts(undefined)).toThrow(expect.objectContaining({ code: 'C05_PROFILE_BLOCKED' }));
  expect(() => loadArtifacts(root)).toThrow(expect.objectContaining({ code: 'C05_PROFILE_BLOCKED' }));
  fs.writeFileSync(path.join(root, 'zip.js-2.23.0.tgz'), 'unverified', { mode: 0o600 });
  expect(() => loadArtifacts(root)).toThrow(expect.objectContaining({ code: 'C05_PROFILE_BLOCKED' }));
  expect(fs.readdirSync(root)).toEqual(['zip.js-2.23.0.tgz']);
  const before = artifactTree(root); fs.appendFileSync(path.join(root, 'zip.js-2.23.0.tgz'), 'changed');
  expect(artifactTree(root)).not.toBe(before);
  expect(sha256(Buffer.from('same'))).toBe(sha256(Buffer.from('same')));
});

test('7-Zip argv selects AES256 and accounts for the creation/extraction prompt asymmetry', () => {
  const created = nativeArguments('create', '/owned/cipher.zip', ['payload.bin']);
  expect(created).toContain('-mem=AES256'); expect(created).toContain('-p');
  expect(nativeArguments('extract', '/owned/cipher.zip', ['payload.bin'])).not.toContain('-p');
  expect(nativeArguments('test', '/owned/cipher.zip', [])).not.toContain('-p');
  expect(nativeArguments('list', '/owned/cipher.zip', [])).not.toContain('-p');
  expect(nativeArguments('create', '/owned/cipher.zip', ['-literal.bin']).indexOf('--'))
    .toBeLessThan(created.length);
  expect(() => nativeArguments('extract', '/owned/cipher.zip', [])).toThrow(C05ProbeError);
  expect(() => nativeArguments('shell', '/owned/cipher.zip', [])).toThrow(C05ProbeError);
});

test('secret-output detection includes secrets split across native output chunks', () => {
  const secret = crypto.randomBytes(24).toString('base64url'), guard = secretGuard(secret);
  guard(Buffer.from(secret.slice(0, 5)));
  expect(() => guard(Buffer.from(secret.slice(5)))).toThrow(expect.objectContaining({ code: 'C05_SECRET_EXPOSED' }));
  expect(() => secretGuard()(Buffer.from('public metadata'))).not.toThrow();
});

function nativeFrame() {
  const child = new EventEmitter(), input = [];
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin = new Writable({ write(chunk, _encoding, callback) { input.push(Buffer.from(chunk)); callback(); } });
  child.exitCode = null; child.signalCode = null;
  child.kill = jest.fn(() => true);
  const spawnImpl = jest.fn(() => child);
  const password = crypto.randomBytes(24).toString('base64url');
  const archivePath = path.join(root, 'cipher.zip'); fs.writeFileSync(archivePath, 'generated fixture', { mode: 0o600 });
  const start = overrides => runSevenZip({ mode: 'extract', binary: '/private/pinned/7zz', cwd: root,
    archivePath, names: ['payload.bin'], password, spawnImpl, ...overrides });
  const close = (code = 0, signal = null) => { child.exitCode = code; child.signalCode = signal; child.emit('close', code, signal); };
  return { child, input, spawnImpl, password, archivePath, start, close };
}

test('native secret uses only stdin; completion waits for close and returns no raw output', async () => {
  const f = nativeFrame(), chunks = [];
  const result = f.start({ onStdout: chunk => { chunks.push(chunk.length); } });
  const [_binary, args, options] = f.spawnImpl.mock.calls[0];
  expect(args.some(value => value.includes(f.password))).toBe(false);
  expect(Object.values(options.env).some(value => value.includes(f.password))).toBe(false);
  expect(Buffer.concat(f.input).equals(Buffer.from(`${f.password}\n${f.password}\n`))).toBe(true);
  f.child.stdout.write('payload'); f.close();
  expect(await result).toMatchObject({ nativeClosed: true, exitCode: 0, stdoutBytes: 7,
    secretInArgumentsOrEnvironment: false, secretInCapturedOutput: false });
  expect(chunks).toEqual([7]);
});

test.each(['cancel', 'timeout', 'secret', 'quota', 'sink', 'stderr'])('native %s failure kills the owned child and waits for close', async mode => {
  jest.useFakeTimers();
  const f = nativeFrame(), controller = new AbortController(); let settled = false;
  const result = f.start({ signal: controller.signal, stdoutLimit: mode === 'quota' ? 1 : 65536,
    onStdout: mode === 'sink' ? () => { throw new Error('untrusted diagnostic'); } : () => {} });
  result.catch(() => { settled = true; });
  if (mode === 'cancel') controller.abort();
  else if (mode === 'timeout') jest.advanceTimersByTime(DEADLINE_MS);
  else if (mode === 'secret') { f.child.stdout.write(f.password.slice(0, 5)); f.child.stdout.write(f.password.slice(5)); }
  else if (mode === 'stderr') f.child.stderr.write(Buffer.alloc(65537));
  else f.child.stdout.write('large');
  expect(f.child.kill).toHaveBeenCalledWith('SIGKILL'); expect(settled).toBe(false);
  f.close(null, 'SIGKILL');
  const code = { cancel: 'C05_CANCELLED', timeout: 'C05_NATIVE_TIMEOUT', secret: 'C05_SECRET_EXPOSED',
    quota: 'C05_QUOTA_EXCEEDED', sink: 'C05_NATIVE_REJECTED', stderr: 'C05_QUOTA_EXCEEDED' }[mode];
  await expect(result).rejects.toMatchObject({ code, nativeClosed: true });
});

test('native validation preserves foreign archives and abort-before-start launches nothing', async () => {
  const f = nativeFrame();
  await expect(f.start({ mode: 'create' })).rejects.toMatchObject({ code: 'C05_OWNERSHIP_CONFLICT' });
  expect(f.spawnImpl).not.toHaveBeenCalled(); expect(fs.readFileSync(f.archivePath, 'utf8')).toBe('generated fixture');
  const controller = new AbortController(); controller.abort();
  await expect(f.start({ signal: controller.signal })).rejects.toMatchObject({ code: 'C05_CANCELLED' });
  expect(f.spawnImpl).not.toHaveBeenCalled();
  await expect(f.start({ password: 'bad\nchannel' })).rejects.toMatchObject({ code: 'C05_INVALID_PASSWORD_CHANNEL' });
});

test('reader setup closes its real descriptor when fstat fails and preserves the source', async () => {
  const file = path.join(root, 'generated.bin'), bytes = Buffer.from('generated fixture');
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  let descriptor;
  const original = fs.fstatSync;
  jest.spyOn(fs, 'fstatSync').mockImplementationOnce(fd => { descriptor = fd; throw new Error('injected metadata fault'); });
  const close = jest.spyOn(fs, 'closeSync');
  await expect(createArchive({ zip: { Reader: class {}, ZipWriter: class { async close() {} } }, sourceRoot: root, names: ['generated.bin'],
    outputPath: path.join(root, 'cipher.zip'), password: crypto.randomBytes(24).toString('base64url') }))
    .rejects.toMatchObject({ code: 'C05_CANDIDATE_REJECTED' });
  expect(Number.isInteger(descriptor)).toBe(true); expect(close).toHaveBeenCalledWith(descriptor);
  expect(() => original(descriptor)).toThrow(expect.objectContaining({ code: 'EBADF' }));
  expect(fs.readFileSync(file).equals(bytes)).toBe(true); expect(fs.existsSync(path.join(root, 'cipher.zip'))).toBe(false);
});

test('authentication classification cannot count unrelated policy and read-limit failures as tampering', () => {
  const zip = { ERR_UNSAFE_FILENAME: 'unsafe filename', ERR_INVALID_PASSWORD: 'invalid password', ERR_INVALID_AUTHENTICATION_CODE: 'invalid authentication code' };
  expect(candidateFailure(zip, new Error(zip.ERR_INVALID_AUTHENTICATION_CODE)).code).toBe('C05_AUTHENTICATION_FAILED');
  expect(candidateFailure(zip, new Error(zip.ERR_INVALID_PASSWORD)).code).toBe('C05_AUTHENTICATION_FAILED');
  expect(candidateFailure(zip, new C05ProbeError('C05_READ_LIMIT')).code).toBe('C05_READ_LIMIT');
  expect(candidateFailure(zip, new C05ProbeError('C05_UNSUPPORTED_ENCRYPTION')).code).toBe('C05_UNSUPPORTED_ENCRYPTION');
  expect(candidateFailure(zip, new Error('unrelated')).code).not.toBe('C05_AUTHENTICATION_FAILED');
});

test('native listing exposes only bounded normalized entry evidence and checks every payload', () => {
  const listing = parseListing('Path = données/µ.bin\nFolder = -\nSize = 3\nEncrypted = +\nMethod = AES-256 Deflate\n\nPath = folder\nFolder = +\nSize = 0\nEncrypted = -\nMethod = Store\n');
  expect(listing).toEqual([{ name: 'données/µ.bin', directory: false, size: 3, aes256: true },
    { name: 'folder', directory: true, size: 0, aes256: false }]);
  expect(() => assertNativePayloads(listing, new Map([['données/µ.bin', { size: 3 }]]))).not.toThrow();
  expect(() => parseListing('Path = ../escape\nSize = 3')).toThrow(C05ProbeError);
  expect(() => parseListing('Path = payload\nSize = invalid')).toThrow(C05ProbeError);
});

test.each(['unexpected', 'plain', 'duplicate', 'size'])('forward acceptance refuses %s payload evidence', kind => {
  const expected = new Map([['first.bin', { size: 3 }], ['second.bin', { size: 3 }]]);
  const entries = [{ name: 'first.bin', size: 3, aes256: true, directory: false }, { name: 'second.bin', size: 3, aes256: true, directory: false }];
  if (kind === 'unexpected') entries.push({ name: 'extra.bin', size: 1, aes256: true });
  if (kind === 'plain') entries[1].aes256 = false;
  if (kind === 'duplicate') entries[1].name = 'first.bin';
  if (kind === 'size') entries[1].size = 4;
  expect(() => assertNativePayloads(entries, expected)).toThrow(expect.objectContaining({
    code: kind === 'plain' ? 'C05_UNSUPPORTED_ENCRYPTION' : 'C05_FIDELITY_FAILED' }));
});

test.each(['case', 'root'])('a %s cleanup fault leaves only incomplete report evidence and throws', scope => {
  const owned = path.join(root, 'owned'); fs.mkdirSync(owned, { mode: 0o700 });
  const workspace = path.join(owned, 'case'); fs.mkdirSync(workspace, { mode: 0o700 });
  const reportPath = path.join(root, 'report.json');
  const evidence = createEvidence(['control'], (directory, options) => {
    if (directory === (scope === 'case' ? workspace : owned)) throw new Error('injected cleanup failure');
    fs.rmSync(directory, options);
  });
  evidence.propose({ id: 'control', passed: true });
  if (scope === 'case') expect(() => evidence.completeCase(workspace)).toThrow(expect.objectContaining({ code: 'C05_CLEANUP_FAILED' }));
  else evidence.completeCase(workspace);
  if (scope === 'root') expect(() => evidence.publish(owned, reportPath, {})).toThrow(expect.objectContaining({ code: 'C05_CLEANUP_FAILED' }));
  else evidence.publish(owned, reportPath, {});
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  expect(report.status).toBe('incomplete'); expect(report.cleanupComplete).toBe(false);
  if (scope === 'case') expect(report.cases).toEqual([]);
});

test('passing evidence is published only after accepted case and root cleanup', () => {
  const owned = path.join(root, 'owned'); fs.mkdirSync(owned, { mode: 0o700 });
  const workspace = path.join(owned, 'case'); fs.mkdirSync(workspace, { mode: 0o700 });
  const evidence = createEvidence(['control']), reportPath = path.join(root, 'report.json');
  evidence.propose({ id: 'control', passed: true }); evidence.completeCase(workspace);
  const report = evidence.publish(owned, reportPath, {});
  expect(fs.existsSync(owned)).toBe(false); expect(report.status).toBe('local-probe-passed');
  expect(report.cleanupComplete).toBe(true); expect(fs.statSync(reportPath).mode & 0o777).toBe(0o600);
});
