'use strict';

const { at, canopy, buzzFixture } = require('./helpers/buzz-store');

let f;
beforeEach(() => { f = buzzFixture(); f.store.setMonitoring(true); });
afterEach(() => f.close());

const floor = minute => canopy(minute, { terrarium: 'Cloud Room', label: 'Floor', identity: 'floor-series' });

test('one fleet hub outage survives a complete browser-closed outage and recovery', () => {
  const baseline = f.check(0, 'ok', [canopy(0), floor(0)]);
  expect(baseline.coverage).toBe('available');
  expect(f.check(5, 'timeout').episodes).toEqual([]);
  expect(f.check(5, 'timeout').checkedAt).toBe(at(5));
  expect(f.check(7, 'timeout').episodes).toEqual([]);
  const [episode] = f.check(10, 'timeout').episodes;
  expect(episode).toMatchObject({ kind: 'hub', source: 'Sensor hub', openedAt: at(10),
    recoveredAt: null, reviewedAt: null, alertEligible: true, grouped: false, historyOnly: false,
    affected: [{ terrarium: 'Fern House', label: 'Canopy' }, { terrarium: 'Cloud Room', label: 'Floor' }] });
  expect(episode.events.map(event => event.at)).toEqual([at(0), at(5), at(10)]);
  expect(f.check(15, 'timeout').episodes).toEqual([episode]);
  const unknown = f.check(20, 'unknown');
  expect(unknown.coverage).toBe('unknown');
  expect(unknown.episodes[0].recoveredAt).toBeNull();
  f.check(25, 'ok', [canopy(25), floor(25)]);
  const [recovered] = f.openStore().snapshot().episodes;
  expect(recovered).toMatchObject({ id: episode.id, recoveredAt: at(25), reviewedAt: null,
    revision: 2, historyOnly: false, alertEligible: false });
  f.check(30, 'timeout');
  const recurrence = f.check(35, 'timeout');
  expect(recurrence.episodes).toHaveLength(2);
  expect(recurrence.episodes[0]).toMatchObject({ rule: episode.rule, revision: 1, recoveredAt: null });
  expect(recurrence.episodes[0].id).not.toBe(episode.id);
});

test('a hub and its assignments must be verified, and only that hub can recover its episode', () => {
  expect(f.check(0, 'timeout').coverage).toBe('unknown');
  expect(f.check(5, 'timeout').episodes).toEqual([]);
  expect(f.check(10, 'ok').coverage).toBe('unconfigured');
  expect(f.check(15, 'timeout').episodes).toEqual([]);
  f.check(20, 'ok', [canopy(20)]);
  expect(f.store.hubFor('endpoint-A')).toBe('hub-A');
  expect(f.store.hubFor('elsewhere')).toBeNull();
  expect(f.store.hubFor(null)).toBeNull();
  f.check(25, 'timeout', [], { hub: 'unverified' });
  f.check(30, 'timeout');
  const [hub] = f.check(35, 'timeout').episodes;
  const changed = f.check(40, 'ok', [canopy(40)], { hub: 'hub-B', endpoint: 'endpoint-B' });
  expect(changed.episodes[0]).toMatchObject({ id: hub.id, retiredAt: at(40), recoveredAt: null, historyOnly: true });
  expect(f.store.hubFor('endpoint-A')).toBeNull();
  expect(f.openStore().hubFor('endpoint-B')).toBe('hub-B');
  expect(JSON.stringify(changed)).not.toMatch(/hub-[AB]|endpoint-[AB]|canopy-series/);
});

test('probe persistence needs more than 30 minutes, then recovery needs a newer fresh reading of that same probe', () => {
  for (let minute = 0; minute <= 30; minute += 5) {
    expect(f.check(minute, 'ok', [canopy(0), floor(minute)]).episodes).toEqual([]);
  }
  const [probe] = f.check(35, 'ok', [canopy(0), floor(35)]).episodes;
  expect(probe).toMatchObject({ source: 'Fern House / Canopy', kind: 'probe', openedAt: at(35),
    affected: [{ terrarium: 'Fern House', label: 'Canopy' }] });
  expect(probe.events.map(event => event.at)).toEqual([at(0), at(5), at(35)]);
  // A newer backfilled sample still predates the opening. A reading from another enclosure
  // and an implausibly future or missing timestamp likewise cannot settle this episode.
  for (const [minute, reading] of [[40, 30], [45, 30], [50, 3], [55, 56], [60, null], [65, 32]]) {
    expect(f.check(minute, 'ok', [canopy(reading), floor(minute)]).episodes[0].recoveredAt).toBeNull();
  }
  const result = f.check(70, 'ok', [canopy(69), floor(70)]);
  expect(result.episodes[0]).toMatchObject({ id: probe.id, recoveredAt: at(70), reviewedAt: null });
  expect(result.waiting).toEqual([]);
});

test('a continuing probe outage groups under its hub and is assessed on its own evidence on return', () => {
  for (let minute = 0; minute <= 35; minute += 5) f.check(minute, 'ok', [canopy(0), floor(minute)]);
  f.check(40, 'timeout');
  const outage = f.check(45, 'timeout');
  expect(outage.episodes.map(item => [item.kind, item.grouped])).toEqual([['hub', false], ['probe', true]]);
  expect(outage.episodes[1].alertEligible).toBe(false);
  const contact = f.check(50, 'ok', [canopy(0), floor(50)]);
  expect(contact.episodes[0].recoveredAt).toBe(at(50));
  expect(contact.episodes[1]).toMatchObject({ grouped: false, recoveredAt: null, openedAt: at(35) });
});

test('clock rollback and advancing stale samples cannot open a probe incident; later stalling has its own observed window', () => {
  f.check(0, 'ok', [canopy(0)]);
  for (let minute = 5; minute <= 100; minute += 5) {
    expect(f.check(minute, 'ok', [canopy(minute - 65)])).toMatchObject({ coverage: 'partial', episodes: [] });
  }
  // Last progress was observed at 100. It carried an old sample timestamp of 35.
  for (let minute = 105; minute <= 135; minute += 5) {
    expect(f.check(minute, 'ok', [canopy(35)]).episodes).toEqual([]);
  }
  const [episode] = f.check(140, 'ok', [canopy(35)]).episodes;
  expect(episode.events.map(event => event.at)).toEqual([at(35), at(105), at(140)]);
});

test('a fresh early reply identifies a replacement or recovery immediately, while duplicate misses remain coalesced', () => {
  f.check(0, 'ok', [canopy(0)]);
  f.store.interrupt();
  const replacement = { hub: 'hub-B' };
  f.check(1, 'ok', [floor(1)], replacement);
  expect(f.openStore().hubFor('endpoint-A')).toBe('hub-B');
  f.check(6, 'timeout', [], replacement);
  expect(f.check(7, 'timeout', [], replacement).episodes).toEqual([]);
  const [outage] = f.check(11, 'timeout', [], replacement).episodes;
  expect(outage.affected).toEqual([{ terrarium: 'Cloud Room', label: 'Floor' }]);
  expect(outage.events.map(event => event.at)).toEqual([at(1), at(6), at(11)]);
  expect(f.check(12, 'ok', [floor(12)], replacement).episodes[0]).toMatchObject({ id: outage.id, recoveredAt: at(12) });
});

test('a replacement first sampled just before discovery starts its observed wait at discovery', () => {
  f.check(0, 'ok', [canopy(0)]);
  const replacement = canopy(4, { identity: 'replacement-series', sequence: 5 });
  const discovered = f.check(5, 'ok', [replacement]);
  expect(discovered).toMatchObject({ waiting: [], coverage: 'available', episodes: [] });
  for (let minute = 10; minute <= 35; minute += 5) {
    expect(f.check(minute, 'ok', [replacement]).episodes).toEqual([]);
  }
  const [opened] = f.check(40, 'ok', [replacement]).episodes;
  expect(opened.events.map(event => event.at)).toEqual([at(4), at(10), at(40)]);
});

test('a process interruption or missed check resets a pending timeout without manufacturing checks', () => {
  f.check(0, 'ok', [canopy(0)]);
  f.check(5, 'timeout');
  const restarted = f.openStore();
  const before = restarted.snapshot();
  const gap = restarted.interrupt();
  expect(gap).toMatchObject({ checkedAt: at(5), coverage: 'unknown', monitoring: true, everStarted: true });
  expect(gap.epoch).not.toBe(before.epoch);
  expect(restarted.interrupt()).toEqual(gap);
  expect(f.check(10, 'timeout').episodes).toEqual([]);
  expect(f.check(60, 'timeout').episodes).toEqual([]);
  const opened = f.check(65, 'timeout').episodes[0];
  expect(opened.events.map(event => event.at)).toEqual([at(0), at(60), at(65)]);
  restarted.interrupt();
  expect(f.check(70, 'timeout').episodes[0].id).toBe(opened.id);
  expect(f.check(75, 'ok', [canopy(75)]).episodes[0].recoveredAt).toBe(at(75));
});

test('an unverified reply clears endpoint attribution until the same hub verifies its identity again', () => {
  f.check(0, 'ok', [canopy(0)]);
  f.store.interrupt();
  expect(f.store.hubFor('endpoint-A')).toBe('hub-A');
  // A restart can poll again inside the coalescing interval. This unknown reply still
  // disproves continued verification of that endpoint even though it cannot count as a check.
  f.check(1, 'unknown');
  expect(f.openStore().hubFor('endpoint-A')).toBeNull();
  f.check(5, 'timeout');
  expect(f.check(10, 'timeout').episodes).toEqual([]);
  f.check(15, 'ok', [canopy(15)]);
  expect(f.store.hubFor('endpoint-A')).toBe('hub-A');
  f.check(20, 'timeout');
  const [outage] = f.check(25, 'timeout').episodes;
  f.check(30, 'unknown');
  expect(f.store.hubFor('endpoint-A')).toBeNull();
  const [recovered] = f.check(35, 'ok', [canopy(35)]).episodes;
  expect(recovered).toMatchObject({ id: outage.id, rule: outage.rule, recoveredAt: at(35) });
});

test('a stale sample left across a monitoring gap cannot open a new outage on return', () => {
  f.check(0, 'ok', [canopy(0)]);
  f.check(5, 'ok', [canopy(0)]);
  f.store.setMonitoring(false);
  expect(f.check(150, 'ok', [canopy(0)]).checkedAt).toBe(at(5));
  f.store.setMonitoring(true);
  for (let minute = 155; minute <= 185; minute += 5) {
    expect(f.check(minute, 'ok', [canopy(0)]).episodes).toEqual([]);
  }
  const [episode] = f.check(190, 'ok', [canopy(0)]).episodes;
  expect(episode.events.map(event => event.at)).toEqual([at(0), at(155), at(190)]);
});

test('new assignments wait for a trustworthy baseline and ambiguous or incomplete inventories keep old evidence', () => {
  const initial = f.check(0, 'ok', [canopy(-45), floor(0)]);
  expect(initial).toMatchObject({ coverage: 'partial', episodes: [], waiting: [{ terrarium: 'Fern House', label: 'Canopy' }] });
  for (let minute = 5; minute <= 35; minute += 5) f.check(minute, 'ok', [canopy(null), floor(minute)]);
  expect(f.store.snapshot().episodes).toEqual([]);
  f.check(40, 'ok', [canopy(40), floor(40)]);
  expect(f.check(45, 'ok', [canopy(40)], { partial: true }).waiting).toEqual([{ terrarium: 'Cloud Room', label: 'Floor' }]);
  const ambiguous = f.check(50, 'ok', [floor(50), canopy(40), canopy(50, { identity: 'other' }), null,
    canopy(50, { label: '' }), canopy(50, { identity: '' })]);
  expect(ambiguous.coverage).toBe('partial');
  expect(ambiguous.waiting).toEqual([{ terrarium: 'Fern House', label: 'Canopy' }]);
  expect(f.check(55, 'ok', [floor(55)]).coverage).toBe('available');
  f.check(60, 'ok');
  expect(f.store.snapshot()).toMatchObject({ coverage: 'unconfigured', waiting: [] });
});

test('reassignment retires old episodes, preserves the old mute, and establishes independent eligibility', () => {
  for (let minute = 0; minute <= 35; minute += 5) f.check(minute, 'ok', [canopy(0)]);
  const [original] = f.store.snapshot().episodes;
  f.store.mute({ id: original.id }, 'Owner');
  const replacement = minute => canopy(minute, { identity: 'replacement-series' });
  const changed = f.check(40, 'ok', [replacement(35)]);
  expect(changed).toMatchObject({ coverage: 'available', waiting: [] });
  expect(changed.episodes[0]).toMatchObject({ id: original.id, retiredAt: at(40), historyOnly: true, recoveredAt: null });
  for (let minute = 45; minute <= 80; minute += 5) f.check(minute, 'ok', [replacement(45)]);
  const [next] = f.store.snapshot().episodes;
  expect(next).toMatchObject({ alertEligible: true, openedAt: at(80) });
  expect(next.rule).not.toBe(original.rule);
  const removed = f.check(85, 'ok');
  expect(removed.episodes[0]).toMatchObject({ retiredAt: at(85), recoveredAt: null, revision: 2 });
  expect(f.store.unmute({ rule: original.rule }, 'Owner').mutes).toEqual([]);
});

test('unconfigured, application errors, invalid clocks and duplicate responses cannot synthesize a reachability incident', () => {
  expect(f.check(0, 'unconfigured').coverage).toBe('unconfigured');
  expect(f.check(5, 'ok', null).coverage).toBe('unknown');
  expect(f.check(10, 'ok', [canopy(10)], { hub: '' }).episodes).toEqual([]);
  f.check(15, 'ok', [canopy(15)], { endpoint: null });
  expect(f.store.hubFor('endpoint-A')).toBeNull();
  f.check(20, 'timeout');
  for (const observation of [null, { at: at(19) }, { at: at(21) }, { at: -1 }]) {
    expect(f.store.observe(observation)).toMatchObject({ checkedAt: at(20), coverage: 'unknown', episodes: [] });
  }
  f.setClock(NaN);
  expect(f.store.observe({ at: at(25) }).checkedAt).toBe(at(20));
  expect(f.check(25, 'timeout').episodes).toEqual([]);
  f.check(30, 'timeout');
  const retired = f.check(35, 'unconfigured');
  expect(retired.episodes[0]).toMatchObject({ recoveredAt: null, retiredAt: at(35), historyOnly: true });
  expect(f.store.hubFor('endpoint-A')).toBeNull();
});
