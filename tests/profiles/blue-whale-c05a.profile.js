'use strict';

// Explicit opt-in local probe. This is not part of default application CI and
// never installs tools, adopts a codec, reads live care data or publishes a backup.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadArtifacts, sha256 } = require('../helpers/blue-whale-c05a-artifacts');
const { createArchive, readArchive } = require('../helpers/blue-whale-c05a');
const { runSevenZip, assertNativePayloads } = require('../helpers/blue-whale-c05a-native');
const { createEvidence } = require('../helpers/blue-whale-c05a-evidence');
const { CHUNK_BYTES, MAX_READ_BYTES, C05ProbeError, privateDirectory } = require('../helpers/blue-whale-c05a-policy');

let artifacts, root, workspace, controller, originalFetch;
const evidence = createEvidence(['candidate-to-7zip', '7zip-to-candidate', 'wrong-password',
  'damaged-ciphertext', 'damaged-authentication-tag', 'damaged-truncation',
  'unsafe-traversal', 'unsafe-absolute', 'unsafe-drive', 'unsafe-normalized-duplicate', 'unsafe-symlink',
  'zipcrypto', 'listing-mixed-plain', 'listing-unexpected', 'quotas-and-ownership',
  'streaming-capability', 'cancellation', 'growth-and-cleanup']);
const pending = new Set();
const track = promise => { pending.add(promise); promise.then(() => pending.delete(promise), () => pending.delete(promise)); return promise; };
const freshPassword = () => crypto.randomBytes(24).toString('base64url');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

beforeAll(() => {
  originalFetch = global.fetch;
  global.fetch = () => Promise.reject(new C05ProbeError('C05_NETWORK_BLOCKED'));
  artifacts = loadArtifacts(process.env.C05_ARTIFACT_ROOT);
  root = fs.mkdtempSync(path.join(process.env.C05_ARTIFACT_ROOT, 'probe-')); fs.chmodSync(root, 0o700);
});
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(root, 'case-')); fs.chmodSync(workspace, 0o700);
  controller = new AbortController();
});
afterEach(async () => {
  controller?.abort(); await Promise.allSettled([...pending]);
  if (workspace) evidence.completeCase(workspace);
});
afterAll(() => {
  global.fetch = originalFetch;
  if (!root) return;
  const reportDir = path.join(process.env.C05_ARTIFACT_ROOT, 'reports');
  if (!fs.existsSync(reportDir)) fs.mkdirSync(reportDir, { mode: 0o700 });
  privateDirectory(reportDir);
  const report = { schemaVersion: 1, milestone: 'C05-a',
    observedAt: new Date().toISOString(), authority: false, fullGate: false, productionIntegration: false,
    librarySelected: false, resourceQualification512MiB: false, provenance: artifacts.provenance,
    requiredScope: ['Gaia plain-archive controls', 'candidate AES-ZIP probe', 'Linux 7-Zip'],
    deferredApplicationTargets: ['Windows/WinZip', 'macOS/Keka'], unqualified: ['arm64', 'full-limit resource envelope', 'C06', 'C07'] };
  const reportPath = path.join(reportDir, `c05a-${crypto.randomBytes(8).toString('hex')}.json`);
  evidence.publish(root, reportPath, report);
  console.info(`C05_A_SANITIZED_REPORT ${reportPath}`);
});

function fixtures(single = false) {
  const sourceRoot = path.join(workspace, 'sources'); fs.mkdirSync(sourceRoot, { mode: 0o700 });
  const data = single ? new Map([['stream.bin', crypto.randomBytes(1024 * 1024)]]) : new Map([
    ['empty.bin', Buffer.alloc(0)], ['one-kib.bin', crypto.randomBytes(1024)],
    ['données/µ-data.bin', crypto.randomBytes(64 * 1024)],
    ['observations.jsonl', Buffer.concat([Buffer.from('{"resident_sighted":false}\r\n\r\n{malformed\r\n'), Buffer.from([255, 0, 10])])]
  ]);
  const expected = new Map();
  for (const [name, bytes] of data) {
    const file = path.join(sourceRoot, name); fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, bytes, { mode: 0o600 }); expected.set(name, { size: bytes.length, sha256: sha256(bytes) });
  }
  return { sourceRoot, data, expected, names: [...data.keys()] };
}

function candidate(f, password, extra = {}) {
  return track(createArchive({ zip: artifacts.zip, sourceRoot: f.sourceRoot, names: f.names,
    outputPath: path.join(workspace, 'candidate.zip'), password, signal: controller.signal, ...extra }));
}
function decode(archivePath, expected, password, extra = {}) {
  return track(readArchive({ zip: artifacts.zip, archivePath, outputParent: workspace,
    password, expected, signal: controller.signal, ...extra }));
}
function native(mode, cwd, archivePath, password, extra = {}) {
  return track(runSevenZip({ mode, binary: artifacts.binary, cwd, archivePath, password,
    signal: controller.signal, ...extra }));
}

test('candidate AES256 -> independent 7-Zip preserves every selected name and payload', async () => {
  const f = fixtures(), password = freshPassword();
  const created = await candidate(f, password), archivePath = path.join(workspace, 'candidate.zip');
  expect(fs.statSync(archivePath).mode & 0o777).toBe(0o600);
  const listing = (await native('list', workspace, archivePath)).entries;
  assertNativePayloads(listing, f.expected);
  expect((await native('test', workspace, archivePath, password)).nativeClosed).toBe(true);
  for (const [name, wanted] of f.expected) {
    const hash = crypto.createHash('sha256'); let size = 0;
    const result = await native('extract', workspace, archivePath, password, { names: [name],
      stdoutLimit: wanted.size, onStdout: chunk => { hash.update(chunk); size += chunk.length; } });
    expect(result.nativeClosed).toBe(true); expect(size === wanted.size && hash.digest('hex') === wanted.sha256).toBe(true);
    expect(sha256(fs.readFileSync(path.join(f.sourceRoot, name))) === wanted.sha256).toBe(true);
  }
  evidence.propose({ id: 'candidate-to-7zip', passed: true, fixtureEntries: f.expected.size,
    generatedSizes: [...f.expected.values()].map(item => item.size), listing, ...created });
});

test('independent 7-Zip AES256 -> candidate authenticates and verifies every generated entry', async () => {
  const f = fixtures(), password = freshPassword(), archivePath = path.join(workspace, 'native.zip');
  await native('create', f.sourceRoot, archivePath, password, { names: f.names });
  fs.chmodSync(archivePath, 0o600);
  assertNativePayloads((await native('list', workspace, archivePath)).entries, f.expected);
  const result = await decode(archivePath, f.expected, password);
  expect(result.verified).toBe(true); expect(result.entries.length).toBe(f.expected.size);
  expect(result.plaintextRetained).toBe(false); expect(result.metadataConfidentiality).toBe(false);
  evidence.propose({ id: '7zip-to-candidate', passed: true, entries: result.entries,
    maximumArchiveRead: result.maximumArchiveRead });
});

test('wrong passwords are rejected by both readers without accepted plaintext', async () => {
  const f = fixtures(), password = freshPassword(), wrong = freshPassword();
  await candidate(f, password); const archivePath = path.join(workspace, 'candidate.zip');
  expect((await decode(archivePath, f.expected, password)).verified).toBe(true);
  await expect(decode(archivePath, f.expected, wrong)).rejects.toMatchObject({ code: 'C05_AUTHENTICATION_FAILED' });
  await expect(native('test', workspace, archivePath, wrong)).rejects.toMatchObject({ code: 'C05_NATIVE_REJECTED', nativeClosed: true });
  expect(fs.readdirSync(workspace).some(name => name.startsWith('c05-unverified-'))).toBe(false);
  evidence.propose({ id: 'wrong-password', passed: true, correctPasswordControl: true, plaintextPublished: false });
});

async function encryptedLocation(archivePath, password) {
  const zip = artifacts.zip, reader = new zip.ZipReader(new zip.Uint8ArrayReader(fs.readFileSync(archivePath)), { password, useWebWorkers: false });
  try {
    const [entry] = await reader.getEntries();
    const fd = fs.openSync(archivePath, 'r'), header = Buffer.alloc(30);
    try { fs.readSync(fd, header, 0, 30, entry.offset); } finally { fs.closeSync(fd); }
    expect(header.readUInt32LE(0)).toBe(0x04034b50);
    const dataStart = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    return { dataStart, compressedSize: entry.compressedSize };
  } finally { await reader.close(); }
}

test.each(['ciphertext', 'authentication-tag', 'truncation'])('deliberate %s damage never qualifies as successful recovery', async kind => {
  const f = fixtures(true), password = freshPassword(); await candidate(f, password);
  const original = path.join(workspace, 'candidate.zip'), damaged = path.join(workspace, 'damaged.zip');
  expect((await decode(original, f.expected, password)).verified).toBe(true);
  const bytes = fs.readFileSync(original), location = await encryptedLocation(original, password);
  if (kind === 'truncation') fs.writeFileSync(damaged, bytes.subarray(0, bytes.length - 22), { mode: 0o600 });
  else {
    const encryptedLength = location.compressedSize - 18 - 10;
    expect(encryptedLength).toBeGreaterThan(0);
    const offset = kind === 'ciphertext' ? location.dataStart + 18 + Math.floor(encryptedLength / 2)
      : location.dataStart + location.compressedSize - 1;
    bytes[offset] ^= 0x40; fs.writeFileSync(damaged, bytes, { mode: 0o600 });
  }
  await expect(decode(damaged, f.expected, password)).rejects.toMatchObject({
    code: kind === 'truncation' ? 'C05_CANDIDATE_REJECTED' : 'C05_AUTHENTICATION_FAILED' });
  await expect(native('test', workspace, damaged, password)).rejects.toMatchObject({ code: 'C05_NATIVE_REJECTED', nativeClosed: true });
  expect(fs.readdirSync(workspace).some(name => name.startsWith('c05-unverified-'))).toBe(false);
  evidence.propose({ id: `damaged-${kind}`, passed: true, originalAuthenticated: true, plaintextPublished: false });
});

async function hostileArchive(password, entries, writerOptions = {}) {
  const writer = new artifacts.zip.ZipWriter(new artifacts.zip.Uint8ArrayWriter(), {
    password, encryptionStrength: 3, zipCrypto: false, useWebWorkers: false, ...writerOptions });
  for (const entry of entries) await writer.add(entry.name, new artifacts.zip.Uint8ArrayReader(Buffer.from('generated')),
    { lastModDate: new Date('2026-01-01T00:00:00Z'), ...entry.options });
  const file = path.join(workspace, 'hostile.zip');
  fs.writeFileSync(file, await writer.close(), { mode: 0o600 }); return file;
}

test.each([
  ['traversal', [{ name: '../escape' }]],
  ['absolute', [{ name: '/absolute' }]],
  ['drive', [{ name: 'C:/absolute' }]],
  ['normalized-duplicate', [{ name: 'folder\\entry' }, { name: 'folder/entry' }]],
  ['symlink', [{ name: 'link', options: { unixMode: 0o120777 } }]]
])('real encrypted %s metadata is rejected before accepted extraction', async (id, entries) => {
  const password = freshPassword(), archivePath = await hostileArchive(password, entries);
  const expected = id === 'normalized-duplicate'
    ? new Map([['folder/entry', { size: 9, sha256: sha256(Buffer.from('generated')) }]]) : new Map();
  let encountered = 0, authenticated = 0;
  await expect(decode(archivePath, expected, password, { onEntry: () => { encountered += 1; },
    onVerified: () => { authenticated += 1; } })).rejects.toMatchObject({ code: 'C05_UNSAFE_ENTRY' });
  if (id === 'normalized-duplicate') {
    expect(encountered).toBe(2); expect(authenticated).toBe(1);
  }
  expect(fs.readdirSync(workspace).some(name => name.startsWith('c05-unverified-'))).toBe(false);
  evidence.propose({ id: `unsafe-${id}`, passed: true, entriesEncountered: encountered, entriesAuthenticated: authenticated, plaintextPublished: false });
});

test('real ZipCrypto is refused rather than accepted as AES evidence', async () => {
  const password = freshPassword(), archivePath = await hostileArchive(password, [{ name: 'legacy.bin' }], { zipCrypto: true });
  await expect(decode(archivePath, new Map(), password)).rejects.toMatchObject({ code: 'C05_UNSUPPORTED_ENCRYPTION' });
  evidence.propose({ id: 'zipcrypto', passed: true, acceptedAsAes: false });
});

test.each(['mixed-plain', 'unexpected'])('independent listing refuses a real %s archive', async kind => {
  const password = freshPassword();
  const archivePath = await hostileArchive(password, [
    { name: 'first.bin', options: { password } },
    { name: 'second.bin', options: kind === 'mixed-plain' ? {} : { password } }
  ], { password: undefined });
  const expected = new Map([['first.bin', { size: 9, sha256: sha256(Buffer.from('generated')) }]]);
  if (kind === 'mixed-plain') expected.set('second.bin', expected.get('first.bin'));
  const listing = (await native('list', workspace, archivePath)).entries;
  expect(listing.length).toBe(2); expect(listing[0].aes256).toBe(true);
  expect(listing[1].aes256).toBe(kind !== 'mixed-plain');
  expect(() => assertNativePayloads(listing, expected)).toThrow(expect.objectContaining({
    code: kind === 'mixed-plain' ? 'C05_UNSUPPORTED_ENCRYPTION' : 'C05_FIDELITY_FAILED' }));
  evidence.propose({ id: `listing-${kind}`, passed: true, archiveQualified: false });
});

test('small lowered quotas, foreign files and symlink destinations retain their exact safety boundaries', async () => {
  const f = fixtures(), password = freshPassword(), outputPath = path.join(workspace, 'candidate.zip');
  await expect(candidate(f, password, { limits: { maxFileBytes: 1 } })).rejects.toMatchObject({ code: 'C05_QUOTA_EXCEEDED' });
  expect(fs.existsSync(outputPath)).toBe(false);
  await expect(candidate(f, password, { limits: { maxArchiveBytes: 32 } })).rejects.toMatchObject({ code: 'C05_QUOTA_EXCEEDED' });
  expect(fs.existsSync(outputPath)).toBe(false);
  fs.writeFileSync(outputPath, 'foreign sentinel', { mode: 0o600 });
  await expect(candidate(f, password)).rejects.toMatchObject({ code: 'C05_OWNERSHIP_CONFLICT' });
  expect(fs.readFileSync(outputPath, 'utf8')).toBe('foreign sentinel'); fs.unlinkSync(outputPath);
  await candidate(f, password);
  const alias = path.join(workspace, 'destination-link'); fs.symlinkSync(workspace, alias);
  await expect(decode(outputPath, f.expected, password, { outputParent: alias })).rejects.toMatchObject({ code: 'C05_PROFILE_BLOCKED' });
  evidence.propose({ id: 'quotas-and-ownership', passed: true, productionLimitsRaised: false });
});

test('file-backed output precedes source EOF and a held sink cannot announce completion', async () => {
  const f = fixtures(true), password = freshPassword(), gate = deferred(), reached = deferred();
  let bytesRead = 0, totalWritten = 0, parked = false, completed = false;
  const operation = candidate(f, password, { onSourceRead: event => { bytesRead += event.bytes; }, onOutput: event => {
    totalWritten = event.totalWritten;
    if (!parked && totalWritten > CHUNK_BYTES) { parked = true; reached.resolve(); return gate.promise; }
  } });
  operation.then(() => { completed = true; }, () => {});
  try {
    await Promise.race([reached.promise, operation.then(() => { throw new C05ProbeError('C05_STREAMING_NOT_OBSERVED'); })]);
    expect(bytesRead < 1024 * 1024).toBe(true); expect(completed).toBe(false);
    const before = totalWritten; await Promise.resolve(); expect(totalWritten).toBe(before);
    gate.resolve(); const result = await operation;
    expect(result.outputChunks).toBeGreaterThan(2); expect(result.maximumSourceRequest).toBeLessThanOrEqual(MAX_READ_BYTES);
    evidence.propose({ id: 'streaming-capability', passed: true, inputBytes: 1024 * 1024,
      outputBeforeSourceEof: true, heldSinkCompletionBlocked: true, ...result });
  } finally { gate.resolve(); }
});

test('creation and authenticated-read cancellation preserve sources and yield no verified result', async () => {
  const f = fixtures(true), password = freshPassword(), original = sha256(fs.readFileSync(path.join(f.sourceRoot, 'stream.bin')));
  await expect(candidate(f, password, { onSourceRead: () => controller.abort() }))
    .rejects.toMatchObject({ code: 'C05_CANCELLED' });
  expect(fs.existsSync(path.join(workspace, 'candidate.zip'))).toBe(false);
  controller = new AbortController(); await candidate(f, password);
  await expect(decode(path.join(workspace, 'candidate.zip'), f.expected, password, { onOutput: () => controller.abort() }))
    .rejects.toMatchObject({ code: 'C05_CANCELLED' });
  expect(fs.readdirSync(workspace).some(name => name.startsWith('c05-unverified-'))).toBe(false);
  expect(sha256(fs.readFileSync(path.join(f.sourceRoot, 'stream.bin'))) === original).toBe(true);
  evidence.propose({ id: 'cancellation', passed: true, verifiedResult: false, sourcePreserved: true });
});

test('source growth and a secondary cleanup fault do not produce false success or mask the primary', async () => {
  const f = fixtures(true), password = freshPassword(); let grew = false;
  await expect(candidate(f, password, { onSourceRead: () => {
    if (!grew) { grew = true; fs.appendFileSync(path.join(f.sourceRoot, 'stream.bin'), 'generated growth'); }
  } })).rejects.toMatchObject({ code: 'C05_SOURCE_CHANGED' });
  expect(fs.existsSync(path.join(workspace, 'candidate.zip'))).toBe(false);
  const fresh = new Map([['stream.bin', { size: fs.statSync(path.join(f.sourceRoot, 'stream.bin')).size,
    sha256: sha256(fs.readFileSync(path.join(f.sourceRoot, 'stream.bin'))) }]]);
  await candidate(f, password);
  await expect(decode(path.join(workspace, 'candidate.zip'), fresh, freshPassword(), { remove: () => { throw new Error('generated cleanup failure'); } }))
    .rejects.toMatchObject({ code: 'C05_AUTHENTICATION_FAILED', cleanupCode: 'C05_CLEANUP_FAILED' });
  evidence.propose({ id: 'growth-and-cleanup', passed: true, originalFailurePreserved: true });
});
