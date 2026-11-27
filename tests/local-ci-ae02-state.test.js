'use strict';

const fs = require('fs');
const path = require('path');
const { fixture } = require('./helpers/local-ci-ae02-state-fixture');
const { acquireHeavyRunLease } = require('../scripts/local-ci/resource-readiness');
const { createAdmissionStore } = require('../scripts/local-ci/ae02/store');

const a = 'a'.repeat(32), b = 'b'.repeat(32);
let f;
beforeEach(() => { f = fixture(); });
afterEach(() => f.cleanup());

test('read-only status does not create storage; FIFO and durable cancellation', () => {
  expect(f.store.status()).toEqual({ version: 1, capacity: 1, requests: [] });
  expect(fs.existsSync(f.store.directory)).toBe(false);
  f.store.reserve(a);
  expect(() => f.store.reserve(b)).toThrow(expect.objectContaining({ code: 'SUBMISSION_UNRESOLVED' }));
  f.store.confirm(a);
  f.store.reserve(b);
  f.store.confirm(b);
  expect(f.store.status().requests.map(r => r.position)).toEqual([1, 2]);
  f.store.cancel(a);
  f.store.confirm(a);
  expect(f.store.status(a).requests[0]).toMatchObject({ phase: 'cancelled', dequeue: 'pending' });
  f.store.noteDequeue(a, true);
  expect(f.store.status(a).requests[0].dequeue).toBe('confirmed');
});

test('native proof and release are required for start and finish', () => {
  f.store.reserve(a); f.store.confirm(a);
  expect(() => f.store.start(a, {})).toThrow(expect.objectContaining({ code: 'ADMISSION_INVALID' }));
  const release = acquireHeavyRunLease({ leasePath: f.leasePath, processObserver: () => ({ status: 'clear' }) });
  const claim = f.store.start(a, release.admission);
  expect(f.store.cancel(a).requests[0].phase).toBe('running');
  expect(() => f.store.finish(claim, 'completed')).toThrow(expect.objectContaining({ code: 'RELEASE_UNCONFIRMED' }));
  release();
  expect(f.store.finish(claim, 'completed').requests[0].phase).toBe('completed');
});

test('cancel before start cannot be resurrected by a lease holder', () => {
  f.store.reserve(a); f.store.confirm(a); f.store.cancel(a);
  const release = acquireHeavyRunLease({ leasePath: f.leasePath, processObserver: () => ({ status: 'clear' }) });
  expect(f.store.start(a, release.admission)).toBeNull();
  expect(f.store.status(a).requests[0].phase).toBe('cancelled');
  release();
  expect(() => f.store.cancel(b)).toThrow(expect.objectContaining({ code: 'REQUEST_NOT_FOUND' }));
});

test('expiry and reboot fail closed; corrupted file is rejected', () => {
  f.store.reserve(a); f.store.confirm(a);
  f.advance(7200000);
  expect(f.store.expire(a).requests[0].phase).toBe('expired');
  f.reboot();
  expect(() => f.store.status()).toThrow(expect.objectContaining({ code: 'CLOCK_CHANGED' }));
  fs.writeFileSync(path.join(f.store.directory, 'state.json'), '{}');
  expect(() => f.store.status()).toThrow(expect.objectContaining({ code: 'STATE_INVALID' }));
});

test('a later queued request is refused without launching', () => {
  f.store.reserve(a); f.store.confirm(a); f.store.reserve(b); f.store.confirm(b);
  expect(f.store.start(b, {})).toBeNull();
  expect(f.store.status(b).requests[0]).toMatchObject({ phase: 'refused', reason: 'fifo' });
});

test('start expires an earlier queued deadline within its own transaction', () => {
  f.store.reserve(a); f.store.confirm(a);
  f.advance(3600000);
  f.store.reserve(b); f.store.confirm(b);
  f.advance(3600000);
  const release = acquireHeavyRunLease({ leasePath: f.leasePath, processObserver: () => ({ status: 'clear' }) });
  const claim = f.store.start(b, release.admission);
  expect(claim).not.toBeNull();
  expect(f.store.status(a).requests[0].phase).toBe('expired');
  release();
  f.store.finish(claim, 'completed');
});

test.each(['refuse', 'start'])('expired ambiguous submission remains a FIFO blocker during %s', operation => {
  f.store.reserve(a); f.store.confirm(a);
  f.advance(3600000);
  f.store.reserve(b); f.store.confirm(b);
  const file = path.join(f.store.directory, 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.requests[0].phase = 'submitting';
  fs.writeFileSync(file, JSON.stringify(state));
  f.advance(3600000);
  const result = operation === 'start' ? f.store.start(b, {}) : f.store.refuseOutOfOrder(b);
  expect(result).toEqual(operation === 'start' ? null :
    expect.objectContaining({ requests: [expect.objectContaining({ phase: 'refused' })] }));
  expect(f.store.status(b).requests[0].phase).toBe('refused');
  expect(f.store.status(a).requests[0].phase).toBe('submitting');
});

test.each(['refuse', 'start'])('expired running predecessor remains a FIFO blocker during %s', operation => {
  f.store.reserve(a); f.store.confirm(a);
  const release = acquireHeavyRunLease({ leasePath: f.leasePath, processObserver: () => ({ status: 'clear' }) });
  const claim = f.store.start(a, release.admission);
  f.advance(3600000);
  f.store.reserve(b); f.store.confirm(b);
  f.advance(3600000);
  const result = operation === 'start' ? f.store.start(b, release.admission) : f.store.refuseOutOfOrder(b);
  expect(result).toEqual(operation === 'start' ? null :
    expect.objectContaining({ requests: [expect.objectContaining({ phase: 'refused' })] }));
  expect(f.store.status(b).requests[0].phase).toBe('refused');
  expect(f.store.status(a).requests[0].phase).toBe('running');
  release();
  f.store.finish(claim, 'completed');
});

test('profile-only directory is initialized only by reserve', () => {
  fs.mkdirSync(f.store.directory, { mode: 0o700 });
  fs.writeFileSync(path.join(f.store.directory, 'profile'), '{}', { mode: 0o600 });
  expect(f.store.status().requests).toEqual([]);
  expect(() => f.store.cancel(a)).toThrow(expect.objectContaining({ code: 'REQUEST_NOT_FOUND' }));
  expect(fs.existsSync(path.join(f.root, '.git', 'ae02-dagu-v1-anchor'))).toBe(false);
  expect(f.store.reserve(a).requests[0].phase).toBe('submitting');
});

test.each(['remove', 'replace', 'state'])('anchor detects %s in a fresh store instance', kind => {
  f.store.reserve(a);
  if (kind === 'state') fs.unlinkSync(path.join(f.store.directory, 'state.json'));
  else {
    fs.rmSync(f.store.directory, { recursive: true });
    if (kind === 'replace') fs.mkdirSync(f.store.directory, { mode: 0o700 });
  }
  const fresh = createAdmissionStore({ cwd: f.root, clock: f.clock });
  expect(() => fresh.status()).toThrow(expect.objectContaining({ code: 'STATE_INCOMPLETE' }));
  expect(() => fresh.reserve(b)).toThrow(expect.objectContaining({ code: 'STATE_INCOMPLETE' }));
});

test('anchor detects replacement even when original state is copied back', () => {
  f.store.reserve(a);
  const bytes = fs.readFileSync(path.join(f.store.directory, 'state.json'));
  fs.renameSync(f.store.directory, `${f.store.directory}-old`);
  fs.mkdirSync(f.store.directory, { mode: 0o700 });
  fs.writeFileSync(path.join(f.store.directory, 'state.json'), bytes, { mode: 0o600 });
  const fresh = createAdmissionStore({ cwd: f.root, clock: f.clock });
  expect(() => fresh.status()).toThrow(expect.objectContaining({ code: 'PATH_CHANGED' }));
});

test('missing or corrupt anchor blocks a fresh store', () => {
  f.store.reserve(a);
  const binding = path.join(f.root, '.git', 'ae02-dagu-v1-anchor', 'binding.json');
  fs.writeFileSync(binding, '{}');
  expect(() => createAdmissionStore({ cwd: f.root, clock: f.clock }).status())
    .toThrow(expect.objectContaining({ code: 'STATE_INVALID' }));
  fs.rmSync(path.dirname(binding), { recursive: true });
  expect(() => createAdmissionStore({ cwd: f.root, clock: f.clock }).status())
    .toThrow(expect.objectContaining({ code: 'STATE_INCOMPLETE' }));
});

test('linked worktree shares sequence, ambiguous submissions, cancellation, and running guard', () => {
  const other = f.linkedStore();
  f.store.reserve(a);
  expect(() => other.reserve(b)).toThrow(expect.objectContaining({ code: 'SUBMISSION_UNRESOLVED' }));
  f.store.confirm(a);
  other.reserve(b); other.confirm(b);
  expect(other.status().requests.map(r => r.sequence)).toEqual([1, 2]);
  f.store.cancel(a);
  expect(other.status(b).requests[0].position).toBe(1);
  const release = acquireHeavyRunLease({ leasePath: f.leasePath, processObserver: () => ({ status: 'clear' }) });
  const claim = other.start(b, release.admission);
  expect(f.store.cancel(b).requests[0].phase).toBe('running');
  const c = 'c'.repeat(32);
  f.store.reserve(c); f.store.confirm(c);
  expect(f.store.start(c, release.admission)).toBeNull();
  expect(f.store.status(c).requests[0].phase).toBe('refused');
  release();
  expect(other.finish(claim, 'completed').requests[0].phase).toBe('completed');
});
