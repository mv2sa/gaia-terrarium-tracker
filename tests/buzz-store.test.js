'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { at, canopy, buzzFixture } = require('./helpers/buzz-store');

let f;
beforeEach(() => { f = buzzFixture(); });
afterEach(() => f.close());

function openHub() {
  f.store.setMonitoring(true);
  f.check(0, 'ok', [canopy(0)]);
  f.check(5, 'timeout');
  return f.check(10, 'timeout').episodes[0];
}

function expectError(action, status, code) {
  expect(action).toThrow(expect.objectContaining({ status, code }));
}

test('starts only on opt-in, rewrites atomically in private auth storage and preserves choices across pause', () => {
  const initial = { monitoring: false, everStarted: false, epoch: null, checkedAt: null,
    coverage: 'unknown', domains: { sensors: 'unknown', historyDelivery: 'unknown', cameras: 'unknown' },
    episodes: [], mutes: [], waiting: [], waitingCameras: [], assessedCameras: [] };
  expect(f.store.snapshot()).toEqual(initial);
  expect(f.store.setMonitoring(false)).toEqual(initial);
  expect(f.store.interrupt()).toEqual(initial);
  expect(f.check(0, 'ok', [canopy(0)])).toEqual(initial);
  expect(fs.existsSync(path.dirname(f.file))).toBe(false);
  expectError(() => f.store.setMonitoring('true'), 400, 'BUZZ_INVALID');
  const before = f.store.setMonitoring(true);
  expect(f.store.setMonitoring(true)).toEqual(before);
  expect(fs.statSync(path.dirname(f.file)).mode & 0o777).toBe(0o700);
  expect(fs.statSync(f.file).mode & 0o777).toBe(0o600);
  const episode = openHub();
  f.store.review(episode, 'Keeper');
  f.store.mute(episode, 'Owner');
  const stopped = f.store.setMonitoring(false);
  expect(stopped).toMatchObject({ monitoring: false, everStarted: true, coverage: 'unknown',
    mutes: [{ rule: episode.rule }], episodes: [{ id: episode.id, reviewedBy: 'Keeper', alertEligible: false }] });
  expect(stopped.epoch).not.toBe(before.epoch);
  expect(f.openStore().snapshot()).toEqual(stopped);
  const resumed = f.openStore({ now: undefined }).setMonitoring(true);
  expect(resumed.epoch).not.toBe(stopped.epoch);
  expect(resumed.mutes).toEqual(stopped.mutes);
  expect(resumed.episodes).toEqual(stopped.episodes);
  expect(fs.readdirSync(path.dirname(f.file))).toEqual(['buzz-incidents.json', 'buzz-monitoring.json']);
});

test('an existing probe mute follows the legacy Pi map across chmod and an ordinary save', () => {
  const script = `
import json, sqlite3, sys
from contextlib import closing
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from sensors.sensor_buzz_status import buzz_scopes, save_pi_map
path = Path(sys.argv[2])
probe = {"channel": 1, "terrarium": "fern", "label": "Canopy"}
scope = {"channel": 1, "terrarium_id": "fern", "label": "Canopy"}
authority = {**scope, "producer_id": "device", "generation_id": "series", "fence": 1}
path.write_text(json.dumps([probe]))
with closing(sqlite3.connect(":memory:")) as db:
    def identity():
        return buzz_scopes(db, [authority], [scope], path)[0]["assignment_identity"]
    original = identity()
    path.chmod(path.stat().st_mode ^ 0o040)
    after_chmod = identity()
    save_pi_map(path, [probe])
    after_save = identity()
    save_pi_map(path, [])
    save_pi_map(path, [probe])
    print(json.dumps([original, after_chmod, after_save, identity()]))
`;
  const ids = JSON.parse(execFileSync('python3', ['-I', '-B', '-c', script, path.resolve(__dirname, '..'),
    path.join(f.notesDir, 'sensor_map.json')], { encoding: 'utf8' }));
  const probe = (sample, index) => canopy(sample, { terrarium: 'fern', identity: ids[index] });
  f.store.setMonitoring(true);
  for (let minute = 0; minute <= 35; minute += 5) f.check(minute, 'ok', [probe(0, 0)]);
  const [episode] = f.store.snapshot().episodes;
  f.store.mute(episode, 'Owner');
  for (const [minute, index] of [[40, 1], [45, 2]]) {
    const snapshot = f.check(minute, 'ok', [probe(0, index)]);
    expect(snapshot.episodes).toMatchObject([{ id: episode.id, rule: episode.rule, retiredAt: null, alertEligible: false }]);
    expect(snapshot.mutes).toMatchObject([{ rule: episode.rule }]);
  }
  expect(f.check(50, 'ok', [probe(50, 3)]).episodes[0].retiredAt).toBe(at(50));
  for (let minute = 55; minute <= 85; minute += 5) f.check(minute, 'ok', [probe(50, 3)]);
  const [replacement] = f.store.snapshot().episodes;
  expect(replacement.rule).not.toBe(episode.rule);
  expect(replacement.alertEligible).toBe(true);
});

test('migrates legacy v1 and v2 monitoring, reviews and mutes cleanly into v3', () => {
  const episode = openHub();
  f.store.review(episode, 'Keeper');
  f.store.mute(episode, 'Owner');
  const current = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  const legacyV1 = {
    version: 1,
    monitoring: current.monitoring,
    everStarted: current.everStarted,
    epoch: current.epoch,
    coverage: current.coverage,
    checkedAt: current.checkedAt,
    hub: current.hub,
    probes: current.probes.map(({ terrarium, label, identity, rule, sampledAt, observedSince, firstMissAt }) =>
      ({ terrarium, label, identity, rule, sampledAt, observedSince, firstMissAt, boundAt: at(0) })),
    episodes: current.episodes,
    mutes: current.mutes
  };
  fs.writeFileSync(f.file, JSON.stringify(legacyV1));
  fs.unlinkSync(f.control);
  const migrated = f.openStore().snapshot();
  expect(migrated).toMatchObject({ monitoring: true, everStarted: true, coverage: 'unknown',
    domains: { sensors: 'unknown', historyDelivery: 'unknown', cameras: 'unknown' },
    episodes: [{ id: episode.id, reviewedBy: 'Keeper' }], mutes: [{ rule: episode.rule }] });
  expect(migrated.epoch).not.toBe(legacyV1.epoch);
  const durable = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  expect(durable).toMatchObject({ version: 3, delivery: null, cameras: [],
    probes: [{ sampledAt: null, lastSequence: 0, rejectedThrough: 0, authorityIdentity: null, lastDeliveredSeq: null }] });
  expect(fs.readFileSync(f.control, 'utf8')).toBe('true');
  expect(f.openStore().snapshot()).toEqual(migrated);

  // An established v2 ledger upgrades to v3 preserving reviews/mutes, and without control file reconciles to paused.
  const legacyV2 = {
    version: 2,
    monitoring: true,
    everStarted: true,
    epoch: current.epoch,
    coverage: current.coverage,
    checkedAt: current.checkedAt,
    hub: current.hub,
    probes: current.probes.map(({ terrarium, label, identity, rule, sampledAt, observedSince, firstMissAt, lastSequence, rejectedThrough }) =>
      ({ terrarium, label, identity, rule, sampledAt, observedSince, firstMissAt, lastSequence, rejectedThrough })),
    episodes: current.episodes,
    mutes: current.mutes
  };
  fs.writeFileSync(f.file, JSON.stringify(legacyV2));
  fs.unlinkSync(f.control);
  const fromV2NoControl = f.openStore().snapshot();
  expect(fromV2NoControl).toMatchObject({ monitoring: false, everStarted: true,
    episodes: [{ id: episode.id, reviewedBy: 'Keeper' }], mutes: [{ rule: episode.rule }] });
  expect(fs.readFileSync(f.control, 'utf8')).toBe('false');
  expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).version).toBe(3);

  // An established v2 ledger WITH control='true' upgrades cleanly to v3 while keeping monitoring active.
  fs.writeFileSync(f.file, JSON.stringify(legacyV2));
  fs.writeFileSync(f.control, 'true');
  const fromV2Active = f.openStore().snapshot();
  expect(fromV2Active).toMatchObject({ monitoring: true, everStarted: true, coverage: 'unknown',
    episodes: [{ id: episode.id, reviewedBy: 'Keeper' }], mutes: [{ rule: episode.rule }] });
  expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).version).toBe(3);
});

test('an interrupted first start or loss of its decision is reconciled to a durable pause', () => {
  const storage = Object.create(fs);
  storage.renameSync = (from, to) => {
    if (path.basename(to) === 'buzz-monitoring.json') throw new Error('storage unavailable');
    fs.renameSync(from, to);
  };
  expectError(() => f.openStore({ fs: storage }).setMonitoring(true), 503, 'BUZZ_UNAVAILABLE');
  expect(fs.existsSync(f.file)).toBe(true);
  expect(fs.existsSync(f.control)).toBe(false);
  expect(f.openStore().snapshot()).toMatchObject({ monitoring: false, everStarted: true });
  expect(fs.readFileSync(f.control, 'utf8')).toBe('false');
  const episode = openHub();
  fs.unlinkSync(f.control);
  expect(f.store.snapshot()).toMatchObject({ monitoring: false, episodes: [{ id: episode.id }] });
  fs.writeFileSync(f.control, 'invalid');
  expectError(() => f.openStore().snapshot(), 503, 'BUZZ_UNAVAILABLE');
  expect(fs.readFileSync(f.control, 'utf8')).toBe('invalid');
});

test('review is an explicit episode-and-evidence acknowledgement shared across sessions', () => {
  const initial = openHub();
  const session = f.openStore();
  const current = session.review(initial, 'Keeper One');
  expect(current.episodes[0]).toMatchObject({ reviewedBy: 'Keeper One', reviewedAt: at(10),
    recoveredAt: null, alertEligible: false, revision: initial.revision });
  expect(f.store.review(initial, 'Keeper Two')).toEqual(current);
  expect(f.check(15, 'ok', [canopy(15)]).episodes[0]).toMatchObject({ reviewedAt: at(10), recoveredAt: at(15), revision: 2 });
  expectError(() => session.review(initial, 'Keeper Two'), 409, 'BUZZ_CONFLICT');
  f.check(20, 'timeout');
  const [newest, old] = f.check(25, 'timeout').episodes;
  expect(newest.reviewedAt).toBeNull();
  expect(session.review(old, 'Keeper Two').episodes[0].reviewedAt).toBeNull();
  expect(session.snapshot().episodes[1].events.filter(event => event.text.includes('Reviewed'))).toHaveLength(1);
  const copy = session.snapshot();
  copy.episodes[0].affected.length = 0;
  expect(f.store.snapshot().episodes[0].affected).toHaveLength(1);
});

test('installation-wide mutes keep recording and restore a still-active opening once without a browser replay', () => {
  const first = openHub();
  const other = f.openStore();
  const muted = f.store.mute(first, 'Owner One');
  expect(muted.mutes).toEqual([{ rule: first.rule, source: 'Sensor hub', actor: 'Owner One', at: at(10) }]);
  expect(other.mute(first, 'Owner Two')).toEqual(muted);
  const recoveredWhileMuted = f.check(15, 'ok', [canopy(15)]).episodes[0];
  expect(recoveredWhileMuted).toMatchObject({ id: first.id, recoveredAt: at(15), historyOnly: true });
  f.check(20, 'timeout');
  const [ongoing] = f.check(25, 'timeout').episodes;
  expect(ongoing).toMatchObject({ rule: first.rule, alertEligible: false, historyOnly: false });
  const restored = other.unmute({ rule: first.rule }, 'Owner Two');
  expect(restored.mutes).toEqual([]);
  expect(restored.episodes[0]).toMatchObject({ id: ongoing.id, openedAt: at(25), historyOnly: false, alertEligible: false });
  expect(restored.episodes[0].events.at(-1).text).toContain('Owner Two');
  expect(restored.episodes[1].historyOnly).toBe(true);
  expect(f.store.unmute({ rule: first.rule }, 'Owner One')).toEqual(restored);
  f.check(30, 'ok', [canopy(30)]);
  f.check(35, 'timeout');
  expect(f.check(40, 'timeout').episodes[0]).toMatchObject({ openedAt: at(40), alertEligible: true, rule: first.rule });
  const historicalMute = f.store.mute({ id: first.id }, 'Owner One');
  expect(historicalMute.episodes.every(episode => episode.alertEligible === false)).toBe(true);
  expect(historicalMute.episodes[1].historyOnly).toBe(true);
});

test('a probe mute leaves an equally named probe in another enclosure and its hub eligible', () => {
  const other = canopy(0, { terrarium: 'Second habitat' });
  f.store.setMonitoring(true);
  for (let minute = 0; minute <= 35; minute += 5) f.check(minute, 'ok', [canopy(0), other]);
  const [secondary, first] = f.store.snapshot().episodes;
  const muted = f.store.mute(first, 'Owner');
  expect(muted.mutes).toHaveLength(1);
  expect(muted.episodes.find(item => item.id === secondary.id).alertEligible).toBe(true);
  f.check(40, 'timeout');
  expect(f.check(45, 'timeout').episodes[0]).toMatchObject({ kind: 'hub', alertEligible: true });
});

test('validates shared actions, rejects impossible acknowledgement times, and reveals only fixed errors', () => {
  const real = openHub();
  for (const operation of ['review', 'mute', 'unmute']) {
    expectError(() => f.store[operation](null, 'Keeper'), 400, 'BUZZ_INVALID');
    expectError(() => f.store[operation](real, ''), 400, 'BUZZ_INVALID');
  }
  expectError(() => f.store.review({ id: real.id, revision: 0 }, 'Keeper'), 400, 'BUZZ_INVALID');
  expectError(() => f.store.review({ id: real.id }, 'Keeper'), 400, 'BUZZ_INVALID');
  expectError(() => f.store.mute({ id: 'missing' }, 'Owner'), 404, 'BUZZ_NOT_FOUND');
  f.setClock(NaN);
  expectError(() => f.store.review(real, 'Keeper'), 503, 'BUZZ_UNAVAILABLE');
  f.setClock(at(3));
  expectError(() => f.store.review(real, 'Keeper'), 503, 'BUZZ_UNAVAILABLE');
});

test('malformed state and unsafe paths close both reads and writes without overwriting prior evidence', () => {
  openHub();
  const valid = fs.readFileSync(f.file, 'utf8');
  const original = JSON.parse(valid);
  const invalid = [{ ...original, mutes: null }, { ...original, epoch: 0 }, false, null,
    { ...original, episodes: [{ ...original.episodes[0], reviewedAt: -1 }] },
    { ...original, episodes: [{ ...original.episodes[0], revision: 0 }] }];
  const wrongKey = { ...original, extra: 'unknown' };
  delete wrongKey.monitoring;
  invalid.push(wrongKey);
  for (const damaged of ['{', ...invalid.map(value => JSON.stringify(value))]) {
    fs.writeFileSync(f.file, damaged);
    expectError(() => f.store.snapshot(), 503, 'BUZZ_UNAVAILABLE');
    expectError(() => f.store.setMonitoring(false), 503, 'BUZZ_UNAVAILABLE');
    expect(fs.readFileSync(f.file, 'utf8')).toBe(damaged);
  }
  fs.writeFileSync(f.file, valid);
  fs.chmodSync(f.file, 0o644);
  expectError(() => f.store.snapshot(), 503, 'BUZZ_UNAVAILABLE');
  fs.unlinkSync(f.file);
  const outside = path.join(f.notesDir, 'elsewhere');
  fs.writeFileSync(outside, valid, { mode: 0o600 });
  fs.symlinkSync(outside, f.file);
  expectError(() => f.store.setMonitoring(false), 503, 'BUZZ_UNAVAILABLE');
  expect(fs.readFileSync(outside, 'utf8')).toBe(valid);
});

test('an atomic publication failure is visible, preserves the file and breaks pending miss continuity', () => {
  f.store.setMonitoring(true);
  f.check(0, 'ok', [canopy(0)]);
  f.check(5, 'timeout');
  const original = fs.readFileSync(f.file, 'utf8');
  const storage = Object.create(fs);
  storage.renameSync = () => { throw new Error('private location'); };
  const interrupted = f.openStore({ fs: storage });
  f.setClock(at(10));
  const timeout = { at: at(10), status: 'timeout', hub: 'hub-A' };
  expectError(() => interrupted.observe(timeout), 503, 'BUZZ_UNAVAILABLE');
  expect(fs.readFileSync(f.file, 'utf8')).toBe(original);
  expect(fs.readdirSync(path.dirname(f.file))).toEqual(['buzz-incidents.json', 'buzz-monitoring.json']);
  delete storage.renameSync;
  expect(interrupted.snapshot()).toMatchObject({ coverage: 'unknown', episodes: [], checkedAt: at(5) });
  expect(interrupted.observe(timeout).episodes).toEqual([]);
  expect(f.check(15, 'timeout').episodes[0].openedAt).toBe(at(15));
  interrupted.setMonitoring(false);
  storage.readSync = () => { throw new Error('private location'); };
  expectError(() => interrupted.snapshot(), 503, 'BUZZ_UNAVAILABLE');
  delete storage.readSync;
  expect(interrupted.snapshot().monitoring).toBe(false);
});

test('retains unreviewed recoveries and active items beyond the rolling 200 settled reviewed or muted episodes', () => {
  const first = openHub();
  f.check(15, 'ok', [canopy(15)]);
  const state = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  const unreviewed = state.episodes[0];
  for (let index = 1; index <= 205; index++) {
    state.episodes.push({ ...unreviewed, id: 'settled-' + index, recoveredAt: at(15) + index,
      historyOnly: index % 2 === 0, reviewedAt: index % 2 ? at(15) + index : null,
      reviewedBy: index % 2 ? 'Team' : null });
  }
  state.mutes.push({ rule: 'archived-rule', source: 'Old source', at: at(15), actor: 'Owner' });
  fs.writeFileSync(f.file, JSON.stringify(state));
  // The rule may outlast the oldest history window and remains removable.
  const trimmed = f.store.unmute({ rule: 'archived-rule' }, 'Owner');
  expect(trimmed.mutes).toEqual([]);
  expect(trimmed.episodes).toHaveLength(201);
  expect(trimmed.episodes.at(-1)).toMatchObject({ id: first.id, reviewedAt: null, historyOnly: false });
  expect(trimmed.episodes.map(episode => episode.id)).not.toContain('settled-5');
  expect(trimmed.episodes[0].id).toBe('settled-205');
  f.check(20, 'timeout');
  const active = f.check(25, 'timeout').episodes;
  expect(active).toHaveLength(202);
  expect(active[0].recoveredAt).toBeNull();
});

test('repeated mute edits keep the latest eight rule actions and all original evidence', () => {
  const first = openHub();
  for (let index = 0; index < 12; index++) {
    f.store.mute(first, 'Owner');
    f.store.unmute(first, 'Owner');
  }
  const [current] = f.store.snapshot().episodes;
  expect(current.events).toHaveLength(11);
  expect(current.events.slice(0, 3)).toEqual(first.events);
  expect(current.alertEligible).toBe(false);
});
