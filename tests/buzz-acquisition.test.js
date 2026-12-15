'use strict';

const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http');
const path = require('node:path');
const { createBuzzAcquisition } = require('../lib/buzz-acquisition');
const { createPiClient } = require('../lib/pi-fetch');
const { buzzFixture } = require('./helpers/buzz-store');

const at = Date.parse('2026-12-01T10:00:00Z');
const seed = { terrarium_id: 'new-home', label: 'Canopy', channel: 3,
  latest_sample_timestamp: new Date(at).toISOString(), latest_sample_sequence: 7, assignment_identity: 'a'.repeat(64) };
const second = { ...seed, label: 'Soil', channel: 4, assignment_identity: 'b'.repeat(64) };

function response(path, scopes = [seed]) {
  return {
    buzz_check: new URL(path, 'http://fixture').searchParams.get('check'), node_id: 'local-node',
    config_source: 'server', config_sync_enabled: true, sender_enabled: false,
    transition: { available: true, unresolved_count: 0 }, active_scopes: scopes
  };
}

function fixture({ data = path => response(path), baseUrl = 'http://monitor.invalid', hubFor = () => null } = {}) {
  const getJson = jest.fn(data);
  const signal = new AbortController().signal;
  const acquire = createBuzzAcquisition({ piClient: { getJson, baseUrl }, now: () => at, hubFor });
  return { getJson, read: () => acquire(signal), signal };
}

function observedChecks(f, getJson) {
  let clock = at;
  const acquire = createBuzzAcquisition({ now: () => clock, hubFor: f.store.hubFor,
    piClient: { baseUrl: 'http://monitor.invalid', getJson } });
  return async (minute, store = f.store) => {
    clock = at + minute * 60000;
    f.setClock(clock);
    return store.observe(await acquire(new AbortController().signal));
  };
}

test('uses uncached independent hub challenges and retains only verified scope identity and sample time', async () => {
  const { read, getJson, signal } = fixture({ data: path => response(path, [seed, { ...second, latest_sample_timestamp: null }]) });
  const a = await read(), b = await read();
  expect(a).toEqual({ status: 'ok', at, partial: false, endpoint: expect.stringMatching(/^[a-f0-9]{64}$/),
    hub: expect.stringMatching(/^[a-f0-9]{64}$/), probes: [
      { terrarium: 'new-home', label: 'Canopy', identity: seed.assignment_identity, authorityIdentity: seed.assignment_identity, sampledAt: at, sequence: 7 },
      { terrarium: 'new-home', label: 'Soil', identity: second.assignment_identity, authorityIdentity: second.assignment_identity, sampledAt: null, sequence: 7 }
    ] });
  expect(b).toEqual(a);
  const [[first, options], [next]] = getJson.mock.calls;
  expect(first).toMatch(/^\/api\/sensors\/operational-status\?buzz=true&check=[a-f0-9]{32}$/);
  expect(next).not.toBe(first);
  expect(options).toMatchObject({ signal, timeoutMs: 10000, init: { cache: 'no-store', redirect: 'error' } });
  expect((await fixture({ baseUrl: 'http://monitor.invalid///' }).read()).hub).toBe(a.hub);
  expect((await fixture({ baseUrl: 'https://monitor.invalid' }).read()).hub).not.toBe(a.hub);
  expect((await fixture({ data: path => ({ ...response(path), node_id: 'replacement' }) }).read()).hub).not.toBe(a.hub);
});

test.each([
  ['', 'unconfigured'], ['invalid', 'unknown'], ['ftp://monitor.invalid', 'unknown'],
  ['https://user@monitor.invalid', 'unknown'], ['https://:pass@monitor.invalid', 'unknown'],
  ['https://monitor.invalid/?origin=1', 'unknown'], ['https://monitor.invalid/#fragment', 'unknown']
])('never contacts an absent or invalid configured endpoint', async (baseUrl, status) => {
  const { read, getJson } = fixture({ baseUrl });
  expect(await read()).toEqual({ status, at, hub: '', probes: [], ...(status === 'unknown' && { reason: 'pi_url_invalid' }) });
  expect(getJson).not.toHaveBeenCalled();
});

test.each([
  null, {}, { buzz_check: 'cached' }, { config_source: 'other' }, { node_id: null }, { node_id: 'spaces here' },
  { sender_enabled: 1 }, { config_sync_enabled: 0 }, { transition: null }, { transition: { available: false } },
  { transition: { available: true, unresolved_count: -1 } }, { transition: { available: true, unresolved_count: 0.5 } },
  { active_scopes: null }, { active_scopes: Array(9).fill(seed) }
])('fails closed on a malformed or cached Pi response', async override => {
  const { read } = fixture({ data: path => override && Object.keys(override).length ? { ...response(path), ...override } : override });
  const reason = override?.buzz_check === 'cached' ? 'pi_cached_response'
    : Object.hasOwn(override || {}, 'node_id') ? 'pi_node_id_missing' : 'pi_invalid_response';
  expect(await read()).toEqual({ status: 'unknown', at, hub: '', probes: [], reason });
});

test.each([
  [null], [{ ...seed, terrarium_id: '' }], [{ ...seed, terrarium_id: null }],
  [{ ...seed, label: '' }], [{ ...seed, label: null }], [{ ...seed, label: 'x'.repeat(65) }],
  [{ ...seed, channel: 8 }], [{ ...seed, channel: -1 }], [{ ...seed, channel: undefined }],
  [seed, { ...second, channel: seed.channel }], [seed, { ...second, label: seed.label }],
  [seed, { ...second, assignment_identity: seed.assignment_identity }]
].map(inventory => [inventory]))('keeps hub contact but withholds ambiguous assignment inventories', async inventory => {
  const { read } = fixture({ data: path => response(path, inventory) });
  expect(await read()).toMatchObject({ status: 'ok', partial: true, probes: [], reason: 'pi_inventory_invalid' });
});

test.each([
  { latest_sample_timestamp: '2026-11-31T00:00:00.000Z' }, { latest_sample_sequence: undefined }, { latest_sample_sequence: -1 },
  { latest_sample_timestamp: false }, { latest_sample_timestamp: '2026-01-01' }, { latest_sample_timestamp: '1960-01-01T00:00:00.000Z' },
  { assignment_identity: null }, { assignment_identity: 'short' }
])('keeps verified membership separate from the timing or lineage of each probe', async change => {
  const { read } = fixture({ data: path => response(path, [seed, { ...second, ...change }]) });
  const invalidIdentity = Object.hasOwn(change, 'assignment_identity');
  expect(await read()).toMatchObject({ status: 'ok', partial: false, probes: [
    { label: 'Canopy', sampledAt: at }, { label: 'Soil', identity: invalidIdentity ? null : second.assignment_identity,
      sampledAt: null }
  ] });
});

test.each(['future sample', 'unproven lineage'])('retires removed probes even with a remaining %s at the next outage', async problem => {
  const f = buzzFixture();
  let scopes = [seed, second], online = true;
  const check = observedChecks(f, async path => {
    if (!online) throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
    return response(path, scopes);
  });
  try {
    f.store.setMonitoring(true);
    for (let minute = 0; minute <= 35; minute += 5) await check(minute);
    const [canopy, soil] = f.store.snapshot().episodes;
    expect([canopy, soil].map(item => item.affected[0].label).sort()).toEqual(['Canopy', 'Soil']);
    const identity = problem === 'future sample' ? 'c'.repeat(64) : null;
    scopes = [{ ...second, assignment_identity: identity, latest_sample_timestamp: new Date(at + 41 * 60000).toISOString() }];
    const changed = await check(40);
    expect(changed.coverage).toBe('partial');
    expect(changed.episodes.find(item => item.affected[0].label === 'Canopy').retiredAt).toBe(at + 40 * 60000);
    expect(changed.episodes.find(item => item.affected[0].label === 'Soil').retiredAt).toBe(identity ? at + 40 * 60000 : null);
    online = false;
    await check(45);
    const outage = (await check(50)).episodes.find(item => item.kind === 'hub');
    expect(outage.affected).toEqual([{ terrarium: 'new-home', label: 'Soil' }]);
  } finally { f.close(); }
});

test('unresolved authority transitions block sampling decisions but prove which hub answered', async () => {
  const { read } = fixture({ data: path => ({ ...response(path), transition: { available: true, unresolved_count: 1 } }) });
  expect(await read()).toMatchObject({ status: 'ok', partial: true, probes: [], reason: 'pi_transition_pending' });
});

test('a socket close before headers followed by refusals leaves one unreviewed recovery for the next visit', async () => {
  const f = buzzFixture();
  let minute = 0;
  const hub = http.createServer((req, res) => {
    if (minute === 5) return req.socket.destroy();
    const scope = { ...seed, latest_sample_timestamp: new Date(at + minute * 60000).toISOString(), latest_sample_sequence: 1 + minute };
    res.setHeader('Connection', 'close');
    res.end(JSON.stringify(response(req.url, [scope])));
  });
  async function listen(port) {
    hub.listen(port, '127.0.0.1');
    await once(hub, 'listening');
  }
  try {
    await listen(0);
    const port = hub.address().port, now = () => at + minute * 60000;
    const piClient = createPiClient({ baseUrl: 'http://127.0.0.1:' + port });
    const acquire = createBuzzAcquisition({ piClient, now, hubFor: f.store.hubFor });
    async function check(nextMinute) {
      minute = nextMinute;
      f.setClock(now());
      f.store.observe(await acquire(new AbortController().signal));
    }
    f.store.setMonitoring(true);
    await check(0);
    await check(5);
    await new Promise(resolve => hub.close(resolve));
    for (let offline = 10; offline <= 40; offline += 5) await check(offline);
    await listen(port);
    await check(45);
    const { episodes } = f.openStore().snapshot();
    expect(episodes).toMatchObject([{ kind: 'hub', openedAt: at + 10 * 60000, recoveredAt: at + 45 * 60000,
      reviewedAt: null, historyOnly: false, affected: [{ terrarium: seed.terrarium_id, label: seed.label }] }]);
    expect(episodes[0].events.map(event => event.at)).toEqual([0, 5, 10, 45].map(elapsed => at + elapsed * 60000));
  } finally {
    if (hub.listening) await new Promise(resolve => hub.close(resolve));
    f.close();
  }
});

test('a quarantined capture stays ineligible as both clocks catch up, across a Gaia restart', async () => {
  const f = buzzFixture();
  let row = seed;
  const check = observedChecks(f, async path => response(path, [row]));
  try {
    f.store.setMonitoring(true);
    for (let minute = 0; minute <= 35; minute += 5) await check(minute);
    const [outage] = f.store.snapshot().episodes;
    expect(outage.openedAt).toBe(at + 35 * 60000);
    row = { ...seed, latest_sample_sequence: 9, latest_sample_timestamp: new Date(at + 120 * 60000).toISOString() };
    expect((await check(40)).coverage).toBe('partial');
    const restarted = f.openStore();
    for (let minute = 45; minute <= 125; minute += 5) {
      expect((await check(minute, restarted)).episodes[0]).toMatchObject({ id: outage.id, recoveredAt: null });
    }
    row = { ...row, latest_sample_sequence: 8, latest_sample_timestamp: new Date(at + 130 * 60000).toISOString() };
    expect((await check(130, restarted)).episodes[0].recoveredAt).toBeNull();
    row = { ...row, latest_sample_sequence: 10, latest_sample_timestamp: new Date(at + 134 * 60000).toISOString() };
    expect((await check(135, restarted)).episodes[0]).toMatchObject({ id: outage.id, recoveredAt: at + 135 * 60000 });
  } finally { f.close(); }
});

test('a channel change under Pi authority establishes its own overdue and recovery evidence', async () => {
  const script = `
import json, sqlite3, sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
sys.path.insert(0, sys.argv[1])
from sensors.sensor_buzz_status import buzz_scopes, capture_bindings, read_pi_map, record_capture, save_pi_map
probe = {"channel": 2, "terrarium": "fern", "label": "Canopy"}
scope = {"channel": 2, "terrarium_id": "fern", "label": "Canopy"}
assignment = {**scope, "producer_id": "synthetic", "generation_id": "shared", "fence": 1}
snap = {("fern", "Canopy"): (assignment, b"", b"")}
with TemporaryDirectory() as root, closing(sqlite3.connect(":memory:")) as db:
    pi_map = Path(root) / "sensor_map.json"
    save_pi_map(pi_map, [{**probe, "channel": 3}])
    selected, = read_pi_map(pi_map)
    db.execute("CREATE TABLE sensor_samples (id INTEGER PRIMARY KEY, timestamp, terrarium, label, temp_c, humidity_pct, heater_active)")
    db.execute("CREATE TABLE sensor_sample_event_map (sample_id, producer_id, generation_id, projection_name, event_type, sequence)")
    def capture(stamp, entry, source):
        row = db.execute("INSERT INTO sensor_samples VALUES (NULL,?,'fern','Canopy',20,60,0)", (stamp,)).lastrowid
        db.execute("INSERT INTO sensor_sample_event_map VALUES (?,'synthetic','shared','temperature','reading',?)", (row, row))
        record_capture(db, row, capture_bindings([entry], snap, source)["Canopy"])
        return buzz_scopes(db, [assignment], [scope], None)
    first = capture("2026-12-01T10:00:00Z", probe, "server")
    foreign = capture("2026-12-01T10:37:00Z", selected, "pi")
    recovery = capture("2026-12-01T10:42:00Z", probe, "server")
    pi_stalled = buzz_scopes(db, [assignment], [scope], pi_map)
    capture("2026-12-01T11:26:00Z", selected, "pi")
    pi_current = buzz_scopes(db, [assignment], [scope], pi_map)
    print(json.dumps([first, foreign, recovery, pi_stalled, pi_current]))
`;
  const [initial, switched, recovered, piStalled, piCurrent] = JSON.parse(execFileSync('python3', ['-I', '-B', '-c', script,
    path.resolve(__dirname, '..')], { encoding: 'utf8' }));
  const f = buzzFixture();
  let inventory = initial, mode = 'server';
  const check = observedChecks(f, async resource => ({ ...response(resource, inventory), config_source: mode }));
  try {
    f.store.setMonitoring(true);
    for (let minute = 0; minute <= 35; minute += 5) await check(minute);
    const [opening] = f.store.snapshot().episodes;
    expect(opening.openedAt).toBe(at + 35 * 60000);
    inventory = switched;
    expect((await check(40)).episodes[0]).toMatchObject({ id: opening.id, recoveredAt: null });
    inventory = recovered;
    expect((await check(45)).episodes[0]).toMatchObject({ id: opening.id, recoveredAt: at + 45 * 60000 });
    mode = 'pi';
    inventory = piStalled;
    for (let minute = 50; minute <= 80; minute += 5) {
      expect(await check(minute)).toMatchObject({ coverage: 'available', waiting: [], episodes: [{ id: opening.id }] });
    }
    const [piOutage] = (await check(85)).episodes;
    expect(piOutage.rule).not.toBe(opening.rule);
    expect(piOutage.events.map(event => event.at)).toEqual([37, 55, 85].map(minute => at + minute * 60000));
    inventory = piCurrent;
    expect((await check(90)).episodes[0]).toMatchObject({ id: piOutage.id, recoveredAt: at + 90 * 60000 });
  } finally { f.close(); }
});

test.each([
  [{ code: 'PI_TIMEOUT' }, 'timeout'], [{ code: 'ECONNREFUSED' }, 'timeout'],
  [{ cause: { code: 'UND_ERR_SOCKET' } }, 'timeout'], [{ code: 'UND_ERR_SOCKET', status: 503 }, 'unknown'],
  [{ cause: { code: 'EHOSTUNREACH' } }, 'timeout'], [{ code: 'PI_TIMEOUT', status: 200 }, 'unknown'],
  [{ code: 'PI_BAD_STATUS', status: 403 }, 'unknown'], [{ code: 'PI_BAD_JSON' }, 'unknown'],
  [{ code: 'ABORT_ERR' }, 'unknown'], [{ cause: { code: 'CERT_HAS_EXPIRED' } }, 'unknown'], [null, 'unknown']
])('counts only independently established connection failure on a previously known endpoint', async (error, status) => {
  const hubFor = jest.fn(() => 'previously-verified'), { read } = fixture({ data: () => Promise.reject(error), hubFor });
  const observation = await read();
  expect(observation.status).toBe(status);
  expect(observation.reason).toBe(error?.status != null ? (error.status >= 200 && error.status < 300 ? 'pi_invalid_response' : 'pi_http_error') : error?.code === 'PI_BAD_JSON'
    ? 'pi_invalid_response' : 'pi_unreachable');
  if (status === 'timeout') {
    expect(hubFor).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/));
    expect(observation.hub).toBe('previously-verified');
  } else expect(hubFor).not.toHaveBeenCalled();
});

test('classifies old, cached, non-object and redirected responses without exposing details', async () => {
  const old = fixture({ data: path => { const data = response(path); delete data.buzz_check; return data; } });
  expect(await old.read()).toEqual({ status: 'unknown', at, hub: '', probes: [], reason: 'pi_upgrade_required' });
  for (const data of [[], 'private', 42, new (class Response {})()]) {
    expect((await fixture({ data: () => data }).read()).reason).toBe('pi_invalid_response');
  }
  const redirect = fixture({ data: () => Promise.reject({ cause: { message: 'unexpected redirect' } }) });
  expect((await redirect.read()).reason).toBe('pi_redirect_rejected');
});

test.each([200, 403, 503])('a socket failure in the body of an HTTP %i response leaves the hub status unknown', async status => {
  const body = new ReadableStream({ start(controller) {
    controller.error(Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }));
  } });
  const fetchImpl = async () => new Response(body, { status });
  const piClient = createPiClient({ baseUrl: 'http://monitor.invalid', fetchImpl });
  const hubFor = jest.fn(() => 'previously-verified');
  const acquire = createBuzzAcquisition({ piClient, hubFor });
  expect(await acquire(new AbortController().signal)).toMatchObject({ status: 'unknown',
    reason: status === 200 ? 'pi_invalid_response' : 'pi_http_error' });
  expect(hubFor).not.toHaveBeenCalled();
});

test.each(['PI_TIMEOUT', 'UND_ERR_SOCKET'])('unknown endpoint and deliberate cancellation cannot qualify a %s miss', async code => {
  expect((await fixture({ data: () => Promise.reject({ code }) }).read()).status).toBe('unknown');
  const hubFor = jest.fn(), cancel = new AbortController();
  cancel.abort();
  const getJson = () => Promise.reject({ code });
  const read = createBuzzAcquisition({ piClient: { baseUrl: 'http://fixture', getJson }, hubFor });
  expect((await read(cancel.signal)).status).toBe('unknown');
  expect(hubFor).not.toHaveBeenCalled();
  expect((await createBuzzAcquisition({ hubFor })(cancel.signal)).status).toBe('unconfigured');
});

test('rechecks restoreBlocked and restoreEpoch after parallel Pi and camera acquisition so restores mid-flight fence both domains', async () => {
  let blocked = false;
  let epoch = 0;
  let releasePi;
  const piWait = new Promise(resolve => { releasePi = resolve; });
  const getJson = jest.fn(async resource => {
    await piWait;
    return { ...response(resource), sender_enabled: true };
  });
  const readServerDelivery = jest.fn(() => ({ status: 'ok', assignments: [] }));
  const acquireCameras = jest.fn(async () => ({
    status: 'ok', timezone: 'Etc/UTC', cameras: [{ terrarium: 'fern', prefix: 'fern', identity: 'id-1', status: 'ok', frame: null, photoperiod: { available: false, entries: [] } }], partial: false
  }));
  const acquire = createBuzzAcquisition({
    piClient: { baseUrl: 'http://fixture', getJson },
    hubFor: () => 'hub',
    now: () => at,
    readServerDelivery,
    acquireCameras,
    restoreBlocked: () => blocked,
    restoreEpoch: () => epoch
  });

  // Scenario 1: restore starts while the parallel Pi request is still pending (after cameras resolved).
  const pending = acquire(new AbortController().signal);
  await Promise.resolve();
  blocked = true;
  releasePi();
  const fencedActive = await pending;
  expect(fencedActive.cameras).toEqual({
    status: 'partial', reason: 'restore_in_progress', timezone: 'Etc/UTC', cameras: [], partial: true
  });
  expect(fencedActive.delivery).toEqual({ status: 'maintenance', reason: 'restore_in_progress', assignments: [] });

  // Scenario 2: restore starts AND finishes during acquisition (blocked=false before & after, epoch 0 -> 1).
  blocked = false;
  let releasePi2;
  const piWait2 = new Promise(resolve => { releasePi2 = resolve; });
  getJson.mockImplementationOnce(async resource => {
    await piWait2;
    return { ...response(resource), sender_enabled: true };
  });
  const pending2 = acquire(new AbortController().signal);
  await Promise.resolve();
  epoch = 1;
  releasePi2();
  const fencedCompleted = await pending2;
  expect(fencedCompleted.cameras).toEqual({
    status: 'partial', reason: 'restore_in_progress', timezone: 'Etc/UTC', cameras: [], partial: true
  });
  expect(fencedCompleted.delivery).toEqual({ status: 'maintenance', reason: 'restore_in_progress', assignments: [] });

  // Scenario 3: Pi-only acquisition without cameras also fences delivery when restoreEpoch advances mid-flight.
  const piOnly = createBuzzAcquisition({
    piClient: { baseUrl: 'http://fixture', getJson: async resource => { epoch = 2; return { ...response(resource), sender_enabled: true }; } },
    hubFor: () => 'hub',
    now: () => at,
    readServerDelivery,
    restoreBlocked: () => false,
    restoreEpoch: () => epoch
  });
  const fencedPiOnly = await piOnly(new AbortController().signal);
  expect(fencedPiOnly.delivery).toEqual({ status: 'maintenance', reason: 'restore_in_progress', assignments: [] });
});
