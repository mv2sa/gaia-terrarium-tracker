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

function fixture() {
  const staging = path.join(root, 'staging');
  const notesDir = path.join(root, 'notes');
  fs.mkdirSync(staging);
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
  return { probe, guard, active, jobs, fence, staging };
}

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
