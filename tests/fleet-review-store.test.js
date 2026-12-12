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
test('atomic private state and reconciliation', () => {
  expect(store.readState()).toEqual({ version: 1, entries: {} });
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
  expect(store.recordReview(review).occurrence_generation).toBe(2);
});
