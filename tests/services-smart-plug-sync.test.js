'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createSmartPlugStore } = require('../lib/smart-plug-sync/state');
const { createSmartPlugSyncService } = require('../lib/services/smart-plug-sync');

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plug-test-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const expected = code => expect.objectContaining({ code });
const timing = (baseline, id, timezone) => baseline?.id === id && baseline.valid !== false
  ? { start: baseline.start, end: baseline.end, timezone } : null;
const proof = { start: '09:00', end: '17:00', timezone: 'UTC' };
const issuer = { isLive: () => true, run: fn => fn() };

function setup(extra = {}) {
  let enabled = true, running = true, baseline = { id: 'fan', start: '09:00', end: '17:00' }, seq = 0;
  const store = createSmartPlugStore({ fs, path, notesDir: dir });
  const connect = jest.fn(async () => ({ deviceId: 'device-1', model: 'S4PL-00116US' }));
  const runOnce = jest.fn();
  const raw = createSmartPlugSyncService({
    fs, path, notesDir: dir, timezone: 'UTC', available: true,
    featureEnabled: () => enabled, canRun: () => running, connect, reconcile: jest.fn(),
    nowMs: () => 0, readBaseline: () => baseline, randomUUID: () => `id-${++seq}`,
    projectFanTiming: timing, makeWorker: () => ({ runOnce }), store, ...extra
  });
  const service = { ...raw, register: (body, authority = issuer) => raw.register(body, authority),
    remove: (body, authority = issuer) => raw.remove(body, authority),
    bind: (paths, body, authority = issuer) => raw.bind(paths, { expectedTiming: proof, ...body }, authority) };
  const paths = { terrariumId: 't', baselineJsonFile: path.join(dir, 't', 'baseline.json'), terrarium: { id: 't' } };
  return { service, raw, store, connect, runOnce, paths, setEnabled: v => { enabled = v; },
    setRunning: v => { running = v; }, setBaseline: v => { baseline = v; } };
}
async function registered(f) {
  await f.service.register({ name: 'bulb', address: '192.168.1.5', password: 'secret' });
  return f.store.read().plugs[0].id;
}
async function bound(f) {
  const plugId = await registered(f);
  await f.service.bind(f.paths, { plugId, timingId: 'fan', bulbOnly: true });
  return plugId;
}

test('store persists private atomic state and refuses corrupt or unsafe files', async () => {
  const store = createSmartPlugStore({ fs, path, notesDir: dir });
  expect(store.read()).toEqual({ version: 1, plugs: [], binding: null });
  store.write({ version: 1, plugs: [], binding: null });
  const file = path.join(dir, 'auth', 'smart-plug-sync.json');
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(store.read().version).toBe(1);
  fs.writeFileSync(file, '{');
  expect(() => store.read()).toThrow();
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(dir, 'missing'), file);
  expect(() => store.read()).toThrow();
  expect(() => store.write({ version: 1, plugs: [], binding: null })).toThrow();
});

test('store locks reject a concurrent controller', async () => {
  const store = createSmartPlugStore({ fs, path, notesDir: dir });
  await store.withLock(async () => {
    await expect(store.withLock(() => {})).rejects.toMatchObject(expected('SMART_PLUG_SYNC_BUSY'));
  });
});

test('snapshot is read-only and corrupt state never becomes an empty snapshot', async () => {
  const f = setup();
  expect(await f.service.snapshot()).toEqual({ available: true, timezone: 'UTC', plugs: [], binding: null });
  expect(fs.existsSync(path.join(dir, 'auth'))).toBe(false);
  f.store.write({ version: 1, plugs: [], binding: null });
  fs.writeFileSync(path.join(dir, 'auth', 'smart-plug-sync.json'), '{');
  await expect(f.service.snapshot()).rejects.toMatchObject(expected('SMART_PLUG_SYNC_UNAVAILABLE'));
});

test('private state rejects hard links, incorrect mode and ownership, and a FIFO without blocking', () => {
  const store = createSmartPlugStore({ fs, path, notesDir: dir });
  store.write({ version: 1, plugs: [], binding: null });
  const file = path.join(dir, 'auth', 'smart-plug-sync.json');
  const link = path.join(dir, 'link');
  fs.linkSync(file, link);
  expect(() => store.read()).toThrow();
  fs.unlinkSync(link);
  fs.chmodSync(file, 0o640);
  expect(() => store.read()).toThrow();
  fs.chmodSync(file, 0o600);
  const actualFstat = fs.fstatSync.bind(fs);
  const spy = jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
    const stat = actualFstat(fd);
    stat.uid = process.getuid() + 1;
    return stat;
  });
  try { expect(() => store.read()).toThrow(); } finally { spy.mockRestore(); }
  fs.unlinkSync(file);
  execFileSync('mkfifo', ['-m', '600', file]);
  expect(() => store.read()).toThrow();
});

test.each(['pending', 'synced', 'stop_pending'])('snapshot and restore check bypass held lock with %s binding', async status => {
  const f = setup(); await bound(f);
  const state = f.store.read();
  state.binding.status = status;
  state.binding.stopping = status === 'stop_pending';
  f.store.write(state);
  await f.store.withLock(async () => {
    expect((await f.service.snapshot()).binding.status).toBe(status);
    await expect(f.service.assertRestoreAllowed(['other'])).resolves.toBeUndefined();
    await expect(f.service.assertRestoreAllowed(['t'])).rejects.toMatchObject(expected('SMART_PLUG_SYNC_RESTORE_BLOCKED'));
  });
});

test('an ambiguous orphan lock does not prevent atomic status or unrelated restore reads', async () => {
  const f = setup(); await bound(f);
  const lock = path.join(dir, 'auth', 'smart-plug-sync.json.mutation-lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), '{}', { mode: 0o600 });
  expect((await f.service.snapshot()).binding.status).toBe('pending');
  await expect(f.service.assertRestoreAllowed(['other'])).resolves.toBeUndefined();
  await expect(f.service.assertRestoreAllowed(['t'])).rejects.toMatchObject(expected('SMART_PLUG_SYNC_RESTORE_BLOCKED'));
  expect(fs.existsSync(lock)).toBe(true);
});

test('snapshot only exposes output for synced matching projection and stop clears it', async () => {
  const f = setup(); await bound(f);
  const state = f.store.read();
  state.binding.status = 'synced'; state.binding.output = true;
  f.store.write(state);
  expect((await f.service.snapshot()).binding.output).toBe(true);
  f.setBaseline({ id: 'fan', start: '10:00', end: '18:00' });
  expect((await f.service.snapshot()).binding).toMatchObject({ status: 'attention', reason: 'baseline-changed' });
  expect((await f.service.snapshot()).binding).not.toHaveProperty('output');
  state.binding.status = 'pending'; state.binding.reason = 'identity';
  f.store.write(state);
  f.setBaseline({ id: 'fan', start: '09:00', end: '17:00' });
  expect((await f.service.snapshot()).binding).toMatchObject({ status: 'pending', reason: 'identity' });
  expect((await f.service.snapshot()).binding).not.toHaveProperty('output');
  expect((await f.service.stop(f.paths, { timingId: 'fan' })).binding).not.toHaveProperty('output');
  expect(f.store.read().binding).not.toHaveProperty('output');
});

test('real worker and timing modules compose against the durable empty store', async () => {
  const service = createSmartPlugSyncService({ fs, path, notesDir: dir, timezone: 'UTC',
    available: true, featureEnabled: () => true, canRun: () => true,
    connect: jest.fn(), reconcile: jest.fn(), nowMs: Date.now, readBaseline: () => ({}) });
  expect(await service.snapshot()).toEqual({ available: true, timezone: 'UTC', plugs: [], binding: null });
  expect(await service.runOnce()).toEqual({ status: 'idle' });
});

test('register and bind persist only protected identity and return redacted snapshot', async () => {
  const f = setup();
  const id = await bound(f);
  const snapshot = await f.service.snapshot();
  expect(snapshot).toEqual({ available: true, timezone: 'UTC', plugs: [{ id, name: 'bulb', model: 'S4PL-00116US' }],
    binding: { terrariumId: 't', timingId: 'fan', plugId: id, status: 'pending' } });
  expect(JSON.stringify(snapshot)).not.toMatch(/secret|192\.168|device-1/);
  expect(f.store.read().binding.desired).toEqual({ start: '09:00', end: '17:00', timezone: 'UTC', generation: 'id-2' });
  expect(f.connect).toHaveBeenCalledTimes(1);
  const restart = createSmartPlugStore({ fs, path, notesDir: dir });
  expect(restart.read().binding.plugId).toBe(id);
});

test.each([
  [{ name: '', address: '192.168.1.5', password: 'x' }],
  [{ name: '   ', address: '192.168.1.5', password: 'x' }],
  [{ name: 'x', address: '8.8.8.8', password: 'x' }],
  [{ name: 'x', address: '192.168.001.5', password: 'x' }],
  [{ name: 'x', address: '10.0.0.1', password: 'bad\nvalue' }]
])('invalid registration never connects', async body => {
  const f = setup();
  await expect(f.service.register(body)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_INVALID'));
  expect(f.connect).not.toHaveBeenCalled();
});

test('feature and runtime faults deny registration and hide snapshot', async () => {
  const f = setup();
  f.setEnabled(false);
  await expect(f.service.snapshot()).rejects.toMatchObject(expected('SMART_PLUG_SYNC_UNAVAILABLE'));
  await expect(registered(f)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_UNAVAILABLE'));
  f.setEnabled(true); f.setRunning(false);
  expect((await f.service.snapshot()).available).toBe(false);
  await expect(registered(f)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_UNAVAILABLE'));
  expect(f.connect).not.toHaveBeenCalled();
});

test('registration enforces name, host and physical identity uniqueness, 5-plug limit, exact model, and error mapping', async () => {
  const f = setup(); await registered(f);
  await expect(registered(f)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_CONFLICT'));
  await expect(f.service.register({ name: ' BULB ', address: '10.0.0.9', password: 'secret' }))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_CONFLICT'));
  await expect(f.service.register({ name: 'other', address: '10.0.0.1', password: 'secret' }))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_CONFLICT'));
  f.connect.mockResolvedValueOnce({ deviceId: 'another', model: 'wrong' });
  await expect(f.service.register({ name: 'other', address: '10.0.0.1', password: 'secret' }))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_UNSUPPORTED_DEVICE'));
  for (const [shellyCode, serviceCode] of [
    ['address', 'SMART_PLUG_SYNC_HOST_NOT_ALLOWED'],
    ['auth-disabled', 'SMART_PLUG_SYNC_AUTH_REQUIRED'],
    ['model', 'SMART_PLUG_SYNC_UNSUPPORTED_DEVICE'],
    ['identity', 'SMART_PLUG_SYNC_UNSUPPORTED_DEVICE'],
    ['challenge', 'SMART_PLUG_SYNC_UNSUPPORTED_DEVICE'],
    ['auth', 'SMART_PLUG_SYNC_AUTH_FAILED'],
    ['credentials', 'SMART_PLUG_SYNC_INVALID'],
    ['transport', 'SMART_PLUG_SYNC_DEVICE_UNREACHABLE'],
    ['response', 'SMART_PLUG_SYNC_DEVICE_UNREACHABLE'],
    [undefined, 'SMART_PLUG_SYNC_UNAVAILABLE']
  ]) {
    f.connect.mockRejectedValueOnce(shellyCode ? Object.assign(new Error('private'), { code: shellyCode }) : new Error('private'));
    await expect(f.service.register({ name: 'other', address: '10.0.0.1', password: 'secret' }))
      .rejects.toMatchObject(expected(serviceCode));
  }
  for (let i = 2; i <= 5; i += 1) {
    f.connect.mockResolvedValueOnce({ deviceId: `device-${i}`, model: 'S4PL-00116US' });
    await f.service.register({ name: `bulb-${i}`, address: `192.168.1.${i + 5}`, password: 'secret' });
  }
  await expect(f.service.register({ name: 'dup', address: '192.168.1.5', password: 'secret' }))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_CONFLICT'));
  await expect(f.service.register({ name: 'sixth', address: '192.168.1.99', password: 'secret' }))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_PLUG_LIMIT'));
});

test('private-LAN view inhibits legacy or allowlist bindings and store rejects invalid hostMode', async () => {
  const f = setup({ hostMode: 'allowlist' });
  await bound(f);
  const state = f.store.read();
  expect(state.binding.hostMode).toBe('allowlist');
  state.binding.status = 'synced';
  state.binding.output = true;
  f.store.write(state);

  const upgraded = setup({ hostMode: 'private-lan', store: f.store });
  const snap = await upgraded.service.snapshot();
  expect(snap.binding).toMatchObject({ status: 'attention', reason: 'host-policy' });
  expect(snap.binding).not.toHaveProperty('output');

  expect(() => f.store.write({ ...state, binding: { ...state.binding, hostMode: 'invalid' } })).toThrow();
});

test('remove deletes only unlinked plugs with pinned authority, even when host policy is unavailable', async () => {
  const f = setup();
  const id1 = await registered(f);
  f.connect.mockResolvedValueOnce({ deviceId: 'device-2', model: 'S4PL-00116US' });
  await f.service.register({ name: 'spare', address: '10.0.0.2', password: 'secret' });
  const id2 = f.store.read().plugs[1].id;

  await expect(f.service.remove({})).rejects.toMatchObject(expected('SMART_PLUG_SYNC_INVALID'));
  await expect(f.raw.remove({ plugId: id2 })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_FORBIDDEN'));
  await expect(f.service.remove({ plugId: 'missing' })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_NOT_FOUND'));

  await f.service.bind(f.paths, { plugId: id1, timingId: 'fan', bulbOnly: true });
  await expect(f.service.remove({ plugId: id1 })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
  await f.service.stop(f.paths, { timingId: 'fan' });
  await expect(f.service.remove({ plugId: id1 })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));

  // An unlinked sibling plug can still be removed while another plug is bound.
  const afterSpare = await f.service.remove({ plugId: id2 });
  expect(afterSpare.plugs.map(p => p.id)).toEqual([id1]);
  expect(JSON.stringify(afterSpare)).not.toMatch(/secret|192\.168|10\.0\.0|device-/);

  // Revoked authority inside issuer.run fails closed without touching storage.
  f.connect.mockResolvedValueOnce({ deviceId: 'device-3', model: 'S4PL-00116US' });
  await f.service.register({ name: 'third', address: '10.0.0.3', password: 'secret' });
  const id3 = f.store.read().plugs[1].id;
  let live = true;
  const revokingAuthority = { isLive: () => live, run: fn => { live = false; return fn(); } };
  await expect(f.raw.remove({ plugId: id3 }, revokingAuthority)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_FORBIDDEN'));
  expect(f.store.read().plugs.map(p => p.id)).toEqual([id1, id3]);

  // Disabled feature inside issuer.run fails closed without mutating storage.
  const disablingAuthority = { isLive: () => true, run: fn => { f.setEnabled(false); return fn(); } };
  await expect(f.raw.remove({ plugId: id3 }, disablingAuthority)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_UNAVAILABLE'));
  expect(f.store.read().plugs.map(p => p.id)).toEqual([id1, id3]);

  // Disabled feature or unavailable runtime fails closed before mutating.
  f.setEnabled(false);
  await expect(f.service.remove({ plugId: id3 })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_UNAVAILABLE'));
  f.setEnabled(true);
  f.setRunning(false);
  await expect(f.service.remove({ plugId: id3 })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_UNAVAILABLE'));
  const throwing = setup({ canRun: () => { throw new Error('boom'); } });
  await expect(throwing.service.remove({ plugId: id3 })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_UNAVAILABLE'));

  // Available=false (e.g., server bench-host env invalid) still permits removing unlinked stored credentials.
  const closedHost = setup({ available: false, store: f.store });
  const cleaned = await closedHost.service.remove({ plugId: id3 });
  expect(cleaned.plugs.map(p => p.id)).toEqual([id1]);
});

test('bind requires explicit bulb, known plug, valid projection and exclusive binding', async () => {
  const f = setup(); const id = await registered(f);
  await expect(f.service.bind(f.paths, { plugId: id, timingId: 'fan' })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_INVALID'));
  await expect(f.service.bind(f.paths, { plugId: 'missing', timingId: 'fan', bulbOnly: true })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_NOT_FOUND'));
  await expect(f.service.bind(f.paths, { plugId: id, timingId: 'other', bulbOnly: true })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_TIMING_INELIGIBLE'));
  await f.service.bind(f.paths, { plugId: id, timingId: 'fan', bulbOnly: true });
  await expect(f.service.bind(f.paths, { plugId: id, timingId: 'fan', bulbOnly: true })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_CONFLICT'));
});

test('grant proof requires exact current saved timing without changing protected bytes', async () => {
  const f = setup(); const plugId = await registered(f);
  const file = path.join(dir, 'auth', 'smart-plug-sync.json');
  const before = fs.readFileSync(file);
  const body = { plugId, timingId: 'fan', bulbOnly: true };
  for (const invalid of [undefined, null, { ...proof, extra: true }, { ...proof, start: '9:00' },
    { ...proof, timezone: 'bad-zone' }, { ...proof, end: '09:00' }]) {
    await expect(f.raw.bind(f.paths, { ...body, expectedTiming: invalid }, issuer)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_INVALID'));
  }
  for (const changed of [{ ...proof, start: '08:00' }, { ...proof, end: '18:00' }, { ...proof, timezone: 'Etc/UTC' }]) {
    await expect(f.raw.bind(f.paths, { ...body, expectedTiming: changed }, issuer)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_TIMING_CHANGED'));
  }
  f.setBaseline({ id: 'fan', start: '10:00', end: '17:00' });
  await expect(f.raw.bind(f.paths, { ...body, expectedTiming: proof }, issuer)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_TIMING_CHANGED'));
  f.setBaseline({ id: 'fan', valid: false });
  await expect(f.raw.bind(f.paths, { ...body, expectedTiming: proof }, issuer)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_TIMING_INELIGIBLE'));
  expect(fs.readFileSync(file)).toEqual(before);
  expect(f.connect).toHaveBeenCalledTimes(1);
  f.setBaseline({ id: 'fan', start: '09:00', end: '17:00' });
  expect((await f.raw.bind(f.paths, { ...body, expectedTiming: proof }, issuer)).binding.status).toBe('pending');
});

test('an unprojectable timing fails without device, worker, or protected state mutation', async () => {
  const projection = jest.fn(() => null);
  const f = setup({ projectFanTiming: projection });
  const plugId = await registered(f);
  const file = path.join(dir, 'auth', 'smart-plug-sync.json');
  const before = fs.readFileSync(file);
  await expect(f.raw.bind(f.paths, { plugId, timingId: 'fan', bulbOnly: true, expectedTiming: proof }, issuer))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_TIMING_INELIGIBLE'));
  expect(projection).toHaveBeenCalled();
  expect(fs.readFileSync(file)).toEqual(before);
  expect(f.connect).toHaveBeenCalledTimes(1);
  expect(f.runOnce).not.toHaveBeenCalled();
});

test('revoked issuer during registration probe cannot publish credentials', async () => {
  const f = setup();
  let release, started;
  const entered = new Promise(resolve => { started = resolve; });
  f.connect.mockImplementation(() => { started(); return new Promise(resolve => { release = resolve; }); });
  let live = true;
  const authority = { isLive: () => live, run: fn => fn() };
  const pending = f.raw.register({ name: 'bulb', address: '192.168.1.5', password: 'secret' }, authority);
  await entered;
  live = false;
  release({ deviceId: 'device-1', model: 'S4PL-00116US' });
  await expect(pending).rejects.toMatchObject(expected('SMART_PLUG_SYNC_FORBIDDEN'));
  expect(f.store.read().plugs).toEqual([]);
  await expect(f.raw.register({ name: 'bulb', address: '192.168.1.5', password: 'secret' })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_FORBIDDEN'));
});

test('revoked issuer while queued for bind publication leaves bytes and device untouched', async () => {
  const f = setup(); const plugId = await registered(f);
  const file = path.join(dir, 'auth', 'smart-plug-sync.json');
  const before = fs.readFileSync(file);
  let release, started, live = true;
  const entered = new Promise(resolve => { started = resolve; });
  const authority = { isLive: () => live, run: fn => { started(); return new Promise((resolve, reject) => {
    release = () => { try { resolve(fn()); } catch (err) { reject(err); } };
  }); } };
  const pending = f.raw.bind(f.paths, { plugId, timingId: 'fan', bulbOnly: true, expectedTiming: proof }, authority);
  await entered;
  live = false; release();
  await expect(pending).rejects.toMatchObject(expected('SMART_PLUG_SYNC_FORBIDDEN'));
  expect(fs.readFileSync(file)).toEqual(before);
  expect(f.connect).toHaveBeenCalledTimes(1);
});

test('flag off and restore are blocked only for active matching binding; stop persists inhibition', async () => {
  const f = setup(); await bound(f);
  const commit = jest.fn(() => 'ok');
  await expect(f.service.withFlagMutation('false', commit)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_INVALID'));
  await expect(f.service.withFlagMutation(false, commit)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
  expect(await f.service.withFlagMutation(true, commit)).toBe('ok');
  await expect(f.service.assertRestoreAllowed(['t'])).rejects.toMatchObject(expected('SMART_PLUG_SYNC_RESTORE_BLOCKED'));
  await expect(f.service.assertRestoreAllowed(['other'])).resolves.toBeUndefined();
  await expect(f.service.stop(f.paths, { timingId: 'wrong' })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_NOT_FOUND'));
  expect((await f.service.stop(f.paths, { timingId: 'fan' })).binding.status).toBe('stop_pending');
  expect(f.store.read().binding.stopping).toBe(true);
  await expect(f.service.withFlagMutation(false, commit)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
});

test('linked baseline edits are owner-gated, commit then seal; unrelated saves pass', async () => {
  const f = setup(); await bound(f);
  const unchanged = { id: 'fan', start: '09:00', end: '17:00' };
  const changed = { id: 'fan', start: '10:00', end: '18:00' };
  const commit = jest.fn(() => { f.setBaseline(changed); return 'saved'; });
  expect(await f.service.mutateBaseline({ terrariumId: 'other', baseline: {}, owner: false }, () => 'other')).toBe('other');
  expect(await f.service.mutateBaseline({ terrariumId: 't', baseline: unchanged, owner: false }, () => 'same')).toBe('same');
  await expect(f.service.mutateBaseline({ terrariumId: 't', baseline: changed, owner: false }, commit)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_FORBIDDEN'));
  await expect(f.service.mutateBaseline({ terrariumId: 't', baseline: {}, owner: true }, commit)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
  expect(await f.service.mutateBaseline({ terrariumId: 't', baseline: changed, owner: true }, commit)).toBe('saved');
  expect(f.store.read().binding.desired).toMatchObject({ start: '10:00', generation: 'id-3' });
  expect((await f.service.snapshot()).binding.status).toBe('pending');
});

test('unchanged linked saves bypass a held grant lock without writing protected state', async () => {
  const f = setup(); await bound(f);
  const unchanged = { id: 'fan', start: '09:00', end: '17:00', unrelated: 'new' };
  const file = path.join(dir, 'auth', 'smart-plug-sync.json');
  const before = fs.readFileSync(file);
  const write = jest.spyOn(f.store, 'write');
  const commit = jest.fn(() => 'saved');
  await f.store.withLock(async () => {
    for (const owner of [false, true]) {
      await expect(f.service.mutateBaseline({ terrariumId: 't', baseline: unchanged, owner }, commit)).resolves.toBe('saved');
    }
    await expect(f.service.mutateBaseline({ terrariumId: 't', baseline: { ...unchanged, start: '10:00' }, owner: true }, commit))
      .rejects.toMatchObject(expected('SMART_PLUG_SYNC_BUSY'));
    await expect(f.service.mutateBaseline({ terrariumId: 't', baseline: {}, owner: true }, commit))
      .rejects.toMatchObject(expected('SMART_PLUG_SYNC_BUSY'));
    f.setBaseline({ id: 'fan', start: '10:00', end: '17:00' });
    await expect(f.service.mutateBaseline({ terrariumId: 't', baseline: unchanged, owner: false }, commit))
      .rejects.toMatchObject(expected('SMART_PLUG_SYNC_BUSY'));
  });
  expect(commit).toHaveBeenCalledTimes(2);
  expect(write).not.toHaveBeenCalled();
  expect(fs.readFileSync(file)).toEqual(before);
});

test('a failing unchanged baseline commit is not retried', async () => {
  const f = setup(); await bound(f);
  const commit = jest.fn(() => { throw new Error('save failed'); });
  await expect(f.service.mutateBaseline({ terrariumId: 't',
    baseline: { id: 'fan', start: '09:00', end: '17:00' }, owner: true }, commit)).rejects.toThrow('save failed');
  expect(commit).toHaveBeenCalledTimes(1);
});

test('in-flight journal overrides stale synced status before and after stop', async () => {
  const f = setup(); await bound(f);
  const state = f.store.read();
  state.binding.status = 'synced'; state.binding.output = true;
  state.binding.journal = { inFlight: { action: 'create' } };
  f.store.write(state);
  const before = (await f.service.snapshot()).binding;
  expect(before).toMatchObject({ status: 'attention', reason: 'unknown-mutation' });
  expect(before).not.toHaveProperty('output');
  const stopped = (await f.service.stop(f.paths, { timingId: 'fan' })).binding;
  expect(stopped).toMatchObject({ status: 'attention', reason: 'unknown-mutation' });
  expect(stopped).not.toHaveProperty('output');
  expect(f.store.read().binding).toMatchObject({ stopping: true, status: 'attention', reason: 'unknown-mutation' });
  expect((await f.service.snapshot()).binding).toMatchObject({ status: 'attention', reason: 'unknown-mutation' });
  await expect(f.service.withFlagMutation(false, () => {})).rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
});

test('stop preserves existing attention while ordinary offline stops remain pending', async () => {
  const f = setup(); await bound(f);
  const state = f.store.read();
  state.binding.status = 'attention'; state.binding.reason = 'ownership';
  f.store.write(state);
  expect((await f.service.stop(f.paths, { timingId: 'fan' })).binding)
    .toMatchObject({ status: 'attention', reason: 'ownership' });
});

test('synchronous deletion fence refuses bound and stopping enclosure without taking grant lock', async () => {
  const f = setup(); await bound(f);
  await f.store.withLock(async () => {
    expect(() => f.service.assertTerrariumDeletionAllowed('other')).not.toThrow();
    expect(() => f.service.assertTerrariumDeletionAllowed('t')).toThrow(expected('SMART_PLUG_SYNC_ACTIVE'));
  });
  await f.service.stop(f.paths, { timingId: 'fan' });
  expect(() => f.service.assertTerrariumDeletionAllowed('t')).toThrow(expected('SMART_PLUG_SYNC_ACTIVE'));
  expect(() => f.service.assertTerrariumDeletionAllowed('other')).not.toThrow();
});

test('failed seal after committed save returns success and snapshot reports mismatch', async () => {
  const f = setup(); await bound(f);
  const changed = { id: 'fan', start: '10:00', end: '18:00' };
  jest.spyOn(f.store, 'write').mockImplementation(() => { throw new Error('disk'); });
  const result = await f.service.mutateBaseline({ terrariumId: 't', baseline: changed, owner: true }, () => {
    f.setBaseline(changed); return 'saved';
  });
  expect(result).toBe('saved');
  expect((await f.service.snapshot()).binding).toMatchObject({ status: 'attention', reason: 'baseline-changed' });
  await expect(f.service.mutateBaseline({ terrariumId: 't', baseline: changed, owner: false }, () => 'saved'))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_FORBIDDEN'));
  f.store.write.mockRestore();
  expect(await f.service.mutateBaseline({ terrariumId: 't', baseline: changed, owner: true }, () => 'saved')).toBe('saved');
  expect((await f.service.snapshot()).binding.status).toBe('pending');
});

test('a keeper cannot revert a mismatched baseline to the old sealed timing', async () => {
  const f = setup(); await bound(f);
  f.setBaseline({ id: 'fan', start: '10:00', end: '18:00' });
  await expect(f.service.mutateBaseline({ terrariumId: 't',
    baseline: { id: 'fan', start: '09:00', end: '17:00' }, owner: false }, () => 'saved'))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_FORBIDDEN'));
});
