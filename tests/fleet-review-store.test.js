'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createFleetReviewStore, RETENTION_MS, STATE_FILENAME } = require('../lib/fleet-review-store');

let dir, store;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-review-'));
  fs.chmodSync(dir, 0o700);
  store = createFleetReviewStore({ fs, path, crypto, notesDir: dir, now: () => 10 });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
test('occurrence CAS rejects stale and inactive reviews without writing', () => {
  const review = { issueKey: 'a', evidenceFingerprint: 'x', actor: 'keeper', snapshot: {}, occurrenceGeneration: 1, requireActiveOccurrence: true };
  expect(() => store.recordReview(review)).toThrow(expect.objectContaining({ code: 'FLEET_REVIEW_CONFLICT', status: 409 }));
  store.reconcileConditions({ a: 'active' });
  store.recordReview(review);
  store.reconcileConditions({ a: 'resolved' });
  const filename = path.join(dir, 'auth', STATE_FILENAME);
  let before = fs.readFileSync(filename, 'utf8');
  expect(() => store.recordReview(review)).toThrow(expect.objectContaining({ code: 'FLEET_REVIEW_CONFLICT', status: 409 }));
  expect(fs.readFileSync(filename, 'utf8')).toBe(before);
  store.reconcileConditions({ a: 'active' });
  before = fs.readFileSync(filename, 'utf8');
  expect(() => store.recordReview(review)).toThrow(expect.objectContaining({ code: 'FLEET_REVIEW_CONFLICT', status: 409 }));
  expect(fs.readFileSync(filename, 'utf8')).toBe(before);
  expect(store.recordReview({ ...review, occurrenceGeneration: 2 }).occurrence_generation).toBe(2);
});
test('pruned inactive occurrence recreated from cleared review advances generation cleanly', () => {
  const filename = path.join(dir, 'auth', STATE_FILENAME);
  store.reconcileConditions({ a: 'active' }, { at: 1 });
  store.recordReview({ issueKey: 'a', evidenceFingerprint: 'x', actor: 'keeper', snapshot: {}, occurrenceGeneration: 1, requireActiveOccurrence: true, at: 2 });
  store.reconcileConditions({ a: 'resolved' }, { at: 3 });
  const state = JSON.parse(fs.readFileSync(filename, 'utf8'));
  for (let i = 0; i < 1005; i++) {
    state.occurrences[`active-${i}`] = { active: true, generation: 1, updated_at: 100 + i, terrarium_id: 't', domain: 'climate' };
  }
  fs.writeFileSync(filename, JSON.stringify(state));
  store.reconcileConditions({ 'active-0': 'active' }, { at: 200 });
  expect(store.readState().occurrences.a).toBeUndefined();
  expect(store.readState().entries.a.cleared_at).toBe(3);
  store.reconcileConditions({ a: 'active' }, { at: 300 });
  expect(store.readState().occurrences.a).toMatchObject({ active: true, generation: 2 });
  expect(store.recordReview({
    issueKey: 'a', evidenceFingerprint: 'y', actor: 'keeper', snapshot: {},
    occurrenceGeneration: 2, requireActiveOccurrence: true, at: 301
  }).occurrence_generation).toBe(2);
});
test('repeated recurrence after unreviewed occurrence eviction never reuses a pruned generation', () => {
  const filename = path.join(dir, 'auth', STATE_FILENAME);
  store.reconcileConditions({ a: 'active' }, { at: 1 });
  store.recordReview({ issueKey: 'a', evidenceFingerprint: 'x', actor: 'keeper', snapshot: {}, occurrenceGeneration: 1, requireActiveOccurrence: true, at: 2 });
  store.reconcileConditions({ a: 'resolved' }, { at: 3 });
  store.reconcileConditions({ a: 'active' }, { at: 4 });
  expect(store.readState().occurrences.a).toMatchObject({ active: true, generation: 2 });
  store.reconcileConditions({ a: 'resolved' }, { at: 5 });
  const state = JSON.parse(fs.readFileSync(filename, 'utf8'));
  for (let i = 0; i < 1005; i++) {
    state.occurrences[`active-${i}`] = { active: true, generation: 1, updated_at: 100 + i, terrarium_id: 't', domain: 'climate' };
  }
  fs.writeFileSync(filename, JSON.stringify(state));
  store.reconcileConditions({ 'active-0': 'active' }, { at: 200 });
  expect(store.readState().occurrences.a).toBeUndefined();
  expect(store.readState().generation_floor).toBe(2);
  store.reconcileConditions({ a: 'active' }, { at: 300 });
  expect(store.readState().occurrences.a).toMatchObject({ active: true, generation: 3 });
  expect(() => store.recordReview({
    issueKey: 'a', evidenceFingerprint: 'stale-gen2', actor: 'keeper', snapshot: {},
    occurrenceGeneration: 2, requireActiveOccurrence: true, at: 301
  })).toThrow(expect.objectContaining({ code: 'FLEET_REVIEW_CONFLICT', status: 409 }));
  expect(store.recordReview({
    issueKey: 'a', evidenceFingerprint: 'fresh-gen3', actor: 'keeper', snapshot: {},
    occurrenceGeneration: 3, requireActiveOccurrence: true, at: 302
  }).occurrence_generation).toBe(3);
  const corrupt = JSON.parse(fs.readFileSync(filename, 'utf8'));
  corrupt.generation_floor = -1;
  fs.writeFileSync(filename, JSON.stringify(corrupt));
  expect(() => store.readState()).toThrow(expect.objectContaining({ code: 'FLEET_REVIEW_UNAVAILABLE' }));
});
test('atomic private state and reconciliation', () => {
  expect(store.readState()).toEqual({ version: 1, entries: {}, occurrences: {} });
  store.recordReview({ issueKey: 'a', evidenceFingerprint: 'abc', actor: 'keeper', snapshot: {} });
  expect(fs.statSync(path.join(dir, 'auth', STATE_FILENAME)).mode & 0o777).toBe(0o600);
  store.reconcileActiveKeys(new Set(), 20);
  expect(store.readState().entries.a.cleared_at).toBe(20);
  store.reconcileActiveKeys(new Set(), 21 + RETENTION_MS);
  expect(store.readState().entries).toEqual({});
});
test('corrupt state fails closed', () => {
  store.recordReview({ issueKey: 'a', evidenceFingerprint: 'abc', actor: 'keeper', snapshot: {} });
  fs.writeFileSync(path.join(dir, 'auth', STATE_FILENAME), '{');
  expect(() => store.readState()).toThrow(expect.objectContaining({ code: 'FLEET_REVIEW_UNAVAILABLE' }));
});

test('reconciliation writes only when needed and retains active entries', () => {
  store.recordReview({ issueKey: 'active', evidenceFingerprint: 'a', actor: 'keeper', snapshot: {}, at: 1 });
  store.recordReview({ issueKey: 'cleared', evidenceFingerprint: 'b', actor: 'keeper', snapshot: {}, at: 2 });
  store.reconcileActiveKeys(new Set(['active']), 3);
  const filename = path.join(dir, 'auth', STATE_FILENAME);
  const inode = fs.statSync(filename).ino;
  store.reconcileActiveKeys(new Set(['active']), 3);
  expect(fs.statSync(filename).ino).toBe(inode);
  store.reconcileActiveKeys(new Set(['active']), 4 + RETENTION_MS);
  expect(Object.keys(store.readState().entries)).toEqual(['active']);
});

test('entry limit evicts cleared first, then oldest reviews', () => {
  store.recordReview({ issueKey: 'initial', evidenceFingerprint: 'a', actor: 'keeper', snapshot: {}, at: 0 });
  const filename = path.join(dir, 'auth', STATE_FILENAME);
  const entries = {};
  for (let i = 0; i < 501; i++) {
    const key = `key-${i}`;
    entries[key] = { issue_key: key, reviewed_at: i, reviewed_by: 'keeper', evidence_fingerprint: 'x',
      cleared_at: i === 500 ? 500 : null, snapshot: {} };
  }
  fs.writeFileSync(filename, JSON.stringify({ version: 1, entries }));
  store.reconcileActiveKeys(new Set(Object.keys(entries)), 501);
  const result = store.readState().entries;
  expect(Object.keys(result)).toHaveLength(500);
  expect(result['key-500']).toBeUndefined();
  store.recordReview({ issueKey: 'new', evidenceFingerprint: 'x', actor: 'keeper', snapshot: {}, at: 502 });
  expect(store.readState().entries['key-0']).toBeUndefined();
});

test('invalid shapes and invalid input fail closed', () => {
  expect(() => store.recordReview({ issueKey: '', evidenceFingerprint: 'a', actor: 'keeper', snapshot: {} }))
    .toThrow(expect.objectContaining({ code: 'FLEET_REVIEW_UNAVAILABLE' }));
  store.recordReview({ issueKey: 'valid', evidenceFingerprint: 'a', actor: 'keeper', snapshot: {} });
  const filename = path.join(dir, 'auth', STATE_FILENAME);
  for (const value of [{ version: 2, entries: {} }, { version: 1, entries: [] },
    { version: 1, entries: { invalid: { issue_key: 'invalid' } } }]) {
    fs.writeFileSync(filename, JSON.stringify(value));
    expect(() => store.readState()).toThrow(expect.objectContaining({ code: 'FLEET_REVIEW_UNAVAILABLE' }));
  }
});

test('default reconciliation clock clears entries and preserves active ones', () => {
  store.recordReview({ issueKey: 'a', evidenceFingerprint: 'x', actor: 'keeper', snapshot: {} });
  store.reconcileActiveKeys(new Set());
  expect(store.readState().entries.a.cleared_at).toBe(10);
});

test('pruning orders mixed cleared and active entries, breaking ties by UTF-8 key', () => {
  store.recordReview({ issueKey: 'initial', evidenceFingerprint: 'x', actor: 'keeper', snapshot: {} });
  const filename = path.join(dir, 'auth', STATE_FILENAME);
  const entry = (key, cleared) => ({ issue_key: key, reviewed_at: 5, reviewed_by: 'keeper',
    evidence_fingerprint: 'x', cleared_at: cleared, snapshot: {} });
  const entries = { z: entry('z', null), b: entry('b', 5), a: entry('a', 5) };
  for (let i = 0; i < 499; i++) entries[`p${i}`] = entry(`p${i}`, null);
  fs.writeFileSync(filename, JSON.stringify({ version: 1, entries }));
  store.reconcileActiveKeys(new Set(Object.keys(entries)));
  const remaining = store.readState().entries;
  expect(Object.keys(remaining)).toHaveLength(500);
  expect(remaining.a).toBeUndefined();
  expect(remaining.b).toBeUndefined();
  expect(remaining.z).toBeDefined();
});

test('condition reconciliation fences stale snapshots and increments recurrence generations', () => {
  const review = { issueKey: 'a', evidenceFingerprint: 'x', actor: 'keeper', snapshot: {} };
  expect(store.recordReview(review).occurrence_generation).toBe(1);
  const generation = store.getGeneration();
  expect(store.reconcileConditions({ a: 'resolved' }, { expectedGeneration: generation - 1 }).applied).toBe(false);
  expect(store.reconcileConditions({ a: 'unknown' }, { expectedGeneration: generation }).state.entries.a.cleared_at).toBeNull();
  expect(store.reconcileConditions({ a: 'resolved' }, { expectedGeneration: generation, at: 20 }).state.entries.a.cleared_at).toBe(20);
  store.reconcileConditions({ a: 'active' });
  expect(store.recordReview(review).occurrence_generation).toBe(2);
});

test('explicit unknown preserves Buzz-covered telemetry even in an evaluated domain', () => {
  const key = 'ka04:t:sensor_stale:p';
  const metadata = { terrarium_id: 't', domain: 'sensor_source' };
  store.reconcileConditions({ [key]: 'active' }, { metaByKey: { [key]: metadata } });
  store.recordReview({ issueKey: key, evidenceFingerprint: 'x', actor: 'k', snapshot: {}, ...metadata });
  const state = store.reconcileConditions({ [key]: 'unknown' }, { evaluatedDomainsByTerrarium: { t: ['sensor_source'] } }).state;
  expect(state.entries[key].cleared_at).toBeNull();
  expect(state.occurrences[key].active).toBe(true);
});

test('unreviewed occurrences recur and disappeared reviewed conditions clear only in evaluated domains', () => {
  const metadata = { terrarium_id: 't', domain: 'climate' };
  store.reconcileConditions({ a: 'active' }, { metaByKey: { a: metadata }, at: 1 });
  store.reconcileConditions({}, { evaluatedDomainsByTerrarium: { t: ['camera'] }, at: 2 });
  expect(store.readState().occurrences.a.active).toBe(true);
  store.reconcileConditions({}, { evaluatedDomainsByTerrarium: { t: ['climate'] }, at: 3 });
  store.reconcileConditions({ a: 'active' }, { at: 4 });
  expect(store.recordReview({ issueKey: 'a', evidenceFingerprint: 'x', actor: 'k', snapshot: {}, ...metadata }).occurrence_generation).toBe(2);
  store.reconcileConditions({}, { evaluatedDomainsByTerrarium: { t: ['climate'] }, at: 5 });
  expect(store.readState().entries.a.cleared_at).toBe(5);
});

test('epoch and generation fences reject stale writes', () => {
  expect(store.reconcileConditions({ a: 'active' }, { expectedEpoch: 1, currentEpoch: () => 2 }).applied).toBe(false);
  expect(store.reconcileConditions({ a: 'active' }, { expectedGeneration: 1 }).applied).toBe(false);
  expect(store.readState().occurrences).toEqual({});
});

test('occurrences prune above 1000, reject malformed state, and update metadata', () => {
  store.reconcileConditions({ a: 'active' }, { at: 1 });
  store.reconcileConditions({ a: 'active' }, { metaByKey: { a: { terrarium_id: 't1', domain: 'camera' } }, at: 2 });
  expect(store.readState().occurrences.a).toMatchObject({ terrarium_id: 't1', domain: 'camera' });
  const filename = path.join(dir, 'auth', STATE_FILENAME);
  const occurrences = {};
  for (let i = 0; i < 1002; i++) occurrences[`k${i}`] = { active: i > 1, generation: 1, updated_at: i, terrarium_id: 't', domain: 'climate' };
  fs.writeFileSync(filename, JSON.stringify({ version: 1, entries: {}, occurrences }));
  store.reconcileConditions({ a: 'active' }, { at: 10 });
  expect(Object.keys(store.readState().occurrences)).toHaveLength(1000);
  fs.writeFileSync(filename, JSON.stringify({ version: 1, entries: {}, occurrences: [] }));
  expect(() => store.readState()).toThrow(/unavailable/i);
});
