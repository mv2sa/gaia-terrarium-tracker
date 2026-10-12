'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');

const roots = [];
afterAll(() => roots.forEach(root => fs.rmSync(root, { recursive: true, force: true })));
function root() { const value = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-reserve-')); roots.push(value); return value; }
const event = (id = 1, extra = {}) => ({ event_id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
  timestamp: '2026-01-01T00:00:00.000Z', transition: 'owner_promoted',
  actor_label: 'Actor', subject_label: 'Subject', ...extra });
const reservationPath = notes => path.join(notes, 'keeper-continuity', 'reservations.json');

test('reserve, publish, cancel, and reconcile are exact and idempotent', async () => {
  const notes = root(); const service = createKeeperContinuityService({ notesDir: notes }); const first = event();
  await service.reserveEvent(first); await service.reserveEvent(first);
  await expect(service.reserveEvent({ ...first, actor_label: 'Other' })).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
  await service.publishReservedEvent(first); await service.publishReservedEvent(first);
  expect((await service.snapshot()).events).toEqual([first]);
  await service.cancelReservation(event(2));
  await service.reserveEvent(event(2));
  await expect(service.cancelReservation({ ...event(2), subject_label: 'Other' })).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
  await service.cancelReservation(event(2));
  await service.reserveEvent(event(3)); await service.reserveEvent(event(4));
  expect(await service.reconcileReservations([event(3)])).toEqual([event(3)]);
  expect(await service.reconcileReservations()).toEqual([]);
});

test('service creates a missing nested notes path without following symlinks', async () => {
  const base = root(); const notes = path.join(base, 'missing', 'nested');
  const service = createKeeperContinuityService({ notesDir: notes });
  await expect(service.reserveEvent(event())).resolves.toEqual(event());
});

test('safe-path traversal accepts existing ordinary ancestors', async () => {
  const base = root(); const existing = path.join(base, 'existing'); fs.mkdirSync(existing);
  const notes = path.join(existing, 'notes'); fs.mkdirSync(notes);
  await expect(createKeeperContinuityService({ notesDir: notes }).reserveEvent(event())).resolves.toEqual(event());
});

test('publication crash replays exactly once and removes the stale reservation', async () => {
  const notes = root(); let crash = true;
  const crashing = createKeeperContinuityService({ notesDir: notes, crashInjector: point => {
    if (crash && point === 'after_continuity_authority_write') { crash = false; throw new Error('crash'); }
  } });
  await crashing.reserveEvent(event());
  await expect(crashing.publishReservedEvent(event())).rejects.toThrow('crash');
  expect((await crashing.snapshot()).events).toEqual([event()]);
  const recovered = createKeeperContinuityService({ notesDir: notes });
  await recovered.publishReservedEvent(event());
  expect((await recovered.snapshot()).events).toEqual([event()]);
  expect(JSON.parse(fs.readFileSync(reservationPath(notes), 'utf8')).reservations).toEqual([]);
});

test('generic and boundary merges respect reservations and persist boundary before write', async () => {
  const notes = root(); const service = createKeeperContinuityService({ notesDir: notes });
  await service.reserveEvent(event());
  await expect(service.applyMerge([event()])).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
  await expect(service.applyMergeAtBoundary([event()], async () => {})).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
  await service.cancelReservation(event());
  const calls = [];
  expect(await service.applyMergeAtBoundary([event()], async () => { calls.push('boundary');
    expect(fs.existsSync(path.join(notes, 'keeper-continuity', 'events.json'))).toBe(false); }))
    .toEqual({ added: 1, noOps: 0 });
  expect(calls).toEqual(['boundary']);
  expect(await service.applyMergeAtBoundary([event()], async () => { throw new Error('unused'); }))
    .toEqual({ added: 0, noOps: 1 });
  await expect(service.applyMergeAtBoundary('bad', null)).rejects.toThrow('boundary callback');
});

test('reservation sidecar rejects malformed, duplicate, invalid UTF-8, and symlinked state', async () => {
  for (const value of [null, [], { format: 'bad', version: 1, reservations: [] },
    { format: 'terrarium-tracker-keeper-continuity-reservations', version: 1, reservations: [event(), event()] }]) {
    const notes = root(); fs.mkdirSync(path.dirname(reservationPath(notes)), { recursive: true });
    fs.writeFileSync(reservationPath(notes), JSON.stringify(value));
    await expect(createKeeperContinuityService({ notesDir: notes }).reserveEvent(event(2))).rejects.toBeTruthy();
  }
  const invalid = root(); fs.mkdirSync(path.dirname(reservationPath(invalid)), { recursive: true });
  fs.writeFileSync(reservationPath(invalid), Buffer.from([0xff]));
  await expect(createKeeperContinuityService({ notesDir: invalid }).reserveEvent(event())).rejects.toThrow('UTF-8');
  const linked = root(); const target = path.join(linked, 'target.json');
  fs.mkdirSync(path.dirname(reservationPath(linked)), { recursive: true }); fs.writeFileSync(target, '{}');
  fs.symlinkSync(target, reservationPath(linked));
  await expect(createKeeperContinuityService({ notesDir: linked }).reserveEvent(event())).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_SYMLINK' });
});

test('parent authority symlinks cannot escape notes or write auth', async () => {
  for (const targetName of ['outside', 'auth']) {
    const notes = root(); const target = path.join(notes, targetName); fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(notes, 'keeper-continuity'));
    await expect(createKeeperContinuityService({ notesDir: notes }).reserveEvent(event()))
      .rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_SYMLINK' });
    expect(fs.readdirSync(target)).toEqual([]);
  }
});

test('a symlinked notes ancestor is rejected before lock acquisition', async () => {
  const base = root(); const actual = path.join(base, 'actual'); fs.mkdirSync(actual);
  const linked = path.join(base, 'linked'); fs.symlinkSync(actual, linked);
  await expect(createKeeperContinuityService({ notesDir: linked }).reserveEvent(event()))
    .rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_SYMLINK' });
  expect(fs.readdirSync(actual)).toEqual([]);
});

test('reconciliation rejects conflicting owners or published content', async () => {
  const notes = root(); const service = createKeeperContinuityService({ notesDir: notes });
  await service.reserveEvent(event());
  await expect(service.reconcileReservations([{ ...event(), actor_label: 'Other' }]))
    .rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
  await service.cancelReservation(event()); await service.applyMerge([event()]);
  fs.mkdirSync(path.dirname(reservationPath(notes)), { recursive: true });
  fs.writeFileSync(reservationPath(notes), JSON.stringify({ format: 'terrarium-tracker-keeper-continuity-reservations',
    version: 1, reservations: [{ ...event(), actor_label: 'Other' }] }));
  await expect(service.reconcileReservations({})).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
});

test('reserve and publish reject conflicting published or missing reservations', async () => {
  const notes = root(); const service = createKeeperContinuityService({ notesDir: notes });
  await service.applyMerge([event()]);
  await expect(service.reserveEvent({ ...event(), subject_label: 'Other' }))
    .rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
  await expect(service.publishReservedEvent(event(2))).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
  await service.reserveEvent(event(2));
  await expect(service.publishReservedEvent({ ...event(2), actor_label: 'Other' }))
    .rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
  await service.cancelReservation(event(2)); await service.applyMerge([event(2)]);
  await expect(service.reserveEvent(event(2))).resolves.toEqual(event(2));
  await expect(service.publishReservedEvent(event(2))).resolves.toEqual(event(2));
  await expect(service.publishReservedEvent({ ...event(2), actor_label: 'Other' }))
    .rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
});

test('boundary failure writes no authority and reserved capacity rejects competing additions', async () => {
  const notes = root(); const service = createKeeperContinuityService({ notesDir: notes });
  await expect(service.applyMergeAtBoundary([event()], async () => { throw new Error('checkpoint disk'); }))
    .rejects.toThrow('checkpoint disk');
  expect((await service.snapshot()).events).toEqual([]);
  await service.reserveEvent(event());
  const reservations = JSON.parse(fs.readFileSync(reservationPath(notes), 'utf8'));
  reservations.reservations = Array.from({ length: 10000 }, (_unused, index) => event(index + 1));
  fs.writeFileSync(reservationPath(notes), JSON.stringify(reservations));
  await expect(service.applyMergeAtBoundary([event(10001)], async () => {}))
    .rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CAP_EXCEEDED' });
  await expect(service.reserveEvent(event(10001))).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CAP_EXCEEDED' });
});

test('authority lstat failures propagate through reservation APIs', async () => {
  const notes = root(); const fsImpl = { ...fs, lstatSync(file) {
    if (String(file).endsWith('events.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return fs.lstatSync(file);
  } };
  await expect(createKeeperContinuityService({ notesDir: notes, fs: fsImpl }).reserveEvent(event()))
    .rejects.toMatchObject({ code: 'EACCES' });
});

test('reservation read failures propagate and object ownership reconciliation retains exact events', async () => {
  const notes = root(); const service = createKeeperContinuityService({ notesDir: notes });
  await service.reserveEvent(event());
  expect(await service.reconcileReservations({ one: event() })).toEqual([event()]);
  const fsImpl = { ...fs, readFileSync(file, ...args) {
    if (String(file).endsWith('reservations.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return fs.readFileSync(file, ...args);
  } };
  await expect(createKeeperContinuityService({ notesDir: notes, fs: fsImpl }).reserveEvent(event(2)))
    .rejects.toMatchObject({ code: 'EACCES' });
});

test('reservation lstat failures and existing safe path components are handled exactly', async () => {
  const notes = root(); fs.mkdirSync(path.join(notes, 'keeper-continuity'));
  await expect(createKeeperContinuityService({ notesDir: notes }).reserveEvent(event())).resolves.toEqual(event());
  const fsImpl = { ...fs, lstatSync(file) {
    if (String(file).endsWith('reservations.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return fs.lstatSync(file);
  } };
  await expect(createKeeperContinuityService({ notesDir: notes, fs: fsImpl }).reserveEvent(event(2)))
    .rejects.toMatchObject({ code: 'EACCES' });
});

test('generic merge counts unrelated reservations toward effective capacity', async () => {
  const notes = root(); const service = createKeeperContinuityService({ notesDir: notes });
  const reservations = { format: 'terrarium-tracker-keeper-continuity-reservations', version: 1,
    reservations: Array.from({ length: 10000 }, (_unused, index) => event(index + 1)) };
  fs.mkdirSync(path.dirname(reservationPath(notes)), { recursive: true });
  fs.writeFileSync(reservationPath(notes), JSON.stringify(reservations));
  await expect(service.applyMerge([event(10001)])).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CAP_EXCEEDED' });
});
