'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRestoreReloadGuard } = require('../lib/restore-job/reload');

const id = '40000000-0000-4000-8000-000000000001';
const header = 'X-Restore-Reload';
let root;

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'reload-binding-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture(parent = root) {
  const staging = path.join(parent, 'staging');
  const notesDir = path.join(root, 'notes');
  fs.mkdirSync(staging, { mode: 0o700 });
  fs.mkdirSync(notesDir);
  const jobs = new Map();
  const active = new Set();
  const fence = { epoch: () => 1, isBlocked: () => false };
  const deps = {
    fs, notesDir, reportRestoreFence: fence,
    registryRestoreRecovery: { probe: () => null },
    readRegistryPublicationState: () => null,
    readRestoreRegistrySnapshot: () => ({ registry: { terrariums: [{ id: 'fern' }] }, sha256: 'a'.repeat(64) })
  };
  if (parent !== root) {
    const { createRegistryRestoreRecovery } = require('../lib/restore-job/registry-recovery');
    deps.registryRestoreRecovery = createRegistryRestoreRecovery({ stagingDir: staging, notesDir,
      readRegistrySnapshot: deps.readRestoreRegistrySnapshot, readRegistryPublicationState: deps.readRegistryPublicationState });
  }
  const guard = createRestoreReloadGuard(deps, staging, jobs);
  const probe = async (mode, challenge = 'b'.repeat(32)) => {
    const req = {
      method: 'GET', params: { id }, auth: { user: { id: 'owner', role: 'owner' }, session: { id: 'fixture' } },
      get: name => name === header && encodeURIComponent(JSON.stringify([challenge, 'owner', 'fern', 'c'.repeat(64), mode]))
    };
    const headers = new Map();
    const respond = jest.fn();
    await guard.inspect(req, headers, { pending: new Set(), hasPending: () => false }, active, new Set(), respond);
    expect(respond).toHaveBeenCalledTimes(1);
    expect(headers.get('Cache-Control')).toBe('private, no-store');
    return headers.get(header);
  };
  return { probe, guard, active, jobs, fence, staging, deps };
}

test.each(['directory', 'parent', 'leaf'])('accepts a stable parent alias and rejects replacement of the %s', async change => {
  const alias = path.join(root, 'alias');
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  fs.symlinkSync(root, alias);
  const { probe, staging, deps } = fixture(alias);
  const recovery = deps.registryRestoreRecovery;
  expect(await probe('unknown')).toBeDefined();
  const snapshot = deps.readRestoreRegistrySnapshot;
  deps.readRestoreRegistrySnapshot = () => {
    const target = path.join(other, 'staging');
    fs.mkdirSync(target, { mode: 0o700 });
    if (change === 'parent') { fs.unlinkSync(alias); fs.symlinkSync(other, alias); }
    else {
      fs.renameSync(staging, `${staging}-parked`);
      if (change === 'directory') fs.mkdirSync(staging, { mode: 0o700 });
      else fs.symlinkSync(target, staging);
    }
    return snapshot();
  };
  expect(await probe('unknown')).toBeUndefined();
  expect(() => recovery.probe()).toThrow();
  recovery.probe = () => null;
  expect(await probe('unknown')).toBeUndefined();
});

test('binds an unknown peer mode separately from either confirmed mode without granting a write', async () => {
  const { probe, guard, staging } = fixture();
  const first = await probe('unknown');
  expect(first).toMatch(/^b{32}\.[a-f0-9]{64}$/);
  expect(await probe('unknown', 'd'.repeat(32))).toBe('d'.repeat(32) + first.slice(32));
  expect(new Set([first, await probe('additive'), await probe('overwrite')]).size).toBe(3);
  await guard.track(async () => {})();
  expect(await probe('unknown')).not.toBe(first);
  expect(fs.readdirSync(staging)).toEqual([]);
});

test('verifies a settled typed receipt before signing and refuses untrusted repair paths', async () => {
  const { probe, jobs, deps, staging } = fixture();
  const other = '40000000-0000-4000-8000-000000000002';
  jobs.set(other, { id: other, status: 'applied', registryRestoreAuth: {} });
  fs.writeFileSync(path.join(staging, `restore-job-${other}.registry-receipt.json`), '{}');
  deps.registryRestoreRecovery.verifySettledTerminal = () => false;
  expect(await probe('unknown')).toBeUndefined();
  deps.registryRestoreRecovery.verifySettledTerminal = () => true;
  fs.writeFileSync(path.join(deps.notesDir, 'metadata'), 'data');
  expect(await probe('unknown')).toBeDefined();
  const enclosure = path.join(deps.notesDir, 'fern');
  fs.symlinkSync(staging, enclosure);
  expect(await probe('unknown')).toBeUndefined();
  fs.unlinkSync(enclosure);
  fs.mkdirSync(enclosure);
  fs.writeFileSync(path.join(enclosure, 'enclosure_baseline.json.lifecycle-journals'), 'wrong type');
  expect(await probe('unknown')).toBeUndefined();
});

test('the descriptor scan tolerates unrelated files and rejects orphaned protected sidecars', async () => {
  const { deps, staging, jobs, probe } = fixture();
  const other = '40000000-0000-4000-8000-000000000003';
  fs.writeFileSync(path.join(staging, 'unrelated'), 'metadata');
  expect(await probe('unknown')).toBeDefined();
  const sidecar = path.join(staging, `restore-protected-${other}.d`);
  fs.mkdirSync(sidecar);
  expect(await probe('unknown')).toBeUndefined();
  jobs.set(other, { id: other, status: 'aborted', protectedPlan: {} });
  expect(await probe('unknown')).toBeUndefined();
  jobs.get(other).protectedCheckpoint = {};
  expect(await probe('unknown')).toBeDefined();
  fs.mkdirSync(path.join(deps.notesDir, 'fern'));
  const spy = jest.spyOn(fs.promises, 'lstat').mockRejectedValueOnce(new Error('unreadable repair directory'));
  try { expect(await probe('unknown')).toBeUndefined(); }
  finally { spy.mockRestore(); }
});

test.each(['additive', 'overwrite'])('still verifies known %s mode', async mode => {
  expect(await fixture().probe(mode)).toMatch(/^b{32}\.[a-f0-9]{64}$/);
});

test('checks the cancelled archive and every remaining obligation before signing a reload', async () => {
  const { probe, jobs } = fixture();
  const target = { id, sha256: 'c'.repeat(64), mode: 'overwrite', status: 'aborted' };
  jobs.set(id, target);
  jobs.set('next', { status: 'previewed' });
  expect(await probe('unknown')).toBeDefined();
  expect(await probe('overwrite')).toBeDefined();
  expect(await probe('additive')).toBeUndefined();
  for (const changes of [{ id: 'other' }, { sha256: 'a'.repeat(64) }, { completionPersistPending: true },
    { protectedPlan: {} }, { continuityPlan: {} }, { recoveryRequired: true }, { status: 'applied' }]) {
    jobs.set(id, { ...target, ...changes });
    expect(await probe('unknown')).toBeUndefined();
  }
  jobs.set(id, target);
  jobs.set('next', { status: 'interrupted' });
  expect(await probe('unknown')).toBeUndefined();
});

test.each([null, '', 'UNKNOWN', 'other', false])('rejects malformed verification mode %j', async mode => {
  expect(await fixture().probe(mode)).toBeUndefined();
});

test('withholds unknown-mode proof during operations, locks, recovery and pending completion', async () => {
  const { probe, active, fence, jobs } = fixture();
  active.add('other');
  expect(await probe('unknown')).toBeUndefined();
  active.clear();
  fence.isBlocked = () => true;
  expect(await probe('unknown')).toBeUndefined();
  fence.isBlocked = () => false;
  jobs.set('other', { status: 'interrupted' });
  expect(await probe('unknown')).toBeUndefined();
  jobs.set('other', { status: 'applied', completionPersistPending: true });
  expect(await probe('unknown')).toBeUndefined();
  jobs.clear();
  jobs.set(id, { id, status: 'previewed' });
  expect(await probe('unknown')).toBeUndefined();
});
