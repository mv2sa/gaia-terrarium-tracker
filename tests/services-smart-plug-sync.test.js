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
const timing = (baseline, id, timezone) => baseline?.id === (id === 'ventilation' ? 'fan' : id) && baseline.valid !== false
  ? { intervals: [{ start: baseline.start, end: baseline.end }], timezone } : null;
const proof = { intervals: [{ start: '09:00', end: '17:00' }], timezone: 'UTC' };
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
    projectTargetSchedule: timing, makeWorker: () => ({ runOnce }), store, ...extra
  });
  const service = { ...raw, register: (body, authority = issuer) => raw.register(body, authority),
    remove: (body, authority = issuer) => raw.remove(body, authority),
    stop: (paths, body) => raw.stop(paths, body?.target ? { bindingId: store.read().bindings[0]?.id, ...body } : body),
    bind: (paths, body, authority = issuer) => raw.bind(paths, { expectedSchedule: proof, ...body }, authority) };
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
  await f.service.bind(f.paths, { plugId, target: 'ventilation', bulbOnly: true });
  return plugId;
}

test('protected state accepts exactly 256 KiB and rejects one additional byte without replacing the file', async () => {
  const f = setup();
  await bound(f);
  const state = f.store.read();
  state.bindings[0].journal = { deviceId: state.plugs[0].deviceId, jobs: [], retired: [], note: 'é' };
  state.bindings[0].journal.note += 'x'.repeat(262144 - Buffer.byteLength(JSON.stringify(state)));
  f.store.write(state);
  const file = path.join(dir, 'auth', 'smart-plug-sync.json');
  const original = fs.readFileSync(file);
  expect(original.length).toBe(262144);
  expect(f.store.read()).toEqual(state);
  state.bindings[0].journal.note += 'x';
  expect(() => f.store.write(state)).toThrow(expected('SMART_PLUG_SYNC_UNAVAILABLE'));
  expect(fs.readFileSync(file).equals(original)).toBe(true);
});

test('store persists private atomic state and refuses corrupt or unsafe files', async () => {
  const store = createSmartPlugStore({ fs, path, notesDir: dir });
  expect(store.read()).toEqual({ version: 4, plugs: [], bindings: [] });
  store.write({ version: 4, plugs: [], bindings: [] });
  const file = path.join(dir, 'auth', 'smart-plug-sync.json');
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(store.read().version).toBe(4);
  fs.writeFileSync(file, '{');
  expect(() => store.read()).toThrow();
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(dir, 'missing'), file);
  expect(() => store.read()).toThrow();
  expect(() => store.write({ version: 2, plugs: [], bindings: [] })).toThrow();
});

test('store locks reject a concurrent controller', async () => {
  const store = createSmartPlugStore({ fs, path, notesDir: dir });
  await store.withLock(async () => {
    await expect(store.withLock(() => {})).rejects.toMatchObject(expected('SMART_PLUG_SYNC_BUSY'));
  });
});

test('snapshot is read-only and corrupt state never becomes an empty snapshot', async () => {
  const f = setup();
  expect(await f.service.snapshot()).toEqual({ available: true, timezone: 'UTC', plugs: [], bindings: [] });
  expect(fs.existsSync(path.join(dir, 'auth'))).toBe(false);
  f.store.write({ version: 2, plugs: [], bindings: [] });
  fs.writeFileSync(path.join(dir, 'auth', 'smart-plug-sync.json'), '{');
  await expect(f.service.snapshot()).rejects.toMatchObject(expected('SMART_PLUG_SYNC_UNAVAILABLE'));
});

test('binding and stop records redact a plug credential embedded in its label', async () => {
  const f = setup();
  const password = 'Q7';
  await f.service.register({ name: `Bench ${password} bulb`, address: '192.168.1.5', password });
  const { id: plugId } = f.store.read().plugs[0];
  await f.service.bind(f.paths, { plugId, target: 'ventilation', bulbOnly: true });
  await f.service.stop(f.paths, { target: 'ventilation' });
  const file = path.join(dir, 'auth', 'smart-plug-sync-audit.jsonl');
  expect(fs.readFileSync(file, 'utf8')).not.toContain(password);
  const { ndjson } = await f.service.exportAuditLog({ mode: 'local' });
  expect(ndjson.trim().split('\n').map(line => JSON.parse(line))).toEqual(expect.arrayContaining([
    expect.objectContaining({ event: 'binding_created', plugId, plugName: '[REDACTED]' }),
    expect.objectContaining({ event: 'binding_stop_requested', plugId, plugName: '[REDACTED]' })
  ]));
});

test('an overdue override remains visible without a verified relay output', async () => {
  const f = setup({ nowMs: () => 60000 });
  await bound(f);
  const state = f.store.read();
  state.bindings[0].status = 'synced';
  state.bindings[0].output = true;
  state.bindings[0].override = {
    id: 'expired', output: true, durationSec: 30, requestedAtMs: 1, appliedAtMs: 2,
    expiresAtMs: 30001, state: 'active', hardwareTimerExpected: true
  };
  f.store.write(state);
  const { bindings: [binding] } = await f.service.snapshot();
  expect(binding).toMatchObject({ status: 'pending', override: { id: 'expired', overdue: true } });
  expect(binding).not.toHaveProperty('output');
});

test('private state rejects hard links, incorrect mode and ownership, and a FIFO without blocking', () => {
  const store = createSmartPlugStore({ fs, path, notesDir: dir });
  store.write({ version: 2, plugs: [], bindings: [] });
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
  state.bindings[0].status = status;
  state.bindings[0].stopping = status === 'stop_pending';
  f.store.write(state);
  await f.store.withLock(async () => {
    expect((await f.service.snapshot()).bindings[0].status).toBe(status);
    await expect(f.service.assertRestoreAllowed(['other'])).resolves.toBeUndefined();
    await expect(f.service.assertRestoreAllowed(['t'])).rejects.toMatchObject(expected('SMART_PLUG_SYNC_RESTORE_BLOCKED'));
  });
});

test('an ambiguous orphan lock does not prevent atomic status or unrelated restore reads', async () => {
  const f = setup(); await bound(f);
  const lock = path.join(dir, 'auth', 'smart-plug-sync.json.mutation-lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), '{}', { mode: 0o600 });
  expect((await f.service.snapshot()).bindings[0].status).toBe('pending');
  await expect(f.service.assertRestoreAllowed(['other'])).resolves.toBeUndefined();
  await expect(f.service.assertRestoreAllowed(['t'])).rejects.toMatchObject(expected('SMART_PLUG_SYNC_RESTORE_BLOCKED'));
  expect(fs.existsSync(lock)).toBe(true);
});

test('snapshot only exposes output for synced matching projection and stop clears it', async () => {
  const f = setup(); await bound(f);
  const state = f.store.read();
  state.bindings[0].status = 'synced'; state.bindings[0].output = true;
  f.store.write(state);
  expect((await f.service.snapshot()).bindings[0].output).toBe(true);
  f.setBaseline({ id: 'fan', start: '10:00', end: '18:00' });
  expect((await f.service.snapshot()).bindings[0]).toMatchObject({ status: 'attention', reason: 'baseline-changed' });
  expect((await f.service.snapshot()).bindings[0]).not.toHaveProperty('output');
  state.bindings[0].status = 'pending'; state.bindings[0].reason = 'identity';
  f.store.write(state);
  f.setBaseline({ id: 'fan', start: '09:00', end: '17:00' });
  expect((await f.service.snapshot()).bindings[0]).toMatchObject({ status: 'pending', reason: 'identity' });
  expect((await f.service.snapshot()).bindings[0]).not.toHaveProperty('output');
  expect((await f.service.stop(f.paths, { target: 'ventilation' })).bindings[0]).not.toHaveProperty('output');
  expect(f.store.read().bindings[0]).not.toHaveProperty('output');
});

test('real worker and timing modules compose against the durable empty store', async () => {
  const service = createSmartPlugSyncService({ fs, path, notesDir: dir, timezone: 'UTC',
    available: true, featureEnabled: () => true, canRun: () => true,
    connect: jest.fn(), reconcile: jest.fn(), nowMs: Date.now, readBaseline: () => ({}) });
  expect(await service.snapshot()).toEqual({ available: true, timezone: 'UTC', plugs: [], bindings: [] });
  expect(await service.runOnce()).toEqual({ status: 'idle' });
});

test('register and bind persist only protected identity and return redacted snapshot', async () => {
  const f = setup();
  const id = await bound(f);
  const snapshot = await f.service.snapshot();
  expect(snapshot).toEqual({
    available: true, timezone: 'UTC',
    plugs: [{
      id, name: 'bulb', model: 'S4PL-00116US',
      health: {
        reachability: 'unobserved', lastSeenMs: null, lastCheckedMs: null,
        lastLatencyMs: null, consecutiveFailures: 0, lastErrorCode: null, hasElectricalFault: false
      },
      telemetry: null
    }],
    bindings: [{ id: 'id-2', terrariumId: 't', target: 'ventilation', plugId: id, status: 'pending' }]
  });
  expect(JSON.stringify(snapshot)).not.toMatch(/secret|192\.168|device-1/);
  expect(f.store.read().bindings[0].desired).toEqual({ kind: 'schedule', intervals: [{ start: '09:00', end: '17:00' }], timezone: 'UTC', generation: 'id-3' });
  expect(f.connect).toHaveBeenCalledTimes(1);
  const restart = createSmartPlugStore({ fs, path, notesDir: dir });
  expect(restart.read().bindings[0].plugId).toBe(id);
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
  for (let i = 2; i <= 20; i += 1) {
    f.connect.mockResolvedValueOnce({ deviceId: `device-${i}`, model: 'S4PL-00116US' });
    await f.service.register({ name: `bulb-${i}`, address: `192.168.1.${i + 5}`, password: 'secret' });
  }
  await expect(f.service.register({ name: 'dup', address: '192.168.1.5', password: 'secret' }))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_CONFLICT'));
  await expect(f.service.register({ name: 'twenty-first', address: '192.168.1.99', password: 'secret' }))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_PLUG_LIMIT'));
});

test('private-LAN view inhibits legacy or allowlist bindings and store rejects invalid hostMode', async () => {
  const f = setup({ hostMode: 'allowlist' });
  await bound(f);
  const state = f.store.read();
  expect(state.bindings[0].hostMode).toBe('allowlist');
  state.bindings[0].status = 'synced';
  state.bindings[0].output = true;
  f.store.write(state);

  const upgraded = setup({ hostMode: 'private-lan', store: f.store });
  const snap = await upgraded.service.snapshot();
  expect(snap.bindings[0]).toMatchObject({ status: 'attention', reason: 'host-policy' });
  expect(snap.bindings[0]).not.toHaveProperty('output');
  await expect(upgraded.raw.probePlug({ plugId: state.plugs[0].id }, issuer)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
  expect(upgraded.connect).not.toHaveBeenCalled();

  expect(() => f.store.write({ ...state, bindings: [{ ...state.bindings[0], hostMode: 'invalid' }] })).toThrow();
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

  await f.service.bind(f.paths, { plugId: id1, target: 'ventilation', bulbOnly: true });
  await expect(f.service.remove({ plugId: id1 })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
  await f.service.stop(f.paths, { target: 'ventilation' });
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
  await expect(f.service.bind(f.paths, { plugId: id, target: 'ventilation' })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_INVALID'));
  await expect(f.service.bind(f.paths, { plugId: 'missing', target: 'ventilation', bulbOnly: true })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_NOT_FOUND'));
  await expect(f.service.bind(f.paths, { plugId: id, target: 'main_lights', bulbOnly: true })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_TIMING_INELIGIBLE'));
  await f.service.bind(f.paths, { plugId: id, target: 'ventilation', bulbOnly: true });
  await expect(f.service.bind(f.paths, { plugId: id, target: 'ventilation', bulbOnly: true })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_CONFLICT'));
});

test('grant proof requires exact current saved timing without changing protected bytes', async () => {
  const f = setup(); const plugId = await registered(f);
  const file = path.join(dir, 'auth', 'smart-plug-sync.json');
  const before = fs.readFileSync(file);
  const body = { plugId, target: 'ventilation', bulbOnly: true };
  for (const invalid of [undefined, null, { ...proof, extra: true }, { ...proof, intervals: [{ start: '9:00', end: '17:00' }] },
    { ...proof, timezone: 'bad-zone' }, { ...proof, intervals: [{ start: '09:00', end: '09:00' }] }]) {
    await expect(f.raw.bind(f.paths, { ...body, expectedSchedule: invalid }, issuer)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_INVALID'));
  }
  for (const changed of [{ ...proof, intervals: [{ start: '08:00', end: '17:00' }] }, { ...proof, intervals: [{ start: '09:00', end: '18:00' }] }, { ...proof, timezone: 'Etc/UTC' }]) {
    await expect(f.raw.bind(f.paths, { ...body, expectedSchedule: changed }, issuer)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_TIMING_CHANGED'));
  }
  f.setBaseline({ id: 'fan', start: '10:00', end: '17:00' });
  await expect(f.raw.bind(f.paths, { ...body, expectedSchedule: proof }, issuer)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_TIMING_CHANGED'));
  f.setBaseline({ id: 'fan', valid: false });
  await expect(f.raw.bind(f.paths, { ...body, expectedSchedule: proof }, issuer)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_TIMING_INELIGIBLE'));
  expect(fs.readFileSync(file)).toEqual(before);
  expect(f.connect).toHaveBeenCalledTimes(1);
  f.setBaseline({ id: 'fan', start: '09:00', end: '17:00' });
  expect((await f.raw.bind(f.paths, { ...body, expectedSchedule: proof }, issuer)).bindings[0].status).toBe('pending');
});

test('an unprojectable timing fails without device, worker, or protected state mutation', async () => {
  const projection = jest.fn(() => null);
  const f = setup({ projectTargetSchedule: projection });
  const plugId = await registered(f);
  const file = path.join(dir, 'auth', 'smart-plug-sync.json');
  const before = fs.readFileSync(file);
  await expect(f.raw.bind(f.paths, { plugId, target: 'ventilation', bulbOnly: true, expectedSchedule: proof }, issuer))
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
  const pending = f.raw.bind(f.paths, { plugId, target: 'ventilation', bulbOnly: true, expectedSchedule: proof }, authority);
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
  await expect(f.service.stop(f.paths, { target: 'main_lights' })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_NOT_FOUND'));
  expect((await f.service.stop(f.paths, { target: 'ventilation' })).bindings[0].status).toBe('stop_pending');
  expect(f.store.read().bindings[0].stopping).toBe(true);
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
  expect(f.store.read().bindings[0].desired).toMatchObject({ intervals: [{ start: '10:00', end: '18:00' }], generation: 'id-4' });
  expect((await f.service.snapshot()).bindings[0].status).toBe('pending');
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
  state.bindings[0].status = 'synced'; state.bindings[0].output = true;
  state.bindings[0].journal = { inFlight: { action: 'create' } };
  f.store.write(state);
  const before = (await f.service.snapshot()).bindings[0];
  expect(before).toMatchObject({ status: 'attention', reason: 'unknown-mutation' });
  expect(before).not.toHaveProperty('output');
  const stopped = (await f.service.stop(f.paths, { target: 'ventilation' })).bindings[0];
  expect(stopped).toMatchObject({ status: 'attention', reason: 'unknown-mutation' });
  expect(stopped).not.toHaveProperty('output');
  expect(f.store.read().bindings[0]).toMatchObject({ stopping: true, status: 'attention', reason: 'unknown-mutation' });
  expect((await f.service.snapshot()).bindings[0]).toMatchObject({ status: 'attention', reason: 'unknown-mutation' });
  await expect(f.service.withFlagMutation(false, () => {})).rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
});

test('stop preserves existing attention while ordinary offline stops remain pending', async () => {
  const f = setup(); await bound(f);
  const state = f.store.read();
  state.bindings[0].status = 'attention'; state.bindings[0].reason = 'ownership';
  f.store.write(state);
  expect((await f.service.stop(f.paths, { target: 'ventilation' })).bindings[0])
    .toMatchObject({ status: 'attention', reason: 'ownership' });
});

test('synchronous deletion fence refuses bound and stopping enclosure without taking grant lock', async () => {
  const f = setup(); await bound(f);
  await f.store.withLock(async () => {
    expect(() => f.service.assertTerrariumDeletionAllowed('other')).not.toThrow();
    expect(() => f.service.assertTerrariumDeletionAllowed('t')).toThrow(expected('SMART_PLUG_SYNC_ACTIVE'));
  });
  await f.service.stop(f.paths, { target: 'ventilation' });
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
  expect((await f.service.snapshot()).bindings[0]).toMatchObject({ status: 'attention', reason: 'baseline-changed' });
  await expect(f.service.mutateBaseline({ terrariumId: 't', baseline: changed, owner: false }, () => 'saved'))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_FORBIDDEN'));
  f.store.write.mockRestore();
  expect(await f.service.mutateBaseline({ terrariumId: 't', baseline: changed, owner: true }, () => 'saved')).toBe('saved');
  expect((await f.service.snapshot()).bindings[0].status).toBe('pending');
});

test('a keeper cannot revert a mismatched baseline to the old sealed timing', async () => {
  const f = setup(); await bound(f);
  f.setBaseline({ id: 'fan', start: '10:00', end: '18:00' });
  await expect(f.service.mutateBaseline({ terrariumId: 't',
    baseline: { id: 'fan', start: '09:00', end: '17:00' }, owner: false }, () => 'saved'))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_FORBIDDEN'));
});

test('v1 grants upgrade on read and all writes are v2; duplicate v2 grants are rejected', () => {
  const store = createSmartPlugStore({ fs, path, notesDir: dir });
  const plug = { id: 'p', name: 'P', model: 'S4PL-00116US', address: '10.0.0.1', password: 'x', deviceId: 'd' };
  const legacy = { terrariumId: 't', timingId: 'row', plugId: 'p', stopping: false, status: 'pending', journal: null,
    desired: { start: '09:00', end: '17:00', timezone: 'UTC', generation: 'g' } };
  fs.mkdirSync(path.join(dir, 'auth'));
  const file = path.join(dir, 'auth', 'smart-plug-sync.json');
  const put = state => fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  put({ version: 1, plugs: [plug], binding: null });
  expect(store.read()).toEqual({ version: 4, plugs: [plug], bindings: [] });
  put({ version: 1, plugs: [plug], binding: legacy });
  const upgraded = store.read();
  expect(upgraded.bindings[0]).toMatchObject({ target: 'ventilation', legacyTimingId: 'row',
    desired: { kind: 'schedule', intervals: [{ start: '09:00', end: '17:00' }] } });
  expect(upgraded.bindings[0]).not.toHaveProperty('timingId');
  store.write({ version: 1, plugs: [plug], binding: legacy });
  expect(JSON.parse(fs.readFileSync(file)).version).toBe(4);
  put({ version: 2, plugs: [plug], bindings: [{ id: 'v2-b', terrariumId: 't', target: 'main_lights', plugId: 'p',
    stopping: false, status: 'pending', journal: null,
    desired: { intervals: [{ start: '08:00', end: '20:00' }], timezone: 'UTC', generation: 'g2' } }] });
  expect(store.read()).toMatchObject({ version: 4, bindings: [{ id: 'v2-b', target: 'main_lights', desired: { kind: 'schedule' } }] });
  put({ version: 3, plugs: [plug], bindings: [{ id: 'v3-b', terrariumId: 't', target: 'main_lights', plugId: 'p',
    stopping: false, status: 'synced', journal: null,
    desired: { kind: 'schedule', intervals: [{ start: '08:00', end: '20:00' }], timezone: 'UTC', generation: 'g3' } }] });
  expect(store.read()).toMatchObject({ version: 4, bindings: [{ id: 'v3-b', status: 'synced' }] });
  const second = { ...plug, id: 'p2', address: '10.0.0.2', deviceId: 'd2' };
  const b = upgraded.bindings[0];
  expect(() => store.write({ ...upgraded, bindings: [b, { ...b, terrariumId: 'other' }] })).toThrow();
  expect(() => store.write({ ...upgraded, plugs: [plug, second], bindings: [b, { ...b, plugId: 'p2' }] })).toThrow();
  for (const bad of [null, {}, { version: 1, plugs: [] }, { version: 2, plugs: [], bindings: null },
    { version: 2, plugs: [plug, plug], bindings: [] },
    { version: 1, plugs: [plug], binding: { ...legacy, timingId: '' } },
    { version: 1, plugs: [plug], binding: { ...legacy, desired: { ...legacy.desired, end: '09:00' } } },
    { version: 2, plugs: [plug], bindings: [{ ...b, legacyTimingId: '' }] },
    { version: 2, plugs: [plug], bindings: [{ ...b, target: 'fogger' }] }]) {
    expect(() => store.write(bad)).toThrow();
  }
  fs.rmSync(path.join(dir, 'auth'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth'), 'not a directory');
  expect(() => store.read()).toThrow();
});

test('multiple targets are independently bound, fenced and updated in one baseline commit', async () => {
  const projection = (baseline, target, timezone) => baseline?.[target] ?
    { intervals: [baseline[target]], timezone } : null;
  const initial = { ventilation: { start: '09:00', end: '17:00' }, main_lights: { start: '08:00', end: '18:00' } };
  let saved = initial;
  const f = setup({ projectTargetSchedule: projection, readBaseline: () => saved });
  const p1 = await registered(f);
  f.connect.mockResolvedValueOnce({ deviceId: 'device-2', model: 'S4PL-00116US' });
  await f.service.register({ name: 'second', address: '10.0.0.2', password: 'secret' });
  const p2 = f.store.read().plugs[1].id;
  const bind = (target, plugId) => f.raw.bind(f.paths, { target, plugId, bulbOnly: true,
    expectedSchedule: { intervals: [initial[target]], timezone: 'UTC' } }, issuer);
  await bind('ventilation', p1);
  await expect(bind('main_lights', p1)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_CONFLICT'));
  await expect(bind('ventilation', p2)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_CONFLICT'));
  await bind('main_lights', p2);
  expect((await f.service.snapshot()).bindings).toHaveLength(2);
  await expect(f.service.remove({ plugId: p2 })).rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
  await expect(f.service.withFlagMutation(false, () => {})).rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
  expect(await f.service.mutateBaseline({ terrariumId: 't', baseline: initial, owner: false }, () => 'ok')).toBe('ok');
  const changed = { ventilation: { start: '10:00', end: '17:00' }, main_lights: { start: '11:00', end: '18:00' } };
  await expect(f.service.mutateBaseline({ terrariumId: 't', baseline: changed, owner: false }, () => {}))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_FORBIDDEN'));
  await expect(f.service.mutateBaseline({ terrariumId: 't', baseline: {}, owner: true }, () => {}))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
  await f.service.mutateBaseline({ terrariumId: 't', baseline: changed, owner: true }, () => { saved = changed; });
  expect(f.store.read().bindings.map(b => b.desired.intervals[0].start)).toEqual(['10:00', '11:00']);
});

test('legacy ventilation grant blocks timer changes while allowing unrelated edits', async () => {
  const f = setup(); await bound(f);
  const state = f.store.read();
  state.bindings[0].legacyTimingId = 'fan';
  f.store.write(state);
  const linked = { id: 'fan', action: 'run', start_time: '09:00', end_time: '17:00', max_intensity_pct: 100 };
  const sibling = { id: 'other', action: 'run', start_time: '18:00', duration_minutes: 20, timing_mode: 'duration' };
  f.setBaseline({ schedules: { ventilation: { timer: [linked, sibling] } } });
  const sameTimer = { schedules: { ventilation: { timer: [{ end_time: '17:00', ...linked },
    { id: 'other', action: 'run', start_time: '18:00', duration_minutes: 20, end_time: '18:20' }] } } };
  expect(await f.service.mutateBaseline({ terrariumId: 't', baseline: sameTimer, owner: false }, () => 'ok')).toBe('ok');
  await expect(f.service.mutateBaseline({ terrariumId: 't', baseline: {}, owner: true }, () => {}))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
  await expect(f.service.mutateBaseline({ terrariumId: 't', baseline: { schedules: { ventilation: { timer: [{ ...linked, end_time: '16:00' }] } } }, owner: true }, () => {}))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
  expect((await f.service.snapshot()).bindings[0]).toMatchObject({ reason: 'legacy-binding' });
});

test('orphan lock never assumes an owner has died', () => {
  jest.isolateModules(() => {
    let options;
    jest.doMock('../lib/fs-mutation-lock', () => ({ withFileMutationLock: (_path, fn, opts) => { options = opts; return fn(); } }));
    const { createSmartPlugStore: create } = require('../lib/smart-plug-sync/state');
    const store = create({ fs, path, notesDir: dir });
    store.withLock(() => {});
    expect(options.isOwnerAlive()).toBe(true);
    store.withPlugLock('../../unsafe', () => {});
    expect(options.isOwnerAlive()).toBe(true);
    expect(options.busyError()).toMatchObject({ code: 'SMART_PLUG_SYNC_BUSY', message: 'Smart plug device is busy.' });
    jest.dontMock('../lib/fs-mutation-lock');
  });
});

test('scope, schedules and runtime failures are rejected safely', async () => {
  const f = setup(), id = await registered(f);
  const body = { target: 'ventilation', plugId: id, bulbOnly: true, expectedSchedule: proof };
  for (const paths of [null, { ...f.paths, demo: true }, { ...f.paths, terrarium: { role: 'reference' } }]) {
    await expect(f.raw.bind(paths, body, issuer)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_INVALID'));
  }
  for (const intervals of [
    [{ start: '10:00', end: '11:00' }, { start: '08:00', end: '09:00' }],
    [{ start: '08:00', end: '09:00', extra: 1 }],
    [Object.assign(Object.create(null), { start: '08:00', end: '09:00' })]
  ]) await expect(f.raw.bind(f.paths, { ...body, expectedSchedule: { intervals, timezone: 'UTC' } }, issuer))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_INVALID'));
  await expect(f.service.stop(f.paths, {})).rejects.toMatchObject(expected('SMART_PLUG_SYNC_INVALID'));
  await expect(f.service.assertRestoreAllowed(null)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_INVALID'));
  const locked = setup({ withBaselineMutationLock: () => { throw Object.assign(Error('busy'), { code: 'FILE_LOCK_BUSY' }); } });
  await expect(locked.raw.bind(locked.paths, body, issuer)).rejects.toMatchObject(expected('SMART_PLUG_SYNC_BUSY'));
  const unavailable = setup({ readBaseline: () => { throw Error('disk'); }, store: f.store });
  await f.raw.bind(f.paths, body, issuer);
  expect((await unavailable.service.snapshot()).bindings[0]).toMatchObject({ reason: 'baseline-unavailable' });
  await f.service.stop(f.paths, { target: 'ventilation' });
  await expect(f.service.mutateBaseline({ terrariumId: 't', baseline: { id: 'fan', start: '10:00', end: '17:00' }, owner: true }, () => {}))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
});

test('stale stop cannot stop a replacement binding', async () => {
  const f = setup(); const plugId = await bound(f);
  const old = f.store.read().bindings[0].id;
  await f.raw.stop(f.paths, { target: 'ventilation', bindingId: old });
  const state = f.store.read();
  state.bindings = [];
  f.store.write(state);
  await f.service.bind(f.paths, { plugId, target: 'ventilation', bulbOnly: true });
  const replacement = f.store.read().bindings[0];
  expect(replacement.id).not.toBe(old);
  await expect(f.raw.stop(f.paths, { target: 'ventilation', bindingId: old }))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_NOT_FOUND'));
  expect(f.store.read().bindings[0]).toEqual(replacement);
});

test('registration probe releases the state lock so a binding can be stopped', async () => {
  const f = setup(); await bound(f);
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  f.connect.mockImplementationOnce(() => {
    entered(); return new Promise(resolve => { release = resolve; });
  });
  const pending = f.service.register({ name: 'second', address: '10.0.0.2', password: 'secret' });
  await started;
  const id = f.store.read().bindings[0].id;
  await f.raw.stop(f.paths, { target: 'ventilation', bindingId: id });
  expect(f.store.read().bindings[0].stopping).toBe(true);
  release({ deviceId: 'device-2', model: 'S4PL-00116US' });
  await pending;
  expect(f.store.read().plugs).toHaveLength(2);
});

test('registration rechecks uniqueness after an unlocked probe', async () => {
  const f = setup();
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  f.connect.mockImplementationOnce(() => {
    entered(); return new Promise(resolve => { release = resolve; });
  });
  const first = f.service.register({ name: 'same', address: '10.0.0.1', password: 'secret' });
  await started;
  f.connect.mockResolvedValueOnce({ deviceId: 'other', model: 'S4PL-00116US' });
  await f.service.register({ name: 'same', address: '10.0.0.2', password: 'secret' });
  release({ deviceId: 'first', model: 'S4PL-00116US' });
  await expect(first).rejects.toMatchObject(expected('SMART_PLUG_SYNC_CONFLICT'));
  expect(f.store.read().plugs).toHaveLength(1);
});

test('legacy fence compares current saved row despite historic timezone differences', async () => {
  const f = setup(); await bound(f);
  const state = f.store.read();
  state.bindings[0].legacyTimingId = 'fan';
  state.bindings[0].desired.timezone = 'America/New_York';
  f.store.write(state);
  const row = { id: 'fan', action: 'run', start_time: '09:00', end_time: '17:00', max_intensity_pct: 100 };
  const current = { schedules: { ventilation: { timer: [row] } } };
  f.setBaseline(current);
  expect(await f.service.mutateBaseline({ terrariumId: 't', baseline: current, owner: false }, () => 'saved')).toBe('saved');
  await expect(f.service.mutateBaseline({ terrariumId: 't', owner: true,
    baseline: { schedules: { ventilation: { timer: [{ ...row, end_time: '18:00' }] } } } }, () => {}))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
});

test.each(['register', 'remove', 'bind'])('%s does not hold the state lock while issuer is queued', async operation => {
  const f = setup();
  let plugId;
  if (operation !== 'register') plugId = await registered(f);
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const authority = { isLive: () => true, run: fn => {
    entered();
    return new Promise((resolve, reject) => { release = () => Promise.resolve().then(fn).then(resolve, reject); });
  } };
  let pending;
  if (operation === 'register') pending = f.raw.register({ name: 'bulb', address: '10.0.0.1', password: 'secret' }, authority);
  else if (operation === 'remove') pending = f.raw.remove({ plugId }, authority);
  else pending = f.raw.bind(f.paths, { target: 'ventilation', plugId, bulbOnly: true, expectedSchedule: proof }, authority);
  await started;
  await expect(f.store.withLock(() => 'available')).resolves.toBe('available');
  release();
  await expect(pending).resolves.toBeDefined();
});

test('legacy DST-ambiguous fan row does not block unrelated saves but remains protected', async () => {
  const f = setup(); await bound(f);
  const state = f.store.read();
  state.bindings[0].legacyTimingId = 'fan';
  f.store.write(state);
  const row = { id: 'fan', action: 'run', start_time: '02:30', end_time: '03:30', max_intensity_pct: 100 };
  const baseline = { schedules: { ventilation: { timer: [row] } } };
  f.setBaseline(baseline);
  const upgraded = setup({ timezone: 'America/New_York', store: f.store, readBaseline: () => baseline });
  expect(await upgraded.service.mutateBaseline({ terrariumId: 't', baseline, owner: false }, () => 'saved')).toBe('saved');
  await expect(upgraded.service.mutateBaseline({ terrariumId: 't', owner: true,
    baseline: { schedules: { ventilation: { timer: [{ ...row, start_time: '02:31' }] } } } }, () => {}))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
});

test('keeper cannot replace linked lights with an OFF row that carries end_time', async () => {
  const { projectTargetSchedule } = require('../lib/smart-plug-sync/timing');
  const row = { action: 'ON', start_time: '09:00', end_time: '17:00', max_intensity_pct: 100 };
  const initial = { schedules: { main_lights: [row] } };
  const f = setup({ projectTargetSchedule, readBaseline: () => initial, nowMs: () => Date.parse('2026-07-01T00:00:00Z') });
  const plugId = await registered(f);
  await f.raw.bind(f.paths, { target: 'main_lights', plugId, bulbOnly: true, expectedSchedule: proof }, issuer);
  await expect(f.service.mutateBaseline({ terrariumId: 't', owner: false,
    baseline: { schedules: { main_lights: [{ ...row, action: 'OFF' }] } } }, () => {}))
    .rejects.toMatchObject(expected('SMART_PLUG_SYNC_ACTIVE'));
});

test.each(['other', 'same'])('network RPC releases shared lock for %s plug stop', async choice => {
  const { createSmartPlugSyncWorker } = require('../lib/smart-plug-sync/worker');
  const f = setup();
  const plugs = ['a', 'b'].map((id, i) => ({ id, name: id, model: 'S4PL-00116US',
    address: `10.0.0.${i + 1}`, password: 'secret', deviceId: id }));
  const desired = { intervals: [{ start: '09:00', end: '17:00' }], timezone: 'UTC', generation: 'g' };
  const bindings = plugs.map((p, i) => ({ id: `binding-${p.id}`, terrariumId: i ? 'other' : 't',
    target: 'ventilation', plugId: p.id, desired, stopping: false, journal: null, status: 'pending' }));
  f.store.write({ version: 2, plugs, bindings });
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  let calls = 0;
  const worker = createSmartPlugSyncWorker({ store: f.store, canRun: () => true, featureEnabled: () => true,
    connect: async () => ({}), reconcile: async () => {
      if (calls++) return { status: 'synced' };
      entered(); return new Promise(resolve => { release = resolve; });
    },
    nowMs: () => Date.parse('2026-07-01T00:00:00Z'), timezone: 'UTC',
    readBaseline: () => ({ schedules: { ventilation: { timer: [{ action: 'run', start_time: '09:00', end_time: '17:00', max_intensity_pct: 100 }] } } }) });
  const pending = worker.runOnce();
  await started;
  const index = choice === 'same' ? 0 : 1;
  await f.raw.stop({ ...f.paths, terrariumId: bindings[index].terrariumId },
    { target: 'ventilation', bindingId: bindings[index].id });
  expect(f.store.read().bindings[index].stopping).toBe(true);
  release({ status: 'synced', output: true });
  await pending;
  expect(f.store.read().bindings[0]).toMatchObject(choice === 'same'
    ? { stopping: true, status: 'stop_pending' }
    : { stopping: false, status: 'synced' });
});

test('128-character v1 timingId upgrades deterministically and can be stopped', async () => {
  const f = setup();
  const timingId = 'a'.repeat(128);
  const authDir = path.join(dir, 'auth');
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(authDir, 'smart-plug-sync.json'), JSON.stringify({
    version: 1,
    plugs: [{ id: 'p1', name: 'Bench', model: 'S4PL-00116US', address: '10.0.0.5', password: 'secret', deviceId: 'dev-1' }],
    binding: { terrariumId: 't', timingId, plugId: 'p1', hostMode: 'private-lan',
      desired: { start: '09:00', end: '17:00', timezone: 'UTC', generation: 'g1' }, stopping: false, journal: null, status: 'synced' }
  }), { mode: 0o600 });
  const first = await f.service.snapshot();
  const second = await f.service.snapshot();
  expect(first.bindings[0].id).toBe(second.bindings[0].id);
  expect(first.bindings[0].id.length).toBeLessThanOrEqual(128);
  const stopped = await f.raw.stop(f.paths, { target: 'ventilation', bindingId: first.bindings[0].id });
  expect(stopped.bindings[0]).toMatchObject({ id: first.bindings[0].id, status: 'stop_pending' });
});
