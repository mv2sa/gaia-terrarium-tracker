'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  validateRegistryRestoreBinding, registryPlanSha256, registryRepairIntentSha256,
  registryRepairSetSha256, createRegistryRestoreReceiptStore
} = require('../lib/restore-job/registry-publication-proof');

const binding = () => ({ jobId: '12345678-1234-4234-8234-123456789abc', archiveSha256: 'a'.repeat(64),
  mode: 'overwrite', lockToken: 'b'.repeat(48), planSha256: 'c'.repeat(64) });
const participant = () => ({ ...binding(), repairSha256: 'd'.repeat(64), preimageSha256: null, targetSha256: 'e'.repeat(64) });
let root, staging, notes, store;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-proof-'));
  staging = path.join(root, 'staging'); notes = path.join(root, 'notes');
  fs.mkdirSync(staging, { mode: 0o700 }); fs.mkdirSync(notes, { mode: 0o700 });
  store = createRegistryRestoreReceiptStore({ stagingDir: staging, notesDir: notes });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const file = id => path.join(staging, `restore-job-${id}.registry-receipt.json`);

test('binding validation is exact and rejects malformed identity', () => {
  expect(validateRegistryRestoreBinding(binding())).toEqual(binding());
  for (const value of [{ ...binding(), extra: true }, { ...binding(), jobId: '../bad' },
    { ...binding(), lockToken: 'a'.repeat(47) }, { ...binding(), mode: 'unknown' },
    { ...binding(), planSha256: `${'a'.repeat(64)}\n` }]) {
    expect(() => validateRegistryRestoreBinding(value)).toThrow();
  }
});

test('plan, intent and set hashes bind immutable scope and ignore mutable publication', () => {
  const plan = { repairIds: ['b', 'a'], expected: { a: null, b: { id: 'b' } },
    target: { a: { id: 'a' }, b: { id: 'b' } },
    topLevel: { default_terrarium: { exists: false }, target: { default_terrarium: { exists: true, value: 'a' } } },
    targetRegistry: { ignored: true }, publication: { completed: false } };
  const digest = registryPlanSha256(plan);
  expect(registryPlanSha256({ ...plan, repairIds: ['a', 'b'], targetRegistry: {}, publication: { completed: true } })).toBe(digest);
  expect(registryPlanSha256({ ...plan, target: { ...plan.target, a: { id: 'a', name: 'changed' } } })).not.toBe(digest);
  expect(() => registryPlanSha256({ ...plan, repairIds: ['a', 'a'] })).toThrow();
  const record = { version: 3, terrarium_id: 'a', registry_restore_binding: binding(), publication_completed: false };
  const intent = registryRepairIntentSha256(record);
  expect(registryRepairIntentSha256({ ...record, publication_completed: true })).toBe(intent);
  expect(registryRepairIntentSha256({ ...record, terrarium_id: 'b' })).not.toBe(intent);
  const set = [{ terrariumId: 'a', intentSha256: intent }, { terrariumId: 'b', intentSha256: 'f'.repeat(64) }];
  expect(registryRepairSetSha256(set)).toBe(registryRepairSetSha256([...set].reverse()));
  expect(() => registryRepairSetSha256([set[0], set[0]])).toThrow();
  expect(() => registryRepairSetSha256([{ ...set[0], extra: 1 }])).toThrow();
});

test('absent, durable seal, idempotent seal and mismatched participant', () => {
  const value = participant();
  expect(store.readReceipt(value.jobId)).toBeNull();
  expect(store.sealReceipt(value)).toBeUndefined();
  expect(fs.statSync(file(value.jobId)).mode & 0o777).toBe(0o600);
  expect(store.readReceipt(value.jobId)).toEqual(value);
  expect(store.sealReceipt(value)).toBeUndefined();
  expect(() => store.sealReceipt({ ...value, mode: 'additive' })).toThrow();
  expect(store.readReceipt(value.jobId)).toEqual(value);
  expect(fs.readdirSync(staging)).toEqual([path.basename(file(value.jobId))]);
});

test('recovers a linked but unsealed receipt only for the exact trusted participant', () => {
  const value = participant(), target = file(value.jobId);
  const temporary = path.join(staging, `.registry-receipt-${value.jobId}-${'a'.repeat(48)}.tmp`);
  const orphan = path.join(staging, `.registry-receipt-${value.jobId}-${'b'.repeat(48)}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  fs.writeFileSync(orphan, 'unknown evidence', { mode: 0o600 });
  fs.linkSync(temporary, target);
  expect(store.readReceipt(value.jobId)).toBeNull();
  expect(() => store.sealReceipt({ ...value, mode: 'additive' })).toThrow();
  expect(fs.existsSync(temporary)).toBe(true);
  store.sealReceipt(value);
  expect(fs.existsSync(temporary)).toBe(false);
  expect(fs.readFileSync(orphan, 'utf8')).toBe('unknown evidence');
  expect(store.readReceipt(value.jobId)).toEqual(value);
  store.sealReceipt(value);
  expect(fs.statSync(target).nlink).toBe(1);
});

test('rejects unrecognized and extra hardlinks without removing evidence', () => {
  const value = participant(), target = file(value.jobId);
  const otherJob = path.join(staging, `.registry-receipt-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa-${'a'.repeat(48)}.tmp`);
  fs.writeFileSync(target, JSON.stringify(value), { mode: 0o600 });
  fs.linkSync(target, otherJob);
  expect(() => store.readReceipt(value.jobId)).toThrow();
  expect(() => store.sealReceipt(value)).toThrow();
  fs.unlinkSync(otherJob);
  const alias = path.join(staging, `.registry-receipt-${value.jobId}-${'a'.repeat(48)}.tmp`);
  fs.linkSync(target, alias);
  fs.linkSync(target, otherJob);
  expect(() => store.readReceipt(value.jobId)).toThrow();
  expect(() => store.sealReceipt(value)).toThrow();
  expect(fs.existsSync(alias)).toBe(true);
  expect(fs.existsSync(otherJob)).toBe(true);
});

test('an orphaned pre-link temporary does not prevent a new seal', () => {
  const value = participant();
  const orphan = path.join(staging, `.registry-receipt-${value.jobId}-${'c'.repeat(48)}.tmp`);
  fs.writeFileSync(orphan, 'partial', { mode: 0o600 });
  store.sealReceipt(value);
  expect(store.readReceipt(value.jobId)).toEqual(value);
  expect(fs.readFileSync(orphan, 'utf8')).toBe('partial');
});

test('rejects a FIFO receipt without blocking', () => {
  const value = participant();
  execFileSync('mkfifo', ['-m', '600', file(value.jobId)]);
  expect(() => store.readReceipt(value.jobId)).toThrow();
  expect(() => store.sealReceipt(value)).toThrow();
});

test('closes the root descriptor when root validation or temporary cleanup throws', () => {
  const closed = [];
  const first = { ...fs, fstatSync: () => { throw new Error('fstat failure'); },
    closeSync: fd => { closed.push(fd); fs.closeSync(fd); } };
  expect(() => createRegistryRestoreReceiptStore({ stagingDir: staging, notesDir: notes, fsImpl: first })
    .readReceipt(binding().jobId)).toThrow('fstat failure');
  expect(closed).toHaveLength(1);
  closed.length = 0;
  const second = { ...fs, writeFileSync: () => { throw new Error('write failure'); },
    unlinkSync: () => { throw new Error('cleanup failure'); },
    closeSync: fd => { closed.push(fd); fs.closeSync(fd); } };
  expect(() => createRegistryRestoreReceiptStore({ stagingDir: staging, notesDir: notes, fsImpl: second })
    .sealReceipt(participant())).toThrow('cleanup failure');
  expect(closed).toHaveLength(2);
  for (const fd of closed) expect(() => fs.fstatSync(fd)).toThrow();
});

test('refuses malformed, cross-identity, symlink, hardlink and overly permissive receipt', () => {
  const value = participant(), target = file(value.jobId);
  for (const bad of ['not-json', JSON.stringify({ ...value, jobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
    JSON.stringify({ ...value, extra: true })]) {
    fs.writeFileSync(target, bad, { mode: 0o600 });
    expect(() => store.readReceipt(value.jobId)).toThrow();
    fs.unlinkSync(target);
  }
  const foreign = path.join(root, 'foreign');
  fs.writeFileSync(foreign, JSON.stringify(value), { mode: 0o600 });
  fs.symlinkSync(foreign, target);
  expect(() => store.readReceipt(value.jobId)).toThrow();
  expect(() => store.sealReceipt(value)).toThrow();
  fs.unlinkSync(target);
  fs.linkSync(foreign, target);
  expect(() => store.readReceipt(value.jobId)).toThrow();
  fs.unlinkSync(target);
  fs.writeFileSync(target, JSON.stringify(value), { mode: 0o644 });
  expect(() => store.readReceipt(value.jobId)).toThrow();
});

test('rejects unsafe root overlap, permissions and symlink paths without creating directories', () => {
  expect(() => createRegistryRestoreReceiptStore({ stagingDir: notes, notesDir: notes }).readReceipt(binding().jobId)).toThrow();
  const missing = path.join(root, 'missing');
  expect(() => createRegistryRestoreReceiptStore({ stagingDir: missing, notesDir: notes }).readReceipt(binding().jobId)).toThrow();
  expect(fs.existsSync(missing)).toBe(false);
  fs.chmodSync(staging, 0o755);
  expect(() => store.readReceipt(binding().jobId)).toThrow();
  fs.chmodSync(staging, 0o700);
  const alias = path.join(root, 'alias'); fs.symlinkSync(staging, alias);
  expect(() => createRegistryRestoreReceiptStore({ stagingDir: alias, notesDir: notes }).readReceipt(binding().jobId)).toThrow();
});
